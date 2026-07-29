// src/vfx/Particles.js — pooled, fully GPU-simulated instanced particle system.  [agent: vfx]
//
// Design notes
// ------------
// * ONE InstancedMesh per blend mode (additive / soft-normal).  Everything else — sparks,
//   embers, smoke, debris, shards, sparkles — is a *preset* writing into the same buffers,
//   so the whole game's particle load is 2 draw calls.
// * Simulation happens entirely in the VERTEX SHADER from the spawn state
//   (p = p0 + v * dampT + gravity term), so `update()` costs one uniform write.
//   Dead particles collapse to a clipped vertex; there is no CPU-side per-particle work.
// * Zero allocation after construction.  `emit()` writes scalars into pre-allocated
//   Float32Arrays through a ring cursor and marks a dirty range.
// * Everything additive is PRE-MULTIPLIED and blended ONE/ONE so HDR colours (intensity > 1)
//   feed the bloom threshold in PostFX cleanly.
//
// Also exports the procedural FX texture cache (`FXTex`) used by HitFX.js and Trails.js —
// no external images anywhere in this project.

import * as THREE from 'three';
import { vrng } from '../core/Rand.js';

const TAU = Math.PI * 2;
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const rr = (v) => (Array.isArray(v) ? v[0] + vrng() * (v[1] - v[0]) : v);
const sstep = (e0, e1, x) => { const t = clamp01((x - e0) / (e1 - e0 || 1e-9)); return t * t * (3 - 2 * t); };

// ---------------------------------------------------------------------------------------
// colour helpers — inputs may be '#rrggbb', 0xrrggbb or a THREE.Color.
// Parsed results are cached so emit() never allocates.
// ---------------------------------------------------------------------------------------

const _colCache = new Map();
const _scratchCol = new THREE.Color();

/** @returns {number[]} [r,g,b] in the renderer's working (linear) colour space. */
export function linColor(v) {
  if (v && v.isColor) return [v.r, v.g, v.b];
  if (v === undefined || v === null) return [1, 1, 1];
  let e = _colCache.get(v);
  if (!e) {
    try { _scratchCol.set(v); } catch (err) { _scratchCol.setRGB(1, 1, 1); }
    e = [_scratchCol.r, _scratchCol.g, _scratchCol.b];
    _colCache.set(v, e);
  }
  return e;
}

// ---------------------------------------------------------------------------------------
// tiny self-contained noise (kept local so this module has no cross-agent dependencies)
// ---------------------------------------------------------------------------------------

function h2(x, y, s) {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(s | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) * 2.3283064365386963e-10;
}
function vnoise(x, y, s) {
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const fx = x - x0, fy = y - y0;
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const a = h2(x0, y0, s), b = h2(x0 + 1, y0, s);
  const c = h2(x0, y0 + 1, s), d = h2(x0 + 1, y0 + 1, s);
  return (a + (b - a) * sx) + ((c + (d - c) * sx) - (a + (b - a) * sx)) * sy;
}
function fbm2(x, y, oct, s) {
  let a = 0.5, sum = 0, n = 0, fx = x, fy = y;
  for (let i = 0; i < oct; i++) { sum += a * vnoise(fx, fy, s + i * 977); n += a; a *= 0.55; fx *= 2; fy *= 2; }
  return sum / (n || 1);
}

// =======================================================================================
// PROCEDURAL SPRITE ATLAS (4x4)
// =======================================================================================

export const ATLAS = {
  glow: 0, spark: 1, streak: 2, star4: 3,
  smoke: 4, ember: 5, shard: 6, ring: 7,
  wisp: 8, star6: 9, crescent: 10, chunk: 11,
  flake: 12, bolt: 13, hexa: 14, blob: 15,
};

const pw = (x, k) => (x <= 0 ? 0 : Math.pow(x, k));

