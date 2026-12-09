# Commands and keys

Two panels, two controls. This repository does not toggle Todos and the worker window together.

## Team

`/herdr-team` builds or repairs a Lead and two workers. It does not launch a reviewer. `/herdr-close` stops the worker panes it owns. `/herdr-status` and `/herdr-board` read local team and mailbox state.

`/lead-model` and `/planner-model` switch the Lead model in place:

- `astra` is `openai-codex/gpt-6-astra`
- `sol` remains `openai-codex/gpt-6.1-sol`
- `gpt-6.2-sol`, `6.2`, and `6.2-sol` select `openai-codex/gpt-6.2-sol`
- `deepseek` is `deepseek/deepseek-v4-pro`

A token that matches more than one id is rejected.

## Worker window

`/herdr-workers compact` is one count line. `expand` restores the circle rows. `hide` removes the widget. `show` returns to the last compact or expanded choice. `ctrl+shift+h` cycles compact and expanded, or shows the last visible choice if the window was hidden. It does not hide the window.

The circles are `◐` active, `○` idle or waiting, and `●` completed. Failed and cancelled counts use their own marks when they are not zero.

## Todos

Install `@juicesharp/rpiv-todo@2.16.0`. Collapse and expand with `ctrl+shift+t` unless your config sets `collapseKey`. The sample config sets only `maxWidgetLines` to 4, which is the heading plus at most three task rows. This repository does not modify the upstream package.
