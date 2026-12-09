import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { TeamState } from "./state.ts";
import type { LeadWorkerMailboxView } from "./task-runtime.ts";
import { TRAFFIC_TYPE } from "./traffic.ts";
import {
  UNKNOWN_CLOCK,
  VIEW_ENTRY_TYPE,
  WIDGET_KEY,
  WIDGET_PLACEMENT,
  WORKER_VIEW_SHORTCUT,
  buildWorkerRows,
  createWorkerStatusWidget,
  formatClock,
  installWorkerStatusWidget,
  renderCompactLine,
  renderWorkerLines,
  taskText,
  viewStateFromEntries,
  workerStatus,
  type WidgetTimers,
  type WorkerRow,
} from "./worker-status.ts";

const T0 = Date.parse("2026-01-01T10:00:00.000Z");
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
const theme = { fg: (_color: string, text: string) => text };

function team(): TeamState {
  return {
    space: "space1", tab: "tab1", cwd: "/project", createdAt: "2026-01-01T00:00:00Z",
    plannerModel: "provider/planner", even: true,
    members: [
      { role: "planner", terminal: "t1", model: "provider/planner", sessionId: "lead-session" },
      { role: "worker-deepseek", terminal: "t2", model: "provider/deepseek", sessionId: "deepseek-session" },
      { role: "worker-grok", terminal: "t3", model: "provider/grok", sessionId: "grok-session" },
    ],
  };
}

function active(role: "worker-deepseek" | "worker-grok", id: string, attempt = `attempt-${id}`, seconds = 0): LeadWorkerMailboxView {
  return { memberRole: role, registered: true, active: { assignmentId: id, attemptId: attempt, assignedAt: at(seconds), instructions: `${id} scope` } };
}

function fakeTimers() {
  const intervals: Array<{ ms: number; run: () => void; cancelled: boolean }> = [];
  const timeouts: Array<{ ms: number; run: () => void; cancelled: boolean; fired: boolean }> = [];
  const timers: WidgetTimers = {
    every(ms, run) {
      const record = { ms, run, cancelled: false };
      intervals.push(record);
      return { cancel: () => { record.cancelled = true; } };
    },
    after(ms, run) {
      const record = { ms, run, cancelled: false, fired: false };
      timeouts.push(record);
      return { cancel: () => { record.cancelled = true; } };
    },
  };
  return {
    timers, intervals, timeouts,
    liveIntervals: () => intervals.filter((record) => !record.cancelled),
    pendingTimeouts: () => timeouts.filter((record) => !record.cancelled && !record.fired),
    flush() {
      for (const record of timeouts) {
        if (record.cancelled || record.fired) continue;
        record.fired = true;
        record.run();
      }
    },
  };
}

function fakeUi() {
  const widgets = new Map<string, unknown>();
  const calls: Array<{ key: string; action: "set" | "clear" }> = [];
  const order: string[] = [];
  const ui = {
    theme,
    setWidget(key: string, content: unknown, _options?: unknown) {
      if (content === undefined) {
        widgets.delete(key);
        calls.push({ key, action: "clear" });
      } else {
        widgets.set(key, content);
        calls.push({ key, action: "set" });
      }
      order.push([...widgets.keys()].join(","));
    },
    notify() {},
    setStatus() {},
  };
  return {
    ui, widgets, calls, order,
    sets: () => calls.filter((call) => call.action === "set"),
    clears: () => calls.filter((call) => call.action === "clear"),
  };
}

function context(ui: unknown, entries: unknown[] = [], sessionId = "lead-session"): ExtensionContext {
  return {
    hasUI: true,
    ui,
    sessionManager: {
      getSessionId: () => sessionId,
      getEntries: () => entries,
      getSessionFile: () => undefined,
    },
  } as unknown as ExtensionContext;
}

function traffic(role: "worker-deepseek" | "worker-grok", taskId: string, attemptId: string, scope: string, seconds = 0) {
  return { type: "custom", customType: TRAFFIC_TYPE, data: { direction: "out", role, taskId, attemptId, structured: true, body: scope, at: at(seconds) } };
}

