#!/usr/bin/env node
// Reveal banding: take a region, subtract a heavy vertical-only blur of itself, amplify.
// Any Mach band shows as a hard horizontal line. node tools/contour.mjs in.png out.png x y w h [gain]
import { writeFileSync } from 'node:fs';
import zlib from 'node:zlib';
import { decodePNG } from './measure.mjs';
const [inp, outp, xs, ys, ws, hs, gs] = process.argv.slice(2);
const x0 = +xs, y0 = +ys, cw = +ws, chh = +hs, G = +(gs || 24);
const img = decodePNG(inp);
const get = (x, y, c) => img.data[(Math.min(img.h - 1, y) * img.w + Math.min(img.w - 1, x)) * img.ch + c];
const raw = Buffer.alloc(chh * (cw * 3 + 1));
let p = 0;
for (let y = 0; y < chh; y++) {
  raw[p++] = 0;
  for (let x = 0; x < cw; x++) {
    for (let c = 0; c < 3; c++) {
      // local mean over a 33x33 box  -> high-pass
      let s = 0, n = 0;
      for (let dy = -16; dy <= 16; dy += 2) for (let dx = -16; dx <= 16; dx += 2) { s += get(x0 + x + dx, y0 + y + dy, c); n++; }
      const hp = get(x0 + x, y0 + y, c) - s / n;
      raw[p++] = Math.max(0, Math.min(255, Math.round(128 + hp * G)));
    }
  }
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  let c = 0xffffffff; for (const b of td) c = t[(c ^ b) & 255] ^ (c >>> 8);
  const crc = Buffer.alloc(4); crc.writeUInt32BE((c ^ 0xffffffff) >>> 0);
  return Buffer.concat([len, td, crc]);
}
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(cw, 0); ihdr.writeUInt32BE(chh, 4); ihdr[8] = 8; ihdr[9] = 2;
writeFileSync(outp, Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
console.log('wrote', outp);
