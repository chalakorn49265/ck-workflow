import type { PaneRole } from "./config";
import type { TrafficData } from "./traffic";

/** What a teammate was last asked to do, as recorded in the planner's transcript. */
export interface Duty {
  taskId?: string;
  attemptId?: string;
  structured?: boolean;
  scope: string;
  assignedAt: string;
  /** Set once that teammate reported back through hc. */
  reportedAt?: string;
}

export type DutyMap = Partial<Record<PaneRole, Duty>>;

/** The subset of a session entry this module reads. */
export interface TrafficEntryLike {
  type?: string;
  customType?: string;
  data?: unknown;
  details?: unknown;
}

function oneLine(text: unknown): string {
  return typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
}

/**
 * Fold the traffic entries into the current assignment per role: the newest outbound
 * delegation wins, and a later inbound report is noted on it. Reports that arrive with
 * no preceding delegation (a hand-typed message, a replayed session) are ignored.
 */
export function dutiesFromEntries(entries: readonly TrafficEntryLike[], trafficType: string): DutyMap {
  const duties: DutyMap = {};
  for (const entry of entries) {
    if (entry?.type === "custom_message" && entry.customType === "herdr-task-result") {
      const details = entry.details as { identity?: { memberRole?: PaneRole; assignmentId?: string; attemptId?: string }; result?: { finishedAt?: string } } | undefined;
      const identity = details?.identity;
      const duty = identity?.memberRole ? duties[identity.memberRole] : undefined;
      if (duty?.structured && duty.taskId === identity?.assignmentId && duty.attemptId === identity?.attemptId && details?.result?.finishedAt) duty.reportedAt = details.result.finishedAt;
      continue;
    }
    if (!entry || entry.type !== "custom" || entry.customType !== trafficType) continue;
    const data = entry.data as TrafficData | undefined;
    if (!data || typeof data !== "object") continue;
    const role = data.role;
    if (role !== "planner" && role !== "reviewer" && role !== "worker-deepseek" && role !== "worker-grok") continue;
    const at = typeof data.at === "string" && data.at.length > 0 ? data.at : undefined;

    if (data.direction === "out") {
      duties[role] = {
        taskId: typeof data.taskId === "string" && data.taskId.length > 0 ? data.taskId : undefined,
        attemptId: data.attemptId,
        structured: data.structured,
        scope: oneLine(data.body).slice(0, 240),
        assignedAt: at ?? new Date(0).toISOString(),
      };
      continue;
    }
    if (data.direction !== "in") continue;
    const duty = duties[role];
    if (!duty || duty.structured) continue; // Legacy text NEVER settles a structured attempt.
    const reportedTask = data.taskId ?? data.body.split("|").map((part) => part.trim()).find((part) => part === duty.taskId);
    if (!duty.taskId || reportedTask !== duty.taskId) continue;
    if (duty.attemptId && data.attemptId !== duty.attemptId) continue;
    // A report older than the assignment belongs to the work before it.
    if (at && Date.parse(at) < Date.parse(duty.assignedAt)) continue;
    if (at) duty.reportedAt = at;
  }
  return duties;
}

