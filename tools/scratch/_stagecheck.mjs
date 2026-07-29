// Stage round-2b metrics. node tools/_stagecheck.mjs shots/a.png [shots/b.png]
import { readPNG, luma, px, sat } from './pngread.mjs';

function hue(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  if (d < 1e-6) return -1;
  let h;
  if (mx === r) h = ((g - b) / d) % 6;
  else if (mx === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60; if (h < 0) h += 360;
  return h;
}

function region(img, x0, y0, x1, y1) {
  const L = [], S = [], Hh = [];
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const [r, g, b] = px(img, x, y);
    L.push(luma(r, g, b)); S.push(sat(r, g, b));
    const hv = hue(r, g, b); if (hv >= 0) Hh.push(hv);
  }
  L.sort((a, b) => a - b); S.sort((a, b) => a - b); Hh.sort((a, b) => a - b);
  const q = (a, t) => (a.length ? a[Math.min(a.length - 1, Math.floor(a.length * t))] : 0);
  let hot = 0; for (const v of L) if (v > 240) hot++;
  return {
    med: +q(L, 0.5).toFixed(1), p90: +q(L, 0.9).toFixed(1), p99: +q(L, 0.99).toFixed(1),
    hotPct: +(100 * hot / L.length).toFixed(2),
    sat: +q(S, 0.5).toFixed(3), hue: +q(Hh, 0.5).toFixed(0),
  };
}

for (const path of process.argv.slice(2)) {
  const img = readPNG(path);
  const { w, h } = img;
  // whole frame
  const all = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const [r, g, b] = px(img, x, y); all.push(luma(r, g, b)); }
  all.sort((a, b) => a - b);
  const q = (t) => all[Math.floor(all.length * t)];
  let hot = 0; for (const v of all) if (v > 240) hot++;
  console.log(`\n=== ${path} ===`);
  console.log(`frame: p50=${q(0.5)} p99=${q(0.99)} above240=${(100 * hot / all.length).toFixed(2)}%`);
  console.log('softplat band y340-520 x0-1920 :', JSON.stringify(region(img, 0, 340, w, 520)));
  console.log('top plat  band y0-120           :', JSON.stringify(region(img, 700, 0, 1250, 120)));
  // sky band the fighters occupy
  console.log('fighterband y480-880 full       :', JSON.stringify(region(img, 0, 480, w, 880)));
  const cols = { emberL: [30, 100], emberR: [260, 380], frostL: [420, 520], frostR: [740, 860],
    boltL: [960, 1100], boltR: [1420, 1520], titanL: [1560, 1640], titanR: [1880, 1918] };
  for (const k in cols) {
    const [a, b] = cols[k];
    console.log(`  bg ${k.padEnd(7)} x${a}-${b} y480-700:`, JSON.stringify(region(img, a, 480, b, 700)));
  }
  // ridge line row profile in the fighter band (find the dark ridge rows)
  const rows = [];
  for (let y = 560; y < 800; y += 10) {
    let s = 0, n = 0;
    for (let x = 200; x < 1700; x += 6) { const [r, g, bb] = px(img, x, y); s += luma(r, g, bb); n++; }
    rows.push(`${y}:${(s / n).toFixed(0)}`);
  }
  console.log('rowprofile 560-800:', rows.join(' '));
}
