#!/usr/bin/env node
/**
 * Cross-browser build & packaging pipeline for WebTool.
 * Zero external dependencies — uses only Node.js built-ins.
 *
 * Flags:
 *   --skip-rust   Skip running `cargo build` for wasm32-unknown-unknown
 *   --pack        Produce dist/WebTool-chromium.zip and dist/WebTool-firefox.xpi
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generateIcons } from './generate-icons.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT_DIR = path.join(ROOT_DIR, 'extension');
const ICON_DIR = path.join(EXT_DIR, 'assets', 'icons');
const WASM_PATH = path.join(
  ROOT_DIR,
  'target',
  'wasm32-unknown-unknown',
  'release',
  'webtool_engine.wasm'
);
const DIST_DIR = path.join(ROOT_DIR, 'dist');

const EXPECTED_ICONS = [
  'icon.svg',
  'icon-16.png',
  'icon-32.png',
  'icon-48.png',
  'icon-128.png',
];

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

function collectFiles(baseDir, currentDir = baseDir, results = []) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const absPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(baseDir, absPath, results);
    } else if (entry.isFile()) {
      const relPosix = path.relative(baseDir, absPath).split(path.sep).join('/');
      results.push({ absPath, relPosix });
    }
  }
  return results;
}

/**
 * Pure-Node deterministic ZIP archive writer (works identically for .zip and .xpi).
 */
function writeZipArchive(sourceDir, outFile) {
  const files = collectFiles(sourceDir).sort((a, b) =>
    a.relPosix < b.relPosix ? -1 : a.relPosix > b.relPosix ? 1 : 0
  );
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  // Fixed DOS timestamp: 1980-01-01 00:00:00 for deterministic builds
  const dosTime = 0x0000;
  const dosDate = 0x0021;
  const utf8Flag = 0x0800;

  for (const file of files) {
    const raw = fs.readFileSync(file.absPath);
    const nameBytes = Buffer.from(file.relPosix, 'utf8');
    const fileCrc = crc32(raw);

    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : raw;

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed to extract
    localHeader.writeUInt16LE(utf8Flag, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(fileCrc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra length

    localParts.push(localHeader, nameBytes, payload);

    // Central directory header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(utf8Flag, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(fileCrc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal file attrs
    centralHeader.writeUInt32LE(0, 38); // external file attrs
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(centralHeader, nameBytes);
    offset += localHeader.length + nameBytes.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4); // disk number
  endRecord.writeUInt16LE(0, 6); // central dir disk
  endRecord.writeUInt16LE(files.length, 8);
  endRecord.writeUInt16LE(files.length, 10);
  endRecord.writeUInt32LE(centralDir.length, 12);
  endRecord.writeUInt32LE(offset, 16);
  endRecord.writeUInt16LE(0, 20); // comment length

  fs.writeFileSync(outFile, Buffer.concat([...localParts, centralDir, endRecord]));
  return files.length;
}

function copyDirIfExists(srcDir, dstDir) {
  if (!fs.existsSync(srcDir)) return;
  fs.cpSync(srcDir, dstDir, { recursive: true });
}

function buildTarget(target) {
  const outDir = path.join(DIST_DIR, target);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(outDir, 'wasm'), { recursive: true });

  const manifestSrc = path.join(EXT_DIR, `manifest.${target}.json`);
  if (!fs.existsSync(manifestSrc)) {
    throw new Error(`Missing manifest: ${manifestSrc}`);
  }
  fs.copyFileSync(manifestSrc, path.join(outDir, 'manifest.json'));
  copyDirIfExists(path.join(EXT_DIR, 'src'), path.join(outDir, 'src'));
  copyDirIfExists(path.join(EXT_DIR, 'assets'), path.join(outDir, 'assets'));
  fs.copyFileSync(WASM_PATH, path.join(outDir, 'wasm', 'webtool_engine.wasm'));

  return outDir;
}

function main() {
  const args = new Set(process.argv.slice(2));
  const skipRust = args.has('--skip-rust');
  const shouldPack = args.has('--pack');

  if (!skipRust) {
    console.log('Building Rust WASM engine (wasm32-unknown-unknown --release)...');
    execFileSync(
      'cargo',
      ['build', '-p', 'webtool-engine', '--target', 'wasm32-unknown-unknown', '--release'],
      { cwd: ROOT_DIR, stdio: 'inherit' }
    );
  } else {
    console.log('Skipping Rust WASM build (--skip-rust).');
  }

  const missingIcon = EXPECTED_ICONS.some((name) => !fs.existsSync(path.join(ICON_DIR, name)));
  if (missingIcon) {
    console.log('Generating missing extension icons...');
    generateIcons(ICON_DIR);
  }

  if (!fs.existsSync(WASM_PATH)) {
    throw new Error(`WASM binary not found at ${WASM_PATH}`);
  }

  fs.mkdirSync(DIST_DIR, { recursive: true });

  const chromiumDir = buildTarget('chromium');
  const firefoxDir = buildTarget('firefox');
  const wasmSize = fs.statSync(WASM_PATH).size;
  console.log(`Built dist/chromium and dist/firefox (WASM: ${wasmSize} B).`);

  if (shouldPack) {
    const zipPath = path.join(DIST_DIR, 'WebTool-chromium.zip');
    const xpiPath = path.join(DIST_DIR, 'WebTool-firefox.xpi');
    const zipCount = writeZipArchive(chromiumDir, zipPath);
    const xpiCount = writeZipArchive(firefoxDir, xpiPath);
    console.log(
      `Packed WebTool-chromium.zip (${zipCount} files, ${fs.statSync(zipPath).size} B) and ` +
      `WebTool-firefox.xpi (${xpiCount} files, ${fs.statSync(xpiPath).size} B).`
    );
  }
}

main();