function mount(ui: ReturnType<typeof fakeUi>, renders: { count: number }) {
  const factory = ui.widgets.get(WIDGET_KEY);
  if (typeof factory !== "function") return undefined;
  return (factory as (tui: unknown, fallbackTheme: unknown) => { render(width: number): readonly string[] })(
    { requestRender: () => { renders.count++; } },
    theme,
  );
}

test("clocks are mm:ss, h:mm:ss, and honestly unknown", () => {
  assert.equal(formatClock(0), "00:00");
  assert.equal(formatClock(1_000), "00:01");
  assert.equal(formatClock(65_000), "01:05");
  assert.equal(formatClock(125_000), "02:05");
  assert.equal(formatClock(5_999_000), "1:39:59");
  assert.equal(formatClock(3_725_000), "1:02:05");
  for (const value of [undefined, Number.NaN, Number.POSITIVE_INFINITY, -1]) assert.equal(formatClock(value as number | undefined), undefined);
});

test("both worker rows carry roster names, status, task id, scope and a live clock", () => {
  const duties = { "worker-deepseek": { taskId: "T7", attemptId: "attempt-T7", scope: "wrap compact tool rows", assignedAt: at(0) } };
  const now = T0 + 161_000;
  // Roster order: rows[0] is worker-deepseek, rows[1] is worker-grok.
  const rows = buildWorkerRows([active("worker-deepseek", "T7", "attempt-T7", 0)], duties, now);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.label), ["Worker 1 (DeepSeek)", "Worker 2 (Grok)"]);
  assert.equal(rows[0]!.role, "worker-deepseek");
  assert.equal(rows[0]!.status, "active");
  assert.equal(rows[0]!.elapsed, "02:41");
  assert.equal(rows[0]!.task, "T7 · wrap compact tool rows");
  assert.equal(rows[0]!.counting, true);
  // No view for the second worker at all: honest "waiting", never an invented uptime.
  assert.equal(rows[1]!.status, "waiting");
  assert.equal(rows[1]!.elapsed, UNKNOWN_CLOCK);
  assert.equal(rows[1]!.counting, false);

  assert.equal(buildWorkerRows([active("worker-grok", "T8", "attempt-T8", 0)], {}, now)[1]!.elapsed, "02:41");
});

test("terminal results freeze the clock at finishedAt and stop counting", () => {
  const views: LeadWorkerMailboxView[] = [
    { memberRole: "worker-deepseek", registered: true, last: { assignmentId: "T10", attemptId: "a10", assignedAt: at(10), instructions: "totals", outcome: "failed", finishedAt: at(70) } },
    { memberRole: "worker-grok", registered: true, last: { assignmentId: "T9", attemptId: "a9", assignedAt: at(0), instructions: "build the deck", outcome: "completed", finishedAt: at(312) } },
  ];
  const early = buildWorkerRows(views, {}, T0 + 320_000);
  const late = buildWorkerRows(views, {}, T0 + 9_999_000);
  assert.equal(early[0]!.status, "failed");
  assert.equal(early[0]!.elapsed, "01:00");
  assert.equal(early[1]!.status, "completed");
  assert.equal(early[1]!.elapsed, "05:12");
  assert.equal(late[1]!.elapsed, "05:12", "the frozen clock must not keep running");
  assert.equal(early.every((row) => !row.counting), true);
});

test("missing or invalid timestamps stay honest instead of inventing a duration", () => {
  const views: LeadWorkerMailboxView[] = [
    { memberRole: "worker-deepseek", registered: true, last: { assignmentId: "T12", attemptId: "a12", assignedAt: at(0), instructions: "clock skew", outcome: "completed", finishedAt: at(-30) } },
    { memberRole: "worker-grok", registered: true, active: { assignmentId: "T11", attemptId: "a11", assignedAt: "not-a-date", instructions: "broken stamp" } },
  ];
  const rows = buildWorkerRows(views, {}, T0 + 60_000);
  assert.equal(rows[0]!.status, "completed");
  assert.equal(rows[0]!.elapsed, UNKNOWN_CLOCK);
  assert.equal(rows[1]!.status, "active");
  assert.equal(rows[1]!.elapsed, UNKNOWN_CLOCK);
  assert.equal(rows[1]!.counting, false, "an unusable timestamp never starts a clock");
  // No views at all, and a role missing from the views.
  assert.equal(buildWorkerRows(undefined, {}, T0)[0]!.status, "waiting");
  assert.equal(buildWorkerRows(undefined, {}, T0)[0]!.elapsed, UNKNOWN_CLOCK);
});

