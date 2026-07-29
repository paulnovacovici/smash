#!/usr/bin/env node
// Image metrics for the lighting pass. Pure node, decodes PNG via a tiny inflate-based reader.
//   node tools/lightmetrics.mjs shots/a.png [shots/b.png ...]
import { readFileSync } from 'node:fs';
import zlib from 'node:zlib';

export function readPNG(path) {
  const buf = readFileSync(path);
  let off = 8;
  let w = 0, h = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('only 8-bit png supported');
  const chan = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 0;
  if (!chan) throw new Error('unsupported color type ' + colorType);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * chan;
  const out = Buffer.alloc(w * h * 3);
  let prev = Buffer.alloc(stride);
  let p = 0;
  for (let y = 0; y < h; y++) {
    const filter = raw[p++];
    const line = Buffer.from(raw.subarray(p, p + stride)); p += stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= chan ? line[i - chan] : 0;
      const b = prev[i];
      const c = i >= chan ? prev[i - chan] : 0;
      let v = line[i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const pp = a + b - c;
        const pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
      }
      line[i] = v & 255;
    }
    for (let x = 0; x < w; x++) {
      const s = x * chan, d = (y * w + x) * 3;
      out[d] = line[s]; out[d + 1] = line[s + (chan > 1 ? 1 : 0)]; out[d + 2] = line[s + (chan > 1 ? 2 : 0)];
    }
    prev = line;
  }
  return { w, h, data: out };
}

export function luma(r, g, b) { return 0.2126 * r + 0.7152 * g + 0.0722 * b; }

export function hsv(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d > 1e-6) {
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60; if (h < 0) h += 360;
  }
  return { h, s: mx <= 0 ? 0 : d / mx, v: mx };
}

export function metrics(img, opts = {}) {
  const { w, h, data } = img;
  // exclude the HUD band at the bottom (it is UI, not lighting)
  const yMax = Math.floor(h * (opts.bottom ?? 0.83));
  const hist = new Float64Array(256);
  const hueBins = new Float64Array(360);
  let n = 0, chroma = 0, satSum = 0;
  for (let y = 0; y < yMax; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const L = luma(r, g, b);
      hist[Math.min(255, Math.round(L))]++;
      n++;
      const c = hsv(r, g, b);
      satSum += c.s;
      if (c.s > 0.12 && c.v > 0.10) { hueBins[Math.min(359, Math.floor(c.h))]++; chroma++; }
    }
  }
  const pct = (q) => {
    let acc = 0; const target = q * n;
    for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= target) return i; }
    return 255;
  };
  let above240 = 0, above250 = 0;
  for (let i = 241; i < 256; i++) above240 += hist[i];
  for (let i = 251; i < 256; i++) above250 += hist[i];
  const hueRange = (a, b) => { let s = 0; for (let i = a; i < b; i++) s += hueBins[i]; return chroma ? s / chroma : 0; };
  let mean = 0; for (let i = 0; i < 256; i++) mean += i * hist[i]; mean /= n;
  return {
    px: n,
    mean: +mean.toFixed(2),
    p50: pct(0.5), p90: pct(0.9), p99: pct(0.99), p999: pct(0.999),
    pctAbove240: +(100 * above240 / n).toFixed(3),
    pctAbove250: +(100 * above250 / n).toFixed(3),
    meanSat: +(satSum / n).toFixed(3),
    chromaticPct: +(100 * chroma / n).toFixed(1),
    hue_0_30: +(100 * hueRange(0, 30)).toFixed(1),
    hue_330_360: +(100 * hueRange(330, 360)).toFixed(1),
    hue_30_60: +(100 * hueRange(30, 60)).toFixed(1),
    hue_60_180: +(100 * hueRange(60, 180)).toFixed(1),
    hue_180_260: +(100 * hueRange(180, 260)).toFixed(1),
    hue_260_330: +(100 * hueRange(260, 330)).toFixed(1),
  };
}

if (process.argv[1] && process.argv[1].endsWith('lightmetrics.mjs')) {
  for (const f of process.argv.slice(2)) {
    const img = readPNG(f);
    console.log(f, JSON.stringify(metrics(img), null, 1));
  }
}
