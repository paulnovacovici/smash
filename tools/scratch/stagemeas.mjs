// Stage readability metrics. node tools/stagemeas.mjs shots/foo.png
import { readPNG, luma, px, sat } from './pngread.mjs';

const path = process.argv[2];
const img = readPNG(path);
const { w, h } = img;

function region(x0, y0, x1, y1) {
  const L = [], S = [];
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const [r, g, b] = px(img, x, y);
    L.push(luma(r, g, b)); S.push(sat(r, g, b));
  }
  L.sort((a, b) => a - b); S.sort((a, b) => a - b);
  const q = (a, t) => a[Math.min(a.length - 1, Math.floor(a.length * t))];
  return {
    n: L.length,
    lumaMed: +q(L, 0.5).toFixed(1), luma90: +q(L, 0.9).toFixed(1), luma99: +q(L, 0.99).toFixed(1),
    lumaMean: +(L.reduce((a, b) => a + b, 0) / L.length).toFixed(1),
    satMed: +q(S, 0.5).toFixed(3), sat90: +q(S, 0.9).toFixed(3),
  };
}

// scan a vertical column band and report brightest rows (finds hard bands)
function rowProfile(x0, x1, step = 8) {
  const rows = [];
  for (let y = 0; y < h; y += step) {
    let s = 0, n = 0;
    for (let x = x0; x < x1; x += 4) { const [r, g, b] = px(img, x, y); s += luma(r, g, b); n++; }
    rows.push([y, +(s / n).toFixed(1)]);
  }
  return rows;
}

const args = process.argv.slice(3);
if (args.includes('--rows')) {
  console.log(JSON.stringify(rowProfile(0, w)));
} else if (args[0] === '--region') {
  const [x0, y0, x1, y1] = args.slice(1).map(Number);
  console.log(path, JSON.stringify(region(x0, y0, x1, y1)));
} else {
  const out = {
    file: path,
    skyUpper: region(0, 40, w, 200),
    gearsL: region(240, 100, 620, 380),
    gearsR: region(1340, 130, 1550, 340),
    ridgeBand: region(0, 480, w, 560),
    deck: region(200, 745, 1500, 800),
    lip: region(0, 830, w, 880),
    platL: region(80, 390, 640, 470),
  };
  console.log(JSON.stringify(out, null, 1));
}
