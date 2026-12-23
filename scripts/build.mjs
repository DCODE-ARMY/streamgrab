import * as esbuild from 'esbuild';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WATCH = process.argv.includes('--watch');
// A release build is for other people, so it must not contain this machine's companion token.
const RELEASE = process.argv.includes('--release');
const DIST = path.join(ROOT, RELEASE ? 'release' : 'dist');

function loadOrCreateCompanionToken() {
  const tokenPath = path.join(ROOT, 'companion', 'token.txt');
  if (fs.existsSync(tokenPath)) {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (existing.length >= 32) return existing;
  }
  ensureDir(path.dirname(tokenPath));
  const tok = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(tokenPath, tok + '\n', 'utf8');
  return tok;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function copyFile(src, dest) {
  ensureDir(path.dirname(dest));
  fs.copyFileSync(src, dest);
}

// ---------------------------------------------------------------------------
// Minimal Zero-Dependency PNG Icon Generator (Emerald/Cyan StreamGrab Badge)
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function renderIconPng(size) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  const cornerR = size * 0.22;

  for (let y = 0; y < size; y++) {
    const rowOff = y * (size * 4 + 1);
    raw[rowOff] = 0; // filter: None

    for (let x = 0; x < size; x++) {
      const px = rowOff + 1 + x * 4;
      const nx = (x + 0.5) / size;
      const ny = (y + 0.5) / size;

      // Signed distance to rounded square background
      const dx = Math.max(Math.abs(x + 0.5 - size / 2) - (size / 2 - cornerR), 0);
      const dy = Math.max(Math.abs(y + 0.5 - size / 2) - (size / 2 - cornerR), 0);
      const dist = Math.hypot(dx, dy) - cornerR;

      if (dist > 0.7) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      const bgAlpha = dist > -0.7 ? Math.max(0, Math.min(1, (0.7 - dist) / 1.4)) : 1;

      // Smooth emerald (#10b981) -> sky cyan (#0ea5e9) diagonal gradient
      const t = Math.max(0, Math.min(1, (nx + ny) * 0.5));
      let r = Math.round(16 + (14 - 16) * t);
      let g = Math.round(185 + (165 - 185) * t);
      let b = Math.round(129 + (233 - 129) * t);

      // Crisp dark-navy inner download arrow glyph
      const inStem = Math.abs(nx - 0.5) <= 0.115 && ny >= 0.21 && ny <= 0.56;
      const arrowY = ny - 0.50;
      const inHead = arrowY >= 0 && arrowY <= 0.24 && Math.abs(nx - 0.5) <= (0.27 - arrowY * 1.12);
      const inTray = ny >= 0.75 && ny <= 0.84 && nx >= 0.24 && nx <= 0.76;

      if (inStem || inHead || inTray) {
        r = 6;
        g = 18;
        b = 26;
      }

      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = Math.round(bgAlpha * 255);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 9 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function generateIcons() {
  const iconsDir = path.join(DIST, 'icons');
  ensureDir(iconsDir);
  for (const size of [16, 32, 48, 128]) {
    fs.writeFileSync(path.join(iconsDir, `icon${size}.png`), renderIconPng(size));
  }
}

function copyStaticAssets() {
  copyFile(path.join(ROOT, 'src/extension/manifest.json'), path.join(DIST, 'manifest.json'));
  copyFile(path.join(ROOT, 'src/extension/offscreen.html'), path.join(DIST, 'offscreen.html'));
  copyFile(path.join(ROOT, 'src/workers/ffmpeg-worker.js'), path.join(DIST, 'ffmpeg-worker.js'));
  copyFile(path.join(ROOT, 'src/ui/popup.html'), path.join(DIST, 'popup.html'));
  copyFile(path.join(ROOT, 'src/ui/manager.html'), path.join(DIST, 'manager.html'));
  copyFile(path.join(ROOT, 'src/ui/styles.css'), path.join(DIST, 'styles.css'));

  copyFile(path.join(ROOT, 'LICENSE'), path.join(DIST, 'LICENSE'));

  // Bundle local @ffmpeg/core UMD + WASM (zero external CDN requests)
  const ffmpegSrc = path.join(ROOT, 'node_modules/@ffmpeg/core/dist/umd');
  const ffmpegDest = path.join(DIST, 'ffmpeg');
  ensureDir(ffmpegDest);
  copyFile(path.join(ffmpegSrc, 'ffmpeg-core.js'), path.join(ffmpegDest, 'ffmpeg-core.js'));
  copyFile(path.join(ffmpegSrc, 'ffmpeg-core.wasm'), path.join(ffmpegDest, 'ffmpeg-core.wasm'));
}

async function build() {
  ensureDir(DIST);
  copyStaticAssets();
  generateIcons();

  const companionToken = RELEASE ? '' : loadOrCreateCompanionToken();
  const common = {
    bundle: true,
    sourcemap: false,
    minify: true,
    target: ['chrome116'],
    logLevel: 'info',
    define: {
      __STREAMGRAB_COMPANION_TOKEN__: JSON.stringify(companionToken),
    },
  };

  const esmEntries = [
    { in: path.join(ROOT, 'src/extension/background.js'), out: 'background' },
    { in: path.join(ROOT, 'src/extension/offscreen.js'), out: 'offscreen' },
    { in: path.join(ROOT, 'src/ui/popup.js'), out: 'popup' },
    { in: path.join(ROOT, 'src/ui/manager.js'), out: 'manager' },
  ];

  const iifeEntries = [
    { in: path.join(ROOT, 'src/extension/inject.js'), out: 'inject' },
    { in: path.join(ROOT, 'src/extension/content.js'), out: 'content' },
  ];

  if (WATCH) {
    const ctx1 = await esbuild.context({
      ...common,
      entryPoints: esmEntries,
      outdir: DIST,
      format: 'esm',
    });
    const ctx2 = await esbuild.context({
      ...common,
      entryPoints: iifeEntries,
      outdir: DIST,
      format: 'iife',
    });
    await Promise.all([ctx1.watch(), ctx2.watch()]);
    console.log('Watching StreamGrab sources...');
    return;
  }

  await esbuild.build({
    ...common,
    entryPoints: esmEntries,
    outdir: DIST,
    format: 'esm',
  });

  await esbuild.build({
    ...common,
    entryPoints: iifeEntries,
    outdir: DIST,
    format: 'iife',
  });

  console.log(`\n✓ StreamGrab built cleanly to: ${DIST}`);
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
