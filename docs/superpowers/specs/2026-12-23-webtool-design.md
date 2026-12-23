# WebTool — Design Document

**Repository:** `https://github.com/Alibaba1234s/WebTool`  
**Project Root:** `C:\Users\USER\.gemini\antigravity\scratch\WebTool`  
**Date:** 2026-12-23  

---

## 1. Intent & Why

Users watching videos in web browsers (YouTube, Twitch, Kick, anime players, embedded HTML5 players) are limited to the stream's native frame rate—commonly 24–30 FPS, or 60 FPS on high-refresh 120Hz+ monitors. **WebTool** is a cross-browser extension powered by a **Rust/WebAssembly** engine and a **WebGL2 multi-pass GPU optical-flow pipeline** that interpolates browser `<video>` playback in real time (`30 → 60 FPS`, `60 → 120 FPS`, or adaptive `Auto 2×`).

Beyond frame interpolation, WebTool is designed to feel like a precision broadcast/cinema instrument rather than a generic utility popup: live frame-cadence visualization, instant keyboard toggles, an interactive on-video split-screen A/B comparison wipe, and clean GitHub release packaging with English documentation for direct download and installation on Chromium and Firefox browsers.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Cross-browser support:** Single codebase building Manifest V3 packages for all Chromium browsers (Chrome, Edge, Brave, Opera, Vivaldi, Arc) and Firefox (including Zen/LibreWolf).
- **Real Rust/WASM core:** Rust crate (`webtool-engine`) compiled to `wasm32-unknown-unknown`, owning source FPS estimation, target frame-pacing (`30→60`, `60→120`, `Auto 2×`), fractional phase $\alpha$ scheduling, scene-cut protection, telemetry ring buffers, and shader parameter/uniform generation.
- **Real-time GPU optical-flow interpolation:** Multi-pass WebGL2 pipeline performing pyramid luma extraction, bidirectional block-matching / Lucas-Kanade optical flow estimation, flow smoothing, occlusion-aware motion-compensated synthesis, and optional subtle contrast-adaptive sharpening at full display refresh rate (60Hz / 120Hz / 144Hz+).
- **Distinctive, lively UI (non-AI-slop):** Tactile optical-cinema instrument aesthetic with a real-time animated Frame-Cadence Oscilloscope, responsive tactile controls, optional on-video Micro-HUD, and draggable A/B Split-Compare wipe directly on the video.
- **GitHub-ready distribution:** Polished English `README.md` with badges, feature visuals, `https://github.com/Alibaba1234s/WebTool/releases/latest` download links, install instructions for Chromium & Firefox, MIT `LICENSE`, local build script, and `.github/workflows/release.yml` CI workflow.
- **Built-in offline verification bench:** Bundled offline `testbench.html` generating crisp exact-24/30/60 FPS moving HTML5 `<video>` streams so interpolation can be visually verified and tested without CORS/DRM interference.

### Non-Goals
- Bypassing DRM-encrypted video pipelines (Widevine/PlayReady on Netflix, Disney+, etc.) — strictly impossible inside the browser security sandbox.
- Offline video file transcoding or server-side re-encoding.
- Native desktop screen-capture overlay (explicitly scoped out; this is a browser extension).

### Anti-Goals
- **Fake interpolation:** Never duplicate frames or perform naive uncompensated 50/50 crossfade ghosting as the primary mode.
- **Generic AI-slop UI:** No purple/indigo gradient hero cards, no repetitive SaaS boxes with drop shadows, no tracked-out ALL-CAPS eyebrows, no static fake charts.
- **Broken video ergonomics:** Never swallow clicks, hover controls, captions, or break fullscreen/theater-mode resizing on YouTube/Twitch/etc.

---

## 3. Technical Constraints & Edge Cases

1. **Manifest V3 & WASM Loading across Host CSPs:**
   - Declare `wasm/webtool_engine.wasm` in `web_accessible_resources`, fetch it via `chrome.runtime.getURL(...)` into an `ArrayBuffer`, and instantiate directly via `WebAssembly.instantiate(bytes)` with pure `#[no_mangle] pub extern "C"` Rust FFI exports (zero external `wasm-bindgen-cli` version mismatch, tiny binary, instant classic content-script compatibility).
2. **CORS / DRM Tainted Videos:**
   - Catch `SecurityError` on the first `gl.texImage2D(..., video)` attempt, immediately unmount the WebGL2 canvas so native playback stays uninterrupted, and emit `status: "protected"`.
3. **Display Refresh Rate Ceiling:**
   - Measure actual display Hz via `requestAnimationFrame`. If `60 → 120` is selected on a 60 Hz monitor, surface `displayCapped: true` and show an honest inline note (`Display 60 Hz — 120 fps requires a 120Hz+ monitor`).
4. **Video Aspect Ratio & Letterboxing (`object-fit: contain`):**
   - Compute exact inner rendered video rectangle from `video.videoWidth / video.videoHeight` vs `getBoundingClientRect()`.
5. **Player Controls & Subtitles Visibility:**
   - Overlay `<canvas>` uses `pointer-events: none` and mounts immediately after `<video>` in the player stacking context when safe so controls/captions remain interactive and visible above it.
6. **SPA Navigation, Activation Model & Idle Zero-Overhead (Builder Call):**
   - `<all_urls>` content script with lazy initialization (no WASM/WebGL2 until `enabled == true` and an eligible playing video ≥ 240×135 px with `duration > 3s` or live stream exists).
   - Global persisted settings in `chrome.storage.local` + per-tab ephemeral telemetry & `compareSplit`.
7. **Bundled Offline Test Bench (Builder Call):**
   - Bundled at `extension/src/testbench/testbench.html` and opened via `chrome.runtime.getURL('src/testbench/testbench.html')`, directly bootstrapping the same `renderer.js` + Rust WASM engine + `hud.js`.
8. **Firefox `.xpi` Distribution & Signing (Builder Call):**
   - Always builds `WebTool-chromium-vX.Y.Z.zip` and `WebTool-firefox-vX.Y.Z.xpi` (`gecko.id: "webtool@alibaba1234s.github.io"`), with optional automatic `web-ext sign --channel=unlisted` when `AMO_JWT_ISSUER`/`AMO_JWT_SECRET` secrets are set.
