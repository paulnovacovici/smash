// ui/HUD.js — the in-match 2D interface.
//
// Smash-style bottom bar: one glass panel per fighter with a procedurally drawn emblem,
// port tag, name, animating stock icons and the big hue-shifting damage percentage.
// Plus: combo meter, danger pulse, off-screen indicators, KO / countdown / GAME banners.
//
// VIEW layer. Reads the sim, never mutates it. Everything is driven by CSS transforms and
// opacity — no layout is touched after mount, so the bar costs nothing per frame.
import * as THREE from 'three';
import { Events } from '../core/Events.js';

/* ------------------------------------------------------------------ palette */

export const PORT_COLORS = [
  { id: 'p1', tag: 'P1', base: '#ff3b46', hi: '#ffa3a8', deep: '#5d0a10' },
  { id: 'p2', tag: 'P2', base: '#2f8bff', hi: '#a8cfff', deep: '#062a5c' },
  { id: 'p3', tag: 'P3', base: '#ffc21e', hi: '#ffe9a3', deep: '#5c3f00' },
  { id: 'p4', tag: 'P4', base: '#37d96d', hi: '#a9f5c3', deep: '#054a22' },
];

export const portColor = (p) => PORT_COLORS[((p | 0) % 4 + 4) % 4];

/* ------------------------------------------------------------- colour utils */

