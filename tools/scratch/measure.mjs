#!/usr/bin/env node
// Image measurement harness for the renderer agent. No deps: minimal PNG decoder.
//   node tools/measure.mjs shots/a.png [shots/b.png ...]
import { readFileSync } from 'node:fs';
import zlib from 'node:zlib';

export function decodePNG(path) {
  const buf = readFileSync(path);
  let p = 8;
  let w = 0, h = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('ascii', p + 4, p + 8);
    const data = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('only 8-bit PNG supported, got ' + bitDepth);
  const ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * ch;
  const out = Buffer.alloc(h * stride);
  let sp = 0;
  for (let y = 0; y < h; y++) {
    const filter = raw[sp++];
    const row = raw.subarray(sp, sp + stride); sp += stride;
    const cur = out.subarray(y * stride, y * stride + stride);
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= ch ? prev[x - ch] : 0;
      let v = row[x];
      switch (filter) {
        case 1: v += a; break;
        case 2: v += b; break;
        case 3: v += (a + b) >> 1; break;
        case 4: {
          const pp = a + b - c;
          const pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
          v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
          break;
        }
      }
      cur[x] = v & 255;
    }
  }
  return { w, h, ch, data: out };
}

function luma(r, g, b) { return 0.2126 * r + 0.7152 * g + 0.0722 * b; }

export function report(path, y0 = 0, y1 = 1) {
  const { w, h: fullH, ch, data: full } = decodePNG(path);
  const top = Math.floor(fullH * y0);
  const h = Math.floor(fullH * y1) - top;
  const data = full.subarray(top * w * ch);
  const N = w * h;
  const hist = new Float64Array(256);
  let zeroG = 0, zeroB = 0, zeroR = 0, anyZero = 0, allZero = 0;
  let darkChromaLoss = 0, darkPix = 0;
  const lum = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    const r = data[i * ch], g = data[i * ch + 1], b = data[i * ch + 2];
    const l = Math.round(luma(r, g, b));
    lum[i] = l; hist[l]++;
    if (r === 0) zeroR++; if (g === 0) zeroG++; if (b === 0) zeroB++;
    const z = (r === 0 ? 1 : 0) + (g === 0 ? 1 : 0) + (b === 0 ? 1 : 0);
    if (z > 0) anyZero++;
    if (z === 3) allZero++;
    if (l < 40) { darkPix++; if (z > 0 && z < 3) darkChromaLoss++; }
  }
  const pct = (q) => {
    let acc = 0; const target = q * N;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= target) return v; }
    return 255;
  };
  let above240 = 0, above245 = 0, above250 = 0;
  for (let v = 241; v < 256; v++) above240 += hist[v];
  for (let v = 246; v < 256; v++) above245 += hist[v];
  for (let v = 251; v < 256; v++) above250 += hist[v];

  // Sky banding. A Mach-band contour is a *row* across which nearly every pixel steps by the
  // same code value at the same y — that is what the eye picks up as a hard horizontal edge
  // in a gradient. Undithered 8-bit output produces rows where >70% of the sampled columns
  // share one identical non-zero delta; a correctly dithered gradient breaks that correlation
  // and the same row shows a mix of -1 / 0 / +1.
  //   bandRows      number of such rows in the sampled sky window (0 is the goal)
  //   maxRowStep    largest |delta| carried by a coherent row (must be <= 1)
  //   skyRange      luma span of the sampled window, so bandRows is interpretable
  // Scan EVERY smooth 320px-wide window in the top half of the frame. A window counts as
  // "smooth" when its mean |dLuma/dx| over 4px is below 0.6 code values (i.e. gradient, not
  // geometry). Inside a smooth window, a Mach band is a row where the same non-zero delta is
  // shared by >60% of the columns — a hard horizontal contour. Correct dithering makes that
  // impossible because the quantisation error is decorrelated per pixel.
  const WW = 320;
  let bandRows = 0, maxRowStep = 0, smoothWindows = 0, skyMin = 255, skyMax = 0;
  const worstRows = [];
  for (let y = 2; y < Math.floor(h * 0.5); y++) {
    for (let x0 = 0; x0 + WW < w; x0 += 160) {
      let hv = 0, n = 0;
      for (let x = x0; x < x0 + WW - 4; x += 4) { hv += Math.abs(lum[y * w + x + 4] - lum[y * w + x]); n++; }
      if (hv / n > 0.6) continue;                     // not a smooth gradient here
      smoothWindows++;
      const tally = new Map(); let m = 0;
      for (let x = x0; x < x0 + WW; x += 2) {
        const a = lum[y * w + x];
        if (a < skyMin) skyMin = a; if (a > skyMax) skyMax = a;
        const d = lum[(y + 1) * w + x] - a;
        tally.set(d, (tally.get(d) || 0) + 1); m++;
      }
      for (const [d, c] of tally) {
        if (d !== 0 && c > 0.60 * m) {
          bandRows++; maxRowStep = Math.max(maxRowStep, Math.abs(d));
          if (worstRows.length < 8) worstRows.push([x0, y, d, +(c / m).toFixed(2)]);
          break;
        }
      }
    }
  }
  const best = smoothWindows;

  const f = (x) => (100 * x / N).toFixed(3);
  return {
    path, w, h,
    p50: pct(0.5), p90: pct(0.9), p95: pct(0.95), p99: pct(0.99), p999: pct(0.999),
    p02: pct(0.02), p05: pct(0.05), min: (() => { for (let v = 0; v < 256; v++) if (hist[v]) return v; return 0; })(),
    max: (() => { for (let v = 255; v >= 0; v--) if (hist[v]) return v; return 0; })(),
    pctAbove240: f(above240), pctAbove245: f(above245), pctAbove250: f(above250),
    zeroR: f(zeroR), zeroG: f(zeroG), zeroB: f(zeroB),
    partialZero: f(anyZero - allZero), allZero: f(allZero),
    darkPixels: f(darkPix), darkChromaClipped: f(darkChromaLoss),
    bandRows, maxRowStep, smoothWindows: best,
    bandRate: best ? +(bandRows / best).toFixed(4) : 0,
    skyRange: skyMax - skyMin, worstBands: worstRows,
  };
}

if (process.argv[1] && process.argv[1].endsWith('/measure.mjs')) {
  const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const nohud = process.argv.includes('--nohud');
  for (const p of args) console.log(JSON.stringify(report(p, 0, nohud ? 0.84 : 1), null, 2));
}
