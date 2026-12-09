import { randomUUID } from "node:crypto";
import {
  closeSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

export type MailboxJson = null | boolean | number | string | MailboxJson[] | { [key: string]: MailboxJson };
export type TaskOutcome = "completed" | "failed" | "cancelled";

export interface TaskIdentity {
  teamScope: string;
  /** Stable role, not a transient terminal ID. */
  memberRole: string;
  assignmentId: string;
  attemptId: string;
}
export interface TaskAssignment extends TaskIdentity {
  instructions: string;
  data?: MailboxJson;
  assignedAt: string;
}
export interface TaskResultInput extends TaskIdentity {
  outcome: TaskOutcome;
  summary: string;
  data?: MailboxJson;
}
export interface TaskResult extends TaskResultInput { finishedAt: string }
export interface MailboxSnapshot {
  sequence: number;
  active?: TaskAssignment;
  assignments: TaskAssignment[];
  results: TaskResult[];
}
export type ResultReceipt =
  | { accepted: true; result: TaskResult }
  | { accepted: false; reason: "identity-mismatch" | "duplicate" | "stale" };
export type MailboxErrorCode = "invalid-input" | "busy" | "duplicate-assignment" | "corrupt-state" | "contention";
export class TaskMailboxError extends Error {
  readonly code: MailboxErrorCode;
  constructor(code: MailboxErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = "TaskMailboxError";
  }
}

type MailboxEvent = { schemaVersion: 1; sequence: number } & (
  | { type: "assigned"; assignment: TaskAssignment }
  | { type: "result"; result: TaskResult }
);

function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new TaskMailboxError("invalid-input", message);
}
function scopePart(value: string): void {
  requireValue(typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value),
    "Team scope and member role must be 1-128 ASCII letters, digits, underscores, or hyphens; start with a letter or digit.");
}
function text(value: unknown, name: string): asserts value is string {
  requireValue(typeof value === "string" && value.trim().length > 0, `${name} must be a nonempty string.`);
}
function json(value: unknown, depth = 0): void {
  requireValue(depth <= 64, "JSON payload exceeds 64 levels.");
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") { requireValue(Number.isFinite(value), "JSON numbers must be finite."); return; }
  requireValue(typeof value === "object" && value !== null, "Payload must contain only JSON values.");
  requireValue(Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null,
    "Payload must contain only plain JSON objects.");
  for (const item of Object.values(value)) json(item, depth + 1);
}
function identity(value: TaskIdentity): void {
  scopePart(value.teamScope);
  scopePart(value.memberRole);
  text(value.assignmentId, "assignmentId");
  text(value.attemptId, "attemptId");
}
function same(a: TaskIdentity, b: TaskIdentity): boolean {
  return a.teamScope === b.teamScope && a.memberRole === b.memberRole &&
    a.assignmentId === b.assignmentId && a.attemptId === b.attemptId;
}
function validateRecord(record: TaskAssignment | TaskResult, type: "assigned" | "result"): void {
  requireValue(typeof record === "object" && record !== null, "Missing event record.");
  identity(record);
  if (record.data !== undefined) json(record.data);
  const timestamp = type === "assigned" ? (record as TaskAssignment).assignedAt : (record as TaskResult).finishedAt;
  requireValue(typeof timestamp === "string" && Number.isFinite(Date.parse(timestamp)), "Invalid event timestamp.");
  if (type === "assigned") text((record as TaskAssignment).instructions, "instructions");
  else {
    text((record as TaskResult).summary, "summary");
    requireValue(["completed", "failed", "cancelled"].includes((record as TaskResult).outcome), "Invalid terminal outcome.");
  }
}

/**
 * Small, synchronous, same-machine mailbox. Each immutable numbered event is both
 * a durable record and an exclusive state transition (an assignment reserves the
 * role until a terminal result). Writers fsync a private file, then hard-link it
 * to the next sequence number with no overwrite. Losers reload and retry.
 *
 * No lease expiry, automatic retry, takeover, callbacks, or CLI integration. A
 * restarted worker resumes snapshot().active with its ORIGINAL attemptId. Cancel
 * an abandoned attempt explicitly before assigning a NEW assignmentId. IDs may
 * never be reused in this team/role; every accepted assignment gets a fresh UUID.
 *
 * The root must be a trusted LOCAL filesystem supporting hard links and fsync;
 * not a network share or an untrusted writable directory. Do not delete committed
 * events. Orphan hidden .tmp files are harmless and ignored after a crash. If an
 * I/O error occurs after publication, snapshot() determines whether it committed.
 */
export class TaskMailbox {
  readonly teamScope: string;
  readonly memberRole: string;
  readonly directory: string;

  constructor(options: { root: string; teamScope: string; memberRole: string; create?: boolean }) {
    scopePart(options.teamScope);
    scopePart(options.memberRole);
    text(options.root, "root");
    this.teamScope = options.teamScope;
    this.memberRole = options.memberRole;
    this.directory = join(resolve(options.root), this.teamScope, this.memberRole);
    if (options.create === false) return; // Open existing history without touching the filesystem.
    // Fsync newly created directories and their parents before publishing records.
    const root = resolve(options.root);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    for (let directory = root; ; directory = dirname(directory)) {
      this.syncDirectory(directory);
      if (dirname(directory) === directory) break;
    }
    for (const directory of [join(root, this.teamScope), this.directory]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      this.syncDirectory(directory);
      // Always sync the parent, even if a concurrent constructor created this entry.
      this.syncDirectory(dirname(directory));
    }
  }

