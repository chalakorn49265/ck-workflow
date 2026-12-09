/**
 * worker-status.ts — compact Lead-only worker status widget.
 *
 * Default is one compact line (counts, and the active task/clock when it fits).
 * `/herdr-workers expand` restores the per-worker bullet rows below Todos:
 *
 *   ◐ Worker 1 (DeepSeek): T7 · compact tool rows · active 02:41
 *   ● Worker 2 (Grok): T8 · spreadsheet totals · completed 05:12
 *
 * `/herdr-workers hide` removes the widget. The chosen mode is a session custom
 * entry, so `/reload` restores it and `/new` starts compact again.
 *
 * Every value comes from an authoritative local source:
 * - exact mailbox state (assignment/attempt/result timestamps) delivered by the existing
 *   task runtime through `onLeadViews`, so the widget reuses its filesystem watchers and
 *   never polls hc or reads a pane screen;
 * - the Lead's own delegation text from the transcript (traffic entries) for the readable
 *   scope, matched by task id AND attempt id.
 *
 * Terminal rows freeze at `finishedAt`; completion is never inferred from a pane being
 * idle. An idle row shows no elapsed clock at all rather than an invented uptime, and an
 * unusable timestamp renders `--:--` instead of a guess.
 *
 * The widget is registered only in the registered Lead pane (`renderShell` is irrelevant
 * here: this is a ui widget). It keeps one unref 1s clock that only runs while a row is
 * counting down real work, and one coalesced deferred re-registration that keeps this
 * widget BELOW another above-editor widget (rpiv-todo registers its Todos panel lazily and
 * can appear after us). Height is session presentation state only. Delegation and mailbox
 * behaviour are unchanged.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { dutiesFromEntries, type DutyMap } from "./activity.ts";
import { ACTIVE_WORKER_ROLES, type WorkerRole } from "./config.ts";
import { selfTerminal } from "./herdr.ts";
import type { LeadWorkerMailboxView } from "./task-runtime.ts";
import { persistedTeamForSession } from "./team.ts";
import { TRAFFIC_TYPE, roleName } from "./traffic.ts";
import type { TeamState } from "./state.ts";

/** Above-editor widget key. Distinct from rpiv-todo's `rpiv-todos` and the runtime's `herdr-tasks`. */
export const WIDGET_KEY = "herdr-workers";
/** Where the row order is meaningful: this widget must stay below the Todos panel. */
export const WIDGET_PLACEMENT = "aboveEditor";
/** Session custom entry. Not a global setting, and not rendered in the transcript. */
export const VIEW_ENTRY_TYPE = "herdr-workers-view";
/**
 * Lead-only height cycle. Collision-checked against Pi's built-in keybindings and the
 * installed shortcuts `ctrl+shift+t` (Todos), `ctrl+shift+s` and `ctrl+shift+w`
 * (web search). It does not collapse Todos.
 */
export const WORKER_VIEW_SHORTCUT = "ctrl+shift+h";
export const WORKER_VIEW_MODES = ["compact", "expand", "hide", "show"] as const;
export type WorkerViewCommand = (typeof WORKER_VIEW_MODES)[number];
export type WorkerViewMode = "compact" | "expand" | "hide";

export interface WorkerViewState {
  mode: WorkerViewMode;
  /** Mode `show` returns to. Never `hide`. */
  lastVisible: "compact" | "expand";
}

export function parseWorkerViewCommand(args: string): WorkerViewCommand | undefined {
  const verb = args.trim();
  return (WORKER_VIEW_MODES as readonly string[]).includes(verb) ? verb as WorkerViewCommand : undefined;
}