test("exact attempts decide the scope; stale duties are ignored", () => {
  const record = { assignmentId: "T13", attemptId: "attempt-new", instructions: "mailbox scope\nAcceptance: x" };
  assert.equal(taskText(record, { taskId: "T13", attemptId: "attempt-old", scope: "stale duty" }), "T13 · mailbox scope");
  assert.equal(taskText(record, { taskId: "other", attemptId: "attempt-new", scope: "wrong task" }), "T13 · mailbox scope");
  assert.equal(taskText(record, { taskId: "T13", attemptId: "attempt-new", scope: "exact  duty" }), "T13 · exact duty");
  // Long ids are dropped rather than crowding the row; the scope survives.
  assert.equal(taskText({ assignmentId: "T13-a-very-long-assignment-identifier", attemptId: "a", instructions: "scope" }, undefined), "scope");

  const views: LeadWorkerMailboxView[] = [
    { memberRole: "worker-deepseek", registered: true },
    {
      memberRole: "worker-grok", registered: true,
      active: { assignmentId: "T14", attemptId: "live", assignedAt: at(600), instructions: "second task" },
      last: { assignmentId: "T13", attemptId: "old", assignedAt: at(0), instructions: "first task", outcome: "completed", finishedAt: at(60) },
    },
  ];
  const rows = buildWorkerRows(views, { "worker-grok": { taskId: "T13", attemptId: "old", scope: "first task", assignedAt: at(0) } }, T0 + 700_000);
  assert.equal(rows[1]!.status, "active");
  assert.equal(rows[1]!.task, "T14 · second task");
  assert.equal(rows[1]!.elapsed, "01:40");
});

test("reserved-but-unroutable work and unregistered workers read as waiting", () => {
  const views: LeadWorkerMailboxView[] = [
    { memberRole: "worker-deepseek", registered: false },
    { memberRole: "worker-grok", registered: true, routeChanged: { assignmentId: "T15", assignedAt: at(0), instructions: "orphaned attempt" } },
  ];
  const rows = buildWorkerRows(views, {}, T0 + 300_000);
  assert.equal(rows[0]!.status, "waiting");
  assert.equal(rows[0]!.elapsed, UNKNOWN_CLOCK);
  assert.equal(rows[0]!.task, "");
  assert.equal(rows[1]!.status, "waiting");
  assert.equal(rows[1]!.elapsed, "05:00", "a held reservation is a real clock");
  assert.equal(rows[1]!.task, "T15 · orphaned attempt");
  assert.equal(workerStatus(undefined), "waiting");
  assert.equal(workerStatus({ memberRole: "worker-grok", registered: true }), "idle");
});

