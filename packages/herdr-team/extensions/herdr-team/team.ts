import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { loadConfig, modelRef, PANE_TITLES, type PaneRole, type RoleModel, type WorkerRole } from "./config";
import {
  appDo,
  appLs,
  deliverBrief,
  hcGet,
  hcKill,
  hcRead,
  hcTerms,
  HerdrError,
  hcRunAgent,
  hcSend,
  networkEnvSummary,
  selfTerminal,
  sleep,
} from "./herdr";
import { describeDuty, paneActivity, phaseText, type Duty, type DutyMap } from "./activity";
import { reviewerBrief, workerBrief } from "./protocol";
import { hasTeamIdentity, loadTeams, memberOf, reconcileTerminals, saveTeam, terminalLabels, terminalName, type Placement, type Reconnect, type TeamMember, type TeamState } from "./state";
import { roleName } from "./traffic";


export interface SelfInfo {
  terminal: string;
  pane: string;
  tab: string;
  space: string;
  /** Panes already in this tab before the team is built. */
  tabPanes: number;
}

function debug(...parts: unknown[]): void {
  if (process.env.PI_HERDR_TEAM_DEBUG) console.error("[herdr-team]", ...parts);
}

export async function detectSelf(pi: ExtensionAPI): Promise<SelfInfo> {
  const terminal = selfTerminal();
  if (!terminal) {
    throw new HerdrError(
      "Not inside Herdr: HC_TERMINAL_ID is not set. Run /herdr-team from a pane in the Herdr window.",
    );
  }
  const spaces = await appLs(pi);
  for (const space of spaces) {
    for (const tab of space.tabs) {
      for (const pane of tab.terminals) {
        if (pane.terminal === terminal && pane.pane) {
          const tabPanes = tab.terminals.filter((entry) => entry.pane).length;
          return { terminal, pane: pane.pane, tab: tab.id, space: space.id, tabPanes };
        }
      }
    }
  }
  throw new HerdrError(
    `Herdr shows no pane for this terminal (${terminal}). Run /herdr-team from a pane inside the Herdr window.`,
  );
}

export async function liveAddresses(pi: ExtensionAPI): Promise<Set<string>> {
  const terminals = await hcTerms(pi);
  return new Set(terminals.filter((terminal) => terminal.state === "live").map((terminal) => terminal.address));
}

export async function launchMember(
  pi: ExtensionAPI,
  role: WorkerRole,
  model: RoleModel,
  cwd: string,
  orchestrator: string,
  team: TeamState,
  onLaunched: (member: TeamMember) => void,
  previous?: TeamMember,
): Promise<TeamMember> {
  const name = terminalName(team, role);
  const member: TeamMember = {
    role, terminal: "", model: modelRef(model), thinking: model.thinking, name,
    sessionId: previous?.sessionId ?? randomUUID(),
    sessionFile: previous?.sessionFile && existsSync(previous.sessionFile) ? previous.sessionFile : undefined,
    delivery: "system",
  };
  debug("launch", name, "net", networkEnvSummary().join(" ") || "(none)");
  await hcRunAgent(pi, {
    name, cwd, role, model: member.model, thinking: model.thinking,
    sessionName: PANE_TITLES[role], sessionId: member.sessionId, sessionFile: member.sessionFile,
    labels: terminalLabels(team, role),
    appendSystemPrompt: role === "reviewer" ? reviewerBrief({ orchestrator, model: member.model }) : workerBrief(role, { orchestrator, model: member.model }),
    ...(role === "reviewer" ? { tools: loadConfig().reviewerTools } : {}),
  }, (run) => {
    member.terminal = run.address!;
    onLaunched(member); // Persist the raw address BEFORE brief delivery or placement can fail.
  });
  return member; // System context does not start a turn or paste a startup assignment.
}

export async function briefMember(pi: ExtensionAPI, member: TeamMember, orchestrator: string): Promise<void> {
  if (member.role === "planner") return;
  const brief = member.role === "reviewer"
    ? reviewerBrief({ orchestrator, model: member.model })
    : workerBrief(member.role, { orchestrator, model: member.model });
  member.delivery = await deliverBrief(pi, member.terminal, brief, `hc send ${orchestrator}`);
}

export interface Reconciled {
  team: TeamState;
  reconnects: Reconnect[];
}

