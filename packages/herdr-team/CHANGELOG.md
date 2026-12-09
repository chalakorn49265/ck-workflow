# Changelog

## Unreleased

- Add `openai-codex/gpt-6.2-sol` as another Lead choice beside Astra, gpt-6.1-sol, and DeepSeek. Bare `sol` still means gpt-6.1-sol. Adding the choice does not switch the running Lead.
- The Lead worker status defaults to one compact count line. `/herdr-workers expand` restores the circle rows, `hide` removes the widget, and `show` returns to the last visible choice. `ctrl+shift+h` cycles compact and expanded only. The choice is a session entry: `/reload` restores it and `/new` starts compact. Todos are unchanged; their own `ctrl+shift+t` collapse remains.
- Add a Lead-only worker status widget above the editor: two rows with the real task id and scope, an accurate status (`active`, `waiting`, `completed`, `failed`, `cancelled`, `idle`) and a live `mm:ss`/`h:mm:ss` clock. It reads exact mailbox records through the existing task-runtime watchers, freezes terminal rows at `finishedAt`, never infers completion from pane idle, and shows `--:--` instead of an invented duration. One unref'd 1s clock repaints only while work is counting, no `hc`/pane polling is introduced, and it stays below the existing Todos panel via one coalesced deferred self re-registration (the Todos widget is not touched). Cleared on close/shutdown and never shown in workers or unrelated sessions. A later reload restores the saved height instead of discarding it.

- Default team is Lead plus two workers. No reviewer is launched, preflighted, targeted, or recommended. Internal owner role/state keys stay `planner` for session and mailbox compatibility. User-facing names, pane titles, and prompts say Lead. `/lead-model` is primary; `/planner-model`, `--planner`, and config `planner` remain aliases. Config `lead` is accepted only when `planner` is absent.
- Layout is a T: Lead full-width top half, workers equal bottom quarters. `/herdr-team` repair parks a legacy reviewer with `terminal.park` (conversation kept, not killed) and parks/rekeeps workers only when the measured geometry is not already a T. An already-parked reviewer is retired without a second park. An active reviewer assignment refuses migration and is not cancelled. Unrelated panes block park, kill, and resize. `--even` balances the T; `--no-even` leaves sizing alone. Lead is never parked.
- Reviewer delegation is forbidden. Review policy defaults to no reviewer while slides stay one render and spreadsheets keep formula and source-total checks.

## 0.4.0

- Add the planner's `/herdr-board`, a local, session-scoped view of pending assignments and exact terminal results. No live pane reads or model calls.
- Add the CK-inspired `/herdr-dispatch` pause/resume switch. A durable, team-scoped pause blocks new task reservations and sends without touching in-flight work; unreadable pause state blocks dispatch until explicitly cleared.
- Preserve existing assignment envelopes, worker result delivery, review limits, and pane layout.

## 0.3.0

- Require verified planner ownership; scope hc names/labels per tab/team and reconnect
  legacy roles only with corroborated identity/pane/tab. Keep partial builds recoverable,
  verify kills before forgetting members, and repair/switch only the affected teammate.
- Reserve exact durable assignments/attempts before dispatch, reject busy/duplicate tasks
  and unsupported old workers, and report partial/failed/uncertain sends without retries.
  Reload the planner and existing teammate panes once to register protocol v1; conversations stay.
- Publish worker results automatically after settlement; deliver/deduplicate native planner
  notifications through filesystem events with exact owner/member session routing. No shell
  reporting, extra report-writing model turn, automatic restart replay or LLM polling.
- Add explicit `/herdr-cancel <role>` recovery and a single-deadline, cancellable mailbox wait.
  Correlate activity by task/attempt; legacy text never settles structured work.
- Enforce root slides-once (one render, zero reviewers/audits), spreadsheet formula/reconciliation
  checks, and optional one-pass coding review. Persist user/project/session policy overrides
  with `/herdr-review`; preserve policy/work IDs across refinements and propagate root policy
  to subtasks. Task-specific user output intent wins over defaults.
- Pass new role guidance as appended system context, preserve interactive TUI and normal
  worker tools/extensions/skills, disable recursive delegation, and default reviewer tools to
  a configurable read-only allowlist without bash. Retain login-shell proxy and focus handling.
- Add isolated mocked integration, lifecycle, policy, cancellation, exact-correlation and
  runtime recovery/dedup tests. No live desktop or installed-settings changes.

## 0.2.0

