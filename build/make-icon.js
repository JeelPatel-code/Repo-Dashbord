// Draws the app icon (the same blue square with four tiles as the web page) and writes build/icon.ico.
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (buf) => (buf.reduce((c, b) => crcTable[(c ^ b) & 255] ^ (c >>> 8), 0xffffffff) ^ 0xffffffff) >>> 0;
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc(body), body.length + 4);
  return out;
}

// Colour of one point on a 32 × 32 drawing, or null outside the rounded square.
function colour(x, y) {
  const r = 7;
  const dx = Math.max(r - x, x - (32 - r), 0);
  const dy = Math.max(r - y, y - (32 - r), 0);
  if (dx * dx + dy * dy > r * r) return null;
  const inTile = (v) => (v >= 9 && v < 15) || (v >= 17 && v < 23);
  const blue = [0x4f, 0x6b, 0xed];
  return inTile(x) && inTile(y) ? blue.map((c) => c + (255 - c) * 0.92) : blue;
}

function png(size) {
  const S = 4; // 4 × 4 samples per pixel for smooth edges
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let n = 0;
      const sum = [0, 0, 0];
      for (let sy = 0; sy < S; sy++) {
        for (let sx = 0; sx < S; sx++) {
          const c = colour(((px + (sx + 0.5) / S) * 32) / size, ((py + (sy + 0.5) / S) * 32) / size);
          if (!c) continue;
          n++;
          for (let i = 0; i < 3; i++) sum[i] += c[i];
        }
      }
      const at = py * (size * 4 + 1) + 1 + px * 4;
      if (n) for (let i = 0; i < 3; i++) raw[at + i] = Math.round(sum[i] / n);
      raw[at + 3] = Math.round((n * 255) / (S * S));
    }
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([8, 6, 0, 0, 0], 8); // 8 bit RGBA
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const images = sizes.map(png);
const dir = Buffer.alloc(6 + 16 * sizes.length);
dir.writeUInt16LE(1, 2);
dir.writeUInt16LE(sizes.length, 4);
let offset = dir.length;
sizes.forEach((size, i) => {
  const e = 6 + i * 16;
  dir[e] = size % 256;
  dir[e + 1] = size % 256;
  dir.writeUInt16LE(1, e + 4);
  dir.writeUInt16LE(32, e + 6);
  dir.writeUInt32LE(images[i].length, e + 8);
  dir.writeUInt32LE(offset, e + 12);
  offset += images[i].length;
});
fs.writeFileSync(path.join(__dirname, 'icon.ico'), Buffer.concat([dir, ...images]));
console.log('build/icon.ico written');