export function viewStateFromEntries(entries: readonly unknown[]): WorkerViewState {
  let state: WorkerViewState = { mode: "compact", lastVisible: "compact" };
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as { type?: string; customType?: string; data?: { mode?: unknown; lastVisible?: unknown } };
    if (record.type !== "custom" || record.customType !== VIEW_ENTRY_TYPE) continue;
    const mode = record.data?.mode;
    if (mode !== "compact" && mode !== "expand" && mode !== "hide") continue;
    const remembered = record.data?.lastVisible;
    const lastVisible = remembered === "expand" || remembered === "compact"
      ? remembered
      : mode === "expand" ? "expand" : state.lastVisible;
    state = { mode, lastVisible };
  }
  return state;
}

/** Shortcut cycle: hidden becomes the last visible mode; compact and expand swap. Never hides. */
export function nextVisibleMode(state: WorkerViewState): "compact" | "expand" {
  if (state.mode === "hide") return state.lastVisible;
  return state.mode === "compact" ? "expand" : "compact";
}
/** rpiv-todo's tool name; its overlay registers/refreshes on that tool's execution end. */
const TODO_TOOL_NAME = "todo";
const DEFAULT_CLOCK_INTERVAL_MS = 1_000;
/** Runs after rpiv-todo's awaited overlay refresh, so our re-registration lands below it. */
const DEFAULT_REORDER_DELAY_MS = 60;
const MAX_TASK_CHARS = 120;
const MAX_TASK_ID_CHARS = 24;
/** Honest stand-in for an unknown duration; never a fabricated clock. */
export const UNKNOWN_CLOCK = "--:--";

export type WorkerStatus = "active" | "waiting" | "completed" | "failed" | "cancelled" | "idle";

/** One rendered worker line (or its two-line narrow form). */
export interface WorkerRow {
  role: WorkerRole;
  label: string;
  status: WorkerStatus;
  /** `mm:ss` / `h:mm:ss`, or "--:--" when the timestamps do not describe a duration. */
  elapsed: string;
  /** `T7 · short scope`, or empty when the worker has no task. */
  task: string;
  /** True only while a real assignment's clock must keep advancing. */
  counting: boolean;
}

/** Minimal theme surface the widget needs; Pi's Theme satisfies it. */
export interface WidgetTheme {
  fg(color: string, text: string): string;
}

export interface WidgetTimer {
  cancel(): void;
}

/** Injected for deterministic tests; production uses unref'd Node timers. */
export interface WidgetTimers {
  every(ms: number, run: () => void): WidgetTimer;
  after(ms: number, run: () => void): WidgetTimer;
}

const realTimers: WidgetTimers = {
  every(ms, run) {
    const timer = setInterval(run, ms);
    timer.unref?.();
    return { cancel: () => clearInterval(timer) };
  },
  after(ms, run) {
    const timer = setTimeout(run, ms);
    timer.unref?.();
    return { cancel: () => clearTimeout(timer) };
  },
};

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** `mm:ss`, or `h:mm:ss` past an hour. Undefined when there is no real duration. */
export function formatClock(ms: number | undefined): string | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return undefined;
  const total = Math.floor(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours > 0 ? `${hours}:${pad2(minutes)}:${pad2(seconds)}` : `${pad2(minutes)}:${pad2(seconds)}`;
}

function clockOrUnknown(ms: number | undefined): string {
  return formatClock(ms) ?? UNKNOWN_CLOCK;
}

function timeOf(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : undefined;
}

/** One readable line: control characters and runs of whitespace collapse to single spaces. */
function oneLine(value: unknown, limit: number): string {
  const text = typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim() : "";
  return text.length <= limit ? text : `${text.slice(0, limit - 1).trimEnd()}…`;
}

function firstLine(instructions: string): string {
  return instructions.split("\n")[0] ?? "";
}

/**
 * Scope text for a row. The Lead's own delegation wording wins when it is the exact same
 * task AND attempt; otherwise the exact assignment instructions stored in the mailbox win.
 * A guessed or mismatched duty never replaces an exact record.
 */