/**
 * Bring a stored team up to date with hc: a member whose recorded terminal is gone is
 * re-resolved through its launch name, and its pane is looked up again. The refreshed
 * ids are saved so later lookups find the live terminal instead of reporting it missing.
 */
export async function reconcileTeam(pi: ExtensionAPI, team: TeamState): Promise<Reconciled> {
  const terminals = await hcTerms(pi);
  const placements = await terminalPlacements(pi);
  const before = JSON.stringify(team);
  const reconnects = reconcileTerminals(team, terminals, placements);
  if (JSON.stringify(team) !== before) saveTeam(team);
  return { team, reconnects };
}

export async function terminalPlacements(pi: ExtensionAPI): Promise<Map<string, Placement>> {
  const placements = new Map<string, Placement>();
  for (const space of await appLs(pi)) {
    for (const tab of space.tabs) {
      for (const pane of tab.terminals) {
        if (pane.pane) placements.set(pane.terminal, { tab: tab.id, pane: pane.pane });
      }
    }
  }
  return placements;
}

/** Membership is the current terminal in the recorded tab, never a singleton guess. */
export async function teamForSession(pi: ExtensionAPI): Promise<TeamState | undefined> {
  const terminal = selfTerminal();
  if (!terminal) return undefined;
  try {
    const self = await detectSelf(pi);
    const team = loadTeams()[self.tab];
    if (!team || team.space !== self.space) return undefined;
    await reconcileTeam(pi, team);
    const live = await hcTerms(pi);
    return team.members.some((member) => member.terminal === terminal) &&
      live.some((member) => member.address === terminal && member.state === "live") ? team : undefined;
  } catch {
    return undefined; // Discovery failures never grant ownership.
  }
}

/** Fast runtime binding: only persisted exact terminal/session ownership; no hc polling. */
export function persistedTeamForSession(ctx: ExtensionContext, terminal = selfTerminal()): TeamState | undefined {
  if (!terminal) return undefined;
  const sessionId = ctx.sessionManager.getSessionId();
  const teams = Object.values(loadTeams()).filter((team) => {
    const me = team.members.filter((member) => member.terminal === terminal && member.sessionId === sessionId);
    const owners = team.members.filter((member) => member.role === "planner" && member.sessionId);
    return me.length === 1 && owners.length === 1 && new Set(team.members.map((member) => member.role)).size === team.members.length;
  });
  return teams.length === 1 ? teams[0] : undefined;
}

export async function requirePlanner(pi: ExtensionAPI, team?: TeamState): Promise<TeamState> {
  const current = await teamForSession(pi);
  if (!current || (team && (team.tab !== current.tab || team.space !== current.space)) ||
      memberOf(current, "planner")?.terminal !== selfTerminal()) {
    throw new HerdrError("only the verified Lead of this tab may manage the team or delegate");
  }
  return current;
}

export async function delegationTargets(pi: ExtensionAPI, team: TeamState, target: string): Promise<ResolvedTarget[]> {
  await requirePlanner(pi, team);
  const key = target.trim().toLowerCase();
  if (key === "reviewer" || key === "review") {
    throw new HerdrError("Reviewer delegation is forbidden: this workflow has no reviewer. Nothing was reserved, sent, or cancelled. Delegation requires a named worker owned by this team.");
  }
  if (!["worker-deepseek", "deepseek", "worker-1", "worker-grok", "grok", "worker-2", "workers"].includes(key)) {
    throw new HerdrError("delegation requires a named worker owned by this team (not a reviewer or raw address)");
  }
  const list = resolveTargets(team, target);
  if (list.length !== (target.trim().toLowerCase() === "workers" ? 2 : 1)) {
    throw new HerdrError("a requested teammate is missing; repair with /herdr-team");
  }
  const terminals = await hcTerms(pi);
  const placements = await terminalPlacements(pi);
  for (const target of list) {
    const record = terminals.find((terminal) => terminal.address === target.terminal && terminal.state === "live");
    if (!record || placements.get(target.terminal)?.tab !== team.tab) {
      throw new HerdrError(`${target.role} is missing or outside this team's tab; repair it with /herdr-team`);
    }
  }
  return list;
}

async function paneOf(pi: ExtensionAPI, terminal: string): Promise<string | undefined> {
  const spaces = await appLs(pi);
  for (const space of spaces) {
    for (const tab of space.tabs) {
      for (const pane of tab.terminals) {
        if (pane.terminal === terminal && pane.pane) return pane.pane;
      }
    }
  }
  return undefined;
}