/** Per-tile mask functions. Input (x,y) in [-1,1]; output 0..1 intensity. */
const TILE_FN = [
  // 0 glow — soft round falloff with a hot pinpoint core
  (x, y) => { const d = Math.hypot(x, y); return clamp01(pw(1 - d, 2.6) * 0.8 + pw(1 - d, 14) * 1.0); },
  // 1 spark — tight dot with a faint cross bleed (lens-y)
  (x, y) => {
    const d = Math.hypot(x, y);
    const core = pw(1 - d * 1.5, 5);
    const cx = pw(1 - Math.abs(y) * 8, 3) * pw(1 - Math.abs(x), 2) * 0.32;
    const cy = pw(1 - Math.abs(x) * 8, 3) * pw(1 - Math.abs(y), 2) * 0.32;
    return clamp01(core + cx + cy);
  },
  // 2 streak — elongated along +X with a hot centreline (aligned to velocity at emit)
  (x, y) => {
    const e = Math.hypot(x * 0.38, y * 2.6);
    return clamp01(pw(1 - e, 2.4) * 0.75 + pw(1 - e, 12) * 1.0);
  },
  // 3 star4 — four-point flare, the classic Smash hitspark shape
  (x, y) => {
    const d = Math.hypot(x, y);
    const ax = Math.abs(x), ay = Math.abs(y);
    const armH = pw(1 - ax, 2.0) * pw(1 - ay * 6.5, 2.4);
    const armV = pw(1 - ay, 2.0) * pw(1 - ax * 6.5, 2.4);
    const dx = (x + y) * 0.7071, dy = (x - y) * 0.7071;
    const diag = (pw(1 - Math.abs(dx), 2.2) * pw(1 - Math.abs(dy) * 11, 2.2)
                + pw(1 - Math.abs(dy), 2.2) * pw(1 - Math.abs(dx) * 11, 2.2)) * 0.45;
    const core = pw(1 - d * 1.9, 2.2);
    return clamp01(armH + armV + diag + core * 1.15);
  },
  // 4 smoke — billowing fbm puff with a soft circular mask
  (x, y) => {
    const d = Math.hypot(x, y);
    const n = fbm2(x * 2.4 + 8, y * 2.4 + 3, 4, 1717);
    const billow = 0.42 + n * 0.95;
    const mask = sstep(1.0, 0.12, d / clamp(billow, 0.3, 1.4));
    return clamp01(mask * (0.55 + n * 0.75));
  },
  // 5 ember — irregular hot flake
  (x, y) => {
    const a = Math.atan2(y, x);
    const wob = 0.66 + 0.24 * Math.sin(a * 3 + 1.1) + 0.12 * Math.sin(a * 5 - 0.6);
    const d = Math.hypot(x, y) / wob;
    return clamp01(pw(1 - d, 1.5) * 0.7 + pw(1 - d, 7) * 1.0);
  },
  // 6 shard — faceted crystal sliver: broad base, point at the tip
  (x, y) => {
    const t = clamp01((y + 1) * 0.5);               // 0 base .. 1 tip
    const w = 0.46 * Math.pow(1 - t, 0.7) * (0.45 + 0.55 * Math.sin(t * Math.PI * 0.9 + 0.35));
    const ax = Math.abs(x);
    if (w <= 0.001) return 0;
    const body = sstep(w, w * 0.55, ax);
    const facet = sstep(w * 0.34, 0, Math.abs(x - w * 0.22));   // internal highlight
    const rim = sstep(w, w * 0.86, ax) - sstep(w * 0.86, w * 0.6, ax);
    return clamp01(body * 0.55 + facet * 0.42 + Math.max(0, rim) * 0.75);
  },
  // 7 ring — thin bright annulus
  (x, y) => {
    const d = Math.hypot(x, y);
    const g = Math.exp(-Math.pow((d - 0.74) / 0.10, 2));
    return clamp01(g * 0.9 + Math.exp(-Math.pow((d - 0.74) / 0.035, 2)) * 0.7);
  },
  // 8 wisp — soft directional dust smudge
  (x, y) => {
    const e = Math.hypot(x * 0.62, y * 1.25);
    const n = fbm2(x * 3.1 + 20, y * 3.1 + 11, 3, 4242);
    return clamp01(pw(1 - e, 2.0) * (0.45 + n * 0.9));
  },
  // 9 star6 — six-armed sparkle
  (x, y) => {
    const d = Math.hypot(x, y), a = Math.atan2(y, x);
    const arms = Math.pow(Math.abs(Math.cos(a * 3)), 9);
    return clamp01(pw(1 - d, 2.0) * arms * 1.5 + pw(1 - d * 2.4, 3) * 1.1);
  },
  // 10 crescent — sweeping arc, brighter at its outer edge
  (x, y) => {
    const d = Math.hypot(x, y);
    const band = Math.exp(-Math.pow((d - 0.72) / 0.20, 2));
    const a = Math.atan2(y, x);
    const sweep = clamp01(1 - Math.abs(a) / 1.35);
    return clamp01(band * pw(sweep, 0.8) * 1.15);
  },
  // 11 chunk — rocky debris silhouette
  (x, y) => {
    const a = Math.atan2(y, x);
    const wob = 0.62 + 0.2 * Math.sin(a * 2 + 0.3) + 0.14 * Math.sin(a * 5 + 2.1) + 0.08 * Math.sin(a * 7);
    const d = Math.hypot(x, y) / wob;
    const n = fbm2(x * 4 + 40, y * 4 + 9, 3, 909);
    return clamp01(sstep(1.0, 0.86, d) * (0.5 + n * 0.85));
  },
  // 12 flake — frost crystal
  (x, y) => {
    const d = Math.hypot(x, y), a = Math.atan2(y, x);
    const spokes = Math.pow(Math.abs(Math.cos(a * 3)), 16);
    const barbs = Math.pow(Math.abs(Math.cos(a * 6)), 26) * sstep(0.75, 0.35, d) * 0.6;
    return clamp01((spokes * sstep(0.95, 0.1, d) + barbs) * 1.2 + pw(1 - d * 4.5, 2) * 0.9);
  },
  // 13 bolt — jagged electric filament
  (x, y) => {
    const zig = Math.sin(y * 7.3) * 0.16 + Math.sin(y * 17.1 + 1.7) * 0.07;
    const dx = Math.abs(x - zig);
    const body = sstep(0.16, 0.0, dx) * sstep(1.0, 0.8, Math.abs(y));
    const core = sstep(0.05, 0.0, dx) * sstep(1.0, 0.75, Math.abs(y));
    return clamp01(body * 0.55 + core);
  },
  // 14 hexa — hex outline (shield / tech ripple)
  (x, y) => {
    const a = Math.atan2(y, x);
    const k = Math.PI / 3;
    const s = Math.cos(((a % k) + k) % k - k * 0.5) / Math.cos(k * 0.5);
    const d = Math.hypot(x, y) * s;
    return clamp01(Math.exp(-Math.pow((d - 0.76) / 0.085, 2)) * 1.1);
  },
  // 15 blob — plain soft disc (cheap fill / heat haze core)
  (x, y) => { const d = Math.hypot(x, y); return clamp01(pw(1 - d, 1.6)); },
];

const ATLAS_TILES = 4;

function buildAtlas(tilePx = 128) {
  const size = tilePx * ATLAS_TILES;
  const data = new Uint8Array(size * size * 4);
  for (let ty = 0; ty < ATLAS_TILES; ty++) {
    for (let tx = 0; tx < ATLAS_TILES; tx++) {
      const fn = TILE_FN[ty * ATLAS_TILES + tx] || TILE_FN[0];
      for (let y = 0; y < tilePx; y++) {
        // inset the shape a touch so mip chains never bleed across tile borders
        const v = ((y + 0.5) / tilePx) * 2.12 - 1.06;
        for (let x = 0; x < tilePx; x++) {
          const u = ((x + 0.5) / tilePx) * 2.12 - 1.06;
          let m = 0;
          if (u > -1 && u < 1 && v > -1 && v < 1) m = clamp01(fn(u, v));
          const px = tx * tilePx + x, py = ty * tilePx + y;
          const o = (py * size + px) * 4;
          const b = (m * 255) | 0;
          data[o] = b; data[o + 1] = b; data[o + 2] = b; data[o + 3] = b;
        }
      }
    }
  }
  const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.colorSpace = THREE.NoColorSpace;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 4;
  t.needsUpdate = true;
  return t;
}

