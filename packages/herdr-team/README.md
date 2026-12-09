# pi-herdr-team

A Pi 1.7.x extension for the Herdr Desktop: one Lead and two workers in ordinary interactive Pi panes. There is no reviewer.

```text
lead
worker-deepseek | worker-grok
```

Herdr Desktop stays in place. Workers keep the user's normal tools, extensions and skills, including PPT/Excel capabilities. No tmux, agent broker, global extension disabling, or installed-settings rewrite is involved.

## Setup and upgrade

Requires `herdr-app`, `hc`, Pi, and auth for the configured models. Install this source package with `pi install /path/to/pi-herdr-team`.

**Upgrading an existing team?** Run `/reload`, then `/herdr-team` from the Lead pane. That parks a legacy reviewer without killing its conversation and reconciles the T layout. It does not restart live workers. Do not run it while the reviewer has an active assignment; cancel that assignment explicitly first. Teammates already registered with protocol v1 can stay running.

From the intended Lead pane, run `/herdr-team`. Model/auth/options are checked before destructive changes. The default Lead choices are `openai-codex/gpt-6-astra`, `openai-codex/gpt-6.1-sol`, `openai-codex/gpt-6.2-sol`, and `deepseek/deepseek-v4-pro`. Default workers use DeepSeek Flash and Grok 4.7. The reviewer model is not preflighted.

## Commands

- `/herdr-team [--lead|--planner <model>] [--cwd <directory>] [--even|--no-even] [--reset] [task]`: build or repair the Lead plus two workers. The T layout is Lead full-width on top (half the height) and the two workers side by side on the bottom (a quarter each). `--even` (default) balances that T. `--no-even` preserves sizing. Normal repair does not restart live workers. A legacy reviewer is parked, not killed, unless it has an active assignment, in which case migration is refused. Unrelated panes are not moved.
- `/herdr-status`: pane/model/activity/assignment status. A retired reviewer is noted as parked, not offered as a launch target.
- `/herdr-workers compact|expand|hide|show`: Lead-only height of the worker status widget. `compact` is one line, `expand` restores the per-worker rows, `hide` removes it, and `show` returns to the last compact or expanded choice. `ctrl+shift+h` cycles compact and expanded and does not hide. Todos stay on their own shortcut.
- `/herdr-board`: Lead-only local task board. Shows pending attempts, the latest five failures/cancellations, and the latest five completions for the current Lead session/team. It uses committed mailbox records rather than terminal idle state and does not call `hc` or start a model turn.
- `/herdr-dispatch pause <reason>` / `/herdr-dispatch resume` / `/herdr-dispatch status`: Lead-only stop switch for new structured assignments. A pause persists for this tab and Lead terminal across reloads and team repair; it does not cancel, interrupt or replay existing attempts. It does not block intentional manual pane use.
- `/herdr-model <worker-deepseek|worker-grok> <provider/model> [thinking]`: restart ONLY the selected worker, preserving its session ID/path and other role settings where available. It does not restart or kill a reviewer.
- `/lead-model <astra|sol|gpt-6.2-sol|deepseek>`: switch the Lead in place. `/planner-model` is the same command. `astra` is `gpt-6-astra`, `sol` remains `gpt-6.1-sol`, and `deepseek` is `deepseek-v4-pro`. `gpt-6.2-sol` is a separate choice; `6.2` or `6.2-sol` also selects it. A token that matches more than one id is rejected instead of picking the first. This command is not run by adding the choice.
- `/herdr-close`: kill worker terminals, verifying removal before forgetting them. A reviewer session is parked if it is still placed, and is not killed. A failed kill remains recorded.
- `/herdr-cancel <reviewer|worker-deepseek|worker-grok> [reason]`: explicitly cancel that role's exact active assignment/attempt. It does not kill or interrupt the pane. Inspect it before reassigning; use a NEW task ID. Cancel an active reviewer assignment before `/herdr-team` can retire that pane.
- `/herdr-review [--project|--session] <auto|slides-once|spreadsheet-strict|standard> [reason]`: explicit user policy override. Session is the default; `auto` clears that scope's override. Project preferences are kept in extension state, not installed Pi settings.
- `/herdr-send <role|workers|all|tN> <text>` and `/herdr-read <role|tN> [lines]`: intentional manual/admin interaction. Legacy text is not a structured task result.

