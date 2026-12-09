#!/bin/sh
# Opt-in installer. Default is a dry run. Does not edit Pi settings or call pi install.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
APPLY=0
BACKUP=0
TODOS=0
HERDR_HOME=${HERDR_APP_HOME:-"$HOME/.config/herdr-app"}
DEST="$HERDR_HOME/mods/model-usage"
TODOS_DEST="$HOME/.config/rpiv-todo/config.json"

for arg in "$@"; do
  case "$arg" in
    --dry-run) APPLY=0 ;;
    --apply) APPLY=1 ;;
    --backup) BACKUP=1 ;;
    --todos-config) TODOS=1 ;;
    *) echo "usage: scripts/install.sh [--dry-run] [--apply] [--backup] [--todos-config]" >&2; exit 2 ;;
  esac
done

plan() { printf 'plan: %s\n' "$1"; }

plan "desktop mod source: $ROOT/desktop/model-usage"
plan "desktop mod dest: $DEST"
plan "helper.json grokFetch=grok-fetch.mjs (relative name only)"
plan "pi settings: not modified"
plan "pi install: not run; see docs/install.md"

if [ -d "$DEST" ]; then
  plan "dest exists; copy skipped unless --apply --backup"
else
  plan "dest absent; --apply would create it"
fi

if [ "$TODOS" -eq 1 ]; then
  if [ -f "$TODOS_DEST" ]; then
    plan "todos config exists; not overwritten"
  else
    plan "todos config absent; --apply would write maxWidgetLines 4 only"
  fi
else
  plan "todos config: not requested"
fi

if [ "$APPLY" -eq 0 ]; then
  echo "dry-run only"
  exit 0
fi

if [ -d "$DEST" ]; then
  if [ "$BACKUP" -eq 0 ]; then
    echo "refusing to overwrite $DEST; rerun with --backup" >&2
    exit 3
  fi
  stamp=$(date +%Y%m%d%H%M%S)
  mv "$DEST" "$DEST.bak-$stamp"
  echo "moved existing mod aside"
fi

mkdir -p "$DEST"
for name in main.js grok-status.js grok-fetch.mjs gpt-fetch.mjs scan.mjs paths.js mod.json jsconfig.json; do
  cp "$ROOT/desktop/model-usage/$name" "$DEST/$name"
done
printf '%s\n' '{ "grokFetch": "grok-fetch.mjs" }' > "$DEST/helper.json"
echo "installed desktop mod with relative helper name"

if [ "$TODOS" -eq 1 ] && [ ! -f "$TODOS_DEST" ]; then
  mkdir -p "$(dirname "$TODOS_DEST")"
  cp "$ROOT/config/examples/rpiv-todo.config.json" "$TODOS_DEST"
  echo "wrote todos sample because it was absent"
fi
