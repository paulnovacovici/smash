import puppeteer from 'puppeteer-core';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browser = await puppeteer.launch({
  executablePath: CHROME, headless: true,
  args: ['--no-sandbox', '--enable-unsafe-swiftshader', '--use-angle=default', '--enable-gpu', '--hide-scrollbars', '--mute-audio', '--window-size=1920,1080'],
  defaultViewport: { width: 1920, height: 1080, deviceScaleFactor: 1 },
});
const page = await browser.newPage();
await page.goto('http://127.0.0.1:5173', { waitUntil: 'networkidle2', timeout: 60000 });
await page.waitForFunction('!!window.SMASH && !!window.SMASH.ready', { timeout: 60000 });
await page.evaluate(() => window.SMASH.ready);
await page.evaluate(() => window.SMASH.scenario('match_idle', {}));
await new Promise((r) => setTimeout(r, 1000));
const out = await page.evaluate(() => {
  const v = window.SMASH.view;
  const cam = v.camera;
  cam.updateMatrixWorld();
  const THREE = window.__THREE__ || null;
  // unproject screen points to elevation
  const res = { pos: cam.position.toArray().map(n => +n.toFixed(3)), fov: cam.fov, aspect: cam.aspect,
    quat: cam.quaternion.toArray().map(n => +n.toFixed(4)), exposure: v.renderer?.three?.toneMappingExposure };
  const dirs = {};
  const pts = [[0.5, 480], [0.5, 600], [0.5, 700], [0.5, 880], [0.03, 600], [0.97, 600], [0.5, 340], [0.5, 60]];
  for (const [ux, py] of pts) {
    const ndcx = ux * 2 - 1, ndcy = -(py / 1080) * 2 + 1;
    const p = new cam.position.constructor(ndcx, ndcy, 0.5);
    p.unproject(cam);
    p.sub(cam.position).normalize();
    const sh = Math.hypot(p.x, p.z) || 1e-6;
    const u = (((Math.atan2(p.z / sh, -p.x / sh) / (Math.PI * 2)) % 1) + 1) % 1;
    dirs[`${ux}_${py}`] = { e: +p.y.toFixed(4), u: +u.toFixed(4) };
  }
  res.dirs = dirs;
  const sa = v.stageArt;
  const shd = sa.sunDir;
  const sh = Math.hypot(shd.x, shd.z);
  res.uSun = +((((Math.atan2(shd.z / sh, -shd.x / sh) / (Math.PI * 2)) % 1) + 1) % 1).toFixed(4);
  res.eSun = +shd.y.toFixed(4);
  // fighter screen x
  res.fighters = (window.SMASH.game?.match?.fighters || []).map(f => {
    const p = new cam.position.constructor(f.x, f.y + 0.9, 0);
    p.project(cam);
    return { id: f.charId, sx: Math.round((p.x * 0.5 + 0.5) * 1920), sy: Math.round((-p.y * 0.5 + 0.5) * 1080) };
  });
  return res;
});
console.log(JSON.stringify(out, null, 1));
await browser.close();