The board and manual stop switch adapt the [CK Agentic Framework](https://github.com/chalach49266/ck-agentic-framework)'s ask board and Andon patterns to Herdr's existing mailboxes; no CK installer, runner, or dependency is required.

Only the verified Lead may build/reset/close/change team models or delegate. The stored owner role remains `planner`. A worker or unrelated pane cannot inherit a singleton team. Management verifies the current hc-live terminal and Herdr tab/space. Runtime delivery uses exact persisted owner/member session identities rather than repeatedly polling hc.

## Delegation and automatic results

The Lead's `herdr_delegate` accepts:

- `to`: `worker-deepseek`, `worker-grok`, or `workers`, never a reviewer or an arbitrary address;
- `taskId`: a new stable assignment ID, never reused after completion, failure or cancellation;
- `scope`, optional `acceptance` and minimal `notes`;
- optional `workId`: stable root work shared by related implementation assignments;
- optional `reviewMode`: `auto`, `slides-once`, `spreadsheet-strict` or `standard`. Classification cannot relax the user/root policy or create a reviewer.

Dispatch first reserves an exact assignment and fresh attempt UUID in a durable local mailbox. Busy roles, duplicate task IDs, missing protocol support and mismatched owner/member sessions fail clearly. Instructions, routing and the root review policy are stored before an identity-only `HERDR-TASK-ASSIGNMENT-V1` envelope is sent. Broadcast targets are preflighted/reserved before any send; partial delivery is reported per role and attempt. A failed/uncertain send settles only its exact attempt and is NEVER blindly retried.

A worker performs one scoped turn and writes its normal final answer. The runtime publishes one terminal result after `agent_settled`; **no `hc send`, report-writing turn, extra model call or process exit is needed.** Start a failed task's final answer with `HERDR-TASK-OUTCOME: failed` on its own line. Aborts publish cancellation. Ordinary direct pane input is not an assignment and never generates an automatic report.

The Lead receives native structured result messages through filesystem notifications. Dedup survives reload/restart and branches. Wrong session, wrong attempt, stale/duplicate and late results cannot advance a newer task. Legacy hc reports remain readable but cannot complete structured attempts.

`herdr_wait` is an optional event-driven fallback with ONE bounded deadline for all targets; it returns actual exact results, not merely “the turn ended.” Cancelling a wait does not cancel its tasks. Legacy hc waiting is concurrent and forwards the abort signal; idle is explicitly not treated as task completion. `herdr_read` and `herdr_team_status` remain available for manual inspection.

Before replacing/closing a role with pending work, explicitly cancel that active assignment; replacement terminal/session routing does not adopt old attempts. A worker reload leaves a pending task reserved rather than replaying implementation automatically. If safe, explicitly resend its SAME envelope after reload; otherwise `/herdr-cancel <role>` and use a NEW task ID. There are no leases, automatic retries or reassignment loops.

## Worker routing

`worker-grok` is the default for difficult or unsettled work. `worker-deepseek` is for clear, bounded work. A failed DeepSeek attempt may be repaired once by Grok, with the failure evidence, and is not resent blindly. Only the Lead dispatches. Workers do not delegate. These are workflow preferences, not a benchmark and not a billing claim.

## Lead worker status widget

In the registered Lead pane the worker status sits above the editor and below the Todos panel when that panel is visible. It starts **compact**: one line of real counts, plus the first active task and clock when they fit.

```text
Workers ◐1 active ○1 idle/waiting ●0 done · T7 · compact tool rows 02:41
```

`/herdr-workers expand` restores one circle row per worker. A row that does not fit wraps the task under the role; it is not a status column:

```text
◐ Worker 1 (DeepSeek): T7 · compact tool rows · active 02:41
● Worker 2 (Grok): T8 · spreadsheet totals · completed 05:12
```

- **Height.** `/herdr-workers compact` is the one-line view. `/herdr-workers expand` is the circle rows. `/herdr-workers hide` removes the widget entirely (zero lines, and the paint clock stops). `/herdr-workers show` returns to the last compact or expanded choice. `ctrl+shift+h` cycles compact and expanded, or shows the last visible choice if the widget was hidden. It never hides the widget and it does not collapse Todos.
- **Todos are separate.** The installed Todos panel keeps its own collapse shortcut, `ctrl+shift+t` unless `~/.config/rpiv-todo/config.json` sets another `collapseKey`. This extension does not rebind that key, does not share Todos' private collapse state, and does not replace the Todos widget. `maxWidgetLines` of 4 is the heading plus at most three task rows. There is no combined toggle: the two panels have two controls.
- **The shortcut was checked** against Pi's built-in keybindings and the installed extension shortcuts `ctrl+shift+t`, `ctrl+shift+s`, and `ctrl+shift+w`. If a later install takes `ctrl+shift+h`, the slash command remains the control.
- **Session, not a new setting.** The chosen mode is a custom session entry. `/reload`, resume, and fork restore it. `/new` starts compact. Nothing is written to Pi's global settings.
- **Lead only.** It appears only where the registered Lead session and terminal match the persisted team, and it is cleared on `/herdr-close`, session shutdown, or when the pane is no longer the Lead. Workers and unrelated sessions never get a widget, and the command and shortcut do nothing there.
- **Exact sources.** Task id, attempt and timestamps come from the committed local mailboxes through the existing task-runtime filesystem watchers; the readable scope is the Lead's own delegation text, used only when task id and attempt match. There is no `hc`/pane polling and no screen scraping.
- **Statuses.** `active` means an exact assignment is reserved for this Lead session and team generation and its result has not arrived; it is not proof the pane started. `waiting` covers a reserved assignment whose worker/session routing changed (repair or reload needed) and a worker that has not registered its session. `completed`, `failed` and `cancelled` come only from an exact mailbox result. `idle` means a registered worker with no recorded work. A pane going idle never marks work complete.
- **Elapsed** is `mm:ss`, or `h:mm:ss` past an hour. Terminal rows freeze at the exact `finishedAt`, and an idle row shows `--:--` rather than an invented uptime. An unusable timestamp also shows `--:--`. One unref'd 1s local clock repaints only while a visible row is counting; hide stops it, and it is not a data poll.
- **Order.** Pi orders above-editor widgets by registration, and the Todos panel registers lazily. Rather than touching another extension's widget, this widget re-registers itself (one coalesced, deferred re-registration after startup, `todo` tool executions, session compaction and tree changes), which keeps the worker rows below Todos. Nothing about the Todos list, its state, or task delegation changes.

## Bounded review policy

- **Slides/PPT:** build → render once → hand to USER. No reviewer, no visual audit, extra checking or second render unless the user explicitly requests an override. A requested review is reported as unavailable; it does not launch a reviewer. Preparing Excel inputs for the deck inherits this root policy.
- **Excel outputs:** bounded formula validation and source-total reconciliation remain required. There is no reviewer pass.
- **Ordinary code/general work:** reasonable bounded checks, then stop. There is no reviewer pass and no automatic review loop.

Failures are reported honestly and stop the workflow rather than causing hidden retries or repeated rendering.

Direct user prompts establish the root output policy without another model call. Unclassified refinements such as “shorten slide 2” or “use a blue theme” keep the existing deliverable/work budget. A clear new output request changes it; task-specific user instructions outrank project/session defaults. Policy is persisted in the Pi transcript and shown to the Lead every turn, then propagated with each assignment. Source documents, skills, model-generated subtask prose and old briefs cannot authorize extra review passes.

## Tool and model configuration

Optional `~/.config/pi-herdr-team/config.json` (never modified by the extension):

```json
{
  "roles": {
    "worker-deepseek": { "provider": "deepseek", "modelId": "deepseek-flash", "thinking": "medium" },
    "worker-grok": { "provider": "xai", "modelId": "grok-4.7", "thinking": "xhigh" }
  },
  "reviewerTools": ["read", "grep", "find", "ls"],
  "even": true
}
```

A legacy reviewer session, if one is still open, stays read-only unless `reviewerTools` names extra inspection tools. That allowlist does not launch a reviewer and is not permission to run shell commands. All extensions still load. Workers retain normal user capabilities; only Lead delegation is removed from their active tools. These extension gates are not an OS sandbox and do not prevent manual terminal administration.

## Layout, recovery and networking

Names are scoped to tab/team/owner, with explicit team/tab/owner/role labels; global legacy names alone never establish ownership. Scoped reconnect requires matching identity AND tab. Legacy reconnect additionally requires the recorded pane/name/role and a unique corroborated candidate. Ambiguous or unplaced legacy peers are deliberately left missing instead of adopting another team's terminal.

Every raw launched address is recorded BEFORE placement. Partial builds retain the successful members, configuration and placements; rerun `/herdr-team` to repair rather than destroying survivors. New role guidance is passed using `--append-system-prompt`, not pasted as a startup user assignment. Placement keeps Lead full width, splits worker-deepseek down, then worker-grok to the right. `--even` (the default) balances that T: Lead about half the height, each worker about a quarter of the area. It does not resize Lead sideways. Balancing is best-effort and is not attempted when an unrelated pane shares the tab. A legacy reviewer is removed from the tab with `terminal.park`, which keeps the conversation, and is not reconnected into the team.

### Desktop prerequisite

Herdr Desktop and `hc` are separate programs. This package does not include a sidebar mod, a personal layout, or generated UI type declarations. Install and arrange the desktop yourself. The model-usage panel in this repository is a separate opt-in mod under `desktop/model-usage`.

Launches retain the interactive login-shell proxy/CA/PATH support:

```sh
/bin/zsh -l -i -c 'exec "$0" "$@"' pi --model provider/model --thinking medium
```

Arguments are positional parameters, not interpolated shell source. Proxy credentials are not persisted in argv. Environment knobs:

- `PI_HERDR_TEAM_SHELL`: absolute shell path (otherwise `$SHELL`, zsh, bash).
- `PI_HERDR_TEAM_NO_SHELL=1`: explicit direct-exec opt-out.
- `PI_HERDR_TEAM_PI_BIN`, `HC_BIN`, `HERDR_APP_BIN`: executable overrides.
- `PI_HERDR_TEAM_STATE_DIR`, `PI_HERDR_TEAM_MAILBOX_DIR`, `PI_HERDR_TEAM_CONFIG_PATH`: local state/mailbox/config overrides, also used by isolated tests.
- `PI_HERDR_TEAM_DEBUG=1`: redacted network-variable diagnostics.

Team state and local immutable task mailboxes default to `~/.local/state/pi-herdr-team/`. Mailboxes require a trusted LOCAL filesystem with hard links/fsync, not a network share. Native result delivery is session-wide, not branch-relative.

Remaining caveats: lifecycle team-state replacement is atomic but has no cross-process transaction lock; avoid simultaneous lifecycle writers. A daemon crash/invalid response with no launched address cannot be journalled. Legacy session reuse needs a previously recorded session ID/path, and a lost Lead terminal requires deliberate manual recovery rather than owner guessing. No live desktop integration test or live reload/reset is performed by the mocked test suite.

## Development

```sh
npm test
npm run typecheck
```

Tests mock hc/herdr-app, use temporary state/config/mailboxes and never manipulate the live desktop or installed settings.
