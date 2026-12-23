import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WASM_PATH = path.join(
  ROOT_DIR,
  'target',
  'wasm32-unknown-unknown',
  'release',
  'webtool_engine.wasm'
);

const require = createRequire(import.meta.url);
const protocol = require(path.join(ROOT_DIR, 'extension', 'src', 'shared', 'protocol.js'));
const wasmBridge = require(path.join(ROOT_DIR, 'extension', 'src', 'shared', 'wasm-bridge.js'));

function loadWasmBuffer() {
  return fs.readFileSync(WASM_PATH);
}

test('dual-loads protocol and wasm bridge onto globalThis', () => {
  assert.equal(globalThis.WebToolProtocol, protocol);
  assert.equal(globalThis.WebToolWasm, wasmBridge);
  assert.equal(protocol.VERSION, '1.2.0');
  assert.equal(protocol.STORAGE_KEY, 'webtool_settings_v1');
  assert.equal(protocol.REPO_URL, 'https://github.com/Alibaba1234s/WebTool');
  assert.equal(protocol.RELEASES_URL, 'https://github.com/Alibaba1234s/WebTool/releases/latest');
  assert.deepEqual(protocol.MODES, { auto2x: 0, force60: 1, force120: 2 });
  assert.deepEqual(protocol.PRESETS, { flow: 0, balanced: 1, crisp: 2, ultra: 3 });
  assert.deepEqual(Object.keys(protocol.MSG), [
    'GET_STATE',
    'SET_SETTINGS',
    'TOGGLE_ENABLED',
    'TOGGLE_COMPARE',
    'TAB_TELEMETRY',
    'APPLY_STATE',
    'QUERY_TAB',
  ]);
});

test('sanitizeSettings normalizes defaults, clamps numbers, and rejects invalid enums', () => {
  assert.deepEqual(protocol.sanitizeSettings(), protocol.DEFAULT_SETTINGS);
  assert.deepEqual(protocol.sanitizeSettings(null), protocol.DEFAULT_SETTINGS);
  assert.deepEqual(protocol.sanitizeSettings('invalid'), protocol.DEFAULT_SETTINGS);

  const sanitized = protocol.sanitizeSettings({
    enabled: 'yes',
    mode: 'turbo999',
    preset: 'toString',
    motionStrength: 2.5,
    sceneCutSensitivity: -0.4,
    sharpness: Number.NaN,
    gpuBudget: 5.0,
    cpuBudget: 0.05,
    showHud: 0,
  });

  assert.deepEqual(sanitized, {
    enabled: true,
    mode: 'auto2x',
    preset: 'balanced',
    motionStrength: 1,
    sceneCutSensitivity: 0,
    sharpness: 0.20,
    gpuBudget: 1,
    cpuBudget: 0.25,
    showHud: true,
  });

  const nonFinite = protocol.sanitizeSettings({
    enabled: false,
    mode: 'force120',
    preset: 'ultra',
    motionStrength: Number.POSITIVE_INFINITY,
    sceneCutSensitivity: '0.9',
    sharpness: null,
    gpuBudget: Number.NaN,
    cpuBudget: 'high',
    showHud: false,
  });

  assert.deepEqual(nonFinite, {
    enabled: false,
    mode: 'force120',
    preset: 'ultra',
    motionStrength: 0.85,
    sceneCutSensitivity: 0.65,
    sharpness: 0.20,
    gpuBudget: 0.80,
    cpuBudget: 0.65,
    showHud: false,
  });
});

