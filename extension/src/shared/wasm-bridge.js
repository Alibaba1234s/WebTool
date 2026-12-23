(function (global) {
  'use strict';

  const LUMA_CAPACITY = 144;
  const PULSE_CAPACITY = 64;
  const DECISION_BYTE_LENGTH = 64;

  const FALLBACK_MODES = Object.freeze({
    auto2x: 0,
    force60: 1,
    force120: 2,
  });

  const FALLBACK_PRESETS = Object.freeze({
    flow: 0,
    balanced: 1,
    crisp: 2,
  });

  const REQUIRED_EXPORTS = [
    'memory',
    'engine_new',
    'engine_free',
    'engine_alloc',
    'engine_dealloc',
    'engine_configure',
    'engine_reset',
    'engine_on_video_frame',
    'engine_tick',
    'engine_get_shader_ptr',
    'engine_get_shader_len',
    'engine_get_pulses',
  ];

  function resolveId(value, map, fallback) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value >>> 0;
    }
    if (typeof value === 'string' && Object.prototype.hasOwnProperty.call(map, value)) {
      return map[value];
    }
    return fallback;
  }

  function sanitizeFloat(value, fallback, minValue) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return fallback;
    }
    if (minValue !== undefined && value <= minValue) {
      return fallback;
    }
    return value;
  }

  async function resolveWasmBytes(wasmSource) {
    if (typeof wasmSource === 'string') {
      const response = await fetch(wasmSource);
      if (!response.ok) {
        throw new Error(`Failed to fetch WebTool WASM (${response.status})`);
      }
      return response.arrayBuffer();
    }
    if (wasmSource instanceof ArrayBuffer) {
      return wasmSource;
    }
    if (ArrayBuffer.isView(wasmSource)) {
      // Slice to avoid exposing unrelated bytes when backed by a shared pool (e.g., Node Buffer).
      return wasmSource.buffer.slice(
        wasmSource.byteOffset,
        wasmSource.byteOffset + wasmSource.byteLength
      );
    }
    throw new TypeError('wasmSource must be a URL string, ArrayBuffer, or TypedArray');
  }

  /**
   * Instantiates the Rust/WASM motion-pacing engine from a URL or raw bytes.
   * Always fetches via arrayBuffer() rather than instantiateStreaming() for MV3 compatibility.
   */
  async function loadWebToolEngine(wasmSource) {
    const bytes = await resolveWasmBytes(wasmSource);
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const exports = instance && instance.exports;

    if (!exports) {
      throw new Error('WebTool WASM instance exposed no exports');
    }
    for (const name of REQUIRED_EXPORTS) {
      if (!(name in exports)) {
        throw new Error(`WebTool WASM missing required export: ${name}`);
      }
    }

    const decoder = new TextDecoder('utf-8');
    const enginePtr = exports.engine_new();
    if (!enginePtr) {
      throw new Error('Failed to allocate WebTool WASM engine');
    }

    const lumaPtr = exports.engine_alloc(LUMA_CAPACITY);
    const pulsePtr = exports.engine_alloc(PULSE_CAPACITY);
    if (!lumaPtr || !pulsePtr) {
      if (lumaPtr) exports.engine_dealloc(lumaPtr, LUMA_CAPACITY);
      if (pulsePtr) exports.engine_dealloc(pulsePtr, PULSE_CAPACITY);
      exports.engine_free(enginePtr);
      throw new Error('Failed to allocate WebTool WASM scratch buffers');
    }

    let destroyed = false;

    const handle = {
      configure(cfg) {
        if (destroyed) return;
        const c = cfg && typeof cfg === 'object' ? cfg : {};
        const protocol = global.WebToolProtocol;
        const modes = (protocol && protocol.MODES) || FALLBACK_MODES;
        const presets = (protocol && protocol.PRESETS) || FALLBACK_PRESETS;

        const enabled = c.enabled === undefined ? 1 : (c.enabled ? 1 : 0);
        const modeId = resolveId(c.mode, modes, 0);
        const presetId = resolveId(c.preset, presets, 1);
        const motionStrength = sanitizeFloat(c.motionStrength, 0.85);
        const sceneCutSensitivity = sanitizeFloat(c.sceneCutSensitivity, 0.65);
        const sharpness = sanitizeFloat(c.sharpness, 0.20);
        const displayHz = sanitizeFloat(c.displayHz, 60.0, 1.0);

        exports.engine_configure(
          enginePtr,
          enabled,
          modeId,
          presetId,
          motionStrength,
          sceneCutSensitivity,
          sharpness,
          displayHz
        );
      },

      reset() {
        if (destroyed) return;
        exports.engine_reset(enginePtr);
      },

      onVideoFrame(mediaTimeMs, nowMs, lumaUint8Array) {
        if (destroyed) return false;
        const hasLuma = lumaUint8Array && lumaUint8Array.length > 0;
        if (!hasLuma) {
          return exports.engine_on_video_frame(enginePtr, mediaTimeMs, nowMs, 0, 0) !== 0;
        }

        const copyLen = Math.min(lumaUint8Array.length, LUMA_CAPACITY);
        // Recreate view on every call so WASM memory growth never leaves a detached buffer.
        const dst = new Uint8Array(exports.memory.buffer, lumaPtr, copyLen);
        dst.set(
          copyLen === lumaUint8Array.length
            ? lumaUint8Array
            : lumaUint8Array.subarray(0, copyLen)
        );
        return exports.engine_on_video_frame(enginePtr, mediaTimeMs, nowMs, lumaPtr, copyLen) !== 0;
      },

      tick(nowMs) {
        if (destroyed) return null;
        const ptr = exports.engine_tick(enginePtr, nowMs);
        if (!ptr) return null;

        // Recreate DataView on every call to remain safe after WASM memory growth.
        const view = new DataView(exports.memory.buffer, ptr, DECISION_BYTE_LENGTH);
        return {
          shouldRender: view.getUint32(0, true) !== 0,
          shouldInterpolate: view.getUint32(4, true) !== 0,
          isSceneCut: view.getUint32(8, true) !== 0,
          displayCapped: view.getUint32(12, true) !== 0,
          alpha: view.getFloat32(16, true),
          sourceFps: view.getFloat32(20, true),
          targetFps: view.getFloat32(24, true),
          outputFps: view.getFloat32(28, true),
          frameTimeMs: view.getFloat32(32, true),
          searchRadius: view.getFloat32(36, true),
          flowScale: view.getFloat32(40, true),
          occlusionBias: view.getFloat32(44, true),
          sharpenAmount: view.getFloat32(48, true),
          bilateralPasses: view.getUint32(52, true),
          interpolatedCount: view.getUint32(56, true),
          originalCount: view.getUint32(60, true),
        };
      },

      getShaderSource(shaderId) {
        if (destroyed) return '';
        const id = shaderId >>> 0;
        const len = exports.engine_get_shader_len(id);
        const ptr = exports.engine_get_shader_ptr(id);
        if (!len || !ptr) return '';

        const bytes = new Uint8Array(exports.memory.buffer, ptr, len);
        return decoder.decode(bytes);
      },

      getPulses() {
        if (destroyed) return new Uint8Array(0);
        const count = exports.engine_get_pulses(enginePtr, pulsePtr, PULSE_CAPACITY);
        if (!count) return new Uint8Array(0);

        // Return a detached copy so callers cannot alias live WASM linear memory.
        return new Uint8Array(exports.memory.buffer, pulsePtr, count).slice();
      },

      destroy() {
        if (destroyed) return;
        destroyed = true;
        exports.engine_dealloc(lumaPtr, LUMA_CAPACITY);
        exports.engine_dealloc(pulsePtr, PULSE_CAPACITY);
        exports.engine_free(enginePtr);
      },
    };

    return handle;
  }

  const WebToolWasm = Object.freeze({
    loadWebToolEngine,
  });

  global.WebToolWasm = WebToolWasm;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = WebToolWasm;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
