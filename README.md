# ck-workflow

A portable Herdr and Pi workflow: one Lead and two workers, a compact worker-status window, Todos from upstream `@juicesharp/rpiv-todo` 2.16.0, and a desktop panel with DeepSeek, Grok, and GPT bars.

The intended repository is `chalakorn49265/ck-workflow`. This tree does not publish itself.

## Pane split

The Lead pane is across the top. DeepSeek and Grok are the two workers underneath. Private details are redacted.

![Lead above the DeepSeek and Grok workers. Private details are redacted.](docs/assets/herdr-pane-split.png)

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

Each piece is opt-in. Nothing in this repository edits Pi settings. `pi install` appends one source to the existing `packages` array. It does not replace that array or the rest of the settings file.

### Herdr team and Grok footer

The selective default is a clone, then one or both nested packages. `cd` into the clone, or into `$CK_WORKFLOW_DIR` if that names it, and pass quoted absolute paths:

```sh
git clone https://github.com/chalakorn49265/ck-workflow.git
cd ck-workflow
pi install "$PWD/packages/herdr-team"
pi install "$PWD/packages/grok-usage"
```

Install either command, or both. Pi resolves that absolute path, then stores a path relative to the settings directory. `pi remove` uses the same absolute path from that directory. `pi -e "$PWD/packages/herdr-team"` loads the team for one invocation and does not write settings. The worker window is part of `packages/herdr-team`. Todos are not required for it.

`pi install git:github.com/chalakorn49265/ck-workflow` is not selective. That unfiltered git source enables both Pi extensions in the root manifest: the Herdr team and the Grok footer. It does not install Todos, and it does not install the desktop panel.

To keep the git source and load only one extension, append a filter object to the existing `packages` array. A plain path is an include. A lone `+path` does not disable the other extension.

Herdr team only:

```json
{
  "source": "git:github.com/chalakorn49265/ck-workflow",
  "extensions": ["packages/herdr-team/extensions/herdr-team/index.ts"],
  "skills": [],
  "prompts": [],
  "themes": []
}
```

Grok footer only:

```json
{
  "source": "git:github.com/chalakorn49265/ck-workflow",
  "extensions": ["packages/grok-usage/extensions/grok-usage/index.js"],
  "skills": [],
  "prompts": [],
  "themes": []
}
```

`pi config` edits that same array in place. It starts in personal settings. Press Tab for project settings. Turning one extension off writes an exact `-packages/...` exclusion and leaves the other extension. Turning one on writes a `+` force-include, which does not by itself disable the other.

### Todos

Todos stay the upstream package. They are not part of the root git install.

```sh
pi install npm:@juicesharp/rpiv-todo@2.16.0
```

Copy `config/examples/rpiv-todo.config.json` to `~/.config/rpiv-todo/config.json` only if that file is absent or you have merged it yourself. `maxWidgetLines` 4 is the heading plus at most three task rows. The sample does not set `collapseKey`, so Todos keeps upstream `ctrl+shift+t`.

### Desktop panel

The desktop mod is not a Pi package. `scripts/install.sh` prints a plan and changes nothing. Pass `--apply` only when you want the mod copied. If the destination exists, the copy is skipped unless you also pass `--backup`.

```sh
scripts/install.sh
scripts/install.sh --apply --backup
```

Reload Pi after a package install.

## Commands and keys

- `/herdr-team` builds or repairs the Lead and two workers.
- `/lead-model astra|sol|gpt-6.2-sol|deepseek` switches the Lead. `sol` remains `gpt-6.1-sol`. `gpt-6.2-sol` is a separate choice.
- `/herdr-workers compact|expand|hide|show` changes only the worker window. `ctrl+shift+h` cycles compact and expanded. It does not collapse Todos.
- Todos collapse is upstream `ctrl+shift+t`, unless your own config sets another `collapseKey`.

Details are in `docs/commands.md`. Quota wording is in `docs/quotas.md`.

## Uninstall

From the clone, or from `$CK_WORKFLOW_DIR`, remove only the package you added:

```sh
pi remove "$PWD/packages/herdr-team"
pi remove "$PWD/packages/grok-usage"
```

Delete the desktop mod directory only if you installed it, after moving aside anything you edited. Delete a Todos config only if you created it from the sample. The dry-run script prints these paths and does not delete them.

## Checks

From `packages/herdr-team`, after `npm ci --ignore-scripts`: `npm run typecheck` and `npm test`. Grok and desktop checks are plain `node` commands listed in `docs/install.md`. They do not call billing endpoints.

## Platform

The nonvisual tests mock Herdr and do not launch a desktop. They were run where Pi and Node are installed. Other operating systems are not certified by this bundle.

## License

Own source: MIT, copyright chalakorn49265. See `THIRD_PARTY_NOTICES.md` for rpiv-todo, rpiv-config, Pi, and Herdr. Those projects are not relicensed by this file.