test('WASM bridge runs cadence tracking, scene-cut guard, pulses, shaders, reset, and destroy', async () => {
  const raw = loadWasmBuffer();
  // Create a Uint8Array with non-zero byteOffset inside a padded ArrayBuffer to verify safe slicing.
  const padded = new ArrayBuffer(raw.byteLength + 17);
  const slicedView = new Uint8Array(padded, 17, raw.byteLength);
  slicedView.set(raw);

  const engine = await wasmBridge.loadWebToolEngine(slicedView);

  try {
    engine.configure({
      enabled: true,
      mode: 'auto2x',
      preset: 'balanced',
      motionStrength: 0.85,
      sceneCutSensitivity: 0.65,
      sharpness: 0.20,
      displayHz: 120,
    });

    const baseLuma = new Uint8Array(144).fill(40);
    let lastT = 0;

    for (let i = 0; i < 10; i++) {
      const t = i * (1000 / 30);
      lastT = t;
      const isCut = engine.onVideoFrame(t, t, baseLuma);
      assert.equal(isCut, false, `frame ${i} should not trip scene cut`);
      const dec = engine.tick(t + 16.666);
      assert.ok(dec, `tick ${i} returned decision`);
    }

    const mid = engine.tick(lastT + 16.666);
    assert.ok(mid);
    assert.equal(mid.shouldRender, true);
    assert.equal(mid.shouldInterpolate, true);
    assert.equal(mid.isSceneCut, false);
    assert.equal(mid.displayCapped, false);
    assert.equal(mid.sourceFps, 30);
    assert.equal(mid.targetFps, 60);
    assert.ok(mid.alpha > 0.4 && mid.alpha < 0.6, `expected midpoint alpha in (0.4, 0.6), got ${mid.alpha}`);
    assert.ok(mid.outputFps > 0);
    assert.ok(mid.frameTimeMs > 0);
    assert.equal(mid.searchRadius, 4);
    assert.equal(mid.bilateralPasses, 1);
    assert.ok(Math.abs(mid.flowScale - 0.85) < 1e-5);
    assert.ok(Math.abs(mid.occlusionBias - 0.30) < 1e-5);
    assert.ok(Math.abs(mid.sharpenAmount - 0.13) < 1e-5);

    // Trigger hard scene cut with inverted luma grid.
    const invertedLuma = new Uint8Array(144).fill(235);
    const cutTime = lastT + (1000 / 30);
    assert.equal(engine.onVideoFrame(cutTime, cutTime, invertedLuma), true);

    const cutDecision = engine.tick(cutTime + 16.666);
    assert.ok(cutDecision);
    assert.equal(cutDecision.shouldRender, true);
    assert.equal(cutDecision.shouldInterpolate, false);
    assert.equal(cutDecision.isSceneCut, true);
    assert.equal(cutDecision.alpha, 1.0);

    // Verify pulse strip copy is chronological and detached from WASM linear memory.
    const pulses = engine.getPulses();
    assert.ok(pulses instanceof Uint8Array);
    assert.equal(pulses.length, 12);
    assert.equal(pulses[pulses.length - 1], 3);
    pulses[pulses.length - 1] = 0;
    const pulsesAgain = engine.getPulses();
    assert.equal(pulsesAgain[pulsesAgain.length - 1], 3);

    // Verify all 6 GLSL ES 3.00 shaders (0..=5, including GPU scene-cut pass) load cleanly.
    for (let id = 0; id <= 5; id++) {
      const src = engine.getShaderSource(id);
      assert.equal(typeof src, 'string');
      assert.ok(src.startsWith('#version 300 es'), `shader ${id} must start with #version 300 es`);
      assert.ok(src.includes('void main()'), `shader ${id} must contain void main()`);
    }
    assert.equal(engine.getShaderSource(6), '');
    assert.equal(engine.getShaderSource(99), '');

    // Verify reset clears ring buffer and numeric IDs work with display-cap detection.
    engine.reset();
    assert.equal(engine.getPulses().length, 0);

    engine.configure({
      enabled: true,
      mode: 2, // force120
      preset: 0, // flow
      motionStrength: 0.9,
      sceneCutSensitivity: 0.65,
      sharpness: 0.1,
      displayHz: 60,
    });

    for (let i = 0; i < 10; i++) {
      const t = i * (1000 / 60);
      engine.onVideoFrame(t, t, baseLuma);
      engine.tick(t + 8.333);
    }
    const capped = engine.tick(9 * (1000 / 60) + 8.333);
    assert.ok(capped);
    assert.equal(capped.sourceFps, 60);
    assert.equal(capped.displayCapped, true);
    assert.ok(capped.alpha >= 0 && capped.alpha <= 1);
    assert.equal(capped.bilateralPasses, 2);
  } finally {
    // Verify destroy() is idempotent and post-destroy operations are safe no-ops.
    engine.destroy();
    engine.destroy();
    assert.equal(engine.onVideoFrame(0, 0, new Uint8Array(144)), false);
    assert.equal(engine.tick(0), null);
    assert.equal(engine.getShaderSource(0), '');
    assert.equal(engine.getPulses().length, 0);
  }
});

test('loadWebToolEngine fetches URL strings via arrayBuffer and rejects HTTP errors', async () => {
  const raw = loadWasmBuffer();
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (url) => {
    if (url === 'chrome-extension://test/wasm/webtool_engine.wasm') {
      return {
        ok: true,
        status: 200,
        async arrayBuffer() {
          return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
        },
      };
    }
    return {
      ok: false,
      status: 404,
      async arrayBuffer() {
        return new ArrayBuffer(0);
      },
    };
  };

  try {
    const engine = await wasmBridge.loadWebToolEngine('chrome-extension://test/wasm/webtool_engine.wasm');
    assert.ok(engine.getShaderSource(0).startsWith('#version 300 es'));
    engine.destroy();

    await assert.rejects(
      () => wasmBridge.loadWebToolEngine('chrome-extension://test/missing.wasm'),
      /404/
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