export function taskText(
  record: { assignmentId: string; attemptId?: string; instructions: string },
  duty: { taskId?: string; attemptId?: string; scope?: string } | undefined,
): string {
  const exactDuty = duty && duty.taskId === record.assignmentId &&
    (!duty.attemptId || !record.attemptId || duty.attemptId === record.attemptId) ? duty.scope : undefined;
  const scope = oneLine(exactDuty || firstLine(record.instructions), MAX_TASK_CHARS);
  const id = record.assignmentId.length <= MAX_TASK_ID_CHARS ? record.assignmentId : "";
  return [id, scope].filter((part) => part.length > 0).join(" · ");
}

/**
 * Status for one worker. `active` means an exact assignment is reserved for this planner
 * session and team generation, NOT proof the pane started working; `waiting` covers a
 * reserved assignment whose routing changed (repair/reload needed) and a role with no
 * registered session. Only exact mailbox results produce completed/failed/cancelled.
 */
export function workerStatus(view: LeadWorkerMailboxView | undefined): WorkerStatus {
  if (!view) return "waiting";
  if (view.active) return "active";
  if (view.routeChanged) return "waiting";
  if (view.last) return view.last.outcome;
  return view.registered ? "idle" : "waiting";
}

function rowFrom(
  role: WorkerRole,
  view: LeadWorkerMailboxView | undefined,
  duties: DutyMap,
  now: number,
): WorkerRow {
  const label = roleName(role);
  const status = workerStatus(view);
  const record = view?.active ?? view?.routeChanged ?? view?.last;
  const task = record ? taskText(record, duties[role]) : "";
  if (view?.active) {
    const started = timeOf(view.active.assignedAt);
    return { role, label, status, task, elapsed: clockOrUnknown(started === undefined ? undefined : now - started), counting: started !== undefined };
  }
  if (view?.routeChanged) {
    // Reserved but unroutable work: the reservation clock is real, so it is shown as held.
    const started = timeOf(view.routeChanged.assignedAt);
    return { role, label, status, task, elapsed: clockOrUnknown(started === undefined ? undefined : now - started), counting: started !== undefined };
  }
  if (view?.last) {
    // Frozen: a terminal result keeps the duration it actually ran, whatever the wall clock says.
    const started = timeOf(view.last.assignedAt);
    const finished = timeOf(view.last.finishedAt);
    const duration = started !== undefined && finished !== undefined && finished >= started ? finished - started : undefined;
    return { role, label, status, task, elapsed: clockOrUnknown(duration), counting: false };
  }
  // Idle or not yet registered: no assignment exists, so there is no uptime to show.
  return { role, label, status, task, elapsed: UNKNOWN_CLOCK, counting: false };
}

/** Lead-visible rows for the fixed roster, in roster order. Pure and clock-injectable. */
export function buildWorkerRows(
  views: readonly LeadWorkerMailboxView[] | undefined,
  duties: DutyMap = {},
  now: number = Date.now(),
): WorkerRow[] {
  const byRole = new Map<WorkerRole, LeadWorkerMailboxView>();
  for (const view of views ?? []) byRole.set(view.memberRole, view);
  return ACTIVE_WORKER_ROLES.map((role) => rowFrom(role, byRole.get(role), duties, now));
}

/** One single-column state glyph per row; the status word still follows the task. */
const STATUS_GLYPHS: Record<WorkerStatus, string> = {
  // Same circle family as the installed Todos overlay (pending ○, in_progress ◐, completed ●).
  active: "◐", waiting: "○", completed: "●", failed: "✗", cancelled: "⊘", idle: "○",
};
/** Continuation indent for a wrapped task. */
const INDENT = "  ";
const INDENT_WIDTH = 2;

function statusColor(status: WorkerStatus): "accent" | "warning" | "success" | "error" | "dim" | "muted" {
  switch (status) {
    case "active": return "accent";
    case "waiting": return "warning";
    case "completed": return "success";
    case "failed": return "error";
    case "cancelled": return "error";
    case "idle": return "dim";
    default: return "muted";
  }
}