async function paneTab(pi: ExtensionAPI, terminal: string): Promise<string | undefined> {
  const spaces = await appLs(pi);
  for (const space of spaces) {
    for (const tab of space.tabs) {
      if (tab.terminals.some((pane) => pane.terminal === terminal && pane.pane)) return tab.id;
    }
  }
  return undefined;
}

/** Herdr's keep is asynchronous: the pane shows up shortly after the call returns. */
async function waitForPane(pi: ExtensionAPI, terminal: string, tab: string, timeoutMs = 5000): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await paneTab(pi, terminal).catch(() => undefined);
    if (found === tab) return paneOf(pi, terminal).catch(() => undefined);
    if (found) return undefined;
    await sleep(150);
  }
  return undefined;
}

/**
 * Give a terminal a pane inside our own tab. herdr-app places relative to the shown
 * tab, so the tab is re-focused on every attempt and a pane that lands elsewhere is
 * parked and retried instead of silently rearranging someone else's tab.
 */
async function keepPane(
  pi: ExtensionAPI,
  terminal: string,
  place: "right" | "down" | "up",
  tab: string,
  anchor: () => Promise<void>,
): Promise<string> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await anchor();
      const result = await appDo(pi, "terminal.keep", { terminal, place });
      const declared = typeof result.pane === "string" && result.pane.length > 0 ? result.pane : undefined;
      const landed = await waitForPane(pi, terminal, tab, declared ? 4000 : 6000);
      if (landed) return landed;
      if (await paneTab(pi, terminal)) {
        // It landed in another tab: take the pane away and try again.
        await appDo(pi, "terminal.park", { terminal }).catch(() => {});
        await sleep(250);
      }
    } catch (error) {
      lastError = error;
    }
    await sleep(250);
  }
  throw new HerdrError(
    `could not place ${terminal} ${place} in this tab${lastError instanceof Error ? `: ${lastError.message}` : ""}`,
  );
}

const PLACED_WORKERS: WorkerRole[] = ["worker-deepseek", "worker-grok"];

/** Terminals already shown in this tab that are not the Lead or a recorded member. */
export async function foreignPanes(pi: ExtensionAPI, team: TeamState, tab: string): Promise<string[]> {
  const ours = new Set(team.members.map((member) => member.terminal));
  const foreign: string[] = [];
  for (const [terminal, placement] of await terminalPlacements(pi)) {
    if (placement.tab === tab && !ours.has(terminal)) foreign.push(terminal);
  }
  return foreign;
}

/**
 * Park a legacy reviewer out of this tab without killing its conversation.
 * Caller must already have refused an active reviewer assignment.
 */
export async function retirePlacedReviewer(pi: ExtensionAPI, self: SelfInfo, team: TeamState): Promise<"parked" | "already-unplaced" | "absent"> {
  const reviewer = memberOf(team, "reviewer");
  if (!reviewer) return "absent";
  if (reviewer.terminal === self.terminal) throw new HerdrError("refusing to park the Lead pane");
  const placement = (await terminalPlacements(pi)).get(reviewer.terminal);
  if (placement && placement.tab !== team.tab) {
    throw new HerdrError(`refusing to park reviewer ${reviewer.terminal}: it is outside this tab`);
  }
  let parked = false;
  if (placement) {
    await appDo(pi, "terminal.park", { terminal: reviewer.terminal });
    if ((await terminalPlacements(pi)).has(reviewer.terminal)) {
      throw new HerdrError(`terminal.park did not remove reviewer ${reviewer.terminal}; nothing else was moved`);
    }
    const record = await hcGet(pi, reviewer.terminal).catch(() => undefined);
    if (record && record.state !== "live") {
      throw new HerdrError(`reviewer ${reviewer.terminal} is no longer live after park; conversation was not intentionally killed`);
    }
    parked = true;
  }
  team.retired = [...(team.retired ?? []).filter((item) => item.terminal !== reviewer.terminal), {
    role: "reviewer",
    terminal: reviewer.terminal,
    sessionId: reviewer.sessionId,
    sessionFile: reviewer.sessionFile,
    model: reviewer.model,
    parkedAt: new Date().toISOString(),
    reason: "no-reviewer-workflow",
  }];
  team.members = team.members.filter((member) => member.role !== "reviewer");
  saveTeam(team);
  return parked ? "parked" : "already-unplaced";
}

