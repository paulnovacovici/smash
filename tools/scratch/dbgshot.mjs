#!/usr/bin/env node
// Like shot.mjs but runs an arbitrary JS expression after the scenario is set up.
//   node tools/dbgshot.mjs --scenario match_idle --out shots/x.png --eval "SMASH.view.renderer.postfx.gtaoPass.enabled=false"
import puppeteer from 'puppeteer-core';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const scenario = arg('scenario', 'match_idle');
const out = resolve(arg('out', `shots/${scenario}.png`));
const W = +arg('w', '1920'), H = +arg('h', '1080');
const url = arg('url', 'http://127.0.0.1:5173');
const code = arg('eval', '');
mkdirSync(dirname(out), { recursive: true });

const browser = await puppeteer.launch({
  executablePath: CHROME, headless: true,
  args: ['--no-sandbox', '--enable-unsafe-swiftshader', '--use-angle=default', '--enable-gpu', '--hide-scrollbars', '--mute-audio', `--window-size=${W},${H}`],
  defaultViewport: { width: W, height: H, deviceScaleFactor: 1 },
});
const errors = [];
try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForFunction('!!window.SMASH && !!window.SMASH.ready', { timeout: 60000 });
  await page.evaluate(() => window.SMASH.ready);
  await page.evaluate((s) => window.SMASH.scenario(s, {}), scenario);
  await page.waitForFunction(() => (window.SMASH.stats?.()?.drawCalls || 0) > 0, { timeout: 30000 }).catch(() => {});
  await new Promise((r) => setTimeout(r, 500));
  if (code) await page.evaluate((c) => { // eslint-disable-next-line no-new-func
    return new Function(c)(); }, code);
  await new Promise((r) => setTimeout(r, 900));
  await page.screenshot({ path: out, type: 'png' });
  console.log(JSON.stringify({ ok: true, out, errors }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: String(e), errors }));
  process.exitCode = 1;
} finally { await browser.close(); }
