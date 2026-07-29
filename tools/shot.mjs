#!/usr/bin/env node
// Deterministic screenshot harness.
//   node tools/shot.mjs --scenario match_action --out shots/foo.png [--w 1920 --h 1080] [--url http://127.0.0.1:5173]
// Drives the page's window.SMASH debug API (see ARCHITECTURE.md) so captures are reproducible.
import puppeteer from 'puppeteer-core';
import { mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const CHROME = process.env.CHROME_PATH
  || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const scenario = arg('scenario', 'match_action');
const out = resolve(arg('out', `shots/${scenario}.png`));
const W = parseInt(arg('w', '1920'), 10);
const H = parseInt(arg('h', '1080'), 10);
const url = arg('url', 'http://127.0.0.1:5173');
const opts = JSON.parse(arg('opts', '{}'));
const settle = parseInt(arg('settle', '900'), 10);

if (!existsSync(CHROME)) {
  console.error(`Chrome not found at ${CHROME}. Set CHROME_PATH.`);
  process.exit(2);
}
mkdirSync(dirname(out), { recursive: true });

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'shell' === process.env.HEADLESS_SHELL ? 'shell' : true,
  args: [
    '--no-sandbox',
    '--enable-unsafe-swiftshader',
    '--use-angle=default',
    '--enable-gpu',
    '--hide-scrollbars',
    '--mute-audio',
    `--window-size=${W},${H}`,
  ],
  defaultViewport: { width: W, height: H, deviceScaleFactor: 1 },
});

const errors = [];
try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('requestfailed', (r) => errors.push('reqfail: ' + r.url()));

  await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForFunction('!!window.SMASH && !!window.SMASH.ready', { timeout: 60000 });
  await page.evaluate(() => window.SMASH.ready);
  await page.evaluate((s, o) => window.SMASH.scenario(s, o), scenario, opts);
  // The scenario promise can resolve before anything has actually rendered, which silently
  // produces all-black captures. Wait for real geometry on screen before shooting.
  await page.waitForFunction(() => {
    const s = window.SMASH.stats?.();
    return !!s && s.drawCalls > 0;
  }, { timeout: 30000 }).catch(() => errors.push('warn: no draw calls before capture'));
  await new Promise((r) => setTimeout(r, settle));
  await page.screenshot({ path: out, type: 'png' });

  const stats = await page.evaluate(() => (window.SMASH.stats ? window.SMASH.stats() : null));
  console.log(JSON.stringify({ ok: true, out, scenario, stats, errors }, null, 2));
} catch (e) {
  console.log(JSON.stringify({ ok: false, out, scenario, error: String(e), errors }, null, 2));
  process.exitCode = 1;
} finally {
  await browser.close();
}
