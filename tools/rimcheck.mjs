#!/usr/bin/env node
// tools/rimcheck.mjs — measures rim-light separation on each fighter silhouette.
//
// Captures the scenario twice (fighters visible / fighters hidden), diffs the two frames to
// get an exact per-fighter silhouette mask, then for every silhouette row compares the
// brightest pixel in the 5px band just INSIDE the edge against the background that sits
// directly BEHIND that band. Reports the median contrast per fighter.
//
//   node tools/rimcheck.mjs --scenario match_idle [--out shots/rim.png]
import puppeteer from 'puppeteer-core';
import { writeFileSync } from 'node:fs';
import { readPNG, luma } from './lightmetrics.mjs';

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
function arg(n, d) { const i = process.argv.indexOf('--' + n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; }
const scenario = arg('scenario', 'match_idle');
const url = arg('url', 'http://127.0.0.1:5173');
const W = 1920, H = 1080;
const tmpA = arg('a', '/tmp/rim_a.png');
const tmpB = arg('b', '/tmp/rim_b.png');

const browser = await puppeteer.launch({
  executablePath: CHROME, headless: true,
  args: ['--no-sandbox', '--enable-unsafe-swiftshader', '--use-angle=default', '--enable-gpu', '--hide-scrollbars', '--mute-audio'],
  defaultViewport: { width: W, height: H, deviceScaleFactor: 1 },
});
let order = [];
try {
  const page = await browser.newPage();
  await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForFunction('!!window.SMASH && !!window.SMASH.ready', { timeout: 60000 });
  await page.evaluate(() => window.SMASH.ready);
  await page.evaluate((s) => window.SMASH.scenario(s), scenario);
  await new Promise((r) => setTimeout(r, 1100));
  await page.screenshot({ path: tmpA, type: 'png' });
  order = await page.evaluate(() => {
    const v = window.SMASH.view;
    const m = window.SMASH.game.match;
    const out = [];
    for (const f of m.fighters) {
      const mo = v.models.get(f.id);
      if (mo) { mo.object3D.visible = false; mo.object3D.parent?.remove(mo.object3D); }
      f.visible = false;
      out.push({ id: f.charId || f.id, x: f.x, y: f.y, hidden: !!mo });
    }
    try { window.SMASH.frame(2); } catch (e) { /* not paused */ }
    return out;
  });
  await new Promise((r) => setTimeout(r, 700));
  await page.screenshot({ path: tmpB, type: 'png' });
} finally { await browser.close(); }

const A = readPNG(tmpA);
const B = readPNG(tmpB);
const w = A.w, h = A.h;
const mask = new Uint8Array(w * h);
for (let i = 0; i < w * h; i++) {
  const d = Math.abs(A.data[i * 3] - B.data[i * 3]) + Math.abs(A.data[i * 3 + 1] - B.data[i * 3 + 1]) + Math.abs(A.data[i * 3 + 2] - B.data[i * 3 + 2]);
  mask[i] = d > 24 ? 1 : 0;
}

// connected components (4-way, iterative) -> one blob per fighter
const label = new Int32Array(w * h).fill(-1);
const blobs = [];
const stack = new Int32Array(w * h);
for (let i = 0; i < w * h; i++) {
  if (!mask[i] || label[i] >= 0) continue;
  const id = blobs.length;
  let sp = 0; stack[sp++] = i; label[i] = id;
  let n = 0, minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
  while (sp > 0) {
    const p = stack[--sp];
    const x = p % w, y = (p / w) | 0;
    n++;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (x > 0 && mask[p - 1] && label[p - 1] < 0) { label[p - 1] = id; stack[sp++] = p - 1; }
    if (x < w - 1 && mask[p + 1] && label[p + 1] < 0) { label[p + 1] = id; stack[sp++] = p + 1; }
    if (y > 0 && mask[p - w] && label[p - w] < 0) { label[p - w] = id; stack[sp++] = p - w; }
    if (y < h - 1 && mask[p + w] && label[p + w] < 0) { label[p + w] = id; stack[sp++] = p + w; }
  }
  blobs.push({ id, n, minX, maxX, minY, maxY });
}
blobs.sort((a, b) => b.n - a.n);
const big = blobs.filter((b) => b.n > 2500).slice(0, 6).sort((a, b) => a.minX - b.minX);

const med = (a) => { if (!a.length) return null; const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; };
const rows = [];
const report = [];
for (const b of big) {
  const contrasts = [], skyContrasts = [], deepC = [], skyDeep = [], bgs = [];
  for (let y = b.minY; y <= b.maxY; y++) {
    // left and right silhouette edges of THIS blob on this row
    let lx = -1, rx = -1;
    for (let x = b.minX; x <= b.maxX; x++) { const p = y * w + x; if (mask[p] && label[p] === b.id) { if (lx < 0) lx = x; rx = x; } }
    if (lx < 0 || rx - lx < 6) continue;
    for (const [edge, dir] of [[lx, 1], [rx, -1]]) {
      // strict: the critic's spec — the 5 px immediately inside the silhouette.
      // deep:   the same band shifted past the ink outline, so it measures the SHADED
      //         SURFACE rather than the outline shell that sits on top of it.
      let inner = -1, deep = -1, bg = 0, cnt = 0;
      for (let k = 0; k < 5; k++) {
        const x = edge + dir * k;
        if (x < 0 || x >= w) continue;
        const p = y * w + x;
        if (!mask[p]) continue;
        const L = luma(A.data[p * 3], A.data[p * 3 + 1], A.data[p * 3 + 2]);
        if (L > inner) inner = L;
        bg += luma(B.data[p * 3], B.data[p * 3 + 1], B.data[p * 3 + 2]); cnt++;
      }
      for (let k = 3; k < 10; k++) {
        const x = edge + dir * k;
        if (x < 0 || x >= w) continue;
        const p = y * w + x;
        if (!mask[p]) continue;
        const L = luma(A.data[p * 3], A.data[p * 3 + 1], A.data[p * 3 + 2]);
        if (L > deep) deep = L;
      }
      if (cnt < 3 || inner < 0) continue;
      bg /= cnt;
      const c = inner - bg;
      contrasts.push(c);
      if (deep >= 0) deepC.push(deep - bg);
      if (bg > 120) skyContrasts.push(c);   // bright (sky/haze) backgrounds only
      if (bg > 120 && deep >= 0) skyDeep.push(deep - bg);
      bgs.push(bg);
      rows.push({ y, edge, dir, c });
    }
  }
  const p = (arr, q) => { if (!arr.length) return null; const s = arr.slice().sort((a2, b2) => a2 - b2); return +s[Math.min(s.length - 1, Math.floor(q * s.length))].toFixed(1); };
  report.push({
    box: [b.minX, b.minY, b.maxX, b.maxY], px: b.n,
    bgLuma: med(bgs),
    strict5px: { n: contrasts.length, med: med(contrasts), p75: p(contrasts, 0.75), p90: p(contrasts, 0.9) },
    surface3to9px: { n: deepC.length, med: med(deepC), p75: p(deepC, 0.75), p90: p(deepC, 0.9) },
    vsSkyOnly: { n: skyContrasts.length, strictMed: med(skyContrasts), surfMed: med(skyDeep), surfP75: p(skyDeep, 0.75) },
  });
}
console.log(JSON.stringify({ scenario, fighters: order, edges: report }, null, 1));
