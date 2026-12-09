import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  describeDuty,
  dutiesFromEntries,
  formatElapsed,
  paneActivity,
  phaseText,
  type TrafficEntryLike,
} from "./activity.ts";
import { TRAFFIC_TYPE, type TrafficData } from "./traffic.ts";

const T0 = "2026-01-01T10:00:00.000Z";
const at = (seconds: number) => new Date(Date.parse(T0) + seconds * 1000).toISOString();

function traffic(data: Partial<TrafficData> & Pick<TrafficData, "direction" | "role">): TrafficEntryLike {
  return {
    type: "custom",
    customType: TRAFFIC_TYPE,
    data: { body: "", at: T0, ...data } as TrafficData,
  };
}

test("the newest delegation per role becomes that member's duty", () => {
  const duties = dutiesFromEntries(
    [
      traffic({ direction: "out", role: "worker-grok", taskId: "T1", body: "wire the parser", at: at(0) }),
      traffic({ direction: "out", role: "worker-grok", taskId: "T2", body: "fix   the\n parser tests", at: at(120) }),
      traffic({ direction: "out", role: "reviewer", taskId: "T3", body: "review activity.ts", at: at(180) }),
    ],
    TRAFFIC_TYPE,
  );
  assert.equal(duties["worker-grok"]?.taskId, "T2");
  assert.equal(duties["worker-grok"]?.scope, "fix the parser tests");
  assert.equal(duties["worker-grok"]?.assignedAt, at(120));
  assert.equal(duties.reviewer?.taskId, "T3");
  assert.equal(duties["worker-deepseek"], undefined);
});

test("a report is noted on the duty it belongs to", () => {
  const duties = dutiesFromEntries(
    [
      traffic({ direction: "out", role: "reviewer", taskId: "T3", body: "review", at: at(0) }),
      traffic({ direction: "in", role: "reviewer", body: "Reviewer | T3 | pass", at: at(300) }),
    ],
    TRAFFIC_TYPE,
  );
  assert.equal(duties.reviewer?.reportedAt, at(300));
});

test("a report older than the assignment, or with no assignment, is ignored", () => {
  const duties = dutiesFromEntries(
    [
      traffic({ direction: "in", role: "worker-grok", body: "stray report", at: at(10) }),
      traffic({ direction: "out", role: "worker-grok", taskId: "T4", body: "work", at: at(100) }),
      traffic({ direction: "in", role: "worker-grok", body: "old report", at: at(50) }),
    ],
    TRAFFIC_TYPE,
  );
  assert.equal(duties["worker-grok"]?.reportedAt, undefined);
});

test("entries from other extensions or roles do not leak into the duties", () => {
  const duties = dutiesFromEntries(
    [
      { type: "custom", customType: "someone-else", data: { direction: "out", role: "reviewer", body: "x" } },
      { type: "message", customType: TRAFFIC_TYPE, data: { direction: "out", role: "reviewer", body: "x" } },
      { type: "custom", customType: TRAFFIC_TYPE, data: { direction: "out", role: "intruder", body: "x" } },
      { type: "custom", customType: TRAFFIC_TYPE, data: null },
    ],
    TRAFFIC_TYPE,
  );
  assert.deepEqual(duties, {});
});

test("late task IDs, wrong attempts and legacy messages never complete a structured duty", () => {
  const outbound = traffic({ direction: "out", role: "worker-grok", taskId: "T5", attemptId: "attempt-new", structured: true, at: at(100) });
  const result = (taskId: string, attemptId: string): TrafficEntryLike => ({ type: "custom_message", customType: "herdr-task-result", details: {
    identity: { memberRole: "worker-grok", assignmentId: taskId, attemptId }, result: { finishedAt: at(200) },
  } });
  const ignored = dutiesFromEntries([outbound, traffic({ direction: "in", role: "worker-grok", taskId: "T5", body: "T5 | done", at: at(150) }), result("T4", "attempt-new"), result("T5", "attempt-old")], TRAFFIC_TYPE);
  assert.equal(ignored["worker-grok"]?.reportedAt, undefined);
  const exact = dutiesFromEntries([outbound, result("T5", "attempt-new")], TRAFFIC_TYPE);
  assert.equal(exact["worker-grok"]?.reportedAt, at(200));
  const legacy = dutiesFromEntries([traffic({ direction: "out", role: "reviewer", taskId: "T6" }), traffic({ direction: "in", role: "reviewer", taskId: "T5", at: at(10) })], TRAFFIC_TYPE);
  assert.equal(legacy.reviewer?.reportedAt, undefined);
});

