# WebTool

Real-time 30 → 60 and 60 → 120 FPS browser video frame interpolation powered by Rust/WebAssembly and WebGL2 optical flow.

![Rust/WASM](https://img.shields.io/badge/Rust%2FWASM-wasm32--unknown--unknown-000000?logo=rust)
![WebGL2](https://img.shields.io/badge/WebGL2-GLSL%20ES%203.00-990000?logo=webgl)
![Manifest V3](https://img.shields.io/badge/Manifest%20V3-Chromium%20%2B%20Firefox-1FB6A6)
[![MIT License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Latest Release](https://img.shields.io/github/v/release/Alibaba1234s/WebTool?label=release)](https://github.com/Alibaba1234s/WebTool/releases/latest)

## Download

- **Latest Release:** [github.com/Alibaba1234s/WebTool/releases/latest](https://github.com/Alibaba1234s/WebTool/releases/latest)
- **Chromium (Chrome, Edge, Brave, Opera, Vivaldi, Arc):** [WebTool-chromium.zip](https://github.com/Alibaba1234s/WebTool/releases/latest/download/WebTool-chromium.zip)
- **Firefox (Firefox, Zen, LibreWolf):** [WebTool-firefox.xpi](https://github.com/Alibaba1234s/WebTool/releases/latest/download/WebTool-firefox.xpi)

Each tagged release publishes both stable filenames (`WebTool-chromium.zip`, `WebTool-firefox.xpi`) and versioned copies (`WebTool-chromium-vX.Y.Z.zip`, `WebTool-firefox-vX.Y.Z.xpi`).

## Installation

### Chromium (Chrome, Edge, Brave, Opera, Vivaldi, Arc)

1. Download and extract `WebTool-chromium.zip` into a permanent folder.
2. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`, `opera://extensions`, `vivaldi://extensions`).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the extracted folder (the directory containing `manifest.json`).

### Firefox (Firefox, Zen, LibreWolf)

Extension ID: `webtool@alibaba1234s.github.io` (requires Firefox 121.0 or newer).

- **Standard Release Firefox (unsigned `.xpi`):** Mozilla requires add-ons to be signed by AMO for permanent installation in Release Firefox. Unless a release was signed via AMO, load it temporarily:
  1. Open `about:debugging#/runtime/this-firefox`.
  2. Click **Load Temporary Add-on...** and select `WebTool-firefox.xpi` (or `manifest.json` from an extracted local build).
  3. Temporary add-ons remain active until the browser restarts.
- **AMO-signed releases:** Open `about:addons`, click the gear icon, choose **Install Add-on From File...**, and select `WebTool-firefox.xpi`.
- **Firefox Developer Edition / Nightly / LibreWolf / Zen:** These builds allow installing unsigned `.xpi` packages permanently when `xpinstall.signatures.required` is set to `false` in `about:config` (where supported), via `about:addons` → **Install Add-on From File...**.

## Key Features

- **Adaptive Frame Cadence:** `Auto 2×`, `30 → 60`, and `60 → 120` modes driven by `requestVideoFrameCallback`, targeting 30 → 60 and 60 → 120 FPS playback paced cleanly to the target frame rate (no wasted 180/240 Hz redraws).
- **Zero-Copy Hardware GPU WebGL2 Optical Flow (GLSL ES 3.00):**
  1. Zero-copy GPU video upload (`UNPACK_FLIP_Y_WEBGL = false`, `texSubImage2D`) into Rec.709 luma and gradient pyramid (`FRAG_LUMA_PYRAMID`)
  2. 1×1 GPU-native scene-cut meter (`FRAG_SCENE_CUT`) with zero CPU pixel readback (`no getImageData / readPixels`)
  3. Bidirectional optical flow search using a 5-tap cross coarse search, 3×3 patch refinement, and endpoint-anchored forward/backward consistency check (`FRAG_OPTICAL_FLOW`)
  4. Edge-preserving bilateral flow smoothing with zero-flow deadzone (`FRAG_FLOW_SMOOTH`) and occlusion-aware warp synthesis with optional CAS sharpening and split-compare seam (`FRAG_SYNTHESIZE`)
- **Hardware GPU Guard & User GPU/CPU Limiters:** Requests `powerPreference: "high-performance"`, `desynchronized: true`, and `failIfMajorPerformanceCaveat: true` so WebTool never silently falls back to CPU SwiftShader. Built-in **GPU limit** (`25–100%`, scaling the optical-flow pyramid from `160 px` up to `640 px`, search multiplier, smoothing passes, and backing scale) and **CPU limit** (`25–100%`, scaling output FPS cap `60/90/120/Max Hz`, telemetry interval, and DOM scan debounce) let you dial in maximum smoothness on discrete GPUs (`Ultra` preset) or ultra-lightweight battery mode on laptops.
- **Rust/WASM Engine (`webtool_engine.wasm`):** Zero-dependency Rust crate managing cadence lock, target pacing, preset uniform calculation (`Crisp`, `Balanced`, `Flow`, `Ultra`), and a 64-entry pulse telemetry ring buffer.
- **Optical Instrument Popup:** Live canvas frame-cadence oscilloscope, mode/preset selectors, `Motion intensity` / `Scene-cut guard` / `Edge sharpness` sliders, live GPU & frame-time telemetry, and a `Display capped` warning when target FPS exceeds monitor refresh rate.
- **Shadow-DOM Micro-HUD & A/B Split Compare:** Minimal corner readout pill that auto-dims after 3 seconds, paired with a draggable split-compare wipe (`Alt+C`).
- **Lazy Activation:** The content script stays idle until an eligible playing HTML5 `<video>` (≥ 240×135 px, duration > 3 s or live stream) is found. WASM and WebGL2 resources initialize on demand and release on teardown.
- **Bundled Offline Test Bench:** Built-in synthetic 24/30/60 FPS motion test page (`src/testbench/testbench.html`), linked from the popup footer, for verifying WASM and WebGL2 interpolation without relying on external video sites.

## Architecture

```mermaid
flowchart LR
    V["HTML5 video element"] -->|"Zero-copy texSubImage2D"| GL["WebGL2 Hardware GPU Pipeline"]
    V -->|"requestVideoFrameCallback"| WASM["webtool_engine.wasm (Rust)"]
    WASM -->|"64-byte FrameDecision + Uniforms"| GL
    GL -->|"1. Luma Pyramid + 1x1 GPU Scene Cut"| GL2["2. Bidirectional Optical Flow"]
    GL2 -->|"3. Bilateral Smooth + Deadzone"| GL3["4. Occlusion-Aware Warp + CAS"]
    GL3 --> C["Overlay canvas"]
    WASM -->|"64-entry Pulse Ring"| HUD["Shadow-DOM Micro-HUD + Popup Oscilloscope"]
```

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `Alt+F` | Toggle frame interpolation on/off |
| `Alt+C` | Toggle A/B split-compare wipe |

## Known Browser & Hardware Limits

- **120 Hz+ monitor requirement:** Seeing 60 → 120 FPS output requires a 120 Hz (or higher) display with the browser compositor running at that refresh rate. On a 60 Hz monitor, output is capped at display refresh and WebTool displays a `Display capped` indicator.
- **CORS & DRM sandboxing:** Widevine/DRM streams (such as Netflix, Disney+, or Prime Video) and cross-origin videos without permissive CORS headers block pixel reads (`SecurityError` / tainted canvas). Browser extensions cannot bypass this sandbox; WebTool detects blocked reads and reports `Protected stream (CORS/DRM)` without interfering with playback.
- **GPU hardware acceleration:** The optical flow pyramid scales dynamically from `160 px` up to `640 px` (`Ultra` @ 100% GPU limit) with zero CPU readback (`no getImageData`, `UNPACK_FLIP_Y_WEBGL = false`, `texSubImage2D`). WebTool enforces hardware GPU acceleration (`failIfMajorPerformanceCaveat: true`) and refuses to fall back to CPU software WebGL (SwiftShader). Make sure **Graphics/Hardware Acceleration** is enabled in your browser settings.
- **Native `<video>` fullscreen:** Entering browser fullscreen directly on a bare `<video>` element places it above DOM overlays. Player-container fullscreen (used by most video sites) keeps the overlay visible.

## Build from Source

Prerequisites: [Rust](https://rustup.rs/) toolchain with `wasm32-unknown-unknown` target and Node.js 22+. No npm packages are required to build or run tests.

```bash
rustup target add wasm32-unknown-unknown
cargo test -p webtool-engine
cargo clippy -p webtool-engine --all-targets -- -D warnings
node scripts/build.mjs --pack
node --test scripts/test-wasm-bridge.mjs scripts/test-geometry.mjs
```

Build outputs are written to `dist/`:

- `dist/chromium/` — unpacked Chromium MV3 extension
- `dist/firefox/` — unpacked Firefox MV3 extension
- `dist/WebTool-chromium.zip` — packaged Chromium archive
- `dist/WebTool-firefox.xpi` — packaged Firefox archive

To skip recompiling Rust when iterating only on extension JS/CSS/HTML, pass `--skip-rust` to `node scripts/build.mjs`.

## License

MIT License — see [LICENSE](LICENSE).
