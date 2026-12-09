# ck BESET's workflow

A portable Herdr and Pi workflow: one Lead and two workers, a compact worker-status window, Todos from upstream `@juicesharp/rpiv-todo` 2.16.0, and a desktop panel with DeepSeek, Grok, and GPT bars.

The intended repository is `chalakorn49265/ck-besets-workflow`. This tree does not publish itself.

## What is included

- `packages/herdr-team`: Pi package. Lead plus two workers, `/lead-model` including `openai-codex/gpt-6.2-sol`, and `/herdr-workers` compact, expand, and hide.
- `packages/grok-usage`: optional Pi footer for the Grok weekly pool.
- `desktop/model-usage`: Herdr panel. It ships `grok-fetch.mjs` beside the mod. It does not point at a personal checkout.
- `config/examples`: samples only. Nothing here is installed unless you opt in.

Not included: credentials, session logs, usage caches, Pi settings, Herdr view state, generated UI declarations, or a sidebar mod.

## Prerequisites

- [Pi](https://github.com/badlogic/pi-mono) for the extensions.
- Herdr Desktop and `hc` for the team layout and the desktop panel.
- `curl` for the Grok and GPT helpers.
- Node.js 18 or newer to run the helpers and tests.

Accounts stay on your machine:

- Grok: `grok login`, or a local token variable read by the helper. No token is stored in this tree.
- Codex: your local Codex auth file. The GPT helper reads it when you run the panel.
- DeepSeek: the key in Pi's local auth file. The panel reads the balance endpoint with that key. The key is not in this tree.

## Install

`scripts/install.sh` prints a plan and changes nothing. Pass `--apply` only when you want the desktop mod copied. It refuses to overwrite an existing mod unless you also pass `--backup`. It does not edit Pi settings and does not run `pi install`.

```sh
scripts/install.sh
scripts/install.sh --apply --backup
```

Then, from a trusted checkout, install the Pi packages yourself:

```sh
pi install ./packages/herdr-team
pi install ./packages/grok-usage
pi install npm:@juicesharp/rpiv-todo@2.16.0
```

`pi -e ./packages/herdr-team` loads the team package for one invocation and does not write settings. Reload Pi after a package install.

Copy `config/examples/rpiv-todo.config.json` to `~/.config/rpiv-todo/config.json` only if that file is absent or you have merged it yourself. `maxWidgetLines` 4 is the heading plus at most three task rows. The sample does not set `collapseKey`, so Todos keeps upstream `ctrl+shift+t`.

## Commands and keys

- `/herdr-team` builds or repairs the Lead and two workers.
- `/lead-model astra|sol|gpt-6.2-sol|deepseek` switches the Lead. `sol` remains `gpt-6.1-sol`. `gpt-6.2-sol` is a separate choice.
- `/herdr-workers compact|expand|hide|show` changes only the worker window. `ctrl+shift+h` cycles compact and expanded. It does not collapse Todos.
- Todos collapse is upstream `ctrl+shift+t`, unless your own config sets another `collapseKey`.

Details are in `docs/commands.md`. Quota wording is in `docs/quotas.md`.

## Uninstall

Remove the Pi packages with `pi remove` for each source you added. Delete the desktop mod directory only if you installed it, after moving aside anything you edited. Delete a Todos config only if you created it from the sample. The dry-run script prints these paths and does not delete them.

## Checks

From `packages/herdr-team`, after `npm ci --ignore-scripts`: `npm run typecheck` and `npm test`. Grok and desktop checks are plain `node` commands listed in `docs/install.md`. They do not call billing endpoints.

## Platform

The nonvisual tests mock Herdr and do not launch a desktop. They were run where Pi and Node are installed. Other operating systems are not certified by this bundle.

## License

Own source: MIT, copyright chalakorn49265. See `THIRD_PARTY_NOTICES.md` for rpiv-todo, rpiv-config, Pi, and Herdr. Those projects are not relicensed by this file.
