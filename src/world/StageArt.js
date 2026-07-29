// src/world/StageArt.js — "SKYFORGE": the entire visible world.            [agent: stage]
//
// A colossal forge-temple floating in a high mountain sky at golden hour.
// Everything here is generated in code — no meshes, no images, no network.
//
// LAYOUT LAW (read from `stageDef` at runtime so the art can never drift from the sim):
// main platform x -8.6..8.6 with its TOP SURFACE AT EXACTLY y = 0; soft platforms at
// y = 3.0 (x -5.3..-2.1 and 2.1..5.3) and y = 5.85 (x -1.65..1.65). Gameplay is on z = 0.
//
// Composition, front to back:
//   +6.2 .. +4     dark out-of-focus foreground pylons (frame edges, near-black silhouettes)
//   +1.9 .. -4.0   the forge platform: deck, cornice, rune frieze, ledge caps, hull, keel
//   +1.5 .. -4.0   hanging chains, lanterns, buttresses, forge vents (the underside)
//   -8   .. -25    forge temple: colossal pillars, banners, rotating gears, furnace, crucible
//   -46  .. -206   parallax world: cloud sea, 4 mountain ridges, cloud banks, birds
//   -213           the sun + god rays, behind everything
//
// The whole background is deliberately DARKER and LESS SATURATED than any fighter —
// that value separation is the readability game.
//
// ~40 draw calls for the entire stage. Everything repeated is instanced or merged.
// Zero per-frame allocation in update().

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import {
  stone, lava, hammeredMetal, brushedMetal, fabric,
  softParticle,
} from '../render/Textures.js';

// ===========================================================================================
// palette — authored in sRGB hex, three converts to the linear working space
// ===========================================================================================

// GOLDEN HOUR, but a HAZY one. Round 2b: the old stops burned a saturated amber band
// (0xffb264, luma 188) straight through the elevations the fighters occupy — measured
// e = +0.002 .. -0.207, i.e. screen y 480..880 at the default match_idle framing. That band
// rendered at median luma 145 behind Ember and 66 behind Titan: both outside the 90-120
// readability window the lighting pass asked for, and 79 luma of pure left-to-right gradient
// on top. The burn is now a dusty, low-chroma scrim; the actual heat lives in the sun's own
// glow and sprite, which is a LOCAL event at frame-left instead of a global tint.
//
// ROUND 2c: measured on the shipped frame, the band the fighters occupy (screen y 480..880 at
// 1080p) rendered at 66..96 luma — a full 30 luma BELOW the 90-120 readability window, and it
// got DARKER toward the horizon, which is backwards for a hazy golden hour. Every stop between
// e = -0.34 and +0.26 is lifted ~40 sRGB steps and the near-horizon region is now the brightest
// part of the sky, so the fighters read as dark rim-lit shapes against a luminous haze instead
// of grey-on-grey. Chroma is deliberately held around 0.16 authored: the render's cool grade
// pulls that down to under 0.12 on screen, which is the "neutral or hue 200-240" contract.
const SKY_STOPS = [
  [-1.000, 0x2b2520],
  [-0.620, 0x584c3e],
  [-0.340, 0x8b7c69],
  [-0.150, 0xb8a891],
  [-0.045, 0xcbbca6],
  [0.000, 0xd0c1ac],
  [0.045, 0xcbbda9],
  [0.115, 0xb8ada0],
  [0.255, 0x9b9694],
  [0.480, 0x7d7c8a],
  [0.760, 0x565a74],
  [1.000, 0x3b4059],
];

// VALUE LAW (round 2). Every background element is authored at least 30 luma steps and
// ~40% saturation below the fighter palette. Reference measurement on match_idle: the four
// fighter bodies read median luma 58..92 with a 90th percentile of 125..138, so nothing in
// this palette may exceed ~105 luma and the medians must land near 55..80.
const PAL = {
  fog: 0x7a6a58,           // matched to the round-2c horizon haze: distant structure must
  haze: 0x8a7a68,          // dissolve UP into the sky, not sink into a dark band below it
  airlight: 0x8a7a68,      // constant in-scatter added to every background material
  sun: 0xfff3d2,
  sunHalo: 0xff9c4a,
  ray: 0xd88f52,
  emberTint: 0xff9a44,     // multiplies the crack emissive map — keeps the hot cores hot
  moltenTint: 0xf08a3c,
  rune: 0xffa84e,
  stoneCool: 0x5f5b55,
  stoneWarm: 0x6b6459,
  bronze: 0x6b6156,
  darkSteel: 0x565049,
  banner: 0x42392f,
  cloudLit: 0xd2a87e,
  cloudDark: 0x6d5a4c,
  foreground: 0x1a1210,
  foregroundWarm: 0x3a2118,
  // REAL aerial perspective: near ridges are a cool slate-violet, far ridges rotate through
  // neutral to a warm hazy olive-brown — a genuine HUE rotation (262 deg -> 29 deg) on top of
  // the value ramp.
  //
  // ROUND 2c: these are MeshBasic colours, so they go straight through ACES at exposure 0.88.
  // The measured transfer on the shipped frame is `screen ~= 0.75 * authored - 23`, which had
  // put the whole range at screen luma 34..56 against a 60-luma sky directly above it — four
  // near-black cut-outs with no aerial perspective at all. Every value is re-authored against
  // that transfer for a target of screen luma 55 / 70 / 85 / 100 on the bodies, 78 / 92 / 105 /
  // 118 on the sunlit crests, and base scatter that lands ON the new horizon sky (~120), so the
  // furthest ridge's foot is genuinely invisible.
  //
  // The hue rotation is real and large: 265 deg cool slate-violet on the near layer, through
  // neutral, to 34 deg warm hazy sandstone on the far one. That is the thing that reads as
  // distance rather than as stacked construction paper.
  ridge: [0x6b6480, 0x817588, 0x9a8c7f, 0xb5a48d],    // near -> far body
  ridgeRim: [0x9c8270, 0xae957c, 0xc0a88d, 0xceb99f], // near -> far sunlit crest
  ridgeHaze: [0x8d86a0, 0xa39daf, 0xbbb0a4, 0xcdc0ad], // near -> far scatter at the base
};

// Mountain layers, index 0 = nearest.
//
// ROUND 2: the crests used to top out around screen y 490-520 at default framing, which put
// the same horizontal silhouette straight through all four fighters' heads. They are now
// dropped so that every crest lands BELOW shoulder height (shoulder ≈ screen y 617, crests
// now peak at y 660-685) — we are looking DOWN on a distant range from a floating temple,
// which is what the composition always wanted. Verified numerically against the projection
// of the live match_idle camera.
const RIDGES = [
  { z: -68, kx: 0.28, ky: 0.34, amp: 13.5, base: -16.5, freq: 0.0180, band: 2.2, seed: 11 },
  { z: -104, kx: 0.46, ky: 0.52, amp: 15.5, base: -20.0, freq: 0.0132, band: 3.0, seed: 37 },
  { z: -150, kx: 0.63, ky: 0.68, amp: 18.0, base: -25.0, freq: 0.0098, band: 4.2, seed: 71 },
  { z: -206, kx: 0.78, ky: 0.82, amp: 21.0, base: -31.0, freq: 0.0072, band: 5.6, seed: 103 },
];

// The framing pylons sit at this z (in front of the play plane, so PostFX defocuses them).
const FG_Z = 5.6;

// ===========================================================================================
// deterministic maths (view layer, but seeded so screenshots are reproducible)
// ===========================================================================================

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function h1(i, seed) {
  let h = Math.imul(i | 0, 0x27d4eb2d) ^ Math.imul(seed | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** smooth 1D value noise */
function n1(x, seed) {
  const i = Math.floor(x), f = x - i;
  const u = f * f * (3 - 2 * f);
  const a = h1(i, seed), b = h1(i + 1, seed);
  return a + (b - a) * u;
}

/** smooth 2D value noise */
function n2(x, y, seed) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const fx = x - xi, fy = y - yi;
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
  const a = h1(xi + yi * 7919, seed), b = h1(xi + 1 + yi * 7919, seed);
  const c = h1(xi + (yi + 1) * 7919, seed), d = h1(xi + 1 + (yi + 1) * 7919, seed);
  const top = a + (b - a) * ux;
  const bot = c + (d - c) * ux;
  return top + (bot - top) * uy;
}

function fbm2(x, y, oct, seed) {
  let s = 0, a = 0.5, n = 0, fx = x, fy = y;
  for (let i = 0; i < oct; i++) {
    s += a * n2(fx, fy, seed + i * 131);
    n += a; a *= 0.5; fx *= 2.03; fy *= 2.03;
  }
  return s / n;
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const smoothstep = (e0, e1, x) => { const t = clamp01((x - e0) / (e1 - e0 || 1e-9)); return t * t * (3 - 2 * t); };

/** ridged multi-octave 1D profile — sharp mountain crests */
function ridgeProfile(x, seed, freq, oct) {
  let s = 0, a = 1, n = 0, f = freq;
  for (let o = 0; o < oct; o++) {
    const v = 1 - Math.abs(n1(x * f, seed + o * 313) * 2 - 1);
    s += a * v * v;
    n += a; a *= 0.52; f *= 2.11;
  }
  return s / n;
}

// ===========================================================================================
// geometry helpers
// ===========================================================================================

function toNI(g) { return g.index ? g.toNonIndexed() : g; }

function stripAttrs(g, keep) {
  for (const k of Object.keys(g.attributes)) if (keep.indexOf(k) < 0) g.deleteAttribute(k);
  return g;
}

/** Merge a pile of throwaway geometries into one, disposing every intermediate. */
function mergeAll(list) {
  const src = list.filter(Boolean);
  if (src.length === 0) return new THREE.BufferGeometry();
  const clean = src.map((g) => stripAttrs(toNI(g), ['position', 'normal', 'uv']));
  let out = clean.length === 1 ? clean[0] : mergeGeometries(clean, false);
  if (!out) out = clean[0];
  for (let i = 0; i < clean.length; i++) if (clean[i] !== out) clean[i].dispose();
  for (let i = 0; i < src.length; i++) if (src[i] !== out && src[i] !== clean[i]) src[i].dispose();
  return out;
}

/** Rounded/chamfered rect shape in XY with EXACT outer extents w x h. */
function roundedRect(w, h, r) {
  const s = new THREE.Shape();
  const hw = w * 0.5, hh = h * 0.5;
  r = Math.min(r, hw * 0.98, hh * 0.98);
  s.moveTo(-hw + r, -hh);
  s.lineTo(hw - r, -hh);
  s.absarc(hw - r, -hh + r, r, -Math.PI / 2, 0, false);
  s.lineTo(hw, hh - r);
  s.absarc(hw - r, hh - r, r, 0, Math.PI / 2, false);
  s.lineTo(-hw + r, hh);
  s.absarc(-hw + r, hh - r, r, Math.PI / 2, Math.PI, false);
  s.lineTo(-hw, -hh + r);
  s.absarc(-hw + r, -hh + r, r, Math.PI, Math.PI * 1.5, false);
  return s;
}

/**
 * Chamfered box centred on the origin with EXACT outer extents w x h x d.
 * Every edge gets a real bevel — nothing in this stage reads as a default cube.
 *
 * NOTE: ExtrudeGeometry's bevel grows the profile OUTWARD by `bevelSize` at mid-depth,
 * so the source shape is shrunk by 2*b first. Verified: the resulting bounding box is
 * exactly w x h x d, which is what keeps the deck top on y = 0 and the ledges on x = +/-8.6.
 */
function boxBeveled(w, h, d, bevel = 0.05, corner = 0) {
  const b = Math.max(0.002, Math.min(bevel, w * 0.3, h * 0.3, d * 0.3));
  const s = roundedRect(w - b * 2, h - b * 2, Math.max(b, corner));
  const g = new THREE.ExtrudeGeometry(s, {
    depth: d - b * 2, bevelEnabled: true, bevelThickness: b, bevelSize: b,
    bevelOffset: 0, bevelSegments: 1, curveSegments: corner > 0 ? 3 : 1, steps: 1,
  });
  g.translate(0, 0, -d * 0.5 + b);
  return g;
}

/** Extrude a closed polygon (array of [x,y]) along z so its FRONT face lands on zFront. */
function extrudeProfile(pts, depth, zFront, bevel = 0) {
  const s = new THREE.Shape();
  s.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) s.lineTo(pts[i][0], pts[i][1]);
  s.closePath();
  const opts = bevel > 0
    ? {
      depth: depth - bevel * 2, bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel,
      bevelOffset: 0, bevelSegments: 1, steps: 1, curveSegments: 1,
    }
    : { depth, bevelEnabled: false, steps: 1, curveSegments: 1 };
  const g = new THREE.ExtrudeGeometry(s, opts);
  g.translate(0, 0, zFront - depth + (bevel > 0 ? bevel : 0));
  return g;
}

/** A proper spur gear: trapezoidal teeth, hub bore, lightening holes, chunky bevel. */
function gearGeometry(teeth, rTip, rRoot, hubR, thickness, holes = 5) {
  const s = new THREE.Shape();
  const step = (Math.PI * 2) / teeth;
  const pts = [];
  for (let i = 0; i < teeth; i++) {
    const a = i * step;
    pts.push([Math.cos(a) * rRoot, Math.sin(a) * rRoot]);
    pts.push([Math.cos(a + step * 0.16) * rRoot, Math.sin(a + step * 0.16) * rRoot]);
    pts.push([Math.cos(a + step * 0.26) * rTip, Math.sin(a + step * 0.26) * rTip]);
    pts.push([Math.cos(a + step * 0.46) * rTip, Math.sin(a + step * 0.46) * rTip]);
    pts.push([Math.cos(a + step * 0.56) * rRoot, Math.sin(a + step * 0.56) * rRoot]);
  }
  s.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) s.lineTo(pts[i][0], pts[i][1]);
  s.closePath();

  const bore = new THREE.Path();
  bore.absarc(0, 0, hubR, 0, Math.PI * 2, true);
  s.holes.push(bore);
  const hr = rRoot * 0.62 + hubR * 0.38;
  const hrad = (rRoot - hubR) * 0.24;
  for (let i = 0; i < holes; i++) {
    const a = (i / holes) * Math.PI * 2 + 0.2;
    const p = new THREE.Path();
    p.absarc(Math.cos(a) * hr, Math.sin(a) * hr, hrad, 0, Math.PI * 2, true);
    s.holes.push(p);
  }
  const g = new THREE.ExtrudeGeometry(s, {
    depth: thickness - 0.1, bevelEnabled: true, bevelThickness: 0.05, bevelSize: 0.05,
    bevelOffset: 0, bevelSegments: 1, steps: 1, curveSegments: 12,
  });
  g.translate(0, 0, -thickness * 0.5);
  return g;
}

/** Hanging chain: `links` interlocked torus links running from y=0 down to y=-length. */
function chainGeometry(links, linkR, tubeR) {
  const parts = [];
  const spacing = linkR * 1.55;
  for (let i = 0; i < links; i++) {
    const g = new THREE.TorusGeometry(linkR, tubeR, 5, 9);
    if (i & 1) g.rotateY(Math.PI / 2);
    g.rotateX(Math.PI / 2);
    g.translate(0, -i * spacing - linkR, 0);
    parts.push(g);
  }
  const m = mergeAll(parts);
  m.userData.length = links * spacing;
  return m;
}