/**
 * Render rows as Todos-like bullet lines: one state glyph, the full role name, the task and
 * a short muted state + clock. Nothing is column-aligned; a row that does not fit keeps the
 * role on its own line and wraps the task below with a small indent, so narrow panes never
 * lose the task or the clock and every line stays inside the width.
 */
export function renderWorkerLines(rows: readonly WorkerRow[], theme: WidgetTheme, width: number): string[] {
  if (!Number.isFinite(width) || width <= 0) return [];
  const lines: string[] = [];
  for (const row of rows) {
    const glyph = theme.fg(statusColor(row.status), STATUS_GLYPHS[row.status]);
    const head = `${glyph} ${theme.fg("accent", row.label)}`;
    const dot = theme.fg("dim", "·");
    const state = theme.fg("muted", `${row.status} ${row.elapsed}`);
    const task = row.task ? theme.fg("muted", row.task) : "";
    if (!task) {
      lines.push(truncateToWidth(`${head} ${dot} ${state}`, width));
      continue;
    }
    const single = `${head}: ${task} ${dot} ${state}`;
    if (visibleWidth(single) <= width) {
      lines.push(single);
      continue;
    }
    // Too wide for one line: the role stands alone, the task wraps under it, and the short
    // state joins the last task line when it fits (its own line otherwise).
    lines.push(truncateToWidth(`${head}:`, width));
    const room = Math.max(1, width - INDENT_WIDTH);
    const wrapped = wrapTextWithAnsi(task, room);
    const tail = `${wrapped.at(-1)} ${dot} ${state}`;
    if (visibleWidth(tail) <= room) wrapped[wrapped.length - 1] = tail;
    else wrapped.push(`${dot} ${state}`);
    for (const line of wrapped) lines.push(truncateToWidth(`${INDENT}${line}`, width));
  }
  return lines;
}

function statusCounts(rows: readonly WorkerRow[]): { active: number; open: number; done: number; failed: number; cancelled: number } {
  const counts = { active: 0, open: 0, done: 0, failed: 0, cancelled: 0 };
  for (const row of rows) {
    if (row.status === "active") counts.active += 1;
    else if (row.status === "waiting" || row.status === "idle") counts.open += 1;
    else if (row.status === "completed") counts.done += 1;
    else if (row.status === "failed") counts.failed += 1;
    else if (row.status === "cancelled") counts.cancelled += 1;
  }
  return counts;
}

function compactCore(rows: readonly WorkerRow[], theme: WidgetTheme, verbose: boolean): string {
  const counts = statusCounts(rows);
  const bits = [
    `${theme.fg("accent", "◐")}${counts.active}${verbose ? " active" : ""}`,
    `${theme.fg("warning", "○")}${counts.open}${verbose ? " idle/waiting" : ""}`,
    `${theme.fg("success", "●")}${counts.done}${verbose ? " done" : ""}`,
  ];
  if (counts.failed > 0) bits.push(`${theme.fg("error", "✗")}${counts.failed}${verbose ? " failed" : ""}`);
  if (counts.cancelled > 0) bits.push(`${theme.fg("error", "⊘")}${counts.cancelled}${verbose ? " cancelled" : ""}`);
  return `${theme.fg("accent", "Workers")} ${bits.join(" ")}`;
}

/**
 * One line, never wrapped. Counts are always the real roster totals. The first active
 * task and its clock are appended only when they fit; otherwise the counts stand alone.
 */
