#!/usr/bin/env node
// node tools/crop.mjs in.png out.png x y w h [scale]
import { writeFileSync } from 'node:fs';
import zlib from 'node:zlib';
import { decodePNG } from './measure.mjs';

const [inp, outp, xs, ys, ws, hs, ss] = process.argv.slice(2);
const x0 = +xs, y0 = +ys, cw = +ws, chh = +hs, S = +(ss || 1);
const img = decodePNG(inp);
const ow = cw * S, oh = chh * S;
const raw = Buffer.alloc(oh * (ow * 3 + 1));
let p = 0;
for (let y = 0; y < oh; y++) {
  raw[p++] = 0;
  const sy = Math.min(img.h - 1, y0 + Math.floor(y / S));
  for (let x = 0; x < ow; x++) {
    const sx = Math.min(img.w - 1, x0 + Math.floor(x / S));
    const i = (sy * img.w + sx) * img.ch;
    raw[p++] = img.data[i]; raw[p++] = img.data[i + 1]; raw[p++] = img.data[i + 2];
  }
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crcT = [];
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcT[n] = c >>> 0; }
  let c = 0xffffffff; for (const b of td) c = crcT[(c ^ b) & 255] ^ (c >>> 8);
  const crc = Buffer.alloc(4); crc.writeUInt32BE((c ^ 0xffffffff) >>> 0);
  return Buffer.concat([len, td, crc]);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(ow, 0); ihdr.writeUInt32BE(oh, 4);
ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
writeFileSync(outp, Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
]));
console.log('wrote', outp, ow + 'x' + oh);