/** Forge lantern: 8-sided cage + conical cap + hanging ring. */
function lanternGeometry() {
  const parts = [];
  parts.push(new THREE.CylinderGeometry(0.19, 0.24, 0.42, 8, 1, true));
  const cap = new THREE.ConeGeometry(0.30, 0.20, 8);
  cap.translate(0, 0.30, 0);
  parts.push(cap);
  const base = new THREE.CylinderGeometry(0.26, 0.20, 0.08, 8);
  base.translate(0, -0.25, 0);
  parts.push(base);
  const ring = new THREE.TorusGeometry(0.07, 0.022, 4, 8);
  ring.rotateY(Math.PI / 2);
  ring.translate(0, 0.44, 0);
  parts.push(ring);
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2 + Math.PI / 8;
    const rib = new THREE.BoxGeometry(0.035, 0.44, 0.035);
    rib.translate(Math.cos(a) * 0.215, 0.02, Math.sin(a) * 0.215);
    parts.push(rib);
  }
  return mergeAll(parts);
}

/** Cloth banner: a subdivided plane carrying per-vertex sway weight + phase. */
function bannerGeometry(w, h, sx, sy, phase) {
  const g = new THREE.PlaneGeometry(w, h, sx, sy);
  g.translate(0, -h * 0.5, 0);
  const pos = g.attributes.position;
  const n = pos.count;
  const aPhase = new Float32Array(n);
  const aWeight = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const y = pos.getY(i);
    const x = pos.getX(i);
    aPhase[i] = phase + x * 0.9;
    const wt = clamp01(-y / h);
    aWeight[i] = wt * wt;                 // 0 at the hanging bar, 1 at the hem
  }
  g.setAttribute('aPhase', new THREE.BufferAttribute(aPhase, 1));
  g.setAttribute('aWeight', new THREE.BufferAttribute(aWeight, 1));
  return g;
}

/**
 * Mountain ridge silhouette: 5 rows so the layer reads as distance, not as a cut-out.
 *
 *   row 0  a soft dissolve band ABOVE the crest, alpha 0 at its top edge. This is what
 *          kills the hard aliased ridge line — the crest now feathers into the sky over
 *          2-4 screen pixels instead of stair-stepping down it.
 *   row 1  the crest itself, tinted toward the sunlit rim on sun-facing slopes
 *   row 2  the shaded body just under the crest
 *   row 3  the scatter shoulder: mostly the layer's own haze colour
 *   row 4  the base, fully dissolved into haze
 *
 * Returns position + RGBA colour (linear working space; alpha drives the dissolve).
 */