test("rows render as bullet lines within the width, wrapping the task when narrow", () => {
  const rows: WorkerRow[] = [
    { role: "worker-deepseek", label: "Worker 1 (DeepSeek)", status: "active", elapsed: "02:41", task: "T7 · wrap compact tool rows with a deliberately long scope", counting: true },
    { role: "worker-grok", label: "Worker 2 (Grok)", status: "completed", elapsed: "05:12", task: "T8 · totals", counting: false },
  ];
  const wide = renderWorkerLines(rows, theme, 120);
  assert.equal(wide.length, 2);
  assert.match(wide[0]!, /^◐ Worker 1 \(DeepSeek\): T7 · wrap compact/);
  assert.match(wide[0]!, /· active 02:41$/);
  assert.equal(wide[1], "● Worker 2 (Grok): T8 · totals · completed 05:12");
  const medium = renderWorkerLines(rows, theme, 48);
  assert.ok(medium.length > 2, "the wide row wraps instead of using a status column");
  assert.match(medium[1]!, /^ {2}T7 · /);
  assert.match(medium.join("\n"), /· active 02:41/);
  assert.deepEqual(
    renderWorkerLines([{ role: "worker-grok", label: "Worker 2 (Grok)", status: "idle", elapsed: UNKNOWN_CLOCK, task: "", counting: false }], theme, 60),
    ["○ Worker 2 (Grok) · idle --:--"],
  );
  // Todos circle family for open work, distinct glyphs for terminal failure/cancellation.
  assert.deepEqual(
    renderWorkerLines([
      { role: "worker-deepseek", label: "Worker 1 (DeepSeek)", status: "failed", elapsed: "01:00", task: "", counting: false },
      { role: "worker-grok", label: "Worker 2 (Grok)", status: "waiting", elapsed: UNKNOWN_CLOCK, task: "", counting: false },
      { role: "worker-grok", label: "Worker 2 (Grok)", status: "cancelled", elapsed: "02:00", task: "", counting: false },
    ], theme, 60),
    ["✗ Worker 1 (DeepSeek) · failed 01:00", "○ Worker 2 (Grok) · waiting --:--", "⊘ Worker 2 (Grok) · cancelled 02:00"],
  );
  for (const width of [120, 60, 40, 24, 12]) {
    for (const line of renderWorkerLines(rows, theme, width)) {
      assert.ok(visibleWidth(line) <= width, `line wider than ${width}: ${JSON.stringify(line)}`);
    }
  }
  assert.deepEqual(renderWorkerLines(rows, theme, 0), []);
});

test("widget registers only in the registered Lead pane", () => {
  const fake = fakeTimers();
  const workers = fakeUi();
  const workerWidget = createWorkerStatusWidget({ getTeam: () => team(), getTerminal: () => "t2", timers: fake.timers, now: () => T0 });
  workerWidget.start(context(workers.ui, [], "deepseek-session"));
  workerWidget.update([active("worker-deepseek", "T20")]);
  assert.equal(workerWidget.isRegistered(), false);
  assert.deepEqual(workers.calls, []);

  const strangers = fakeUi();
  const unregistered = createWorkerStatusWidget({ getTeam: () => undefined, getTerminal: () => "t1", timers: fake.timers, now: () => T0 });
  unregistered.start(context(strangers.ui, [], "other-session"));
  unregistered.update([active("worker-grok", "T21")]);
  assert.deepEqual(strangers.calls, []);

  const lead = fakeUi();
  const widget = createWorkerStatusWidget({ getTeam: () => team(), getTerminal: () => "t1", timers: fake.timers, now: () => T0 });
  widget.start(context(lead.ui));
  widget.update([active("worker-deepseek", "T22")]);
  assert.equal(widget.isRegistered(), true);
  assert.deepEqual(lead.sets().map((call) => call.key), [WIDGET_KEY]);
  assert.equal(widget.rows()[0]!.elapsed, "00:00");
});

test("one shared clock ticks only while real work counts, then stops", () => {
  const fake = fakeTimers();
  const ui = fakeUi();
  const renders = { count: 0 };
  const now = T0 + 5_000;
  const widget = createWorkerStatusWidget({ getTeam: () => team(), getTerminal: () => "t1", timers: fake.timers, now: () => now });
  widget.start(context(ui.ui));
  widget.update([]);
  assert.equal(fake.intervals.length, 0, "no data means no widget and no clock");

  widget.update([active("worker-deepseek", "T30", "attempt-T30", 0)]);
  assert.equal(fake.intervals.length, 1);
  assert.equal(fake.liveIntervals()[0]!.ms, 1_000);
  assert.equal(mount(ui, renders)!.render(80)[0]!.includes("00:05"), true);
  fake.liveIntervals()[0]!.run();
  assert.equal(renders.count, 1, "each tick repaints the widget");
  fake.liveIntervals()[0]!.run();
  assert.equal(renders.count, 2);

  widget.update([{ memberRole: "worker-deepseek", registered: true, last: { assignmentId: "T30", attemptId: "attempt-T30", assignedAt: at(0), instructions: "done", outcome: "completed", finishedAt: at(60) } }]);
  assert.equal(fake.liveIntervals().length, 0, "a terminal result stops the clock");
  assert.equal(fake.intervals.length, 1, "no second interval was ever created");
});