test("durations stay short and readable", () => {
  assert.equal(formatElapsed(4_000), "4s");
  assert.equal(formatElapsed(128_000), "2m 8s");
  assert.equal(formatElapsed(120_000), "2m");
  assert.equal(formatElapsed(3_900_000), "1h 5m");
  assert.equal(formatElapsed(-5), "0s");
});

test("the phase reads hc's state and counts up from the last status change", () => {
  const now = Date.parse(T0) + 128_000;
  assert.equal(phaseText("live", "working", Date.parse(T0), now), "working 2m 8s");
  assert.equal(phaseText("live", "done", Date.parse(T0), now), "idle 2m 8s");
  assert.equal(phaseText("live", "done", undefined, now), "idle");
  assert.equal(phaseText("missing", "-", undefined, now), "missing");
  assert.equal(phaseText("finished", "-", undefined, now), "exited");
});

test("a duty line carries the task, its scope and how long it has been open", () => {
  const now = Date.parse(T0) + 360_000;
  const line = describeDuty({ taskId: "T3", scope: "review the sidebar diff", assignedAt: T0 }, now);
  assert.equal(line, "T3 · review the sidebar diff (assigned 6m ago)");
  const reported = describeDuty({ taskId: "T3", scope: "review", assignedAt: T0, reportedAt: at(300) }, now);
  assert.equal(reported, "T3 · review (assigned 6m ago, reported 1m ago)");
  assert.equal(describeDuty(undefined), undefined);
});

test("long scopes are truncated instead of wrapping the status table", () => {
  const scope = "x".repeat(200);
  const line = describeDuty({ scope, assignedAt: T0 }, Date.parse(T0)) ?? "";
  assert.ok(line.includes("..."), line);
  assert.ok(line.length < 120, line);
});

// Screens below were captured from real pi panes in Herdr.
const reviewerScreen = [
  " Look for real defects: broken behaviour, missed",
  " requirements, unsafe edge cases. Skip style opinions",
  " unless they hide a bug.",
  " Report verdict first, then findings with file:line:",
  " hc send t5n \"Reviewer | <TASK-ID> | pass or fail |",
  " findings | blocking issues\".",
  "                                               [Copy]",
  "",
  " > TPS 1.9 tok/s | ~ TTFT 10.3s | + 10.3s | ↑ 21k | ↓",
  " 20 | $ $2.01/M",
  "",
  "╭────────────────────────────────────────────────────╮",
  "│                                                    │",
  "╰────────────────────────────────────────────────────╯",
  "@ ~ s reviewer + done 10s                       # 4.2%",
  "M · Openai-codex · GPT-6.1 ... ↑ 21k | ↓ 20 | $ $0.042",
  "& Codex S ░░░░░░░░ 0% ⟳ 5h W ░░░░░░░░ 0% ⟳ 7d | herdr",
  "4 panes | 2026-12-02 10:37",
].join("\n");

test("pane activity skips borders and footer counters to find the last content line", () => {
  const activity = paneActivity(reviewerScreen);
  assert.ok(activity?.startsWith("Report verdict first, then findings with file:line:"), activity);
  assert.ok(activity?.includes('hc send t5n "Reviewer | <TASK-ID> | pass or fail'), activity);
  assert.ok(!/[│╭╰]|tok\/s|\d+%/.test(activity ?? ""), activity);
});

test("a pane that only shows a fresh session reports nothing useful", () => {
  const idle = [
    "│   Let's build something great     │ /preview-clear-…│",
    "│   xai/grok-4.7 · medium effort    │                 │",
    " Model scope: deepseek-flash, gpt-6.2-astra,",
    " grok-4.6 ↓ Jump to latest message · Ctrl+End",
    "",
    "╭─────────────────────────────────────────────────────╮",
    "│                                                     │",
    "╰─────────────────────────────────────────────────────╯",
    "@ ~ s worker-grok + done 8s                      # 6.2%",
    "M... ↑ 31k (U 30k + R 1.2k) | ↓ 556 | c 3.8% | $ $0.063",
    "& herdr 4 panes | 2026-12-02 10:37",
    "[hc] incomplete: older output may be missing",
  ].join("\n");
  assert.equal(paneActivity(idle), undefined);
});

test("ansi escapes and the hc working note never reach the activity line", () => {
  const screen = [
    "\u001b[2m\u001b[1mEditing extensions/herdr-team/team.ts\u001b[0m",
    "╭── ⠴ Working ─────────────────────────────────────────",
    "[hc] only its screen: it is working; read again once it stops for its history",
  ].join("\n");
  assert.equal(paneActivity(screen), "Editing extensions/herdr-team/team.ts");
});
