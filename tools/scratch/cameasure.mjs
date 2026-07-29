#!/usr/bin/env node
// Empirical CA measurement. Compare a frame rendered WITH chromatic aberration against the
// identical frame with caBase=0. On a luma edge of contrast C, shifting the red channel by s
// pixels changes that pixel's red value by ~ C*s.  So  s ≈ |dR| / |dLuma/dx along the shift|.
// We report, per radial bin, the 99th-percentile estimated shift in pixels for R and B.
import { decodePNG } from './measure.mjs';
const [refP, caP] = process.argv.slice(2);
const A = decodePNG(refP), B = decodePNG(caP);
const w = A.w, h = A.h, ch = A.ch;
const BINS = 10;
const bins = Array.from({ length: BINS }, () => []);
const cx = w / 2, cy = h / 2;
const rmax = Math.hypot(cx, cy);
for (let y = 2; y < h - 2; y++) {
  for (let x = 2; x < w - 2; x++) {
    const i = (y * w + x) * ch;
    const dx = x - cx, dy = y - cy;
    const r = Math.hypot(dx, dy) / rmax;
    const L = Math.hypot(dx, dy) || 1;
    const ux = dx / L, uy = dy / L;      // radial unit vector = CA direction
    // directional derivative of the reference RED channel along the radial direction
    const at = (xx, yy, c) => A.data[(yy * w + xx) * ch + c];
    const gR = Math.abs(ux * (at(x + 1, y, 0) - at(x - 1, y, 0)) + uy * (at(x, y + 1, 0) - at(x, y - 1, 0))) / 2;
    const gB = Math.abs(ux * (at(x + 1, y, 2) - at(x - 1, y, 2)) + uy * (at(x, y + 1, 2) - at(x, y - 1, 2))) / 2;
    if (gR < 12 && gB < 12) continue;    // only measure on real edges
    const dR = Math.abs(B.data[i] - A.data[i]);
    const dB = Math.abs(B.data[i + 2] - A.data[i + 2]);
    const s = Math.max(gR > 12 ? dR / gR : 0, gB > 12 ? dB / gB : 0);
    bins[Math.min(BINS - 1, Math.floor(r * BINS))].push(s);
  }
}
console.log('radius\tn\tp50 px\tp95 px\tp99 px   (one-sided shift; visible split = 2x)');
bins.forEach((b, i) => {
  if (!b.length) { console.log(`${(i / BINS).toFixed(1)}-${((i + 1) / BINS).toFixed(1)}\t0`); return; }
  b.sort((p, q) => p - q);
  const q = (f) => b[Math.min(b.length - 1, Math.floor(b.length * f))].toFixed(2);
  console.log(`${(i / BINS).toFixed(1)}-${((i + 1) / BINS).toFixed(1)}\t${b.length}\t${q(0.5)}\t${q(0.95)}\t${q(0.99)}`);
});