- Show what each teammate is doing in `/herdr-status` and `herdr_team_status`: a phase
  with elapsed time (`working 2m 8s`, `idle 40s`, `missing`, `exited`) derived from hc's
  activity state and `status_ms`, plus the assignment the teammate is on, read back from
  the traffic entries the planner already appends when it delegates.
- Recover the assignment from the transcript (`dutiesFromEntries`): newest delegation per
  role wins, a later inbound report is marked `reported ... ago`, reports older than their
  assignment or with no assignment are ignored, and only this extension's traffic entries
  and known roles are used.
- Fall back to the pane for members with no recorded assignment: `paneActivity` keeps the
  last substantive lines of the screen and drops borders, `[hc]` notes, footer counters,
  splash art, model lists and key hints.
- Add `activity.ts` with `node --test` coverage, including screens captured from real Pi
  panes, and update the status test to the new column layout.

## 0.1.2

- Reconnect team members by their hc terminal name: when a member's recorded terminal
  is gone, `hc ls` is consulted for `herdr-reviewer`, `herdr-worker-deepseek` or
  `herdr-worker-grok`, the live address (and its pane) is adopted, and the team file is
  updated. `/herdr-status`, `/herdr-send`, `/herdr-read`, `herdr_delegate` and the other
  commands all look the team up through this reconciliation, so a repaired pane is used
  instead of being reported missing. Status shows `(reconnected from <old terminal>)`.
- Correct the README repair steps: on this Herdr build `/quit` closes the pane even with
  `--keep`, so the working repair relaunches the role through the login-shell wrapper
  with `--session <session.jsonl>`, then `terminal.keep` and `pane.rename`. History is
  preserved on disk and resumed.
- Add a test-only ESM resolver so `npm test` can load the extension modules, which use
  bundler-style extensionless relative imports.

## 0.1.1

- Launch teammates through an interactive login shell, so a pane inherits the same
  rc environment as the planner terminal (`HTTP(S)_PROXY`, `ALL_PROXY`, `NO_PROXY`,
  CA bundle, `PATH`). Launched directly by `hc run`, Pi saw the Herdr daemon's
  environment instead and timed out on provider hosts that are only reachable
  through a local proxy while the planner pane worked.
- Pass Pi and its arguments as shell positional parameters (`exec "$0" "$@"`), so no
  argument is ever interpolated into shell source and no proxy credential enters the
  `hc run` command line.
- Add `PI_HERDR_TEAM_SHELL` and `PI_HERDR_TEAM_NO_SHELL` knobs, a names-only
  networking log line under `PI_HERDR_TEAM_DEBUG`, and README notes on repairing
  already-running panes without losing their sessions.
- Extract `hcRunAgentArgv` and the shell/redaction helpers, with `node --test`
  coverage; add `npm run typecheck` and `npm test`.

## 0.1.0

- Add `/herdr-team` to split the current Herdr tab into planner, reviewer and two
  worker panes, name them, and balance them to roughly equal columns.
- Ask for the planner model per run (gpt-6-astra, gpt-6.1-sol, deepseek-v4-pro
  fallback) and switch this session to it with `pi.setModel`.
- Start each teammate as its own Pi process with `hc run --no-parent
  --outlive-parent --keep`, using its own model and thinking level.
- Deliver role briefs into the running TUI and confirm delivery, since Pi ignores
  positional prompts in interactive mode.
- Verify each kept pane landed in this tab; park and retry otherwise.
- Add `herdr_delegate`, `herdr_send`, `herdr_wait`, `herdr_read` and
  `herdr_team_status` tools for the planner.
- Add `/herdr-status`, `/herdr-send`, `/herdr-read`, `/herdr-model`,
  `/planner-model` and `/herdr-close`. `/herdr-model` restarts a teammate on a new
  model and rebuilds the panes, since Pi's `/model` opens an interactive picker.
- Skip column balancing and say so when the tab already holds other panes.
- Persist team state per tab in `~/.local/state/pi-herdr-team/teams.json`.
- Log every assignment as a readable `herdr-team-traffic` transcript entry
  ("Planner → Worker 1 (DeepSeek) · T3") and register a renderer for it.
- Rewrite incoming hc reports into "Worker 1 (DeepSeek) → Planner: …" before the
  message reaches the model or the screen, so no terminal address appears in the
  conversation.
- Workers open their reports with their role name; assignments say "report to the
  Planner" instead of quoting an address in the human-facing text.