export function renderCompactLine(rows: readonly WorkerRow[], theme: WidgetTheme, width: number): string[] {
  if (!Number.isFinite(width) || width <= 0 || rows.length === 0) return [];
  const verbose = compactCore(rows, theme, true);
  const brief = compactCore(rows, theme, false);
  let line = visibleWidth(verbose) <= width ? verbose : brief;
  const active = rows.find((row) => row.status === "active" && (row.task || (row.elapsed && row.elapsed !== UNKNOWN_CLOCK)));
  if (active) {
    const detail = [active.task, active.elapsed !== UNKNOWN_CLOCK ? active.elapsed : ""].filter((part) => part.length > 0).join(" ");
    if (detail) {
      const extra = ` ${theme.fg("dim", "·")} ${theme.fg("muted", detail)}`;
      if (visibleWidth(line + extra) <= width) line += extra;
      else if (active.elapsed && active.elapsed !== UNKNOWN_CLOCK) {
        const clock = ` ${theme.fg("dim", "·")} ${theme.fg("muted", active.elapsed)}`;
        if (visibleWidth(line + clock) <= width) line += clock;
      }
    }
  }
  return [truncateToWidth(line, width)];
}

export function renderWorkerView(
  mode: WorkerViewMode,
  rows: readonly WorkerRow[],
  theme: WidgetTheme,
  width: number,
): string[] {
  if (mode === "hide") return [];
  if (mode === "compact") return renderCompactLine(rows, theme, width);
  return renderWorkerLines(rows, theme, width);
}

function currentDuties(ctx: ExtensionContext): DutyMap {
  try {
    return dutiesFromEntries(ctx.sessionManager.getEntries(), TRAFFIC_TYPE);
  } catch {
    return {};
  }
}

export interface WorkerStatusWidgetOptions {
  /** Resolver for the persisted team. Must fail closed; default reads local state only. */
  getTeam?: (ctx: ExtensionContext) => TeamState | undefined;
  getTerminal?: () => string | undefined;
  timers?: WidgetTimers;
  now?: () => number;
  clockIntervalMs?: number;
  reorderDelayMs?: number;
  /** Persist the chosen height in the current session. Not called for `/new` or a no-op. */
  persist?: (state: WorkerViewState) => void;
}

export interface WorkerStatusWidget {
  /** Bind to the current Pi session. `/new` forces compact; other reasons restore the session entry. */
  start(ctx: ExtensionContext, reason?: string): void;
  /** Release the widget, the clock and any pending re-registration. */
  stop(): void;
  /** Exact mailbox views from the task runtime (undefined/[] means: no Lead data here). */
  update(views: readonly LeadWorkerMailboxView[] | undefined): void;
  /** Re-register below any other above-editor widget. Coalesced while a reorder is pending. */
  reorder(): void;
  /** Defer one coalesced reorder, so a lazy peer widget's own update lands first. */
  scheduleReorder(): void;
  rows(): WorkerRow[];
  isRegistered(): boolean;
  mode(): WorkerViewMode;
  /** Lead only. Returns false when this pane is not the registered Lead. */
  setMode(mode: WorkerViewMode): boolean;
  /** Lead only. Hidden returns to the last compact/expand choice; visible is unchanged. */
  show(): boolean;
  /** Lead-only shortcut cycle. Does not hide the widget. */
  cycle(): boolean;
}

