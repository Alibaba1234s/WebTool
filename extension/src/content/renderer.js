(function (global) {
  'use strict';

  const LUMA_GRID_W = 16;
  const LUMA_GRID_H = 9;
  const LUMA_BYTE_LEN = LUMA_GRID_W * LUMA_GRID_H;
  const MAX_FLOW_WIDTH = 320;
  const TELEMETRY_INTERVAL_MS = 250;
  const MIN_RAF_DELTA_MS = 4.0;
  const MAX_RAF_DELTA_MS = 40.0;
  const DISPLAY_HZ_SAMPLE_THRESHOLD = 15;
  const STANDARD_REFRESH_RATES = [60, 75, 90, 120, 144, 165, 240];

  const PRESET_DEFAULTS = Object.freeze({
    flow: { searchRadius: 6.0, bilateralPasses: 2 },
    balanced: { searchRadius: 4.0, bilateralPasses: 1 },
    crisp: { searchRadius: 2.5, bilateralPasses: 1 },
  });

  function clamp(value, minVal, maxVal) {
    if (value < minVal) return minVal;
    if (value > maxVal) return maxVal;
    return value;
  }

  function isSecurityError(err) {
    if (!err) return false;
    if (err.name === 'SecurityError') return true;
    const msg = typeof err.message === 'string' ? err.message : String(err);
    return /security|tainted|cross-origin|origin-clean/i.test(msg);
  }

  function snapRefreshRate(hz) {
    let best = Math.round(hz);
    let bestDiff = Infinity;
    for (let i = 0; i < STANDARD_REFRESH_RATES.length; i++) {
      const target = STANDARD_REFRESH_RATES[i];
      const diff = Math.abs(hz - target);
      const tol = Math.max(3, target * 0.06);
      if (diff <= tol && diff < bestDiff) {
        best = target;
        bestDiff = diff;
      }
    }
    return best;
  }

  function isNativeVideoFullscreen() {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement || null;
    return Boolean(fsEl && fsEl.tagName === 'VIDEO');
  }

  function getSafeFullscreenHost() {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement || null;
    if (fsEl && fsEl.tagName !== 'VIDEO') return fsEl;
    return document.body || document.documentElement;
  }

  function getGeometry() {
    if (global.WebToolGeometry) return global.WebToolGeometry;
    throw new Error('WebToolGeometry is not loaded');
  }

  function getDefaultSettings() {
    const protocol = global.WebToolProtocol;
    if (protocol && protocol.DEFAULT_SETTINGS) {
      return { ...protocol.DEFAULT_SETTINGS };
    }
    return {
      enabled: true,
      mode: 'auto2x',
      preset: 'balanced',
      motionStrength: 0.85,
      sceneCutSensitivity: 0.65,
      sharpness: 0.20,
      showHud: true,
    };
  }

  function compileShader(gl, type, source, label) {
    const shader = gl.createShader(type);
    if (!shader) {
      throw new Error(`Failed to allocate WebGL2 shader for ${label}`);
    }
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader) || 'Unknown shader compilation error';
      gl.deleteShader(shader);
      throw new Error(`Shader compile failed (${label}): ${log}`);
    }
    return shader;
  }

  function createProgram(gl, vertSrc, fragSrc, label, uniformNames) {
    const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc, `${label}:vert`);
    let fs = null;
    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vs);
      throw new Error(`Failed to allocate WebGL2 program for ${label}`);
    }

    try {
      fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc, `${label}:frag`);
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        const log = gl.getProgramInfoLog(program) || 'Unknown program link error';
        throw new Error(`Program link failed (${label}): ${log}`);
      }
      const posLoc = gl.getAttribLocation(program, 'aPos');
      if (posLoc < 0) {
        throw new Error(`Program (${label}) missing required vertex attribute: aPos`);
      }

      const uniforms = {};
      for (let i = 0; i < uniformNames.length; i++) {
        const name = uniformNames[i];
        uniforms[name] = gl.getUniformLocation(program, name);
      }
      return { program, posLoc, uniforms };
    } catch (err) {
      gl.deleteProgram(program);
      throw err;
    } finally {
      gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
    }
  }

  function createTexture2D(gl, width, height) {
    const tex = gl.createTexture();
    if (!tex) {
      throw new Error('Failed to create WebGL2 texture');
    }
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (width > 0 && height > 0) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    return tex;
  }

  function createRenderTarget(gl, width, height, label) {
    const tex = createTexture2D(gl, width, height);
    const fbo = gl.createFramebuffer();
    if (!fbo) {
      gl.deleteTexture(tex);
      throw new Error(`Failed to create WebGL2 framebuffer (${label})`);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(tex);
      throw new Error(`Framebuffer incomplete (${label}): 0x${status.toString(16)}`);
    }
    return { tex, fbo, width, height };
  }

  /**
   * 4-pass WebGL2 optical-flow renderer driven by the Rust/WASM cadence and scene-cut engine.
   */
  class WebToolRenderer {
    constructor(videoEl, engine, callbacks) {
      this.videoEl = videoEl;
      this.engine = engine;
      this.callbacks = callbacks && typeof callbacks === 'object' ? callbacks : {};

      this.settings = getDefaultSettings();
      this.displayHz = 60;
      this.compareEnabled = false;
      this.compareSplitPos = 0.5;

      this.canvas = null;
      this.gl = null;
      this.mountMode = null;
      this.lastRenderedRect = null;

      this.vao = null;
      this.vbo = null;
      this.programs = null;

      this.prevTex = null;
      this.currTex = null;
      this.lumaPrev = null;
      this.lumaCurr = null;
      this.flowRaw = null;
      this.flowSmooth = null;
      this.activeFlowTex = null;

      this.videoWidth = 0;
      this.videoHeight = 0;
      this.flowWidth = 0;
      this.flowHeight = 0;

      this.lumaCanvas = null;
      this.lumaCtx = null;
      this.lumaBuffer = new Uint8Array(LUMA_BYTE_LEN);

      this._running = false;
      this._destroyed = false;
      this._frameCount = 0;
      this._hasValidFlow = false;
      this._hasRenderedFrame = false;
      this._suspendedForVideoFullscreen = false;
      this._activeFlowMaxPixels = 10.0;
      this._lastDecision = null;
      this._lastSearchRadius = PRESET_DEFAULTS.balanced.searchRadius;
      this._lastBilateralPasses = PRESET_DEFAULTS.balanced.bilateralPasses;

      this._rafId = null;
      this._rvfcId = null;
      this._lastRafMs = 0;
      this._avgRafDeltaMs = 0;
      this._rafSampleCount = 0;
      this._lastTelemetryMs = 0;
      this._lastMediaTimeMs = -1;
      this._lastPresentedFrames = -1;
      this._pendingCanvasOpacity = '0';

      this._onRaf = this._onRaf.bind(this);
      this._onRvfc = this._onRvfc.bind(this);
      this._onContextLost = this._onContextLost.bind(this);
    }

    start() {
      if (this._destroyed || this._running) return;
      if (!this.videoEl || !this.engine) {
        throw new Error('WebToolRenderer requires both videoEl and engine');
      }

      const initW = this.videoEl.videoWidth || 0;
      const initH = this.videoEl.videoHeight || 0;
      if (initW <= 0 || initH <= 0) {
        this._handleProtected('Video dimensions unavailable');
        return;
      }

      try {
        this._initLumaSampler();
        this._initWebGL();
        this._allocateFrameTargets(initW, initH);
        this.mountCanvas();
        this.syncLayout();
      } catch (err) {
        const cb = this.callbacks.onError;
        this.destroy();
        if (cb) cb(err);
        return;
      }

      this._running = true;
      this._lastRafMs = 0;
      this._lastTelemetryMs = 0;
      this._pushEngineConfig();

      this._scheduleRvfc();
      this._rafId = requestAnimationFrame(this._onRaf);
    }

    updateConfig(nextSettings) {
      if (nextSettings && typeof nextSettings === 'object') {
        const protocol = global.WebToolProtocol;
        this.settings = protocol && typeof protocol.sanitizeSettings === 'function'
          ? protocol.sanitizeSettings(nextSettings)
          : { ...this.settings, ...nextSettings };
      }

      const preset = PRESET_DEFAULTS[this.settings.preset] || PRESET_DEFAULTS.balanced;
      this._lastSearchRadius = preset.searchRadius;
      this._lastBilateralPasses = preset.bilateralPasses;

      if (!this._destroyed) {
        this._pushEngineConfig();
      }
    }

    setCompare(enabled, splitPos) {
      this.compareEnabled = Boolean(enabled);
      if (typeof splitPos === 'number' && Number.isFinite(splitPos)) {
        this.compareSplitPos = clamp(splitPos, 0.0, 1.0);
      }
    }

    getRenderedRect() {
      return this.lastRenderedRect;
    }

    isRunning() {
      return this._running && !this._destroyed;
    }

    _pushEngineConfig() {
      if (!this.engine || this._destroyed) return;
      this.engine.configure({
        enabled: this.settings.enabled,
        mode: this.settings.mode,
        preset: this.settings.preset,
        motionStrength: this.settings.motionStrength,
        sceneCutSensitivity: this.settings.sceneCutSensitivity,
        sharpness: this.settings.sharpness,
        displayHz: this.displayHz,
      });
    }

    _initLumaSampler() {
      if (this.lumaCanvas && this.lumaCtx) return;
      const canvas = document.createElement('canvas');
      canvas.width = LUMA_GRID_W;
      canvas.height = LUMA_GRID_H;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      this.lumaCanvas = canvas;
      this.lumaCtx = ctx;
    }

    _initWebGL() {
      const canvas = document.createElement('canvas');
      canvas.className = 'webtool-overlay-canvas';
      canvas.setAttribute('aria-hidden', 'true');
      canvas.style.pointerEvents = 'none';
      canvas.style.display = 'block';
      canvas.style.margin = '0';
      canvas.style.padding = '0';
      canvas.style.border = '0';
      canvas.style.background = 'transparent';
      canvas.style.opacity = '0';
      canvas.style.boxSizing = 'border-box';
      canvas.width = 2;
      canvas.height = 2;

      const gl = canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        powerPreference: 'high-performance',
      });
      if (!gl) {
        throw new Error('WebGL2 is unavailable in this browser or context');
      }

      canvas.addEventListener('webglcontextlost', this._onContextLost, false);
      this.canvas = canvas;
      this.gl = gl;

      const vertSrc = this.engine.getShaderSource(0);
      const lumaSrc = this.engine.getShaderSource(1);
      const flowSrc = this.engine.getShaderSource(2);
      const smoothSrc = this.engine.getShaderSource(3);
      const synthSrc = this.engine.getShaderSource(4);

      if (!vertSrc || !lumaSrc || !flowSrc || !smoothSrc || !synthSrc) {
        throw new Error('WASM engine returned empty GLSL shader source');
      }

      this.programs = {};
      this.programs.luma = createProgram(gl, vertSrc, lumaSrc, 'luma-pyramid', [
        'uSource',
        'uTexelSize',
      ]);
      this.programs.flow = createProgram(gl, vertSrc, flowSrc, 'optical-flow', [
        'uLumaPrev',
        'uLumaCurr',
        'uTexelSize',
        'uSearchRadius',
        'uMaxFlow',
      ]);
      this.programs.smooth = createProgram(gl, vertSrc, smoothSrc, 'flow-smooth', [
        'uFlow',
        'uLumaCurr',
        'uTexelSize',
      ]);
      this.programs.synth = createProgram(gl, vertSrc, synthSrc, 'synthesize', [
        'uPrevFrame',
        'uCurrFrame',
        'uFlow',
        'uTexelSize',
        'uAlpha',
        'uFlowScale',
        'uMaxFlow',
        'uOcclusionBias',
        'uSharpen',
        'uSplitEnabled',
        'uSplitPos',
      ]);

      const vao = gl.createVertexArray();
      const vbo = gl.createBuffer();
      if (!vao || !vbo) {
        if (vao) gl.deleteVertexArray(vao);
        if (vbo) gl.deleteBuffer(vbo);
        throw new Error('Failed to create fullscreen quad VAO/VBO');
      }

      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      // 4-vertex strip forming 2 fullscreen triangles covering [-1, 1]^2
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
        gl.STATIC_DRAW
      );

      const posLoc = this.programs.luma.posLoc;
      gl.enableVertexAttribArray(posLoc);
      gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

      // Ensure every program binds aPos to the same vertex attribute slot if drivers differ.
      const progKeys = ['flow', 'smooth', 'synth'];
      for (let i = 0; i < progKeys.length; i++) {
        const loc = this.programs[progKeys[i]].posLoc;
        if (loc !== posLoc) {
          gl.enableVertexAttribArray(loc);
          gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
        }
      }

      gl.bindVertexArray(null);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      this.vao = vao;
      this.vbo = vbo;

      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      gl.disable(gl.SCISSOR_TEST);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    }

    _deleteFrameTargets() {
      const gl = this.gl;
      if (!gl || gl.isContextLost()) {
        this.prevTex = null;
        this.currTex = null;
        this.lumaPrev = null;
        this.lumaCurr = null;
        this.flowRaw = null;
        this.flowSmooth = null;
        this.activeFlowTex = null;
        return;
      }

      const textures = [this.prevTex, this.currTex];
      for (let i = 0; i < textures.length; i++) {
        if (textures[i]) gl.deleteTexture(textures[i]);
      }

      const targets = [this.lumaPrev, this.lumaCurr, this.flowRaw, this.flowSmooth];
      for (let i = 0; i < targets.length; i++) {
        const rt = targets[i];
        if (!rt) continue;
        if (rt.fbo) gl.deleteFramebuffer(rt.fbo);
        if (rt.tex) gl.deleteTexture(rt.tex);
      }

      this.prevTex = null;
      this.currTex = null;
      this.lumaPrev = null;
      this.lumaCurr = null;
      this.flowRaw = null;
      this.flowSmooth = null;
      this.activeFlowTex = null;
    }

    _allocateFrameTargets(videoW, videoH) {
      const gl = this.gl;
      const geometry = getGeometry();
      const flowDims = geometry.computeFlowDimensions(videoW, videoH, MAX_FLOW_WIDTH);

      this._deleteFrameTargets();

      this.videoWidth = videoW;
      this.videoHeight = videoH;
      this.flowWidth = flowDims.width;
      this.flowHeight = flowDims.height;

      this.prevTex = createTexture2D(gl, videoW, videoH);
      this.currTex = createTexture2D(gl, videoW, videoH);
      this.lumaPrev = createRenderTarget(gl, this.flowWidth, this.flowHeight, 'luma-prev');
      this.lumaCurr = createRenderTarget(gl, this.flowWidth, this.flowHeight, 'luma-curr');
      this.flowRaw = createRenderTarget(gl, this.flowWidth, this.flowHeight, 'flow-raw');
      this.flowSmooth = createRenderTarget(gl, this.flowWidth, this.flowHeight, 'flow-smooth');
      this.activeFlowTex = this.flowRaw.tex;

      this._frameCount = 0;
      this._hasValidFlow = false;
      this._hasRenderedFrame = false;
      this._setCanvasOpacity('0');
    }

    _setCanvasOpacity(val) {
      if (this.canvas && this._pendingCanvasOpacity !== val) {
        this._pendingCanvasOpacity = val;
        this.canvas.style.opacity = val;
      }
    }

    _shouldUseSiblingMount(parent, videoRect, objectFit) {
      if (!parent || parent === document.body || parent === document.documentElement) {
        return false;
      }
      const pStyle = getComputedStyle(parent);
      if (!pStyle || pStyle.position === 'static') {
        return false;
      }
      if (objectFit !== 'cover' && (pStyle.overflow === 'hidden' || pStyle.overflow === 'clip')) {
        const pRect = parent.getBoundingClientRect();
        if (
          pRect.width > 0 &&
          pRect.height > 0 &&
          (videoRect.left < pRect.left - 4 ||
            videoRect.top < pRect.top - 4 ||
            videoRect.right > pRect.right + 4 ||
            videoRect.bottom > pRect.bottom + 4)
        ) {
          return false;
        }
      }
      return true;
    }

    _suspendForNativeFullscreen() {
      if (!this._suspendedForVideoFullscreen) {
        this._suspendedForVideoFullscreen = true;
        this._frameCount = 0;
        this._hasValidFlow = false;
        this._hasRenderedFrame = false;
        this._setCanvasOpacity('0');
        if (this.engine && typeof this.engine.reset === 'function') {
          this.engine.reset();
        }
      }
      this.lastRenderedRect = null;
    }

    mountCanvas() {
      if (!this.canvas || !this.videoEl) return;

      if (isNativeVideoFullscreen()) {
        this._suspendForNativeFullscreen();
        const safeHost = getSafeFullscreenHost();
        if (safeHost && this.canvas.parentElement !== safeHost) {
          safeHost.appendChild(this.canvas);
        }
        this.canvas.style.position = 'fixed';
        this.canvas.style.zIndex = '2147483640';
        this.mountMode = 'fixed';
        return;
      }

      const parent = this.videoEl.parentElement;
      const videoRect = this.videoEl.getBoundingClientRect();
      const vStyle = getComputedStyle(this.videoEl);
      const objectFit = (vStyle && vStyle.objectFit) || 'contain';

      if (this._shouldUseSiblingMount(parent, videoRect, objectFit)) {
        if (this.canvas.parentElement !== parent || this.canvas.previousSibling !== this.videoEl) {
          parent.insertBefore(this.canvas, this.videoEl.nextSibling);
        }
        this.canvas.style.position = 'absolute';
        const videoZ = vStyle && vStyle.zIndex && vStyle.zIndex !== 'auto' ? vStyle.zIndex : '0';
        this.canvas.style.zIndex = videoZ;
        this.mountMode = 'sibling';
      } else {
        const host = getSafeFullscreenHost();
        if (host && this.canvas.parentElement !== host) {
          host.appendChild(this.canvas);
        }
        this.canvas.style.position = 'fixed';
        this.canvas.style.zIndex = '2147483640';
        this.mountMode = 'fixed';
      }
    }

    syncLayout() {
      if (!this.canvas || !this.videoEl || this._destroyed) return null;

      if (isNativeVideoFullscreen()) {
        this._suspendForNativeFullscreen();
        return null;
      }
      if (this._suspendedForVideoFullscreen) {
        this._suspendedForVideoFullscreen = false;
      }

      const curW = this.videoEl.videoWidth || 0;
      const curH = this.videoEl.videoHeight || 0;
      if (curW > 0 && curH > 0 && (curW !== this.videoWidth || curH !== this.videoHeight)) {
        try {
          this._allocateFrameTargets(curW, curH);
          this.engine.reset();
        } catch (err) {
          const cb = this.callbacks.onError;
          this.destroy();
          if (cb) cb(err);
          return null;
        }
      }

      const videoRect = this.videoEl.getBoundingClientRect();
      const vStyle = getComputedStyle(this.videoEl);
      const objectFit = (vStyle && vStyle.objectFit) || 'contain';
      const geometry = getGeometry();
      const rendered = geometry.computeRenderedVideoRect(
        videoRect,
        this.videoWidth,
        this.videoHeight,
        objectFit
      );

      if (!rendered) {
        this.lastRenderedRect = null;
        this._setCanvasOpacity('0');
        return null;
      }

      // Re-mount cleanly if fullscreen host or parent positioning changed.
      const parent = this.videoEl.parentElement;
      const desiredMode = this._shouldUseSiblingMount(parent, videoRect, objectFit) ? 'sibling' : 'fixed';
      const desiredFixedHost = getSafeFullscreenHost();
      if (
        desiredMode !== this.mountMode ||
        (desiredMode === 'sibling' && this.canvas.parentElement !== parent) ||
        (desiredMode === 'fixed' && this.canvas.parentElement !== desiredFixedHost)
      ) {
        this.mountCanvas();
      }

      if (this.mountMode === 'sibling' && parent) {
        const parentRect = parent.getBoundingClientRect();
        const originLeft = parentRect.left + (parent.clientLeft || 0);
        const originTop = parentRect.top + (parent.clientTop || 0);
        this.canvas.style.left = `${rendered.left - originLeft}px`;
        this.canvas.style.top = `${rendered.top - originTop}px`;
      } else {
        this.canvas.style.left = `${rendered.left}px`;
        this.canvas.style.top = `${rendered.top}px`;
      }

      this.canvas.style.width = `${rendered.width}px`;
      this.canvas.style.height = `${rendered.height}px`;

      // Clip overflow identically to CSS object-fit: cover / none.
      const clipTop = Math.max(0, videoRect.top - rendered.top);
      const clipLeft = Math.max(0, videoRect.left - rendered.left);
      const clipBottom = Math.max(0, (rendered.top + rendered.height) - videoRect.bottom);
      const clipRight = Math.max(0, (rendered.left + rendered.width) - videoRect.right);
      if (clipTop > 0.5 || clipLeft > 0.5 || clipBottom > 0.5 || clipRight > 0.5) {
        this.canvas.style.clipPath = `inset(${clipTop}px ${clipRight}px ${clipBottom}px ${clipLeft}px)`;
      } else {
        this.canvas.style.clipPath = 'none';
      }

      const dpr = Math.max(1, global.devicePixelRatio || 1);
      const targetW = Math.max(1, Math.min(this.videoWidth, Math.round(rendered.width * dpr)));
      const targetH = Math.max(1, Math.min(this.videoHeight, Math.round(rendered.height * dpr)));
      if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
        this.canvas.width = targetW;
        this.canvas.height = targetH;
      }

      this.lastRenderedRect = rendered;
      return rendered;
    }

    _sampleLumaGrid() {
      if (!this.lumaCtx || !this.videoEl) return null;
      try {
        this.lumaCtx.drawImage(this.videoEl, 0, 0, LUMA_GRID_W, LUMA_GRID_H);
        const imageData = this.lumaCtx.getImageData(0, 0, LUMA_GRID_W, LUMA_GRID_H);
        const data = imageData.data;
        const out = this.lumaBuffer;
        for (let i = 0, p = 0; i < LUMA_BYTE_LEN; i++, p += 4) {
          out[i] = Math.round(0.2126 * data[p] + 0.7152 * data[p + 1] + 0.0722 * data[p + 2]);
        }
        return out;
      } catch (err) {
        if (isSecurityError(err)) {
          this._handleProtected('CORS or DRM protected video');
          return undefined;
        }
        return null;
      }
    }

    _processVideoFrame(mediaTimeMs, nowMs) {
      if (!this._running || this._destroyed || !this.gl || this.gl.isContextLost()) return;
      if (isNativeVideoFullscreen()) {
        this._suspendForNativeFullscreen();
        return;
      }
      if (this._suspendedForVideoFullscreen) {
        this._suspendedForVideoFullscreen = false;
      }

      const curW = this.videoEl.videoWidth || 0;
      const curH = this.videoEl.videoHeight || 0;
      if (curW <= 0 || curH <= 0) {
        this._handleProtected('Video stream unavailable or protected');
        return;
      }

      // Reset temporal state cleanly across backward scrubs or large forward seeks.
      if (
        this._lastMediaTimeMs >= 0 &&
        (mediaTimeMs < this._lastMediaTimeMs - 100 || mediaTimeMs - this._lastMediaTimeMs > 2000)
      ) {
        this._frameCount = 0;
        this._hasValidFlow = false;
        this._hasRenderedFrame = false;
        this._setCanvasOpacity('0');
        this.engine.reset();
      }
      this._lastMediaTimeMs = mediaTimeMs;

      // Reallocate GPU textures/FBOs cleanly on ABR resolution switches (e.g., 720p -> 1080p).
      if (curW !== this.videoWidth || curH !== this.videoHeight) {
        try {
          this._allocateFrameTargets(curW, curH);
          this.syncLayout();
          this.engine.reset();
        } catch (err) {
          const cb = this.callbacks.onError;
          this.destroy();
          if (cb) cb(err);
          return;
        }
      }

      const lumaGrid = this._sampleLumaGrid();
      if (lumaGrid === undefined) {
        // SecurityError triggered _handleProtected and destroyed renderer.
        return;
      }

      const isSceneCut = this.engine.onVideoFrame(mediaTimeMs, nowMs, lumaGrid);

      const gl = this.gl;
      // Rotate previous/current frame textures and luma targets so luma runs once per video frame.
      const tmpTex = this.prevTex;
      this.prevTex = this.currTex;
      this.currTex = tmpTex;

      const tmpLuma = this.lumaPrev;
      this.lumaPrev = this.lumaCurr;
      this.lumaCurr = tmpLuma;

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.currTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      try {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.videoEl);
      } catch (err) {
        if (isSecurityError(err)) {
          this._handleProtected('CORS or DRM protected video');
          return;
        }
        const cb = this.callbacks.onError;
        this.destroy();
        if (cb) cb(err);
        return;
      }

      gl.bindVertexArray(this.vao);

      // Pass 1: Rec.709 luma + central gradient pyramid for current frame.
      const pLuma = this.programs.luma;
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.lumaCurr.fbo);
      gl.viewport(0, 0, this.flowWidth, this.flowHeight);
      gl.useProgram(pLuma.program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.currTex);
      gl.uniform1i(pLuma.uniforms.uSource, 0);
      gl.uniform2f(pLuma.uniforms.uTexelSize, 1 / this.videoWidth, 1 / this.videoHeight);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      this._frameCount += 1;

      if (isSceneCut) {
        this._hasValidFlow = false;
      } else if (this._frameCount >= 2) {
        const searchRadius = this._lastSearchRadius;
        const bilateralPasses = this._lastBilateralPasses;
        const flowMaxPixels = searchRadius * 2.0 + 2.0;

        // Pass 2: Coarse-to-fine symmetric optical flow with endpoint-anchored FB confidence.
        const pFlow = this.programs.flow;
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.flowRaw.fbo);
        gl.viewport(0, 0, this.flowWidth, this.flowHeight);
        gl.useProgram(pFlow.program);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.lumaPrev.tex);
        gl.uniform1i(pFlow.uniforms.uLumaPrev, 0);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.lumaCurr.tex);
        gl.uniform1i(pFlow.uniforms.uLumaCurr, 1);
        gl.uniform2f(pFlow.uniforms.uTexelSize, 1 / this.flowWidth, 1 / this.flowHeight);
        gl.uniform1f(pFlow.uniforms.uSearchRadius, searchRadius);
        gl.uniform1f(pFlow.uniforms.uMaxFlow, flowMaxPixels);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        // Pass 3: Edge-preserving bilateral flow smoothing ping-pong.
        let srcRT = this.flowRaw;
        let dstRT = this.flowSmooth;
        const pSmooth = this.programs.smooth;
        if (bilateralPasses > 0) {
          gl.useProgram(pSmooth.program);
          gl.uniform2f(pSmooth.uniforms.uTexelSize, 1 / this.flowWidth, 1 / this.flowHeight);
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, this.lumaCurr.tex);
          gl.uniform1i(pSmooth.uniforms.uLumaCurr, 1);

          for (let pass = 0; pass < bilateralPasses; pass++) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, dstRT.fbo);
            gl.viewport(0, 0, this.flowWidth, this.flowHeight);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, srcRT.tex);
            gl.uniform1i(pSmooth.uniforms.uFlow, 0);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

            const swap = srcRT;
            srcRT = dstRT;
            dstRT = swap;
          }
        }

        this.activeFlowTex = srcRT.tex;
        this._activeFlowMaxPixels = flowMaxPixels;
        this._hasValidFlow = true;
      }

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindVertexArray(null);
    }

    _scheduleRvfc() {
      if (!this._running || this._destroyed) return;
      if (this.videoEl && typeof this.videoEl.requestVideoFrameCallback === 'function') {
        this._rvfcId = this.videoEl.requestVideoFrameCallback(this._onRvfc);
      }
    }

    _onRvfc(now, metadata) {
      this._rvfcId = null;
      if (!this._running || this._destroyed) return;

      if (metadata && typeof metadata.presentedFrames === 'number') {
        if (metadata.presentedFrames === this._lastPresentedFrames) {
          this._scheduleRvfc();
          return;
        }
        this._lastPresentedFrames = metadata.presentedFrames;
      }

      const mediaTimeMs = metadata && Number.isFinite(metadata.mediaTime)
        ? metadata.mediaTime * 1000
        : (this.videoEl.currentTime || 0) * 1000;
      const nowMs = Number.isFinite(now) ? now : performance.now();

      this._processVideoFrame(mediaTimeMs, nowMs);
      this._scheduleRvfc();
    }

    _updateDisplayHz(nowMs) {
      if (this._lastRafMs > 0) {
        const dt = nowMs - this._lastRafMs;
        if (dt >= MIN_RAF_DELTA_MS && dt <= MAX_RAF_DELTA_MS) {
          this._avgRafDeltaMs = this._avgRafDeltaMs === 0
            ? dt
            : (this._avgRafDeltaMs * 0.85 + dt * 0.15);
          this._rafSampleCount += 1;
          if (this._rafSampleCount >= DISPLAY_HZ_SAMPLE_THRESHOLD) {
            const snapped = snapRefreshRate(1000 / this._avgRafDeltaMs);
            if (snapped > 0 && snapped !== this.displayHz) {
              this.displayHz = snapped;
              this._pushEngineConfig();
            }
          }
        }
      }
      this._lastRafMs = nowMs;
    }

    _onRaf(nowMs) {
      this._rafId = null;
      if (!this._running || this._destroyed) return;

      const ts = Number.isFinite(nowMs) ? nowMs : performance.now();
      this._updateDisplayHz(ts);

      // Fallback frame polling when requestVideoFrameCallback is unavailable.
      if (typeof this.videoEl.requestVideoFrameCallback !== 'function' && this.videoEl.readyState >= 2) {
        const mediaTimeMs = (this.videoEl.currentTime || 0) * 1000;
        if (this._lastMediaTimeMs < 0 || Math.abs(mediaTimeMs - this._lastMediaTimeMs) > 0.5) {
          this._processVideoFrame(mediaTimeMs, ts);
        }
      }

      if (!this._running || this._destroyed) return;

      if (isNativeVideoFullscreen()) {
        this._suspendForNativeFullscreen();
        if (this._running && !this._destroyed) {
          this._rafId = requestAnimationFrame(this._onRaf);
        }
        return;
      }
      if (this._suspendedForVideoFullscreen) {
        this._suspendedForVideoFullscreen = false;
        this.syncLayout();
      }

      const d = this.engine.tick(ts);
      if (d) {
        this._lastDecision = d;
        if (d.searchRadius > 0) this._lastSearchRadius = d.searchRadius;
        if (typeof d.bilateralPasses === 'number') this._lastBilateralPasses = d.bilateralPasses;

        if (d.shouldRender && this._frameCount >= 2 && this.gl && !this.gl.isContextLost()) {
          this._renderSynthesizePass(d);
        } else if (!d.shouldRender) {
          this._setCanvasOpacity('0');
        }

        if (
          typeof this.callbacks.onTelemetry === 'function' &&
          (this._lastTelemetryMs === 0 || ts - this._lastTelemetryMs >= TELEMETRY_INTERVAL_MS)
        ) {
          this._lastTelemetryMs = ts;
          this.callbacks.onTelemetry({
            status: 'active',
            sourceFps: d.sourceFps,
            targetFps: d.targetFps,
            outputFps: d.outputFps,
            frameTimeMs: d.frameTimeMs,
            displayHz: this.displayHz,
            displayCapped: d.displayCapped,
            videoWidth: this.videoWidth,
            videoHeight: this.videoHeight,
            hostname: (global.location && global.location.hostname) || '',
            pulses: Array.from(this.engine.getPulses()),
          });
        }
      }

      if (this._running && !this._destroyed) {
        this._rafId = requestAnimationFrame(this._onRaf);
      }
    }

    _renderSynthesizePass(d) {
      const gl = this.gl;
      const pSynth = this.programs.synth;
      const canInterpolate = Boolean(d.shouldInterpolate && this._hasValidFlow);
      const alpha = canInterpolate
        ? d.alpha
        : (this._hasValidFlow && !d.isSceneCut && Number.isFinite(d.alpha) ? clamp(d.alpha, 0.0, 1.0) : 1.0);
      const flowScale = canInterpolate ? d.flowScale : 0.0;
      const scaledMaxFlow = this._activeFlowMaxPixels * (this.videoWidth / this.flowWidth);

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.bindVertexArray(this.vao);
      gl.useProgram(pSynth.program);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.prevTex);
      gl.uniform1i(pSynth.uniforms.uPrevFrame, 0);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.currTex);
      gl.uniform1i(pSynth.uniforms.uCurrFrame, 1);

      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.activeFlowTex || this.flowRaw.tex);
      gl.uniform1i(pSynth.uniforms.uFlow, 2);

      gl.uniform2f(pSynth.uniforms.uTexelSize, 1 / this.videoWidth, 1 / this.videoHeight);
      gl.uniform1f(pSynth.uniforms.uAlpha, alpha);
      gl.uniform1f(pSynth.uniforms.uFlowScale, flowScale);
      gl.uniform1f(pSynth.uniforms.uMaxFlow, scaledMaxFlow);
      gl.uniform1f(pSynth.uniforms.uOcclusionBias, d.occlusionBias);
      gl.uniform1f(pSynth.uniforms.uSharpen, d.sharpenAmount);
      gl.uniform1f(pSynth.uniforms.uSplitEnabled, this.compareEnabled ? 1.0 : 0.0);
      gl.uniform1f(pSynth.uniforms.uSplitPos, this.compareSplitPos);

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.bindVertexArray(null);

      if (!this._hasRenderedFrame) {
        this._hasRenderedFrame = true;
        this._setCanvasOpacity('1');
      }
    }

    _handleProtected(reason) {
      if (this._destroyed) return;
      const cb = this.callbacks.onProtected;
      this.destroy();
      if (typeof cb === 'function') {
        cb(reason || 'CORS or DRM protected video');
      }
    }

    _onContextLost(event) {
      if (event && typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
      const cb = this.callbacks.onError;
      this.destroy();
      if (typeof cb === 'function') {
        cb(new Error('WebGL2 context lost'));
      }
    }

    destroy() {
      if (this._destroyed) return;
      this._destroyed = true;
      this._running = false;

      if (this._rafId !== null) {
        cancelAnimationFrame(this._rafId);
        this._rafId = null;
      }
      if (
        this._rvfcId !== null &&
        this.videoEl &&
        typeof this.videoEl.cancelVideoFrameCallback === 'function'
      ) {
        try {
          this.videoEl.cancelVideoFrameCallback(this._rvfcId);
        } catch {
          // Ignore if video detached mid-teardown.
        }
      }
      this._rvfcId = null;

      if (this.canvas) {
        this.canvas.removeEventListener('webglcontextlost', this._onContextLost, false);
      }

      const gl = this.gl;
      if (gl && !gl.isContextLost()) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.bindVertexArray(null);
        gl.useProgram(null);
      }

      this._deleteFrameTargets();

      if (gl && !gl.isContextLost()) {
        if (this.vbo) gl.deleteBuffer(this.vbo);
        if (this.vao) gl.deleteVertexArray(this.vao);
        if (this.programs) {
          const keys = Object.keys(this.programs);
          for (let i = 0; i < keys.length; i++) {
            const entry = this.programs[keys[i]];
            if (entry && entry.program) gl.deleteProgram(entry.program);
          }
        }
        const loseCtx = gl.getExtension('WEBGL_lose_context');
        if (loseCtx && typeof loseCtx.loseContext === 'function') {
          loseCtx.loseContext();
        }
      }

      this.vbo = null;
      this.vao = null;
      this.programs = null;

      if (this.canvas && this.canvas.parentElement) {
        this.canvas.parentElement.removeChild(this.canvas);
      }

      if (this.engine && typeof this.engine.reset === 'function') {
        this.engine.reset();
      }

      this.canvas = null;
      this.gl = null;
      this.lumaCanvas = null;
      this.lumaCtx = null;
      this.lastRenderedRect = null;
    }
  }

  global.WebToolRenderer = WebToolRenderer;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = WebToolRenderer;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
