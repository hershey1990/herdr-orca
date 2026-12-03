#!/bin/sh
# Copies this layout's mods and layout from your Herdr home into the repo, so a commit
# captures what you're running. Leaves out the type files Herdr writes itself.
set -e
cd "$(dirname "$0")"
HOME_DIR="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
for mod in mods/*/; do
  name=$(basename "$mod")
  rsync -a --delete --exclude gpui-kit.d.ts --exclude herdr.d.ts --exclude jsconfig.json \
    --exclude node_modules --exclude .cache --exclude .DS_Store \
    "$HOME_DIR/mods/$name/" "mods/$name/"
  # Settings a mod.schema.json describes are your own choices (Mod settings): ship the defaults.
  if [ -f "mods/$name/mod.schema.json" ] && jq -e '.settings' "mods/$name/mod.json" >/dev/null 2>&1; then
    jq 'del(.settings)' "mods/$name/mod.json" > "mods/$name/mod.json.tmp" && mv "mods/$name/mod.json.tmp" "mods/$name/mod.json"
  fi
done
# The modern Herdr 0.1.20 shell lives at layouts/orca-modern.json in this install.
jq 'del(.cloned_from)' "$HOME_DIR/layouts/orca-modern.json" > layouts/orca-modern.json
echo "Synced $(ls mods | wc -l | tr -d ' ') mods and layouts/orca-modern.json"