function ridgeGeometry(cfg, body, rim, haze, halfWidth, baseY) {
  const N = 340;                     // was 220 — the crest polyline was visibly faceted
  const rows = 5;
  const count = (N + 1) * rows;
  const pos = new Float32Array(count * 3);
  const col = new Float32Array(count * 4);
  const cBody = new THREE.Color(body);
  const cRim = new THREE.Color(rim);
  const cHaze = new THREE.Color(haze);
  const cTmp = new THREE.Color();
  // The scatter band: how far below the crest the layer has fully dissolved into its own
  // haze colour. Tight on the near layers, wide on the far ones — that IS aerial perspective.
  const scatter = cfg.band * 3.2 + cfg.amp * 0.42;
  // Feather height, in world units, sized so it is ~3 screen px at this layer's depth.
  const feather = 0.24 + Math.abs(cfg.z) * 0.0042;

  let p = 0, c = 0;
  for (let i = 0; i <= N; i++) {
    const x = -halfWidth + (i / N) * halfWidth * 2;
    const env = 0.34 + 0.66 * n1(x * cfg.freq * 0.34, cfg.seed + 5);
    const hgt = cfg.base + ridgeProfile(x, cfg.seed, cfg.freq, 5) * cfg.amp * env;
    // The jag used to be white per-vertex noise at 3.5% of the amplitude — i.e. a hard
    // one-segment zigzag that aliased into a dotted line. Now it is smooth 1D noise at a
    // frequency the 340-segment polyline can actually resolve.
    const jag = (n1(i * 0.42, cfg.seed + 9) - 0.5) * cfg.amp * 0.030;
    const top = hgt + jag;
    const mid = top - cfg.band * (0.7 + 0.6 * n1(x * cfg.freq * 2.4, cfg.seed + 17));
    // the sun is screen-left: slopes facing that way take the hot rim
    const facing = clamp01(0.5 - (n1(x * cfg.freq * 3.1, cfg.seed + 23) - 0.5) * 2.2);
    const rimAmt = 0.30 + 0.70 * facing;

    for (let r = 0; r < rows; r++) {
      const y = r === 0 ? top + feather
        : r === 1 ? top
          : r === 2 ? mid
            : r === 3 ? top - scatter : baseY;
      pos[p] = x; pos[p + 1] = y; pos[p + 2] = 0; p += 3;
      let a = 1;
      if (r === 0) { cTmp.copy(cBody).lerp(cRim, rimAmt); a = 0; }
      else if (r === 1) cTmp.copy(cBody).lerp(cRim, rimAmt);
      else if (r === 2) cTmp.copy(cBody);
      else if (r === 3) cTmp.copy(cBody).lerp(cHaze, 0.88);
      else cTmp.copy(cHaze);
      col[c] = cTmp.r; col[c + 1] = cTmp.g; col[c + 2] = cTmp.b; col[c + 3] = a; c += 4;
    }
  }

  const idx = [];
  for (let i = 0; i < N; i++) {
    for (let r = 0; r < rows - 1; r++) {
      const a = i * rows + r, b = (i + 1) * rows + r;
      idx.push(a, a + 1, b, b, a + 1, b + 1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 4));
  g.setIndex(idx);
  g.computeBoundingSphere();
  return g;
}

// ===========================================================================================
// texture helpers (local — full control over non-square sizes and wrap modes)
// ===========================================================================================

function dataTex(w, h, bytes, { srgb = true, wrapS = THREE.ClampToEdgeWrapping, wrapT = THREE.ClampToEdgeWrapping } = {}) {
  const t = new THREE.DataTexture(bytes, w, h, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.wrapS = wrapS; t.wrapT = wrapT;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 16;
  t.needsUpdate = true;
  return t;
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

/**
 * Periodic Worley "fracture" field. Returns the F2-F1 edge distance plus the ids of the two
 * cells that own the edge, so each individual crack segment can be given its own intensity.
 * The cell hash is wrapped, so the resulting texture tiles seamlessly.
 */
function crackField(u, v, cells, seed, out) {
  const px = u * cells, py = v * cells;
  const xi = Math.floor(px), yi = Math.floor(py);
  let d1 = 1e9, d2 = 1e9, i1 = 0, i2 = 0;
  for (let oy = -1; oy <= 1; oy++) {
    for (let ox = -1; ox <= 1; ox++) {
      const cx = xi + ox, cy = yi + oy;
      const wx = ((cx % cells) + cells) % cells;
      const wy = ((cy % cells) + cells) % cells;
      const id = wx + wy * cells;
      const fx = cx + 0.16 + 0.68 * h1(id, seed);
      const fy = cy + 0.16 + 0.68 * h1(id, seed + 977);
      const dx = fx - px, dy = fy - py;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d < d1) { d2 = d1; i2 = i1; d1 = d; i1 = id; }
      else if (d < d2) { d2 = d; i2 = id; }
    }
  }
  out[0] = d2 - d1; out[1] = d1; out[2] = Math.min(i1, i2) * 4096 + Math.max(i1, i2);
  return out;
}

/** Stamp a soft-edged line segment into a float buffer, keeping the maximum. */
function stampLine(buf, W, H, x0, y0, x1, y1, rad) {
  const minx = Math.max(0, Math.floor(Math.min(x0, x1) - rad));
  const maxx = Math.min(W - 1, Math.ceil(Math.max(x0, x1) + rad));
  const miny = Math.max(0, Math.floor(Math.min(y0, y1) - rad));
  const maxy = Math.min(H - 1, Math.ceil(Math.max(y0, y1) + rad));
  const dx = x1 - x0, dy = y1 - y0;
  const ll = dx * dx + dy * dy || 1e-9;
  for (let y = miny; y <= maxy; y++) {
    for (let x = minx; x <= maxx; x++) {
      let t = ((x - x0) * dx + (y - y0) * dy) / ll;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = x - (x0 + dx * t), ey = y - (y0 + dy * t);
      const d = Math.sqrt(ex * ex + ey * ey);
      if (d >= rad) continue;
      const v = 1 - d / rad;
      const i = y * W + x;
      if (v > buf[i]) buf[i] = v;
    }
  }
}

/** A meandering crack path in normalised uv space. */
function crackWalk(x, y, ang, steps, len, jitter, rnd) {
  const pts = [[x, y]];
  let a = ang;
  for (let i = 0; i < steps; i++) {
    a += (rnd() - 0.5) * jitter;
    x += Math.cos(a) * len; y += Math.sin(a) * len;
    pts.push([x, y]);
  }
  return pts;
}

// ===========================================================================================
// StageArt
// ===========================================================================================

export class StageArt {
  /**
   * @param {THREE.Scene} scene
   * @param {object} stageDef  game/Stage.js SKYFORGE (platforms / walls / bodyBottom / blast)
   * @param {object} materials render/Materials.js facade (optional — guarded, unused today)
   * @param {object} lighting  render/Lighting.js instance (optional — guarded)
   */
  constructor(scene, stageDef, materials, lighting) {
    this.scene = scene;
    this.def = stageDef || null;
    this.materials = materials || null;
    this.lighting = lighting || null;

    this.root = new THREE.Group();
    this.root.name = 'Skyforge';

    /** wireframe collision proxies — window.SMASH.debug.collision toggles `.visible` */
    this.collisionDebug = new THREE.Object3D();
    this.collisionDebug.name = 'StageCollisionDebug';
    this.collisionDebug.visible = false;

    // ---- resolve the collision law from the sim data ---------------------------------
    const plats = (this.def && this.def.platforms && this.def.platforms.length) ? this.def.platforms : [
      { x1: -8.6, x2: 8.6, y: 0, pass: false, ledgeL: true, ledgeR: true },
      { x1: -5.3, x2: -2.1, y: 3.0, pass: true },
      { x1: 2.1, x2: 5.3, y: 3.0, pass: true },
      { x1: -1.65, x2: 1.65, y: 5.85, pass: true },
    ];
    this.platforms = plats;
    this.main = plats.find((p) => !p.pass) || plats[0];
    this.soft = plats.filter((p) => p !== this.main);
    this.bodyBottom = (this.def && typeof this.def.bodyBottom === 'number') ? this.def.bodyBottom : -5.5;

    // ---- tuning knobs (safe to poke live from the console) ---------------------------
    this.params = {
      emberGlow: 1.0,        // multiplier on every ember / rune emissive
      forgeLight: 1.0,       // the warm point light under the platform
      parallax: 1.0,         // 0 = fully world-locked background, 1 = authored parallax
      cloudSpeed: 1.0,
      moteCount: 600,
      fogDensity: 0.0044,
      birdSpeed: 1.0,
      godRays: 1.0,
    };

    // ---- shared shader uniforms -------------------------------------------------------
    this._uTime = { value: 0 };
    this._uMoteScale = { value: 900 };

    // ---- bookkeeping ------------------------------------------------------------------
    this._geoms = [];
    this._mats = [];
    this._texs = [];          // ONLY textures we own (clones + DataTextures)
    this._parallax = [];      // { o, kx, ky, bx, by }
    this._emissives = [];     // { mat, base, speed, phase }
    this._chains = [];
    this._lanterns = [];
    this._gears = [];
    this._birds = [];
    this._clouds = [];
    this._rayData = [];
    this._time = 0;
    this._charge = 0;
    this._disposed = false;
    this._rand = mulberry32(0x5c0f9e);

    // scratch (zero per-frame allocation)
    this._m4 = new THREE.Matrix4();
    this._q = new THREE.Quaternion();
    this._v = new THREE.Vector3();
    this._s = new THREE.Vector3(1, 1, 1);
    this._axisZ = new THREE.Vector3(0, 0, 1);
    this._axisY = new THREE.Vector3(0, 1, 0);
    this._col = new THREE.Color();

    // The visible sun sits low, screen-left and BEHIND the stage: it agrees with the rim
    // light in render/Lighting.js and backlights the whole forge silhouette.
    this.sunDir = new THREE.Vector3(-0.42, 0.075, -0.905).normalize();
    this.sunDistance = 250;   // behind every mountain layer (furthest ridge is z = -206)
    this.sunPos = this.sunDir.clone().multiplyScalar(this.sunDistance);

    scene.add(this.root);
    this.root.add(this.collisionDebug);
  }

  // -----------------------------------------------------------------------------------------
  async init() {
    if (this._disposed) return this;

    // The sky is ours from here on; Lighting keeps owning the env map / IBL.
    this.lighting?.releaseBackground?.();
    if (this.lighting && this.scene.background && this.scene.background === this.lighting.skyTexture) {
      this.scene.background = null;
    }
    // Fog is installed BEFORE any material is built so nothing recompiles later.
    this.scene.fog = new THREE.FogExp2(PAL.fog, this.params.fogDensity);

    this._buildMaterials();
    await this._yield();
    this._buildSky();
    this._buildBackdrop();
    await this._yield();
    this._buildForgeTemple();
    await this._yield();
    this._buildMainPlatform();
    this._buildUnderside();
    await this._yield();
    this._buildSoftPlatforms();
    this._buildForeground();
    this._buildMotes();
    this._buildCollisionDebug();

    return this;
  }

  _yield() { return new Promise((r) => setTimeout(r, 0)); }

  // =========================================================================================
  // MATERIALS
  // =========================================================================================

  _keepGeo(g) { this._geoms.push(g); return g; }
  _keepMat(m) { this._mats.push(m); return m; }
  _keepTex(t) { if (t) this._texs.push(t); return t; }

  /**
   * three carries a per-texture transform, so one UV set drives every map at its own scale.
   * The clone is OURS (the source pixels stay owned by render/Textures.js).
   */
  _tiled(src, rx, ry) {
    if (!src) return null;
    const t = src.clone();
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(rx, ry);
    // grazing-angle faces (the whole underside) were aliasing into a comb pattern
    t.anisotropy = 16;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.needsUpdate = true;
    return this._keepTex(t);
  }

  _surface(gen, rx, ry) {
    return {
      map: this._tiled(gen.map, rx, ry),
      normalMap: this._tiled(gen.normalMap, rx, ry),
      ormMap: this._tiled(gen.ormMap, rx, ry),
      emissiveMap: gen.emissiveMap ? this._tiled(gen.emissiveMap, rx, ry) : null,
    };
  }

  /**
   * THE SPECULAR BLOWOUT FIX (round 2c).
   *
   * three multiplies `roughness *= roughnessMap.g` and `metalness *= metalnessMap.b`, so a
   * packed ORM can only ever make a surface SMOOTHER — there is no floor. render/Lighting.js
   * runs two grazing rim directionals at 40 and 52 candela; the shared brushedMetal ORM dips
   * to roughness 0.26 and hammeredMetal to 0.22, which at that irradiance puts the GGX peak
   * two orders of magnitude over 1.0. That is the entire cause of the white smears: measured
   * on the shipped frame, screen band y340-540 (the floating soft platforms) ran 6.94% of its
   * pixels above 240 luma against a 1.83% frame average, and the chains under the deck read as
   * strings of white beads.
   *
   * This remaps the green channel to `floor + (1-floor)*g`, so every surface keeps its
   * roughness VARIATION but can never go mirror-smooth, and optionally scales metalness.
   * It is done on the CPU once at init — no shader work, no extra draw calls.
   */
  _ormFloor(src, floor, metalMul = 1) {
    if (!src || !src.image || !src.image.data) return src;
    if (!this._ormCache) this._ormCache = new Map();
    const key = src.uuid + '|' + floor + '|' + metalMul;
    const hit = this._ormCache.get(key);
    if (hit) return hit;
    const img = src.image;
    const s = img.data;
    const n = s.length;
    const d = new Uint8Array(n);
    const lo = clamp01(floor) * 255;
    const k = (255 - lo) / 255;
    for (let i = 0; i < n; i += 4) {
      d[i] = s[i];
      d[i + 1] = clamp(lo + s[i + 1] * k, 0, 255);
      d[i + 2] = clamp(s[i + 2] * metalMul, 0, 255);
      d[i + 3] = 255;
    }
    const out = dataTex(img.width, img.height, d, {
      srgb: false, wrapS: THREE.RepeatWrapping, wrapT: THREE.RepeatWrapping,
    });
    this._ormCache.set(key, out);
    this._keepTex(out);
    return out;
  }

  /** `_surface`, but with a hard roughness floor baked into the ORM. */
  _surfaceR(gen, rx, ry, floor, metalMul = 1) {
    const orm = this._ormFloor(gen.ormMap, floor, metalMul);
    return {
      map: this._tiled(gen.map, rx, ry),
      normalMap: this._tiled(gen.normalMap, rx, ry),
      ormMap: this._tiled(orm, rx, ry),
      emissiveMap: gen.emissiveMap ? this._tiled(gen.emissiveMap, rx, ry) : null,
    };
  }

  /**
   * TILEABLE MOLTEN FRACTURE MAP.
   * A handful of big, confident cracks — not a field of sparkles. `cells` is deliberately
   * tiny (3-4 across the whole texture) and each crack segment gets its own intensity, so
   * most of them stay cold and only a few actually burn.
   */
  _makeCrackTex(size, cells, seed, width) {
    const N = size;
    const d = new Uint8Array(N * N * 4);
    const f = [0, 0, 0];
    let o = 0;
    for (let j = 0; j < N; j++) {
      const v = (j + 0.5) / N;
      for (let i = 0; i < N; i++, o += 4) {
        const u = (i + 0.5) / N;
        crackField(u, v, cells, seed, f);
        const e = f[0], d1 = f[1], pair = f[2];
        // per-segment intensity: most cracks are cold stone, a few are open to the forge
        const heat = smoothstep(0.62, 0.96, h1(pair, seed + 31));
        const taper = smoothstep(0.05, 0.26, d1);          // no blobs at the junctions
        const core = smoothstep(width, width * 0.12, e);
        const bleed = smoothstep(width * 3.2, width * 0.7, e);
        const g = clamp01(core + bleed * 0.12) * heat * taper;
        const hot = core * heat * taper;
        d[o] = clamp(255 * g, 0, 255);
        d[o + 1] = clamp((92 + 150 * hot) * g, 0, 255);
        d[o + 2] = clamp((18 + 150 * hot * hot) * g, 0, 255);
        d[o + 3] = 255;
      }
    }
    return this._keepTex(dataTex(N, N, d, {
      srgb: true, wrapS: THREE.RepeatWrapping, wrapT: THREE.RepeatWrapping,
    }));
  }

  /**
   * THE DECK. The one surface the player stares at for the whole match, so it gets a bespoke
   * non-tiling map pair: worn slabs, a walked-in path down the middle, contact darkening
   * where the plate dies into the ledge caps and cornices, a warm light-catch inside the
   * front edge, and four large cracks with real molten glow in them.
   * u = 0 at x1 -> 1 at x2.  v = 0 at the FRONT edge (+z, toward camera) -> 1 at the back.
   */
  _makeDeckMaps() {
    const W = 1024, H = 256;
    const rnd = mulberry32(0x2ad19f);
    const crack = new Float32Array(W * H);

    // four big fissures, authored in uv then rasterised
    const paths = [
      crackWalk(0.03, 0.34, 0.28, 16, 0.030, 0.9, rnd),
      crackWalk(0.30, 0.08, 1.05, 12, 0.032, 1.0, rnd),
      crackWalk(0.97, 0.62, Math.PI - 0.35, 18, 0.028, 0.85, rnd),
      crackWalk(0.55, 0.96, -1.35, 9, 0.030, 1.1, rnd),
    ];
    for (const p of paths) {
      for (let i = 0; i < p.length - 1; i++) {
        const t = i / (p.length - 1);
        const rad = 3.2 + 5.6 * (1 - t) * (1 - t);        // fat at the origin, hairline at the tip
        stampLine(crack, W, H, p[i][0] * W, p[i][1] * H, p[i + 1][0] * W, p[i + 1][1] * H, rad);
      }
    }
    // a soft halo pass so the glow bleeds into the stone instead of stopping dead
    const halo = new Float32Array(W * H);
    for (const p of paths) {
      for (let i = 0; i < p.length - 1; i++) {
        const t = i / (p.length - 1);
        stampLine(halo, W, H, p[i][0] * W, p[i][1] * H, p[i + 1][0] * W, p[i + 1][1] * H,
          9 + 16 * (1 - t) * (1 - t));
      }
    }

    const alb = new Uint8Array(W * H * 4);
    const emi = new Uint8Array(W * H * 4);
    let o = 0;
    for (let j = 0; j < H; j++) {
      const v = (j + 0.5) / H;
      const front = 1 - v;
      for (let i = 0; i < W; i++, o += 4) {
        const u = (i + 0.5) / W;

        // ---- big, low-frequency stone variation -------------------------------------
        const nBig = fbm2(u * 3.1, v * 1.2, 3, 21);
        const nMed = fbm2(u * 12.0, v * 4.0, 4, 77);
        const nFine = fbm2(u * 58.0, v * 19.0, 2, 133);
        let val = 0.50 + (nBig - 0.5) * 0.30 + (nMed - 0.5) * 0.15;
        let warmth = clamp01(0.32 + (nBig - 0.5) * 1.5);

        // ---- slab joints: five wide bays, not a fine grid ----------------------------
        let joint = 0, chip = 0;
        for (let k = 1; k <= 5; k++) {
          const ju = k / 6 + (n1(v * 3.4, k * 137) - 0.5) * 0.010;
          const dd = Math.abs(u - ju);
          joint = Math.max(joint, smoothstep(0.0038, 0.0011, dd));
          chip = Math.max(chip, smoothstep(0.0105, 0.0046, dd) * (1 - smoothstep(0.0046, 0.0032, dd)));
        }
        const jv = n1(v * 2.1, 909);
        const dh = Math.abs(v - (0.44 + (n1(u * 2.6, 55) - 0.5) * 0.03));
        joint = Math.max(joint, smoothstep(0.0125, 0.0035, dh) * 0.45);

        // ---- worn walking path down the middle of the plate ---------------------------
        const wear = smoothstep(0.10, 0.34, front) * (1 - smoothstep(0.62, 0.90, front));
        val += wear * 0.055;
        val += (nFine - 0.5) * 0.075 * (1 - wear * 0.55);
        warmth += wear * 0.16;

        // ---- contact darkening into the ledge caps and cornices ------------------------
        const edgeX = clamp01(smoothstep(0.055, 0.0, u) + smoothstep(0.945, 1.0, u));
        const edgeZ = clamp01(smoothstep(0.050, 0.0, front) + smoothstep(0.950, 1.0, front));
        const occ = clamp01(edgeX * 0.85 + edgeZ * 0.70);
        val *= 1 - occ * 0.52;

        // ---- the key light catches the lip just inside the front edge -------------------
        const lip = smoothstep(0.055, 0.105, front) * (1 - smoothstep(0.105, 0.20, front));
        val += lip * 0.10;
        warmth += lip * 0.22;

        val *= 1 - joint * 0.44;
        val += chip * 0.09;

        // ---- the fissures themselves --------------------------------------------------
        const ck = crack[j * W + i];
        const hl = halo[j * W + i];
        val *= 1 - clamp01(ck * 1.5) * 0.72;
        val += hl * hl * 0.05;
        warmth = clamp01(warmth + hl * 0.5);

        val = clamp01(val);
        // cool ash-grey -> warm scorched sandstone. ROUND 2: the plate used to render at
        // median luma 143 / p90 170, which made the walkable stone the BRIGHTEST object in
        // the lower half — brighter than Ember, Bolt and Titan standing on it. The albedo is
        // now authored ~0.55x so the fighters are the brightest things on the deck.
        // ROUND 2c: the two rim lights are +40 warm / +52 COOL and the fill is a saturated
        // blue, so the deck was rendering as mauve-violet stone under a forge. The albedo is
        // skewed warmer at the same luminance (more red, less blue) purely to land back on a
        // scorched-sandstone hue on screen; the value law is unchanged.
        const r = lerp(112, 152, warmth) * val * 1.10;
        const g = lerp(85, 105, warmth) * val * 1.10;
        const b = lerp(62, 66, warmth) * val * 1.10;
        const dth = (h1(i * 7 + j * 131, 9) - 0.5) * 2.0;
        alb[o] = clamp(r + dth, 0, 255);
        alb[o + 1] = clamp(g + dth, 0, 255);
        alb[o + 2] = clamp(b + dth, 0, 255);
        alb[o + 3] = 255;

        // ---- emissive: molten core + a wide, weak thermal bleed -------------------------
        const core = clamp01((ck - 0.30) / 0.70);
        const glow = clamp01(core * 1.15 + hl * hl * 0.30);
        emi[o] = clamp(255 * glow, 0, 255);
        emi[o + 1] = clamp((112 + 132 * core) * glow, 0, 255);
        emi[o + 2] = clamp((34 + 140 * core * core) * glow, 0, 255);
        emi[o + 3] = 255;
        void jv;
      }
    }
    return {
      map: this._keepTex(dataTex(W, H, alb, { srgb: true })),
      emissiveMap: this._keepTex(dataTex(W, H, emi, { srgb: true })),
    };
  }

  _buildMaterials() {
    // --- procedural surfaces (cached inside Textures.js, shared with the character rigs) ---
    const rock = stone({ size: 512, seed: 4411, base: 0x8f8d97, veinColor: 0xd9c3a6 });
    const crust = lava({ size: 512, seed: 909, warm: 0xff4a10, hot: 0xffdda0, glow: 1 });
    const forged = hammeredMetal({ size: 256, seed: 5150, cells: 8, depth: 1 });
    const steel = brushedMetal({ size: 256, seed: 262, grain: 1.1 });
    const cloth = fabric({ size: 256, seed: 88, threads: 40, weave: 'twill', wrinkle: 0.7 });

    const M = THREE.MeshStandardMaterial;

    // ONE shared low-frequency fracture map for every stone surface. Tiled an order of
    // magnitude coarser than the old lava crust — a crack is now ~4 metres long, not 4 cm.
    this.texCrack = this._makeCrackTex(512, 3, 6101, 0.055);

    // Every packed ORM below goes through `_surfaceR`, which bakes a hard roughness FLOOR into
    // the green channel. See `_ormFloor` for why: without it, the two 40/52-candela grazing rim
    // lights turn any ORM dip into a mirror and the surface renders as a featureless white
    // smear. The floors are chosen per material so each one still keeps a readable highlight.
    const rockR = this._ormFloor(rock.ormMap, 0.45);

    // --- HULL: layered basalt with ember veins burning in the cracks ---------------------
    const hullS = this._surfaceR(rock, 0.085, 0.085, 0.45);
    const hullE = this._tiled(this.texCrack, 0.072, 0.072);
    this.matHull = this._keepMat(new M({
      color: PAL.stoneCool,
      map: hullS.map, normalMap: hullS.normalMap,
      roughnessMap: hullS.ormMap, metalnessMap: hullS.ormMap, aoMap: hullS.ormMap,
      roughness: 1.0, metalness: 1.0, aoMapIntensity: 1.0,
      normalScale: new THREE.Vector2(0.09, 0.09),
      emissive: new THREE.Color(PAL.emberTint), emissiveMap: hullE, emissiveIntensity: 0.30,
      envMapIntensity: 0.28, dithering: true,
    }));
    this._emissives.push({ mat: this.matHull, base: 0.30, speed: 0.85, phase: 0.0 });

    // --- DECK BODY: the sides/bevel of the walkable plate --------------------------------
    const deckS = this._surfaceR(rock, 0.13, 0.13, 0.45);
    this.matDeck = this._keepMat(new M({
      color: PAL.stoneWarm,
      map: deckS.map, normalMap: deckS.normalMap,
      roughnessMap: deckS.ormMap, metalnessMap: deckS.ormMap, aoMap: deckS.ormMap,
      roughness: 1.0, metalness: 1.0,
      normalScale: new THREE.Vector2(0.09, 0.09),
      envMapIntensity: 0.24, dithering: true,
    }));

    // --- DECK TOP: bespoke, non-tiling hero surface ---------------------------------------
    const deckMaps = this._makeDeckMaps();
    this.matDeckTop = this._keepMat(new M({
      color: 0xffffff,
      map: deckMaps.map,
      normalMap: this._tiled(rock.normalMap, 3.4, 1),
      roughnessMap: this._tiled(rockR, 7, 2), metalnessMap: this._tiled(rockR, 7, 2),
      roughness: 1.0, metalness: 1.0,
      normalScale: new THREE.Vector2(0.03, 0.03),
      emissive: new THREE.Color(PAL.emberTint), emissiveMap: deckMaps.emissiveMap,
      emissiveIntensity: 0.20,
      envMapIntensity: 0.22, dithering: true,
    }));
    this._emissives.push({ mat: this.matDeckTop, base: 0.20, speed: 0.7, phase: 1.9 });

    // --- TRIM: carved forged bronze -------------------------------------------------------
    const trimS = this._surfaceR(forged, 0.11, 0.11, 0.68);
    this.matTrim = this._keepMat(new M({
      color: PAL.bronze,
      map: trimS.map, normalMap: trimS.normalMap,
      roughnessMap: trimS.ormMap, metalnessMap: trimS.ormMap, aoMap: trimS.ormMap,
      roughness: 1.0, metalness: 0.16,
      normalScale: new THREE.Vector2(0.07, 0.07),
      envMapIntensity: 0.16, dithering: true,
    }));

    // --- DARK STEEL: buttresses, chains, brackets ------------------------------------------
    // The chains under the deck and the soft-platform suspension read as strings of white
    // beads without this floor: brushedMetal's ORM bottoms out at roughness 0.26, which under a
    // 52 cd grazing rim puts the GGX peak ~20x over 1.0 on a 4-pixel-wide tube.
    const steelS = this._surfaceR(steel, 0.45, 0.45, 0.62);
    this.matSteel = this._keepMat(new M({
      color: PAL.darkSteel,
      map: steelS.map, normalMap: steelS.normalMap,
      roughnessMap: steelS.ormMap, metalnessMap: steelS.ormMap, aoMap: steelS.ormMap,
      roughness: 1.0, metalness: 0.18,
      normalScale: new THREE.Vector2(0.08, 0.08),
      envMapIntensity: 0.20, dithering: true,
    }));

    // --- DARK FORGE: the trim band under the deck and the soft-platform plates -------------
    //     Plain, heavy, near-black forged iron. No pattern, no repeat, no hazard stripes:
    //     every glowing accent on it is real geometry, placed by hand.
    const forgeS = this._surfaceR(forged, 0.16, 0.16, 0.62);
    this.matDarkForge = this._keepMat(new M({
      color: 0x3b342d,
      map: forgeS.map, normalMap: forgeS.normalMap,
      roughnessMap: forgeS.ormMap, metalnessMap: forgeS.ormMap, aoMap: forgeS.ormMap,
      roughness: 1.0, metalness: 0.32,
      normalScale: new THREE.Vector2(0.07, 0.07),
      envMapIntensity: 0.18, dithering: true,
    }));
    this.matRune = this.matDarkForge;      // legacy alias — the old rune band is gone
    this.matGrate = this.matDarkForge;

    // --- SOFT PLATFORMS: their own material set -------------------------------------------
    //
    // THE ROUND-2 BLOWOUT. The floating slabs sit at y = 3.0 / 5.85 and turn their whole
    // underside, end faces and every chamfer toward the two grazing rim lights that
    // render/Lighting.js runs at 40 and 52 cd. On the shared deck material that made them by
    // far the hottest object in the frame: measured 7.98% of screen band y340-520 above 240
    // luma against a 2.03% frame average — two featureless white smears where two landable
    // platforms should read. Killing the rim lights in a probe took that band from 12.08%
    // hot to 0.00%, so the response is entirely material, not geometry.
    //
    // ROUND 2c — the previous attempt darkened the ALBEDO, which was the wrong lever and did
    // nothing: measured again on the shipped frame, screen band y340-540 still ran 6.94% of its
    // pixels above 240 luma against a 1.83% frame average, i.e. worse than before. Working the
    // numbers backwards showed why. At albedo 0x231f1b (linear 0.017) the diffuse term from a
    // 40 cd rim is 0.017/PI * 0.44 * 40 = 0.095 — nowhere near a blowout. But the slab body and
    // tread still carried `roughnessMap: rock.ormMap` with `roughness: 1.0`, and three
    // MULTIPLIES, so their real roughness bottomed out at 0.56: a GGX peak of D = 3.2, which
    // against 40 cd is a specular term of ~1.9. The white was pure specular on the big flat
    // chamfers, and no amount of albedo would have touched it.
    //
    // So: a hard roughness floor of 0.72 baked into the ORM for the slab body and tread (they
    // keep their stone roughness variation, they simply cannot go glossy), and the caps and
    // corbels — which present the largest flat faces straight down the rim axis — go to a
    // scalar 0.90 with metalness essentially off. The rim now draws a bright EDGE on a forged
    // object with readable form instead of flooding whole faces.
    const softS = this._surfaceR(rock, 0.30, 0.30, 0.72);
    this.matSoftBody = this._keepMat(new M({
      color: 0x40382f,
      map: softS.map, normalMap: softS.normalMap,
      roughnessMap: softS.ormMap,
      roughness: 1.0, metalness: 0.0,
      normalScale: new THREE.Vector2(0.13, 0.13),
      envMapIntensity: 0.10, dithering: true,
    }));
    // the tread is the thing you land on — one clear value step lighter than the body
    this.matSoftTread = this._keepMat(new M({
      color: 0x5b5042,
      map: softS.map, normalMap: softS.normalMap,
      roughnessMap: softS.ormMap,
      roughness: 1.0, metalness: 0.0,
      normalScale: new THREE.Vector2(0.10, 0.10),
      envMapIntensity: 0.12, dithering: true,
    }));
    // the bumper caps and corbels: hammered iron. roughness/metalness are SCALARS so there is
    // a guaranteed floor, and the floor is high. The hammer dents survive as normal detail,
    // which is what gives the caps visible form instead of a flat white end.
    const capS = this._surfaceR(forged, 0.34, 0.34, 0.75);
    this.matSoftCap = this._keepMat(new M({
      color: 0x322b23,
      map: capS.map, normalMap: capS.normalMap,
      roughness: 0.90, metalness: 0.06,
      normalScale: new THREE.Vector2(0.14, 0.14),
      envMapIntensity: 0.06, dithering: true,
    }));

    // --- MOLTEN: furnace mouths, forge vents, ledge runes, inlays ---------------------------
    //     Deliberately map-less: a clean, saturated glow that the bloom can grab. Any texture
    //     here just turns into sparkle at this scale.
    this.matMolten = this._keepMat(new M({
      color: 0x140902,
      roughness: 0.55, metalness: 0.0,
      emissive: new THREE.Color(PAL.moltenTint), emissiveIntensity: 0.38,
      envMapIntensity: 0.15, dithering: true,
    }));
    this._emissives.push({ mat: this.matMolten, base: 0.38, speed: 1.35, phase: 2.4 });

    this.matLanternCore = this._keepMat(new M({
      color: 0x1d0c04,
      emissive: new THREE.Color(0xd98f4a), emissiveIntensity: 1.5,
      roughness: 0.45, metalness: 0.0, envMapIntensity: 0.15,
    }));
    this._emissives.push({ mat: this.matLanternCore, base: 1.5, speed: 2.6, phase: 5.1 });

    // --- BANNERS: heavy dyed cloth with a GPU sway ---------------------------------------------
    const clothS = this._surface(cloth, 0.55, 0.9);
    this.matBanner = this._keepMat(new M({
      color: PAL.banner,
      map: clothS.map, normalMap: clothS.normalMap,
      roughnessMap: clothS.ormMap, metalnessMap: clothS.ormMap, aoMap: clothS.ormMap,
      roughness: 1.0, metalness: 1.0,
      emissive: new THREE.Color(PAL.airlight), emissiveIntensity: 0.24,
      side: THREE.DoubleSide, envMapIntensity: 0.28, dithering: true,
    }));
    this.matBanner.onBeforeCompile = (sh) => {
      sh.uniforms.uTime = this._uTime;
      sh.vertexShader = 'uniform float uTime;\nattribute float aPhase;\nattribute float aWeight;\n' + sh.vertexShader;
      sh.vertexShader = sh.vertexShader.replace('#include <beginnormal_vertex>', [
        '#include <beginnormal_vertex>',
        'objectNormal = normalize(objectNormal + vec3(cos(uTime * 1.35 + aPhase) * 0.55 * aWeight, 0.0, 0.0));',
      ].join('\n'));
      sh.vertexShader = sh.vertexShader.replace('#include <begin_vertex>', [
        '#include <begin_vertex>',
        'float _w = aWeight;',
        'transformed.z += (sin(uTime * 1.35 + aPhase) * 0.62 + sin(uTime * 2.70 + aPhase * 1.9) * 0.24) * _w;',
        'transformed.x += (sin(uTime * 0.83 + aPhase * 0.7) * 0.30) * _w;',
        'transformed.y += (cos(uTime * 1.35 + aPhase) * 0.12) * _w;',
      ].join('\n'));
    };
    this.matBanner.customProgramCacheKey = () => 'skyforge-banner-sway';

    // --- BACKGROUND SET: the same rock/steel, pushed dark and desaturated so the mid-ground
    //     can never compete with a fighter for value. This is the readability contract.
    //     They also carry a constant "airlight" emissive: the in-scatter of a hazy golden-hour
    //     sky. That is what stops a backlit background object from ever collapsing to a
    //     pure-black cutout, whatever the key light is doing.
    const air = new THREE.Color(PAL.airlight);
    this.matBackStone = this._keepMat(new M({
      color: 0x3d372f,
      map: hullS.map, normalMap: hullS.normalMap,
      roughnessMap: hullS.ormMap, metalnessMap: hullS.ormMap, aoMap: hullS.ormMap,
      roughness: 1.0, metalness: 0.35,
      normalScale: new THREE.Vector2(0.14, 0.14),
      emissive: air, emissiveIntensity: 0.34, dithering: true,
      envMapIntensity: 0.30,
    }));
    this.matBackMetal = this._keepMat(new M({
      color: 0x4a433a,
      map: steelS.map, normalMap: steelS.normalMap,
      roughnessMap: steelS.ormMap, metalnessMap: steelS.ormMap, aoMap: steelS.ormMap,
      roughness: 0.95, metalness: 0.18,
      emissive: air, emissiveIntensity: 0.22,
      envMapIntensity: 0.30, dithering: true,
    }));
    // deepest layer — the gears live behind the temple and read as haze-washed structure
    this.matBackGear = this._keepMat(new M({
      color: 0x554d42,
      map: steelS.map, normalMap: steelS.normalMap,
      roughnessMap: steelS.ormMap, metalnessMap: steelS.ormMap, aoMap: steelS.ormMap,
      roughness: 0.95, metalness: 0.10,
      normalScale: new THREE.Vector2(0.10, 0.10),
      // the gears sit against the brightest part of the new sky; without a heavy airlight lift
      // they punch four hard dark discs into it and read as a logo rather than as structure
      emissive: air, emissiveIntensity: 0.82,
      envMapIntensity: 0.26, dithering: true,
    }));

    // --- BACKDROP: unlit matte-painting layers --------------------------------------------------
    // fog:false is deliberate. Scene fog pulled every layer toward ONE colour, which is
    // exactly why the four ridges separated by only ~8% luminance at an identical hue.
    // The aerial perspective is now baked per-layer into the vertex colours instead.
    // `transparent` + a 4-component vertex colour drives the crest dissolve. depthWrite stays
    // ON: the layers are drawn strictly far -> near by renderOrder, so each one blends over
    // the one behind it and still occludes the cloud banks that live between them.
    this.matRidge = [];
    for (let i = 0; i < RIDGES.length; i++) {
      this.matRidge.push(this._keepMat(new THREE.MeshBasicMaterial({
        vertexColors: true, fog: false, dithering: true,
        transparent: true, depthWrite: true, depthTest: true,
      })));
    }
  }

  // =========================================================================================
  // SKY — a controlled matte gradient dome plus the hero sun and god rays
  // =========================================================================================

  _makeSkyTexture() {
    const W = 256, H = 512;
    const d = new Uint8Array(W * H * 4);
    const rgb = [0, 0, 0];

    // where the sun sits in the dome's UV space (three's SphereGeometry mapping)
    const sh = Math.hypot(this.sunDir.x, this.sunDir.z) || 1e-6;
    const uSun = (((Math.atan2(this.sunDir.z / sh, -this.sunDir.x / sh) / (Math.PI * 2)) % 1) + 1) % 1;
    const eSun = this.sunDir.y;

    let o = 0;
    for (let j = 0; j < H; j++) {
      const v = (j + 0.5) / H;
      const elev = (v - 0.5) * Math.PI;
      const e = Math.sin(elev);
      for (let i = 0; i < W; i++, o += 4) {
        const u = (i + 0.5) / W;
        stopColor(SKY_STOPS, e, rgb);
        let r = rgb[0], g = rgb[1], b = rgb[2];

        // Broad atmospheric glow around the sun. ROUND 2b: this term was the single biggest
        // source of the left-to-right value ramp behind the fighters — it added +106 luma at
        // frame-left and only +36 at frame-right (the sun sits at u = 0.819, essentially on
        // the left frame edge). Halved in amplitude and stretched much wider, so it reads as
        // whole-sky in-scatter and contributes ~20 luma of gradient across the frame instead
        // of 70. The hot core is the sun sprite's job.
        // ROUND 2c: still the dominant left-to-right ramp — measured 30 luma of pure gradient
        // between frame-left and frame-right in the fighter band. Halved again and stretched
        // wider still, which lands the whole band inside a ~15 luma spread.
        let du = Math.abs(u - uSun); if (du > 0.5) du = 1 - du;
        const dx = du * 6.283;
        const ang = Math.sqrt(dx * dx + (e - eSun) * (e - eSun) * 4.0);
        const glow = Math.pow(clamp01(1 - ang / 4.4), 2.2);
        r += 32 * glow; g += 24 * glow; b += 15 * glow;

        // high cirrus above the horizon — must LIGHTEN the new brighter sky, never darken it
        if (e > 0.01) {
          const cn = fbm2(u * 22 + e * 3.0, e * 26, 4, 771);
          const cov = smoothstep(0.52, 0.78, cn) * smoothstep(0.01, 0.16, e) * (1 - smoothstep(0.42, 0.85, e));
          const lit = clamp01(0.35 + glow * 2.4);
          r = lerp(r, lerp(152, 224, lit), cov * 0.5);
          g = lerp(g, lerp(141, 208, lit), cov * 0.5);
          b = lerp(b, lerp(140, 190, lit), cov * 0.5);
        }

        // the sea of cloud we are floating above
        if (e < -0.015) {
          const t = smoothstep(-0.02, -0.30, e);
          const cn = fbm2(u * 15, (-e) * 13 + 4.0, 5, 313);
          const lump = clamp01(cn * 1.35 - 0.18);
          const lit = clamp01(0.30 + glow * 2.0 + lump * 0.55) * (1 - smoothstep(0.28, 0.95, -e) * 0.62);
          const cr = lerp(120, 208, lit), cg = lerp(104, 186, lit), cb = lerp(102, 162, lit);
          const k = t * clamp01(0.35 + lump * 0.95);
          r = lerp(r, cr, k); g = lerp(g, cg, k); b = lerp(b, cb, k);
        }

        // dither — the gradient must never band
        const dth = (h1(i * 7 + j * 131, 5) - 0.5) * 1.6;
        d[o] = clamp(r + dth, 0, 255);
        d[o + 1] = clamp(g + dth, 0, 255);
        d[o + 2] = clamp(b + dth, 0, 255);
        d[o + 3] = 255;
      }
    }
    return this._keepTex(dataTex(W, H, d, {
      srgb: true, wrapS: THREE.RepeatWrapping, wrapT: THREE.ClampToEdgeWrapping,
    }));
  }

  _buildSky() {
    // ---- dome (rides the camera: it is at infinity) -----------------------------------
    const g = this._keepGeo(new THREE.SphereGeometry(330, 48, 32));
    const m = this._keepMat(new THREE.MeshBasicMaterial({
      map: this._makeSkyTexture(), side: THREE.BackSide,
      fog: false, depthWrite: false, dithering: true,
    }));
    this.skyDome = new THREE.Mesh(g, m);
    this.skyDome.frustumCulled = false;
    this.skyDome.renderOrder = -1000;
    this.root.add(this.skyDome);

    // ---- sun: hot core + huge soft halo ------------------------------------------------
    // Both use the LOCAL glow generator, not the shared radialGradient(): that one does not
    // quite reach alpha 0 at the sprite border, and at 218 units across the halo's own quad
    // edge was one of the rectangles visible in the empty sky.
    const coreTex = this._makeGlowTex(3.0, 0.9);
    const haloTex = this._makeGlowTex(2.0, 0.15);

    this.sunGroup = new THREE.Group();
    this.sunGroup.position.copy(this.sunPos);

    const halo = new THREE.Mesh(
      this._keepGeo(new THREE.PlaneGeometry(1, 1)),
      this._keepMat(new THREE.MeshBasicMaterial({
        map: haloTex, color: PAL.sunHalo, transparent: true, opacity: 0.30,
        blending: THREE.AdditiveBlending, depthWrite: false, fog: false,
      })),
    );
    // The sun sits at u = 0.819 and the left frame edge is u = 0.821 — it is effectively ON
    // the left edge at the default framing, so a 218-unit halo at 0.55 alpha was lifting the
    // whole left third of the sky (and, through bloom, the background behind Ember by ~25
    // luma more than behind Titan). Smaller and dimmer: the disc still carries the drama.
    this._haloScale = 168;
    halo.scale.set(this._haloScale, this._haloScale, 1);
    halo.renderOrder = -100;
    this.sunGroup.add(halo);

    const disc = new THREE.Mesh(
      this._keepGeo(new THREE.PlaneGeometry(1, 1)),
      this._keepMat(new THREE.MeshBasicMaterial({
        map: coreTex, color: PAL.sun, transparent: true, opacity: 1.0,
        blending: THREE.AdditiveBlending, depthWrite: false, fog: false,
      })),
    );
    disc.scale.set(59, 59, 1);
    disc.renderOrder = -99;
    this.sunGroup.add(disc);
    this._sunHalo = halo;
    this._sunDisc = disc;

    this.root.add(this.sunGroup);
    this._parallax.push({ o: this.sunGroup, kx: 0.94, ky: 0.94, bx: this.sunPos.x, by: this.sunPos.y });

    // ---- god rays: additive blades fanning out of the sun, cut by the ridges ------------
    // Own texture: the shared trailRamp() is a 1D ramp, so the blade's long edges were hard
    // and drew visible rectangles across the sky. This one falls to zero on all four sides.
    const rayTex = this._makeRayTex();
    const rayMat = this._keepMat(new THREE.MeshBasicMaterial({
      map: rayTex, color: PAL.ray, transparent: true, opacity: 0.085,
      blending: THREE.AdditiveBlending, depthWrite: false, depthTest: true, fog: false,
      side: THREE.DoubleSide,
    }));
    const RAYS = 9;
    const rays = new THREE.InstancedMesh(this._keepGeo(new THREE.PlaneGeometry(1, 1)), rayMat, RAYS);
    rays.frustumCulled = false;
    rays.renderOrder = -90;
    const rnd = this._rand;
    for (let i = 0; i < RAYS; i++) {
      const ang = -0.62 + (i / (RAYS - 1)) * 1.28 + (rnd() - 0.5) * 0.07;
      const len = 210 + rnd() * 150;
      const wid = 7 + rnd() * 20;
      this._rayData.push({ ang, len, wid, phase: rnd() * 6.283, spd: 0.06 + rnd() * 0.09 });
      this._writeRay(rays, i, ang, len, wid);
    }
    rays.instanceMatrix.needsUpdate = true;
    this._rays = rays;
    this._rayMat = rayMat;

    // the rays live in the mountain band so the ridges occlude them — that sells volume
    const rayHolder = new THREE.Group();
    rayHolder.position.set(this.sunPos.x * 0.55, this.sunPos.y * 0.9, -128);
    rayHolder.add(rays);
    this.root.add(rayHolder);
    this._parallax.push({ o: rayHolder, kx: 0.72, ky: 0.80, bx: rayHolder.position.x, by: rayHolder.position.y });
  }

  /** A god-ray blade: bright at the sun end, zero on every border. */
  _makeRayTex() {
    const W = 128, H = 32;
    const d = new Uint8Array(W * H * 4);
    let o = 0;
    for (let j = 0; j < H; j++) {
      const v = (j + 0.5) / H;
      const across = 1 - Math.abs(v - 0.5) * 2;              // 0 at both long edges
      const prof = Math.pow(clamp01(across), 1.35) * smoothstep(0.0, 0.22, across);
      for (let i = 0; i < W; i++, o += 4) {
        const u = (i + 0.5) / W;
        const along = Math.pow(clamp01(1 - u), 2.1) * smoothstep(0.0, 0.09, u);
        const a = clamp01(prof * along);
        d[o] = 255; d[o + 1] = 255; d[o + 2] = 255;
        d[o + 3] = clamp(a * 255, 0, 255);
      }
    }
    return this._keepTex(dataTex(W, H, d, { srgb: false }));
  }

  _writeRay(mesh, i, ang, len, wid) {
    this._q.setFromAxisAngle(this._axisZ, ang);
    this._v.set(Math.cos(ang) * len * 0.5, Math.sin(ang) * len * 0.5, 0);
    this._s.set(len, wid, 1);
    this._m4.compose(this._v, this._q, this._s);
    mesh.setMatrixAt(i, this._m4);
  }

  // =========================================================================================
  // BACKDROP — mountains, cloud sea, cloud banks, birds
  // =========================================================================================

  _buildBackdrop() {
    // ---- mountain ridges (opaque; the furthest is drawn first) --------------------------
    for (let i = 0; i < RIDGES.length; i++) {
      const cfg = RIDGES[i];
      const halfW = Math.abs(cfg.z) * 0.72 + 60;
      const g = this._keepGeo(ridgeGeometry(cfg, PAL.ridge[i], PAL.ridgeRim[i], PAL.ridgeHaze[i], halfW, -170));
      const mesh = new THREE.Mesh(g, this.matRidge[i]);
      mesh.position.set(0, 0, cfg.z);
      mesh.frustumCulled = false;
      mesh.renderOrder = -984 + (RIDGES.length - 1 - i);
      this.root.add(mesh);
      this._parallax.push({ o: mesh, kx: cfg.kx, ky: cfg.ky, bx: 0, by: 0 });
    }

    this._buildCloudSea();
    this._buildCloudBanks();
    this._buildBirds();
  }

  _makeCloudSeaTexture() {
    const W = 512, H = 256;
    const d = new Uint8Array(W * H * 4);
    let o = 0;
    for (let j = 0; j < H; j++) {
      const v = (j + 0.5) / H;                    // 0 = bottom of the plane, 1 = top edge
      for (let i = 0; i < W; i++, o += 4) {
        const u = (i + 0.5) / W;
        const n = fbm2(u * 26, v * 9 + 3, 5, 991);
        const edge = smoothstep(0.88, 0.56, v + (n - 0.5) * 0.30);
        const a = clamp01(edge) * clamp01(0.5 + n * 1.0);
        // deliberately kept below fighter value — a fighter recovering from below must read
        const lit = clamp01(smoothstep(0.20, 0.80, v) * (0.35 + n * 0.9));
        // ROUND 2c: this plane's top edge lands at screen y ~654 at the default framing, i.e.
        // INSIDE the band the fighters occupy, so its old 42..126 range was a big dark smear
        // right where the readability contract needs 90-120. Re-authored as a genuinely sunlit
        // cloud deck that sits just under the new horizon sky.
        const r = lerp(96, 196, lit), g = lerp(82, 178, lit), b = lerp(84, 156, lit);
        const dth = (h1(i * 13 + j * 71, 3) - 0.5) * 2.0;
        d[o] = clamp(r + dth, 0, 255);
        d[o + 1] = clamp(g + dth, 0, 255);
        d[o + 2] = clamp(b + dth, 0, 255);
        d[o + 3] = clamp(a * 255, 0, 255);
      }
    }
    return this._keepTex(dataTex(W, H, d, {
      srgb: true, wrapS: THREE.RepeatWrapping, wrapT: THREE.ClampToEdgeWrapping,
    }));
  }

  _buildCloudSea() {
    const tex = this._makeCloudSeaTexture();
    tex.repeat.set(3, 1);
    const mat = this._keepMat(new THREE.MeshBasicMaterial({
      map: tex, transparent: true, opacity: 0.82, depthWrite: false, depthTest: true,
      fog: false, dithering: true,
    }));
    const g = this._keepGeo(new THREE.PlaneGeometry(560, 132));
    const mesh = new THREE.Mesh(g, mat);
    // Raised so the sunlit top edge caps the bases of the (now much lower) mountain layers
    // instead of sitting a full frame below them.
    mesh.position.set(0, -68, -58);
    mesh.frustumCulled = false;
    mesh.renderOrder = -80;
    this.root.add(mesh);
    this._cloudSeaTex = tex;
    this._parallax.push({ o: mesh, kx: 0.30, ky: 0.44, bx: 0, by: -68 });
  }

  /**
   * Radial glow sprite whose alpha is FORCED to zero at the border. The shared
   * radialGradient() sprite does not quite reach zero, so every additive quad using it drew a
   * faint rectangle outline in the sky.
   */
  _makeGlowTex(power, coreBoost) {
    const N = 128;
    const d = new Uint8Array(N * N * 4);
    let o = 0;
    for (let j = 0; j < N; j++) {
      const v = (j + 0.5) / N;
      for (let i = 0; i < N; i++, o += 4) {
        const u = (i + 0.5) / N;
        const dx = (u - 0.5) * 2, dy = (v - 0.5) * 2;
        const r = Math.min(1.4, Math.sqrt(dx * dx + dy * dy));
        let a = Math.pow(clamp01(1 - r), power) + coreBoost * Math.pow(clamp01(1 - r), 9);
        a *= smoothstep(1.0, 0.72, r);
        d[o] = 255; d[o + 1] = 255; d[o + 2] = 255;
        d[o + 3] = clamp(clamp01(a) * 255, 0, 255);
      }
    }
    return this._keepTex(dataTex(N, N, d, { srgb: false }));
  }

  /** Soft cloud sprite whose alpha is guaranteed to reach 0 at the border — no quad edges. */
  _makeCloudPuffTex() {
    const N = 128;
    const d = new Uint8Array(N * N * 4);
    let o = 0;
    for (let j = 0; j < N; j++) {
      const v = (j + 0.5) / N;
      for (let i = 0; i < N; i++, o += 4) {
        const u = (i + 0.5) / N;
        const dx = (u - 0.5) * 2, dy = (v - 0.5) * 2.35;
        const rr = Math.sqrt(dx * dx + dy * dy);
        const n = fbm2(u * 5.5, v * 5.0, 4, 411);
        const body = smoothstep(1.02, 0.20, rr + (n - 0.5) * 0.55);
        let a = clamp01(body) * clamp01(0.35 + n * 1.15);
        // THE SKY SEAM. The noise term could push `body` above zero right at the border, so
        // every cloud-bank quad drew a faint hard-edged rectangle in the empty sky
        // (measured: a +13.5 luma step across a 400 px row in match_idle). Force alpha to
        // zero on the quad boundary — the same guarantee `_makeGlowTex` already makes.
        // The fade has to start well inside the quad and the outer texels have to be HARD
        // zero: with ClampToEdge + mipmaps, a border texel carrying even alpha 0.006 blends
        // upward at every mip level and paints a faint rectangle outline across the sky.
        // Measured before/after on the empty-sky window: a 16.5 luma step -> under 1.0.
        const nu = Math.abs(u - 0.5) * 2, nv = Math.abs(v - 0.5) * 2;
        a *= smoothstep(0.96, 0.58, Math.max(nu, nv));
        if (i < 5 || j < 5 || i >= N - 5 || j >= N - 5) a = 0;
        const lit = clamp01(0.45 + (1 - v) * 0.35 + n * 0.35);
        d[o] = clamp(126 + 46 * lit, 0, 255);
        d[o + 1] = clamp(110 + 46 * lit, 0, 255);
        d[o + 2] = clamp(101 + 40 * lit, 0, 255);
        d[o + 3] = clamp(a * 255, 0, 255);
      }
    }
    return this._keepTex(dataTex(N, N, d, { srgb: true }));
  }

  _buildCloudBanks() {
    const tex = this._makeCloudPuffTex();
    const geo = this._keepGeo(new THREE.PlaneGeometry(1, 1));
    const rnd = this._rand;
    const cLit = new THREE.Color(PAL.cloudLit);
    const cDark = new THREE.Color(PAL.cloudDark);

    const banks = [
      { n: 14, z0: -46, z1: -92, ro: -72, kx: 0.42, ky: 0.50, sc: 1.0, op: 0.20, tint: 0.55 },
      { n: 12, z0: -112, z1: -178, ro: -76, kx: 0.66, ky: 0.72, sc: 1.7, op: 0.16, tint: 0.22 },
    ];

    for (const b of banks) {
      const mat = this._keepMat(new THREE.MeshBasicMaterial({
        map: tex, transparent: true, opacity: b.op, depthWrite: false, depthTest: true,
        fog: false, dithering: true,
      }));
      const inst = new THREE.InstancedMesh(geo, mat, b.n);
      inst.frustumCulled = false;
      inst.renderOrder = b.ro;
      const data = [];
      for (let i = 0; i < b.n; i++) {
        const w = (50 + rnd() * 88) * b.sc;   // the sprite now fades inside the quad
        const item = {
          x: (rnd() - 0.5) * 380 * b.sc,
          y: -16 + rnd() * 40,
          z: lerp(b.z0, b.z1, rnd()),
          w, h: w * (0.20 + rnd() * 0.20),
          spd: (0.35 + rnd() * 0.75) * (b.sc > 1 ? 0.45 : 1),
          span: 400 * b.sc,
        };
        data.push(item);
        this._col.copy(cDark).lerp(cLit, b.tint * (0.4 + rnd() * 0.9));
        inst.setColorAt(i, this._col);
        this._writeCloud(inst, i, item);
      }
      inst.instanceMatrix.needsUpdate = true;
      if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
      this._clouds.push({ inst, data });
      this.root.add(inst);
      this._parallax.push({ o: inst, kx: b.kx, ky: b.ky, bx: 0, by: 0 });
    }
  }

  _writeCloud(inst, i, c) {
    this._v.set(c.x, c.y, c.z);
    this._q.identity();
    this._s.set(c.w, c.h, 1);
    this._m4.compose(this._v, this._q, this._s);
    inst.setMatrixAt(i, this._m4);
  }

  _buildBirds() {
    // a flat "V" — two thin triangles; at 80+ units it reads as a wing silhouette
    const pos = new Float32Array([
      0, 0, 0, -1.0, 0.42, 0, -0.72, -0.05, 0,
      0, 0, 0, 0.72, -0.05, 0, 1.0, 0.42, 0,
    ]);
    const g = this._keepGeo(new THREE.BufferGeometry());
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.computeVertexNormals();
    g.computeBoundingSphere();
    // ROUND 2: was 11 birds at opacity 0.85 in near-black — a scatter of high-contrast
    // punctuation marks competing with the fighters. Now 5, at a value close to the sky.
    const mat = this._keepMat(new THREE.MeshBasicMaterial({
      color: 0x594c50, side: THREE.DoubleSide, fog: true,
      transparent: true, opacity: 0.30, depthWrite: false,
    }));
    const N = 5;
    const inst = new THREE.InstancedMesh(g, mat, N);
    inst.frustumCulled = false;
    inst.renderOrder = -970;
    const rnd = this._rand;
    for (let i = 0; i < N; i++) {
      this._birds.push({
        x: (rnd() - 0.5) * 150, y: 12 + rnd() * 26, z: -70 - rnd() * 40,
        spd: (2.2 + rnd() * 2.4) * (rnd() > 0.5 ? 1 : -1),
        flap: 5.5 + rnd() * 3.2, phase: rnd() * 6.283,
        sc: 0.9 + rnd() * 0.7, bob: 0.5 + rnd() * 1.4,
      });
    }
    this._birdMesh = inst;
    this.root.add(inst);
    this._parallax.push({ o: inst, kx: 0.62, ky: 0.68, bx: 0, by: 0 });
  }

  // =========================================================================================
  // FORGE TEMPLE — the mid-ground structure the stage belongs to
  // =========================================================================================

  _buildForgeTemple() {
    const group = new THREE.Group();

    // ---- two colossal fluted pillars framing the arena --------------------------------
    // ROUND 2: at the tighter round-2 framing these were close enough to eat ~10% of the
    // frame down each side in the ko shot (reported as "black void at the frame edges" —
    // it was unlit near-z geometry, not missing backdrop). Pushed 6 units further out in x
    // and 7 units further back in -z, and their albedo dropped with the rest of the set.
    const PX = 30.0, PZ = -26.0;
    const pillarParts = [];
    for (const sx of [-1, 1]) {
      const x = PX * sx, z = PZ;
      const shaft = new THREE.CylinderGeometry(1.95, 2.25, 46, 14, 1);
      shaft.translate(x, -6, z);
      pillarParts.push(shaft);
      for (let f = 0; f < 14; f++) {
        const a = (f / 14) * Math.PI * 2;
        const flute = new THREE.BoxGeometry(0.34, 44, 0.34);
        flute.translate(x + Math.cos(a) * 2.0, -6, z + Math.sin(a) * 2.0);
        pillarParts.push(flute);
      }
      const cap = boxBeveled(6.0, 1.5, 6.0, 0.16);
      cap.translate(x, 17.4, z);
      pillarParts.push(cap);
      const neck = new THREE.CylinderGeometry(2.5, 2.0, 1.1, 14, 1);
      neck.translate(x, 16.2, z);
      pillarParts.push(neck);
      const collar = new THREE.CylinderGeometry(2.55, 2.55, 0.7, 14, 1);
      collar.translate(x, 6.4, z);
      pillarParts.push(collar);
    }
    const pillars = new THREE.Mesh(this._keepGeo(mergeAll(pillarParts)), this.matBackStone);
    group.add(pillars);

    // rune collars
    const collarParts = [];
    for (const sx of [-1, 1]) {
      const r = new THREE.CylinderGeometry(2.62, 2.62, 0.9, 14, 1, true);
      r.translate(PX * sx, 8.1, PZ);
      collarParts.push(r);
      const r2 = new THREE.CylinderGeometry(2.32, 2.32, 0.7, 14, 1, true);
      r2.translate(PX * sx, -14.0, PZ);
      collarParts.push(r2);
    }
    group.add(new THREE.Mesh(this._keepGeo(mergeAll(collarParts)), this.matBackMetal));

    // ---- the furnace: a dark mass with molten mouths, far below and behind -------------
    const furnaceParts = [];
    furnaceParts.push(extrudeProfile([
      [-11.5, -8.5], [11.5, -8.5], [10.2, -14.0], [7.5, -19.0], [-7.5, -19.0], [-10.2, -14.0],
    ], 7, -18));
    const lintel = boxBeveled(26, 1.7, 8.4, 0.2);
    lintel.translate(0, -8.0, -21.5);
    furnaceParts.push(lintel);
    for (let i = -2; i <= 1; i++) {
      const buttress = boxBeveled(1.5, 11, 2.2, 0.12);
      buttress.translate((i + 0.5) * 5.0, -13.5, -16.2);
      furnaceParts.push(buttress);
    }
    group.add(new THREE.Mesh(this._keepGeo(mergeAll(furnaceParts)), this.matBackStone));

    const mouthParts = [];
    for (let i = -1; i <= 1; i++) {
      const m = boxBeveled(3.6, 4.2, 0.6, 0.08);
      m.translate(i * 5.0, -12.4, -17.6);
      mouthParts.push(m);
    }
    group.add(new THREE.Mesh(this._keepGeo(mergeAll(mouthParts)), this.matMolten));

    // ---- the crucible glow: bottom light for the whole underside ------------------------
    const crucible = new THREE.Mesh(
      this._keepGeo(new THREE.PlaneGeometry(1, 1)),
      this._keepMat(new THREE.MeshBasicMaterial({
        map: this._makeGlowTex(1.7, 0.5),
        color: 0xd06225, transparent: true, opacity: 0.28,
        blending: THREE.AdditiveBlending, depthWrite: false, depthTest: true, fog: false,
      })),
    );
    crucible.scale.set(80, 46, 1);
    crucible.position.set(0, -20, -13);
    crucible.renderOrder = -60;
    group.add(crucible);
    this._crucible = crucible;

    // ---- three slow gears --------------------------------------------------------------
    // They used to be 11-metre discs at z = -16 and read as black holes punched in the sky.
    // Now they are half the apparent size, pushed twice as far back (so both the fog and the
    // airlight term wash them out), and lit rather than silhouetted.
    // ROUND 2: at z = -34 they were the LARGEST shapes in the upper half of the frame and
    // the highest-key objects in the image (measured p99 luma 208 against a 191 sky), and in
    // every showcase they sat tangent to the character's head, crowning it with spokes.
    // Pushed to z = -52/-58 (0.72x apparent size), swung ~7 units further out in x so the
    // cluster never occupies the region directly above stage centre, and dropped to a value
    // that reads as haze-washed structure instead of white cut-outs.
    // ROUND 2b: swung a further ~28% out in x and lifted, so at the showcase framing (camera
    // ~4.5 u out, character on the centre line) the cluster clears the head band entirely
    // instead of sitting tangent to it.
    const GZ = -52, GZ2 = -58;
    const gA = new THREE.Mesh(this._keepGeo(gearGeometry(22, 3.35, 2.80, 0.62, 0.50, 6)), this.matBackGear);
    gA.position.set(-28.2, 11.2, GZ);
    const gB = new THREE.Mesh(this._keepGeo(gearGeometry(15, 2.15, 1.78, 0.42, 0.42, 5)), this.matBackGear);
    gB.position.set(-23.2, 8.0, GZ);
    const gC = new THREE.Mesh(this._keepGeo(gearGeometry(18, 2.75, 2.28, 0.50, 0.46, 5)), this.matBackGear);
    gC.position.set(29.8, 13.0, GZ2);
    group.add(gA, gB, gC);
    this._gears.push({ o: gA, spd: 0.085 }, { o: gB, spd: -0.129 }, { o: gC, spd: -0.062 });

    const axleParts = [];
    for (const spec of [[-28.2, 11.2, GZ, 0.5], [-23.2, 8.0, GZ, 0.34], [29.8, 13.0, GZ2, 0.4]]) {
      const a = new THREE.CylinderGeometry(spec[3], spec[3], 2.4, 10);
      a.rotateX(Math.PI / 2);
      a.translate(spec[0], spec[1], spec[2] - 0.9);
      axleParts.push(a);
    }
    group.add(new THREE.Mesh(this._keepGeo(mergeAll(axleParts)), this.matBackGear));

    // ---- banners hanging off the pillars ---------------------------------------------------
    const bannerSpots = [
      [-34.0, 6.0, -30.0, 0.0], [-38.0, 5.2, -30.0, 1.7],
      [34.0, 6.0, -30.0, 3.1], [38.0, 5.2, -30.0, 4.6],
    ];
    const banners = [];
    for (const spot of bannerSpots) {
      const bg = bannerGeometry(2.5, 8.6, 4, 12, spot[3]);
      bg.translate(spot[0], spot[1], spot[2]);
      banners.push(bg);
    }
    let bannerGeo = banners.length > 1 ? mergeGeometries(banners, false) : banners[0];
    if (!bannerGeo) bannerGeo = banners[0];
    for (const b of banners) if (b !== bannerGeo) b.dispose();
    this._keepGeo(bannerGeo);
    const bannerMesh = new THREE.Mesh(bannerGeo, this.matBanner);
    bannerMesh.frustumCulled = false;
    group.add(bannerMesh);

    const railParts = [];
    for (const spot of bannerSpots) {
      const r = new THREE.CylinderGeometry(0.09, 0.09, 2.9, 6);
      r.rotateZ(Math.PI / 2);
      r.translate(spot[0], spot[1] + 0.06, spot[2]);
      railParts.push(r);
    }
    group.add(new THREE.Mesh(this._keepGeo(mergeAll(railParts)), this.matBackMetal));

    this.root.add(group);
    this._temple = group;

    // ---- the forge's own warm light (added once at init: the light count never changes) --
    this.forgeLight = new THREE.PointLight(0xf07c38, 11, 20, 2);
    this.forgeLight.castShadow = false;
    this.forgeLight.position.set(0, -8.6, -2.0);
    this.root.add(this.forgeLight);
  }

  // =========================================================================================
  // MAIN PLATFORM — the sculpted forge mass
  // =========================================================================================

  _buildMainPlatform() {
    const X1 = this.main.x1, X2 = this.main.x2, TOP = this.main.y;
    const BOT = this.bodyBottom;
    const ZF = 1.45, ZB = -3.55, DEPTH = ZF - ZB;
    const HULL_TOP = TOP - 0.16;
    const W = X2 - X1;

    const group = new THREE.Group();

    // ---- 1. the hull: vertical shoulders (that is where wall-jumps land), then a keel ---
    const rightSide = [
      [X2, -1.42], [X2 - 0.30, -1.80], [X2 - 1.02, -2.22], [X2 - 2.35, -2.86],
      [X2 - 4.02, -3.55], [X2 - 5.52, -4.28], [X2 - 6.70, -4.98], [X2 - 7.62, -5.40],
      [0, BOT - 0.14],
    ];
    this._hullRight = rightSide;   // the underside curve everything below hangs off
    const hp = [[X1, HULL_TOP], [X2, HULL_TOP]];
    for (const p of rightSide) hp.push(p);
    for (let i = rightSide.length - 2; i >= 0; i--) hp.push([-rightSide[i][0], rightSide[i][1]]);

    const hull = new THREE.Mesh(this._keepGeo(extrudeProfile(hp, DEPTH, ZF, 0)), this.matHull);
    hull.castShadow = true;
    hull.receiveShadow = true;
    group.add(hull);

    // ---- 2. the belly plate: a second stone layer proud of the front face ---------------
    // Sits BELOW the frieze band so it never occludes the carved trim.
    const belly = [[-8.34 * (X2 / 8.6), -1.30], [8.34 * (X2 / 8.6), -1.30]];
    const lower = rightSide.map((p) => [p[0] * 0.97, p[1] * 0.96]);
    for (const p of lower) belly.push(p);
    for (let i = lower.length - 2; i >= 0; i--) belly.push([-lower[i][0], lower[i][1]]);
    const bellyMesh = new THREE.Mesh(this._keepGeo(extrudeProfile(belly, 0.8, ZF + 0.34)), this.matHull);
    bellyMesh.castShadow = true;
    bellyMesh.receiveShadow = true;
    group.add(bellyMesh);
    const bellyBack = new THREE.Mesh(this._keepGeo(extrudeProfile(belly, 0.8, ZB + 0.46)), this.matHull);
    bellyBack.receiveShadow = true;
    group.add(bellyBack);

    // ---- 3. the deck: the exact walkable surface, TOP FACE AT y = TOP -------------------
    const deckGeo = this._keepGeo(boxBeveled(W, 0.22, 4.5, 0.045));
    deckGeo.translate((X1 + X2) * 0.5, TOP - 0.11, -1.05);   // z -3.30 .. 1.20
    const deck = new THREE.Mesh(deckGeo, this.matDeck);
    deck.castShadow = true;
    deck.receiveShadow = true;
    group.add(deck);

    // The hero surface: a single quad carrying the bespoke deck map — worn slabs, a walked-in
    // path, contact darkening into the ledge caps, a light-catch inside the front edge and
    // four real cracks with molten glow. Sits 3 mm proud so it never z-fights the plate.
    const topGeo = this._keepGeo(new THREE.PlaneGeometry(W - 0.02, 4.46));
    topGeo.rotateX(-Math.PI / 2);
    topGeo.translate((X1 + X2) * 0.5, TOP + 0.003, -1.05);
    const deckTop = new THREE.Mesh(topGeo, this.matDeckTop);
    deckTop.receiveShadow = true;
    group.add(deckTop);

    // ---- 4. carved metal cornice framing the deck ---------------------------------------
    const cornParts = [];
    for (const z of [1.34, -3.44]) {
      const rail = boxBeveled(W, 0.30, 0.34, 0.05);
      rail.translate(0, TOP - 0.17, z);
      cornParts.push(rail);
    }
    for (let i = 0; i < 34; i++) {
      const x = X1 + 0.35 + (i / 33) * (W - 0.7);
      for (const z of [1.48, -3.58]) {
        const r = new THREE.SphereGeometry(0.055, 6, 4);
        r.translate(x, TOP - 0.17, z);
        cornParts.push(r);
      }
    }
    const cornice = new THREE.Mesh(this._keepGeo(mergeAll(cornParts)), this.matTrim);
    cornice.castShadow = true;
    cornice.receiveShadow = true;
    group.add(cornice);

    // ---- 5. the belt: heavy forged iron with three restrained accents -----------------------
    // The old version was a tiled glowing-circuit texture: at this width it repeated ~17
    // times and read as yellow-and-black hazard tape. It is now plain dark forged plate,
    // one continuous molten seam, and five hand-placed rivet lamps. Nothing repeats fast.
    const friezeParts = [];
    const surrParts = [];
    const accentParts = [];
    for (const sgn of [1, -1]) {
      const base = sgn > 0 ? ZF : ZB;

      // recessed forged plate
      const band = boxBeveled(W - 1.0, 0.74, 0.09, 0.03);
      band.translate(0, TOP - 0.80, base + sgn * 0.035);
      friezeParts.push(band);

      // proud bronze rails top and bottom
      for (const dy of [-0.40, -1.20]) {
        const s = boxBeveled(W - 0.72, 0.13, 0.12, 0.035);
        s.translate(0, TOP + dy, base + sgn * 0.090);
        surrParts.push(s);
      }

      // three heavy verticals — bay markers, not a picket fence
      for (const x of [-5.5, 0, 5.5]) {
        const s = boxBeveled(0.30, 0.86, 0.15, 0.04);
        s.translate(x, TOP - 0.80, base + sgn * 0.095);
        surrParts.push(s);
        const cap = boxBeveled(0.44, 0.14, 0.17, 0.035);
        cap.translate(x, TOP - 0.40, base + sgn * 0.100);
        surrParts.push(cap);
      }

      // ONE continuous molten seam low in the plate — a single confident line
      const seam = boxBeveled(W - 1.6, 0.055, 0.055, 0.02);
      seam.translate(0, TOP - 1.02, base + sgn * 0.070);
      accentParts.push(seam);

      // five rivet lamps
      for (let i = -2; i <= 2; i++) {
        const lamp = new THREE.SphereGeometry(0.075, 8, 6);
        lamp.translate(i * 2.75, TOP - 0.60, base + sgn * 0.085);
        accentParts.push(lamp);
      }
    }
    group.add(new THREE.Mesh(this._keepGeo(mergeAll(friezeParts)), this.matDarkForge));
    group.add(new THREE.Mesh(this._keepGeo(mergeAll(accentParts)), this.matMolten));

    const surround = new THREE.Mesh(this._keepGeo(mergeAll(surrParts)), this.matTrim);
    surround.castShadow = true;
    group.add(surround);

    // ---- 6. LEDGE CAPS — exactly at x = X1 / X2 with their top at y = TOP -----------------
    const ledgeParts = [];
    const runeParts = [];
    for (const spec of [[-1, X1], [1, X2]]) {
      const sx = spec[0], ex = spec[1];
      // forged cap: outer face lands EXACTLY on the ledge x
      const cap = boxBeveled(0.60, 0.86, 5.4, 0.07);
      cap.translate(ex - sx * 0.30, TOP - 0.43, -1.05);
      ledgeParts.push(cap);
      // grab lip: the thing that shouts "you can hang here"
      const lip = boxBeveled(0.86, 0.22, 5.9, 0.05);
      lip.translate(ex - sx * 0.43, TOP - 0.11, -1.05);
      ledgeParts.push(lip);
      // hooked claws down the outer face
      for (const z of [1.55, -0.6, -2.75]) {
        const claw = boxBeveled(0.34, 1.35, 0.50, 0.05);
        claw.translate(ex - sx * 0.17, TOP - 0.70, z);
        ledgeParts.push(claw);
      }
      const bolt = new THREE.CylinderGeometry(0.13, 0.13, 5.6, 8);
      bolt.rotateX(Math.PI / 2);
      bolt.translate(ex - sx * 0.30, TOP - 0.62, -1.05);
      ledgeParts.push(bolt);
      // molten stripe on the outer face — readable from far off-stage during a recovery
      const glow = boxBeveled(0.09, 0.50, 5.0, 0.02);
      glow.translate(ex - sx * 0.05, TOP - 0.44, -1.05);
      runeParts.push(glow);
    }
    const ledges = new THREE.Mesh(this._keepGeo(mergeAll(ledgeParts)), this.matTrim);
    ledges.castShadow = true;
    ledges.receiveShadow = true;
    group.add(ledges);
    group.add(new THREE.Mesh(this._keepGeo(mergeAll(runeParts)), this.matMolten));

    this.root.add(group);
    this._platformGroup = group;
  }

  // =========================================================================================
  // UNDERSIDE — players stare at this the whole time they are recovering
  // =========================================================================================

  /** y of the hull's underside at world x — everything below the platform hangs off this. */
  _hullBottom(x) {
    const pts = this._hullRight;
    if (!pts) return -2;
    const ax = Math.abs(x);
    if (ax >= pts[0][0]) return pts[0][1];
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1];
      if (ax <= a[0] && ax >= b[0]) {
        const t = (a[0] - ax) / Math.max(1e-6, a[0] - b[0]);
        return a[1] + (b[1] - a[1]) * t;
      }
    }
    return pts[pts.length - 1][1];
  }

  _buildUnderside() {
    const group = new THREE.Group();
    const rnd = this._rand;
    const hb = (x) => this._hullBottom(x);

    // ---- buttresses: angled struts standing off the hull, down toward the keel ----------
    const spots = [
      { ax: 7.6, ay: hb(7.6) + 0.10, bx: 3.6, by: hb(3.6) - 1.05 },
      { ax: 5.6, ay: hb(5.6) + 0.10, bx: 2.2, by: hb(2.2) - 1.30 },
      { ax: 3.6, ay: hb(3.6) + 0.10, bx: 0.9, by: hb(0.9) - 1.25 },
    ];
    const zRows = [1.05, -1.05, -3.10];
    const strutCount = 2 * spots.length * zRows.length;
    const struts = new THREE.InstancedMesh(
      this._keepGeo(boxBeveled(0.34, 1, 0.62, 0.05)), this.matSteel, strutCount,
    );
    struts.castShadow = true;
    struts.frustumCulled = false;
    let si = 0;
    for (const sx of [-1, 1]) {
      for (const s of spots) {
        for (const z of zRows) {
          const ax = s.ax * sx, bx = s.bx * sx;
          const dx = bx - ax, dy = s.by - s.ay;
          const len = Math.hypot(dx, dy);
          const ang = Math.atan2(dy, dx) - Math.PI / 2;
          this._q.setFromAxisAngle(this._axisZ, ang);
          this._v.set((ax + bx) * 0.5, (s.ay + s.by) * 0.5, z);
          this._s.set(1, len, 1);
          this._m4.compose(this._v, this._q, this._s);
          struts.setMatrixAt(si++, this._m4);
        }
      }
    }
    struts.instanceMatrix.needsUpdate = true;
    group.add(struts);

    // ---- forge vents burning through the belly plate ---------------------------------------
    // They follow the hull curve, so the underside reads as a shaped hull and not a slab.
    const ventParts = [];
    const houseParts = [];
    for (let i = -2; i <= 2; i++) {
      const x = i * 2.2;
      const y = hb(x) * 0.72;
      for (const spec of [[1.86, 1.89], [-3.96, -3.99]]) {   // [housing z, grille z]
        const h = boxBeveled(1.9, 0.62, 0.30, 0.05);
        h.translate(x, y, spec[0]);
        houseParts.push(h);
        const v = boxBeveled(1.5, 0.34, 0.26, 0.04);
        v.translate(x, y, spec[1]);
        ventParts.push(v);
      }
    }
    group.add(new THREE.Mesh(this._keepGeo(mergeAll(ventParts)), this.matMolten));
    group.add(new THREE.Mesh(this._keepGeo(mergeAll(houseParts)), this.matTrim));

    // ---- chains: under the platform, plus the soft-platform suspension -------------------
    // Link stock thickened from 33 mm to 56 mm: at 1080p the old chains rendered ~4 px of
    // tube and aliased into broken dotted lines. 56 mm reads as a continuous ~7 px chain.
    const chainGeo = this._keepGeo(chainGeometry(18, 0.112, 0.042));
    const chainLen = chainGeo.userData.length;

    // anchors sit just inside the hull surface so the top link emerges out of the stone
    const anchors = [];
    for (const sx of [-1, 1]) {
      for (const a of [
        { x: 6.90, z: 0.90, sy: 1.05, sway: 0.055, lantern: true },
        { x: 4.60, z: -1.40, sy: 1.40, sway: 0.045, lantern: true },
        { x: 2.60, z: 0.40, sy: 0.85, sway: 0.070, lantern: false },
        { x: 8.05, z: -2.60, sy: 1.25, sway: 0.050, lantern: true },
      ]) {
        anchors.push({
          x: a.x * sx, y: hb(a.x) + 0.10, z: a.z,
          sy: a.sy, sway: a.sway, lantern: a.lantern,
        });
      }
    }
    for (const p of this.soft) {
      for (const ex of [p.x1 + 0.28, p.x2 - 0.28]) {
        anchors.push({ x: ex, y: p.y - 0.30, z: -2.35, sy: 2.05, sx: 0.88, sway: 0.022, up: true, lantern: false });
      }
    }

    const chains = new THREE.InstancedMesh(chainGeo, this.matSteel, anchors.length);
    chains.frustumCulled = false;
    for (let i = 0; i < anchors.length; i++) {
      const a = anchors[i];
      a.phase = rnd() * 6.283;
      a.rate = 0.42 + rnd() * 0.32;
      a.len = chainLen * a.sy;
      this._writeChain(chains, i, a, 0);
    }
    chains.instanceMatrix.needsUpdate = true;
    this._chainMesh = chains;
    this._chains = anchors;
    group.add(chains);

    // ---- lanterns on the chains that asked for one ------------------------------------------
    const lanternAnchors = anchors.filter((a) => a.lantern);
    const lanterns = new THREE.InstancedMesh(
      this._keepGeo(lanternGeometry()), this.matTrim, lanternAnchors.length,
    );
    lanterns.castShadow = true;
    lanterns.frustumCulled = false;
    const cores = new THREE.InstancedMesh(
      this._keepGeo(new THREE.IcosahedronGeometry(0.155, 1)), this.matLanternCore, lanternAnchors.length,
    );
    cores.frustumCulled = false;
    this._lanterns = lanternAnchors;
    this._lanternMesh = lanterns;
    this._lanternCores = cores;
    for (let i = 0; i < lanternAnchors.length; i++) this._writeLantern(i, lanternAnchors[i], 0);
    lanterns.instanceMatrix.needsUpdate = true;
    cores.instanceMatrix.needsUpdate = true;
    group.add(lanterns, cores);

    // ---- keel spine ribs ---------------------------------------------------------------------
    const ribParts = [];
    for (let i = 0; i < 9; i++) {
      const x = ((i - 4) / 4) * 7.4;
      const rib = boxBeveled(0.42, 0.9, 5.4, 0.06);
      rib.translate(x, hb(x) + 0.28, -1.05);       // 17cm proud of the hull skin
      ribParts.push(rib);
    }
    const ribs = new THREE.Mesh(this._keepGeo(mergeAll(ribParts)), this.matTrim);
    ribs.castShadow = true;
    group.add(ribs);

    // ---- anchor plate + spike at the bottom of the keel ---------------------------------------
    const plateParts = [];
    const plate = boxBeveled(2.4, 0.5, 4.2, 0.08);
    plate.translate(0, this.bodyBottom - 0.30, -1.05);
    plateParts.push(plate);
    const spike = new THREE.ConeGeometry(0.5, 1.6, 8);
    spike.rotateX(Math.PI);
    spike.translate(0, this.bodyBottom - 1.2, -1.05);
    plateParts.push(spike);
    group.add(new THREE.Mesh(this._keepGeo(mergeAll(plateParts)), this.matTrim));

    this.root.add(group);
    this._undersideGroup = group;
  }

  _writeChain(mesh, i, a, t) {
    const ang = (a.up ? Math.PI : 0)
      + Math.sin(t * a.rate + a.phase) * a.sway
      + Math.sin(t * a.rate * 2.3 + a.phase * 1.6) * a.sway * 0.4;
    a.ang = ang;
    this._q.setFromAxisAngle(this._axisZ, ang);
    this._v.set(a.x, a.y, a.z);
    const th = a.sx || 1;
    this._s.set(th, a.sy, th);
    this._m4.compose(this._v, this._q, this._s);
    mesh.setMatrixAt(i, this._m4);
  }

  _writeLantern(i, a, t) {
    const ang = a.ang || 0;
    const L = a.len + 0.30;
    const lx = a.x + Math.sin(ang) * L;
    const ly = a.y - Math.cos(ang) * L;
    this._q.setFromAxisAngle(this._axisZ, ang * 0.7);
    this._v.set(lx, ly, a.z);
    this._s.set(1, 1, 1);
    this._m4.compose(this._v, this._q, this._s);
    this._lanternMesh.setMatrixAt(i, this._m4);

    const pulse = 0.92 + 0.14 * Math.sin(t * 3.1 + a.phase * 2.0);
    this._v.set(lx, ly + 0.02, a.z);
    this._s.set(pulse, pulse, pulse);
    this._m4.compose(this._v, this._q, this._s);
    this._lanternCores.setMatrixAt(i, this._m4);
  }

  // =========================================================================================
  // SOFT PLATFORMS — forged grates on floating rune slabs
  // =========================================================================================

  _buildSoftPlatforms() {
    const group = new THREE.Group();
    const TH = 0.40;                    // slab thickness; the TOP face lands exactly on p.y
    const ZF = 1.35, ZB = -2.25;
    const D = ZF - ZB;
    const cz = (ZF + ZB) * 0.5;

    const frames = [];
    const decks = [];
    const runes = [];
    const brackets = [];
    const glows = [];

    for (const p of this.soft) {
      const w = p.x2 - p.x1;
      const cx = (p.x1 + p.x2) * 0.5;

      // chamfered forged slab — top face EXACTLY at p.y
      const fr = boxBeveled(w, TH, D, 0.055);
      fr.translate(cx, p.y - TH * 0.5, cz);
      frames.push(fr);

      // the grate deck, inset, flush with the frame top
      const dk = boxBeveled(w - 0.30, 0.09, D - 0.42, 0.02);
      dk.translate(cx, p.y - 0.0415, cz);      // 3.5 mm proud: never coplanar with the frame
      decks.push(dk);

      // Cross ribs under the slab. These used to be four 10 cm × 3.3 m planks that smeared
      // into a comb of fins from any off-axis angle; they are now three short, chunky
      // corbels that read as one clear shape.
      for (let i = 0; i < 3; i++) {
        const x = cx + (i - 1) * (w * 0.30);
        const r = boxBeveled(0.34, 0.26, 1.5, 0.05);
        r.translate(x, p.y - TH - 0.12, cz);
        brackets.push(r);
      }

      // glowing rune band on the front and back faces
      for (const z of [ZF + 0.035, ZB - 0.035]) {
        const rb = boxBeveled(w - 0.90, 0.075, 0.06, 0.018);
        rb.translate(cx, p.y - 0.26, z);
        runes.push(rb);
      }

      // two molten inlays running the length of the plate — the only pattern on the top face
      for (const z of [cz + 0.62, cz - 0.62]) {
        const inl = boxBeveled(w - 0.92, 0.03, 0.09, 0.012);
        inl.translate(cx, p.y - 0.012, z);
        runes.push(inl);
      }

      // Heavy end caps so the ends read as solid — never past x1 / x2. One block each: the
      // old cap + hook + 4 m pin stack smeared into a streak from any off-axis angle.
      for (const ex of [p.x1, p.x2]) {
        const s = ex < cx ? -1 : 1;
        const b = boxBeveled(0.40, TH + 0.24, D + 0.22, 0.06);
        b.translate(ex - s * 0.20, p.y - (TH + 0.24) * 0.5, cz);   // top flush with p.y
        brackets.push(b);
      }

      glows.push({ x: cx, y: p.y - TH - 0.10, z: cz, w: w * 1.25, h: 1.5 });
    }

    // Value plan: bronze body (mid), pale stone tread (light), dark forged caps (dark).
    // The old version was a black plate with a blown-out neon strip across it.
    // Shadow plan: these slabs are thin and low-poly, so self-shadowing was producing a
    // vertical comb of acne all over the front faces. Only the tread receives.
    const frame = new THREE.Mesh(this._keepGeo(mergeAll(frames)), this.matSoftBody);
    frame.castShadow = true; frame.receiveShadow = false;
    group.add(frame);

    const deck = new THREE.Mesh(this._keepGeo(mergeAll(decks)), this.matSoftTread);
    deck.castShadow = false; deck.receiveShadow = true;
    group.add(deck);

    const bracket = new THREE.Mesh(this._keepGeo(mergeAll(brackets)), this.matSoftCap);
    bracket.castShadow = false; bracket.receiveShadow = false;
    group.add(bracket);

    group.add(new THREE.Mesh(this._keepGeo(mergeAll(runes)), this.matMolten));

    // levitation glow
    const glowMat = this._keepMat(new THREE.MeshBasicMaterial({
      map: this._makeGlowTex(2.6, 0.5),
      color: 0xa2521f, transparent: true, opacity: 0.10,
      blending: THREE.AdditiveBlending, depthWrite: false, fog: false,
    }));
    const glowMesh = new THREE.InstancedMesh(
      this._keepGeo(new THREE.PlaneGeometry(1, 1)), glowMat, glows.length,
    );
    glowMesh.frustumCulled = false;
    glowMesh.renderOrder = 6;
    for (let i = 0; i < glows.length; i++) {
      const gl = glows[i];
      this._v.set(gl.x, gl.y, gl.z);
      this._q.identity();
      this._s.set(gl.w, gl.h, 1);
      this._m4.compose(this._v, this._q, this._s);
      glowMesh.setMatrixAt(i, this._m4);
    }
    glowMesh.instanceMatrix.needsUpdate = true;
    this._softGlowMat = glowMat;
    group.add(glowMesh);

    this.root.add(group);
    this._softGroup = group;
  }

  // =========================================================================================
  // FOREGROUND — dark out-of-focus framing at positive z
  // =========================================================================================

  /**
   * The two framing pylons live at POSITIVE z (real geometry, real defocus from PostFX) but are
   * anchored to the frame edge every update — a world-fixed pylon either misses the frame
   * entirely when the camera zooms out or swallows the ledge when it zooms in. Each group is
   * authored with its INNER edge on local x = 0, so anchoring is a single subtraction.
   */
  _buildForeground() {
    // DELIBERATELY EMPTY.
    //
    // This used to be two near-black extruded pylons pinned to the frame edges. Because they
    // were unlit MeshBasic silhouettes 13 units wide and pinned at NDC 0.92, they ate ~10% of
    // the frame down each side and read as black voids where the sky should be — the single
    // worst readability bug in the shot. The backdrop dome + ridges now fill the frustum at
    // every reachable camera position, which is what the frame edge is supposed to show.
    //
    // `_frameForeground()` no-ops while `_fgL` is null, so nothing else has to change.
    this._fgL = null;
    this._fgR = null;
  }

  /** Pin the framing pylons to the frame edges at a constant apparent size. */
  _frameForeground(cam) {
    if (!this._fgL || !cam || !cam.isPerspectiveCamera) return;
    const dist = Math.max(2.2, cam.position.z - FG_Z);
    const tanH = Math.tan((cam.fov * Math.PI / 180) * 0.5);
    const halfW = dist * tanH * (cam.aspect || 1.778);
    const halfH = dist * tanH;
    const s = clamp(dist / 15, 0.38, 1.75);
    const edge = 0.92;                      // NDC x of the inner edge
    const y = cam.position.y * 0.30 - halfH * 0.06;
    // the tiny camera-x term keeps a hint of real parallax so they never feel pasted on
    this._fgL.position.set(cam.position.x - halfW * edge + cam.position.x * 0.035, y, 0);
    this._fgL.scale.set(s, s, 1);
    this._fgR.position.set(cam.position.x + halfW * edge + cam.position.x * 0.035, y, 0);
    this._fgR.scale.set(s, s, 1);
  }

  // =========================================================================================
  // EMBERS + DUST MOTES — one draw call, animated entirely on the GPU
  // =========================================================================================

  _buildMotes() {
    const N = Math.max(64, this.params.moteCount | 0);
    const pos = new Float32Array(N * 3);
    const seed = new Float32Array(N);
    const size = new Float32Array(N);
    const speed = new Float32Array(N);
    const type = new Float32Array(N);
    const rnd = this._rand;

    for (let i = 0; i < N; i++) {
      pos[i * 3] = (rnd() - 0.5) * 40;
      pos[i * 3 + 1] = -12 + rnd() * 30;
      pos[i * 3 + 2] = -15 + rnd() * 20;
      seed[i] = rnd();
      const ember = rnd() < 0.55;
      type[i] = ember ? 0 : 1;
      size[i] = ember ? 0.030 + rnd() * 0.055 : 0.018 + rnd() * 0.030;
      speed[i] = ember ? 0.55 + rnd() * 0.85 : 0.18 + rnd() * 0.35;
    }

    const g = this._keepGeo(new THREE.BufferGeometry());
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
    g.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
    g.setAttribute('aSpeed', new THREE.BufferAttribute(speed, 1));
    g.setAttribute('aType', new THREE.BufferAttribute(type, 1));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 3, -5), 60);

    const mat = this._keepMat(new THREE.ShaderMaterial({
      uniforms: {
        uTime: this._uTime,
        uScale: this._uMoteScale,
        uMap: { value: softParticle({ size: 64, seed: 7, breakup: 0.2, power: 2.6 }) },
        uEmber: { value: new THREE.Color(0xff8a2e) },
        uDust: { value: new THREE.Color(0xcbb8d6) },
        uGain: { value: 1.0 },
      },
      vertexShader: /* glsl */`
        uniform float uTime;
        uniform float uScale;
        attribute float aSeed;
        attribute float aSize;
        attribute float aSpeed;
        attribute float aType;
        varying float vAlpha;
        varying float vType;
        void main() {
          float t = uTime * aSpeed;
          vec3 p = position;
          float y = -12.0 + mod(p.y + 12.0 + t * 1.15 + aSeed * 61.0, 30.0);
          p.y = y;
          p.x += sin(t * 0.61 + aSeed * 17.0) * 1.15 + sin(t * 0.19 + aSeed * 5.0) * 0.55;
          p.z += cos(t * 0.47 + aSeed * 11.0) * 0.75;
          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          gl_Position = projectionMatrix * mv;
          gl_PointSize = clamp(aSize * uScale / max(0.35, -mv.z), 1.0, 46.0);
          float fadeIn = smoothstep(-12.0, -7.0, y);
          float fadeOut = 1.0 - smoothstep(9.0, 17.0, y);
          float twinkle = 0.42 + 0.58 * (0.5 + 0.5 * sin(t * 4.3 + aSeed * 29.0));
          vAlpha = fadeIn * fadeOut * twinkle;
          vType = aType;
        }
      `,
      fragmentShader: /* glsl */`
        uniform sampler2D uMap;
        uniform vec3 uEmber;
        uniform vec3 uDust;
        uniform float uGain;
        varying float vAlpha;
        varying float vType;
        void main() {
          vec4 tx = texture2D(uMap, gl_PointCoord);
          float a = tx.a * vAlpha;
          if (a < 0.006) discard;
          vec3 c = mix(uEmber, uDust, vType);
          gl_FragColor = vec4(c * (0.55 + a * 2.1) * uGain, a);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
    }));

    const pts = new THREE.Points(g, mat);
    pts.frustumCulled = false;
    pts.renderOrder = 30;
    this.root.add(pts);
    this._motes = pts;
  }

  // =========================================================================================
  // COLLISION DEBUG
  // =========================================================================================

  _buildCollisionDebug() {
    const dbg = this.collisionDebug;
    const wire = (color) => this._keepMat(new THREE.MeshBasicMaterial({
      color, wireframe: true, depthTest: false, transparent: true, opacity: 0.9, fog: false,
    }));
    const matSolid = wire(0x30ff9a);
    const matPass = wire(0x4fb4ff);
    const matWall = wire(0xff5a7a);
    const matLedge = wire(0xffe14a);

    for (const p of this.platforms) {
      const w = p.x2 - p.x1;
      const h = p.pass ? 0.16 : 0.5;
      const m = new THREE.Mesh(this._keepGeo(new THREE.BoxGeometry(w, h, 4.0)), p.pass ? matPass : matSolid);
      m.position.set((p.x1 + p.x2) * 0.5, p.y - h * 0.5, 0);
      m.renderOrder = 999;
      dbg.add(m);

      if (p.ledgeL || p.ledgeR) {
        const lg = this._keepGeo(new THREE.BoxGeometry(0.24, 0.24, 0.24));
        if (p.ledgeL) {
          const a = new THREE.Mesh(lg, matLedge);
          a.position.set(p.x1, p.y, 0); a.renderOrder = 1000; dbg.add(a);
        }
        if (p.ledgeR) {
          const b = new THREE.Mesh(lg, matLedge);
          b.position.set(p.x2, p.y, 0); b.renderOrder = 1000; dbg.add(b);
        }
      }
    }

    const walls = (this.def && this.def.walls) || [];
    for (const w of walls) {
      const h = Math.abs(w.y2 - w.y1);
      const m = new THREE.Mesh(this._keepGeo(new THREE.BoxGeometry(0.1, h, 4.0)), matWall);
      m.position.set(w.x, (w.y1 + w.y2) * 0.5, 0);
      m.renderOrder = 999;
      dbg.add(m);
    }

    const bz = (this.def && this.def.blast) || null;
    if (bz) {
      const m = new THREE.Mesh(
        this._keepGeo(new THREE.BoxGeometry(bz.right - bz.left, bz.top - bz.bottom, 0.1)), matWall,
      );
      m.position.set((bz.left + bz.right) * 0.5, (bz.top + bz.bottom) * 0.5, 0);
      m.renderOrder = 998;
      dbg.add(m);
    }

    dbg.visible = false;
  }

  // =========================================================================================
  // UPDATE
  // =========================================================================================

  /**
   * @param {number} dt      seconds since the last render frame
   * @param {number} elapsed total seconds
   * @param {THREE.Camera} camera
   * @param {Array} fighters read-only sim fighters
   */
  update(dt, elapsed, camera, fighters) {
    if (this._disposed) return;
    dt = clamp(dt || 0, 0, 0.1);
    this._time = (typeof elapsed === 'number' && Number.isFinite(elapsed)) ? elapsed : this._time + dt;
    const t = this._time;
    this._uTime.value = t;

    const cam = camera || null;
    const cx = cam ? cam.position.x : 0;
    const cy = cam ? cam.position.y : 2.6;

    // the forge answers a charging smash — subtle, never distracting
    let charge = 0;
    if (fighters) {
      for (let i = 0; i < fighters.length; i++) {
        const f = fighters[i];
        if (f && f.chargeGlow > charge) charge = f.chargeGlow;
      }
    }
    this._charge += (charge - this._charge) * (1 - Math.exp(-6 * dt));

    // ---- the sky dome is at infinity ----------------------------------------------------
    if (this.skyDome && cam) this.skyDome.position.copy(cam.position);

    // ---- framing pylons pinned to the frame edges -------------------------------------
    this._frameForeground(cam);

    // ---- close/showcase camera: cull the geometry that becomes a foreground mass --------
    // In every showcase the camera sits ~3.5 u out and BELOW the y = 3.0 soft platforms, so
    // their unlit undersides swung across a quarter of the frame as one near-black glossy
    // slab. Nothing at that distance is scenery any more, so it is culled outright.
    const closeCam = !!cam && cam.position.z < 8.0 && cam.position.y < 2.4;
    if (this._softGroup) this._softGroup.visible = !closeCam;

    // ---- multi-layer parallax -------------------------------------------------------------
    const pk = this.params.parallax;
    for (let i = 0; i < this._parallax.length; i++) {
      const e = this._parallax[i];
      e.o.position.x = e.bx + cx * e.kx * pk;
      e.o.position.y = e.by + (cy - 2.6) * e.ky * pk;
    }

    // ---- emissive breathing: the forge never sits still --------------------------------------
    const glowK = this.params.emberGlow * (1 + this._charge * 0.30);
    for (let i = 0; i < this._emissives.length; i++) {
      const e = this._emissives[i];
      const s = 0.80
        + 0.16 * Math.sin(t * e.speed + e.phase)
        + 0.07 * Math.sin(t * e.speed * 2.7 + e.phase * 1.9)
        + 0.05 * Math.sin(t * e.speed * 6.1 + e.phase * 0.7);
      e.mat.emissiveIntensity = e.base * s * glowK;
    }
    if (this.forgeLight) {
      this.forgeLight.intensity = 11 * this.params.forgeLight
        * (0.82 + 0.15 * Math.sin(t * 1.05) + 0.08 * Math.sin(t * 3.3 + 1.4) + this._charge * 0.35);
    }
    if (this._crucible) {
      this._crucible.material.opacity = 0.28 * (0.86 + 0.14 * Math.sin(t * 0.73 + 2.1));
    }
    if (this._softGlowMat) {
      this._softGlowMat.opacity = 0.10 * (0.82 + 0.18 * Math.sin(t * 1.7 + 0.6));
    }

    // ---- chains + lanterns sway ---------------------------------------------------------------
    if (this._chainMesh) {
      for (let i = 0; i < this._chains.length; i++) this._writeChain(this._chainMesh, i, this._chains[i], t);
      this._chainMesh.instanceMatrix.needsUpdate = true;
    }
    if (this._lanternMesh) {
      for (let i = 0; i < this._lanterns.length; i++) this._writeLantern(i, this._lanterns[i], t);
      this._lanternMesh.instanceMatrix.needsUpdate = true;
      this._lanternCores.instanceMatrix.needsUpdate = true;
    }

    // ---- gears ---------------------------------------------------------------------------------
    for (let i = 0; i < this._gears.length; i++) {
      const g = this._gears[i];
      g.o.rotation.z = t * g.spd;
    }

    // ---- clouds drift ----------------------------------------------------------------------------
    const cs = this.params.cloudSpeed;
    for (let b = 0; b < this._clouds.length; b++) {
      const bank = this._clouds[b];
      const data = bank.data;
      for (let i = 0; i < data.length; i++) {
        const c = data[i];
        c.x += c.spd * dt * cs;
        if (c.x > c.span * 0.5) c.x -= c.span;
        this._writeCloud(bank.inst, i, c);
      }
      bank.inst.instanceMatrix.needsUpdate = true;
    }
    if (this._cloudSeaTex) {
      this._cloudSeaTex.offset.x = (this._cloudSeaTex.offset.x + dt * 0.0026 * cs) % 1;
    }

    // ---- birds ------------------------------------------------------------------------------------
    if (this._birdMesh) {
      const bs = this.params.birdSpeed;
      for (let i = 0; i < this._birds.length; i++) {
        const b = this._birds[i];
        b.x += b.spd * dt * bs;
        if (b.x > 90) b.x -= 180;
        else if (b.x < -90) b.x += 180;
        const flap = Math.sin(t * b.flap + b.phase);
        this._v.set(b.x, b.y + Math.sin(t * 0.5 + b.phase) * b.bob, b.z);
        this._q.setFromAxisAngle(this._axisY, b.spd > 0 ? 0 : Math.PI);
        this._s.set(b.sc, b.sc * (0.45 + 0.55 * Math.abs(flap)) * (flap < 0 ? -1 : 1), b.sc);
        this._m4.compose(this._v, this._q, this._s);
        this._birdMesh.setMatrixAt(i, this._m4);
      }
      this._birdMesh.instanceMatrix.needsUpdate = true;
    }

    // ---- god rays breathe ---------------------------------------------------------------------------
    if (this._rays) {
      for (let i = 0; i < this._rayData.length; i++) {
        const r = this._rayData[i];
        const w = r.wid * (0.72 + 0.34 * Math.sin(t * r.spd * 6.0 + r.phase));
        const a = r.ang + Math.sin(t * r.spd * 2.1 + r.phase) * 0.012;
        this._writeRay(this._rays, i, a, r.len, w);
      }
      this._rays.instanceMatrix.needsUpdate = true;
      this._rayMat.opacity = 0.085 * this.params.godRays * (0.78 + 0.22 * Math.sin(t * 0.31));
    }

    // ---- sun shimmer ----------------------------------------------------------------------------------
    if (this._sunHalo) {
      const s = this._haloScale * (1 + 0.018 * Math.sin(t * 0.42));
      this._sunHalo.scale.set(s, s, 1);
      this._sunDisc.material.opacity = 0.94 + 0.06 * Math.sin(t * 1.9);
    }

    // ---- world-unit point size for the motes -----------------------------------------------------------
    if (cam && cam.isPerspectiveCamera) {
      const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
      const h = (typeof window !== 'undefined' && window.innerHeight) || 1080;
      const tanH = Math.tan((cam.fov * Math.PI / 180) * 0.5) || 0.35;
      this._uMoteScale.value = (h * dpr * 0.5) / tanH;
    }
  }

  // =========================================================================================
  // teardown
  // =========================================================================================

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this.scene.remove(this.root);
    if (this.scene.fog) this.scene.fog = null;
    for (const g of this._geoms) g.dispose?.();
    for (const m of this._mats) m.dispose?.();
    for (const t of this._texs) t.dispose?.();
    this._geoms.length = 0;
    this._mats.length = 0;
    this._texs.length = 0;
    this._parallax.length = 0;
    this._emissives.length = 0;
    this._chains.length = 0;
    this._lanterns.length = 0;
    this._clouds.length = 0;
    this._birds.length = 0;
    this._gears.length = 0;
    this._rayData.length = 0;
  }
}

export default StageArt;
