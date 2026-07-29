// tools/blackcheck.mjs — find rectangular clusters of exact (0,0,0) pixels in a PNG.
// Usage: node tools/blackcheck.mjs shots/foo.png [thresh]
import fs from 'node:fs';
import zlib from 'node:zlib';

function readPNG(path) {
  const buf = fs.readFileSync(path);
  let off = 8; let w = 0, h = 0, bd = 0, ct = 0; const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); bd = data[8]; ct = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bd !== 8) throw new Error('bit depth ' + bd);
  const ch = ct === 6 ? 4 : ct === 2 ? 3 : ct === 0 ? 1 : 4;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * ch;
  const out = Buffer.alloc(h * stride);
  let p = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[p++];
    const line = raw.subarray(p, p + stride); p += stride;
    const cur = out.subarray(y * stride, y * stride + stride);
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? cur[i - ch] : 0;
      const b = prev ? prev[i] : 0;
      const c = (prev && i >= ch) ? prev[i - ch] : 0;
      let v = line[i];
      switch (f) {
        case 0: break;
        case 1: v += a; break;
        case 2: v += b; break;
        case 3: v += (a + b) >> 1; break;
        case 4: {
          const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
          v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c); break;
        }
      }
      cur[i] = v & 255;
    }
  }
  return { w, h, ch, data: out };
}

const path = process.argv[2];
const T = Number(process.argv[3] ?? 0);   // luma threshold, 0 = exact black
const { w, h, ch, data } = readPNG(path);

const isBlack = (x, y) => {
  const o = (y * w + x) * ch;
  return data[o] <= T && data[o + 1] <= T && data[o + 2] <= T;
};

// connected components (flood fill, 4-neighbour) over black pixels
const seen = new Uint8Array(w * h);
const comps = [];
const stack = new Int32Array(w * h);
for (let y = 0; y < h; y++) {
  for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (seen[i] || !isBlack(x, y)) continue;
    let sp = 0; stack[sp++] = i; seen[i] = 1;
    let n = 0, x0 = x, x1 = x, y0 = y, y1 = y;
    while (sp > 0) {
      const c = stack[--sp];
      const cx = c % w, cy = (c / w) | 0;
      n++;
      if (cx < x0) x0 = cx; if (cx > x1) x1 = cx;
      if (cy < y0) y0 = cy; if (cy > y1) y1 = cy;
      if (cx > 0 && !seen[c - 1] && isBlack(cx - 1, cy)) { seen[c - 1] = 1; stack[sp++] = c - 1; }
      if (cx < w - 1 && !seen[c + 1] && isBlack(cx + 1, cy)) { seen[c + 1] = 1; stack[sp++] = c + 1; }
      if (cy > 0 && !seen[c - w] && isBlack(cx, cy - 1)) { seen[c - w] = 1; stack[sp++] = c - w; }
      if (cy < h - 1 && !seen[c + w] && isBlack(cx, cy + 1)) { seen[c + w] = 1; stack[sp++] = c + w; }
    }
    if (n >= 200) comps.push({ n, x0, y0, x1, y1, fill: n / (((x1 - x0 + 1) * (y1 - y0 + 1)) || 1) });
  }
}
comps.sort((a, b) => b.n - a.n);
let total = 0; for (let i = 0; i < w * h; i++) if (seen[i]) total++;
console.log(JSON.stringify({
  file: path, w, h, threshold: T,
  blackPixels: total, blackPct: +(100 * total / (w * h)).toFixed(3),
  blobs: comps.slice(0, 8).map(c => ({
    px: c.n, box: [c.x0, c.y0, c.x1, c.y1],
    wh: [c.x1 - c.x0 + 1, c.y1 - c.y0 + 1],
    centre: [((c.x0 + c.x1) / 2) | 0, ((c.y0 + c.y1) / 2) | 0],
    rectFill: +c.fill.toFixed(3),
  })),
}, null, 2));
