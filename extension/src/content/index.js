(function (global) {
  'use strict';

  if (global.__webtoolContentInitialized) {
    return;
  }
  global.__webtoolContentInitialized = true;

  const api = typeof browser !== 'undefined' ? browser : chrome;
  const protocol = global.WebToolProtocol;
  const wasmBridge = global.WebToolWasm;
  const geometry = global.WebToolGeometry;
  const WebToolRenderer = global.WebToolRenderer;
  const WebToolHud = global.WebToolHud;

  if (!protocol || !wasmBridge || !geometry || !WebToolRenderer || !WebToolHud) {
    return;
  }

  const { STORAGE_KEY, DEFAULT_SETTINGS, MSG, sanitizeSettings } = protocol;

  let settings = sanitizeSettings(DEFAULT_SETTINGS);
  let compareSplit = false;
  let comparePos = 0.5;
  let currentStatus = 'idle';
  let lastTelemetry = null;
  let lastReportedStatus = null;
  let lastReportedCompare = null;

  let engine = null;
  let wasmPromise = null;
  let wasmFailed = false;
  let softwareGpuBlocked = false;
  let renderer = null;
  let hud = null;
  let activeVideo = null;

  let scanTimer = null;
  let layoutRaf = null;
  let mutationObserver = null;
  let resizeObserver = null;
  let destroyed = false;

  const protectedSrcByVideo = new WeakMap();

  function safeSendMessage(payload) {
    if (!api || !api.runtime || typeof api.runtime.sendMessage !== 'function') {
      return Promise.resolve(null);
    }
    try {
      const result = api.runtime.sendMessage(payload);
      if (result && typeof result.then === 'function') {
        return result.catch(() => null);
      }
      return Promise.resolve(result || null);
    } catch {
      return Promise.resolve(null);
    }
  }

  function reportStatus(status, telemetryPayload) {
    currentStatus = status;
    const isActive = status === 'active' && telemetryPayload && typeof telemetryPayload === 'object';
    const nextTelemetry = isActive ? telemetryPayload : null;
    lastTelemetry = nextTelemetry;

    if (
      !isActive &&
      status === lastReportedStatus &&
      compareSplit === lastReportedCompare
    ) {
      return;
    }

    lastReportedStatus = status;
    lastReportedCompare = compareSplit;

    safeSendMessage({
      type: MSG.TAB_TELEMETRY,
      status,
      compareSplit,
      telemetry: nextTelemetry,
    });
  }

  function ensureHud() {
    if (hud || destroyed) return hud;
    hud = new WebToolHud({
      onSplitChange(nextPos) {
        comparePos = nextPos;
        if (renderer && renderer.isRunning()) {
          renderer.setCompare(compareSplit, comparePos);
        }
      },
      onExitCompare() {
        compareSplit = false;
        if (renderer && renderer.isRunning()) {
          renderer.setCompare(false, comparePos);
        }
        if (hud) {
          hud.update({
            active: Boolean(renderer && renderer.isRunning()),
            showHud: settings.showHud,
            compareEnabled: false,
            splitPos: comparePos,
            mode: settings.mode,
            rect: renderer ? renderer.getRenderedRect() : null,
            telemetry: lastTelemetry,
          });
        }
        reportStatus(currentStatus, currentStatus === 'active' ? lastTelemetry : null);
      },
    });
    return hud;
  }

  function isVideoProtected(video) {
    if (!protectedSrcByVideo.has(video)) return false;
    const recordedSrc = protectedSrcByVideo.get(video);
    const currentSrc = video.currentSrc || video.src || '';
    if (currentSrc !== recordedSrc) {
      protectedSrcByVideo.delete(video);
      return false;
    }
    return true;
  }

  function isVideoVisible(video, rect) {
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
    const vw = global.innerWidth || document.documentElement.clientWidth || 0;
    const vh = global.innerHeight || document.documentElement.clientHeight || 0;
    if (
      rect.left + rect.width <= 0 ||
      rect.top + rect.height <= 0 ||
      rect.left >= vw ||
      rect.top >= vh
    ) {
      return false;
    }

    const style = global.getComputedStyle(video);
    if (!style) return true;
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const opacity = parseFloat(style.opacity);
    if (Number.isFinite(opacity) && opacity <= 0) return false;
    return true;
  }

  function inspectVideoCandidate(video) {
    if (!video || !video.isConnected) return null;
    const boxRect = video.getBoundingClientRect();
    const style = global.getComputedStyle(video);
    const objectFit = (style && style.objectFit) || 'contain';
    const renderedRect = geometry.computeRenderedVideoRect(
      boxRect,
      video.videoWidth,
      video.videoHeight,
      objectFit
    );

    const visibleRect = renderedRect || boxRect;
    const metrics = {
      width: renderedRect ? renderedRect.width : boxRect.width,
      height: renderedRect ? renderedRect.height : boxRect.height,
      videoWidth: video.videoWidth || 0,
      videoHeight: video.videoHeight || 0,
      paused: Boolean(video.paused),
      ended: Boolean(video.ended),
      readyState: typeof video.readyState === 'number' ? video.readyState : 0,
      duration: typeof video.duration === 'number' ? video.duration : Number.NaN,
      visible: isVideoVisible(video, visibleRect),
    };

    const eligible = geometry.isEligibleVideo(metrics);
    return {
      video,
      metrics,
      rect: visibleRect,
      area: metrics.width * metrics.height,
      eligible,
    };
  }

  function findBestEligibleVideo() {
    const videos = document.querySelectorAll('video');
    let best = null;
    let sawProtected = false;

    for (let i = 0; i < videos.length; i++) {
      const video = videos[i];
      const info = inspectVideoCandidate(video);
      if (!info || !info.eligible) continue;

      if (isVideoProtected(video)) {
        sawProtected = true;
        continue;
      }

      if (!best || info.area > best.area) {
        best = info;
      }
    }

    return { best, sawProtected };
  }

  function teardownRenderer(nextStatus) {
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (renderer) {
      const old = renderer;
      renderer = null;
      old.destroy();
    }
    activeVideo = null;
    lastTelemetry = null;

    if (hud) {
      hud.setActive(false);
    }

    if (nextStatus) {
      reportStatus(nextStatus, null);
    }
  }

  function ensureWasmLoaded() {
    if (engine) return Promise.resolve(engine);
    if (wasmFailed) return Promise.resolve(null);
    if (wasmPromise) return wasmPromise;

    const wasmUrl = api.runtime.getURL('wasm/webtool_engine.wasm');
    wasmPromise = wasmBridge
      .loadWebToolEngine(wasmUrl)
      .then((loaded) => {
        if (destroyed) {
          loaded.destroy();
          return null;
        }
        engine = loaded;
        return engine;
      })
      .catch(() => {
        wasmFailed = true;
        wasmPromise = null;
        return null;
      });

    return wasmPromise;
  }

  async function attachVideo(video) {
    if (destroyed || !settings.enabled || document.hidden) return;

    const loadedEngine = await ensureWasmLoaded();
    if (!loadedEngine || destroyed || !settings.enabled || document.hidden) return;

    // Re-check eligibility after async WASM load in case playback paused or SPA switched video.
    const latest = findBestEligibleVideo();
    if (!latest.best || latest.best.video !== video || isVideoProtected(video)) {
      if (!renderer) {
        reportStatus(latest.sawProtected ? 'protected' : 'idle', null);
      }
      return;
    }

    if (renderer && activeVideo === video && renderer.isRunning()) {
      renderer.updateConfig(settings);
      renderer.setCompare(compareSplit, comparePos);
      syncOverlayLayout();
      return;
    }

    teardownRenderer(null);

    const nextRenderer = new WebToolRenderer(video, loadedEngine, {
      onTelemetry(snapshot) {
        if (renderer !== nextRenderer || destroyed) return;
        reportStatus('active', snapshot);
        if (hud) {
          hud.update({
            active: true,
            showHud: settings.showHud,
            compareEnabled: compareSplit,
            splitPos: comparePos,
            mode: settings.mode,
            rect: nextRenderer.getRenderedRect(),
            telemetry: snapshot,
          });
        }
      },
      onProtected() {
        if (renderer !== nextRenderer) return;
        protectedSrcByVideo.set(video, video.currentSrc || video.src || '');
        teardownRenderer('protected');
        scheduleScan(120);
      },
      onSoftwareGpu() {
        if (renderer !== nextRenderer) return;
        softwareGpuBlocked = true;
        teardownRenderer('software_gpu');
      },
      onError() {
        if (renderer !== nextRenderer) return;
        teardownRenderer('idle');
      },
    });

    renderer = nextRenderer;
    activeVideo = video;
    nextRenderer.updateConfig(settings);
    nextRenderer.setCompare(compareSplit, comparePos);
    nextRenderer.start();

    if (renderer === nextRenderer && nextRenderer.isRunning()) {
      if (typeof ResizeObserver === 'function') {
        resizeObserver = new ResizeObserver(() => {
          scheduleLayoutSync();
        });
        resizeObserver.observe(video);
      }
      const ui = ensureHud();
      if (ui) {
        ui.update({
          active: true,
          showHud: settings.showHud,
          compareEnabled: compareSplit,
          splitPos: comparePos,
          mode: settings.mode,
          rect: nextRenderer.getRenderedRect(),
          telemetry: lastTelemetry,
        });
      }
      reportStatus('active', lastTelemetry || {
        status: 'active',
        sourceFps: 0,
        targetFps: 0,
        outputFps: 0,
        frameTimeMs: 0,
        displayHz: nextRenderer.displayHz,
        displayCapped: false,
        videoWidth: video.videoWidth || 0,
        videoHeight: video.videoHeight || 0,
        gpuRenderer: nextRenderer.gpuRenderer || 'Hardware GPU',
        hostname: (global.location && global.location.hostname) || '',
        pulses: [],
      });
    }
  }

  function evaluateVideos() {
    if (destroyed) return;

    if (!settings.enabled || document.hidden) {
      teardownRenderer(activeVideo || currentStatus === 'active' ? 'paused' : 'idle');
      return;
    }

    if (softwareGpuBlocked) {
      teardownRenderer('software_gpu');
      return;
    }

    const { best, sawProtected } = findBestEligibleVideo();
    if (!best) {
      if (sawProtected) {
        teardownRenderer('protected');
      } else {
        const pausedActive = activeVideo && activeVideo.paused && !activeVideo.ended;
        teardownRenderer(pausedActive ? 'paused' : 'idle');
      }
      return;
    }

    if (renderer && activeVideo === best.video && renderer.isRunning()) {
      renderer.updateConfig(settings);
      renderer.setCompare(compareSplit, comparePos);
      syncOverlayLayout();
      return;
    }

    attachVideo(best.video);
  }

  function scheduleScan(delayMs) {
    if (destroyed) return;
    if (scanTimer !== null) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      evaluateVideos();
    }, typeof delayMs === 'number' ? delayMs : 120);
  }

  function syncOverlayLayout() {
    if (!renderer || !renderer.isRunning()) return;
    const rect = renderer.syncLayout();
    if (hud) {
      hud.update({
        active: Boolean(rect),
        showHud: settings.showHud,
        compareEnabled: compareSplit,
        splitPos: comparePos,
        mode: settings.mode,
        rect,
        telemetry: lastTelemetry,
      });
    }
  }

  function scheduleLayoutSync() {
    if (destroyed || layoutRaf !== null) return;
    layoutRaf = requestAnimationFrame(() => {
      layoutRaf = null;
      syncOverlayLayout();
    });
  }

  function applyNextSettings(rawSettings) {
    const prevEnabled = settings.enabled;
    settings = sanitizeSettings(rawSettings);

    if (settings.enabled && !prevEnabled) {
      wasmFailed = false;
      softwareGpuBlocked = false;
    }

    if (!settings.enabled) {
      teardownRenderer(activeVideo || currentStatus === 'active' ? 'paused' : 'idle');
      return;
    }

    if (renderer && renderer.isRunning()) {
      renderer.updateConfig(settings);
      if (hud) {
        hud.update({
          active: true,
          showHud: settings.showHud,
          compareEnabled: compareSplit,
          splitPos: comparePos,
          mode: settings.mode,
          rect: renderer.getRenderedRect(),
          telemetry: lastTelemetry,
        });
      }
    }

    evaluateVideos();
  }

  function applyCompareState(nextEnabled) {
    compareSplit = typeof nextEnabled === 'boolean' ? nextEnabled : !compareSplit;
    if (renderer && renderer.isRunning()) {
      renderer.setCompare(compareSplit, comparePos);
      if (hud) {
        hud.update({
          active: true,
          showHud: settings.showHud,
          compareEnabled: compareSplit,
          splitPos: comparePos,
          mode: settings.mode,
          rect: renderer.getRenderedRect(),
          telemetry: lastTelemetry,
        });
      }
    }
    reportStatus(currentStatus, currentStatus === 'active' ? lastTelemetry : null);
    return compareSplit;
  }

  function onRuntimeMessage(message, _sender, sendResponse) {
    const type = message && message.type;
    if (type === MSG.APPLY_STATE) {
      applyNextSettings(message.settings);
      sendResponse({ ok: true });
      return false;
    }
    if (type === MSG.TOGGLE_COMPARE) {
      const next = applyCompareState(message.compareSplit);
      sendResponse({ ok: true, compareSplit: next });
      return false;
    }
    if (type === MSG.QUERY_TAB) {
      sendResponse({
        ok: true,
        status: currentStatus,
        compareSplit,
        telemetry: currentStatus === 'active' ? lastTelemetry : null,
      });
      return false;
    }
    return false;
  }

  function onStorageChanged(changes, areaName) {
    if (areaName !== 'local' || !changes || !changes[STORAGE_KEY]) return;
    applyNextSettings(changes[STORAGE_KEY].newValue);
  }

  function onVideoEvent(event) {
    const target = event && event.target;
    if (!target || target.tagName !== 'VIDEO') return;
    if (event.type === 'emptied' || event.type === 'loadedmetadata') {
      protectedSrcByVideo.delete(target);
      if (target === activeVideo) {
        teardownRenderer('idle');
      }
    }
    scheduleScan(event.type === 'playing' ? 40 : 80);
  }

  function onResizeOrScroll() {
    scheduleLayoutSync();
    scheduleScan(180);
  }

  function onFullscreenChange() {
    scheduleLayoutSync();
    scheduleScan(80);
  }

  function onVisibilityChange() {
    if (document.hidden) {
      teardownRenderer(activeVideo || currentStatus === 'active' ? 'paused' : 'idle');
    } else {
      scheduleScan(50);
    }
  }

  function nodeContainsVideo(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.tagName === 'VIDEO') return true;
    return typeof node.querySelector === 'function' && Boolean(node.querySelector('video'));
  }

  function mutationsTouchVideo(mutations) {
    for (let i = 0; i < mutations.length; i++) {
      const m = mutations[i];
      const added = m.addedNodes;
      for (let j = 0; j < added.length; j++) {
        if (nodeContainsVideo(added[j])) return true;
      }
      const removed = m.removedNodes;
      for (let j = 0; j < removed.length; j++) {
        if (nodeContainsVideo(removed[j])) return true;
      }
    }
    return false;
  }

  function onPageHide(event) {
    if (event && event.persisted) {
      if (scanTimer !== null) {
        clearTimeout(scanTimer);
        scanTimer = null;
      }
      if (layoutRaf !== null) {
        cancelAnimationFrame(layoutRaf);
        layoutRaf = null;
      }
      teardownRenderer(null);
      return;
    }
    teardownAll();
  }

  function onPageShow(event) {
    if (!event || !event.persisted || destroyed) return;
    safeSendMessage({ type: MSG.GET_STATE }).then((stateRes) => {
      if (destroyed || !stateRes || !stateRes.ok) return;
      if (typeof stateRes.compareSplit === 'boolean') {
        compareSplit = stateRes.compareSplit;
      }
      if (stateRes.settings) {
        applyNextSettings(stateRes.settings);
      } else if (renderer && renderer.isRunning()) {
        renderer.setCompare(compareSplit, comparePos);
        syncOverlayLayout();
      }
    });
    syncOverlayLayout();
    scheduleScan(50);
  }

  function teardownAll() {
    if (destroyed) return;
    destroyed = true;

    if (scanTimer !== null) {
      clearTimeout(scanTimer);
      scanTimer = null;
    }
    if (layoutRaf !== null) {
      cancelAnimationFrame(layoutRaf);
      layoutRaf = null;
    }
    if (mutationObserver) {
      mutationObserver.disconnect();
      mutationObserver = null;
    }

    teardownRenderer(null);

    if (hud) {
      hud.destroy();
      hud = null;
    }
    if (engine) {
      engine.destroy();
      engine = null;
    }

    document.removeEventListener('playing', onVideoEvent, true);
    document.removeEventListener('pause', onVideoEvent, true);
    document.removeEventListener('ended', onVideoEvent, true);
    document.removeEventListener('emptied', onVideoEvent, true);
    document.removeEventListener('loadedmetadata', onVideoEvent, true);
    document.removeEventListener('fullscreenchange', onFullscreenChange);
    document.removeEventListener('webkitfullscreenchange', onFullscreenChange);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    global.removeEventListener('resize', onResizeOrScroll);
    document.removeEventListener('scroll', onResizeOrScroll, { capture: true });
    global.removeEventListener('pagehide', onPageHide);
    global.removeEventListener('pageshow', onPageShow);

    if (api.runtime && api.runtime.onMessage) {
      api.runtime.onMessage.removeListener(onRuntimeMessage);
    }
    if (api.storage && api.storage.onChanged) {
      api.storage.onChanged.removeListener(onStorageChanged);
    }
  }

  async function init() {
    try {
      const stored = api.storage && api.storage.local
        ? await api.storage.local.get(STORAGE_KEY)
        : null;
      if (stored && stored[STORAGE_KEY]) {
        settings = sanitizeSettings(stored[STORAGE_KEY]);
      }
    } catch {
      settings = sanitizeSettings(DEFAULT_SETTINGS);
    }

    const stateRes = await safeSendMessage({ type: MSG.GET_STATE });
    if (stateRes && stateRes.ok) {
      if (stateRes.settings) {
        settings = sanitizeSettings(stateRes.settings);
      }
      if (typeof stateRes.compareSplit === 'boolean') {
        compareSplit = stateRes.compareSplit;
      }
    }

    if (destroyed) return;

    document.addEventListener('playing', onVideoEvent, true);
    document.addEventListener('pause', onVideoEvent, true);
    document.addEventListener('ended', onVideoEvent, true);
    document.addEventListener('emptied', onVideoEvent, true);
    document.addEventListener('loadedmetadata', onVideoEvent, true);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onFullscreenChange);
    document.addEventListener('visibilitychange', onVisibilityChange);
    global.addEventListener('resize', onResizeOrScroll, { passive: true });
    document.addEventListener('scroll', onResizeOrScroll, { passive: true, capture: true });
    global.addEventListener('pagehide', onPageHide);
    global.addEventListener('pageshow', onPageShow);

    if (api.runtime && api.runtime.onMessage) {
      api.runtime.onMessage.addListener(onRuntimeMessage);
    }
    if (api.storage && api.storage.onChanged) {
      api.storage.onChanged.addListener(onStorageChanged);
    }

    if (typeof MutationObserver === 'function' && document.documentElement) {
      mutationObserver = new MutationObserver((mutations) => {
        if (activeVideo && activeVideo.isConnected && renderer && renderer.isRunning()) {
          if (!mutationsTouchVideo(mutations)) return;
        }
        const debounceMs = typeof geometry.computeCpuProfile === 'function'
          ? geometry.computeCpuProfile(settings.cpuBudget).scanDebounceMs
          : 200;
        scheduleScan(debounceMs);
      });
      mutationObserver.observe(document.documentElement, {
        childList: true,
        subtree: true,
      });
    }

    evaluateVideos();
  }

  init();
})(typeof globalThis !== 'undefined' ? globalThis : self);