test("the Lead's own delegation wording wins when the task and attempt match", () => {
  const fake = fakeTimers();
  const ui = fakeUi();
  const entries = [traffic("worker-grok", "T70", "attempt-T70", "Lead   wording for T70", 0)];
  const widget = createWorkerStatusWidget({ getTeam: () => team(), getTerminal: () => "t1", timers: fake.timers, now: () => T0 + 61_000 });
  widget.start(context(ui.ui, entries));
  widget.update([{
    memberRole: "worker-grok", registered: true,
    active: { assignmentId: "T70", attemptId: "attempt-T70", assignedAt: at(0), instructions: "mailbox wording" },
  }]);
  assert.equal(widget.rows()[1]!.task, "T70 · Lead wording for T70");
  assert.equal(widget.rows()[1]!.elapsed, "01:01");
});

test("the widget re-registers below an above-editor widget that appears later, without churn", () => {
  const fake = fakeTimers();
  const ui = fakeUi();
  const widget = createWorkerStatusWidget({ getTeam: () => team(), getTerminal: () => "t1", timers: fake.timers, now: () => T0 });
  widget.start(context(ui.ui));
  widget.update([active("worker-grok", "T40")]);
  assert.deepEqual([...ui.widgets.keys()], [WIDGET_KEY]);

  // Todos registers later (lazy rpiv overlay): naive order would put our rows above it.
  ui.ui.setWidget("rpiv-todos", () => ({ render: () => ["Todos"], invalidate() {} }), { placement: WIDGET_PLACEMENT });
  assert.deepEqual([...ui.widgets.keys()], [WIDGET_KEY, "rpiv-todos"]);

  widget.scheduleReorder();
  widget.scheduleReorder();
  assert.equal(fake.pendingTimeouts().length, 1, "reorders are coalesced");
  fake.flush();
  assert.deepEqual([...ui.widgets.keys()], ["rpiv-todos", WIDGET_KEY], "the worker rows sit below Todos");

  const before = ui.calls.length;
  widget.scheduleReorder();
  fake.flush();
  assert.deepEqual(ui.calls.slice(before), [{ key: WIDGET_KEY, action: "clear" }, { key: WIDGET_KEY, action: "set" }]);
  assert.deepEqual([...ui.widgets.keys()], ["rpiv-todos", WIDGET_KEY]);
  assert.equal(ui.order.at(-1), `rpiv-todos,${WIDGET_KEY}`, "the resulting widget-map order is observable");
});

test("lifecycle cleanup clears the widget, the clock and pending reorders", () => {
  const fake = fakeTimers();
  const ui = fakeUi();
  const widget = createWorkerStatusWidget({ getTeam: () => team(), getTerminal: () => "t1", timers: fake.timers, now: () => T0 });
  widget.start(context(ui.ui));
  widget.update([active("worker-deepseek", "T50")]);
  widget.scheduleReorder();
  assert.equal(fake.liveIntervals().length, 1);
  assert.equal(fake.pendingTimeouts().length, 1);

  widget.stop();
  assert.equal(widget.isRegistered(), false);
  assert.equal(fake.liveIntervals().length, 0);
  assert.equal(fake.pendingTimeouts().length, 0);
  assert.deepEqual(ui.calls.at(-1), { key: WIDGET_KEY, action: "clear" });
  assert.deepEqual([...ui.widgets.keys()], []);
  const after = ui.calls.length;
  widget.update([active("worker-deepseek", "T51")]);
  fake.flush();
  assert.equal(ui.calls.length, after, "a stopped widget never re-registers or repaints");
});

test("a shown widget is cleared when the Lead session loses ownership and adopted by a later team", () => {
  const fake = fakeTimers();
  const ui = fakeUi();
  let registered: TeamState | undefined = team();
  const widget = createWorkerStatusWidget({ getTeam: () => registered, getTerminal: () => "t1", timers: fake.timers, now: () => T0 });
  widget.start(context(ui.ui));
  widget.update([active("worker-grok", "T60")]);
  assert.equal(widget.isRegistered(), true);

  registered = undefined;
  widget.update([active("worker-grok", "T60")]);
  assert.equal(widget.isRegistered(), false);
  assert.deepEqual(ui.calls.at(-1), { key: WIDGET_KEY, action: "clear" });

  // A team built later in the same session re-registers it; no restart needed.
  registered = team();
  widget.update([active("worker-grok", "T61")]);
  assert.equal(widget.isRegistered(), true);
  assert.equal(widget.rows()[1]!.task.startsWith("T61"), true);
});