function hex2rgb(h) {
  if (typeof h !== 'string') return [255, 255, 255];
  let s = h.trim().replace('#', '');
  if (s.length === 3) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
  const n = parseInt(s, 16);
  if (!Number.isFinite(n)) return [255, 255, 255];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const clamp01 = (v) => clamp(v, 0, 1);
function mixRGB(a, b, t) {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}
function css(rgb, a) {
  const r = Math.round(clamp(rgb[0], 0, 255)), g = Math.round(clamp(rgb[1], 0, 255)), b = Math.round(clamp(rgb[2], 0, 255));
  return a === undefined ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${a})`;
}
function shade(hex, t) { // t<0 darken, t>0 lighten
  const c = hex2rgb(hex);
  return css(t >= 0 ? mixRGB(c, [255, 255, 255], t) : mixRGB(c, [4, 5, 9], -t));
}

// white -> yellow -> orange -> deep red, exactly like the classic damage readout
const DMG_STOPS = [
  [0, [255, 255, 255]],
  [30, [255, 244, 186]],
  [60, [255, 214, 92]],
  [90, [255, 154, 48]],
  [120, [255, 84, 44]],
  [160, [232, 32, 26]],
  [220, [150, 8, 12]],
];
function damageColor(d) {
  const v = clamp(d, 0, 260);
  for (let i = 1; i < DMG_STOPS.length; i++) {
    if (v <= DMG_STOPS[i][0] || i === DMG_STOPS.length - 1) {
      const a = DMG_STOPS[i - 1], b = DMG_STOPS[i];
      const t = clamp01((v - a[0]) / Math.max(1e-3, b[0] - a[0]));
      return mixRGB(a[1], b[1], t);
    }
  }
  return [255, 255, 255];
}

/* ------------------------------------------------------- procedural emblems */

const _emblemCache = new Map();

function hashStr(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h >>> 0;
}

function glyphFamily(charDef) {
  const key = `${charDef?.id || ''} ${charDef?.archetype || ''} ${charDef?.title || ''}`.toLowerCase();
  if (/ember|fire|flame|burn|cinder|rush/.test(key)) return 'flame';
  if (/frost|ice|glaci|snow|chill|zon/.test(key)) return 'shard';
  if (/bolt|volt|spark|thunder|storm|speed|swift/.test(key)) return 'bolt';
  if (/titan|stone|iron|heavy|guard|golem|grap/.test(key)) return 'aegis';
  return ['flame', 'shard', 'bolt', 'aegis'][hashStr(key) % 4];
}

function pathFlame(ctx, S) {
  const c = S * 0.5;
  ctx.beginPath();
  ctx.moveTo(c, S * 0.10);
  ctx.bezierCurveTo(c + S * 0.20, S * 0.28, c + S * 0.06, S * 0.34, c + S * 0.12, S * 0.46);
  ctx.bezierCurveTo(c + S * 0.30, S * 0.40, c + S * 0.30, S * 0.66, c + S * 0.20, S * 0.76);
  ctx.bezierCurveTo(c + S * 0.13, S * 0.86, c - S * 0.13, S * 0.88, c - S * 0.20, S * 0.76);
  ctx.bezierCurveTo(c - S * 0.32, S * 0.58, c - S * 0.20, S * 0.40, c - S * 0.10, S * 0.30);
  ctx.bezierCurveTo(c - S * 0.11, S * 0.22, c - S * 0.06, S * 0.16, c, S * 0.10);
  ctx.closePath();
}
function pathShard(ctx, S) {
  const c = S * 0.5;
  ctx.beginPath();
  ctx.moveTo(c, S * 0.08);
  ctx.lineTo(c + S * 0.26, S * 0.30);
  ctx.lineTo(c + S * 0.20, S * 0.72);
  ctx.lineTo(c, S * 0.92);
  ctx.lineTo(c - S * 0.20, S * 0.72);
  ctx.lineTo(c - S * 0.26, S * 0.30);
  ctx.closePath();
}
function pathBolt(ctx, S) {
  ctx.beginPath();
  ctx.moveTo(S * 0.62, S * 0.07);
  ctx.lineTo(S * 0.30, S * 0.50);
  ctx.lineTo(S * 0.48, S * 0.50);
  ctx.lineTo(S * 0.36, S * 0.93);
  ctx.lineTo(S * 0.72, S * 0.44);
  ctx.lineTo(S * 0.53, S * 0.44);
  ctx.lineTo(S * 0.70, S * 0.07);
  ctx.closePath();
}
function pathAegis(ctx, S) {
  const c = S * 0.5;
  ctx.beginPath();
  ctx.moveTo(c, S * 0.08);
  ctx.lineTo(c + S * 0.30, S * 0.20);
  ctx.lineTo(c + S * 0.27, S * 0.58);
  ctx.bezierCurveTo(c + S * 0.24, S * 0.78, c + S * 0.10, S * 0.88, c, S * 0.94);
  ctx.bezierCurveTo(c - S * 0.10, S * 0.88, c - S * 0.24, S * 0.78, c - S * 0.27, S * 0.58);
  ctx.lineTo(c - S * 0.30, S * 0.20);
  ctx.closePath();
}
const GLYPHS = { flame: pathFlame, shard: pathShard, bolt: pathBolt, aegis: pathAegis };

/**
 * Draw a bold graphic emblem for a character straight from its design palette.
 * Deliberately a crest, not a portrait render: reads at 40px and at 320px.
 */
function drawEmblem(ctx, S, charDef) {
  const pal = charDef?.design?.palette || {};
  const primary = pal.primary || '#ff5a2b';
  const secondary = pal.secondary || '#241a2c';
  const accent = pal.accent || '#ffd166';
  const emissive = pal.emissive || primary;
  const fam = glyphFamily(charDef);

  ctx.clearRect(0, 0, S, S);

  // 1. base plate
  const bg = ctx.createLinearGradient(0, 0, S, S);
  bg.addColorStop(0, shade(secondary, 0.12));
  bg.addColorStop(0.52, shade(secondary, -0.42));
  bg.addColorStop(1, '#05060a');
  ctx.fillStyle = bg; ctx.fillRect(0, 0, S, S);

  // 2. sunburst wedges
  ctx.save();
  ctx.translate(S * 0.5, S * 0.56);
  for (let i = 0; i < 14; i++) {
    const a0 = (i / 14) * Math.PI * 2, a1 = a0 + Math.PI / 14;
    ctx.beginPath(); ctx.moveTo(0, 0);
    ctx.arc(0, 0, S * 0.95, a0, a1); ctx.closePath();
    ctx.fillStyle = i % 2 ? 'rgba(255,255,255,0.035)' : 'rgba(0,0,0,0.10)';
    ctx.fill();
  }
  ctx.restore();

  // 3. coloured halo behind the glyph
  const halo = ctx.createRadialGradient(S * 0.5, S * 0.55, S * 0.04, S * 0.5, S * 0.55, S * 0.56);
  halo.addColorStop(0, css(hex2rgb(emissive), 0.55));
  halo.addColorStop(0.45, css(hex2rgb(primary), 0.22));
  halo.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = halo; ctx.fillRect(0, 0, S, S);

  // 4. diagonal accent band
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(-S * 0.1, S * 0.70); ctx.lineTo(S * 1.1, S * 0.52);
  ctx.lineTo(S * 1.1, S * 0.64); ctx.lineTo(-S * 0.1, S * 0.82);
  ctx.closePath();
  ctx.fillStyle = css(hex2rgb(primary), 0.20); ctx.fill();
  ctx.restore();

  // 5. dashed ring
  ctx.save();
  ctx.translate(S * 0.5, S * 0.55);
  ctx.lineWidth = Math.max(1, S * 0.014);
  ctx.strokeStyle = css(hex2rgb(accent), 0.55);
  ctx.setLineDash([S * 0.055, S * 0.045]);
  ctx.beginPath(); ctx.arc(0, 0, S * 0.415, 0, Math.PI * 2); ctx.stroke();
  ctx.setLineDash([]);
  ctx.lineWidth = Math.max(1, S * 0.008);
  ctx.strokeStyle = 'rgba(255,255,255,0.16)';
  ctx.beginPath(); ctx.arc(0, 0, S * 0.455, 0, Math.PI * 2); ctx.stroke();
  ctx.restore();

  // 6. the glyph — dark outline, gradient face, top bevel
  const drawPath = GLYPHS[fam] || pathAegis;
  ctx.save();
  ctx.shadowColor = css(hex2rgb(emissive), 0.85);
  ctx.shadowBlur = S * 0.16;
  drawPath(ctx, S);
  ctx.lineJoin = 'round'; ctx.lineCap = 'round';
  ctx.lineWidth = S * 0.085;
  ctx.strokeStyle = 'rgba(4,4,8,0.92)';
  ctx.stroke();
  ctx.shadowBlur = 0;

  const face = ctx.createLinearGradient(0, S * 0.06, 0, S * 0.96);
  face.addColorStop(0, '#ffffff');
  face.addColorStop(0.16, shade(accent, 0.35));
  face.addColorStop(0.42, accent);
  face.addColorStop(0.62, primary);
  face.addColorStop(1, shade(primary, -0.55));
  ctx.fillStyle = face;
  ctx.fill();

  // bevel: clip to the glyph, lay a bright wedge across the upper-left
  ctx.save();
  ctx.clip();
  const bev = ctx.createLinearGradient(0, 0, S * 0.75, S * 0.85);
  bev.addColorStop(0, 'rgba(255,255,255,0.55)');
  bev.addColorStop(0.42, 'rgba(255,255,255,0.06)');
  bev.addColorStop(0.58, 'rgba(0,0,0,0.10)');
  bev.addColorStop(1, 'rgba(0,0,0,0.42)');
  ctx.fillStyle = bev; ctx.fillRect(0, 0, S, S);
  ctx.restore();

  // inner rim light
  ctx.lineWidth = S * 0.016;
  ctx.strokeStyle = 'rgba(255,255,255,0.42)';
  ctx.stroke();
  ctx.restore();

  // 7. gloss sweep
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(0, 0); ctx.lineTo(S, 0); ctx.lineTo(0, S * 0.92); ctx.closePath();
  const gl = ctx.createLinearGradient(0, 0, S * 0.7, S * 0.7);
  gl.addColorStop(0, 'rgba(255,255,255,0.16)');
  gl.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = gl; ctx.fill();
  ctx.restore();

  // 8. vignette + frame
  const vg = ctx.createRadialGradient(S * 0.5, S * 0.5, S * 0.22, S * 0.5, S * 0.5, S * 0.78);
  vg.addColorStop(0, 'rgba(0,0,0,0)');
  vg.addColorStop(1, 'rgba(0,0,0,0.62)');
  ctx.fillStyle = vg; ctx.fillRect(0, 0, S, S);
  ctx.lineWidth = Math.max(1, S * 0.012);
  ctx.strokeStyle = 'rgba(255,255,255,0.16)';
  ctx.strokeRect(ctx.lineWidth * 0.5, ctx.lineWidth * 0.5, S - ctx.lineWidth, S - ctx.lineWidth);
}

/** Cached data-URL of a character emblem. Safe to call every mount. */
export function emblemURL(charDef, size = 160) {
  const key = `${charDef?.id || 'x'}@${size}`;
  const hit = _emblemCache.get(key);
  if (hit) return hit;
  let url = '';
  try {
    const dpr = Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
    const cv = document.createElement('canvas');
    cv.width = Math.round(size * dpr); cv.height = Math.round(size * dpr);
    const ctx = cv.getContext('2d');
    ctx.scale(dpr, dpr);
    drawEmblem(ctx, size, charDef);
    url = cv.toDataURL('image/png');
  } catch (e) { url = ''; }
  _emblemCache.set(key, url);
  return url;
}

/* --------------------------------------------------------------------- CSS */

const CSS_ID = 'smash-hud-css';
const CSS = `
#${CSS_ID}-scope{}
.sh-root{
  position:absolute; inset:0; pointer-events:none; overflow:hidden;
  --sh-ui:"Helvetica Neue",Inter,system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;
  --sh-blk:"Arial Black","Helvetica Neue",Impact,system-ui,sans-serif;
  font-family:var(--sh-ui);
  -webkit-font-smoothing:antialiased; text-rendering:optimizeLegibility;
  contain:layout style;
}

/* ----------------------------------------------------------- the bottom bar */
.sh-bar{
  position:absolute; left:50%; bottom:22px;
  display:flex; gap:16px; align-items:flex-end;
  transform:translate3d(-50%,0,0) scale(var(--sh-scale,1));
  transform-origin:50% 100%;
}
.sh-panel{
  position:relative; width:266px; height:104px;
  filter:drop-shadow(0 16px 26px rgba(0,0,0,.62)) drop-shadow(0 2px 0 rgba(0,0,0,.5));
  will-change:transform;
}
.sh-body{
  position:absolute; inset:0;
  clip-path:polygon(16px 0, 100% 0, calc(100% - 16px) 100%, 0 100%);
  background:
    linear-gradient(168deg, rgba(30,35,48,.92) 0%, rgba(12,15,22,.90) 46%, rgba(6,8,13,.94) 100%);
  overflow:hidden;
  animation:shPanelIn .62s cubic-bezier(.16,1.1,.3,1) both;
  animation-delay:var(--sh-d,0s);
}
@keyframes shPanelIn{
  0%{ opacity:0; transform:translate3d(0,54px,0) skewX(-8deg) scale(.86); }
  60%{ opacity:1; }
  100%{ opacity:1; transform:none; }
}
.sh-wash{
  position:absolute; inset:0;
  background:
    radial-gradient(120% 150% at 6% 120%, var(--pc-2) 0%, rgba(0,0,0,0) 62%),
    linear-gradient(to top, var(--pc-1) 0%, rgba(0,0,0,0) 46%);
  opacity:.9;
}
.sh-hatch{
  position:absolute; inset:0; opacity:.5;
  background:repeating-linear-gradient(115deg, rgba(255,255,255,.035) 0 1px, rgba(255,255,255,0) 1px 7px);
  mix-blend-mode:overlay;
}
.sh-top{
  position:absolute; left:0; right:0; top:0; height:2px;
  background:linear-gradient(90deg, rgba(255,255,255,0), var(--pc-hi), rgba(255,255,255,0));
  opacity:.85;
}
.sh-edge{
  position:absolute; left:0; right:0; bottom:0; height:4px;
  background:linear-gradient(90deg, var(--pc-deep), var(--pc), var(--pc-hi) 72%, var(--pc));
  box-shadow:0 0 16px 1px var(--pc-1);
}
.sh-gloss{
  position:absolute; left:-10%; top:-70%; width:60%; height:240%;
  background:linear-gradient(90deg, rgba(255,255,255,0), rgba(255,255,255,.10), rgba(255,255,255,0));
  transform:rotate(18deg) translate3d(0,0,0);
  animation:shSheen 7s cubic-bezier(.4,0,.2,1) infinite;
  animation-delay:var(--sh-d,0s);
}
@keyframes shSheen{ 0%,72%{ transform:rotate(18deg) translate3d(-160%,0,0);} 88%,100%{ transform:rotate(18deg) translate3d(400%,0,0);} }

/* portrait */
.sh-port{
  position:absolute; left:11px; top:12px; width:70px; height:70px;
  clip-path:polygon(50% 0,93% 25%,93% 75%,50% 100%,7% 75%,7% 25%);
  background:#0a0c12 center/cover no-repeat;
  box-shadow:inset 0 0 0 2px rgba(255,255,255,.10);
}
.sh-portring{
  position:absolute; left:8px; top:9px; width:76px; height:76px;
  clip-path:polygon(50% 0,93% 25%,93% 75%,50% 100%,7% 75%,7% 25%);
  background:linear-gradient(160deg,var(--pc-hi),var(--pc) 45%,var(--pc-deep));
  opacity:.95;
}
.sh-tag{
  position:absolute; left:6px; top:78px; padding:1px 7px 2px;
  font:900 11px/1.1 var(--sh-ui); letter-spacing:.12em; color:#fff;
  background:linear-gradient(180deg,var(--pc-hi),var(--pc));
  clip-path:polygon(4px 0,100% 0,calc(100% - 4px) 100%,0 100%);
  text-shadow:0 1px 0 rgba(0,0,0,.45);
}
.sh-name{
  position:absolute; left:94px; top:13px; right:12px;
  font:800 12px/1 var(--sh-ui); letter-spacing:.17em; text-transform:uppercase;
  color:rgba(255,255,255,.78); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
  text-shadow:0 1px 2px rgba(0,0,0,.8);
}
.sh-cpu{ color:var(--pc-hi); font-weight:900; letter-spacing:.12em; }

/* stocks */
.sh-stocks{ position:absolute; left:95px; top:31px; display:flex; gap:5px; height:11px; }
.sh-stock{
  width:11px; height:11px;
  clip-path:polygon(50% 0,100% 50%,50% 100%,0 50%);
  background:linear-gradient(160deg,#fff,var(--pc-hi) 38%,var(--pc) 70%,var(--pc-deep));
  box-shadow:0 0 8px var(--pc-1);
  transform-origin:50% 50%;
  transition:transform .42s cubic-bezier(.2,.9,.2,1), opacity .42s ease, filter .42s ease;
}
.sh-stock.lost{ transform:scale(2.6) rotate(45deg); opacity:0; filter:blur(4px) brightness(2.4); }

/* damage */
.sh-dmg{
  position:absolute; right:12px; bottom:2px;
  font:900 54px/1 var(--sh-blk); letter-spacing:-.045em;
  font-variant-numeric:tabular-nums; font-feature-settings:"tnum";
  color:var(--dc,#fff);
  text-shadow:
    0 3px 0 rgba(0,0,0,.55),
    0 0 var(--dgb,10px) var(--dg,rgba(255,255,255,.25)),
    0 0 calc(var(--dgb,10px) * 2.4) var(--dg,rgba(255,255,255,.18));
  transform-origin:100% 88%;
  will-change:transform;
  white-space:nowrap;
}
.sh-dmg .d{ font-size:.58em; letter-spacing:-.03em; }
.sh-dmg .p{ font-size:.5em; margin-left:.02em; opacity:.92; }

/* danger */
.sh-panel.danger .sh-body{ animation:shPanelIn .62s cubic-bezier(.16,1.1,.3,1) both, shDanger 1.05s ease-in-out infinite .62s; }
@keyframes shDanger{
  0%,100%{ box-shadow:inset 0 0 0 0 rgba(255,40,40,0); }
  50%{ box-shadow:inset 0 -26px 30px -18px rgba(255,52,36,.85), inset 0 0 0 1px rgba(255,90,60,.35); }
}
.sh-panel.danger .sh-edge{ box-shadow:0 0 24px 3px rgba(255,60,36,.85); }

/* combo */
.sh-combo{
  position:absolute; right:6px; top:-30px;
  padding:3px 12px 4px 10px;
  clip-path:polygon(9px 0,100% 0,calc(100% - 9px) 100%,0 100%);
  background:linear-gradient(180deg,#fff5d6,#ffb02e 42%,#e0500f);
  color:#26100a; font:900 15px/1 var(--sh-blk); letter-spacing:-.02em;
  box-shadow:0 6px 16px rgba(0,0,0,.55);
  transform:translate3d(0,10px,0) scale(.4); opacity:0;
  transition:transform .22s cubic-bezier(.14,1.5,.4,1), opacity .18s ease;
  will-change:transform;
}
.sh-combo b{ font-size:1.24em; }
.sh-combo i{ font-style:normal; font-size:.62em; letter-spacing:.14em; margin-left:4px; opacity:.8; }
.sh-combo.on{ transform:translate3d(0,0,0) scale(1); opacity:1; }

/* ------------------------------------------------- off-screen indicators */
.sh-offs{ position:absolute; inset:0; }
.sh-arrow{
  position:absolute; left:0; top:0; width:0; height:0;
  opacity:0; transition:opacity .18s ease; will-change:transform;
}
.sh-arrow.on{ opacity:1; }
.sh-arrow-in{ position:absolute; left:-30px; top:-30px; width:60px; height:60px; }
.sh-arrow-face{
  position:absolute; inset:3px; border-radius:50%;
  background:#0a0c12 center/cover no-repeat;
  box-shadow:inset 0 0 0 3px var(--pc), 0 6px 18px rgba(0,0,0,.6), 0 0 20px var(--pc-1);
}
.sh-arrow-tip{
  position:absolute; left:50%; top:50%; width:0; height:0;
  margin:-11px 0 0 -11px;
  border-left:11px solid transparent; border-right:11px solid transparent;
  border-bottom:22px solid var(--pc);
  filter:drop-shadow(0 0 6px var(--pc-1));
  transform-origin:50% 50%;
}
.sh-arrow-dist{
  position:absolute; left:50%; top:44px; transform:translateX(-50%);
  font:900 12px/1 var(--sh-ui); letter-spacing:.06em; color:#fff;
  text-shadow:0 1px 3px #000, 0 0 10px var(--pc-1); white-space:nowrap;
}

/* ------------------------------------------------------------- big banners */
.sh-banners{ position:absolute; inset:0; }
.sh-banner,.sh-count{
  position:absolute; inset:0; display:grid; place-items:center;
  text-align:center; opacity:0;
  transform-origin:50% 50%;
  will-change:transform,opacity;
}
.sh-ko{
  font:900 168px/0.86 var(--sh-blk); letter-spacing:-.06em;
  color:#fff;
  text-shadow:
    0 0 4px rgba(0,0,0,.9), 0 8px 0 rgba(0,0,0,.55),
    0 0 44px rgba(255,90,40,.9), 0 0 110px rgba(255,40,20,.6);
  transform-origin:50% 50%;
}
.sh-ko .who{
  display:block; margin-top:6px;
  font:900 30px/1 var(--sh-blk); letter-spacing:.22em;
  color:var(--pc,#fff); text-shadow:0 3px 0 rgba(0,0,0,.7), 0 0 24px var(--pc-1);
}
.sh-banner.play{ animation:shKO 1.5s cubic-bezier(.2,.9,.25,1) both; }
@keyframes shKO{
  0%{ opacity:0; transform:scale(4) rotate(-11deg) translate3d(0,0,0); filter:blur(14px); }
  12%{ opacity:1; transform:scale(.94) rotate(-4deg); filter:blur(0); }
  20%{ transform:scale(1.08) rotate(-4deg); }
  28%{ transform:scale(1) rotate(-4deg); }
  74%{ opacity:1; transform:scale(1.02) rotate(-4deg); }
  100%{ opacity:0; transform:scale(1.5) rotate(-4deg) translate3d(0,-70px,0); filter:blur(8px); }
}
.sh-game{
  font:900 150px/0.9 var(--sh-blk); letter-spacing:.02em;
  background:linear-gradient(180deg,#fffdf6 0%,#ffe6a8 30%,#ffab26 52%,#a8500b 60%,#ffc760 78%,#fff3d0 100%);
  -webkit-background-clip:text; background-clip:text; color:transparent;
  filter:drop-shadow(0 6px 0 rgba(0,0,0,.6)) drop-shadow(0 0 40px rgba(255,170,50,.75));
}
.sh-banner.playgame{ animation:shGame 2.4s cubic-bezier(.2,.9,.25,1) both; }
@keyframes shGame{
  0%{ opacity:0; transform:scale(.2) rotate(6deg); filter:blur(18px); }
  14%{ opacity:1; transform:scale(1.12) rotate(0); filter:blur(0); }
  22%{ transform:scale(1); }
  86%{ opacity:1; transform:scale(1.03); }
  100%{ opacity:0; transform:scale(1.24); }
}
.sh-count{
  font:900 190px/1 var(--sh-blk); letter-spacing:-.05em; color:#fff;
  text-shadow:0 0 6px rgba(0,0,0,.85), 0 10px 0 rgba(0,0,0,.5), 0 0 70px rgba(120,190,255,.75);
}
.sh-count.go{
  font-size:210px; letter-spacing:-.02em;
  color:#fff;
  text-shadow:0 0 6px rgba(0,0,0,.85), 0 10px 0 rgba(0,0,0,.5), 0 0 80px rgba(255,190,80,.95);
}
.sh-count.play{ animation:shCount .95s cubic-bezier(.2,.85,.25,1) both; }
@keyframes shCount{
  0%{ opacity:0; transform:scale(3.1); filter:blur(12px); }
  16%{ opacity:1; transform:scale(1); filter:blur(0); }
  22%{ transform:scale(1.07); }
  30%{ transform:scale(1); }
  70%{ opacity:1; transform:scale(1); }
  100%{ opacity:0; transform:scale(.55); }
}
.sh-ring{
  position:absolute; left:50%; top:50%; width:220px; height:220px; margin:-110px 0 0 -110px;
  border-radius:50%; border:4px solid rgba(255,255,255,.55); opacity:0;
}
.sh-count.play .sh-ring{ animation:shRing .95s cubic-bezier(.15,.8,.3,1) both; }
@keyframes shRing{ 0%{ opacity:.9; transform:scale(.25);} 70%{opacity:0; transform:scale(2.2);} 100%{opacity:0; transform:scale(2.4);} }

@media (max-width:1100px){ .sh-ko{font-size:120px;} .sh-count{font-size:140px;} .sh-game{font-size:104px;} }
`;

function injectCSS() {
  if (typeof document === 'undefined') return;
  if (document.getElementById(CSS_ID)) return;
  const s = document.createElement('style');
  s.id = CSS_ID;
  s.textContent = CSS;
  document.head.appendChild(s);
}

/* --------------------------------------------------------------- the HUD */

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();

export class HUD {
  constructor(root) {
    injectCSS();
    this.root = root;
    this.el = document.createElement('div');
    this.el.className = 'sh-root';
    this.el.innerHTML = `
      <div class="sh-offs"></div>
      <div class="sh-bar"></div>
      <div class="sh-banners">
        <div class="sh-banner"></div>
        <div class="sh-count"><span class="sh-ring"></span><span class="sh-cval"></span></div>
      </div>`;
    this.offsEl = this.el.querySelector('.sh-offs');
    this.barEl = this.el.querySelector('.sh-bar');
    this.bannerEl = this.el.querySelector('.sh-banner');
    this.countEl = this.el.querySelector('.sh-count');
    this.countVal = this.el.querySelector('.sh-cval');
    root?.appendChild(this.el);

    this.panels = [];
    this.arrows = [];
    this.mounted = false;
    this._t = 0;
    this._bannerT = 0;
    this._countT = 0;

    // arrow pool (4)
    for (let i = 0; i < 4; i++) {
      const a = document.createElement('div');
      a.className = 'sh-arrow';
      a.innerHTML = `<div class="sh-arrow-in">
          <div class="sh-arrow-tip"></div>
          <div class="sh-arrow-face"></div>
          <div class="sh-arrow-dist">0m</div>
        </div>`;
      this.offsEl.appendChild(a);
      this.arrows.push({
        el: a,
        tip: a.querySelector('.sh-arrow-tip'),
        face: a.querySelector('.sh-arrow-face'),
        dist: a.querySelector('.sh-arrow-dist'),
        on: false, lastDist: -1, bg: '',
      });
    }

    this._onResize = () => this._layout();
    window.addEventListener('resize', this._onResize);

    this._offs = [
      Events.on('ko', (e) => this._onKO(e)),
      Events.on('countdown', (e) => this._onCount(e)),
      Events.on('matchStart', () => this._onGo()),
      Events.on('matchEnd', () => this._onGame()),
      Events.on('hit', (e) => this._onHit(e)),
      Events.on('shieldBreak', (e) => this._onShieldBreak(e)),
    ];
  }

  /* ------------------------------------------------------------- mounting */

  mount(fighters) {
    this.unmount();
    const list = fighters || [];
    for (let i = 0; i < list.length; i++) this.panels.push(this._makePanel(list[i], i));
    this.mounted = true;
    this._layout();
  }

  unmount() {
    for (const p of this.panels) p.el.remove();
    this.panels.length = 0;
    this.mounted = false;
    for (const a of this.arrows) { a.el.classList.remove('on'); a.on = false; }
  }

  dispose() {
    this.unmount();
    for (const off of this._offs) off?.();
    this._offs.length = 0;
    window.removeEventListener('resize', this._onResize);
    clearTimeout(this._bannerT); clearTimeout(this._countT);
    this.el.remove();
  }

  _makePanel(f, index) {
    const pc = portColor(f.port ?? index);
    const el = document.createElement('div');
    el.className = 'sh-panel';
    el.style.setProperty('--pc', pc.base);
    el.style.setProperty('--pc-hi', pc.hi);
    el.style.setProperty('--pc-deep', pc.deep);
    el.style.setProperty('--pc-1', css(hex2rgb(pc.base), 0.42));
    el.style.setProperty('--pc-2', css(hex2rgb(pc.base), 0.30));
    el.style.setProperty('--sh-d', `${index * 0.075}s`);

    const maxStocks = Math.max(1, f.stocks | 0);
    let stockHTML = '';
    for (let i = 0; i < Math.min(9, maxStocks); i++) stockHTML += '<i class="sh-stock"></i>';

    const isCPU = !!f.cpu;
    const name = (f.name || f.char?.name || f.charId || 'FIGHTER');

    el.innerHTML = `
      <div class="sh-body">
        <div class="sh-wash"></div>
        <div class="sh-hatch"></div>
        <div class="sh-gloss"></div>
        <div class="sh-top"></div>
        <div class="sh-portring"></div>
        <div class="sh-port"></div>
        <div class="sh-tag">${pc.tag}</div>
        <div class="sh-name">${escapeHTML(name)}${isCPU ? ` <span class="sh-cpu">CPU${f.cpu?.level ? ' ' + f.cpu.level : ''}</span>` : ''}</div>
        <div class="sh-stocks">${stockHTML}</div>
        <div class="sh-dmg"><span class="i">0</span><span class="d">.0</span><span class="p">%</span></div>
        <div class="sh-edge"></div>
      </div>
      <div class="sh-combo"><b>0</b><i>COMBO</i></div>`;

    const portEl = el.querySelector('.sh-port');
    const url = emblemURL(f.char || { id: f.charId }, 160);
    if (url) portEl.style.backgroundImage = `url(${url})`;

    this.barEl.appendChild(el);

    return {
      f, el, pc,
      emblem: url,
      body: el.querySelector('.sh-body'),
      dmg: el.querySelector('.sh-dmg'),
      dInt: el.querySelector('.sh-dmg .i'),
      dDec: el.querySelector('.sh-dmg .d'),
      stocks: Array.from(el.querySelectorAll('.sh-stock')),
      combo: el.querySelector('.sh-combo'),
      comboNum: el.querySelector('.sh-combo b'),
      lastDamage: 0, lastInt: '0', lastDec: '.0',
      pop: 0, shake: 0, shakePh: 0, panelShake: 0,
      lastStocks: maxStocks, lastCombo: 0, danger: false,
      lastColor: '',
    };
  }

  _layout() {
    const n = Math.max(1, this.panels.length);
    const w = window.innerWidth || 1920;
    const need = n * 266 + (n - 1) * 16 + 48;
    const scale = Math.min(1, w / need);
    this.barEl.style.setProperty('--sh-scale', scale.toFixed(4));
  }

  /* --------------------------------------------------------------- events */

  _onHit(e) {
    const p = this._panelFor(e?.victim);
    if (!p) return;
    const s = clamp01((e?.kb || 0) / 130);
    p.shake = 1; p.shakePh = 0;
    p.panelShake = 0.45 + s * 0.55;
    p.pop = 1;
  }

  _onShieldBreak(e) {
    const p = this._panelFor(e?.fighter);
    if (p) { p.panelShake = 1; p.shake = 1; }
  }

  _panelFor(f) {
    if (!f) return null;
    for (let i = 0; i < this.panels.length; i++) if (this.panels[i].f === f) return this.panels[i];
    return null;
  }

  _onKO(e) {
    const f = e?.fighter;
    const pc = portColor(f?.port ?? 0);
    const el = this.bannerEl;
    el.style.setProperty('--pc', pc.base);
    el.style.setProperty('--pc-1', css(hex2rgb(pc.base), 0.55));
    el.innerHTML = `<div class="sh-ko">KO!<span class="who">${escapeHTML(f?.name || '')}</span></div>`;
    el.className = 'sh-banner';
    void el.offsetWidth;
    el.classList.add('play');
    clearTimeout(this._bannerT);
    this._bannerT = setTimeout(() => { el.className = 'sh-banner'; el.innerHTML = ''; }, 1550);
  }

  _onGame() {
    const el = this.bannerEl;
    el.innerHTML = `<div class="sh-game">GAME!</div>`;
    el.className = 'sh-banner';
    void el.offsetWidth;
    el.classList.add('playgame');
    clearTimeout(this._bannerT);
    this._bannerT = setTimeout(() => { el.className = 'sh-banner'; el.innerHTML = ''; }, 2450);
  }

  _onCount(e) {
    const n = e?.n;
    if (!n || n > 3) return;
    this._showCount(String(n), false);
  }

  _onGo() { this._showCount('GO!', true); }

  _showCount(text, go) {
    const el = this.countEl;
    this.countVal.textContent = text;
    el.className = 'sh-count' + (go ? ' go' : '');
    void el.offsetWidth;
    el.classList.add('play');
    clearTimeout(this._countT);
    this._countT = setTimeout(() => { el.className = 'sh-count' + (go ? ' go' : ''); }, go ? 1000 : 960);
  }

  /* --------------------------------------------------------------- update */

  update(fighters, match, dt) {
    if (!this.mounted) return;
    const d = Math.min(0.05, Math.max(0, dt || 0));
    this._t += d;

    for (let i = 0; i < this.panels.length; i++) {
      const p = this.panels[i];
      const f = p.f;
      if (!f) continue;

      // --- damage number -------------------------------------------------
      const dmg = Math.max(0, f.damage || 0);
      if (Math.abs(dmg - p.lastDamage) > 0.001) {
        if (dmg > p.lastDamage) { p.pop = 1; if (p.shake < 0.6) p.shake = Math.min(1, 0.35 + (dmg - p.lastDamage) * 0.05); }
        else p.pop = Math.max(p.pop, 0.7);
        p.lastDamage = dmg;

        const txt = dmg.toFixed(1);
        const dot = txt.indexOf('.');
        const si = txt.slice(0, dot), sd = txt.slice(dot);
        if (si !== p.lastInt) { p.dInt.textContent = si; p.lastInt = si; }
        if (sd !== p.lastDec) { p.dDec.textContent = sd; p.lastDec = sd; }

        const rgb = damageColor(dmg);
        const key = `${rgb[0] | 0},${rgb[1] | 0},${rgb[2] | 0}`;
        if (key !== p.lastColor) {
          p.lastColor = key;
          p.dmg.style.setProperty('--dc', css(rgb));
          p.dmg.style.setProperty('--dg', css(mixRGB(rgb, [255, 140, 60], 0.25), 0.28 + clamp01(dmg / 180) * 0.6));
          p.dmg.style.setProperty('--dgb', `${(8 + clamp01(dmg / 180) * 26).toFixed(1)}px`);
        }
      }

      // decay pop / shake
      if (p.pop > 0) p.pop = Math.max(0, p.pop - d * 4.6);
      if (p.shake > 0) { p.shake = Math.max(0, p.shake - d * 3.4); p.shakePh += d * 46; }
      if (p.panelShake > 0) p.panelShake = Math.max(0, p.panelShake - d * 4.2);

      const grow = 1 + clamp01(dmg / 175) * 0.30;
      const ease = p.pop * p.pop;
      const sc = grow * (1 + ease * 0.26);
      const sh = p.shake * p.shake;
      const sx = Math.sin(p.shakePh) * 7 * sh;
      const sy = Math.cos(p.shakePh * 1.37) * 4.5 * sh;
      p.dmg.style.transform = `translate3d(${sx.toFixed(2)}px,${sy.toFixed(2)}px,0) scale(${sc.toFixed(3)})`;

      // panel jolt
      if (p.panelShake > 0.001) {
        const q = p.panelShake * p.panelShake;
        const px = Math.sin(this._t * 61 + i) * 5 * q;
        const py = Math.cos(this._t * 47 + i) * 3 * q;
        p.el.style.transform = `translate3d(${px.toFixed(2)}px,${py.toFixed(2)}px,0)`;
      } else if (p.el.style.transform) {
        p.el.style.transform = '';
      }

      // --- danger ---------------------------------------------------------
      const danger = dmg >= 120 && (f.stocks | 0) > 0;
      if (danger !== p.danger) { p.danger = danger; p.el.classList.toggle('danger', danger); }

      // --- stocks ---------------------------------------------------------
      const st = Math.max(0, f.stocks | 0);
      if (st !== p.lastStocks) {
        for (let k = 0; k < p.stocks.length; k++) p.stocks[k].classList.toggle('lost', k >= st);
        p.lastStocks = st;
      }

      // --- combo ----------------------------------------------------------
      const cc = f.comboCount | 0;
      if (cc !== p.lastCombo) {
        p.lastCombo = cc;
        if (cc >= 2) {
          p.comboNum.textContent = String(cc);
          p.combo.classList.remove('on');
          void p.combo.offsetWidth;
          p.combo.classList.add('on');
        } else {
          p.combo.classList.remove('on');
        }
      }
    }

    this._updateOffscreen(match);
  }

  /* ------------------------------------------------------ off-screen tags */

  _camera(match) {
    return match?.camera
      || (typeof window !== 'undefined' && window.SMASH?.view?.camera)
      || (typeof window !== 'undefined' && window.SMASH?.view?.rig?.camera)
      || null;
  }

  _updateOffscreen(match) {
    const cam = this._camera(match);
    const n = this.panels.length;
    if (!cam || !cam.isCamera) {
      for (let i = 0; i < this.arrows.length; i++) {
        const a = this.arrows[i];
        if (a.on) { a.on = false; a.el.classList.remove('on'); }
      }
      return;
    }
    cam.updateMatrixWorld();
    _v2.setFromMatrixPosition(cam.matrixWorld);
    const inv = cam.matrixWorldInverse;
    inv.copy(cam.matrixWorld).invert();

    const W = window.innerWidth || 1920, H = window.innerHeight || 1080;
    const M = 74;

    for (let i = 0; i < this.arrows.length; i++) {
      const a = this.arrows[i];
      const p = i < n ? this.panels[i] : null;
      const f = p?.f;
      if (!f || !f.visible || (f.stocks | 0) <= 0) {
        if (a.on) { a.on = false; a.el.classList.remove('on'); }
        continue;
      }

      _v.set(f.x || 0, (f.y || 0) + (f.h || 1.68) * 0.55, 0);
      _v.applyMatrix4(inv);
      const behind = _v.z > -0.05;
      _v.applyMatrix4(cam.projectionMatrix);
      let nx = _v.x, ny = _v.y;
      if (behind) { nx = -nx; ny = -ny; if (Math.abs(ny) < 1) ny = ny >= 0 ? 1.3 : -1.3; }

      if (!behind && Math.abs(nx) < 0.965 && Math.abs(ny) < 0.94) {
        if (a.on) { a.on = false; a.el.classList.remove('on'); }
        continue;
      }

      const sx = (nx * 0.5 + 0.5) * W;
      const sy = (-ny * 0.5 + 0.5) * H;
      const cx = clamp(sx, M, W - M);
      const cy = clamp(sy, M, H - M * 0.6);
      let dx = sx - cx, dy = sy - cy;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) { dx = nx; dy = -ny; }
      const ang = Math.atan2(dy, dx);

      if (!a.on) {
        a.on = true;
        a.el.classList.add('on');
        a.el.style.setProperty('--pc', p.pc.base);
        a.el.style.setProperty('--pc-1', css(hex2rgb(p.pc.base), 0.5));
        if (a.bg !== p.emblem) { a.bg = p.emblem; if (p.emblem) a.face.style.backgroundImage = `url(${p.emblem})`; }
      }
      a.el.style.transform = `translate3d(${cx.toFixed(1)}px,${cy.toFixed(1)}px,0)`;
      a.tip.style.transform = `translate3d(${(Math.cos(ang) * 40).toFixed(1)}px,${(Math.sin(ang) * 40).toFixed(1)}px,0) rotate(${(ang * 180 / Math.PI + 90).toFixed(1)}deg)`;

      // world distance from the visible edge of the frame
      _v2.set(clamp(nx, -1, 1), clamp(ny, -1, 1), _v.z);
      _v2.unproject(cam);
      const wd = Math.round(Math.hypot((f.x || 0) - _v2.x, (f.y || 0) - _v2.y));
      if (wd !== a.lastDist) { a.lastDist = wd; a.dist.textContent = `${wd}m`; }
    }
  }
}

function escapeHTML(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export default HUD;