// =======================================================================================
// FXTex — standalone high-res procedural sprites for the big one-off effects.
// Shared by HitFX.js / Trails.js.  Cached; generated on first use.
// =======================================================================================

function texFromFn(size, fn) {
  const d = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = ((y + 0.5) / size) * 2 - 1;
    for (let x = 0; x < size; x++) {
      const u = ((x + 0.5) / size) * 2 - 1;
      const m = clamp01(fn(u, v));
      const o = (y * size + x) * 4;
      const b = (m * 255) | 0;
      d[o] = b; d[o + 1] = b; d[o + 2] = b; d[o + 3] = b;
    }
  }
  const t = new THREE.DataTexture(d, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.colorSpace = THREE.NoColorSpace;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 4;
  t.needsUpdate = true;
  return t;
}

const FX_GEN = {
  glow: [256, (x, y) => { const d = Math.hypot(x, y); return pw(1 - d, 2.8) * 0.8 + pw(1 - d, 16) * 1.0; }],

  // big shaped impact star: 4 long arms + 4 short + hot core + a faint halo
  star4: [512, (x, y) => {
    const d = Math.hypot(x, y);
    const ax = Math.abs(x), ay = Math.abs(y);
    const armH = pw(1 - ax, 1.6) * pw(1 - ay * 7.5, 2.6);
    const armV = pw(1 - ay, 1.6) * pw(1 - ax * 7.5, 2.6);
    const dx = (x + y) * 0.7071, dy = (x - y) * 0.7071;
    const dA = pw(1 - Math.abs(dx) * 1.9, 1.8) * pw(1 - Math.abs(dy) * 15, 2.2);
    const dB = pw(1 - Math.abs(dy) * 1.9, 1.8) * pw(1 - Math.abs(dx) * 15, 2.2);
    const halo = pw(1 - d, 3.2) * 0.28;
    const core = pw(1 - d * 2.6, 2.0) * 1.3;
    return armH + armV + (dA + dB) * 0.55 + halo + core;
  }],

  // 6-arm sparkle burst used as the secondary coloured layer
  star6: [512, (x, y) => {
    const d = Math.hypot(x, y), a = Math.atan2(y, x);
    const arms = Math.pow(Math.abs(Math.cos(a * 3)), 7);
    const arms2 = Math.pow(Math.abs(Math.cos(a * 6 + 0.5)), 22) * 0.5;
    return pw(1 - d, 1.7) * (arms + arms2) * 1.25 + pw(1 - d * 2.8, 2) * 1.0 + pw(1 - d, 4) * 0.18;
  }],

  // filled disc with a bright rim — KO core flash
  disc: [256, (x, y) => {
    const d = Math.hypot(x, y);
    return pw(1 - d, 1.1) * 0.55 + Math.exp(-Math.pow((d - 0.86) / 0.09, 2)) * 0.9;
  }],

  // radial speed lines — transparent centre, streaks toward the edge
  speedlines: [512, (x, y) => {
    const d = Math.hypot(x, y), a = Math.atan2(y, x);
    const n1 = vnoise(Math.cos(a) * 9 + 30, Math.sin(a) * 9 + 30, 5150);
    const n2 = vnoise(Math.cos(a) * 27 + 5, Math.sin(a) * 27 + 5, 771);
    let s = pw(n1 * 0.7 + n2 * 0.5, 4.2) * 4.0;
    s *= 0.35 + 0.75 * vnoise(Math.cos(a) * 60, Math.sin(a) * 60, 22);
    const radial = sstep(0.34, 0.95, d) * (1 - sstep(0.9, 1.0, d));
    return clamp01(s) * radial;
  }],

  // fat soft smoke ball
  smoke: [256, (x, y) => {
    const d = Math.hypot(x, y);
    const n = fbm2(x * 2.2 + 4, y * 2.2 + 17, 5, 6161);
    const billow = 0.45 + n * 0.95;
    return sstep(1.0, 0.05, d / clamp(billow, 0.3, 1.5)) * (0.5 + n * 0.8);
  }],

  // thin bright sparkle cross (parry / holy)
  sparkle: [256, (x, y) => {
    const d = Math.hypot(x, y);
    const ax = Math.abs(x), ay = Math.abs(y);
    return pw(1 - ax, 2.2) * pw(1 - ay * 16, 2.2) + pw(1 - ay, 2.2) * pw(1 - ax * 16, 2.2)
      + pw(1 - d * 5.0, 2) * 1.2;
  }],

  // horizontal hot streak (KO launch trail / clank X)
  streak: [512, (x, y) => {
    const e = Math.hypot(x * 0.30, y * 3.4);
    return pw(1 - e, 2.0) * 0.7 + pw(1 - e, 11) * 1.0;
  }],

  // 5-point stun star
  stunstar: [256, (x, y) => {
    const a = Math.atan2(y, x) + Math.PI / 2;
    const k = TAU / 5;
    const m = ((a % k) + k) % k - k * 0.5;
    const r = Math.hypot(x, y);
    const edge = 0.42 / Math.max(0.18, Math.cos(m) - 0.62 * Math.abs(Math.sin(m)));
    return sstep(edge, edge * 0.82, r) * 0.9 + sstep(edge * 0.55, 0, r) * 0.35;
  }],

  // hex ripple (shields, reflectors)
  hex: [256, (x, y) => {
    const a = Math.atan2(y, x);
    const k = Math.PI / 3;
    const s = Math.cos(((a % k) + k) % k - k * 0.5) / Math.cos(k * 0.5);
    const d = Math.hypot(x, y) * s;
    return Math.exp(-Math.pow((d - 0.80) / 0.055, 2)) * 1.15
         + Math.exp(-Math.pow((d - 0.80) / 0.22, 2)) * 0.22;
  }],

  // anamorphic lens flare bar
  flare: [512, (x, y) => {
    const bar = pw(1 - Math.abs(x), 1.4) * pw(1 - Math.abs(y) * 26, 2.0);
    const core = pw(1 - Math.hypot(x * 3.2, y * 12), 2) * 1.2;
    return bar * 1.1 + core;
  }],

  // soft ground shadow-ish dust ring
  ring: [256, (x, y) => {
    const d = Math.hypot(x, y);
    return Math.exp(-Math.pow((d - 0.78) / 0.13, 2)) * 0.85
         + Math.exp(-Math.pow((d - 0.80) / 0.04, 2)) * 0.6;
  }],

  // fine tileable noise for shader detail
  noise: [128, (x, y) => fbm2((x + 1) * 6, (y + 1) * 6, 4, 31337)],
};