/** `42s`, `2m 8s`, `1h 5m` — compact enough for a status column. */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest > 0 ? `${minutes}m ${rest}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes > 0 ? `${hours}h ${restMinutes}m` : `${hours}h`;
}

function ageOf(iso: string | undefined, now: number): string | undefined {
  if (!iso) return undefined;
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return undefined;
  return formatElapsed(now - at);
}

/**
 * What the agent is doing right now: hc's activity state, with how long it has been in
 * that state. The agent's own status change time is the clock, so no extra polling.
 */
export function phaseText(
  state: string,
  status: string,
  statusMs?: number,
  now: number = Date.now(),
): string {
  if (state === "missing") return "missing";
  if (state === "finished" || state === "exited") return "exited";
  if (state !== "live") return state.length > 0 ? state : "unknown";

  const elapsed =
    typeof statusMs === "number" && statusMs > 0 ? ` ${formatElapsed(Math.max(0, now - statusMs))}` : "";
  const text = status.trim();
  if (text.length === 0 || text === "-") return `live${elapsed}`;
  // hc reports "working" while the turn runs and "done"/"idle" when it waits.
  if (/work|busy|run|think/i.test(text)) return `working${elapsed}`;
  if (/done|idle|ready|wait|input/i.test(text)) return `idle${elapsed}`;
  return `${text}${elapsed}`;
}

/** The assignment as one line: task id, what it covers, and how long it has been open. */
export function describeDuty(duty: Duty | undefined, now: number = Date.now()): string | undefined {
  if (!duty) return undefined;
  const task = duty.taskId ? `${duty.taskId} · ` : "";
  const scope = oneLine(duty.scope);
  const short = scope.length > 72 ? `${scope.slice(0, 69)}...` : scope;
  const assigned = ageOf(duty.assignedAt, now);
  const reported = ageOf(duty.reportedAt, now);
  const timing = reported
    ? `assigned ${assigned ?? "?"} ago, reported ${reported} ago`
    : `assigned ${assigned ?? "?"} ago`;
  const body = short.length > 0 ? `${short} ` : "";
  return `${task}${body}(${timing})`.trim();
}

// --- screen fallback -------------------------------------------------------
// Used only when a teammate has no recorded assignment: its pane is all we know.

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

const CHROME: RegExp[] = [
  /^\[hc\]/i,
  /\[Copy\]/,
  /Jump to latest message/,
  /^\(\d+\/\d+\)$/,
  /^\s*[@>?&.]\s+[~!?]\s/, // pi status footer: "@ ~ o working 2m 8s"
  /\b(tok\/s|TTFT|TPS|Elapsed)\b/,
  /^[\d.]+\s*s\b/, // bare timings left behind by the footer
  /[↑↓]\s*[\d.]/, // token counters
  /\$\s*\$?\d/, // cost footer
  /^[\d.,]+%/, // percentage tail
  /^(ctrl|esc|shift|alt|tab|enter|del|backspace|home|end|page)\b/i,
  /^\/(open|new|preview|skill|model|session|help)/i, // slash-command rows
  /^(model scope|commands|recent|shortcuts)\b/i,
  /let's build something great/i,
  /^[\s\-_=~*#·•.▪▫]{6,}$/, // rules and separators
  /^[A-Za-z]{0,3}\s*·\s*[A-Z]/, // model footer: "M · Openai-codex · ..."
  /^[a-z0-9.-]+\/[a-z0-9.-]+\s*·/, // splash model line: "xai/grok-4.7 · medium effort"
  /^[&@.]\s/, // footer prefix: "& herdr 4 panes | ..."
  /\|\s*\d{4}-\d{2}-\d{2}/, // wrapped footer timestamp
  /^\d+\s+panes?\b/i, // wrapped footer continuation
  /^\/[a-z0-9-]+$/i, // a bare slash-command token
  /^(?:[a-z0-9][a-z0-9.-]*,\s*){2,}/i, // wrapped model list
  /\b20\d{2}-\d{2}-\d{2}\b/, // footer clock
  /[⤵⤴]/, // footer model indicator
  /[█▓]{2,}/, // splash and progress art
];

const FRAME_ONLY = /^[\s─═━│║╭╮╰╯┌┐└┘├┤┬┴┼▏▕▔▁█░▒▓]+$/u;

function stripFrame(line: string): string {
  return line
    .replace(/^[\s│║┃|]+/, "")
    .replace(/[\s│║┃|]+$/, "")
    .replace(/\s*↓ Jump to latest message.*$/, "")
    .replace(/^[│║┃|]\s*/, "");
}

function isChrome(line: string): boolean {
  if (line.length < 12) return true;
  if (FRAME_ONLY.test(line)) return true;
  // A line of mostly punctuation or block art carries no activity of its own.
  if ((line.match(/[\p{L}\p{N}]/gu) ?? []).length < 6) return true;
  const frameChars = (line.match(/[─═━│║╭╮╰╯┌┐└┘├┤┬┴┼]/gu) ?? []).length;
  if (frameChars > line.length / 3) return true;
  return CHROME.some((pattern) => pattern.test(line));
}

/**
 * Last substantive thing a pane shows. TUI screens are mostly borders, footer counters
 * and hints, so the noise is dropped and the newest surviving lines are joined: a long
 * message wraps, and its tail alone reads worse than the whole sentence.
 */
export function paneActivity(screen: string, maxLines = 3): string | undefined {
  const lines = screen
    .replace(ANSI, "")
    .replace(/\r/g, "")
    .split("\n")
    .map(stripFrame)
    .map((line) => line.replace(/\s+/g, " ").trim());

  const kept: string[] = [];
  for (let index = lines.length - 1; index >= 0 && kept.length < Math.max(1, maxLines); index--) {
    const line = lines[index];
    if (isChrome(line)) continue;
    kept.unshift(line);
  }
  if (kept.length === 0) return undefined;
  const text = kept.join(" ");
  return text.length > 200 ? `${text.slice(0, 197)}...` : text;
}
