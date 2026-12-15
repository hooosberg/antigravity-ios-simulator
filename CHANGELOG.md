# Changelog

All notable changes to `antigravity-ios-simulator` are documented in this file.

## [Unreleased] (Next: v1.2.0)

### Performance & Rendering Pipeline (`389cd61`)
- **Native MJPEG Push Stream (`GET /api/stream`)** (`sidecars/ios_simulator/main.mjs`):
  - Added a single persistent `multipart/x-mixed-replace` push endpoint so live frames stream directly without per-frame HTTP request/response overhead or serial polling stalls.
  - Added 256 KB socket backpressure frame-dropping to prevent stale frame queuing on slow connections, and immediate stream teardown when the viewer enters sleep/hidden mode.
- **Native Browser `<img>` Decoding + Zero-Reflow Canvas Fallback** (`sidecars/ios_simulator/index.html`, `styles.css`, `app.js`):
  - Added `<img id="screen-stream">` to render MJPEG streams directly through the browser/WebKit native image pipeline, bypassing the JS `fetch -> Blob -> createImageBitmap -> Canvas 2D` decode path for substantially lower CPU/GPU overhead and frame latency (especially inside `WKWebView` hosts).
  - Automatically falls back to the Canvas pipeline when streaming is unavailable or when non-zero viewport rotation requires canvas transforms.
  - Cached target dimensions and rotation state in `fitScreenCanvas()` to eliminate per-frame forced synchronous layout reflows (`clientWidth`/`clientHeight` reads followed by style writes on every frame).
- **Default 60fps Event-Driven Capture** (`sidecars/ios_simulator/main.mjs`, `app.js`):
  - Raised the default `preferredMaxFps` from `20` to `60` for near-native smoothness during scrolling and animations, while retaining event-driven capture that automatically drops to `0 fps` on static screens.

## [1.1.0] - 2026-12-15

### Added & Improved
- **Zero-Idle Viewer Sleep/Wake Lifecycle**: Added `/api/viewer/wake`, `/api/usage/touch`, `?passive=1` / `headless` mode (preventing headless tool calls from waking GPU capture), `204` sleep guard on `/api/frame`, and idle `simctl` polling skip.
- **Standalone HTTP Fallback & Health Check**: Added standalone HTTP server fallback and `GET /api/health` endpoint for external sidecar hosts.
- **External-Lease-Safe Shutdown & Warm Handoff**: Preserved active external simulator leases during sidecar shutdown and enabled seamless `sim-gate` warm handoff from passive sidecar leases to CLI callers.
- **Test Hardening**: Fixed race condition in `test-sim-gate.mjs` Test 7 (`ShortWait`).

## [1.0.0] - 2026-12-06

### Added
- Initial open-source release with `CoreSimulator` `IOSurface` headless live mirroring (`sim-capture`), Indigo HID touch & hardware button injection (`sim-input`), CoreAudio Process Tap per-simulator audio mute (`sim-mute`), foldable `iPhone Duo` hinge controls (`sim-duo-helper`), and `sim-gate` single-instance FIFO traffic control.
