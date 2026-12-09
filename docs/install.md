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

Run these yourself after reading the package sources:

```sh
pi install ./packages/herdr-team
pi install ./packages/grok-usage
pi install npm:@juicesharp/rpiv-todo@2.16.0
```

`pi remove <source>` uninstalls a package entry. Removing a package does not delete the desktop mod.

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
