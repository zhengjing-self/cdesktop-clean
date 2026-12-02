'use strict';

/**
 * 生成应用图标（无第三方依赖）。
 *
 * 设计：深色圆角方块 + 青色弧形仪表 + 中心点，与界面标题栏标记一致。
 * 采用 4 倍超采样后降采样，得到平滑边缘；输出 256×256 PNG 与内嵌 PNG 的 ICO。
 *
 * 用法：node scripts/generate-icon.js
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const SIZE = 256;
const SS = 4;                  // 超采样倍数
const W = SIZE * SS;

const BG_TOP = [13, 19, 28];
const BG_BOTTOM = [9, 13, 20];
const ACCENT = [56, 211, 194];
const ACCENT_DIM = [91, 157, 255];

const buffer = new Float32Array(W * W * 4);

function blend(x, y, color, alpha) {
  if (x < 0 || y < 0 || x >= W || y >= W || alpha <= 0) return;
  const i = (y * W + x) * 4;
  const a = Math.min(1, alpha);
  buffer[i] = buffer[i] * (1 - a) + color[0] * a;
  buffer[i + 1] = buffer[i + 1] * (1 - a) + color[1] * a;
  buffer[i + 2] = buffer[i + 2] * (1 - a) + color[2] * a;
  buffer[i + 3] = buffer[i + 3] * (1 - a) + 255 * a;
}

function fillBackground() {
  const radius = W * 0.22;
  for (let y = 0; y < W; y += 1) {
    const t = y / (W - 1);
    const color = [
      BG_TOP[0] + (BG_BOTTOM[0] - BG_TOP[0]) * t,
      BG_TOP[1] + (BG_BOTTOM[1] - BG_TOP[1]) * t,
      BG_TOP[2] + (BG_BOTTOM[2] - BG_TOP[2]) * t,
    ];
    for (let x = 0; x < W; x += 1) {
      // 圆角矩形有符号距离
      const dx = Math.max(Math.abs(x - W / 2) - (W / 2 - radius), 0);
      const dy = Math.max(Math.abs(y - W / 2) - (W / 2 - radius), 0);
      const dist = Math.hypot(dx, dy) - radius;
      const coverage = Math.min(1, Math.max(0, 1 - dist));
      if (coverage > 0) blend(x, y, color, coverage);
    }
  }
}

function drawRing(cx, cy, inner, outer, from, to, color, alphaInner) {
  for (let y = Math.floor(cy - outer - 2); y <= cy + outer + 2; y += 1) {
    for (let x = Math.floor(cx - outer - 2); x <= cx + outer + 2; x += 1) {
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);
      if (dist < inner - 1 || dist > outer + 1) continue;
      let angle = Math.atan2(dy, dx);
      if (angle < 0) angle += Math.PI * 2;
      let start = from;
      let end = to;
      if (end < start) end += Math.PI * 2;
      let a = angle;
      if (a < start) a += Math.PI * 2;
      if (a > end) continue;

      const edge = Math.min(dist - inner, outer - dist);
      const coverage = Math.min(1, Math.max(0, edge));
      blend(x, y, color, coverage * (alphaInner == null ? 1 : alphaInner));
    }
  }
}

function drawDisc(cx, cy, r, color) {
  for (let y = Math.floor(cy - r - 2); y <= cy + r + 2; y += 1) {
    for (let x = Math.floor(cx - r - 2); x <= cx + r + 2; x += 1) {
      const dist = Math.hypot(x - cx, y - cy);
      const coverage = Math.min(1, Math.max(0, r - dist));
      if (coverage > 0) blend(x, y, color, coverage);
    }
  }
}

fillBackground();

const cx = W / 2;
const cy = W / 2;
const deg = (d) => (d * Math.PI) / 180;

// 外弧：约 71% 行程，暗示「已占用」的刻度
const rMid = W * 0.345;
const stroke = W * 0.03;
drawRing(cx, cy, rMid - stroke, rMid + stroke, deg(-90), deg(165), ACCENT, 0.96);
// 余下弧段以低透明度提示总量
drawRing(cx, cy, rMid - stroke, rMid + stroke, deg(166), deg(270), ACCENT, 0.24);
// 圆弧端帽
drawDisc(cx + Math.cos(deg(-90)) * rMid, cy + Math.sin(deg(-90)) * rMid, stroke, ACCENT);
drawDisc(cx + Math.cos(deg(165)) * rMid, cy + Math.sin(deg(165)) * rMid, stroke, ACCENT);
// 内圈细线
drawRing(cx, cy, W * 0.205, W * 0.222, 0, Math.PI * 2, ACCENT_DIM, 0.42);
drawDisc(cx, cy, W * 0.042, ACCENT);

// 4×4 盒式降采样
const out = Buffer.alloc(SIZE * SIZE * 4);
for (let y = 0; y < SIZE; y += 1) {
  for (let x = 0; x < SIZE; x += 1) {
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 0;
    for (let sy = 0; sy < SS; sy += 1) {
      for (let sx = 0; sx < SS; sx += 1) {
        const i = ((y * SS + sy) * W + (x * SS + sx)) * 4;
        r += buffer[i];
        g += buffer[i + 1];
        b += buffer[i + 2];
        a += buffer[i + 3];
      }
    }
    const n = SS * SS;
    const o = (y * SIZE + x) * 4;
    out[o] = Math.round(r / n);
    out[o + 1] = Math.round(g / n);
    out[o + 2] = Math.round(b / n);
    out[o + 3] = Math.round(a / n);
  }
}

/* ── PNG 编码 ───────────────────────────────────────────── */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crc]);
}

function encodePng(rgba, width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;    // bit depth
  ihdr[9] = 6;    // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** ICO 容器：单个 256×256 PNG 条目，Windows Vista 及以上支持。 */
function encodeIco(png) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);

  const entry = Buffer.alloc(16);
  entry[0] = 0;         // 256 以 0 表示
  entry[1] = 0;
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt16LE(1, 4);
  entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(png.length, 8);
  entry.writeUInt32LE(22, 12);

  return Buffer.concat([header, entry, png]);
}

const png = encodePng(out, SIZE, SIZE);
const buildDir = path.join(__dirname, '..', 'build');
fs.mkdirSync(buildDir, { recursive: true });
fs.writeFileSync(path.join(buildDir, 'icon.png'), png);
fs.writeFileSync(path.join(buildDir, 'icon.ico'), encodeIco(png));
console.log('icon.png', png.length, 'bytes; icon.ico', encodeIco(png).length, 'bytes');
