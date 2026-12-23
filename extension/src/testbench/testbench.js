(function (global) {
  'use strict';

  const STAGE_WIDTH = 960;
  const STAGE_HEIGHT = 540;
  const AUTO_CUT_INTERVAL_MS = 4000;
  const SOURCE_FPS_ORDER = [24, 30, 60];
  const MODE_ORDER = ['auto2x', 'force60', 'force120'];
  const PRESET_ORDER = ['crisp', 'balanced', 'flow', 'ultra'];

  const MODE_HINTS = Object.freeze({
    auto2x: '2× source cadence',
    force60: 'Target 60 fps output',
    force120: 'Target 120 fps output',
  });

  const PRESET_HINTS = Object.freeze({
    crisp: 'Low GPU load',
    balanced: '1080p 120Hz sweet spot',
    flow: 'Wide optical search',
    ultra: 'Max GPU 640px flow',
  });

  const MARQUEE_TEXT = 'WebTool  ·  24 → 48  ·  30 → 60  ·  60 → 120  ·  ';
  const FONT_SANS = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  const FONT_MONO = 'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace';

  const SCENES = Object.freeze([
    {
      name: 'Scene A',
      bg: '#0E1217',
      bgGradBottom: '#0A0D11',
      gridMinor: 'rgba(142, 154, 169, 0.08)',
      gridMajor: 'rgba(142, 154, 169, 0.20)',
      laneBg: 'rgba(17, 20, 24, 0.72)',
      laneBorder: '#2F3742',
      ink: '#F2F4F7',
      inkSecondary: '#B5C0CE',
      inkMuted: '#8E9AA9',
      accent: '#1FB6A6',
      tally: '#FF5A2C',
      badgeBg: 'rgba(17, 20, 24, 0.86)',
      badgeBorder: '#2F3742',
      bracket: 'rgba(242, 244, 247, 0.42)',
      bannerBg: '#161B22',
      bannerAccent: '#1FB6A6',
      direction: 1,
    },
    {
      name: 'Scene B',
      bg: '#D5DCE4',
      bgGradBottom: '#BEC7D3',
      gridMinor: 'rgba(22, 25, 29, 0.08)',
      gridMajor: 'rgba(22, 25, 29, 0.22)',
      laneBg: 'rgba(242, 244, 247, 0.76)',
      laneBorder: '#7D8998',
      ink: '#16191D',
      inkSecondary: '#303945',
      inkMuted: '#4A5563',
      accent: '#0E7C70',
      tally: '#E04318',
      badgeBg: 'rgba(22, 25, 29, 0.90)',
      badgeBorder: '#2F3742',
      bracket: 'rgba(22, 25, 29, 0.45)',
      bannerBg: '#20252C',
      bannerAccent: '#FF5A2C',
      direction: -1,
    },
  ]);

  const protocol = global.WebToolProtocol;
  const wasmBridge = global.WebToolWasm;
  const geometry = global.WebToolGeometry;
  const WebToolRenderer = global.WebToolRenderer;
  const WebToolHud = global.WebToolHud;

  const VERSION = (protocol && protocol.VERSION) || '1.0.0';
  const REPO_URL = (protocol && protocol.REPO_URL) || 'https://github.com/Alibaba1234s/WebTool';
  const STORAGE_KEY = (protocol && protocol.STORAGE_KEY) || 'webtool_settings_v1';
  const DEFAULT_SETTINGS = (protocol && protocol.DEFAULT_SETTINGS) || {
    enabled: true,
    mode: 'auto2x',
    preset: 'balanced',
    motionStrength: 0.85,
    sceneCutSensitivity: 0.65,
    sharpness: 0.20,
    showHud: true,
  };
  const MSG = (protocol && protocol.MSG) || {
    GET_STATE: 'WEBTOOL_GET_STATE',
    SET_SETTINGS: 'WEBTOOL_SET_SETTINGS',
    TOGGLE_ENABLED: 'WEBTOOL_TOGGLE_ENABLED',
    TOGGLE_COMPARE: 'WEBTOOL_TOGGLE_COMPARE',
    TAB_TELEMETRY: 'WEBTOOL_TAB_TELEMETRY',
    APPLY_STATE: 'WEBTOOL_APPLY_STATE',
  };
  const sanitizeSettings =
    (protocol && protocol.sanitizeSettings) ||
    function fallbackSanitize(partial) {
      return { ...DEFAULT_SETTINGS, ...(partial || {}) };
    };

  function getExtensionApi() {
    if (typeof browser !== 'undefined' && browser && browser.runtime && browser.runtime.id) {
      return browser;
    }
    if (typeof chrome !== 'undefined' && chrome && chrome.runtime && chrome.runtime.id) {
      return chrome;
    }
    return null;
  }

  function safeCall(fn) {
    return new Promise((resolve) => {
      try {
        const result = fn();
        if (result && typeof result.then === 'function') {
          result.then(resolve, () => resolve(null));
        } else {
          resolve(result || null);
        }
      } catch {
        resolve(null);
      }
    });
  }

  const api = getExtensionApi();
  const isExtension = Boolean(api && api.runtime && typeof api.runtime.getURL === 'function');
  const wasmUrl = isExtension
    ? api.runtime.getURL('wasm/webtool_engine.wasm')
    : '../../wasm/webtool_engine.wasm';

  const els = {
    chassis: document.getElementById('chassis'),
    versionChip: document.getElementById('versionChip'),
    wasmChip: document.getElementById('wasmChip'),
    wasmStatus: document.getElementById('wasmStatus'),
    webglChip: document.getElementById('webglChip'),
    webglStatus: document.getElementById('webglStatus'),
    powerBtn: document.getElementById('powerBtn'),
    powerLabel: document.getElementById('powerLabel'),
    videoStage: document.getElementById('videoStage'),
    video: document.getElementById('testVideo'),
    sourceCanvas: document.getElementById('sourceCanvas'),
    telSource: document.getElementById('telSource'),
    telTarget: document.getElementById('telTarget'),
    telOutput: document.getElementById('telOutput'),
    telFrameTime: document.getElementById('telFrameTime'),
    telDisplayHz: document.getElementById('telDisplayHz'),
    telCuts: document.getElementById('telCuts'),
    telSplit: document.getElementById('telSplit'),
    sourceFpsGroup: document.getElementById('sourceFpsGroup'),
    sourceFpsButtons: Array.from(document.querySelectorAll('[data-source-fps]')),
    sourceRateHint: document.getElementById('sourceRateHint'),
    modeGroup: document.getElementById('modeGroup'),
    modeButtons: Array.from(document.querySelectorAll('[data-mode]')),
    modeHint: document.getElementById('modeHint'),
    presetGroup: document.getElementById('presetGroup'),
    presetButtons: Array.from(document.querySelectorAll('[data-preset]')),
    presetHint: document.getElementById('presetHint'),
    gpuBudgetSlider: document.getElementById('gpuBudgetSlider'),
    gpuBudgetOutput: document.getElementById('gpuBudgetOutput'),
    cpuBudgetSlider: document.getElementById('cpuBudgetSlider'),
    cpuBudgetOutput: document.getElementById('cpuBudgetOutput'),
    compareBtn: document.getElementById('compareBtn'),
    cutBtn: document.getElementById('cutBtn'),
    cutBadge: document.getElementById('cutBadge'),
    autoCutBtn: document.getElementById('autoCutBtn'),
    hudBtn: document.getElementById('hudBtn'),
    statusRow: document.getElementById('statusRow'),
    statusLine: document.getElementById('statusLine'),
    syncModeLabel: document.getElementById('syncModeLabel'),
    githubLink: document.getElementById('githubLink'),
  };

  const srcCtx = els.sourceCanvas ? els.sourceCanvas.getContext('2d') : null;

  const state = {
    tabId: null,
    settings: sanitizeSettings(DEFAULT_SETTINGS),
    sourceFps: 30,
    compareSplit: true,
    comparePos: 0.5,
    sceneIndex: 0,
    sceneCutCount: 0,
    autoCutEnabled: false,
    autoCutTimer: null,
    cutFlashTimer: null,

    wasmState: 'loading', // loading | ready | error
    webglState: typeof global.WebGL2RenderingContext === 'function' ? 'standby' : 'error',
    engineError: null,
    lastTelemetry: null,

    sourceStream: null,
    captureTrack: null,
    manualRequestFrame: false,
    captureError: null,
    generatorRafId: null,
    rateOriginMs: 0,
    rateBaseFrame: 0,
    sourceFrameIndex: 0,
    motionTimeSec: 0,

    engine: null,
    renderer: null,
    hud: null,
    resizeObserver: null,
    layoutRafId: null,
    lastReportedStatus: null,
    lastReportedCompare: null,
    settingsTouched: false,
    cleanedUp: false,
  };

  function sendExtMessage(payload) {
    if (!isExtension || !api.runtime || typeof api.runtime.sendMessage !== 'function') {
      return Promise.resolve(null);
    }
    return safeCall(() => api.runtime.sendMessage(payload));
  }

  function reportTabTelemetry(status, telemetryPayload) {
    if (!isExtension) return;
    const isActive = status === 'active' && telemetryPayload && typeof telemetryPayload === 'object';
    const nextTelemetry = isActive ? telemetryPayload : null;

    if (
      !isActive &&
      status === state.lastReportedStatus &&
      state.compareSplit === state.lastReportedCompare
    ) {
      return;
    }

    state.lastReportedStatus = status;
    state.lastReportedCompare = state.compareSplit;

    sendExtMessage({
      type: MSG.TAB_TELEMETRY,
      status,
      compareSplit: state.compareSplit,
      telemetry: nextTelemetry,
    });
  }

  /* -------------------------------------------------------------------------
   * Synthetic exact-FPS 960×540 test pattern generator
   * ---------------------------------------------------------------------- */

  function wrapMod(value, period) {
    const r = value % period;
    return r < 0 ? r + period : r;
  }

  function drawViewfinderBrackets(ctx, w, h, color) {
    const m = 18;
    const len = 18;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(m, m + len);
    ctx.lineTo(m, m);
    ctx.lineTo(m + len, m);

    ctx.moveTo(w - m - len, m);
    ctx.lineTo(w - m, m);
    ctx.lineTo(w - m, m + len);

    ctx.moveTo(m, h - m - len);
    ctx.lineTo(m, h - m);
    ctx.lineTo(m + len, h - m);

    ctx.moveTo(w - m - len, h - m);
    ctx.lineTo(w - m, h - m);
    ctx.lineTo(w - m, h - m - len);
    ctx.stroke();
  }

  function drawVernierTrain(ctx, x, y, width, height, period, speedPxPerSec, dir, t, style) {
    ctx.save();
    ctx.fillStyle = style.laneBg;
    ctx.fillRect(x, y, width, height);
    ctx.strokeStyle = style.laneBorder;
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, y + 0.5, width - 1, height - 1);

    ctx.beginPath();
    ctx.rect(x + 1, y + 1, width - 2, height - 2);
    ctx.clip();

    const offset = wrapMod(t * speedPxPerSec * dir, period);
    const barW = style.barWidth;
    for (let px = x - period + offset; px < x + width + period; px += period) {
      ctx.fillStyle = style.barColor;
      ctx.fillRect(px, y + style.padY, barW, height - style.padY * 2);

      if (style.midTickColor) {
        ctx.fillStyle = style.midTickColor;
        ctx.fillRect(px + period * 0.5 - 1, y + height * 0.28, 2, height * 0.44);
      }

      if (style.capColor) {
        ctx.fillStyle = style.capColor;
        ctx.fillRect(px, y + style.padY, barW, 4);
      }
    }
    ctx.restore();
  }

  function drawOpticalReticle(ctx, cx, cy, t, scene) {
    const orbitRx = 278;
    const orbitRy = 34;
    const angle = t * 1.18 * scene.direction;
    const rx = cx + Math.sin(angle) * orbitRx;
    const ry = cy + Math.sin(angle * 2) * orbitRy;
    const spin = t * 1.45 * scene.direction;

    // Reference orbital track & calibrated crosshairs
    ctx.save();
    ctx.strokeStyle = scene.gridMajor;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 6]);
    ctx.beginPath();
    ctx.moveTo(48, cy);
    ctx.lineTo(STAGE_WIDTH - 48, cy);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.beginPath();
    ctx.strokeStyle = scene.gridMinor;
    ctx.lineWidth = 1;
    ctx.moveTo(cx, cy - 58);
    ctx.lineTo(cx, cy + 58);
    ctx.stroke();

    // Orbiting aperture reticle
    ctx.translate(rx, ry);

    // Outer calibrated ring segments
    ctx.save();
    ctx.rotate(spin);
    ctx.strokeStyle = scene.ink;
    ctx.lineWidth = 2.5;
    for (let i = 0; i < 4; i++) {
      const a0 = i * (Math.PI / 2) + 0.22;
      const a1 = a0 + Math.PI / 2 - 0.44;
      ctx.beginPath();
      ctx.arc(0, 0, 42, a0, a1);
      ctx.stroke();
    }

    // Inner teal/accent iris ring
    ctx.strokeStyle = scene.accent;
    ctx.lineWidth = 2;
    for (let i = 0; i < 6; i++) {
      const a = i * (Math.PI / 3);
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * 26, Math.sin(a) * 26);
      ctx.lineTo(Math.cos(a) * 35, Math.sin(a) * 35);
      ctx.stroke();
    }
    ctx.restore();

    // Stationary crosshairs inside reticle
    ctx.strokeStyle = scene.inkSecondary;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(-18, 0);
    ctx.lineTo(-7, 0);
    ctx.moveTo(7, 0);
    ctx.lineTo(18, 0);
    ctx.moveTo(0, -18);
    ctx.lineTo(0, -7);
    ctx.moveTo(0, 7);
    ctx.lineTo(0, 18);
    ctx.stroke();

    // Center crisp target ring & tally pip
    ctx.strokeStyle = scene.ink;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(0, 0, 12, 0, Math.PI * 2);
    ctx.stroke();

    ctx.fillStyle = scene.tally;
    ctx.beginPath();
    ctx.arc(0, 0, 3.5, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  function drawMarqueeBanner(ctx, y, height, t, scene) {
    ctx.save();
    ctx.fillStyle = scene.bannerBg;
    ctx.fillRect(28, y, STAGE_WIDTH - 56, height);
    ctx.strokeStyle = scene.laneBorder;
    ctx.lineWidth = 1;
    ctx.strokeRect(28.5, y + 0.5, STAGE_WIDTH - 57, height - 1);

    // Subtle accent edge rules
    ctx.fillStyle = scene.bannerAccent;
    ctx.fillRect(28, y, 4, height);
    ctx.fillRect(STAGE_WIDTH - 32, y, 4, height);

    ctx.beginPath();
    ctx.rect(34, y + 1, STAGE_WIDTH - 68, height - 2);
    ctx.clip();

    ctx.font = `700 22px ${FONT_SANS}`;
    ctx.textBaseline = 'middle';
    const tileW = ctx.measureText(MARQUEE_TEXT).width;
    const speed = 175 * scene.direction;
    const offset = wrapMod(t * speed, tileW);
    const centerY = y + height * 0.5 + 1;

    ctx.fillStyle = '#F2F4F7';
    for (let x = 28 - tileW + offset; x < STAGE_WIDTH + tileW; x += tileW) {
      ctx.fillText(MARQUEE_TEXT, x, centerY);
    }
    ctx.restore();
  }

  function drawBadge(ctx, x, y, text, alignRight, scene) {
    ctx.save();
    ctx.font = `600 12px ${FONT_MONO}`;
    const padX = 10;
    const h = 24;
    const w = Math.ceil(ctx.measureText(text).width) + padX * 2;
    const rx = alignRight ? x - w : x;

    ctx.fillStyle = scene.badgeBg;
    ctx.strokeStyle = scene.badgeBorder;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(rx, y, w, h, 4);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#F2F4F7';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillText(text, rx + padX, y + h * 0.5 + 0.5);
    ctx.restore();
  }

  function drawSourceFrame(frameNum, tSec) {
    if (!srcCtx) return;
    const ctx = srcCtx;
    const w = STAGE_WIDTH;
    const h = STAGE_HEIGHT;
    const scene = SCENES[state.sceneIndex % SCENES.length];

    // Background field
    const bgGrad = ctx.createLinearGradient(0, 0, 0, h);
    bgGrad.addColorStop(0, scene.bg);
    bgGrad.addColorStop(1, scene.bgGradBottom);
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    // Calibrated fine/major grid
    ctx.strokeStyle = scene.gridMinor;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x <= w; x += 24) {
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, h);
    }
    for (let y = 0; y <= h; y += 24) {
      ctx.moveTo(0, y + 0.5);
      ctx.lineTo(w, y + 0.5);
    }
    ctx.stroke();

    ctx.strokeStyle = scene.gridMajor;
    ctx.beginPath();
    for (let x = 0; x <= w; x += 96) {
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, h);
    }
    for (let y = 0; y <= h; y += 96) {
      ctx.moveTo(0, y + 0.5);
      ctx.lineTo(w, y + 0.5);
    }
    ctx.stroke();

    // Subtle geometric inversion band on Scene B to amplify hard-cut signature
    if (state.sceneIndex % 2 === 1) {
      ctx.fillStyle = 'rgba(255, 90, 44, 0.08)';
      ctx.fillRect(0, 0, w, 6);
      ctx.fillRect(0, h - 6, w, 6);
    }

    drawViewfinderBrackets(ctx, w, h, scene.bracket);

    // Subtle header lane label placed between the top Shadow-DOM HUD badges
    ctx.save();
    ctx.font = `600 11px ${FONT_MONO}`;
    ctx.fillStyle = scene.inkMuted;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(`MOTION CALIBRATION  ·  960×540  ·  ${scene.name.toUpperCase()}`, w * 0.5, 18);
    ctx.restore();

    // Upper vernier judder-test trains (keep below top HUD pill zone)
    drawVernierTrain(ctx, 28, 86, w - 56, 36, 72, 220, scene.direction, tSec, {
      laneBg: scene.laneBg,
      laneBorder: scene.laneBorder,
      barWidth: 12,
      padY: 5,
      barColor: scene.ink,
      midTickColor: scene.gridMajor,
      capColor: scene.tally,
    });

    drawVernierTrain(ctx, 28, 130, w - 56, 32, 54, 340, -scene.direction, tSec, {
      laneBg: scene.laneBg,
      laneBorder: scene.laneBorder,
      barWidth: 8,
      padY: 5,
      barColor: scene.accent,
      midTickColor: scene.inkSecondary,
      capColor: null,
    });

    drawVernierTrain(ctx, 28, 170, w - 56, 26, 36, 460, scene.direction, tSec, {
      laneBg: scene.laneBg,
      laneBorder: scene.laneBorder,
      barWidth: 5,
      padY: 4,
      barColor: scene.inkSecondary,
      midTickColor: null,
      capColor: scene.accent,
    });

    // Center orbiting optical reticle stage
    drawOpticalReticle(ctx, w * 0.5, 284, tSec, scene);

    // Crisp typography marquee banner
    drawMarqueeBanner(ctx, 376, 48, tSec, scene);

    // Lower fine vernier scale ribbon
    drawVernierTrain(ctx, 28, 438, w - 56, 30, 24, 150, -scene.direction, tSec, {
      laneBg: scene.laneBg,
      laneBorder: scene.laneBorder,
      barWidth: 3,
      padY: 5,
      barColor: scene.ink,
      midTickColor: scene.accent,
      capColor: null,
    });

    // Burned-in source frame & timing badges at bottom corners (clear of top HUD badges)
    const paddedFrame = String(frameNum).padStart(4, '0');
    drawBadge(
      ctx,
      28,
      h - 46,
      `SRC #${paddedFrame} · ${state.sourceFps} fps · ${scene.name}`,
      false,
      scene
    );
    drawBadge(
      ctx,
      w - 28,
      h - 46,
      `t=${tSec.toFixed(2)}s · cuts ${state.sceneCutCount}`,
      true,
      scene
    );
  }

  function stopSourceStream() {
    if (state.sourceStream) {
      const tracks = state.sourceStream.getTracks();
      for (let i = 0; i < tracks.length; i++) {
        try {
          tracks[i].stop();
        } catch {
          // Ignore track stop errors during teardown.
        }
      }
      state.sourceStream = null;
    }
    state.captureTrack = null;
    state.manualRequestFrame = false;
  }

  function captureStreamAtFps(fps) {
    const canvas = els.sourceCanvas;
    if (!canvas) return null;

    const makeStream = (requestedFps) => {
      if (typeof canvas.captureStream === 'function') {
        return canvas.captureStream(requestedFps);
      }
      if (typeof canvas.mozCaptureStream === 'function') {
        return canvas.mozCaptureStream(requestedFps);
      }
      return null;
    };

    // Prefer captureStream(0) + explicit track.requestFrame() for exact discrete FPS delivery.
    let stream = makeStream(0);
    if (!stream) {
      state.captureError = 'Canvas captureStream() is unsupported in this browser';
      return null;
    }

    const track = stream.getVideoTracks()[0] || null;
    if (track && typeof track.requestFrame === 'function') {
      state.manualRequestFrame = true;
      state.captureTrack = track;
      state.captureError = null;
      return stream;
    }

    // Fallback when requestFrame() is unavailable (e.g. older Firefox builds).
    const fallbackTracks = stream.getTracks();
    for (let i = 0; i < fallbackTracks.length; i++) {
      try {
        fallbackTracks[i].stop();
      } catch {
        // Ignore stop errors.
      }
    }

    stream = makeStream(fps);
    if (!stream) {
      state.captureError = 'Failed to initialize fallback captureStream()';
      return null;
    }
    state.manualRequestFrame = false;
    state.captureTrack = stream.getVideoTracks()[0] || null;
    state.captureError = null;
    return stream;
  }

  function emitSourceFrame() {
    state.sourceFrameIndex += 1;
    state.motionTimeSec += 1 / state.sourceFps;
    drawSourceFrame(state.sourceFrameIndex, state.motionTimeSec);
    if (state.manualRequestFrame && state.captureTrack) {
      try {
        state.captureTrack.requestFrame();
      } catch {
        // Track may be closing during teardown or rate switch.
      }
    }
  }

  function startSourceVideo(fps) {
    stopSourceStream();
    state.sourceFps = fps;

    // Paint initial frame before attaching MediaStream so metadata resolves quickly.
    if (state.sourceFrameIndex === 0) {
      state.sourceFrameIndex = 1;
      state.motionTimeSec = 0;
    }
    drawSourceFrame(state.sourceFrameIndex, state.motionTimeSec);

    const stream = captureStreamAtFps(fps);
    if (!stream || !els.video) {
      updateStatusUI();
      return;
    }

    state.sourceStream = stream;
    els.video.muted = true;
    els.video.playsInline = true;
    els.video.autoplay = true;
    els.video.srcObject = stream;

    if (state.manualRequestFrame && state.captureTrack) {
      try {
        state.captureTrack.requestFrame();
      } catch {
        // Ignore transient initial requestFrame failure.
      }
    }

    const playResult = els.video.play();
    if (playResult && typeof playResult.catch === 'function') {
      playResult.catch(() => {
        // Autoplay may be deferred until interaction in strict policies.
      });
    }

    state.rateOriginMs = performance.now();
    state.rateBaseFrame = state.sourceFrameIndex;
  }

  function stepGenerator(nowMs) {
    state.generatorRafId = null;
    if (state.cleanedUp) return;

    const intervalMs = 1000 / state.sourceFps;
    const dueFrames = Math.floor((nowMs - state.rateOriginMs + 1.5) / intervalMs);
    const targetFrame = state.rateBaseFrame + dueFrames;
    const behindFrames = targetFrame - state.sourceFrameIndex;

    if (behindFrames > 4) {
      // Re-anchor smoothly after tab backgrounding or breakpoint pauses.
      emitSourceFrame();
      state.rateOriginMs = nowMs;
      state.rateBaseFrame = state.sourceFrameIndex;
    } else if (behindFrames > 0) {
      // Emit at most one discrete source frame per vsync tick to avoid bursts.
      emitSourceFrame();
    }

    state.generatorRafId = requestAnimationFrame(stepGenerator);
  }

  function startGeneratorLoop() {
    if (state.generatorRafId !== null || state.cleanedUp) return;
    state.rateOriginMs = performance.now();
    state.rateBaseFrame = state.sourceFrameIndex;
    state.generatorRafId = requestAnimationFrame(stepGenerator);
  }

  function setSourceFps(nextFps) {
    if (!SOURCE_FPS_ORDER.includes(nextFps) || nextFps === state.sourceFps) return;
    state.sourceFps = nextFps;

    if (state.manualRequestFrame) {
      state.rateOriginMs = performance.now();
      state.rateBaseFrame = state.sourceFrameIndex;
      if (state.engine && typeof state.engine.reset === 'function') {
        state.engine.reset();
      }
    } else {
      teardownRenderer();
      startSourceVideo(nextFps);
    }

    renderControls();
  }

  function triggerSceneCut() {
    state.sceneIndex = (state.sceneIndex + 1) % SCENES.length;
    state.sceneCutCount += 1;

    // Emit the hard cut immediately so SceneCutGuard reacts on the next processed frame.
    emitSourceFrame();
    state.rateOriginMs = performance.now();
    state.rateBaseFrame = state.sourceFrameIndex;

    if (els.cutBtn) {
      els.cutBtn.classList.add('is-flashing');
      if (state.cutFlashTimer !== null) clearTimeout(state.cutFlashTimer);
      state.cutFlashTimer = setTimeout(() => {
        state.cutFlashTimer = null;
        if (els.cutBtn) els.cutBtn.classList.remove('is-flashing');
      }, 260);
    }

    renderControls();
  }

  function setAutoCut(enabled) {
    state.autoCutEnabled = Boolean(enabled);
    if (state.autoCutTimer !== null) {
      clearInterval(state.autoCutTimer);
      state.autoCutTimer = null;
    }
    if (state.autoCutEnabled && !state.cleanedUp) {
      state.autoCutTimer = setInterval(triggerSceneCut, AUTO_CUT_INTERVAL_MS);
    }
    renderControls();
  }

  /* -------------------------------------------------------------------------
   * Real WebTool WASM + WebGL2 Renderer + Shadow-DOM HUD mount
   * ---------------------------------------------------------------------- */

  function ensureHud() {
    if (state.hud || !WebToolHud || state.cleanedUp) return state.hud;
    state.hud = new WebToolHud({
      onSplitChange(nextPos) {
        state.comparePos = nextPos;
        if (state.renderer && state.renderer.isRunning()) {
          state.renderer.setCompare(state.compareSplit, state.comparePos);
        }
        updateTelemetryUI();
      },
      onExitCompare() {
        setCompareSplit(false, true);
      },
    });
    return state.hud;
  }

  function syncHudState(rect) {
    const hud = state.hud;
    if (!hud) return;
    const isActive = Boolean(state.renderer && state.renderer.isRunning());
    const resolvedRect = rect !== undefined
      ? rect
      : (state.renderer ? state.renderer.getRenderedRect() : null);
    hud.update({
      active: isActive,
      showHud: state.settings.showHud,
      compareEnabled: state.compareSplit,
      splitPos: state.comparePos,
      mode: state.settings.mode,
      rect: resolvedRect,
      telemetry: state.lastTelemetry,
    });
  }

  function syncLayout() {
    if (!state.renderer || !state.renderer.isRunning()) return;
    const rect = state.renderer.syncLayout();
    syncHudState(rect);
  }

  function scheduleLayoutSync() {
    if (state.cleanedUp || state.layoutRafId !== null) return;
    state.layoutRafId = requestAnimationFrame(() => {
      state.layoutRafId = null;
      syncLayout();
    });
  }

  function teardownRenderer() {
    if (state.resizeObserver) {
      state.resizeObserver.disconnect();
      state.resizeObserver = null;
    }
    if (state.renderer) {
      const old = state.renderer;
      state.renderer = null;
      old.destroy();
    }
    state.lastTelemetry = null;
    if (state.hud) {
      state.hud.setActive(false);
    }
    if (state.webglState !== 'error') {
      state.webglState = typeof global.WebGL2RenderingContext === 'function' ? 'standby' : 'error';
    }
    reportTabTelemetry(state.settings.enabled ? 'paused' : 'idle', null);
    updateRuntimeChips();
    updateTelemetryUI();
    updateStatusUI();
  }

  function isVideoReadyForRenderer() {
    const v = els.video;
    if (!v || !v.isConnected) return false;
    if (v.paused || v.ended) return false;
    if (v.readyState < 2 || v.videoWidth <= 0 || v.videoHeight <= 0) return false;
    if (geometry && typeof geometry.isEligibleVideo === 'function') {
      const box = v.getBoundingClientRect();
      return geometry.isEligibleVideo({
        width: box.width,
        height: box.height,
        videoWidth: v.videoWidth,
        videoHeight: v.videoHeight,
        paused: Boolean(v.paused),
        ended: Boolean(v.ended),
        readyState: v.readyState,
        duration: typeof v.duration === 'number' ? v.duration : Number.NaN,
        visible: box.width > 0 && box.height > 0,
      });
    }
    return true;
  }

  function maybeMountRenderer() {
    if (state.cleanedUp) return;
    if (!state.settings.enabled) {
      if (state.renderer) teardownRenderer();
      return;
    }
    if (!state.engine || !WebToolRenderer) return;
    if (state.renderer && state.renderer.isRunning()) {
      state.renderer.updateConfig(state.settings);
      state.renderer.setCompare(state.compareSplit, state.comparePos);
      syncLayout();
      return;
    }
    if (!isVideoReadyForRenderer()) return;

    const nextRenderer = new WebToolRenderer(els.video, state.engine, {
      onTelemetry(snapshot) {
        if (state.renderer !== nextRenderer || state.cleanedUp) return;
        state.lastTelemetry = snapshot;
        state.webglState = 'active';
        syncHudState();
        updateRuntimeChips();
        updateTelemetryUI();
        updateStatusUI();
        reportTabTelemetry('active', snapshot);
      },
      onProtected(reason) {
        if (state.renderer !== nextRenderer) return;
        state.engineError = reason || 'Video stream blocked by browser policy';
        teardownRenderer();
        reportTabTelemetry('protected', null);
      },
      onSoftwareGpu(reason) {
        if (state.renderer !== nextRenderer) return;
        state.engineError = reason || 'Hardware GPU unavailable — enable Graphics Acceleration in browser settings';
        state.webglState = 'error';
        teardownRenderer();
        reportTabTelemetry('software_gpu', null);
      },
      onError(err) {
        if (state.renderer !== nextRenderer) return;
        state.engineError = err && err.message ? err.message : String(err);
        state.webglState = 'error';
        teardownRenderer();
      },
    });

    state.renderer = nextRenderer;
    state.engineError = null;
    nextRenderer.updateConfig(state.settings);
    nextRenderer.setCompare(state.compareSplit, state.comparePos);
    nextRenderer.start();

    if (state.renderer === nextRenderer && nextRenderer.isRunning()) {
      state.webglState = 'active';
      ensureHud();
      syncLayout();
      if (typeof ResizeObserver === 'function' && els.videoStage) {
        state.resizeObserver = new ResizeObserver(scheduleLayoutSync);
        state.resizeObserver.observe(els.videoStage);
      }
      updateRuntimeChips();
      updateTelemetryUI();
      updateStatusUI();
    }
  }

  async function loadWasm() {
    if (!wasmBridge || typeof wasmBridge.loadWebToolEngine !== 'function') {
      state.wasmState = 'error';
      state.engineError = 'WebToolWasm bridge not loaded';
      updateRuntimeChips();
      updateStatusUI();
      return;
    }

    state.wasmState = 'loading';
    updateRuntimeChips();
    try {
      const loaded = await wasmBridge.loadWebToolEngine(wasmUrl);
      if (state.cleanedUp) {
        loaded.destroy();
        return;
      }
      state.engine = loaded;
      state.wasmState = 'ready';
      state.engineError = null;
      updateRuntimeChips();
      updateStatusUI();
      maybeMountRenderer();
    } catch (err) {
      if (state.cleanedUp) return;
      state.wasmState = 'error';
      state.engineError = err && err.message ? err.message : String(err);
      updateRuntimeChips();
      updateStatusUI();
    }
  }

  /* -------------------------------------------------------------------------
   * Settings & extension sync (graceful standalone HTTP fallback)
   * ---------------------------------------------------------------------- */

  function applySettingsLocal(nextSettings) {
    state.settings = sanitizeSettings(nextSettings);
    if (!state.settings.enabled) {
      teardownRenderer();
    } else if (state.renderer && state.renderer.isRunning()) {
      state.renderer.updateConfig(state.settings);
      syncHudState();
    } else {
      maybeMountRenderer();
    }
    renderControls();
  }

  function updateSettings(patch) {
    state.settingsTouched = true;
    const next = sanitizeSettings({ ...state.settings, ...patch });
    applySettingsLocal(next);
    if (isExtension) {
      if (Object.prototype.hasOwnProperty.call(patch, 'enabled') && Object.keys(patch).length === 1) {
        sendExtMessage({ type: MSG.TOGGLE_ENABLED, enabled: next.enabled });
      } else {
        sendExtMessage({ type: MSG.SET_SETTINGS, settings: patch });
      }
    }
  }

  function setCompareSplit(nextEnabled, notifyBackground) {
    state.compareSplit = Boolean(nextEnabled);
    if (state.renderer && state.renderer.isRunning()) {
      state.renderer.setCompare(state.compareSplit, state.comparePos);
      syncHudState();
    }
    renderControls();

    if (notifyBackground && isExtension) {
      const payload = {
        type: MSG.TOGGLE_COMPARE,
        compareSplit: state.compareSplit,
      };
      if (typeof state.tabId === 'number') {
        payload.tabId = state.tabId;
      }
      sendExtMessage(payload);
    }
  }

  async function hydrateFromExtension() {
    if (!isExtension) return;

    let hydratedSettings = null;
    try {
      if (api.storage && api.storage.local) {
        const stored = await safeCall(() => api.storage.local.get(STORAGE_KEY));
        if (stored && stored[STORAGE_KEY]) {
          hydratedSettings = sanitizeSettings(stored[STORAGE_KEY]);
        }
      }
    } catch {
      // Keep defaults on storage read failure.
    }

    const res = await sendExtMessage({ type: MSG.GET_STATE });
    if (res && res.ok) {
      if (typeof res.tabId === 'number') {
        state.tabId = res.tabId;
      }
      if (res.settings) {
        hydratedSettings = sanitizeSettings(res.settings);
      }
    }

    if (state.cleanedUp) return;

    // Preserve default Split compare ON (50%) when opening the test bench,
    // and never overwrite changes made before hydration completed.
    if (hydratedSettings && !state.settingsTouched) {
      applySettingsLocal(hydratedSettings);
    } else {
      renderControls();
    }
  }

  function onRuntimeMessage(message) {
    if (!message || typeof message !== 'object') return false;
    if (message.type === MSG.APPLY_STATE && message.settings) {
      state.settingsTouched = true;
      applySettingsLocal(message.settings);
    } else if (message.type === MSG.TOGGLE_COMPARE) {
      const next = typeof message.compareSplit === 'boolean'
        ? message.compareSplit
        : !state.compareSplit;
      setCompareSplit(next, false);
    }
    return false;
  }

  function onStorageChanged(changes, areaName) {
    if (areaName !== 'local' || !changes || !changes[STORAGE_KEY]) return;
    state.settingsTouched = true;
    applySettingsLocal(changes[STORAGE_KEY].newValue);
  }

  /* -------------------------------------------------------------------------
   * UI rendering & controls
   * ---------------------------------------------------------------------- */

  function syncRadioGroup(groupEl, buttons, attrName, order, value) {
    const idx = Math.max(0, order.indexOf(value));
    groupEl.dataset.activeIndex = String(idx);
    for (let i = 0; i < buttons.length; i++) {
      const btn = buttons[i];
      const selected = btn.getAttribute(attrName) === String(value);
      btn.setAttribute('aria-checked', selected ? 'true' : 'false');
      btn.tabIndex = selected ? 0 : -1;
    }
  }

  function updateRuntimeChips() {
    if (els.wasmChip && els.wasmStatus) {
      els.wasmChip.dataset.state = state.wasmState;
      els.wasmStatus.textContent =
        state.wasmState === 'ready' ? 'Ready' :
        state.wasmState === 'error' ? 'Error' : 'Loading';
    }
    if (els.webglChip && els.webglStatus) {
      els.webglChip.dataset.state = state.webglState;
      const gpuLabel =
        state.lastTelemetry && typeof state.lastTelemetry.gpuRenderer === 'string' && state.lastTelemetry.gpuRenderer
          ? state.lastTelemetry.gpuRenderer
          : (state.renderer && state.renderer.gpuRenderer ? state.renderer.gpuRenderer : 'Active');
      els.webglStatus.textContent =
        state.webglState === 'active' ? gpuLabel :
        state.webglState === 'error' ? 'CPU fallback blocked' : 'Standby';
    }
  }

  function updateTelemetryUI() {
    const t = state.lastTelemetry;
    const isActive = Boolean(state.settings.enabled && state.renderer && state.renderer.isRunning());

    els.telCuts.textContent = String(state.sceneCutCount);
    els.telSplit.textContent = state.compareSplit ? `${Math.round(state.comparePos * 100)}%` : 'Off';
    els.telSplit.classList.toggle('is-muted', !state.compareSplit);

    if (!isActive || !t) {
      els.telSource.textContent = '—';
      els.telTarget.textContent = '—';
      els.telOutput.textContent = state.settings.enabled ? '—' : 'Off';
      els.telOutput.className = 'metric-value is-muted';
      els.telFrameTime.textContent = '—';
      els.telDisplayHz.textContent = '—';
      return;
    }

    const src = Number.isFinite(t.sourceFps) && t.sourceFps > 0 ? `${t.sourceFps.toFixed(1)} fps` : '—';
    const tgt = Number.isFinite(t.targetFps) && t.targetFps > 0 ? `${t.targetFps.toFixed(1)} fps` : '—';
    const out = Number.isFinite(t.outputFps) && t.outputFps > 0 ? `${t.outputFps.toFixed(1)} fps` : '—';
    const ft = Number.isFinite(t.frameTimeMs) && t.frameTimeMs > 0 ? `${t.frameTimeMs.toFixed(2)} ms` : '—';
    const hz = Number.isFinite(t.displayHz) && t.displayHz > 0 ? `${Math.round(t.displayHz)} Hz` : '—';

    els.telSource.textContent = src;
    els.telTarget.textContent = tgt;
    els.telOutput.textContent = out;
    els.telOutput.className = t.displayCapped ? 'metric-value is-capped' : 'metric-value metric-synth';
    els.telFrameTime.textContent = ft;
    els.telDisplayHz.textContent = hz;
  }

  function updateStatusUI() {
    els.statusRow.className = 'status-row';

    if (state.captureError) {
      els.statusRow.classList.add('is-warn');
      els.statusLine.textContent = state.captureError;
      return;
    }

    if (state.engineError) {
      els.statusRow.classList.add('is-warn');
      els.statusLine.textContent = state.engineError;
      return;
    }

    if (!state.settings.enabled) {
      els.statusLine.textContent = 'Interpolation paused — showing native source stream (press Alt+F to resume)';
      return;
    }

    const t = state.lastTelemetry;
    if (state.renderer && state.renderer.isRunning()) {
      if (t && t.displayCapped) {
        const hz = Math.round(t.displayHz || 60);
        const target = Math.round(t.targetFps || 120);
        els.statusRow.classList.add('is-warn');
        els.statusLine.textContent = `Display ${hz} Hz — ${target} fps target needs a ${target >= 120 ? 120 : target}Hz+ monitor`;
        return;
      }

      els.statusRow.classList.add('is-active');
      const modeText = state.compareSplit
        ? 'Drag the coral handle to wipe between Original and WebTool'
        : 'Press Alt+C to re-enable A/B split compare';
      els.statusLine.textContent = `Active — real Rust/WASM + 4-pass WebGL2 optical flow. ${modeText}.`;
      return;
    }

    els.statusRow.classList.add('is-ready');
    if (state.wasmState === 'loading') {
      els.statusLine.textContent = 'Loading Rust/WASM optical-flow engine…';
    } else {
      els.statusLine.textContent = 'Starting 960×540 synthetic stream…';
    }
  }

  function renderControls() {
    const s = state.settings;
    els.chassis.classList.toggle('is-enabled', s.enabled);
    els.powerBtn.setAttribute('aria-pressed', s.enabled ? 'true' : 'false');
    els.powerLabel.textContent = s.enabled ? 'On' : 'Off';

    syncRadioGroup(els.sourceFpsGroup, els.sourceFpsButtons, 'data-source-fps', SOURCE_FPS_ORDER, state.sourceFps);
    syncRadioGroup(els.modeGroup, els.modeButtons, 'data-mode', MODE_ORDER, s.mode);
    syncRadioGroup(els.presetGroup, els.presetButtons, 'data-preset', PRESET_ORDER, s.preset);

    els.sourceRateHint.textContent = state.manualRequestFrame ? 'Exact requestFrame()' : 'captureStream() fallback';
    els.modeHint.textContent = MODE_HINTS[s.mode] || MODE_HINTS.auto2x;
    els.presetHint.textContent = PRESET_HINTS[s.preset] || PRESET_HINTS.balanced;

    if (els.gpuBudgetSlider && els.gpuBudgetOutput) {
      const gpuPct = Math.max(25, Math.min(100, Math.round((s.gpuBudget || 0.8) * 100)));
      const gpuProf = geometry && typeof geometry.computeGpuProfile === 'function'
        ? geometry.computeGpuProfile(gpuPct / 100, s.preset)
        : { maxFlowWidth: 320 };
      els.gpuBudgetSlider.value = String(gpuPct);
      els.gpuBudgetSlider.style.setProperty('--fill', `${(((gpuPct - 25) / 75) * 100).toFixed(1)}%`);
      els.gpuBudgetOutput.textContent = `${gpuPct}% · ${gpuProf.maxFlowWidth}px flow`;
    }
    if (els.cpuBudgetSlider && els.cpuBudgetOutput) {
      const cpuPct = Math.max(25, Math.min(100, Math.round((s.cpuBudget || 0.65) * 100)));
      const cpuProf = geometry && typeof geometry.computeCpuProfile === 'function'
        ? geometry.computeCpuProfile(cpuPct / 100)
        : { maxOutputFpsCap: 120 };
      els.cpuBudgetSlider.value = String(cpuPct);
      els.cpuBudgetSlider.style.setProperty('--fill', `${(((cpuPct - 25) / 75) * 100).toFixed(1)}%`);
      els.cpuBudgetOutput.textContent = cpuProf.maxOutputFpsCap >= 240
        ? `${cpuPct}% · Max Hz`
        : `${cpuPct}% · ${cpuProf.maxOutputFpsCap} fps cap`;
    }

    els.compareBtn.setAttribute('aria-pressed', state.compareSplit ? 'true' : 'false');
    els.compareBtn.classList.toggle('is-active', state.compareSplit);

    els.cutBadge.textContent = SCENES[state.sceneIndex % SCENES.length].name;

    els.autoCutBtn.setAttribute('aria-pressed', state.autoCutEnabled ? 'true' : 'false');
    els.autoCutBtn.classList.toggle('is-active', state.autoCutEnabled);

    els.hudBtn.setAttribute('aria-pressed', s.showHud ? 'true' : 'false');
    els.hudBtn.classList.toggle('is-active', s.showHud);

    els.syncModeLabel.textContent = isExtension ? 'Extension synced' : 'Standalone HTTP';

    updateRuntimeChips();
    updateTelemetryUI();
    updateStatusUI();
  }

  function bindRadioGroup(buttons, attrName, order, onSelect) {
    for (let i = 0; i < buttons.length; i++) {
      const btn = buttons[i];
      btn.addEventListener('click', () => {
        const raw = btn.getAttribute(attrName);
        const value = typeof order[0] === 'number' ? Number(raw) : raw;
        onSelect(value);
      });

      btn.addEventListener('keydown', (event) => {
        const currentRaw = btn.getAttribute(attrName);
        const currentVal = typeof order[0] === 'number' ? Number(currentRaw) : currentRaw;
        const currentIdx = Math.max(0, order.indexOf(currentVal));
        let nextIdx = -1;
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
          nextIdx = (currentIdx + 1) % order.length;
        } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
          nextIdx = (currentIdx - 1 + order.length) % order.length;
        } else if (event.key === 'Home') {
          nextIdx = 0;
        } else if (event.key === 'End') {
          nextIdx = order.length - 1;
        }
        if (nextIdx >= 0) {
          event.preventDefault();
          onSelect(order[nextIdx]);
          buttons[nextIdx].focus();
        }
      });
    }
  }

  function handleShortcut(event) {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const key = event.key.toLowerCase();
    if (key === 'f') {
      event.preventDefault();
      updateSettings({ enabled: !state.settings.enabled });
    } else if (key === 'c') {
      event.preventDefault();
      setCompareSplit(!state.compareSplit, true);
    }
  }

  function onVideoReadyEvent() {
    maybeMountRenderer();
  }

  function cleanup() {
    if (state.cleanedUp) return;
    state.cleanedUp = true;

    if (state.generatorRafId !== null) {
      cancelAnimationFrame(state.generatorRafId);
      state.generatorRafId = null;
    }
    if (state.layoutRafId !== null) {
      cancelAnimationFrame(state.layoutRafId);
      state.layoutRafId = null;
    }
    if (state.autoCutTimer !== null) {
      clearInterval(state.autoCutTimer);
      state.autoCutTimer = null;
    }
    if (state.cutFlashTimer !== null) {
      clearTimeout(state.cutFlashTimer);
      state.cutFlashTimer = null;
    }

    teardownRenderer();
    stopSourceStream();

    if (state.hud) {
      state.hud.destroy();
      state.hud = null;
    }
    if (state.engine) {
      state.engine.destroy();
      state.engine = null;
    }

    if (els.video) {
      els.video.removeEventListener('loadeddata', onVideoReadyEvent);
      els.video.removeEventListener('playing', onVideoReadyEvent);
      els.video.removeEventListener('canplay', onVideoReadyEvent);
    }

    global.removeEventListener('keydown', handleShortcut);
    global.removeEventListener('resize', scheduleLayoutSync);
    document.removeEventListener('scroll', scheduleLayoutSync, { capture: true });

    if (isExtension) {
      if (api.runtime && api.runtime.onMessage) {
        api.runtime.onMessage.removeListener(onRuntimeMessage);
      }
      if (api.storage && api.storage.onChanged) {
        api.storage.onChanged.removeListener(onStorageChanged);
      }
    }
  }

  function init() {
    if (els.versionChip) els.versionChip.textContent = `v${VERSION}`;
    if (els.githubLink) els.githubLink.href = REPO_URL;

    els.powerBtn.addEventListener('click', () => {
      updateSettings({ enabled: !state.settings.enabled });
    });
    els.compareBtn.addEventListener('click', () => {
      setCompareSplit(!state.compareSplit, true);
    });
    els.cutBtn.addEventListener('click', triggerSceneCut);
    els.autoCutBtn.addEventListener('click', () => {
      setAutoCut(!state.autoCutEnabled);
    });
    els.hudBtn.addEventListener('click', () => {
      updateSettings({ showHud: !state.settings.showHud });
    });

    bindRadioGroup(els.sourceFpsButtons, 'data-source-fps', SOURCE_FPS_ORDER, setSourceFps);
    bindRadioGroup(els.modeButtons, 'data-mode', MODE_ORDER, (mode) => {
      if (mode && state.settings.mode !== mode) updateSettings({ mode });
    });
    bindRadioGroup(els.presetButtons, 'data-preset', PRESET_ORDER, (preset) => {
      if (preset && state.settings.preset !== preset) updateSettings({ preset });
    });

    if (els.gpuBudgetSlider) {
      const onGpuChange = () => {
        const pct = Math.max(25, Math.min(100, Math.round(Number(els.gpuBudgetSlider.value))));
        updateSettings({ gpuBudget: pct / 100 });
      };
      els.gpuBudgetSlider.addEventListener('input', onGpuChange);
      els.gpuBudgetSlider.addEventListener('change', onGpuChange);
    }
    if (els.cpuBudgetSlider) {
      const onCpuChange = () => {
        const pct = Math.max(25, Math.min(100, Math.round(Number(els.cpuBudgetSlider.value))));
        updateSettings({ cpuBudget: pct / 100 });
      };
      els.cpuBudgetSlider.addEventListener('input', onCpuChange);
      els.cpuBudgetSlider.addEventListener('change', onCpuChange);
    }

    if (els.video) {
      els.video.addEventListener('loadeddata', onVideoReadyEvent);
      els.video.addEventListener('playing', onVideoReadyEvent);
      els.video.addEventListener('canplay', onVideoReadyEvent);
    }

    global.addEventListener('keydown', handleShortcut);
    global.addEventListener('resize', scheduleLayoutSync, { passive: true });
    document.addEventListener('scroll', scheduleLayoutSync, { passive: true, capture: true });
    global.addEventListener('pagehide', cleanup);

    if (isExtension) {
      if (api.runtime && api.runtime.onMessage) {
        api.runtime.onMessage.addListener(onRuntimeMessage);
      }
      if (api.storage && api.storage.onChanged) {
        api.storage.onChanged.addListener(onStorageChanged);
      }
    }

    startSourceVideo(state.sourceFps);
    renderControls();
    startGeneratorLoop();
    hydrateFromExtension();
    loadWasm();
  }

  init();
})(typeof globalThis !== 'undefined' ? globalThis : self);
