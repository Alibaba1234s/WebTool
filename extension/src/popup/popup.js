(function (global) {
  'use strict';

  const protocol = global.WebToolProtocol;
  const VERSION = (protocol && protocol.VERSION) || '1.0.0';
  const REPO_URL = (protocol && protocol.REPO_URL) || 'https://github.com/Alibaba1234s/WebTool';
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
  };
  const sanitizeSettings =
    (protocol && protocol.sanitizeSettings) ||
    function fallbackSanitize(partial) {
      return { ...DEFAULT_SETTINGS, ...(partial || {}) };
    };

  const MODE_ORDER = ['auto2x', 'force60', 'force120'];
  const PRESET_ORDER = ['crisp', 'balanced', 'flow', 'ultra'];
  const PRESET_HINTS = {
    crisp: 'Low GPU load',
    balanced: '1080p 120Hz sweet spot',
    flow: 'Wide optical search',
    ultra: 'Max GPU 640px flow',
  };
  const SLIDER_KEYS = [
    'motionStrength',
    'sceneCutSensitivity',
    'sharpness',
    'gpuBudget',
    'cpuBudget',
  ];
  const POLL_INTERVAL_MS = 250;
  const SLIDER_THROTTLE_MS = 40;
  const PULSE_CAPACITY = 64;
  const PREVIEW_PATTERNS = {
    auto2x: { count: 32, sweepPeriodMs: 4200 },
    force60: { count: 40, sweepPeriodMs: 3600 },
    force120: { count: 60, sweepPeriodMs: 2400 },
  };
  const TESTBENCH_EXT_PATH = 'src/testbench/testbench.html';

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
  const isStandalone = !api;
  const reducedMotionQuery =
    typeof global.matchMedia === 'function'
      ? global.matchMedia('(prefers-reduced-motion: reduce)')
      : null;

  const state = {
    tabId: null,
    settings: sanitizeSettings(DEFAULT_SETTINGS),
    status: 'idle',
    compareSplit: false,
    telemetry: null,
    settingsEpoch: 0,
    inFlightSettingsWrites: 0,
    compareEpoch: 0,
    inFlightCompareWrites: 0,
    draggingSliders: new Set(),
    pendingPatch: {},
    throttleTimer: null,
    lastThrottleSendMs: 0,
    pollTimer: null,
    pollInFlight: false,
    pollSeq: 0,
    lastAppliedPollSeq: 0,
    rafId: null,
    lastFrameMs: 0,
    sweepPhase: 0.72,
    scopeWidth: 0,
    scopeHeight: 0,
    scopeDpr: 1,
    cleanedUp: false,
  };

  const els = {
    instrument: document.getElementById('instrument'),
    versionChip: document.getElementById('versionChip'),
    powerBtn: document.getElementById('powerBtn'),
    scopeBezel: document.querySelector('.scope-bezel'),
    scopeBadge: document.getElementById('scopeBadge'),
    scopeCanvas: document.getElementById('scopeCanvas'),
    scopeReadout: document.getElementById('scopeReadout'),
    scopeMeta: document.getElementById('scopeMeta'),
    modeGroup: document.getElementById('modeGroup'),
    modeButtons: Array.from(document.querySelectorAll('[data-mode]')),
    presetGroup: document.getElementById('presetGroup'),
    presetButtons: Array.from(document.querySelectorAll('[data-preset]')),
    presetHint: document.getElementById('presetHint'),
    sliders: {
      motionStrength: document.getElementById('motionStrength'),
      sceneCutSensitivity: document.getElementById('sceneCutSensitivity'),
      sharpness: document.getElementById('sharpness'),
      gpuBudget: document.getElementById('gpuBudget'),
      cpuBudget: document.getElementById('cpuBudget'),
    },
    sliderOutputs: {
      motionStrength: document.getElementById('motionStrengthValue'),
      sceneCutSensitivity: document.getElementById('sceneCutSensitivityValue'),
      sharpness: document.getElementById('sharpnessValue'),
      gpuBudget: document.getElementById('gpuBudgetValue'),
      cpuBudget: document.getElementById('cpuBudgetValue'),
    },
    compareBtn: document.getElementById('compareBtn'),
    hudBtn: document.getElementById('hudBtn'),
    statusRow: document.getElementById('statusRow'),
    statusLine: document.getElementById('statusLine'),
    githubLink: document.getElementById('githubLink'),
    testbenchLink: document.getElementById('testbenchLink'),
  };

  const scopeCtx = els.scopeCanvas ? els.scopeCanvas.getContext('2d') : null;
  let resizeObserver = null;

  function prefersReducedMotion() {
    return Boolean(reducedMotionQuery && reducedMotionQuery.matches);
  }

  function sendMessage(payload) {
    if (!api || !api.runtime || typeof api.runtime.sendMessage !== 'function') {
      return Promise.resolve(null);
    }
    return safeCall(() => api.runtime.sendMessage(payload));
  }

  async function resolveActiveTabId() {
    if (!api || !api.tabs || typeof api.tabs.query !== 'function') {
      return null;
    }
    const tabs = await safeCall(() => api.tabs.query({ active: true, currentWindow: true }));
    const first = Array.isArray(tabs) ? tabs[0] : null;
    return first && typeof first.id === 'number' ? first.id : null;
  }

  function buildPreviewReadout(mode) {
    if (mode === 'force120') {
      return { src: '60', out: '120' };
    }
    return { src: '30', out: '60' };
  }

  function setReadoutPair(srcText, outText, highlightSynth) {
    const outClass = highlightSynth ? 'fps-synth' : '';
    els.scopeReadout.classList.remove('is-off');
    els.scopeReadout.textContent = '';

    const srcSpan = document.createElement('span');
    srcSpan.textContent = srcText;

    const arrowSpan = document.createElement('span');
    arrowSpan.className = 'fps-arrow';
    arrowSpan.textContent = '→';

    const outSpan = document.createElement('span');
    if (outClass) outSpan.className = outClass;
    outSpan.textContent = outText;

    const unitSpan = document.createElement('span');
    unitSpan.className = 'fps-unit';
    unitSpan.textContent = 'fps';

    els.scopeReadout.appendChild(srcSpan);
    els.scopeReadout.appendChild(arrowSpan);
    els.scopeReadout.appendChild(outSpan);
    els.scopeReadout.appendChild(unitSpan);
  }

  function updateScopeOverlay() {
    const t = state.telemetry;
    const enabled = state.settings.enabled;
    const isActive = enabled && state.status === 'active';
    const isProtected = enabled && state.status === 'protected';
    const isPaused = enabled && state.status === 'paused';

    els.scopeBezel.classList.toggle('is-active', isActive);
    els.scopeBadge.className = 'scope-badge';
    els.scopeMeta.className = 'scope-meta';

    if (!enabled) {
      els.scopeBadge.textContent = 'Power off';
      els.scopeReadout.classList.add('is-off');
      els.scopeReadout.textContent = 'Off';
      els.scopeMeta.textContent = '—';
      return;
    }

    if (isActive && t && typeof t === 'object') {
      const hasLiveFps = typeof t.sourceFps === 'number' && Number.isFinite(t.sourceFps) && t.sourceFps > 0;
      const outRaw =
        typeof t.outputFps === 'number' && Number.isFinite(t.outputFps) && t.outputFps > 0
          ? t.outputFps
          : (typeof t.targetFps === 'number' && Number.isFinite(t.targetFps) && t.targetFps > 0 ? t.targetFps : 0);

      if (hasLiveFps && outRaw > 0) {
        setReadoutPair(t.sourceFps.toFixed(1), outRaw.toFixed(1), true);
      } else {
        const preview = buildPreviewReadout(state.settings.mode);
        setReadoutPair(preview.src, preview.out, true);
      }

      if (t.displayCapped) {
        els.scopeBadge.textContent = 'Display capped';
        els.scopeBadge.classList.add('is-warn');
      } else {
        els.scopeBadge.textContent = 'Live telemetry';
        els.scopeBadge.classList.add('is-live');
      }

      if (typeof t.frameTimeMs === 'number' && Number.isFinite(t.frameTimeMs) && t.frameTimeMs > 0) {
        els.scopeMeta.textContent = `${t.frameTimeMs.toFixed(1)} ms`;
        els.scopeMeta.classList.add(t.displayCapped ? 'is-warn' : 'is-live');
      } else {
        els.scopeMeta.textContent = 'Measuring';
      }
      return;
    }

    const preview = buildPreviewReadout(state.settings.mode);
    setReadoutPair(preview.src, preview.out, false);

    if (isProtected) {
      els.scopeBadge.textContent = 'Protected';
      els.scopeBadge.classList.add('is-warn');
      els.scopeMeta.textContent = 'Blocked';
      els.scopeMeta.classList.add('is-warn');
    } else if (isPaused) {
      els.scopeBadge.textContent = 'Paused';
      els.scopeMeta.textContent = 'Standby';
    } else {
      els.scopeBadge.textContent = 'Standby preview';
      els.scopeMeta.textContent = 'Standby';
    }
  }

  function updateStatusLine() {
    const t = state.telemetry;
    const enabled = state.settings.enabled;

    els.statusRow.className = 'status-row';

    if (!enabled) {
      els.statusLine.textContent = 'Interpolation paused — press Alt+F to enable';
      return;
    }

    if (state.status === 'protected') {
      els.statusRow.classList.add('is-warn');
      els.statusLine.textContent = 'Protected stream (CORS/DRM) — site restricts pixel access';
      els.statusLine.title = els.statusLine.textContent;
      return;
    }

    if (state.status === 'software_gpu') {
      els.statusRow.classList.add('is-warn');
      els.statusLine.textContent = 'Hardware GPU unavailable — enable Graphics Acceleration';
      els.statusLine.title =
        'Browser fell back to CPU software WebGL. Enable Graphics/Hardware Acceleration in browser settings so WebTool runs on your GPU.';
      return;
    }

    if (state.status === 'active' && t && typeof t === 'object') {
      if (t.displayCapped) {
        const displayHz =
          typeof t.displayHz === 'number' && Number.isFinite(t.displayHz) && t.displayHz > 0
            ? Math.round(t.displayHz)
            : 60;
        const targetFps =
          typeof t.targetFps === 'number' && Number.isFinite(t.targetFps) && t.targetFps > 0
            ? Math.round(t.targetFps)
            : 120;
        const recHz = targetFps >= 120 ? 120 : targetFps;
        els.statusRow.classList.add('is-warn');
        els.statusLine.textContent = `Display ${displayHz} Hz — ${targetFps} fps needs a ${recHz}Hz+ monitor`;
        return;
      }

      const parts = ['Active'];
      if (typeof t.hostname === 'string' && t.hostname.trim()) {
        parts.push(t.hostname.trim());
      }
      if (
        typeof t.videoWidth === 'number' &&
        t.videoWidth > 0 &&
        typeof t.videoHeight === 'number' &&
        t.videoHeight > 0
      ) {
        parts.push(`${Math.round(t.videoWidth)}×${Math.round(t.videoHeight)}`);
      }
      if (typeof t.gpuRenderer === 'string' && t.gpuRenderer.trim()) {
        parts.push(t.gpuRenderer.trim());
      } else if (typeof t.displayHz === 'number' && Number.isFinite(t.displayHz) && t.displayHz > 0) {
        parts.push(`${Math.round(t.displayHz)} Hz`);
      }

      els.statusRow.classList.add('is-active');
      els.statusLine.textContent = parts.join(' · ');
      els.statusLine.title = els.statusLine.textContent;
      return;
    }

    if (state.status === 'paused') {
      els.statusRow.classList.add('is-ready');
      els.statusLine.textContent = 'Video paused · ready to resume';
      return;
    }

    els.statusRow.classList.add('is-ready');
    els.statusLine.textContent = 'Ready — play any HTML5 video to interpolate';
  }

  function syncRadioGroup(groupEl, buttons, attrName, order, value) {
    const idx = Math.max(0, order.indexOf(value));
    groupEl.dataset.activeIndex = String(idx);
    for (let i = 0; i < buttons.length; i++) {
      const btn = buttons[i];
      const selected = btn.getAttribute(attrName) === value;
      btn.setAttribute('aria-checked', selected ? 'true' : 'false');
      btn.tabIndex = selected ? 0 : -1;
    }
  }

  function formatSliderOutput(key, pct) {
    if (key === 'gpuBudget') {
      const caps = { crisp: 240, balanced: 352, flow: 480, ultra: 640 };
      const topFlow = caps[state.settings.preset] || 352;
      const t = Math.max(0, Math.min(1, (pct - 25) / 75));
      const flowPx = Math.max(160, Math.round((160 + t * (topFlow - 160)) / 16) * 16);
      return `${pct}% · ${flowPx}px flow`;
    }
    if (key === 'cpuBudget') {
      const capLabel =
        pct <= 35 ? '60 fps cap' :
        pct <= 55 ? '90 fps cap' :
        pct <= 80 ? '120 fps cap' : 'Max Hz';
      return `${pct}% · ${capLabel}`;
    }
    return `${pct}%`;
  }

  function syncSlider(key) {
    const input = els.sliders[key];
    const output = els.sliderOutputs[key];
    if (!input || !output) return;
    const min = Number(input.min) || 0;
    const max = Number(input.max) || 100;
    const pct = Math.max(min, Math.min(max, Math.round((state.settings[key] || 0) * 100)));
    if (!state.draggingSliders.has(key) || Number(input.value) !== pct) {
      input.value = String(pct);
    }
    const fillPct = max > min ? ((pct - min) / (max - min)) * 100 : pct;
    input.style.setProperty('--fill', `${fillPct.toFixed(1)}%`);
    output.textContent = formatSliderOutput(key, pct);
  }

  function renderControls() {
    const s = state.settings;
    els.instrument.classList.toggle('is-enabled', s.enabled);
    els.powerBtn.setAttribute('aria-pressed', s.enabled ? 'true' : 'false');

    syncRadioGroup(els.modeGroup, els.modeButtons, 'data-mode', MODE_ORDER, s.mode);
    syncRadioGroup(els.presetGroup, els.presetButtons, 'data-preset', PRESET_ORDER, s.preset);
    els.presetHint.textContent = PRESET_HINTS[s.preset] || PRESET_HINTS.balanced;

    for (let i = 0; i < SLIDER_KEYS.length; i++) {
      syncSlider(SLIDER_KEYS[i]);
    }

    els.compareBtn.setAttribute('aria-pressed', state.compareSplit ? 'true' : 'false');
    els.compareBtn.classList.toggle('is-active', state.compareSplit);

    els.hudBtn.setAttribute('aria-pressed', s.showHud ? 'true' : 'false');
    els.hudBtn.classList.toggle('is-active', s.showHud);

    updateScopeOverlay();
    updateStatusLine();

    if (prefersReducedMotion()) {
      drawOscilloscope(performance.now());
    }
  }

  function applySettingsPatchImmediate(patch) {
    state.settings = sanitizeSettings({ ...state.settings, ...patch });
    state.settingsEpoch += 1;
    renderControls();
    return sendSettingsPatch(patch);
  }

  async function sendSettingsPatch(patch) {
    if (isStandalone) return null;
    state.inFlightSettingsWrites += 1;
    const writeEpoch = state.settingsEpoch;
    try {
      const res = await sendMessage({
        type: MSG.SET_SETTINGS,
        settings: patch,
      });
      if (
        res &&
        res.ok &&
        res.settings &&
        writeEpoch === state.settingsEpoch &&
        state.draggingSliders.size === 0 &&
        Object.keys(state.pendingPatch).length === 0
      ) {
        state.settings = sanitizeSettings(res.settings);
        renderControls();
      }
      return res;
    } finally {
      state.inFlightSettingsWrites = Math.max(0, state.inFlightSettingsWrites - 1);
    }
  }

  function flushPendingSliderPatch() {
    if (state.throttleTimer !== null) {
      clearTimeout(state.throttleTimer);
      state.throttleTimer = null;
    }
    const keys = Object.keys(state.pendingPatch);
    if (keys.length === 0) return;
    const patch = state.pendingPatch;
    state.pendingPatch = {};
    state.lastThrottleSendMs = performance.now();
    sendSettingsPatch(patch);
  }

  function queueSliderPatch(key, unitValue) {
    state.settings = sanitizeSettings({ ...state.settings, [key]: unitValue });
    state.settingsEpoch += 1;
    state.pendingPatch[key] = unitValue;

    const now = performance.now();
    const elapsed = now - state.lastThrottleSendMs;
    if (elapsed >= SLIDER_THROTTLE_MS) {
      flushPendingSliderPatch();
    } else if (state.throttleTimer === null) {
      state.throttleTimer = setTimeout(() => {
        state.throttleTimer = null;
        flushPendingSliderPatch();
      }, SLIDER_THROTTLE_MS - elapsed);
    }
  }

  async function handleTogglePower() {
    const nextEnabled = !state.settings.enabled;
    state.settings = sanitizeSettings({ ...state.settings, enabled: nextEnabled });
    state.settingsEpoch += 1;
    renderControls();

    if (isStandalone) return;

    state.inFlightSettingsWrites += 1;
    const writeEpoch = state.settingsEpoch;
    try {
      const res = await sendMessage({
        type: MSG.TOGGLE_ENABLED,
        enabled: nextEnabled,
      });
      if (res && res.ok && res.settings && writeEpoch === state.settingsEpoch) {
        state.settings = sanitizeSettings(res.settings);
        renderControls();
      }
    } finally {
      state.inFlightSettingsWrites = Math.max(0, state.inFlightSettingsWrites - 1);
    }
  }

  async function handleToggleCompare() {
    const nextCompare = !state.compareSplit;
    state.compareSplit = nextCompare;
    state.compareEpoch += 1;
    renderControls();

    if (isStandalone) return;

    const writeEpoch = state.compareEpoch;
    state.inFlightCompareWrites += 1;
    try {
      const payload = {
        type: MSG.TOGGLE_COMPARE,
        compareSplit: nextCompare,
      };
      if (typeof state.tabId === 'number') {
        payload.tabId = state.tabId;
      }

      const res = await sendMessage(payload);
      if (res && res.ok) {
        if (typeof res.tabId === 'number') {
          state.tabId = res.tabId;
        }
        if (typeof res.compareSplit === 'boolean' && writeEpoch === state.compareEpoch) {
          state.compareSplit = res.compareSplit;
          renderControls();
        }
      }
    } finally {
      state.inFlightCompareWrites = Math.max(0, state.inFlightCompareWrites - 1);
    }
  }

  async function pollTabState() {
    if (isStandalone || state.cleanedUp || state.pollInFlight) return;

    state.pollInFlight = true;
    const seq = ++state.pollSeq;
    try {
      if (state.tabId === null) {
        state.tabId = await resolveActiveTabId();
        if (state.cleanedUp || seq <= state.lastAppliedPollSeq) return;
      }

      const epochAtStart = state.settingsEpoch;
      const compareEpochAtStart = state.compareEpoch;
      const payload = { type: MSG.GET_STATE };
      if (typeof state.tabId === 'number') {
        payload.tabId = state.tabId;
      }

      const res = await sendMessage(payload);
      if (!res || !res.ok || state.cleanedUp || seq <= state.lastAppliedPollSeq) return;

      state.lastAppliedPollSeq = seq;

      if (typeof res.tabId === 'number') {
        state.tabId = res.tabId;
      }

      // Handle flat background.js contract and tolerate a nested tabState shape.
      const nested = res.tabState && typeof res.tabState === 'object' ? res.tabState : null;
      const nextStatus = typeof res.status === 'string'
        ? res.status
        : (nested && typeof nested.status === 'string' ? nested.status : state.status);
      const nextCompare = typeof res.compareSplit === 'boolean'
        ? res.compareSplit
        : (nested && typeof nested.compareSplit === 'boolean' ? nested.compareSplit : state.compareSplit);
      const nextTelemetry =
        res.telemetry !== undefined
          ? res.telemetry
          : (nested && nested.telemetry !== undefined ? nested.telemetry : null);

      state.status = nextStatus;
      if (compareEpochAtStart === state.compareEpoch && state.inFlightCompareWrites === 0) {
        state.compareSplit = nextCompare;
      }
      state.telemetry = nextTelemetry && typeof nextTelemetry === 'object' ? nextTelemetry : null;

      // Never overwrite optimistic UI while the user is dragging or a local write is in flight.
      const canSyncSettings =
        res.settings &&
        epochAtStart === state.settingsEpoch &&
        state.inFlightSettingsWrites === 0 &&
        state.draggingSliders.size === 0 &&
        Object.keys(state.pendingPatch).length === 0;

      if (canSyncSettings) {
        state.settings = sanitizeSettings(res.settings);
      }

      renderControls();
    } finally {
      state.pollInFlight = false;
    }
  }

  function resizeScopeCanvas() {
    if (!els.scopeCanvas || !scopeCtx) return;
    const rect = els.scopeCanvas.getBoundingClientRect();
    const width = Math.max(120, Math.round(rect.width));
    const height = Math.max(64, Math.round(rect.height));
    const dpr = Math.max(1, Math.min(3, global.devicePixelRatio || 1));

    if (
      width !== state.scopeWidth ||
      height !== state.scopeHeight ||
      dpr !== state.scopeDpr
    ) {
      state.scopeWidth = width;
      state.scopeHeight = height;
      state.scopeDpr = dpr;
      els.scopeCanvas.width = Math.round(width * dpr);
      els.scopeCanvas.height = Math.round(height * dpr);
      scopeCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  }

  function drawViewfinderTicks(ctx, w, h) {
    ctx.strokeStyle = 'rgba(142, 154, 169, 0.2)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    // Subtle corner reticles just below the top label strip.
    ctx.moveTo(6, 26);
    ctx.lineTo(6, 21);
    ctx.lineTo(11, 21);

    ctx.moveTo(w - 11, 21);
    ctx.lineTo(w - 6, 21);
    ctx.lineTo(w - 6, 26);
    ctx.stroke();
  }

  function drawScopeGrid(ctx, w, h, topPad, baselineY) {
    const plotH = baselineY - topPad;
    const left = 10;
    const right = w - 10;

    // Very soft top-down recessed vignette.
    const vig = ctx.createLinearGradient(0, 0, 0, h);
    vig.addColorStop(0, 'rgba(0, 0, 0, 0.28)');
    vig.addColorStop(0.5, 'rgba(0, 0, 0, 0)');
    vig.addColorStop(1, 'rgba(0, 0, 0, 0.14)');
    ctx.fillStyle = vig;
    ctx.fillRect(0, 0, w, h);

    // Calibrated horizontal hairlines.
    ctx.strokeStyle = 'rgba(242, 244, 247, 0.05)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    const fracLines = [0.25, 0.5, 0.75];
    for (let i = 0; i < fracLines.length; i++) {
      const y = Math.round(baselineY - plotH * fracLines[i]) + 0.5;
      ctx.moveTo(left, y);
      ctx.lineTo(right, y);
    }
    ctx.stroke();

    // Baseline axis & quarter-division calibration ticks.
    const baseLine = Math.round(baselineY) + 0.5;
    ctx.strokeStyle = 'rgba(47, 55, 66, 0.9)';
    ctx.beginPath();
    ctx.moveTo(left, baseLine);
    ctx.lineTo(right, baseLine);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(242, 244, 247, 0.09)';
    ctx.beginPath();
    for (let i = 0; i <= 4; i++) {
      const tx = Math.round(left + ((right - left) * i) / 4) + 0.5;
      ctx.moveTo(tx, baselineY + 1);
      ctx.lineTo(tx, baselineY + 4);
    }
    ctx.stroke();

    drawViewfinderTicks(ctx, w, h);
  }

  function sweepDecayWeight(normX, headX) {
    let dist = headX - normX;
    if (dist < 0) dist += 1;
    if (dist < 0.02) return 1.0;
    return Math.max(0.46, Math.exp(-dist * 2.15));
  }

  function drawScanhead(ctx, plotLeft, plotWidth, topPad, baselineY, headPhase, accentRgb) {
    const headX = plotLeft + headPhase * plotWidth;
    const trailW = Math.min(72, plotWidth * 0.24);

    // Subtle phosphor trail behind the moving scanhead (with clean wrap-around clip).
    ctx.save();
    ctx.beginPath();
    ctx.rect(plotLeft, topPad - 2, plotWidth, baselineY - topPad + 4);
    ctx.clip();

    const grad = ctx.createLinearGradient(headX - trailW, 0, headX, 0);
    grad.addColorStop(0, `rgba(${accentRgb}, 0)`);
    grad.addColorStop(1, `rgba(${accentRgb}, 0.14)`);
    ctx.fillStyle = grad;
    ctx.fillRect(headX - trailW, topPad, trailW, baselineY - topPad);

    if (headX - trailW < plotLeft) {
      const wrappedX = headX + plotWidth;
      const wrapGrad = ctx.createLinearGradient(wrappedX - trailW, 0, wrappedX, 0);
      wrapGrad.addColorStop(0, `rgba(${accentRgb}, 0)`);
      wrapGrad.addColorStop(1, `rgba(${accentRgb}, 0.14)`);
      ctx.fillStyle = wrapGrad;
      ctx.fillRect(wrappedX - trailW, topPad, trailW, baselineY - topPad);
    }
    ctx.restore();

    // Crisp hairline sweep cursor.
    const lineX = Math.round(headX) + 0.5;
    ctx.strokeStyle = `rgba(${accentRgb}, 0.55)`;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(lineX, topPad - 1);
    ctx.lineTo(lineX, baselineY);
    ctx.stroke();

    // Tiny calibrated notch at bottom of scanhead.
    ctx.fillStyle = `rgba(${accentRgb}, 0.9)`;
    ctx.fillRect(lineX - 1.5, baselineY - 1, 3, 2);
  }

  function drawPulseStem(ctx, x, baselineY, stemHeight, barW, color, capColor, glowColor) {
    const px = Math.round(x - barW * 0.5);
    const py = Math.round(baselineY - stemHeight);
    const ph = Math.max(2, Math.round(baselineY - py));

    if (glowColor) {
      ctx.fillStyle = glowColor;
      ctx.fillRect(px - 1, py - 1, barW + 2, 4);
    }

    ctx.fillStyle = color;
    ctx.fillRect(px, py, barW, ph);

    if (capColor) {
      ctx.fillStyle = capColor;
      ctx.fillRect(px, py, barW, Math.min(2, ph));
    }
  }

  function drawOscilloscope(nowMs) {
    if (!scopeCtx || state.scopeWidth <= 0 || state.scopeHeight <= 0) return;

    const ctx = scopeCtx;
    const w = state.scopeWidth;
    const h = state.scopeHeight;
    const topPad = 28;
    const baselineY = h - 10;
    const plotLeft = 12;
    const plotRight = w - 12;
    const plotWidth = Math.max(40, plotRight - plotLeft);
    const plotHeight = Math.max(24, baselineY - topPad);

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#111418';
    ctx.fillRect(0, 0, w, h);

    drawScopeGrid(ctx, w, h, topPad, baselineY);

    const enabled = state.settings.enabled;
    const t = state.telemetry;
    const rawPulses =
      enabled &&
      state.status === 'active' &&
      t &&
      Array.isArray(t.pulses) &&
      t.pulses.length > 0
        ? t.pulses
        : null;

    // Power off: calm flat muted baseline.
    if (!enabled) {
      const y = Math.round(baselineY) + 0.5;
      ctx.strokeStyle = 'rgba(67, 76, 89, 0.72)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(plotLeft, y);
      ctx.lineTo(plotRight, y);
      ctx.stroke();

      const markerX = plotLeft + (prefersReducedMotion() ? 0.5 : state.sweepPhase) * plotWidth;
      ctx.fillStyle = '#434C59';
      ctx.beginPath();
      ctx.arc(markerX, y, 2, 0, Math.PI * 2);
      ctx.fill();
      return;
    }

    // Protected stream: restrained coral baseline with subtle diagnostic blips.
    if (state.status === 'protected') {
      const midY = Math.round(baselineY - plotHeight * 0.16) + 0.5;
      ctx.strokeStyle = 'rgba(255, 90, 44, 0.45)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(plotLeft, midY);
      ctx.lineTo(plotRight, midY);
      ctx.stroke();
      ctx.setLineDash([]);
      return;
    }

    const headPhase = prefersReducedMotion() ? 0.78 : state.sweepPhase;

    // Live Rust/WASM 64-entry pulse telemetry.
    if (rawPulses) {
      const count = Math.min(PULSE_CAPACITY, rawPulses.length);
      const startIdx = Math.max(0, rawPulses.length - count);
      const slotW = plotWidth / PULSE_CAPACITY;
      const barW = Math.max(1.5, Math.min(3, slotW * 0.58));
      const offsetSlots = PULSE_CAPACITY - count;

      for (let i = 0; i < count; i++) {
        const pulse = rawPulses[startIdx + i];
        const slot = offsetSlots + i;
        const normX = (slot + 0.5) / PULSE_CAPACITY;
        const x = plotLeft + normX * plotWidth;
        const freshness = 0.52 + 0.48 * (slot / (PULSE_CAPACITY - 1));
        const sweepGain = prefersReducedMotion() ? 1 : sweepDecayWeight(normX, headPhase);
        const alpha = Math.max(0.32, Math.min(1, freshness * 0.58 + sweepGain * 0.52));

        if (pulse === 3) {
          // Scene cut spike — warm coral full height + subtle vertical hairline.
          const stemH = plotHeight * 0.9;
          ctx.strokeStyle = `rgba(255, 90, 44, ${(alpha * 0.28).toFixed(3)})`;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(Math.round(x) + 0.5, topPad);
          ctx.lineTo(Math.round(x) + 0.5, baselineY);
          ctx.stroke();
          drawPulseStem(
            ctx,
            x,
            baselineY,
            stemH,
            barW,
            `rgba(255, 90, 44, ${alpha.toFixed(3)})`,
            `rgba(255, 198, 178, ${alpha.toFixed(3)})`,
            `rgba(255, 90, 44, ${(alpha * 0.34).toFixed(3)})`
          );
        } else if (pulse === 1) {
          // Original decoded frame — tall crisp optical white.
          const stemH = plotHeight * 0.72;
          drawPulseStem(
            ctx,
            x,
            baselineY,
            stemH,
            barW,
            `rgba(242, 244, 247, ${alpha.toFixed(3)})`,
            `rgba(255, 255, 255, ${alpha.toFixed(3)})`,
            null
          );
        } else if (pulse === 2) {
          // Interpolated synthesized frame — slightly shorter optical teal.
          const stemH = plotHeight * 0.54;
          drawPulseStem(
            ctx,
            x,
            baselineY,
            stemH,
            barW,
            `rgba(31, 182, 166, ${alpha.toFixed(3)})`,
            `rgba(167, 243, 234, ${alpha.toFixed(3)})`,
            `rgba(31, 182, 166, ${(alpha * 0.32).toFixed(3)})`
          );
        } else {
          // Passthrough tick.
          const stemH = plotHeight * 0.12;
          drawPulseStem(
            ctx,
            x,
            baselineY,
            stemH,
            Math.max(1, barW * 0.8),
            `rgba(142, 154, 169, ${(alpha * 0.42).toFixed(3)})`,
            null,
            null
          );
        }
      }

      drawScanhead(
        ctx,
        plotLeft,
        plotWidth,
        topPad,
        baselineY,
        headPhase,
        t && t.displayCapped ? '255, 90, 44' : '31, 182, 166'
      );
      return;
    }

    // Standby cadence preview wave reflecting current target mode & motion intensity.
    const cfg = PREVIEW_PATTERNS[state.settings.mode] || PREVIEW_PATTERNS.auto2x;
    const isPaused = state.status === 'paused';
    const count = cfg.count;
    const slotW = plotWidth / count;
    const barW = Math.max(1.5, Math.min(3, slotW * 0.48));
    const strength = state.settings.motionStrength;
    const synthRatio = 0.24 + 0.32 * strength;
    const breath = prefersReducedMotion() || isPaused ? 0 : Math.sin(nowMs * 0.0024) * 0.015;
    const baseDim = isPaused ? 0.46 : 0.9;

    for (let i = 0; i < count; i++) {
      const isSynth = i % 2 === 1;
      const normX = (i + 0.5) / count;
      const x = plotLeft + normX * plotWidth;
      const weight = prefersReducedMotion() || isPaused ? 0.72 : sweepDecayWeight(normX, headPhase);
      const alpha = Math.max(0.24, Math.min(1, weight * baseDim));

      if (isSynth) {
        const stemH = plotHeight * Math.max(0.18, Math.min(0.64, synthRatio + breath));
        drawPulseStem(
          ctx,
          x,
          baselineY,
          stemH,
          barW,
          `rgba(31, 182, 166, ${(alpha * 0.92).toFixed(3)})`,
          `rgba(167, 243, 234, ${(alpha * 0.9).toFixed(3)})`,
          !isPaused ? `rgba(31, 182, 166, ${(alpha * 0.24).toFixed(3)})` : null
        );
      } else {
        const stemH = plotHeight * 0.68;
        drawPulseStem(
          ctx,
          x,
          baselineY,
          stemH,
          barW,
          `rgba(242, 244, 247, ${(alpha * 0.85).toFixed(3)})`,
          `rgba(255, 255, 255, ${(alpha * 0.88).toFixed(3)})`,
          null
        );
      }
    }

    if (!isPaused) {
      drawScanhead(ctx, plotLeft, plotWidth, topPad, baselineY, headPhase, '31, 182, 166');
    }
  }

  function stepAnimation(nowMs) {
    if (state.cleanedUp) return;

    if (state.lastFrameMs === 0) {
      state.lastFrameMs = nowMs;
    }
    const dtMs = Math.min(100, Math.max(0, nowMs - state.lastFrameMs));
    state.lastFrameMs = nowMs;

    const cfg = PREVIEW_PATTERNS[state.settings.mode] || PREVIEW_PATTERNS.auto2x;
    const sweepPeriod =
      state.status === 'active' && state.telemetry && state.telemetry.targetFps >= 100
        ? 2400
        : cfg.sweepPeriodMs;
    state.sweepPhase = (state.sweepPhase + dtMs / sweepPeriod) % 1;

    drawOscilloscope(nowMs);
    state.rafId = requestAnimationFrame(stepAnimation);
  }

  function syncAnimationLoop() {
    if (state.cleanedUp) return;
    if (prefersReducedMotion()) {
      if (state.rafId !== null) {
        cancelAnimationFrame(state.rafId);
        state.rafId = null;
      }
      drawOscilloscope(performance.now());
      return;
    }
    if (state.rafId === null) {
      state.lastFrameMs = 0;
      state.rafId = requestAnimationFrame(stepAnimation);
    }
  }

  function bindRadioGroup(buttons, attrName, order, settingKey) {
    for (let i = 0; i < buttons.length; i++) {
      const btn = buttons[i];
      btn.addEventListener('click', () => {
        const val = btn.getAttribute(attrName);
        if (val && state.settings[settingKey] !== val) {
          applySettingsPatchImmediate({ [settingKey]: val });
        }
      });

      btn.addEventListener('keydown', (event) => {
        const currentIdx = order.indexOf(state.settings[settingKey]);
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
          const nextVal = order[nextIdx];
          applySettingsPatchImmediate({ [settingKey]: nextVal });
          buttons[nextIdx].focus();
        }
      });
    }
  }

  function bindSliders() {
    for (let i = 0; i < SLIDER_KEYS.length; i++) {
      const key = SLIDER_KEYS[i];
      const input = els.sliders[key];
      const output = els.sliderOutputs[key];
      if (!input || !output) continue;

      input.addEventListener('pointerdown', () => {
        state.draggingSliders.add(key);
      });

      const releaseDrag = () => {
        state.draggingSliders.delete(key);
      };
      input.addEventListener('pointerup', releaseDrag);
      input.addEventListener('pointercancel', releaseDrag);
      input.addEventListener('blur', () => {
        state.draggingSliders.delete(key);
        flushPendingSliderPatch();
      });

      input.addEventListener('input', () => {
        const min = Number(input.min) || 0;
        const max = Number(input.max) || 100;
        const pct = Math.max(min, Math.min(max, Math.round(Number(input.value))));
        const fillPct = max > min ? ((pct - min) / (max - min)) * 100 : pct;
        input.style.setProperty('--fill', `${fillPct.toFixed(1)}%`);
        output.textContent = formatSliderOutput(key, pct);
        queueSliderPatch(key, pct / 100);
        if (prefersReducedMotion()) {
          drawOscilloscope(performance.now());
        }
      });

      input.addEventListener('change', () => {
        state.draggingSliders.delete(key);
        const min = Number(input.min) || 0;
        const max = Number(input.max) || 100;
        const pct = Math.max(min, Math.min(max, Math.round(Number(input.value))));
        const unit = pct / 100;
        const fillPct = max > min ? ((pct - min) / (max - min)) * 100 : pct;
        input.style.setProperty('--fill', `${fillPct.toFixed(1)}%`);
        output.textContent = formatSliderOutput(key, pct);
        state.settings = sanitizeSettings({ ...state.settings, [key]: unit });
        state.settingsEpoch += 1;
        state.pendingPatch[key] = unit;
        flushPendingSliderPatch();
        if (prefersReducedMotion()) {
          drawOscilloscope(performance.now());
        }
      });
    }
  }

  function handlePopupShortcut(event) {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const key = event.key.toLowerCase();
    if (key === 'f') {
      event.preventDefault();
      handleTogglePower();
    } else if (key === 'c') {
      event.preventDefault();
      handleToggleCompare();
    }
  }

  function handleTestbenchClick(event) {
    if (!api || !api.runtime || typeof api.runtime.getURL !== 'function') {
      // Standalone tab fallback: follow the relative ../testbench/testbench.html link.
      return;
    }
    if (!api.tabs || typeof api.tabs.create !== 'function') {
      return;
    }
    event.preventDefault();
    const url = api.runtime.getURL(TESTBENCH_EXT_PATH);
    safeCall(() => api.tabs.create({ url })).then(() => {
      try {
        global.close();
      } catch {
        // Ignore close errors in non-popup tabs.
      }
    });
  }

  function cleanup() {
    if (state.cleanedUp) return;
    flushPendingSliderPatch();
    state.cleanedUp = true;

    if (state.pollTimer !== null) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    if (state.throttleTimer !== null) {
      clearTimeout(state.throttleTimer);
      state.throttleTimer = null;
    }
    if (state.rafId !== null) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    global.removeEventListener('resize', resizeScopeCanvas);
    global.removeEventListener('keydown', handlePopupShortcut);
    if (reducedMotionQuery) {
      if (typeof reducedMotionQuery.removeEventListener === 'function') {
        reducedMotionQuery.removeEventListener('change', syncAnimationLoop);
      } else if (typeof reducedMotionQuery.removeListener === 'function') {
        reducedMotionQuery.removeListener(syncAnimationLoop);
      }
    }
  }

  function init() {
    els.versionChip.textContent = `v${VERSION}`;
    els.githubLink.href = REPO_URL;

    els.powerBtn.addEventListener('click', handleTogglePower);
    els.compareBtn.addEventListener('click', handleToggleCompare);
    els.hudBtn.addEventListener('click', () => {
      applySettingsPatchImmediate({ showHud: !state.settings.showHud });
    });
    els.testbenchLink.addEventListener('click', handleTestbenchClick);

    bindRadioGroup(els.modeButtons, 'data-mode', MODE_ORDER, 'mode');
    bindRadioGroup(els.presetButtons, 'data-preset', PRESET_ORDER, 'preset');
    bindSliders();

    global.addEventListener('keydown', handlePopupShortcut);
    global.addEventListener('pagehide', cleanup);
    global.addEventListener('resize', resizeScopeCanvas);

    if (typeof ResizeObserver === 'function' && els.scopeCanvas) {
      resizeObserver = new ResizeObserver(() => {
        resizeScopeCanvas();
        if (prefersReducedMotion()) {
          drawOscilloscope(performance.now());
        }
      });
      resizeObserver.observe(els.scopeCanvas);
    }

    if (reducedMotionQuery) {
      if (typeof reducedMotionQuery.addEventListener === 'function') {
        reducedMotionQuery.addEventListener('change', syncAnimationLoop);
      } else if (typeof reducedMotionQuery.addListener === 'function') {
        reducedMotionQuery.addListener(syncAnimationLoop);
      }
    }

    resizeScopeCanvas();
    renderControls();
    syncAnimationLoop();

    if (!isStandalone) {
      pollTabState();
      state.pollTimer = setInterval(pollTabState, POLL_INTERVAL_MS);
    }
  }

  init();
})(typeof globalThis !== 'undefined' ? globalThis : self);
