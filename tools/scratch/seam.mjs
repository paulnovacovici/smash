// Find hard vertical/horizontal edges in a smooth sky region.
// node tools/seam.mjs shots/x.png x0 y0 x1 y1
import { readPNG, luma, px } from './pngread.mjs';
const img = readPNG(process.argv[2]);
const [x0, y0, x1, y1] = process.argv.slice(3, 7).map(Number);

// vertical seams: for each column, mean |L(x+1)-L(x-1)| over rows minus local baseline
const colD = [];
for (let x = x0 + 2; x < x1 - 2; x++) {
  let s = 0, n = 0;
  for (let y = y0; y < y1; y++) {
    const a = luma(...px(img, x - 1, y)), b = luma(...px(img, x + 1, y));
    s += Math.abs(b - a); n++;
  }
  colD.push([x, s / n]);
}
const rowD = [];
for (let y = y0 + 2; y < y1 - 2; y++) {
  let s = 0, n = 0;
  for (let x = x0; x < x1; x++) {
    const a = luma(...px(img, x, y - 1)), b = luma(...px(img, x, y + 1));
    s += Math.abs(b - a); n++;
  }
  rowD.push([y, s / n]);
}
const top = (arr, k) => arr.slice().sort((a, b) => b[1] - a[1]).slice(0, k).map(([i, v]) => [i, +v.toFixed(3)]);
const mean = (arr) => arr.reduce((a, b) => a + b[1], 0) / arr.length;
console.log('col mean', mean(colD).toFixed(3), 'peaks', JSON.stringify(top(colD, 8)));
console.log('row mean', mean(rowD).toFixed(3), 'peaks', JSON.stringify(top(rowD, 8)));
