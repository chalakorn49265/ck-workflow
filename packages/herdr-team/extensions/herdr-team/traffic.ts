import type { PaneRole } from "./config";
import { TERMINAL_NAMES } from "./config";
import type { TeamState } from "./state";

/** How each role is named in the transcript, so nothing reads "t43 told t37". */
export const ROLE_NAMES: Record<PaneRole, string> = {
  planner: "Lead",
  reviewer: "Reviewer",
  "worker-deepseek": "Worker 1 (DeepSeek)",
  "worker-grok": "Worker 2 (Grok)",
};

export const TRAFFIC_TYPE = "herdr-team-traffic";

export interface TrafficData {
  direction: "out" | "in";
  role: PaneRole;
  taskId?: string;
  attemptId?: string;
  structured?: boolean;
  body: string;
  at: string;
}

export function roleName(role: PaneRole): string {
  return ROLE_NAMES[role] ?? role;
}

// Innermost tags first, so a nested wrapper is rewritten in a later pass.
const HC_TAG = /<hc\b[^>]*>((?:(?!<hc\b)[\s\S])*?)<\/hc>/g;
const FROM_ATTR = /from="([^"]*)"/;

function roleForAddress(from: string, team: TeamState | undefined): PaneRole | undefined {
  const address = from.split(/\s+/)[0] ?? "";
  const member = team?.members.find((candidate) => candidate.terminal === address);
  if (member) return member.role;
  if (team) return undefined; // A legacy global name never grants membership/authority.
  const name = from.split(/\s+/)[1];
  if (name) return roleForTerminalName(name);
  return undefined;
}

function roleForTerminalName(name: string): PaneRole | undefined {
  for (const [role, terminalName] of Object.entries(TERMINAL_NAMES)) {
    if (terminalName === name) return role as PaneRole;
  }
  return undefined;
}

/** Best-effort readable name for an unknown hc sender. */
function senderLabel(from: string, team: TeamState | undefined): string {
  const role = roleForAddress(from, team);
  if (role) return roleName(role);
  const name = from.split(/\s+/)[1]?.trim();
  if (name && name.length > 0) return name;
  return "Teammate";
}

export interface RewriteResult {
  text: string;
  inbound: TrafficData[];
}

/**
 * Turn hc's `<hc from="t43 herdr-worker-deepseek">…</hc>` wrapper into
 * "Worker 1 (DeepSeek) → Lead: …" before it reaches the model or the screen.
 */
export function rewriteInbound(
  text: string,
  team: TeamState | undefined,
  /** Name of the pane reading the message: "Lead" or the local role name. */
  toLabel = "Lead",
): RewriteResult {
  const inbound: TrafficData[] = [];
  if (!text.includes("<hc")) return { text, inbound };

  let current = text;
  for (let pass = 0; pass < 3 && current.includes("<hc"); pass++) {
    const before = current;
    current = current.replace(HC_TAG, (whole, body: string) => {
      const from = (FROM_ATTR.exec(whole)?.[1] ?? "").trim();
      const label = senderLabel(from, team);
      const role = roleForAddress(from, team);
      const cleaned = String(body).replace(/\s+/g, " ").trim();
      // Reports already open with the sender's name; do not repeat it after the arrow.
      const trimmed = cleaned.toLowerCase().startsWith(label.toLowerCase())
        ? cleaned.slice(label.length).replace(/^[\s|·,-]+/, "")
        : cleaned;
      if (role && pass === 0) {
        const taskId = /^\s*([A-Za-z0-9][A-Za-z0-9._:-]*)\s*[|:]/.exec(trimmed)?.[1];
        inbound.push({ direction: "in", role, taskId, body: trimmed, at: new Date().toISOString() });
      }
      return `${label} → ${toLabel}: ${trimmed}`;
    });
    if (current === before) break;
  }

  return { text: current, inbound };
}

/** One-line summary of what the planner just assigned. */
export function assignmentLine(data: TrafficData): string {
  const from = data.direction === "out" ? "Lead" : roleName(data.role);
  const to = data.direction === "out" ? roleName(data.role) : "Lead";
  const task = data.taskId ? ` · ${data.taskId}` : "";
  return `${from} → ${to}${task}`;
}

export function describeTraffic(data: TrafficData): string {
  return `${assignmentLine(data)} — ${data.body.replace(/\s+/g, " ").trim()}`;
}
