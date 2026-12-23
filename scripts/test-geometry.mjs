import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const geometry = require(path.join(ROOT_DIR, 'extension', 'src', 'content', 'geometry.js'));

function assertRectClose(actual, expected, eps = 1e-6) {
  assert.ok(actual, 'expected non-null rect');
  assert.ok(Math.abs(actual.left - expected.left) < eps, `left: expected ${expected.left}, got ${actual.left}`);
  assert.ok(Math.abs(actual.top - expected.top) < eps, `top: expected ${expected.top}, got ${actual.top}`);
  assert.ok(Math.abs(actual.width - expected.width) < eps, `width: expected ${expected.width}, got ${actual.width}`);
  assert.ok(Math.abs(actual.height - expected.height) < eps, `height: expected ${expected.height}, got ${actual.height}`);
}

test('dual-loads WebToolGeometry onto globalThis', () => {
  assert.equal(globalThis.WebToolGeometry, geometry);
  assert.equal(typeof geometry.computeRenderedVideoRect, 'function');
  assert.equal(typeof geometry.computeFlowDimensions, 'function');
  assert.equal(typeof geometry.isEligibleVideo, 'function');
});

test('computeRenderedVideoRect handles contain letterboxing and pillarboxing', () => {
  // 16:9 inside 21:9 (pillarboxed)
  assertRectClose(
    geometry.computeRenderedVideoRect({ left: 0, top: 0, width: 2520, height: 1080 }, 1920, 1080, 'contain'),
    { left: 300, top: 0, width: 1920, height: 1080 }
  );

  // 16:9 inside 4:3 (letterboxed)
  assertRectClose(
    geometry.computeRenderedVideoRect({ left: 0, top: 0, width: 1200, height: 900 }, 1920, 1080, 'contain'),
    { left: 0, top: 112.5, width: 1200, height: 675 }
  );

  // 9:16 vertical inside 16:9 (pillarboxed) with non-zero container origin
  assertRectClose(
    geometry.computeRenderedVideoRect({ left: 10, top: 20, width: 1280, height: 720 }, 1080, 1920, 'contain'),
    { left: 447.5, top: 20, width: 405, height: 720 }
  );

  // Default objectFit is 'contain'
  assertRectClose(
    geometry.computeRenderedVideoRect({ width: 1200, height: 900 }, 1920, 1080),
    { left: 0, top: 112.5, width: 1200, height: 675 }
  );
});

test('computeRenderedVideoRect handles cover, fill, none, and scale-down', () => {
  // cover: 16:9 inside 4:3 overflows horizontally
  assertRectClose(
    geometry.computeRenderedVideoRect({ left: 0, top: 0, width: 1200, height: 900 }, 1920, 1080, 'cover'),
    { left: -200, top: 0, width: 1600, height: 900 }
  );

  // cover: 16:9 inside 21:9 overflows vertically
  assertRectClose(
    geometry.computeRenderedVideoRect({ left: 0, top: 0, width: 2520, height: 1080 }, 1920, 1080, 'cover'),
    { left: 0, top: -168.75, width: 2520, height: 1417.5 }
  );

  // fill stretches to exact container rect
  assertRectClose(
    geometry.computeRenderedVideoRect({ left: 12, top: 24, width: 1200, height: 900 }, 1920, 1080, 'fill'),
    { left: 12, top: 24, width: 1200, height: 900 }
  );

  // none centers intrinsic video size
  assertRectClose(
    geometry.computeRenderedVideoRect({ left: 0, top: 0, width: 1000, height: 600 }, 640, 360, 'none'),
    { left: 180, top: 120, width: 640, height: 360 }
  );

  // scale-down uses none when video fits, contain when video exceeds container
  assertRectClose(
    geometry.computeRenderedVideoRect({ left: 0, top: 0, width: 1000, height: 600 }, 640, 360, 'scale-down'),
    { left: 180, top: 120, width: 640, height: 360 }
  );
  assertRectClose(
    geometry.computeRenderedVideoRect({ left: 0, top: 0, width: 1200, height: 900 }, 1920, 1080, 'scale-down'),
    { left: 0, top: 112.5, width: 1200, height: 675 }
  );
});

