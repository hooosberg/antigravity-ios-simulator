---
name: ios-simulator-pane
description: Build, install, and test iOS apps side-by-side using the headless iOS Simulator side pane (`ios-simulator-pane`), mirroring CoreSimulator IOSurface frames and forwarding touch/hardware input.
---

# iOS Simulator Sidecar Runbook (M1 Single-Instance Traffic Control)

Use this skill when developing, visually inspecting, or interactive-testing any iOS / iPadOS / iPhone Duo foldable app inside Antigravity.

## 0. Mandatory Traffic Control Rule (Apple M1 16GB — Max 1 Booted Simulator)

This Mac enforces a **strict global limit of 1 active iOS Simulator** across all concurrent chats, projects, and sidecar panes via `sim-gate` (`~/.local/bin/sim-gate`).

- **NEVER call raw `xcrun simctl boot` directly** or leave a simulator running after a task finishes.
- **ALWAYS wrap build/install/test runs with `sim-gate run`** so multiple chats automatically queue in strict FIFO order, run one at a time, and automatically shut down the simulator on exit (or warm-handoff if the next queued task wants the exact same UDID):

```bash
# Recommended: auto-queue -> boot only this 1 simulator -> run -> auto-shutdown / handoff on exit
sim-gate run --owner "<ProjectOrChatName>" --udid "<DEVICE_UDID_OR_auto>" -- bash -c '
  xcodebuild build -project <Proj>.xcodeproj -scheme <Scheme> \
    -destination "platform=iOS Simulator,id=$SIM_UDID" \
    -derivedDataPath /tmp/<App>-DerivedData
  xcrun simctl install "$SIM_UDID" /tmp/<App>-DerivedData/Build/Products/Debug-iphonesimulator/<App>.app
  xcrun simctl launch "$SIM_UDID" <BUNDLE_ID>
'

# Check live traffic queue / holder / booted count
sim-gate status

# Non-blocking probe (exits with code 2 and returns current holder + queue info if busy)
sim-gate acquire --owner "<Project>" --udid auto --no-wait

# Manual multi-step session (ALWAYS release when done!)
LEASE_ID=$(sim-gate acquire --owner "<Project>" --udid auto | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.lease?.leaseId||'')")
# ... work with simulator ...
sim-gate release --lease "$LEASE_ID"

# Emergency cleanup: shut down ALL simulators and free RAM immediately
sim-gate shutdown-all
```

## 1. Device Discovery & Manual Inspection

```bash
# List available devices (read-only, safe anytime)
xcrun simctl list devices available
```

## 2. Open the Live Side Pane

When the `ios-simulator-pane` plugin is enabled and running, offer the user a clickable pill on its own line:

```markdown
[iOS Simulator](sidecar://ios-simulator-pane/ios_simulator/)
```

And use `[iOS Simulator](customization://ios-simulator-pane)` if the user needs to enable, disable, or inspect the plugin.

## 3. Native Helper Binaries (Headless Testing)

Located at `~/.gemini/config/plugins/ios-simulator-pane/sidecars/ios_simulator/helpers/`:
- `sim-capture`: Streams `[u32 BE len][JPEG]` frames from the booted simulator's `CoreSimulator` IOSurface without launching `Simulator.app`, supporting `select-display` NDJSON switching between outer cover and inner foldable screens.
- `sim-input`: Host-side Indigo HID injector for standard iPhone / iPad touch and hardware buttons (`home`, `lock`).
- `sim-duo-helper.m`: Automatically compiled and cached per Xcode developer dir (`helpers/.cache/`) and executed inside the booted foldable simulator via `xcrun simctl spawn <udid> ... daemon`. Sends vendor-defined HID posture/hinge sweep events (`0xFF61/0x5B`, `hinge-slider-control`, `orientation-picker-control`) and routes virtual HID digitizer touches (`HIDVirtualEventService`) directly to whichever display (`displayUUID`: Cover vs Inner) is currently active.

## 4. iPhone Duo Controls in Side Pane & REST API

When an `iPhone Duo` (`iPhone-Duo`) simulator is booted (requires **Xcode 27.1+ / 27.2** and the **`iPhone19-4`** simulator runtime):
- The side-pane toolbar shows **外屏 / 内屏** badge, **合盖 (`0°`)** / **半折 (`90°`)** / **展开 (`180°`)** quick buttons, and a continuous **`0°–180°` hinge slider**.
- Sidecar API endpoints:
  - `POST /api/device/hinge` (`{"posture":"closed|half|open"}` or `{"degrees":0..180,"duration":0.45}`)
  - `POST /api/device/rotate` (rotates active Duo display via `sim-duo-helper` and verifies `currentOrientation`)
  - `POST /api/screenshot` (automatically passes `--display=<activeDisplayId>` for active cover/inner display)
  - `POST /api/viewer/config` (`{"maxFps":20|30|60,"maxEdge":760}`) & `POST /api/viewer/sleep` (immediately releases capture/input helpers)

## 5. Video Recording & High-Res Capture (AI Discipline)

- **Never record the side-pane web canvas** for demos, App Previews, or marketing videos (the side pane streams GPU-downscaled `760px` JPEG at 30fps for low power and responsiveness).
- **Always use native Apple hardware-encoded `simctl` recording** directly from the booted simulator (full native resolution, 60fps HEVC, near-zero CPU):
  ```bash
  # Start recording in background (pass --display=<id> on iPhone Duo if needed)
  xcrun simctl io "<DEVICE_UDID>" recordVideo --codec=hevc --force /path/to/demo.mp4

  # Stop recording cleanly by sending SIGINT (NOT SIGKILL) so MP4 moov atom finalizes
  kill -INT <RECORD_PID>
  ```
- **Avoid spawning `xcrun simctl io screenshot` in tight loops** (each invocation opens a kernel `IOSurface` client). For live visual inspection, prefer the sidecar's in-memory frame (`GET /api/frame`) or single on-demand `POST /api/screenshot` / `XCTest` `XCUIScreen.main.screenshot()`.

## 6. Lifecycle & Resource Hygiene (v2.0)

- Helpers (`sim-capture`, `sim-input`, `sim-duo-helper`) are strictly **on-demand**: zero background helper processes and zero `IOSurface` handles are held when no simulator is booted or when the side pane is hidden/idle for >25s.
- Always let the sidecar (or `xcrun simctl shutdown`) tear down helpers gracefully before shutting down a simulator; if an emergency restart is needed, call `POST /api/device/restart`.
