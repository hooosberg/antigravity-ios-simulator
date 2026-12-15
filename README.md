# Antigravity iOS Simulator (`antigravity-ios-simulator`)

[![License: MIT](https://img.shields.io/badge/License-MIT-green?style=flat-square)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Xcode-555?style=flat-square)](#requirements)
[![Antigravity Plugin](https://img.shields.io/badge/Antigravity-Side%20Pane%20Plugin-4285F4?style=flat-square)](#installation)

**English** · [简体中文](./README.zh-CN.md)

> Built by **Hooosberg** — Independent developer & AI-era builder.  
> Blog & build notes: **[hooosberg.com](https://hooosberg.com)** · GitHub: **[@hooosberg](https://github.com/hooosberg)**

A lightweight **headless iOS Simulator plugin** for **Antigravity** on macOS. It mirrors the booted iOS Simulator directly inside Antigravity's side pane via `CoreSimulator` `IOSurface` (no `Simulator.app` window required), forwards touch and hardware buttons via Indigo HID, and features a built-in **Traffic-Light FIFO Queue (`sim-gate`)** that caps active simulators to **1 at a time** across concurrent AI chats—preventing RAM overload and freezes on Apple Silicon Macs (such as M1 16GB).

<p align="center">
  <img src="./assets/screenshot.png" alt="Antigravity iOS Simulator Side Pane with Traffic-Light FIFO Queue" width="480" />
</p>

## Features

- **Traffic-Light Single-Instance Queue (`sim-gate`)**: When multiple AI agent chats build and test iOS projects concurrently, a global mutex enforces a strict **max 1 active simulator** limit with visual traffic-light indicators (Green = Idle / 0 RAM, Amber = Active, Red+Amber = Queued), FIFO queuing, same-device warm handoff, idle auto-shutdown (`2m / 3m / 5m / 10m`), one-click **Kill All**, and crash/TTL deadlock recovery.
- **Headless Live Mirroring (`sim-capture`)**: Streams GPU-downscaled JPEG frames directly from `CoreSimulator`'s `IOSurface` without launching `Simulator.app`. Adjustable FPS cap (`15 / 20 / 30 / 60 fps`), auto-drops to `0 fps` on static screens, and sleeps when idle.
- **Direct Touch & Hardware Input (`sim-input`)**: Click, drag, swipe, Home, Lock/Wake, Rotate, and one-click Screenshot via `SimulatorKit` Indigo HID.
- **Per-Simulator Audio Mute (`sim-mute`)**: Mutes only the booted iOS Simulator via macOS CoreAudio Process Tap (`CATapMuted`), leaving Mac system volume and other apps untouched.
- **Foldable `iPhone Duo` Controls (`sim-duo-helper`)**: Cover/Inner screen switching, quick posture buttons (`0° / 90° / 180°`), continuous hinge slider, and virtual HID touch routing.
- **Zero npm Runtime Dependencies**: Pure Node.js ESM + native Swift/Objective-C helpers compiled locally on your Mac.

## Requirements

- **macOS** (Apple Silicon or Intel; CoreAudio Process Tap mute requires macOS 14.2+)
- **Xcode** & Command Line Tools (`xcrun simctl`, `swiftc`, `clang`)
- **Node.js** 20+
- **Antigravity** with local plugin support

## Installation

```bash
git clone https://github.com/hooosberg/antigravity-ios-simulator.git
cd antigravity-ios-simulator
./scripts/install.sh
```

The install script compiles the native helpers (`sim-capture`, `sim-input`, `sim-mute`) locally, installs the plugin to `~/.gemini/config/plugins/ios-simulator-pane`, and symlinks the traffic controller CLI to `~/.local/bin/sim-gate`.

Make sure `~/.local/bin` is in your `PATH`, then enable **iOS Simulator** in Antigravity's Plugins Manager.

## Usage (`sim-gate` Traffic Control CLI)

Wrap build/install/test commands with `sim-gate` instead of calling raw `xcrun simctl boot` so concurrent chats queue automatically and free RAM on exit:

```bash
# FIFO queue -> boot 1 simulator -> run command -> auto-shutdown or warm-handoff on exit
sim-gate run --owner "Chat-A (Auth)" --udid auto -- bash -c '
  xcrun simctl launch "$SIM_UDID" com.example.MyApp
'

# Check active holder, FIFO queue, and booted simulator count
sim-gate status

# Non-blocking probe (exits with code 2 and reports current holder + queue if busy)
sim-gate acquire --owner "Chat-B (Checkout)" --udid auto --no-wait

# Emergency cleanup: shut down all simulators and clear queue locks
sim-gate shutdown-all
```

## Project Structure

```text
antigravity-ios-simulator/
├── plugin.json                        # Antigravity plugin manifest
├── assets/                            # Plugin icon & README screenshot
├── scripts/
│   ├── build-helpers.sh               # Compiles native macOS helpers
│   └── install.sh                     # Builds and installs plugin + sim-gate CLI
├── skills/ios-simulator-pane/
│   └── SKILL.md                       # Agent runbook & traffic-control rules
└── sidecars/ios_simulator/
    ├── sidecar.json                   # Antigravity sidecar UI entrypoint
    ├── main.mjs                       # Sidecar server & lifecycle manager
    ├── sim-gate.mjs                   # Global single-instance FIFO controller
    ├── test-sim-gate.mjs              # Concurrency & crash-recovery test suite
    ├── index.html / app.js / styles.css
    └── helpers/
        ├── sim-capture.swift          # CoreSimulator IOSurface frame streamer
        ├── sim-input.m                # Indigo HID touch & button injector
        ├── sim-mute.m                 # CoreAudio Process Tap simulator mute
        └── sim-duo-helper.m           # Foldable iPhone Duo hinge & touch helper
```

## Running Tests

```bash
node sidecars/ios_simulator/test-sim-gate.mjs
```

## Changelog

See [CHANGELOG.md](./CHANGELOG.md) for full details.

- **v1.2.0** (2026-12-15): Native MJPEG push stream (`GET /api/stream` with 256 KB backpressure frame-dropping and instant sleep teardown), native `<img id="screen-stream">` decoding pipeline (bypassing JS `Blob`/`createImageBitmap`/Canvas overhead with seamless Canvas fallback), dimension-cached `fitScreenCanvas()` eliminating per-frame forced reflow, and event-driven default frame rate raised from `20 fps` to `60 fps` (still auto-dropping to `0 fps` when static).
- **v1.1.0** (2026-12-15): Zero-idle viewer sleep/wake lifecycle (`/api/viewer/wake`, `/api/usage/touch`, `?passive=1` and `headless` mode preventing background GPU capture wakeup, `204` sleep guard on `/api/frame`, and idle `simctl` polling skip), standalone HTTP fallback + `/api/health`, external-lease-safe VM shutdown, and seamless `sim-gate` warm handoff from passive sidecar leases to CLI callers.
- **v1.0.0** (2026-12-06): Initial open-source release with `IOSurface` live mirroring, Indigo HID touch/hardware injection, CoreAudio simulator mute, foldable `iPhone Duo` hinge support, and `sim-gate` FIFO traffic control.

## Acknowledgements

- Indigo HID wire format inspired by [facebook/idb](https://github.com/facebook/idb) (`FBSimulatorIndigoHID`)
- Foldable hinge & multi-display HID references: [artemnovichkov/hinge](https://github.com/artemnovichkov/hinge) and [skarol/duoctl](https://github.com/skarol/duoctl)

## License

[MIT License](./LICENSE) © 2026 Hooosberg
