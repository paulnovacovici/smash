// Probe: measure the soft-platform band luma with various stage elements toggled off.
import puppeteer from 'puppeteer-core';
import { writeFileSync } from 'node:fs';
import { decodePNG } from '/Users/zar/CodeStuff/Smash/tools/measure.mjs';
const SP = '/private/tmp/claude-501/-Users-zar-CodeStuff-FaceScanner/19b42d1b-80f7-48b8-8628-c3f291dca80b/scratchpad';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const W = 1920, H = 1080;
const browser = await puppeteer.launch({
  executablePath: CHROME, headless: true,
  args: ['--no-sandbox', '--enable-unsafe-swiftshader', '--use-angle=default', '--enable-gpu', '--hide-scrollbars', '--mute-audio', `--window-size=${W},${H}`],
  defaultViewport: { width: W, height: H, deviceScaleFactor: 1 },
});
const page = await browser.newPage();
await page.goto('http://127.0.0.1:5173', { waitUntil: 'networkidle2', timeout: 60000 });
await page.waitForFunction('!!window.SMASH && !!window.SMASH.ready', { timeout: 60000 });
await page.evaluate(() => window.SMASH.ready);
await page.evaluate(() => window.SMASH.scenario('match_idle', {}));
await new Promise((r) => setTimeout(r, 1200));

// freeze animation drivers so toggles stick
await page.evaluate(() => {
  const sa = window.SMASH.view.stageArt;
  sa.update = () => {};
  const L = window.SMASH.view.lighting;
  L.update = () => {};
});
await new Promise((r) => setTimeout(r, 300));

async function shot(tag) {
  const buf = await page.screenshot({ type: 'png', encoding: 'binary' });
  writeFileSync(`${SP}/p_${tag}.png`, buf);
  const img = decodePNG(`${SP}/p_${tag}.png`);
  let hot = 0, n = 0, sum = 0;
  for (let y = 340; y < 500; y++) for (let x = 1130; x < 1880; x++) {
    const i = (y * img.w + x) * img.ch;
    const l = 0.2126 * img.data[i] + 0.7152 * img.data[i + 1] + 0.0722 * img.data[i + 2];
    if (l > 240) hot++; n++; sum += l;
  }
  console.log(`${tag}: mean=${(sum / n).toFixed(1)} hot%=${(100 * hot / n).toFixed(2)}`);
}

const steps = [
  ['base', () => {}],
  ['noglow', () => { const sa = window.SMASH.view.stageArt; sa._softGroup.children.forEach(c => { if (c.material === sa._softGlowMat) c.visible = false; }); }],
  ['nofglight', () => { window.SMASH.view.stageArt.forgeLight.intensity = 0; }],
  ['norim', () => { const L = window.SMASH.view.lighting; L.rim.intensity = 0; L.rim2.intensity = 0; }],
  ['nobounce', () => { window.SMASH.view.lighting.bounce.intensity = 0; }],
  ['noenv', () => { const sa = window.SMASH.view.stageArt; sa.matDeck.envMapIntensity = 0; sa.matDeck.needsUpdate = true; }],
  ['nokey', () => { window.SMASH.view.lighting.key.intensity = 0; }],
  ['nofill', () => { window.SMASH.view.lighting.fill.intensity = 0; }],
];
for (const [tag, fn] of steps) {
  await page.evaluate(fn);
  await new Promise((r) => setTimeout(r, 350));
  await shot(tag);
}
await browser.close();
