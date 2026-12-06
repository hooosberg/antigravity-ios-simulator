#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HELPERS_DIR="$ROOT_DIR/sidecars/ios_simulator/helpers"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: ios-simulator-pane native helpers require macOS with Xcode installed." >&2
  exit 1
fi

echo "[1/3] Compiling sim-capture (Swift / CoreSimulator IOSurface)..."
swiftc -O -F /Library/Developer/PrivateFrameworks \
  -framework CoreImage -framework Foundation -framework IOSurface \
  "$HELPERS_DIR/sim-capture.swift" -o "$HELPERS_DIR/sim-capture"

echo "[2/3] Compiling sim-input (Objective-C / Indigo HID)..."
clang -fobjc-arc -O2 -framework Foundation -framework CoreGraphics \
  "$HELPERS_DIR/sim-input.m" -o "$HELPERS_DIR/sim-input"

echo "[3/3] Compiling sim-mute (Objective-C / CoreAudio Process Tap)..."
if clang -fobjc-arc -O2 -framework Foundation -framework CoreAudio \
  "$HELPERS_DIR/sim-mute.m" -o "$HELPERS_DIR/sim-mute" 2>/dev/null; then
  echo "      sim-mute compiled successfully."
else
  echo "      Warning: sim-mute skipped (requires macOS 14.2+ SDK with AudioHardwareTapping.h)."
fi

chmod +x "$ROOT_DIR/sidecars/ios_simulator/sim-gate.mjs"
echo "Done. Native helpers ready in: $HELPERS_DIR"