const _fxTexCache = new Map();

export const FXTex = {
  /** @param {string} name @returns {THREE.Texture} */
  get(name) {
    let t = _fxTexCache.get(name);
    if (t) return t;
    const g = FX_GEN[name] || FX_GEN.glow;
    t = texFromFn(g[0], g[1]);
    t.name = `fx:${name}`;
    _fxTexCache.set(name, t);
    return t;
  },
  dispose() {
    for (const t of _fxTexCache.values()) t.dispose();
    _fxTexCache.clear();
  },
};

// =======================================================================================
// SHADERS
// =======================================================================================

// IMPORTANT — `position` is deliberately FOUR ZERO VERTICES.  The quad corners live in
// `aCorner` instead.  Any pass that renders the scene with `scene.overrideMaterial`
// (three's GTAOPass renders a normal/depth G-buffer exactly this way) ignores our vertex
// shader and draws the raw `position` attribute — with a real quad in there that produced a
// hard-edged, fully opaque slab at the world origin in every single frame, which then
// poisoned the AO buffer.  Zero-area geometry is invisible to every such pass.
const PARTICLE_VERT = /* glsl */`
  attribute vec2 aCorner;    // quad corner in [-0.5, 0.5]^2  (see note above)
  attribute vec3 aPos0;      // spawn position (world)
  attribute vec3 aVel;       // spawn velocity (world u/s)
  attribute vec4 aCtl;       // x=birth  y=1/life  z=drag  w=gravity
  attribute vec4 aSize;      // x=size0  y=size1   z=rot0  w=rotVel
  attribute vec4 aColor;     // rgb = linear colour, a = intensity
  attribute vec4 aStyle;     // x=atlas index  y=fadeIn frac  z=alpha pow  w=flicker hz

  uniform float uTime;
  uniform float uTiles;
  uniform float uSizeScale;

  varying vec3 vColor;
  varying vec2 vUv;
  varying float vAlpha;

  void main() {
    float T = uTime - aCtl.x;
    float t = T * aCtl.y;

    // NaN-safe liveness test: every comparison with NaN is false, so a positive test culls.
    // The old negative test (t < 0.0 || t >= 1.0) let NaN straight through.
    bool alive = (t >= 0.0 && t < 1.0);
    float tc = clamp(t, 0.0, 1.0);        // keep pow() away from negative bases

    // --- integrate: linear drag on the launch velocity + constant gravity ---------------
    float k = aCtl.z;
    float damp = (k > 0.0005) ? (1.0 - exp(-k * T)) / k : T;
    vec3 p = aPos0 + aVel * damp;
    p.y -= 0.5 * aCtl.w * T * T;

    // --- size / rotation ---------------------------------------------------------------
    float ease = 1.0 - pow(1.0 - tc, 2.0);
    float sz = mix(aSize.x, aSize.y, ease) * uSizeScale;
    float rot = aSize.z + aSize.w * T;

    // --- alpha curve (fade in, power fade out, optional flicker) ------------------------
    float a = smoothstep(0.0, max(aStyle.y, 1e-4), tc) * pow(1.0 - tc, max(aStyle.z, 0.05));
    if (aStyle.w > 0.0) a *= 0.62 + 0.38 * sin(T * aStyle.w + aColor.r * 31.0);

    // Anything non-finite anywhere in the chain fails this range test and gets culled.
    float guard = sz + p.x + p.y + p.z + rot + a + aColor.r + aColor.g + aColor.b + aColor.a;
    bool finite = (guard > -1.0e18 && guard < 1.0e18);

    if (!alive || !finite || !(sz > 1.0e-6)) {
      vColor = vec3(0.0); vUv = vec2(0.0); vAlpha = 0.0;
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    vAlpha = a * aColor.a;
    vColor = max(aColor.rgb, vec3(0.0));

    // --- camera-facing billboard (mesh transform is identity, so MV == view) ------------
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    float c = cos(rot), s = sin(rot);
    vec2 q = aCorner * sz;
    mv.xy += vec2(q.x * c - q.y * s, q.x * s + q.y * c);
    gl_Position = projectionMatrix * mv;

    // --- atlas uv (inset to avoid mip bleed between tiles) ------------------------------
    float idx = floor(aStyle.x + 0.5);
    float col = mod(idx, uTiles);
    float row = floor(idx / uTiles);
    vec2 inner = aCorner + 0.5;
    inner = mix(vec2(0.012), vec2(0.988), inner);
    vUv = (vec2(col, row) + inner) / uTiles;
  }
`;