interface TSizes {
  lead: { cols: number; rows: number };
  deep: { cols: number; rows: number };
  grok: { cols: number; rows: number };
}

function near(value: number, target: number, tolerance = 1): boolean {
  return Math.abs(value - target) <= tolerance;
}

/** Lead is the full-width top half; each worker is an equal bottom quarter. */
function tBalanced(grid: TSizes, tolerance = 1): boolean {
  const width = (grid.deep.cols + grid.grok.cols) / 2;
  const full = grid.deep.cols + grid.grok.cols;
  return near(grid.deep.cols, width, tolerance) && near(grid.grok.cols, width, tolerance)
    && near(grid.lead.cols, full, tolerance + 1)
    && near(grid.lead.rows, grid.deep.rows, tolerance) && near(grid.lead.rows, grid.grok.rows, tolerance)
    && near(grid.deep.rows, grid.grok.rows, tolerance);
}

/** Old 2x2: Lead is only as wide as one worker. T: Lead is wider than either worker. */
function looksLikeT(grid: TSizes): boolean {
  return grid.lead.cols > grid.deep.cols + 2 && grid.lead.cols > grid.grok.cols + 2
    && near(grid.deep.rows, grid.grok.rows, 2);
}

async function measureT(pi: ExtensionAPI, self: SelfInfo, deep: TeamMember, grok: TeamMember): Promise<TSizes | undefined> {
  const [lead, deepSize, grokSize] = await Promise.all([
    sizeOf(pi, self.terminal), sizeOf(pi, deep.terminal), sizeOf(pi, grok.terminal),
  ]);
  if (!lead || !deepSize || !grokSize || ![lead, deepSize, grokSize].every(isRendered)) return undefined;
  return { lead, deep: deepSize, grok: grokSize };
}

/**
 * Rebuild a non-T worker pair by parking and rekeeping the existing sessions.
 * Skips the move when sizes are unknown or the pair is already a T. Never parks Lead.
 */
export async function ensureWorkerTLayout(pi: ExtensionAPI, self: SelfInfo, team: TeamState): Promise<boolean> {
  const deep = memberOf(team, "worker-deepseek");
  const grok = memberOf(team, "worker-grok");
  const placements = await terminalPlacements(pi);
  const syncPane = (member?: TeamMember) => {
    if (!member) return;
    const placement = placements.get(member.terminal);
    if (placement?.tab === team.tab) member.pane = placement.pane;
  };
  syncPane(memberOf(team, "planner"));
  syncPane(deep);
  syncPane(grok);
  const placed = (member?: TeamMember) => Boolean(member && placements.get(member.terminal)?.tab === team.tab);
  if (!placed(deep) || !placed(grok)) {
    saveTeam(team);
    return false;
  }
  const sizes = await measureT(pi, self, deep!, grok!);
  if (!sizes || looksLikeT(sizes)) {
    saveTeam(team);
    return false;
  }
  for (const member of [deep!, grok!]) {
    if (member.terminal === self.terminal) throw new HerdrError("refusing to park the Lead pane");
    await appDo(pi, "terminal.park", { terminal: member.terminal });
    if ((await terminalPlacements(pi)).has(member.terminal)) {
      throw new HerdrError(`terminal.park did not remove ${member.role} ${member.terminal}; Lead was not parked`);
    }
    member.pane = undefined;
  }
  saveTeam(team);
  await placeNewMembers(pi, self, [deep!, grok!]);
  saveTeam(team);
  return true;
}

/**
 * Build the T: Lead stays full width, worker-deepseek opens the bottom row, and
 * worker-grok splits that row to the right. A lone worker goes down, never beside Lead.
 */
export async function placeNewMembers(
  pi: ExtensionAPI,
  self: SelfInfo,
  members: TeamMember[],
): Promise<void> {
  let anchorTerminal = self.terminal;
  const anchor = async () => {
    await appDo(pi, "agent.focus", { terminal: anchorTerminal });
  };
  for (const role of PLACED_WORKERS) {
    const member = members.find((candidate) => candidate.role === role);
    if (!member || member.pane) continue;
    const deep = members.find((candidate) => candidate.role === "worker-deepseek" && candidate.pane);
    if (role === "worker-grok" && deep) {
      anchorTerminal = deep.terminal;
      member.pane = await keepPane(pi, member.terminal, "right", self.tab, anchor);
    } else {
      anchorTerminal = self.terminal;
      member.pane = await keepPane(pi, member.terminal, "down", self.tab, anchor);
    }
    await appDo(pi, "agent.focus", { terminal: member.terminal });
    await sleep(120);
  }
  await appDo(pi, "agent.focus", { terminal: self.terminal });
}

