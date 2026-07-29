#!/usr/bin/env node
// tools/fxcover.mjs — measures how much of the frame a VFX kind actually paints, by
// capturing the same frozen frame with those meshes shown and hidden and diffing.
//   node tools/fxcover.mjs --scenario vfx_fire --kinds impact,streak,hring
import puppeteer from 'puppeteer-core';
import { decodePNG } from './measure.mjs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
function arg(n, d) { const i = process.argv.indexOf('--' + n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; }
const scenario = arg('scenario', 'vfx_fire');
const kinds = arg('kinds', 'impact').split(',');
const url = arg('url', 'http://127.0.0.1:5173');
const settle = parseInt(arg('settle', '900'), 10);
const dir = mkdtempSync(join(tmpdir(), 'fxcover-'));

const browser = await puppeteer.launch({
  executablePath: CHROME, headless: true,
  args: ['--no-sandbox', '--enable-unsafe-swiftshader', '--use-angle=default', '--enable-gpu', '--hide-scrollbars', '--mute-audio'],
  defaultViewport: { width: 1920, height: 1080, deviceScaleFactor: 1 },
});
const errors = [];
try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForFunction('!!window.SMASH && !!window.SMASH.ready', { timeout: 60000 });
  await page.evaluate(() => window.SMASH.ready);
  await page.evaluate((s) => window.SMASH.scenario(s), scenario);
  await new Promise((r) => setTimeout(r, settle));
  const before = join(dir, 'on.png'), after = join(dir, 'off.png');
  await page.screenshot({ path: before, type: 'png' });
  const live = await page.evaluate((ks) => {
    const vfx = window.SMASH.view.vfx;
    const hid = [];
    for (const o of vfx.live) if (ks.includes(o.kind)) { o.mesh.visible = false; hid.push(o.kind); }
    const v = window.SMASH.view;
    const cam = v.camera?.camera || v.camera;
    for (let i = 0; i < 2; i++) v.renderer.render(v.scene, cam, 1 / 60);
    return hid;
  }, kinds);
  await page.screenshot({ path: after, type: 'png' });

  const A = decodePNG(before), B = decodePNG(after);
  let n = 0, lumaSum = 0, minx = 1e9, miny = 1e9, maxx = -1, maxy = -1;
  let over085 = 0;
  for (let y = 0; y < A.h; y++) {
    for (let x = 0; x < A.w; x++) {
      const o = (y * A.w + x) * A.ch;
      const d = Math.abs(A.data[o] - B.data[o]) + Math.abs(A.data[o + 1] - B.data[o + 1]) + Math.abs(A.data[o + 2] - B.data[o + 2]);
      if (d > 18) {
        n++;
        const L = (0.2126 * A.data[o] + 0.7152 * A.data[o + 1] + 0.0722 * A.data[o + 2]) / 255;
        lumaSum += L; if (L > 0.85) over085++;
        if (x < minx) minx = x; if (x > maxx) maxx = x;
        if (y < miny) miny = y; if (y > maxy) maxy = y;
      }
    }
  }
  console.log(JSON.stringify({
    scenario, kinds, hidden: live.length,
    coveredPx: n, coveredPct: +(100 * n / (A.w * A.h)).toFixed(2),
    box: n ? [minx, miny, maxx, maxy] : null,
    meanLuma: n ? +(lumaSum / n).toFixed(3) : 0,
    pctOver085Luma: n ? +(100 * over085 / n).toFixed(1) : 0,
    errors,
  }, null, 2));
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: String(e), errors }));
  process.exitCode = 1;
} finally { await browser.close(); }