test("default compact is one line of real counts, and expand restores the circle rows", () => {
  const fake = fakeTimers();
  const ui = fakeUi();
  const persisted: unknown[] = [];
  const widget = createWorkerStatusWidget({
    getTeam: () => team(), getTerminal: () => "t1", timers: fake.timers, now: () => T0 + 161_000,
    persist: (state) => persisted.push(state),
  });
  widget.start(context(ui.ui));
  widget.update([
    active("worker-deepseek", "T7", "attempt-T7", 0),
    { memberRole: "worker-grok", registered: true },
  ]);
  assert.equal(widget.mode(), "compact");
  const compact = mount(ui, { count: 0 })!.render(120);
  assert.equal(compact.length, 1);
  assert.match(compact[0]!, /Workers/);
  assert.match(compact[0]!, /◐1/);
  assert.match(compact[0]!, /○1/);
  assert.match(compact[0]!, /●0/);
  assert.match(compact[0]!, /T7 · T7 scope/);
  assert.match(compact[0]!, /02:41/);
  assert.equal(persisted.length, 0, "the default is not written until the user chooses");

  assert.equal(widget.setMode("expand"), true);
  const expanded = mount(ui, { count: 0 })!.render(120);
  assert.ok(expanded.length > 1);
  assert.match(expanded[0]!, /^◐ Worker 1 \(DeepSeek\):/);
  assert.match(expanded.join("\n"), /○ Worker 2 \(Grok\)/);
  assert.deepEqual(persisted.at(-1), { mode: "expand", lastVisible: "expand" });
  assert.equal(fake.liveIntervals().length, 1, "expand reuses the one clock");
});

test("hide is zero lines and releases the clock; show and reload do not leak a second timer", () => {
  const fake = fakeTimers();
  const ui = fakeUi();
  const widget = createWorkerStatusWidget({ getTeam: () => team(), getTerminal: () => "t1", timers: fake.timers, now: () => T0 });
  widget.start(context(ui.ui));
  widget.update([active("worker-deepseek", "T80")]);
  assert.equal(fake.liveIntervals().length, 1);

  assert.equal(widget.setMode("hide"), true);
  assert.equal(widget.isRegistered(), false);
  assert.equal(ui.widgets.has(WIDGET_KEY), false);
  assert.equal(fake.liveIntervals().length, 0);
  assert.equal(widget.mode(), "hide");

  assert.equal(widget.show(), true);
  assert.equal(widget.mode(), "compact");
  assert.equal(mount(ui, { count: 0 })!.render(80).length, 1);
  assert.equal(fake.liveIntervals().length, 1);

  widget.setMode("expand");
  widget.setMode("hide");
  const entries = [{ type: "custom", customType: VIEW_ENTRY_TYPE, data: { mode: "hide", lastVisible: "expand" } }];
  widget.start(context(ui.ui, entries), "reload");
  widget.update([active("worker-deepseek", "T80")]);
  assert.equal(widget.mode(), "hide");
  assert.equal(widget.isRegistered(), false);
  assert.equal(fake.liveIntervals().length, 0, "a restored hide does not keep a paint clock");
  assert.equal(widget.show(), true);
  assert.equal(widget.mode(), "expand");
  assert.equal(fake.liveIntervals().length, 1);
});

test("/new ignores a saved expanded mode and starts compact", () => {
  const fake = fakeTimers();
  const ui = fakeUi();
  const widget = createWorkerStatusWidget({ getTeam: () => team(), getTerminal: () => "t1", timers: fake.timers, now: () => T0 });
  const entries = [{ type: "custom", customType: VIEW_ENTRY_TYPE, data: { mode: "expand", lastVisible: "expand" } }];
  widget.start(context(ui.ui, entries), "new");
  widget.update([active("worker-grok", "T81"), { memberRole: "worker-deepseek", registered: true }]);
  assert.equal(widget.mode(), "compact");
  assert.equal(mount(ui, { count: 0 })!.render(100).length, 1);
  assert.equal(viewStateFromEntries(entries).mode, "expand");
});