const PARTICLE_FRAG_ADD = /* glsl */`
  uniform sampler2D uMap;
  varying vec3 vColor;
  varying vec2 vUv;
  varying float vAlpha;
  void main() {
    float m = texture2D(uMap, vUv).r;
    float a = m * vAlpha;
    if (!(a > 0.0025 && a < 1.0e18)) discard;      // NaN / Inf safe
    vec3 c = clamp(vColor, 0.0, 64.0) * a;
    gl_FragColor = vec4(c, a);                      // pre-multiplied, blended ONE/ONE
  }
`;

const PARTICLE_FRAG_SOFT = /* glsl */`
  uniform sampler2D uMap;
  varying vec3 vColor;
  varying vec2 vUv;
  varying float vAlpha;
  void main() {
    float a = texture2D(uMap, vUv).r * vAlpha;
    if (!(a > 0.004)) discard;                      // NaN / Inf safe
    a = min(a, 1.0);
    gl_FragColor = vec4(clamp(vColor, 0.0, 8.0) * a, a);   // pre-multiplied normal blend
  }
`;

// =======================================================================================
// batch
// =======================================================================================

// `position` is four coincident vertices at the local origin: zero-area for any pass that
// bypasses our vertex shader (see the note above PARTICLE_VERT).  The real corners are in
// `aCorner`.
const QUAD_POS = new Float32Array(12);
const QUAD_CORNER = new Float32Array([-0.5, -0.5, 0.5, -0.5, 0.5, 0.5, -0.5, 0.5]);
const QUAD_IDX = [0, 1, 2, 0, 2, 3];
const DEAD_BIRTH = 1e9;      // birth far in the future => t < 0 => culled

class ParticleBatch {
  /**
   * @param {number} capacity
   * @param {THREE.Texture} atlas
   * @param {'add'|'soft'} mode
   */
  constructor(capacity, atlas, mode) {
    this.capacity = capacity;
    this.head = 0;
    this.filled = false;
    this.dirtyLo = Infinity;
    this.dirtyHi = -1;

    const geo = new THREE.InstancedBufferGeometry();
    geo.setIndex(QUAD_IDX);
    geo.setAttribute('position', new THREE.BufferAttribute(QUAD_POS, 3));
    geo.setAttribute('aCorner', new THREE.BufferAttribute(QUAD_CORNER, 2));

    const mk = (n) => {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(capacity * n), n);
      a.setUsage(THREE.DynamicDrawUsage);
      return a;
    };
    this.aPos0 = mk(3); this.aVel = mk(3); this.aCtl = mk(4);
    this.aSize = mk(4); this.aColor = mk(4); this.aStyle = mk(4);
    geo.setAttribute('aPos0', this.aPos0);
    geo.setAttribute('aVel', this.aVel);
    geo.setAttribute('aCtl', this.aCtl);
    geo.setAttribute('aSize', this.aSize);
    geo.setAttribute('aColor', this.aColor);
    geo.setAttribute('aStyle', this.aStyle);
    geo.instanceCount = 0;
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 1e5);

    this._attrs = [this.aPos0, this.aVel, this.aCtl, this.aSize, this.aColor, this.aStyle];
    this._park();

    const add = mode === 'add';
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uMap: { value: atlas },
        uTime: { value: 0 },
        uTiles: { value: ATLAS_TILES },
        uSizeScale: { value: 1 },
      },
      vertexShader: PARTICLE_VERT,
      fragmentShader: add ? PARTICLE_FRAG_ADD : PARTICLE_FRAG_SOFT,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: add ? THREE.OneFactor : THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: add ? THREE.OneFactor : THREE.OneMinusSrcAlphaFactor,
    });

    this.geometry = geo;
    this.material = mat;
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = add ? 22 : 18;
    this.mesh.name = add ? 'vfx.particles.add' : 'vfx.particles.soft';
  }

  /**
   * Park every slot in an unambiguously DEAD, zero-size, off-screen state.
   * A slot that has never been written must be invisible, not a black slab at the origin —
   * note that a zeroed aCtl gives invLife = 0, hence t = 0, hence a *live* particle.
   */
  _park() {
    const C = this.aCtl.array, P = this.aPos0.array, V = this.aVel.array;
    const S = this.aSize.array, K = this.aColor.array, T = this.aStyle.array;
    C.fill(0); V.fill(0); S.fill(0); K.fill(0); T.fill(0);
    for (let i = 0; i < this.capacity; i++) {
      C[i * 4] = DEAD_BIRTH;      // birth
      C[i * 4 + 1] = 1;           // 1/life  -> t = uTime - 1e9 -> hugely negative -> culled
      P[i * 3] = 0; P[i * 3 + 1] = -1e5; P[i * 3 + 2] = 0;
      T[i * 4 + 1] = 0.04;        // sane fadeIn / alphaPow so nothing divides by zero
      T[i * 4 + 2] = 1.5;
    }
  }

  /** Reserve the next ring slot. */
  _slot() {
    const i = this.head;
    this.head = (this.head + 1) % this.capacity;
    if (this.head === 0) this.filled = true;
    if (i < this.dirtyLo) this.dirtyLo = i;
    if (i > this.dirtyHi) this.dirtyHi = i;
    return i;
  }

  /** Write one particle. Deliberately flat + scalar: zero allocation. */
  push(px, py, pz, vx, vy, vz, birth, invLife, drag, grav,
       s0, s1, rot, rotVel, r, g, b, inten, atlas, fadeIn, alphaPow, flicker) {
    const i = this._slot();
    let o = i * 3;
    const P = this.aPos0.array, V = this.aVel.array;
    P[o] = px; P[o + 1] = py; P[o + 2] = pz;
    V[o] = vx; V[o + 1] = vy; V[o + 2] = vz;
    o = i * 4;
    const C = this.aCtl.array, S = this.aSize.array, K = this.aColor.array, T = this.aStyle.array;
    C[o] = birth; C[o + 1] = invLife; C[o + 2] = drag; C[o + 3] = grav;
    S[o] = s0; S[o + 1] = s1; S[o + 2] = rot; S[o + 3] = rotVel;
    K[o] = r; K[o + 1] = g; K[o + 2] = b; K[o + 3] = inten;
    T[o] = atlas; T[o + 1] = fadeIn; T[o + 2] = alphaPow; T[o + 3] = flicker;
  }

  flush(time) {
    this.material.uniforms.uTime.value = time;
    this.geometry.instanceCount = this.filled ? this.capacity : this.head;
    if (this.dirtyHi < this.dirtyLo) return;
    const lo = this.dirtyLo, hi = this.dirtyHi + 1;
    for (const a of this._attrs) {
      const n = a.itemSize;
      if (a.addUpdateRange) { a.clearUpdateRanges(); a.addUpdateRange(lo * n, (hi - lo) * n); }
      a.needsUpdate = true;
    }
    this.dirtyLo = Infinity; this.dirtyHi = -1;
  }

  clear() {
    this._park();
    this.head = 0; this.filled = false;
    this.geometry.instanceCount = 0;
    for (const a of this._attrs) {
      if (a.clearUpdateRanges) a.clearUpdateRanges();   // a stale range would truncate the upload
      a.needsUpdate = true;
    }
    this.dirtyLo = Infinity; this.dirtyHi = -1;
  }

  dispose() {
    this.geometry.dispose();
    this.material.dispose();
  }
}

