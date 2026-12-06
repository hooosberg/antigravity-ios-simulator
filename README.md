# iOS Simulator Pane for Antigravity

[![License: MIT](https://img.shields.io/badge/License-MIT-green?style=flat-square)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Xcode-555?style=flat-square)](#requirements)
[![Antigravity Plugin](https://img.shields.io/badge/Antigravity-Side%20Pane%20Plugin-4285F4?style=flat-square)](#installation)

**English** · [简体中文](./README.zh-CN.md)

> Built by **Hooosberg** — Independent developer & AI-era builder.  
> Blog & build notes: **[hooosberg.com](https://hooosberg.com)** · GitHub: **[@hooosberg](https://github.com/hooosberg)**

A lightweight **headless iOS Simulator side-pane plugin** for **Antigravity** on macOS. It mirrors the booted iOS Simulator framebuffer directly via `CoreSimulator` `IOSurface` (no `Simulator.app` window required), forwards mouse/touch and hardware buttons via Indigo HID, and enforces **single-instance FIFO traffic control (`sim-gate`)** so multiple concurrent AI chats never overload low-RAM Apple Silicon Macs (such as M1 16GB).

<p align="center">
  <img src="./assets/screenshot.png" alt="iOS Simulator Side Pane for Antigravity" width="460" />
</p>

## Features

- **Headless Live Mirroring (`sim-capture`)**: Streams GPU-downscaled JPEG frames directly from `CoreSimulator`'s `IOSurface` without launching `Simulator.app`. Adjustable FPS cap (`15 / 20 / 30 / 60 fps`), automatically drops to `0 fps` when static, and sleeps when idle.
- **Direct Touch & Hardware Input (`sim-input`)**: Click, drag, swipe, Home, Lock/Wake, Rotate, and one-click Screenshot via `SimulatorKit` Indigo HID.
- **Per-Simulator Audio Mute (`sim-mute`)**: Mutes only the booted iOS Simulator via macOS CoreAudio Process Tap (`CATapMuted`) without affecting system volume or other apps.
- **Single-Instance Traffic Control (`sim-gate`)**: Hard cap of **1 active simulator** across concurrent Antigravity chats and projects, with strict FIFO queuing, same-device warm handoff, idle auto-shutdown, and stale/crashed lease recovery.
- **Foldable `iPhone Duo` Support (`sim-duo-helper`)**: Cover/Inner screen switching, quick posture buttons (`0° / 90° / 180°`), continuous hinge angle slider, and virtual HID touch routing.
- **Zero npm Runtime Dependencies**: Pure Node.js ESM + native Swift/Objective-C helpers compiled locally on your Mac.

## Requirements

- **macOS** (Apple Silicon or Intel; CoreAudio Process Tap mute requires macOS 14.2+)
- **Xcode** & Command Line Tools (`xcrun simctl`, `swiftc`, `clang`)
- **Node.js** 20+
- **Antigravity** with local plugin support

## Installation

```bash
git clone https://github.com/hooosberg/ios-simulator-pane.git
cd ios-simulator-pane
./scripts/install.sh
```

The install script compiles the native helpers (`sim-capture`, `sim-input`, `sim-mute`) locally, installs the plugin to `~/.gemini/config/plugins/ios-simulator-pane`, and symlinks the traffic controller CLI to `~/.local/bin/sim-gate`.

Make sure `~/.local/bin` is in your `PATH`, then enable **iOS Simulator** in Antigravity's Plugins Manager.

## Usage (`sim-gate` CLI)

When running builds or UI tests from agents or terminals, wrap commands with `sim-gate` instead of calling `xcrun simctl boot` directly:

```bash
# Queue in FIFO order -> boot 1 simulator -> run command -> auto-shutdown or warm-handoff on exit
sim-gate run --owner "MyApp" --udid auto -- bash -c '
  xcrun simctl launch "$SIM_UDID" com.example.MyApp
'

# Inspect active holder, queue, and booted simulators
sim-gate status

# Non-blocking check (exits with code 2 and returns current holder if busy)
sim-gate acquire --owner "MyApp" --udid auto --no-wait

# Emergency cleanup: shut down all simulators and clear leases
sim-gate shutdown-all
```

## Project Structure

```text
ios-simulator-pane/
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

## Acknowledgements

- Indigo HID wire format inspired by [facebook/idb](https://github.com/facebook/idb) (`FBSimulatorIndigoHID`)
- Foldable hinge & multi-display HID references: [artemnovichkov/hinge](https://github.com/artemnovichkov/hinge) and [skarol/duoctl](https://github.com/skarol/duoctl)

## License

[MIT License](./LICENSE) © 2026 Hooosberg