test("a non-Lead cannot change the widget, and a narrow compact line stays one truncated line", () => {
  const fake = fakeTimers();
  const persisted: unknown[] = [];
  const workers = fakeUi();
  const widget = createWorkerStatusWidget({
    getTeam: () => team(), getTerminal: () => "t2", timers: fake.timers, now: () => T0,
    persist: (state) => persisted.push(state),
  });
  widget.start(context(workers.ui, [], "deepseek-session"));
  widget.update([active("worker-deepseek", "T82")]);
  assert.equal(widget.setMode("expand"), false);
  assert.equal(widget.cycle(), false);
  assert.equal(widget.show(), false);
  assert.equal(persisted.length, 0);
  assert.equal(workers.widgets.has(WIDGET_KEY), false);

  const rows = buildWorkerRows([
    active("worker-deepseek", "T7"),
    { memberRole: "worker-grok", registered: true, last: { assignmentId: "T8", assignedAt: at(0), instructions: "done", outcome: "failed", finishedAt: at(10) } },
  ], {}, T0);
  const narrow = renderCompactLine(rows, theme, 16);
  assert.equal(narrow.length, 1);
  assert.ok(visibleWidth(narrow[0]!) <= 16);
  assert.match(narrow[0]!, /◐1/);
  assert.match(renderCompactLine(rows, theme, 80)[0]!, /✗1/);
  assert.deepEqual(renderCompactLine(rows, theme, 0), []);
});

test("install exposes the slash command and the collision-free shortcut, and reload replays the saved mode", async () => {
  const ons = new Map<string, (event: { reason?: string }, ctx: ExtensionContext) => unknown>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
  const shortcuts = new Map<string, { handler: (ctx: ExtensionContext) => Promise<void> }>();
  const notices: string[] = [];
  const entries: unknown[] = [];
  const pi = {
    on(event: string, handler: (event: { reason?: string }, ctx: ExtensionContext) => unknown) { ons.set(event, handler); },
    registerCommand(name: string, options: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) { commands.set(name, options); },
    registerShortcut(key: string, options: { handler: (ctx: ExtensionContext) => Promise<void> }) { shortcuts.set(key, options); },
    appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
  };
  const fake = fakeTimers();
  const ui = fakeUi();
  const widget = installWorkerStatusWidget(pi as unknown as ExtensionAPI, {
    getTeam: () => team(), getTerminal: () => "t1", timers: fake.timers, now: () => T0,
  });
  assert.equal(shortcuts.has(WORKER_VIEW_SHORTCUT), true);
  assert.equal(shortcuts.has("ctrl+shift+t"), false);
  assert.equal(shortcuts.has("ctrl+shift+s"), false);
  assert.equal(shortcuts.has("ctrl+shift+w"), false);
  assert.ok(commands.has("herdr-workers"));

  const ctx = context(ui.ui, entries);
  await ons.get("session_start")!({ reason: "startup" }, ctx);
  const commandCtx = { ...ctx, ui: { ...ui.ui, notify: (text: string) => notices.push(text) } } as unknown as ExtensionContext;
  await commands.get("herdr-workers")!.handler("expand", commandCtx);
  assert.equal((entries.at(-1) as { data: { mode: string } }).data.mode, "expand");
  await commands.get("herdr-workers")!.handler("nope", commandCtx);
  assert.match(notices.at(-1)!, /usage:/);

  const reloaded = fakeUi();
  await ons.get("session_start")!({ reason: "reload" }, context(reloaded.ui, entries));
  widget.update([active("worker-deepseek", "T90"), { memberRole: "worker-grok", registered: true }]);
  assert.equal(widget.mode(), "expand");
  assert.match(mount(reloaded, { count: 0 })!.render(100)[0]!, /^◐ /);
  assert.equal(fake.liveIntervals().length, 1);
});