// =======================================================================================
// presets
// =======================================================================================

/**
 * Preset fields (all overridable per-emit):
 *   batch    'add' | 'soft'
 *   atlas    tile index, or an array of indices to pick from
 *   count    default particle count
 *   size     start size, number or [min,max]      sizeEnd  end size (same form)
 *   life     seconds, number or [min,max]
 *   speed    u/s, number or [min,max]             spread   half-angle radians
 *   gravity  u/s^2 (positive = downward)          drag     linear damping 1/s
 *   intensity  HDR multiplier                     alphaPow fade-out exponent
 *   fadeIn   fraction of life                     spin     [min,max] rad/s
 *   align    true -> rotate the sprite to its velocity (streaks)
 *   flicker  Hz (0 = steady)
 *   zJit     +-z position jitter                  zVel  +-z velocity
 */
const PRESETS = {
  spark: {
    batch: 'add', atlas: ATLAS.streak, count: 14, size: [0.075, 0.16], sizeEnd: 0.012,
    life: [0.20, 0.42], speed: [7, 17], spread: 0.55, gravity: 20, drag: 3.4,
    intensity: 4.2, alphaPow: 1.5, fadeIn: 0.02, align: true, zJit: 0.10, zVel: 1.2,
  },
  sparkFine: {
    batch: 'add', atlas: ATLAS.spark, count: 18, size: [0.03, 0.075], sizeEnd: 0.006,
    life: [0.18, 0.5], speed: [3, 11], spread: Math.PI, gravity: 12, drag: 2.6,
    intensity: 3.4, alphaPow: 1.8, fadeIn: 0.02, zJit: 0.14, zVel: 1.4,
  },
  ember: {
    batch: 'add', atlas: [ATLAS.ember, ATLAS.spark], count: 16, size: [0.05, 0.13], sizeEnd: 0.01,
    life: [0.5, 1.15], speed: [1.6, 5.4], spread: Math.PI, gravity: -1.9, drag: 1.5,
    intensity: 3.0, alphaPow: 1.5, fadeIn: 0.05, flicker: 22, spin: [-6, 6], zJit: 0.2, zVel: 0.8,
  },
  flame: {
    batch: 'add', atlas: [ATLAS.blob, ATLAS.smoke], count: 12, size: [0.18, 0.38], sizeEnd: [0.5, 0.95],
    life: [0.22, 0.42], speed: [1.2, 4.2], spread: 1.0, gravity: -4.5, drag: 3.2,
    intensity: 2.6, alphaPow: 2.0, fadeIn: 0.08, spin: [-3, 3], zJit: 0.16,
  },
  smoke: {
    batch: 'soft', atlas: ATLAS.smoke, count: 10, size: [0.35, 0.6], sizeEnd: [1.5, 2.6],
    life: [0.9, 1.9], speed: [0.5, 2.0], spread: 1.1, gravity: -0.8, drag: 2.2,
    intensity: 0.5, alphaPow: 1.7, fadeIn: 0.16, spin: [-1.1, 1.1], zJit: 0.28,
  },
  dust: {
    batch: 'soft', atlas: [ATLAS.wisp, ATLAS.smoke], count: 14, size: [0.16, 0.32], sizeEnd: [0.65, 1.2],
    life: [0.34, 0.75], speed: [1.4, 4.6], spread: 0.42, gravity: 1.6, drag: 5.0,
    intensity: 0.62, alphaPow: 1.9, fadeIn: 0.08, spin: [-2.4, 2.4], zJit: 0.3, zVel: 1.1,
  },
  debris: {
    batch: 'soft', atlas: ATLAS.chunk, count: 10, size: [0.05, 0.13], sizeEnd: 0.085,
    life: [0.45, 0.95], speed: [3.5, 9], spread: 0.9, gravity: 26, drag: 0.6,
    intensity: 0.85, alphaPow: 1.2, fadeIn: 0.01, spin: [-14, 14], zJit: 0.22, zVel: 1.6,
  },
  shard: {
    batch: 'add', atlas: ATLAS.shard, count: 14, size: [0.09, 0.22], sizeEnd: 0.35,
    life: [0.35, 0.72], speed: [4.5, 12], spread: Math.PI, gravity: 17, drag: 1.1,
    intensity: 2.6, alphaPow: 1.4, fadeIn: 0.02, spin: [-11, 11], zJit: 0.2, zVel: 1.5,
  },
  flake: {
    batch: 'add', atlas: ATLAS.flake, count: 16, size: [0.05, 0.13], sizeEnd: 0.25,
    life: [0.6, 1.4], speed: [0.9, 3.6], spread: Math.PI, gravity: 2.4, drag: 2.4,
    intensity: 2.4, alphaPow: 1.6, fadeIn: 0.07, spin: [-5, 5], flicker: 9, zJit: 0.26,
  },
  star: {
    batch: 'add', atlas: ATLAS.star4, count: 8, size: [0.10, 0.26], sizeEnd: 0.05,
    life: [0.22, 0.5], speed: [2.5, 8], spread: Math.PI, gravity: 6, drag: 3.0,
    intensity: 4.0, alphaPow: 1.6, fadeIn: 0.03, spin: [-8, 8], zJit: 0.16,
  },
  sparkle: {
    batch: 'add', atlas: [ATLAS.star4, ATLAS.star6], count: 10, size: [0.04, 0.10], sizeEnd: 0.02,
    life: [0.4, 1.0], speed: [0.4, 2.0], spread: Math.PI, gravity: -0.4, drag: 2.0,
    intensity: 5.0, alphaPow: 1.4, fadeIn: 0.12, flicker: 15, spin: [-2, 2], zJit: 0.25,
  },
  glow: {
    batch: 'add', atlas: ATLAS.glow, count: 6, size: [0.2, 0.4], sizeEnd: [0.9, 1.6],
    life: [0.2, 0.45], speed: [0.5, 3], spread: Math.PI, gravity: 0, drag: 4,
    intensity: 2.2, alphaPow: 2.2, fadeIn: 0.06, zJit: 0.14,
  },
  zap: {
    batch: 'add', atlas: ATLAS.bolt, count: 10, size: [0.10, 0.26], sizeEnd: 0.05,
    life: [0.10, 0.24], speed: [5, 14], spread: Math.PI, gravity: 0, drag: 6,
    intensity: 5.5, alphaPow: 1.2, fadeIn: 0.01, spin: [-16, 16], flicker: 45, zJit: 0.18,
  },
  wisp: {
    batch: 'add', atlas: ATLAS.wisp, count: 10, size: [0.16, 0.34], sizeEnd: [0.7, 1.3],
    life: [0.3, 0.7], speed: [3, 8], spread: 0.5, gravity: 0, drag: 3.4,
    intensity: 1.5, alphaPow: 2.0, fadeIn: 0.07, align: true, zJit: 0.22,
  },
  ringlet: {
    batch: 'add', atlas: ATLAS.ring, count: 4, size: [0.15, 0.3], sizeEnd: [1.1, 2.0],
    life: [0.24, 0.42], speed: [0, 1.2], spread: Math.PI, gravity: 0, drag: 4,
    intensity: 2.4, alphaPow: 2.4, fadeIn: 0.05, zJit: 0.1,
  },
  hexlet: {
    batch: 'add', atlas: ATLAS.hexa, count: 6, size: [0.12, 0.26], sizeEnd: [0.5, 1.0],
    life: [0.24, 0.5], speed: [1, 4], spread: Math.PI, gravity: 0, drag: 4.5,
    intensity: 2.6, alphaPow: 2.0, fadeIn: 0.05, spin: [-3, 3], zJit: 0.12,
  },
};

