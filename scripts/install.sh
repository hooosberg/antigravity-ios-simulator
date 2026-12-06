#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN_DIR="${ANTIGRAVITY_PLUGIN_DIR:-$HOME/.gemini/config/plugins/ios-simulator-pane}"
BIN_DIR="${HOME}/.local/bin"

"$ROOT_DIR/scripts/build-helpers.sh"

echo "Installing plugin to: $PLUGIN_DIR"
mkdir -p "$PLUGIN_DIR/assets" "$PLUGIN_DIR/skills/ios-simulator-pane" "$PLUGIN_DIR/sidecars/ios_simulator/helpers"

cp "$ROOT_DIR/plugin.json" "$PLUGIN_DIR/plugin.json"
cp "$ROOT_DIR/assets/logo.svg" "$PLUGIN_DIR/assets/logo.svg"
cp "$ROOT_DIR/skills/ios-simulator-pane/SKILL.md" "$PLUGIN_DIR/skills/ios-simulator-pane/SKILL.md"
cp "$ROOT_DIR/sidecars/ios_simulator/"*.mjs \
   "$ROOT_DIR/sidecars/ios_simulator/"*.json \
   "$ROOT_DIR/sidecars/ios_simulator/"*.html \
   "$ROOT_DIR/sidecars/ios_simulator/"*.js \
   "$ROOT_DIR/sidecars/ios_simulator/"*.css \
   "$PLUGIN_DIR/sidecars/ios_simulator/"

cp "$ROOT_DIR/sidecars/ios_simulator/helpers/"*.swift \
   "$ROOT_DIR/sidecars/ios_simulator/helpers/"*.m \
   "$PLUGIN_DIR/sidecars/ios_simulator/helpers/"

for bin in sim-capture sim-input sim-mute; do
  if [[ -x "$ROOT_DIR/sidecars/ios_simulator/helpers/$bin" ]]; then
    cp "$ROOT_DIR/sidecars/ios_simulator/helpers/$bin" "$PLUGIN_DIR/sidecars/ios_simulator/helpers/$bin"
  fi
done

chmod +x "$PLUGIN_DIR/sidecars/ios_simulator/sim-gate.mjs"

mkdir -p "$BIN_DIR"
ln -sf "$PLUGIN_DIR/sidecars/ios_simulator/sim-gate.mjs" "$BIN_DIR/sim-gate"

echo ""
echo "Installation complete!"
echo "  Plugin path : $PLUGIN_DIR"
echo "  CLI symlink : $BIN_DIR/sim-gate"
echo ""
echo "Next steps:"
echo "  1. Ensure ~/.local/bin is in your PATH."
echo "  2. Reload or enable 'iOS Simulator' in Antigravity Plugins Manager."