/** Controller factory without Pi wiring, so tests can drive it directly. */
export function createWorkerStatusWidget(options: WorkerStatusWidgetOptions = {}): WorkerStatusWidget {
  const timers = options.timers ?? realTimers;
  const now = options.now ?? (() => Date.now());
  const clockIntervalMs = options.clockIntervalMs ?? DEFAULT_CLOCK_INTERVAL_MS;
  const reorderDelayMs = options.reorderDelayMs ?? DEFAULT_REORDER_DELAY_MS;
  const getTeam = options.getTeam ?? ((ctx: ExtensionContext) => persistedTeamForSession(ctx));
  const getTerminal = options.getTerminal ?? (() => selfTerminal());

  let active = false;
  let ctx: ExtensionContext | undefined;
  let tui: TUI | undefined;
  let views: readonly LeadWorkerMailboxView[] = [];
  let duties: DutyMap = {};
  let registered = false;
  let mode: WorkerViewMode = "compact";
  let lastVisible: "compact" | "expand" = "compact";
  let clock: WidgetTimer | undefined;
  let reorderTimer: WidgetTimer | undefined;

  function isLead(context: ExtensionContext): boolean {
    try {
      const team = getTeam(context);
      const terminal = getTerminal();
      if (!team || !terminal) return false;
      const mine = team.members.filter((member) => member.terminal === terminal);
      const owner = team.members.find((member) => member.role === "planner");
      const ownerSession = owner?.sessionId;
      return mine.length === 1 && mine[0].role === "planner" &&
        Boolean(ownerSession) && ownerSession === context.sessionManager.getSessionId();
    } catch {
      return false;
    }
  }

  function themeNow(fallback: WidgetTheme): WidgetTheme {
    try {
      const theme = ctx?.ui?.theme as unknown as WidgetTheme | undefined;
      if (theme && typeof theme.fg === "function") return theme;
    } catch {
      /* a stale UI context falls back to the factory theme */
    }
    return fallback;
  }

  function register(): void {
    if (!active || !ctx || registered) return;
    const handle = ctx;
    try {
      handle.ui.setWidget(WIDGET_KEY, (nextTui, fallbackTheme) => {
        tui = nextTui;
        return {
          // Trailing spacer row (the same convention rpiv-todo uses) keeps the rows off the editor border.
          render: (width: number) => {
            const theme = themeNow(fallbackTheme as unknown as WidgetTheme);
            const built = rows();
            if (mode === "hide") return [];
            if (mode === "compact") return renderCompactLine(built, theme, width);
            const lines = renderWorkerLines(built, theme, width);
            return lines.length > 0 ? [...lines, ""] : lines;
          },
          invalidate: () => {},
          dispose: () => { if (tui === nextTui) tui = undefined; },
        };
      }, { placement: WIDGET_PLACEMENT });
      registered = true;
    } catch {
      registered = false;
    }
  }

  function unregister(): void {
    if (!registered) return;
    registered = false;
    tui = undefined;
    try { ctx?.ui.setWidget(WIDGET_KEY, undefined); } catch { /* stale UI: nothing left to clear */ }
  }

  function stopClock(): void {
    if (!clock) return;
    clock.cancel();
    clock = undefined;
  }

  function syncClock(rows: WorkerRow[]): void {
    const counting = rows.some((row) => row.counting);
    if (counting && registered && !clock) {
      clock = timers.every(clockIntervalMs, () => {
        if (!active || !registered) return;
        try { tui?.requestRender(); } catch { /* a disposed TUI is already gone */ }
      });
      return;
    }
    if (!counting) stopClock();
  }

  function conceal(): void {
    stopClock();
    unregister();
  }

  function clear(): void {
    conceal();
  }

  function refreshPresentation(): void {
    if (!active || !ctx || !isLead(ctx) || mode === "hide" || views.length === 0) {
      conceal();
      return;
    }
    if (!registered) register();
    if (!registered) return;
    try { tui?.requestRender(); } catch { /* ignore a disposed TUI */ }
    syncClock(rows());
  }

  function remember(next: WorkerViewMode, persistChange: boolean): boolean {
    if (!active || !ctx || !isLead(ctx)) return false;
    if (next !== mode) {
      mode = next;
      if (next !== "hide") lastVisible = next;
      if (persistChange) {
        try { options.persist?.({ mode, lastVisible }); } catch { /* a failed write must not throw into the TUI */ }
      }
    }
    refreshPresentation();
    return true;
  }

  function rows(): WorkerRow[] {
    return buildWorkerRows(views, duties, now());
  }

  function reorder(): void {
    if (!active || mode === "hide" || views.length === 0) return;
    if (!registered) { register(); return; }
    // Map re-insertion is the only public ordering: dropping our own key and setting it
    // again moves this widget below an above-editor widget registered after us.
    unregister();
    register();
  }

  function scheduleReorder(): void {
    if (!active || reorderTimer) return;
    reorderTimer = timers.after(reorderDelayMs, () => {
      reorderTimer = undefined;
      reorder();
    });
  }

  function start(context: ExtensionContext, reason?: string): void {
    stop();
    if (!context.hasUI) return;
    active = true;
    ctx = context;
    duties = currentDuties(context);
    const restored = reason === "new"
      ? { mode: "compact" as const, lastVisible: "compact" as const }
      : viewStateFromEntries(context.sessionManager.getEntries());
    mode = restored.mode;
    lastVisible = restored.lastVisible;
    if (!isLead(context)) return;
    // A lazy peer widget (Todos) may register while the session boots; re-check once after.
    scheduleReorder();
  }

  function stop(): void {
    active = false;
    stopClock();
    if (reorderTimer) {
      reorderTimer.cancel();
      reorderTimer = undefined;
    }
    unregister();
    views = [];
    duties = {};
    tui = undefined;
    ctx = undefined;
  }

  function update(next: readonly LeadWorkerMailboxView[] | undefined): void {
    if (!active || !ctx) return;
    if (!isLead(ctx)) { clear(); views = []; duties = {}; return; }
    views = next ? [...next] : [];
    duties = currentDuties(ctx);
    refreshPresentation();
  }

  return {
    start,
    stop,
    update,
    reorder,
    scheduleReorder,
    rows,
    isRegistered: () => registered,
    mode: () => mode,
    setMode: (next) => remember(next, true),
    show: () => remember(mode === "hide" ? lastVisible : mode, mode === "hide"),
    cycle: () => remember(nextVisibleMode({ mode, lastVisible }), true),
  };
}