// =======================================================================================
// ParticleSystem
// =======================================================================================

export class ParticleSystem {
  /**
   * @param {THREE.Object3D} parent  scene or a vfx root group
   * @param {{capacity?:number, softCapacity?:number, tilePx?:number}} [opts]
   */
  constructor(parent, opts = {}) {
    this.parent = parent;
    this.time = 0;
    this.density = 1;          // global count multiplier (quality scaling)
    this.sizeScale = 1;
    this.presets = Object.create(null);
    for (const k in PRESETS) this.presets[k] = PRESETS[k];

    this.atlas = buildAtlas(opts.tilePx || 128);
    this.atlas.name = 'vfx.particleAtlas';

    this.add = new ParticleBatch(opts.capacity ?? 3200, this.atlas, 'add');
    this.soft = new ParticleBatch(opts.softCapacity ?? 1400, this.atlas, 'soft');
    parent?.add?.(this.add.mesh);
    parent?.add?.(this.soft.mesh);
  }

  /** Register / override a preset by name. */
  register(name, def) { this.presets[name] = def; }

  /** Quality scaling: 0.4 (low) .. 1.25 (ultra). */
  setDensity(d) { this.density = clamp(d, 0.15, 2); }

  get liveCount() {
    return (this.add.filled ? this.add.capacity : this.add.head)
         + (this.soft.filled ? this.soft.capacity : this.soft.head);
  }

