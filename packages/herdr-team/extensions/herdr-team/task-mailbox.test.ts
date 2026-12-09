import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test, type TestContext } from "node:test";
import { TaskMailbox, TaskMailboxError, type TaskAssignment } from "./task-mailbox.ts";

const execute = promisify(execFile);
const moduleUrl = new URL("./task-mailbox.ts", import.meta.url).href;
const loader = fileURLToPath(new URL("../../scripts/test-loader.mjs", import.meta.url));

function mailbox(t: TestContext, role = "worker-grok"): TaskMailbox {
  const root = mkdtempSync(join(tmpdir(), "herdr-mailbox-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return new TaskMailbox({ root, teamScope: "team-123", memberRole: role });
}
function options(box: TaskMailbox) {
  return { root: join(box.directory, "../.."), teamScope: box.teamScope, memberRole: box.memberRole };
}
function code(expected: string) {
  return (error: unknown) => error instanceof TaskMailboxError && error.code === expected;
}
async function child(box: TaskMailbox, operation: string, argument: unknown = {}) {
  const script = `import {TaskMailbox} from ${JSON.stringify(moduleUrl)};
    const box = new TaskMailbox(JSON.parse(process.argv[1]));
    const arg = JSON.parse(process.argv[2]);
    try { console.log(JSON.stringify(${operation})); }
    catch (error) { if (!error.code) throw error; console.log(JSON.stringify({error: error.code})); }`;
  const result = await execute(process.execPath, ["--import", loader, "--input-type=module", "--eval", script,
    JSON.stringify(options(box)), JSON.stringify(argument)], { timeout: 20_000 });
  return JSON.parse(result.stdout.trim());
}
function result(assignment: TaskAssignment) {
  return { ...assignment, outcome: "completed" as const, summary: "Artifact built and handed off." };
}

test("structured assignments and terminal outcomes persist across independent instances", (t) => {
  const box = mailbox(t);
  assert.deepEqual(box.snapshot(), { sequence: 0, assignments: [], results: [] });
  const assignment = box.assign({ assignmentId: "task-1", instructions: "Build once.", data: { source: "a.xlsx", values: [1, true, null] } });
  assert.match(assignment.attemptId, /^[0-9a-f-]{36}$/);
  const restarted = new TaskMailbox(options(box));
  assert.deepEqual(restarted.snapshot().active, assignment);
  assert.deepEqual(restarted.snapshot().active?.data, { source: "a.xlsx", values: [1, true, null] });
  assert.equal(restarted.complete(result(assignment)).accepted, true);
  assert.equal(new TaskMailbox(options(box)).snapshot().active, undefined);
  assert.equal(box.snapshot().results[0].outcome, "completed");
  const failed = box.assign({ assignmentId: "task-2", instructions: "Try the new task." });
  assert.equal(box.complete({ ...failed, outcome: "failed", summary: "Renderer exited 1; not finished." }).accepted, true);
  const cancelled = box.assign({ assignmentId: "task-3", instructions: "An abandoned attempt." });
  assert.equal(box.complete({ ...cancelled, outcome: "cancelled", summary: "Planner explicitly cancelled abandoned work." }).accepted, true);
  const next = box.assign({ assignmentId: "task-4", instructions: "Replacement assignment." });
  assert.notEqual(next.attemptId, cancelled.attemptId);
  assert.equal(box.snapshot().sequence, 7);
});

test("active reservation rejects duplicate and competing assignments", (t) => {
  const box = mailbox(t);
  const assignment = box.assign({ assignmentId: "task-1", instructions: "One task." });
  assert.throws(() => box.assign({ assignmentId: "task-1", instructions: "Duplicate." }), code("duplicate-assignment"));
  assert.throws(() => new TaskMailbox(options(box)).assign({ assignmentId: "task-2", instructions: "Competing." }), code("busy"));
  box.complete(result(assignment));
  assert.throws(() => new TaskMailbox(options(box)).assign({ assignmentId: "task-1", instructions: "No ID reuse after restart." }), code("duplicate-assignment"));
});

test("scope/role namespaces are validated and isolated", (t) => {
  const box = mailbox(t);
  const root = options(box).root;
  for (const segment of ["", "../escape", "/absolute", ".", "role/name", "has space", "x".repeat(129)]) {
    assert.throws(() => new TaskMailbox({ root, teamScope: segment, memberRole: "worker-grok" }), code("invalid-input"));
    assert.throws(() => new TaskMailbox({ root, teamScope: "team", memberRole: segment }), code("invalid-input"));
  }
  const assignment = box.assign({ assignmentId: "same-id", instructions: "Role one." });
  const otherRole = new TaskMailbox({ root, teamScope: box.teamScope, memberRole: "worker-deepseek" });
  const otherTeam = new TaskMailbox({ root, teamScope: "team-456", memberRole: box.memberRole });
  assert.equal(otherRole.assign({ assignmentId: "same-id", instructions: "Role two." }).assignmentId, "same-id");
  assert.equal(otherTeam.assign({ assignmentId: "same-id", instructions: "Other team." }).assignmentId, "same-id");
  assert.deepEqual(otherRole.complete(result(assignment)), { accepted: false, reason: "identity-mismatch" });
  assert.deepEqual(otherTeam.complete(result(assignment)), { accepted: false, reason: "identity-mismatch" });
});

test("out-of-order, wrong-attempt, wrong-assignment, duplicate, and late results cannot advance state", (t) => {
  const box = mailbox(t);
  const unknown = { teamScope: box.teamScope, memberRole: box.memberRole, assignmentId: "unknown", attemptId: "unknown", outcome: "completed" as const, summary: "Too early." };
  assert.deepEqual(box.complete(unknown), { accepted: false, reason: "stale" });
  const assignment = box.assign({ assignmentId: "task-1", instructions: "First task." });
  assert.deepEqual(box.complete({ ...result(assignment), attemptId: "wrong" }), { accepted: false, reason: "stale" });
  assert.deepEqual(box.complete({ ...result(assignment), assignmentId: "wrong" }), { accepted: false, reason: "stale" });
  assert.equal(box.snapshot().sequence, 1);
  assert.equal(box.complete(result(assignment)).accepted, true);
  const next = box.assign({ assignmentId: "task-2", instructions: "Next task." });
  assert.deepEqual(box.complete({ ...result(assignment), outcome: "failed", summary: "Contradictory late result." }), { accepted: false, reason: "duplicate" });
  assert.deepEqual(box.complete({ ...result(next), attemptId: assignment.attemptId }), { accepted: false, reason: "stale" });
  assert.deepEqual(box.snapshot().active, next);
  assert.equal(box.snapshot().results[0].outcome, "completed");
  assert.equal(box.snapshot().sequence, 3);
});

test("independent processes concurrently reserve exactly one active assignment", async (t) => {
  const box = mailbox(t);
  const replies = await Promise.all(Array.from({ length: 6 }, (_, i) => child(box,
    "box.assign(arg)", { assignmentId: `task-${i}`, instructions: "Concurrent work." })));
  assert.equal(replies.filter((reply) => reply.attemptId).length, 1);
  assert.equal(replies.filter((reply) => reply.error === "busy").length, 5);
  assert.equal(box.snapshot().assignments.length, 1);
  assert.equal(box.snapshot().sequence, 1);
});

test("concurrent duplicate assignment and result publication each commit once", async (t) => {
  const box = mailbox(t);
  const assignments = await Promise.all(Array.from({ length: 5 }, () => child(box,
    "box.assign(arg)", { assignmentId: "same-task", instructions: "Concurrent duplicate." })));
  assert.equal(assignments.filter((reply) => reply.attemptId).length, 1);
  assert.equal(assignments.filter((reply) => reply.error === "duplicate-assignment").length, 4);
  const assignment = box.snapshot().active!;
  const receipts = await Promise.all(Array.from({ length: 5 }, (_, i) => child(box,
    "box.complete(arg)", { ...result(assignment), summary: `Result ${i}` })));
  assert.equal(receipts.filter((receipt) => receipt.accepted).length, 1);
  assert.equal(receipts.filter((receipt) => receipt.reason === "duplicate").length, 4);
  assert.equal(box.snapshot().sequence, 2);
  assert.equal(box.snapshot().results.length, 1);
});

test("process restart recovers active reservations and results; unpublished crash debris is ignored", async (t) => {
  const box = mailbox(t);
  const assignment = await child(box, "box.assign(arg)", { assignmentId: "restart-task", instructions: "Resume with original identity." });
  writeFileSync(join(box.directory, ".interrupted.tmp"), '{"partial":');
  const snapshot = await child(box, "box.snapshot()");
  assert.deepEqual(snapshot.active, assignment);
  assert.equal((await child(box, "box.assign(arg)", { assignmentId: "other-task", instructions: "Must not steal." })).error, "busy");
  assert.equal((await child(box, "box.complete(arg)", result(assignment))).accepted, true);
  const recovered = await child(box, "box.snapshot()");
  assert.equal(recovered.active, undefined);
  assert.equal(recovered.results.length, 1);
  assert.deepEqual(await child(box, "box.complete(arg)", result(assignment)), { accepted: false, reason: "duplicate" });
  const committed = readdirSync(box.directory).filter((name) => name.endsWith(".json"));
  assert.equal(committed.length, 2);
  for (const name of committed) assert.equal(JSON.parse(readFileSync(join(box.directory, name), "utf8")).schemaVersion, 1);
});

test("corrupt/noncontiguous records fail closed rather than releasing reservations", (t) => {
  const box = mailbox(t);
  box.assign({ assignmentId: "task-1", instructions: "Reserved." });
  writeFileSync(join(box.directory, "0000000000000002.json"), '{"partial":');
  assert.throws(() => new TaskMailbox(options(box)).snapshot(), code("corrupt-state"));
  assert.throws(() => box.assign({ assignmentId: "task-2", instructions: "Must not run." }), code("corrupt-state"));
  rmSync(join(box.directory, "0000000000000002.json"));
  writeFileSync(join(box.directory, "0000000000000003.json"), JSON.stringify({ schemaVersion: 1, sequence: 3 }));
  assert.throws(() => box.snapshot(), code("corrupt-state"));
});

test("invalid payloads and missing failure explanations never publish partial records", (t) => {
  const box = mailbox(t);
  assert.throws(() => box.assign({ assignmentId: " ", instructions: "Task." }), code("invalid-input"));
  assert.throws(() => box.assign({ assignmentId: "task", instructions: "Task.", data: NaN }), code("invalid-input"));
  const assignment = box.assign({ assignmentId: "task", instructions: "Task." });
  assert.throws(() => box.complete({ ...assignment, outcome: "failed", summary: " " }), code("invalid-input"));
  assert.equal(box.snapshot().sequence, 1);
  assert.deepEqual(box.snapshot().active, assignment);
});
