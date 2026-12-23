#!/usr/bin/env node
/**
 * Pure-Node icon generator for WebTool.
 * Produces a crisp vector SVG master plus anti-aliased RGBA PNG icons
 * (16, 32, 48, 128 px) with zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const COLORS = {
  chassis: [0x16, 0x19, 0x1d], // #16191D
  rim: [0x2f, 0x37, 0x42],     // #2F3742
  ink: [0xf2, 0xf4, 0xf7],     // #F2F4F7
  synth: [0x1f, 0xb6, 0xa6],   // #1FB6A6
  tally: [0xff, 0x5a, 0x2c],   // #FF5A2C
};

const ICON_SIZES = [16, 32, 48, 128];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);

  const crcInput = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);

  return Buffer.concat([len, typeBytes, data, crc]);
}

function encodePngRgba(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type None
    rgba.copy(raw, rowStart + 1, y * stride, y * stride + stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function sdfRoundedRect(px, py, cx, cy, halfW, halfH, r) {
  const qx = Math.abs(px - cx) - halfW + r;
  const qy = Math.abs(py - cy) - halfH + r;
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inside = Math.min(Math.max(qx, qy), 0);
  return outside + inside - r;
}

function sdfCircle(px, py, cx, cy, r) {
  return Math.hypot(px - cx, py - cy) - r;
}

function blendOver(dst, rgb, alpha) {
  const a = clamp01(alpha);
  if (a <= 0) return;
  const invA = 1 - a;
  const outA = a + dst[3] * invA;
  if (outA <= 0) return;
  dst[0] = (rgb[0] * a + dst[0] * dst[3] * invA) / outA;
  dst[1] = (rgb[1] * a + dst[1] * dst[3] * invA) / outA;
  dst[2] = (rgb[2] * a + dst[2] * dst[3] * invA) / outA;
  dst[3] = outA;
}

/**
 * Evaluates WebTool's twin-frame cinema aperture icon in normalized [0..1] coords.
 */
function sampleIcon(u, v, size) {
  const px = [0, 0, 0, 0];
  const aa = 0.85 / size;
  const smallBoost = size <= 24 ? 1.18 : 1.0;

  // Rounded-square anodized chassis
  const pad = size <= 24 ? 0.03 : 0.045;
  const half = 0.5 - pad;
  const cornerR = 0.22;
  const dChassis = sdfRoundedRect(u, v, 0.5, 0.5, half, half, cornerR);
  const chassisAlpha = 1 - smoothstep(-aa, aa, dChassis);

  if (chassisAlpha <= 0) {
    return px;
  }

  // Subtle top-to-bottom slate lighting so the chassis reads as milled hardware
  const sheen = 1.06 - 0.14 * v;
  const chassisColor = [
    Math.min(255, COLORS.chassis[0] * sheen + 2),
    Math.min(255, COLORS.chassis[1] * sheen + 2),
    Math.min(255, COLORS.chassis[2] * sheen + 3),
  ];
  blendOver(px, chassisColor, chassisAlpha);

  // Subtle anodized rim inside the chassis edge
  const rimThickness = (size <= 24 ? 0.055 : 0.034);
  const dRim = Math.abs(dChassis + rimThickness * 0.55) - rimThickness * 0.5;
  const rimAlpha = (1 - smoothstep(-aa, aa, dRim)) * chassisAlpha;
  blendOver(px, COLORS.rim, rimAlpha);

  // Overlapping twin optical aperture rings:
  // Left = original frame (#F2F4F7), Right = synthesized frame (#1FB6A6)
  const ringR = 0.212 * smallBoost;
  const ringStroke = (size <= 24 ? 0.068 : 0.056) * smallBoost;
  const cy = 0.54;
  const leftCx = 0.38;
  const rightCx = 0.62;

  // Recessed optical backing glow behind the twin rings (very subtle teal tint on right)
  const dRightFill = sdfCircle(u, v, rightCx, cy, ringR - ringStroke * 0.2);
  const rightGlow = (1 - smoothstep(-aa, aa, dRightFill)) * 0.14 * chassisAlpha;
  blendOver(px, COLORS.synth, rightGlow);

  // Left aperture ring (#F2F4F7)
  const dLeftRing = Math.abs(sdfCircle(u, v, leftCx, cy, ringR)) - ringStroke * 0.5;
  const leftRingAlpha = (1 - smoothstep(-aa, aa, dLeftRing)) * chassisAlpha;
  blendOver(px, COLORS.ink, leftRingAlpha);

  // Right aperture ring (#1FB6A6) with clean continuous cutout where it crosses the left ring
  const dRightRing = Math.abs(sdfCircle(u, v, rightCx, cy, ringR)) - ringStroke * 0.5;
  const rightRingAlpha = (1 - smoothstep(-aa, aa, dRightRing)) * chassisAlpha;
  if (size >= 32) {
    const dGap = Math.abs(sdfCircle(u, v, rightCx, cy, ringR)) - (ringStroke * 0.5 + 0.022);
    const gapAlpha = (1 - smoothstep(-aa, aa, dGap)) * leftRingAlpha * 0.96;
    blendOver(px, COLORS.chassis, gapAlpha);
  }
  blendOver(px, COLORS.synth, rightRingAlpha);

  // Tiny optical lens axis dot inside the overlapping aperture lens
  const midX = (leftCx + rightCx) * 0.5;
  const dAxisDot = sdfCircle(u, v, midX, cy, size <= 24 ? 0.042 : 0.036);
  const axisAlpha = (1 - smoothstep(-aa, aa, dAxisDot)) * chassisAlpha;
  blendOver(px, COLORS.ink, axisAlpha);

  // Crisp coral cinema tally LED in upper-right corner (#FF5A2C) with soft radial glow
  const tallyX = 0.775;
  const tallyY = 0.23;
  const tallyR = size <= 24 ? 0.095 : 0.07;
  const tallyDist = Math.hypot(u - tallyX, v - tallyY);
  if (tallyDist < tallyR * 2.1) {
    const glow = clamp01(1 - (tallyDist - tallyR) / (tallyR * 1.1));
    blendOver(px, COLORS.tally, glow * glow * 0.34 * chassisAlpha);
  }

  const dTally = tallyDist - tallyR;
  const tallyAlpha = (1 - smoothstep(-aa, aa, dTally)) * chassisAlpha;
  blendOver(px, COLORS.tally, tallyAlpha);

  return px;
}