/**
 * Install the widget for this Pi instance. Events only; no timers, watchers or widgets are
 * created until a Lead session starts, and everything is released on session_shutdown.
 */
export function installWorkerStatusWidget(
  pi: ExtensionAPI,
  options: WorkerStatusWidgetOptions = {},
): WorkerStatusWidget {
  const widget = createWorkerStatusWidget({
    ...options,
    persist: (state) => {
      try { pi.appendEntry(VIEW_ENTRY_TYPE, state); } catch { /* session write is best-effort */ }
      options.persist?.(state);
    },
  });
  pi.on("session_start", async (event, ctx) => { widget.start(ctx, event.reason); });
  pi.on("session_shutdown", () => { widget.stop(); });
  pi.registerCommand("herdr-workers", {
    description: "Lead worker status height: /herdr-workers compact|expand|hide|show",
    getArgumentCompletions: (prefix) => WORKER_VIEW_MODES
      .filter((verb) => verb.startsWith(prefix))
      .map((verb) => ({ value: verb, label: verb })),
    handler: async (args, ctx) => {
      const verb = parseWorkerViewCommand(args);
      if (!verb) {
        ctx.ui.notify("usage: /herdr-workers compact|expand|hide|show", "warning");
        return;
      }
      const ok = verb === "show" ? widget.show() : widget.setMode(verb);
      if (!ok) {
        ctx.ui.notify("herdr-workers: Lead pane only", "warning");
        return;
      }
      ctx.ui.notify(`Workers: ${widget.mode()}`, "info");
    },
  });
  pi.registerShortcut(WORKER_VIEW_SHORTCUT, {
    description: "Cycle the Lead worker status between compact and expanded",
    handler: async (ctx) => {
      if (!widget.cycle()) return;
      ctx.ui.notify(`Workers: ${widget.mode()}`, "info");
    },
  });
  // rpiv-todo registers its Todos overlay lazily (session replay/compact/tree and todo
  // tool executions), and it may land after this widget. A deferred, coalesced
  // re-registration keeps the worker rows below it without touching its widget.
  pi.on("tool_execution_end", (event) => { if (event.toolName === TODO_TOOL_NAME) widget.scheduleReorder(); });
  pi.on("session_compact", () => { widget.scheduleReorder(); });
  pi.on("session_tree", () => { widget.scheduleReorder(); });
  return widget;
}