export async function namePanes(pi: ExtensionAPI, self: SelfInfo, members: TeamMember[]): Promise<void> {
  const targets: Array<{ pane: string; name: string }> = [{ pane: self.pane, name: PANE_TITLES.planner }];
  for (const member of members) {
    if (member.pane) targets.push({ pane: member.pane, name: PANE_TITLES[member.role] });
  }
  try {
    await appDo(pi, "agent.focus", { terminal: self.terminal });
  } catch {
    /* naming below is best effort anyway */
  }
  for (const target of targets) {
    try {
      await appDo(pi, "pane.rename", { pane: target.pane, name: target.name });
    } catch {
      /* naming is cosmetic */
    }
  }
}

async function sizeOf(pi: ExtensionAPI, terminal: string): Promise<{ cols: number; rows: number } | undefined> {
  try {
    const record = await hcGet(pi, terminal);
    if (typeof record.cols === "number" && typeof record.rows === "number") {
      return { cols: record.cols, rows: record.rows };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** hc reports 200x120 for a terminal no pane has rendered yet. */
function isRendered(size: { cols: number; rows: number } | undefined): boolean {
  return Boolean(size) && !(size!.cols === 200 && size!.rows === 120);
}

/**
 * Even the T layout: Lead is the full-width top half; the two workers split the bottom
 * half. The vertical border is only between the workers, so Lead is never resized sideways.
 * Best effort on failure. A still-placed reviewer is not a T and is left untouched.
 */
export async function balanceGrid(pi: ExtensionAPI, self: SelfInfo, members: TeamMember[]): Promise<boolean> {
  if (members.some((member) => member.role === "reviewer" && member.pane)) return false;
  const deepseek = members.find((member) => member.role === "worker-deepseek");
  const grok = members.find((member) => member.role === "worker-grok");
  if (!deepseek?.pane || !grok?.pane) return false;
  const deepPane = deepseek.pane;
  const grokPane = grok.pane;

  const focus = async () => {
    try {
      await appDo(pi, "agent.focus", { terminal: self.terminal });
    } catch {
      /* resize below reports a real failure */
    }
  };
  const resize = async (pane: string, direction: "left" | "right" | "up" | "down", px: number) => {
    await focus();
    await sleep(80);
    await appDo(pi, "pane.resize", { pane, direction, px: Math.max(1, Math.round(px)) });
  };

  // Panes only take their real size once the tab is on screen; give the window a moment.
  for (let attempt = 0; attempt < 10; attempt++) {
    const sizes = await Promise.all([
      sizeOf(pi, self.terminal),
      sizeOf(pi, deepseek.terminal),
      sizeOf(pi, grok.terminal),
    ]);
    if (sizes.every(isRendered)) break;
    await focus();
    await sleep(250);
  }

  await focus();
  await sleep(120);

  const measure = async (): Promise<TSizes | undefined> => {
    const [lead, deep, grokSize] = await Promise.all([
      sizeOf(pi, self.terminal),
      sizeOf(pi, deepseek.terminal),
      sizeOf(pi, grok.terminal),
    ]);
    if (!lead || !deep || !grokSize) return undefined;
    return { lead, deep, grok: grokSize };
  };
  const start = await measure();
  if (!start) return false;

  // Width is probed on the bottom split, never by shrinking Lead sideways.
  const probePx = 100;
  const probe = async (
    pane: string,
    direction: "right" | "down",
    cells: (grid: TSizes) => number,
  ): Promise<number | undefined> => {
    const before = cells(start);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await resize(pane, direction, probePx);
      } catch (error) {
        debug("probe resize failed", String(error));
        await sleep(200);
        continue;
      }
      await sleep(180);
      const after = await measure();
      if (!after) return undefined;
      const delta = cells(after) - before;
      if (delta > 0) return probePx / delta;
      await sleep(200);
    }
    return undefined;
  };
  const pxPerCol = await probe(deepPane, "right", (grid) => grid.deep.cols);
  if (!pxPerCol) {
    debug("column probe failed", start.deep.cols);
    return false;
  }
  const pxPerRow = await probe(self.pane, "down", (grid) => grid.lead.rows);
  if (!pxPerRow) {
    debug("row probe failed", start.lead.rows);
    return false;
  }

  const moveWidth = async (deltaCells: number) => {
    const px = Math.abs(deltaCells) * pxPerCol;
    if (deltaCells > 0) await resize(deepPane, "right", px);
    else await resize(grokPane, "left", px);
  };
  const moveHeight = async (deltaCells: number) => {
    const px = Math.abs(deltaCells) * pxPerRow;
    if (deltaCells > 0) await resize(self.pane, "down", px);
    else await resize(deepPane, "up", px);
  };

  for (let pass = 0; pass < 4; pass++) {
    const grid = await measure();
    if (!grid) return false;
    debug("pass", pass, "grid", JSON.stringify(grid));
    if (tBalanced(grid)) return true;
    try {
      const widthGap = grid.deep.cols - grid.grok.cols;
      if (Math.abs(widthGap) > 1) await moveWidth(-widthGap / 2);
      const afterWidth = await measure();
      if (!afterWidth) return false;
      const heightGap = afterWidth.lead.rows - afterWidth.deep.rows;
      if (Math.abs(heightGap) > 1) await moveHeight(-heightGap / 2);
    } catch (error) {
      debug("balance resize failed", String(error));
      return false;
    }
    await sleep(120);
  }
  const final = await measure();
  return Boolean(final) && tBalanced(final as TSizes);
}

export interface StatusRow {
  role: PaneRole;
  terminal: string;
  pane?: string;
  model: string;
  state: string;
  status: string;
  turn?: number;
  /** "working 2m 8s", "idle 40s", "missing" — what the agent is doing right now. */
  phase?: string;
  /** Current assignment, e.g. "T3 · fix the build (assigned 6m ago)". */
  doing?: string;
  /** The recorded assignment behind `doing`, for callers that want the details. */
  duty?: Duty;
  /** Set when the stored terminal had gone and the member was found again by name. */
  reconnectedFrom?: string;
}

/** Screens are read only for members the transcript knows nothing about. */
async function currentActivity(pi: ExtensionAPI, terminal: string): Promise<string | undefined> {
  try {
    return paneActivity(await hcRead(pi, terminal, 60));
  } catch {
    return undefined;
  }
}

export async function teamStatus(
  pi: ExtensionAPI,
  team: TeamState,
  duties: DutyMap = {},
): Promise<StatusRow[]> {
  const now = Date.now();
  const rows: StatusRow[] = [];
  for (const member of team.members) {
    let state = "missing";
    let status = "-";
    let turn: number | undefined;
    let statusMs: number | undefined;
    try {
      const record = await hcGet(pi, member.terminal);
      state = typeof record.state === "string" ? record.state : "unknown";
      const raw = record.status as { state?: string; app?: string } | string | null | undefined;
      status = typeof raw === "string" ? raw : raw?.state ?? "-";
      turn = typeof record.turn === "number" ? record.turn : undefined;
      statusMs = typeof record.status_ms === "number" ? record.status_ms : undefined;
    } catch {
      /* keep defaults */
    }

    const duty = member.role === "planner" ? undefined : duties[member.role];
    let doing: string | undefined;
    if (duty) doing = describeDuty(duty, now);
    // The planner is this pane, so only a teammate's own screen says what it is on.
    else if (member.role !== "planner" && state === "live") doing = await currentActivity(pi, member.terminal);

    rows.push({
      role: member.role,
      terminal: member.terminal,
      pane: member.pane,
      model: member.model,
      state,
      status,
      turn,
      phase: phaseText(state, status, statusMs, now),
      doing,
      duty,
      reconnectedFrom: member.reconnectedFrom,
    });
  }
  return rows;
}

export function formatStatus(team: TeamState, rows: StatusRow[]): string {
  const roleWidth = Math.max(9, ...rows.map((row) => roleName(row.role).length));
  const modelWidth = Math.max(12, ...rows.map((row) => row.model.length));
  const lines = rows.map((row) => {
    const phase = row.phase ?? `${row.state}/${row.status}`;
    const turn = typeof row.turn === "number" ? ` · turn ${row.turn}` : "";
    const doing = row.doing ? ` · ${row.doing}` : "";
    const reconnected = row.reconnectedFrom ? ` (reconnected from ${row.reconnectedFrom})` : "";
    return `${roleName(row.role).padEnd(roleWidth)}  ${row.model.padEnd(modelWidth)}  ${phase}${turn}${doing} (${row.terminal})${reconnected}`;
  });
  const retired = (team.retired ?? []).map((item) => `${item.role} retired (parked ${item.terminal}, session kept; not a launch target)`);
  return [`tab ${team.tab}`, ...lines, ...retired].join("\n");
}

const ROLE_ALIASES: Record<string, PaneRole[]> = {
  lead: ["planner"],
  planner: ["planner"],
  orchestrator: ["planner"],
  reviewer: ["reviewer"],
  review: ["reviewer"],
  "worker-deepseek": ["worker-deepseek"],
  deepseek: ["worker-deepseek"],
  "worker-1": ["worker-deepseek"],
  "worker-grok": ["worker-grok"],
  grok: ["worker-grok"],
  "worker-2": ["worker-grok"],
  workers: ["worker-deepseek", "worker-grok"],
  all: ["planner", "worker-deepseek", "worker-grok"],
};

export interface ResolvedTarget {
  terminal: string;
  role?: PaneRole;
}

/** Resolve a role name, alias, or raw terminal address to Herdr terminals. */
export function resolveTargets(team: TeamState | undefined, target: string): ResolvedTarget[] {
  const key = target.trim().toLowerCase();
  if (/^t[0-9][0-9a-z]*$/i.test(key) || /^[a-z0-9]+\/t[0-9][0-9a-z]*$/i.test(key)) {
    const role = team?.members.find((member) => member.terminal === key)?.role;
    return [{ terminal: key, role }];
  }
  const roles = ROLE_ALIASES[key];
  if (!roles) {
    throw new HerdrError(
      `unknown target "${target}"; use lead, planner, worker-deepseek, worker-grok, workers, or a terminal like t12`,
    );
  }
  if (!team) throw new HerdrError("no Herdr team is registered; run /herdr-team first");
  const members = roles
    .map((role) => memberOf(team, role))
    .filter((member): member is TeamMember => Boolean(member));
  if (members.length === 0) throw new HerdrError(`the team has no live ${target} pane; run /herdr-team to rebuild it`);
  return members.map((member) => ({ terminal: member.terminal, role: member.role }));
}

export async function killMembers(
  pi: ExtensionAPI, team: TeamState, members: TeamMember[], options: { forget?: boolean } = {},
): Promise<void> {
  const failures: string[] = [];
  for (const member of members) {
    try {
      if (member.role === "planner" || member.terminal === selfTerminal()) {
        throw new HerdrError(`refusing to kill Lead ${member.terminal}`);
      }
      if (team.retired?.some((item) => item.terminal === member.terminal)) {
        throw new HerdrError(`refusing to kill retired session ${member.terminal}`);
      }
      const live = (await hcTerms(pi)).find((terminal) => terminal.address === member.terminal && terminal.state === "live");
      if (live) {
        const placement = (await terminalPlacements(pi)).get(member.terminal);
        if (placement ? placement.tab !== team.tab : !hasTeamIdentity(team, member.role, live)) {
          throw new HerdrError(`refusing to kill ${member.terminal}: ownership/tab not corroborated`);
        }
        await hcKill(pi, member.terminal);
        // hc kill is asynchronous. Never forget a member until hc confirms it is gone.
        let removed = false;
        for (let attempt = 0; attempt < 10; attempt++) {
          if (!(await hcTerms(pi)).some((terminal) => terminal.address === member.terminal && terminal.state === "live")) { removed = true; break; }
          await sleep(200);
        }
        if (!removed) throw new HerdrError(`${member.terminal} is still live after hc kill`);
      }
      if (!team.roleModels?.[member.role]) {
        const [provider, ...rest] = member.model.split("/");
        team.roleModels = { ...team.roleModels, [member.role]: {
          provider, modelId: rest.join("/"), thinking: member.thinking ?? "medium", label: member.role,
        } };
      }
      if (options.forget !== false) team.members = team.members.filter((candidate) => candidate.terminal !== member.terminal);
      saveTeam(team);
    } catch (error) {
      failures.push(`${member.role}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failures.length) {
    team.lifecycleError = failures.join("; ");
    saveTeam(team);
    throw new HerdrError(team.lifecycleError);
  }
}