  /**
   * Spawn a burst. Never allocates.
   *
   * @param {string} preset
   * @param {object} o
   *   x, y, z            spawn centre (z defaults to a small +z bias so sparks sit in front)
   *   count              particle count (scaled by `density`)
   *   dir                emission direction, radians (0 = +X)
   *   spread             half-angle in radians (Math.PI = omni)
   *   speed, speedVar    launch speed
   *   color, color2      linear-space colours; each particle lerps randomly between them
   *   intensity          HDR multiplier (additive presets look right at 2..6)
   *   scale              size multiplier
   *   size, sizeEnd      explicit sizes (override preset)
   *   gravity, drag, life, lifeVar, alphaPow, fadeIn, flicker
   *   spawnRadius        spawn on a ring of this radius around (x,y)
   *   inward             velocity points at the centre instead of away (charge convergence)
   *   radial             velocity follows the spawn offset direction
   *   delay, delayVar    seconds to postpone the birth (free — handled in the shader)
   *   rot, spin          initial rotation / angular velocity
   *   atlas              override tile index (or array)
   */
  emit(preset, o) {
    const P = this.presets[preset];
    if (!P || !o) return;
    const batch = (o.batch || P.batch) === 'soft' ? this.soft : this.add;

    let n = Math.round((o.count ?? P.count ?? 10) * this.density);
    if (n <= 0) return;
    n = Math.min(n, 320);

    const x = o.x || 0, y = o.y || 0;
    const z = o.z !== undefined ? o.z : 0.32;
    const dir = o.dir ?? 0;
    const spread = o.spread ?? P.spread ?? Math.PI;
    const gravity = o.gravity ?? P.gravity ?? 0;
    const drag = o.drag ?? P.drag ?? 0;
    const alphaPow = o.alphaPow ?? P.alphaPow ?? 1.5;
    const fadeIn = o.fadeIn ?? P.fadeIn ?? 0.04;
    const flicker = o.flicker ?? P.flicker ?? 0;
    const inten = o.intensity ?? P.intensity ?? 1;
    const scale = o.scale ?? 1;
    const align = o.align ?? P.align ?? false;
    const spin = o.spin ?? P.spin ?? 0;
    const zJit = o.zJit ?? P.zJit ?? 0.12;
    const zVel = o.zVel ?? P.zVel ?? 0;
    const spawnR = o.spawnRadius ?? 0;
    const inward = !!o.inward;
    const radial = !!o.radial;
    const delay = o.delay ?? 0;
    const delayVar = o.delayVar ?? 0;

    const sizeSpec = o.size ?? P.size ?? 0.1;
    const sizeEndSpec = o.sizeEnd ?? P.sizeEnd ?? 1;
    const lifeSpec = o.life ?? P.life ?? 0.4;
    const speedSpec = o.speed ?? P.speed ?? 5;
    const atlasSpec = o.atlas ?? P.atlas ?? 0;

    const c1 = linColor(o.color ?? '#ffffff');
    const c2 = o.color2 !== undefined ? linColor(o.color2) : c1;

    const t0 = this.time;

    for (let i = 0; i < n; i++) {
      // ---- direction ----
      const a = spread >= Math.PI ? vrng() * TAU : dir + (vrng() * 2 - 1) * spread;
      let ox = 0, oy = 0;
      if (spawnR > 0) {
        const sa = vrng() * TAU;
        const sr = spawnR * (0.75 + vrng() * 0.25);
        ox = Math.cos(sa) * sr; oy = Math.sin(sa) * sr;
      }

      let sp = rr(speedSpec);
      if (o.speedVar) sp *= 1 + (vrng() * 2 - 1) * o.speedVar;

      let vx, vy;
      if (inward && spawnR > 0) {
        const inv = 1 / (Math.hypot(ox, oy) || 1);
        vx = -ox * inv * sp; vy = -oy * inv * sp;
      } else if (radial && spawnR > 0) {
        const inv = 1 / (Math.hypot(ox, oy) || 1);
        vx = ox * inv * sp; vy = oy * inv * sp;
      } else {
        vx = Math.cos(a) * sp; vy = Math.sin(a) * sp;
      }
      const vz = zVel ? (vrng() * 2 - 1) * zVel : 0;

      // ---- life / size ----
      let life = rr(lifeSpec);
      if (o.lifeVar) life *= 1 + (vrng() * 2 - 1) * o.lifeVar;
      // NaN-safe: reject anything that is not a usable positive life outright, and never
      // let 1/life become Infinity (an Inf inverse-life renders at t = NaN forever).
      if (!(life > 1e-4)) continue;
      life = Math.min(life, 60);
      const invLife = 1 / Math.max(life, 1e-3);

      // sizes are ABSOLUTE world units (both preset and per-emit), scaled by `scale`
      const s0 = rr(sizeSpec) * scale;
      const s1 = rr(sizeEndSpec) * scale;
      if (!(s0 >= 0) || !(s1 >= 0)) continue;

      // ---- rotation ----
      let rot = o.rot ?? 0;
      if (align) rot = Math.atan2(vy, vx);
      else if (o.rot === undefined) rot = vrng() * TAU;
      const rotVel = spin ? rr(spin) : 0;

      // ---- colour ----
      const m = vrng();
      const r = c1[0] + (c2[0] - c1[0]) * m;
      const g = c1[1] + (c2[1] - c1[1]) * m;
      const b = c1[2] + (c2[2] - c1[2]) * m;

      const at = Array.isArray(atlasSpec) ? atlasSpec[(vrng() * atlasSpec.length) | 0] : atlasSpec;
      const birth = t0 + delay + (delayVar ? vrng() * delayVar : 0);

      const px = x + ox, py = y + oy, pz = z + (zJit ? (vrng() * 2 - 1) * zJit : 0);
      // one last finite check — a single poisoned instance is a permanent artefact on screen
      if (!Number.isFinite(px + py + pz + vx + vy + vz + birth + rot + rotVel + r + g + b + inten)) continue;

      batch.push(
        px, py, pz,
        vx, vy, vz,
        birth, invLife, drag, gravity,
        s0, s1, rot, rotVel,
        r, g, b, inten,
        at, fadeIn, alphaPow, flicker,
      );
    }
  }

  /** Advance time and upload dirty ranges. Call once per rendered frame. */
  update(dt) {
    this.time += Math.min(dt || 0, 0.1);
    this.add.material.uniforms.uSizeScale.value = this.sizeScale;
    this.soft.material.uniforms.uSizeScale.value = this.sizeScale;
    this.add.flush(this.time);
    this.soft.flush(this.time);
  }

  reset() { this.add.clear(); this.soft.clear(); }

  dispose() {
    this.parent?.remove?.(this.add.mesh);
    this.parent?.remove?.(this.soft.mesh);
    this.add.dispose();
    this.soft.dispose();
    this.atlas.dispose();
  }
}

export default ParticleSystem;
