import { watch } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { hcSend } from "./herdr";
import { readDispatchPause } from "./dispatch-pause";
import { memberOf, teamScope, type TeamState } from "./state";
import { TaskMailbox, type TaskAssignment, type TaskResult } from "./task-mailbox";
import { formatAssignmentEnvelope, taskAssignmentData, taskMailboxRoot } from "./task-runtime";
import type { ReviewPolicy } from "./review-policy";
import type { ResolvedTarget } from "./team";

export interface DelegatedTask {
  taskId: string;
  scope: string;
  acceptance?: string;
  notes?: string;
  workId: string;
  reviewPolicy: ReviewPolicy;
}
export interface DispatchReceipt { role: string; terminal: string; assignmentId: string; attemptId: string; state: "dispatched" | "failed" | "cancelled"; error?: string }
const ROLES = ["reviewer", "worker-deepseek", "worker-grok"] as const;
export function mailboxFor(team: TeamState, role: string): TaskMailbox {
  return new TaskMailbox({ root: taskMailboxRoot(), teamScope: teamScope(team), memberRole: role });
}

/** Reserve all targets synchronously BEFORE sending anything. There is no blind resend. */
export async function dispatchTask(
  pi: ExtensionAPI, ctx: ExtensionContext, team: TeamState, targets: ResolvedTarget[], task: DelegatedTask,
  signal?: AbortSignal,
): Promise<DispatchReceipt[]> {
  const owner = memberOf(team, "planner");
  if (!owner?.sessionId || owner.sessionId !== ctx.sessionManager.getSessionId()) throw new Error("Lead session identity changed; register membership before delegating.");
  if (!task.taskId.trim() || !task.scope.trim() || !task.workId.trim()) throw new Error("taskId, scope and stable workId are required.");
  if (readDispatchPause(team)) throw new Error("New Herdr assignments are paused. Nothing was reserved or sent. Only the planner's /herdr-dispatch resume command can reopen dispatch; do not bypass it.");
  const all = ROLES.map((role) => mailboxFor(team, role).snapshot());
  if (all.some((state) => state.assignments.some((assignment) => assignment.assignmentId === task.taskId))) throw new Error(`Task ID ${task.taskId} already exists in this team; use a new task ID.`);
  if (targets.some((target) => target.role === "reviewer")) {
    throw new Error("Reviewer delegation is forbidden: this workflow has no reviewer. Nothing was reserved, sent, or cancelled.");
  }
  const prepared = targets.map((target) => {
    const member = team.members.find((member) => member.terminal === target.terminal && member.role === target.role);
    if (!member || member.role === "planner" || !ROLES.includes(member.role)) throw new Error("Only named registered teammates may receive assignments.");
    if (member.protocolVersion !== 1) throw new Error(`${member.role} has not registered structured protocol v1. Reload the Lead AND that teammate pane once (preserves the conversation), then retry with a new task ID; nothing was dispatched.`);
    const box = mailboxFor(team, member.role);
    if (box.snapshot().active) throw new Error(`${member.role} is busy; wait for its result or explicitly /herdr-cancel ${member.role}.`);
    const data = taskAssignmentData(team, member, { reviewPolicy: task.reviewPolicy, workId: task.workId, rootWorkId: task.workId });
    return { target, box, data };
  });
  if (signal?.aborted) throw new Error("Delegation cancelled before reservation; nothing was sent.");
  const reservations: Array<typeof prepared[number] & { assignment: TaskAssignment }> = [];
  try {
    for (const item of prepared) {
      const instructions = [task.scope, task.acceptance ? `Acceptance: ${task.acceptance}` : "", task.notes ? `Context: ${task.notes}` : ""].filter(Boolean).join("\n");
      reservations.push({ ...item, assignment: item.box.assign({ assignmentId: task.taskId, instructions, data: item.data }) });
    }
  } catch (error) {
    for (const item of reservations) item.box.complete({ ...item.assignment, outcome: "cancelled", summary: `Broadcast reservation aborted before any send: ${String(error)}` });
    throw error;
  }
  return Promise.all(reservations.map(async ({ target, box, assignment }) => {
    const receipt = { role: assignment.memberRole, terminal: target.terminal, assignmentId: assignment.assignmentId, attemptId: assignment.attemptId };
    try {
      if (signal?.aborted) throw new Error("dispatch cancelled before send");
      await hcSend(pi, target.terminal, formatAssignmentEnvelope(assignment), signal);
      return { ...receipt, state: "dispatched" as const };
    } catch (error) {
      const detail = `${signal?.aborted ? "Dispatch cancelled" : "Dispatch failed"}: ${error instanceof Error ? error.message : String(error)}. No automatic retry; delivery may be uncertain. Inspect the pane before assigning a NEW task ID.`;
      const state = signal?.aborted ? "cancelled" as const : "failed" as const;
      const result = box.complete({ ...assignment, outcome: state, summary: detail });
      return { ...receipt, state, error: `${detail}${result.accepted ? "" : ` Exact attempt already settled (${result.reason}).`}` };
    }
  }));
}

/** Event-driven optional wait. One deadline for every target, exact attempts, no LLM polling. */
export async function waitForTaskResults(
  team: TeamState, roles: string[], timeoutMs: number, signal?: AbortSignal,
): Promise<{ results: TaskResult[]; pending: string[]; cancelled: boolean }> {
  const items = roles.map((role) => {
    const box = mailboxFor(team, role); const state = box.snapshot();
    return { role, box, assignment: state.active ?? state.assignments.at(-1) };
  });
  return new Promise((resolve, reject) => {
    const watchers: ReturnType<typeof watch>[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    const cleanup = () => { if (timer) clearTimeout(timer); for (const watcher of watchers) watcher.close(); signal?.removeEventListener("abort", abort); };
    const finish = (cancelled = false, timedOut = false) => {
      if (done) return;
      try {
        const results: TaskResult[] = []; const pending: string[] = [];
        for (const item of items) {
          const result = item.assignment && item.box.snapshot().results.find((result) => result.assignmentId === item.assignment!.assignmentId && result.attemptId === item.assignment!.attemptId);
          if (result) results.push(result); else if (item.assignment) pending.push(`${item.role}: ${item.assignment.assignmentId} / ${item.assignment.attemptId}`);
        }
        if (!cancelled && !timedOut && results.length === 0 && pending.length) return;
        done = true; cleanup(); resolve({ results, pending, cancelled });
      } catch (error) { done = true; cleanup(); reject(error); }
    };
    const abort = () => finish(true);
    if (signal?.aborted) { finish(true); return; }
    signal?.addEventListener("abort", abort, { once: true });
    for (const item of items) {
      const watcher = watch(item.box.directory, { persistent: false }, () => finish());
      watcher.on("error", (error) => { if (!done) { done = true; cleanup(); reject(error); } });
      watchers.push(watcher);
    }
    timer = setTimeout(() => finish(false, true), Math.max(0, timeoutMs));
    finish(); // Also closes the watch-vs-read race and returns already committed results immediately.
  });
}
