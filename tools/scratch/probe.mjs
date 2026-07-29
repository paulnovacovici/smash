#!/usr/bin/env node
// tools/probe.mjs — run an arbitrary expression in the page after a scenario.
//   node tools/probe.mjs --scenario match_idle --js "return 1+1"
import puppeteer from 'puppeteer-core';
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
function arg(n, d) { const i = process.argv.indexOf('--' + n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; }
const scenario = arg('scenario', 'match_idle');
const js = arg('js', 'return null');
const url = arg('url', 'http://127.0.0.1:5173');
const settle = parseInt(arg('settle', '900'), 10);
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
  const res = await page.evaluate(new Function(js));
  const shot = arg('shot', '');
  if (shot) { await new Promise((r) => setTimeout(r, 300)); await page.screenshot({ path: shot, type: 'png' }); }
  console.log(JSON.stringify({ ok: true, res, errors }, null, 2));
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: String(e), errors }, null, 2));
  process.exitCode = 1;
} finally { await browser.close(); }