  /** Replay all immutable events. No process-local state is needed for recovery. */
  snapshot(): MailboxSnapshot {
    const state: MailboxSnapshot = { sequence: 0, assignments: [], results: [] };
    const names = readdirSync(this.directory).filter((name) => !name.startsWith("."));
    names.sort();
    try {
      for (const name of names) {
        requireValue(/^\d{16}\.json$/.test(name), `Unexpected mailbox file: ${name}`);
        const event = JSON.parse(readFileSync(join(this.directory, name), "utf8")) as MailboxEvent;
        requireValue(event.schemaVersion === 1 && Number.isSafeInteger(event.sequence) &&
          event.sequence === state.sequence + 1 && name === this.eventName(event.sequence), "Non-contiguous or unsupported event.");
        requireValue(event.type === "assigned" || event.type === "result", "Unknown event type.");
        const record = event.type === "assigned" ? event.assignment : event.result;
        validateRecord(record, event.type);
        requireValue(record.teamScope === this.teamScope && record.memberRole === this.memberRole, "Event namespace mismatch.");
        if (event.type === "assigned") {
          requireValue(!state.active, "Overlapping assignments.");
          requireValue(!state.assignments.some((a) => a.assignmentId === event.assignment.assignmentId ||
            a.attemptId === event.assignment.attemptId), "Repeated assignment or attempt ID.");
          state.assignments.push(event.assignment);
          state.active = event.assignment;
        } else {
          requireValue(state.active && same(state.active, event.result), "Result does not match the active assignment.");
          state.results.push(event.result);
          delete state.active;
        }
        state.sequence = event.sequence;
      }
    } catch (error) {
      throw new TaskMailboxError("corrupt-state", `Cannot replay mailbox: ${error instanceof Error ? error.message : String(error)}`);
    }
    return state;
  }

  /** Atomically reserve an idle role. Duplicate IDs are rejected even after completion. */
  assign(input: { assignmentId: string; instructions: string; data?: MailboxJson }): TaskAssignment {
    text(input.assignmentId, "assignmentId");
    text(input.instructions, "instructions");
    if (input.data !== undefined) json(input.data);
    const assignment: TaskAssignment = {
      teamScope: this.teamScope, memberRole: this.memberRole,
      assignmentId: input.assignmentId, attemptId: randomUUID(), instructions: input.instructions,
      ...(input.data === undefined ? {} : { data: input.data }), assignedAt: new Date().toISOString(),
    };
    for (let retry = 0; retry < 64; retry++) {
      const state = this.snapshot();
      if (state.assignments.some((a) => a.assignmentId === input.assignmentId)) {
        throw new TaskMailboxError("duplicate-assignment", `Assignment ${input.assignmentId} was already reserved.`);
      }
      if (state.active) throw new TaskMailboxError("busy", `Role ${this.memberRole} is busy with ${state.active.assignmentId}.`);
      if (this.append({ schemaVersion: 1, sequence: state.sequence + 1, type: "assigned", assignment })) {
        return JSON.parse(JSON.stringify(assignment)) as TaskAssignment;
      }
    }
    throw new TaskMailboxError("contention", "Mailbox changed too often; reload and try again.");
  }

  /** First matching terminal result wins. Duplicates/late/wrong-identity results never mutate state. */
  complete(input: TaskResultInput): ResultReceipt {
    identity(input);
    if (input.teamScope !== this.teamScope || input.memberRole !== this.memberRole) {
      return { accepted: false, reason: "identity-mismatch" };
    }
    text(input.summary, "summary");
    requireValue(["completed", "failed", "cancelled"].includes(input.outcome), "Invalid terminal outcome.");
    if (input.data !== undefined) json(input.data);
    const result: TaskResult = {
      teamScope: input.teamScope, memberRole: input.memberRole,
      assignmentId: input.assignmentId, attemptId: input.attemptId,
      outcome: input.outcome, summary: input.summary,
      ...(input.data === undefined ? {} : { data: input.data }), finishedAt: new Date().toISOString(),
    };
    for (let retry = 0; retry < 64; retry++) {
      const state = this.snapshot();
      if (state.results.some((record) => same(record, input))) return { accepted: false, reason: "duplicate" };
      if (!state.active || !same(state.active, input)) return { accepted: false, reason: "stale" };
      if (this.append({ schemaVersion: 1, sequence: state.sequence + 1, type: "result", result })) {
        return { accepted: true, result: JSON.parse(JSON.stringify(result)) as TaskResult };
      }
    }
    throw new TaskMailboxError("contention", "Mailbox changed too often; reload and try again.");
  }

  private eventName(sequence: number): string {
    requireValue(Number.isSafeInteger(sequence) && sequence > 0, "Mailbox sequence exhausted.");
    return `${String(sequence).padStart(16, "0")}.json`;
  }

  private syncDirectory(directory: string): void {
    const fd = openSync(directory, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  private append(event: MailboxEvent): boolean {
    const temporary = join(this.directory, `.${randomUUID()}.tmp`);
    const fd = openSync(temporary, "wx", 0o600);
    try {
      try { writeFileSync(fd, `${JSON.stringify(event)}\n`, "utf8"); fsyncSync(fd); }
      finally { closeSync(fd); }
      try { linkSync(temporary, join(this.directory, this.eventName(event.sequence))); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw error;
      }
      // The event is now atomically visible, including to other processes.
      this.syncDirectory(this.directory);
      return true;
    } finally {
      unlinkSync(temporary);
    }
  }
}
