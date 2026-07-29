// Offline model of StageArt._makeSkyTexture + ACES + sRGB so the sky palette can be tuned
// without a browser round-trip. Keep the maths in sync with src/world/StageArt.js by hand.
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/world/StageArt.js', import.meta.url), 'utf8');

// --- pull SKY_STOPS straight out of the source so the model can never drift ---
const stopsSrc = src.match(/const SKY_STOPS = \[([\s\S]*?)\n\];/)[1];
const SKY_STOPS = [...stopsSrc.matchAll(/\[\s*(-?[\d.]+)\s*,\s*(0x[0-9a-fA-F]+)\s*\]/g)]
  .map((m) => [parseFloat(m[1]), parseInt(m[2], 16)]);
// --- and the glow constants ---
const glowM = src.match(/const glow = Math\.pow\(clamp01\(1 - ang \/ ([\d.]+)\), ([\d.]+)\);\s*\n\s*r \+= ([\d.]+) \* glow; g \+= ([\d.]+) \* glow; b \+= ([\d.]+) \* glow;/);
const GR = parseFloat(glowM[1]), GP = parseFloat(glowM[2]);
const GA = [parseFloat(glowM[3]), parseFloat(glowM[4]), parseFloat(glowM[5])];

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const lerp = (a, b, t) => a + (b - a) * t;
const smoothstep = (e0, e1, x) => { const t = clamp01((x - e0) / (e1 - e0 || 1e-9)); return t * t * (3 - 2 * t); };
function h1(i, seed) {
  let h = Math.imul(i | 0, 0x27d4eb2d) ^ Math.imul(seed | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function n2(x, y, seed) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const fx = x - xi, fy = y - yi;
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
  const a = h1(xi + yi * 7919, seed), b = h1(xi + 1 + yi * 7919, seed);
  const c = h1(xi + (yi + 1) * 7919, seed), d = h1(xi + 1 + (yi + 1) * 7919, seed);
  const top = a + (b - a) * ux, bot = c + (d - c) * ux;
  return top + (bot - top) * uy;
}
function fbm2(x, y, oct, seed) {
  let s = 0, a = 0.5, n = 0, fx = x, fy = y;
  for (let i = 0; i < oct; i++) { s += a * n2(fx, fy, seed + i * 131); n += a; a *= 0.5; fx *= 2.03; fy *= 2.03; }
  return s / n;
}
function stopColor(stops, e, out) {
  let i = 0;
  while (i < stops.length - 2 && e > stops[i + 1][0]) i++;
  const a = stops[i], b = stops[i + 1];
  const t = clamp01((e - a[0]) / (b[0] - a[0] || 1e-6));
  const s = t * t * (3 - 2 * t);
  out[0] = lerp((a[1] >> 16) & 255, (b[1] >> 16) & 255, s);
  out[1] = lerp((a[1] >> 8) & 255, (b[1] >> 8) & 255, s);
  out[2] = lerp(a[1] & 255, b[1] & 255, s);
  return out;
}

const uSun = 0.8192, eSun = 0.075;

export function skyByte(u, e) {
  const rgb = [0, 0, 0];
  stopColor(SKY_STOPS, e, rgb);
  let r = rgb[0], g = rgb[1], b = rgb[2];
  let du = Math.abs(u - uSun); if (du > 0.5) du = 1 - du;
  const dx = du * 6.283;
  const ang = Math.sqrt(dx * dx + (e - eSun) * (e - eSun) * 4.0);
  const glow = Math.pow(clamp01(1 - ang / GR), GP);
  r += GA[0] * glow; g += GA[1] * glow; b += GA[2] * glow;
  if (e > 0.01) {
    const cn = fbm2(u * 22 + e * 3.0, e * 26, 4, 771);
    const cov = smoothstep(0.52, 0.78, cn) * smoothstep(0.01, 0.16, e) * (1 - smoothstep(0.42, 0.85, e));
    const lit = clamp01(0.35 + glow * 2.4);
    r = lerp(r, lerp(96, 255, lit), cov * 0.5);
    g = lerp(g, lerp(78, 196, lit), cov * 0.5);
    b = lerp(b, lerp(104, 150, lit), cov * 0.5);
  }
  if (e < -0.015) {
    const t = smoothstep(-0.02, -0.30, e);
    const cn = fbm2(u * 15, (-e) * 13 + 4.0, 5, 313);
    const lump = clamp01(cn * 1.35 - 0.18);
    const lit = clamp01(0.30 + glow * 2.0 + lump * 0.55) * (1 - smoothstep(0.28, 0.95, -e) * 0.62);
    const cr = lerp(74, 236, lit), cg = lerp(52, 168, lit), cb = lerp(66, 118, lit);
    const k = t * clamp01(0.35 + lump * 0.95);
    r = lerp(r, cr, k); g = lerp(g, cg, k); b = lerp(b, cb, k);
  }
  return [r, g, b];
}

const s2l = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const l2s = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
const IN = [[0.59719, 0.35458, 0.04823], [0.07600, 0.90834, 0.01566], [0.02840, 0.13383, 0.83777]];
const OUT = [[1.60475, -0.53108, -0.07367], [-0.10208, 1.10813, -0.00605], [-0.00327, -0.07276, 1.07602]];
const mul = (M, v) => M.map((row) => row[0] * v[0] + row[1] * v[1] + row[2] * v[2]);
function aces(c, exposure) {
  let v = c.map((x) => x * exposure / 0.6);
  v = mul(IN, v);
  v = v.map((x) => (x * (x + 0.0245786) - 0.000090537) / (x * (0.983729 * x + 0.432951) + 0.238081));
  v = mul(OUT, v);
  return v.map((x) => clamp01(x));
}

export function skyScreen(u, e, exposure = 0.88) {
  const b = skyByte(u, e);
  const lin = b.map((x) => s2l(clamp01(x / 255)));
  const tm = aces(lin, exposure);
  return tm.map((x) => Math.round(l2s(x) * 255));
}
const luma = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const satv = ([r, g, b]) => { const mx = Math.max(r, g, b); return mx < 1 ? 0 : (mx - Math.min(r, g, b)) / mx; };

if (import.meta.url === `file://${process.argv[1]}`) {
  // screen y -> elevation, from tools/_caminfo.mjs on match_idle 1920x1080
  const YE = [[480, 0.0022], [540, -0.0290], [600, -0.0615], [660, -0.0930], [700, -0.1142], [760, -0.1450], [820, -0.1760], [880, -0.2068]];
  const XU = [[60, 0.8206], [400, 0.7900], [700, 0.7630], [1000, 0.7360], [1300, 0.7095], [1600, 0.6840], [1880, 0.6600]];
  console.log('  y\\x  ' + XU.map(([x]) => String(x).padStart(6)).join(''));
  for (const [y, e] of YE) {
    const row = XU.map(([, u]) => String(Math.round(luma(skyScreen(u, e)))).padStart(6)).join('');
    console.log(String(y).padStart(5) + ' ' + row);
  }
  console.log('sat:');
  for (const [y, e] of YE) {
    const row = XU.map(([, u]) => satv(skyScreen(u, e)).toFixed(2).padStart(6)).join('');
    console.log(String(y).padStart(5) + ' ' + row);
  }
}