test('computeRenderedVideoRect returns null for zero or invalid dimensions', () => {
  assert.equal(geometry.computeRenderedVideoRect({ left: 0, top: 0, width: 1280, height: 720 }, 0, 0, 'contain'), null);
  assert.equal(geometry.computeRenderedVideoRect({ left: 0, top: 0, width: 1280, height: 720 }, 1920, 0, 'contain'), null);
  assert.equal(geometry.computeRenderedVideoRect({ left: 0, top: 0, width: 0, height: 720 }, 1920, 1080, 'contain'), null);
  assert.equal(geometry.computeRenderedVideoRect(null, 1920, 1080, 'contain'), null);
  assert.equal(geometry.computeRenderedVideoRect({ left: 0, top: 0, width: Number.NaN, height: 720 }, 1920, 1080), null);
});

test('computeFlowDimensions preserves aspect ratio, clamps to [32, max], and returns even integers', () => {
  assert.deepEqual(geometry.computeFlowDimensions(1920, 1080, 320), { width: 320, height: 180 });
  assert.deepEqual(geometry.computeFlowDimensions(1080, 1920, 320), { width: 180, height: 320 });
  assert.deepEqual(geometry.computeFlowDimensions(240, 136, 320), { width: 240, height: 136 });
  assert.deepEqual(geometry.computeFlowDimensions(3200, 100, 320), { width: 320, height: 32 });
  assert.deepEqual(geometry.computeFlowDimensions(16, 16, 320), { width: 32, height: 32 });

  const oddCap = geometry.computeFlowDimensions(1920, 1080, 321);
  assert.equal(oddCap.width % 2, 0);
  assert.equal(oddCap.height % 2, 0);
  assert.ok(oddCap.width <= 321);
  assert.ok(oddCap.height <= 321);
});

test('isEligibleVideo accepts valid playing videos and live streams and rejects ads/loops/paused', () => {
  const validVod = {
    width: 640,
    height: 360,
    videoWidth: 1280,
    videoHeight: 720,
    paused: false,
    ended: false,
    readyState: 4,
    duration: 120,
    visible: true,
  };
  assert.equal(geometry.isEligibleVideo(validVod), true);
  assert.equal(geometry.isEligibleVideo({ ...validVod, duration: Number.POSITIVE_INFINITY }), true);
  assert.equal(geometry.isEligibleVideo({ ...validVod, width: 240, height: 135, readyState: 2 }), true);

  // Tiny ad banner
  assert.equal(geometry.isEligibleVideo({ ...validVod, width: 160, height: 90 }), false);
  // Short loop <= 3s
  assert.equal(geometry.isEligibleVideo({ ...validVod, duration: 2 }), false);
  assert.equal(geometry.isEligibleVideo({ ...validVod, duration: 3 }), false);
  assert.equal(geometry.isEligibleVideo({ ...validVod, duration: Number.NaN }), false);
  // Paused / ended / not ready / zero intrinsic dims / offscreen
  assert.equal(geometry.isEligibleVideo({ ...validVod, paused: true }), false);
  assert.equal(geometry.isEligibleVideo({ ...validVod, ended: true }), false);
  assert.equal(geometry.isEligibleVideo({ ...validVod, readyState: 1 }), false);
  assert.equal(geometry.isEligibleVideo({ ...validVod, videoWidth: 0, videoHeight: 0 }), false);
  assert.equal(geometry.isEligibleVideo({ ...validVod, visible: false }), false);
  assert.equal(geometry.isEligibleVideo(null), false);
});

test('computeGpuProfile scales flow resolution up to 640px for Ultra and scales canvas at low budgets', () => {
  const low = geometry.computeGpuProfile(0.25, 'balanced');
  assert.equal(low.maxFlowWidth, 160);
  assert.equal(low.canvasScale, 0.65);
  assert.equal(low.extraBilateralPasses, 0);

  const ultraMax = geometry.computeGpuProfile(1.0, 'ultra');
  assert.equal(ultraMax.maxFlowWidth, 640);
  assert.equal(ultraMax.canvasScale, 1.0);
  assert.equal(ultraMax.extraBilateralPasses, 1);
  assert.ok(ultraMax.searchMultiplier > 1.2);
});

test('computeCpuProfile scales telemetry interval, debounce, and FPS cap monotonically', () => {
  const eco = geometry.computeCpuProfile(0.25);
  const mid = geometry.computeCpuProfile(0.65);
  const max = geometry.computeCpuProfile(1.0);

  assert.equal(eco.maxOutputFpsCap, 60);
  assert.equal(mid.maxOutputFpsCap, 120);
  assert.equal(max.maxOutputFpsCap, 240);
  assert.ok(eco.telemetryIntervalMs > mid.telemetryIntervalMs);
  assert.ok(mid.telemetryIntervalMs > max.telemetryIntervalMs);
  assert.ok(eco.scanDebounceMs > max.scanDebounceMs);
});
