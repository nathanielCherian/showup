// Generates the PWA icons (plain PNGs, no dependencies). Run: npm run icons
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'icons');
fs.mkdirSync(out, { recursive: true });

const BG = [31, 95, 74], LIME = [215, 242, 92], CREAM = [244, 241, 234];
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const cover = (d, r) => Math.min(1, Math.max(0, r - d + 0.5)); // antialiased disc coverage

function png(size, { scale = 1, rounded = false } = {}) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  const c = size / 2, r = size * 0.2 * scale, off = size * 0.115 * scale, corner = size * 0.22;
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const px = x + 0.5, py = y + 0.5;
      // two overlapping rings = two people showing up together
      const a = cover(Math.hypot(px - (c - off), py - c), r);
      const b = cover(Math.hypot(px - (c + off), py - c), r);
      let col = mix(BG, CREAM, a);
      col = mix(col, LIME, b);
      col = mix(col, BG, Math.min(a, b) * 0.85);
      let alpha = 255;
      if (rounded) {
        const dx = Math.max(0, Math.abs(px - c) - (c - corner)), dy = Math.max(0, Math.abs(py - c) - (c - corner));
        alpha = Math.round(255 * cover(Math.hypot(dx, dy), corner));
      }
      const i = y * (size * 4 + 1) + 1 + x * 4;
      raw[i] = col[0]; raw[i + 1] = col[1]; raw[i + 2] = col[2]; raw[i + 3] = alpha;
    }
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

fs.writeFileSync(path.join(out, 'icon-192.png'), png(192, { rounded: true }));
fs.writeFileSync(path.join(out, 'icon-512.png'), png(512, { rounded: true }));
fs.writeFileSync(path.join(out, 'maskable-512.png'), png(512, { scale: 0.78 }));
fs.writeFileSync(path.join(out, 'apple-touch-icon.png'), png(180));
fs.writeFileSync(path.join(out, 'badge-96.png'), png(96, { rounded: true }));
console.log('icons written to', out);
