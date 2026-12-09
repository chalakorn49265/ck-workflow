import { mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { TERMINAL_NAMES, type PaneRole, type RoleModel, type ThinkingLevel, type WorkerRole } from "./config";
import type { HcTerminal } from "./herdr";

export interface TeamMember {
  role: PaneRole;
  terminal: string;
  pane?: string;
  model: string;
  thinking?: ThinkingLevel;
  sessionId?: string;
  /** Explicit registration by this extension version, never inferred from a terminal/session ID. */
  protocolVersion?: 1;
  sessionFile?: string;
  /** hc terminal name, when the member was launched by this extension. */
  name?: string;
  /** How the first brief landed: turn (processed), pasted, unconfirmed, needs-trust. */
  delivery?: string;
  /** Terminal id this member was recorded with before it was re-resolved by hc name. */
  reconnectedFrom?: string;
  /** When that re-resolution happened (ISO timestamp). */
  reconnectedAt?: string;
}

/** A legacy reviewer session parked out of the tab. Not an active member and never killed by repair. */
export interface RetiredMember {
  role: "reviewer";
  terminal: string;
  sessionId?: string;
  sessionFile?: string;
  model: string;
  parkedAt: string;
  reason: "no-reviewer-workflow";
}

export interface TeamState {
  tab: string;
  space: string;
  cwd: string;
  createdAt: string;
  members: TeamMember[];
  plannerModel: string;
  even: boolean;
  roleModels?: Partial<Record<WorkerRole, RoleModel>>;
  /** Last lifecycle failure; retained until a successful repair. */
  lifecycleError?: string;
  /** Parked legacy reviewers. Internal planner identity is unchanged. */
  retired?: RetiredMember[];
}

const STATE_DIR = process.env.PI_HERDR_TEAM_STATE_DIR ?? join(homedir(), ".local/state/pi-herdr-team");
const STATE_PATH = join(STATE_DIR, "teams.json");

type Teams = Record<string, TeamState>;

export function loadTeams(): Teams {
  try {
    const parsed = JSON.parse(readFileSync(STATE_PATH, "utf8"));
    return typeof parsed === "object" && parsed !== null ? (parsed as Teams) : {};
  } catch {
    return {};
  }
}

function writeTeams(teams: Teams): void {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  const temporary = `${STATE_PATH}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(teams, null, 2)}\n`, "utf8");
  renameSync(temporary, STATE_PATH);
}

export function saveTeam(team: TeamState): TeamState {
  const teams = loadTeams();
  // Worker startup can register while a planner awaits a launch/placement. Preserve
  // exact-session capability/path registration without reviving removed members.
  for (const member of team.members) {
    const registered = teams[team.tab]?.members.find((prior) => prior.role === member.role && prior.terminal === member.terminal && prior.sessionId && prior.sessionId === member.sessionId);
    if (registered?.protocolVersion === 1) member.protocolVersion = 1;
    if (registered?.sessionFile && !member.sessionFile) member.sessionFile = registered.sessionFile;
  }
  teams[team.tab] = team;
  writeTeams(teams);
  return team;
}

export function dropTeam(tab: string): void {
  const teams = loadTeams();
  delete teams[tab];
  writeTeams(teams);
}

export function teamForTab(tab: string): TeamState | undefined {
  return loadTeams()[tab];
}

export function teamForTerminal(terminal: string): TeamState | undefined {
  return Object.values(loadTeams()).find((team) => team.members.some((member) => member.terminal === terminal));
}

export function memberOf(team: TeamState, role: PaneRole): TeamMember | undefined {
  return team.members.find((member) => member.role === role);
}

export interface Reconnect {
  role: PaneRole;
  previous: string;
  terminal: string;
}

/** Stable per-tab AND owner identity; names remain within hc's 32-character limit. */
export function teamScope(team: TeamState): string {
  const owner = memberOf(team, "planner")?.terminal ?? "";
  return createHash("sha256").update(JSON.stringify([team.space, team.tab, owner])).digest("hex").slice(0, 12);
}

export function terminalName(team: TeamState, role: WorkerRole): string {
  return `ht-${teamScope(team)}-${role}`;
}

export function terminalLabels(team: TeamState, role: WorkerRole): Record<string, string> {
  return { role, herdr_team: teamScope(team), herdr_tab: team.tab, herdr_owner: memberOf(team, "planner")?.terminal ?? "" };
}

export interface Placement { tab: string; pane: string }

export function hasTeamIdentity(team: TeamState, role: WorkerRole, terminal: HcTerminal): boolean {
  if (!memberOf(team, "planner")) return false;
  const labels = terminalLabels(team, role);
  return terminal.name === terminalName(team, role) &&
    Object.entries(labels).every(([key, value]) => terminal.labels?.[key] === value);
}

/** Reconnect only unique, corroborated identities. A global legacy name is not ownership. */
export function reconcileTerminals(
  team: TeamState,
  terminals: HcTerminal[],
  placements: Map<string, Placement>,
  now: string = new Date().toISOString(),
): Reconnect[] {
  const reconnected: Reconnect[] = [];
  for (const member of team.members) {
    const current = terminals.find((terminal) => terminal.address === member.terminal && terminal.state === "live");
    if (current) {
      member.pane = placements.get(member.terminal)?.tab === team.tab ? placements.get(member.terminal)?.pane : undefined;
      continue;
    }
    if (member.role === "planner" || member.role === "reviewer") continue;
    const role = member.role;
    const candidates = terminals.filter((terminal) => {
      const placement = placements.get(terminal.address);
      if (terminal.state !== "live" || placement?.tab !== team.tab) return false;
      if (team.members.some((other) => other !== member && other.terminal === terminal.address)) return false;
      if (hasTeamIdentity(team, role, terminal)) return true;
      // Legacy repair must retain the previously recorded pane, role label and name.
      return !terminal.labels?.herdr_team && terminal.labels?.role === role &&
        terminal.name === (member.name ?? TERMINAL_NAMES[role]) &&
        Boolean(member.pane) && placement.pane === member.pane;
    });
    if (candidates.length !== 1) continue;
    const terminal = candidates[0];
    reconnected.push({ role, previous: member.terminal, terminal: terminal.address });
    member.reconnectedFrom = member.terminal;
    member.reconnectedAt = now;
    member.terminal = terminal.address;
    member.name = terminal.name ?? undefined;
    member.pane = placements.get(terminal.address)?.pane;
  }
  return reconnected;
}

export function statePath(): string {
  return STATE_PATH;
}
