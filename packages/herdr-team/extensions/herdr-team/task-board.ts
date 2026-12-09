import { TERMINAL_NAMES, type WorkerRole } from "./config";
import { readDispatchPause } from "./dispatch-pause";
import { memberOf, teamScope, type TeamState } from "./state";
import { TaskMailbox, type TaskAssignment, type TaskResult } from "./task-mailbox";
import { taskMailboxRoot } from "./task-runtime";

const RECENT_LIMIT = 5;
type BoardRow = { assignment: TaskAssignment; workId?: string; result?: TaskResult; routeChanged: boolean };

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function oneLine(value: string, limit: number): string {
  const line = value.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  return line.length <= limit ? line : `${line.slice(0, limit - 1)}…`;
}

function displayRow(row: BoardRow): string {
  const { assignment, result, routeChanged, workId } = row;
  const state = result?.outcome ?? (routeChanged ? "pending — teammate routing changed" : "pending — not proof of execution");
  const first = oneLine(result?.summary ?? assignment.instructions, 140);
  return `- ${assignment.memberRole} ${oneLine(assignment.assignmentId, 48)}/${oneLine(assignment.attemptId, 40)}${workId ? ` [${oneLine(workId, 48)}]` : ""}: ${state} · ${first}`;
}

/** Ask-board-style local view: only exact mailbox results count; never wake or poll agents. */
export function formatTaskBoard(team: TeamState): string {
  const scope = teamScope(team);
  const owner = memberOf(team, "planner");
  if (!owner?.sessionId) throw new Error("Task board requires a registered Lead session.");
  const pause = readDispatchPause(team);
  const lines = ["Herdr task board", pause?.kind === "paused" ? `Dispatch paused: ${oneLine(pause.reason, 140)}` :
    pause ? "Dispatch paused: unreadable pause state; use /herdr-dispatch resume to clear it explicitly." : "Dispatch open"];
  const pending: BoardRow[] = [];
  const finished: BoardRow[] = [];
  const warnings: string[] = [];
  for (const role of Object.keys(TERMINAL_NAMES) as WorkerRole[]) {
    const box = new TaskMailbox({ root: taskMailboxRoot(), teamScope: scope, memberRole: role, create: false });
    try {
      const snapshot = box.snapshot();
      const results = new Map(snapshot.results.map((result) => [result.attemptId, result]));
      const member = memberOf(team, role);
      for (const assignment of snapshot.assignments) {
        const data = record(assignment.data);
        const routing = record(data?.routing);
        if (routing?.version !== 1 || routing.ownerSessionId !== owner.sessionId || routing.ownerTerminal !== owner.terminal ||
            routing.tab !== team.tab || routing.space !== team.space || routing.teamCreatedAt !== team.createdAt) {
          if (snapshot.active?.attemptId === assignment.attemptId) warnings.push(`- ${role} is reserved by an assignment outside this planner session or team generation.`);
          continue;
        }
        const result = results.get(assignment.attemptId);
        const row = { assignment, result, workId: typeof data?.workId === "string" ? data.workId : undefined,
          routeChanged: !member?.sessionId || routing.memberSessionId !== member.sessionId || routing.memberTerminal !== member.terminal };
        (result ? finished : pending).push(row);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") warnings.push(`- ${role} history is unreadable.`);
    }
  }
  finished.sort((a, b) => Date.parse(b.result!.finishedAt) - Date.parse(a.result!.finishedAt));
  const attention = finished.filter((row) => row.result!.outcome !== "completed");
  const completed = finished.filter((row) => row.result!.outcome === "completed");
  const add = (heading: string, rows: string[]) => { if (rows.length) lines.push("", heading, ...rows); };
  add("NEEDS ATTENTION (LATEST)", [...warnings, ...pending.filter((row) => row.routeChanged).map(displayRow), ...attention.slice(0, RECENT_LIMIT).map(displayRow)]);
  add("PENDING", pending.filter((row) => !row.routeChanged).map(displayRow));
  add("RECENT COMPLETIONS", completed.slice(0, RECENT_LIMIT).map(displayRow));
  if (lines.length === 2) lines.push("No assignments recorded for this planner session.");
  return lines.join("\n");
}