function renderIconPng(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const samples = size <= 32 ? 4 : 3;
  const invSamples = 1 / (samples * samples);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;

      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const u = (x + (sx + 0.5) / samples) / size;
          const v = (y + (sy + 0.5) / samples) / size;
          const px = sampleIcon(u, v, size);
          // Accumulate premultiplied RGB for accurate alpha filtering
          r += px[0] * px[3];
          g += px[1] * px[3];
          b += px[2] * px[3];
          a += px[3];
        }
      }

      a *= invSamples;
      const idx = (y * size + x) * 4;
      if (a > 0) {
        const invA = invSamples / a;
        rgba[idx] = Math.round(clamp01((r * invA) / 255) * 255);
        rgba[idx + 1] = Math.round(clamp01((g * invA) / 255) * 255);
        rgba[idx + 2] = Math.round(clamp01((b * invA) / 255) * 255);
        rgba[idx + 3] = Math.round(clamp01(a) * 255);
      }
    }
  }

  return encodePngRgba(size, size, rgba);
}

function buildSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128" role="img" aria-label="WebTool icon">
  <defs>
    <linearGradient id="wt-chassis" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#1C2026"/>
      <stop offset="100%" stop-color="#14171B"/>
    </linearGradient>
    <radialGradient id="wt-tally-glow" cx="50%" cy="50%" r="50%">
      <stop offset="45%" stop-color="#FF5A2C" stop-opacity="0.34"/>
      <stop offset="100%" stop-color="#FF5A2C" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect x="6" y="6" width="116" height="116" rx="28" fill="url(#wt-chassis)" stroke="#2F3742" stroke-width="4"/>
  <circle cx="79.4" cy="69.1" r="25.6" fill="#1FB6A6" fill-opacity="0.14"/>
  <circle cx="48.6" cy="69.1" r="27.1" fill="none" stroke="#F2F4F7" stroke-width="7.2"/>
  <circle cx="79.4" cy="69.1" r="27.1" fill="none" stroke="#16191D" stroke-width="12.8" opacity="0.96"/>
  <circle cx="79.4" cy="69.1" r="27.1" fill="none" stroke="#1FB6A6" stroke-width="7.2"/>
  <circle cx="64" cy="69.1" r="4.6" fill="#F2F4F7"/>
  <circle cx="99.2" cy="29.4" r="18.8" fill="url(#wt-tally-glow)"/>
  <circle cx="99.2" cy="29.4" r="9.0" fill="#FF5A2C"/>
</svg>
`;
}

export function generateIcons(outputDir) {
  fs.mkdirSync(outputDir, { recursive: true });
  const generated = [];

  const svgPath = path.join(outputDir, 'icon.svg');
  fs.writeFileSync(svgPath, buildSvg(), 'utf8');
  generated.push(svgPath);

  for (const size of ICON_SIZES) {
    const pngPath = path.join(outputDir, `icon-${size}.png`);
    const buffer = renderIconPng(size);
    fs.writeFileSync(pngPath, buffer);
    generated.push(pngPath);
  }

  return generated;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const outDir = path.resolve(scriptDir, '..', 'extension', 'assets', 'icons');
  const files = generateIcons(outDir);
  for (const f of files) {
    const stat = fs.statSync(f);
    console.log(`Generated ${path.relative(process.cwd(), f)} (${stat.size} B)`);
  }
}
