# Install

The installer defaults to a dry run. It never edits Pi settings, never runs `pi install`, and never calls a billing or login endpoint.

```sh
scripts/install.sh
scripts/install.sh --apply
scripts/install.sh --apply --backup
scripts/install.sh --apply --todos-config
```

`--apply` copies `desktop/model-usage` runtime files into `$HERDR_APP_HOME/mods/model-usage` (`HERDR_APP_HOME` defaults to `$HOME/.config/herdr-app`). If that directory exists, the copy is skipped unless `--backup` renames it first. The copy includes `grok-fetch.mjs`. `helper.json` is written with the relative name `grok-fetch.mjs`, not an absolute path.

`--todos-config` writes the sample `maxWidgetLines` file only when `~/.config/rpiv-todo/config.json` is absent. It does not set `collapseKey`.

## Pi packages

The root `package.json` is a private Pi git package. `pi.extensions` lists both entrypoints. The nested packages stay installable on their own. Git clone ships the helper files those entrypoints import, including `fetch.mjs` and the Herdr team modules. This repository does not publish to npm.

Selective default, after `cd` into the clone or `$CK_WORKFLOW_DIR`:

```sh
pi install "$PWD/packages/herdr-team"
pi install "$PWD/packages/grok-usage"
```

Use one or both. Each command appends that source. It does not replace settings. Pi resolves the absolute path, then stores a path relative to the settings directory. `pi -e "$PWD/packages/herdr-team"` does not write settings. The worker window ships with the Herdr team package. Todos are not required for it.

Unfiltered `pi install git:github.com/chalakorn49265/ck-workflow` enables both Pi extensions. It does not install Todos or the desktop mod. Do not describe that command as selective.

To load one extension from the git source, append one of these objects to the existing `packages` array. A plain path includes that entrypoint only. A lone `+path` does not.

```json
{
  "source": "git:github.com/chalakorn49265/ck-workflow",
  "extensions": ["packages/herdr-team/extensions/herdr-team/index.ts"],
  "skills": [],
  "prompts": [],
  "themes": []
}
```

```json
{
  "source": "git:github.com/chalakorn49265/ck-workflow",
  "extensions": ["packages/grok-usage/extensions/grok-usage/index.js"],
  "skills": [],
  "prompts": [],
  "themes": []
}
```

`pi config` toggles discovered resources in the existing array. Off writes `-packages/herdr-team/extensions/herdr-team/index.ts` or `-packages/grok-usage/extensions/grok-usage/index.js` and leaves the other extension. On writes a `+` force-include.

Todos remain a separate opt-in:

```sh
pi install npm:@juicesharp/rpiv-todo@2.16.0
```

From that same directory, remove one entry with the same absolute path:

```sh
pi remove "$PWD/packages/herdr-team"
pi remove "$PWD/packages/grok-usage"
```

Removing a package does not delete the desktop mod.

## Checks that do not use the network for billing

```sh
cd packages/herdr-team
npm ci --ignore-scripts
npm run typecheck
npm test
cd ../..
node packages/grok-usage/extensions/grok-usage/fetch.test.mjs
node packages/grok-usage/extensions/grok-usage/footer.test.mjs
node --check desktop/model-usage/grok-fetch.mjs
node --check desktop/model-usage/gpt-fetch.mjs
node --check desktop/model-usage/scan.mjs
node desktop/model-usage/grok-status.test.mjs
node desktop/model-usage/paths.test.mjs
node scripts/privacy-scan.mjs
```

`npm ci` may contact the package registry for the pinned development tools. It must not be retried automatically if it fails.
