// src/render/Textures.js — procedural texture library.  [agent: materials]
//
// Everything here is generated in code: no image files, no network.  All generators are
// SEEDED and TILEABLE (period-locked integer frequencies + wrapped cell lookups) — a visible
// seam is a bug.  Results are cached by key so a surface is never generated twice.
//
// Channel packing:  every generator returns an ORM texture (r = ambient occlusion,
// g = roughness, b = metalness).  three.js reads aoMap.r / roughnessMap.g / metalnessMap.b,
// so one texture serves all three slots — 1/3 of the memory of separate maps.
//
// Colour space: albedo + emissive are SRGBColorSpace, normal / ORM are NoColorSpace.
//
// Detail maps are authored NEUTRAL (greyscale-ish) wherever a material tints them with
// `material.color`, so the four fighters share one set of maps and only differ by uniform.

import * as THREE from 'three';

// ---------------------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------------------

let _renderer = null;
let _aniso = 8;
let _sizeScale = 1;

const _cache = new Map();       // key -> generator result
const _owned = new Set();       // every THREE.Texture we created (for dispose)
let _bytes = 0;                 // rough GPU bytes incl. mip chain

// ---------------------------------------------------------------------------------------
// small math helpers
// ---------------------------------------------------------------------------------------

const lerp = (a, b, t) => a + (b - a) * t;
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const smoothstep = (e0, e1, x) => {
  const t = clamp01((x - e0) / (e1 - e0 || 1e-9));
  return t * t * (3 - 2 * t);
};
const fade = (t) => t * t * (3 - 2 * t);

/** Parse '#rrggbb' | 0xrrggbb into raw sRGB bytes (NOT colour-managed — these are texels). */
export function rgbBytes(hex) {
  let h = hex;
  if (typeof h === 'string') h = parseInt(h.replace('#', ''), 16);
  return [(h >> 16) & 255, (h >> 8) & 255, h & 255];
}
const mix3 = (a, b, t, out) => {
  out[0] = a[0] + (b[0] - a[0]) * t;
  out[1] = a[1] + (b[1] - a[1]) * t;
  out[2] = a[2] + (b[2] - a[2]) * t;
  return out;
};

// ---------------------------------------------------------------------------------------
// hashing + noise  (all tileable: frequencies are integers, cell indices are wrapped)
// ---------------------------------------------------------------------------------------

/** Deterministic 2D integer hash -> [0,1). */
export function hash2i(x, y, seed) {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(seed | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) * 2.3283064365386963e-10;
}

/** 1D hash -> [0,1). */
export function hash1i(x, seed) { return hash2i(x, 0x51ed27, seed); }

const wrapi = (i, n) => ((i % n) + n) % n;

/** Tileable value noise. `fx`,`fy` are integer periods across the unit square. */
export function valueNoise(u, v, fx, fy, seed) {
  const x = u * fx, y = v * fy;
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const tx = fade(x - x0), ty = fade(y - y0);
  const X0 = wrapi(x0, fx), Y0 = wrapi(y0, fy);
  const X1 = wrapi(x0 + 1, fx), Y1 = wrapi(y0 + 1, fy);
  const n00 = hash2i(X0, Y0, seed), n10 = hash2i(X1, Y0, seed);
  const n01 = hash2i(X0, Y1, seed), n11 = hash2i(X1, Y1, seed);
  return lerp(lerp(n00, n10, tx), lerp(n01, n11, tx), ty);
}

/**
 * Tileable fractal Brownian motion. Lacunarity is fixed at 2 so every octave keeps an
 * integer period (that is what makes it seamless).
 * @param {number} u @param {number} v
 * @param {number} fx base period in x  @param {number} fy base period in y
 */
export function fbm(u, v, fx, fy, octaves, gain, seed) {
  let a = 1, sum = 0, norm = 0, px = fx, py = fy;
  for (let o = 0; o < octaves; o++) {
    sum += a * valueNoise(u, v, px, py, seed + o * 1013);
    norm += a;
    a *= gain;
    px *= 2; py *= 2;
  }
  return sum / (norm || 1);
}

/** Tileable ridged multifractal — sharp creases, good for rock / crystal / lava crust. */
export function ridged(u, v, fx, fy, octaves, gain, seed) {
  let a = 1, sum = 0, norm = 0, px = fx, py = fy;
  for (let o = 0; o < octaves; o++) {
    const n = 1 - Math.abs(valueNoise(u, v, px, py, seed + o * 7919) * 2 - 1);
    sum += a * n * n;
    norm += a;
    a *= gain;
    px *= 2; py *= 2;
  }
  return sum / (norm || 1);
}

/** Domain-warped fbm — kills the grid-aligned look of plain value noise. */
export function warpedFbm(u, v, fx, fy, octaves, gain, seed, warp) {
  const wx = (fbm(u, v, fx, fy, 3, 0.5, seed + 811) - 0.5) * warp;
  const wy = (fbm(u, v, fx, fy, 3, 0.5, seed + 977) - 0.5) * warp;
  return fbm(u + wx, v + wy, fx, fy, octaves, gain, seed);
}

const _w = { f1: 0, f2: 0, id: 0, cx: 0, cy: 0 };
/**
 * Tileable Worley / cellular noise. Returns a shared scratch object (no per-pixel alloc):
 * `{ f1, f2, id, cx, cy }` with distances in cell units.
 */
export function worley(u, v, cells, seed, jitter = 1) {
  const x = u * cells, y = v * cells;
  const xi = Math.floor(x), yi = Math.floor(y);
  let f1 = 1e9, f2 = 1e9, id = 0, bx = 0, by = 0;
  for (let j = -1; j <= 1; j++) {
    for (let i = -1; i <= 1; i++) {
      const cx = xi + i, cy = yi + j;
      const wx = wrapi(cx, cells), wy = wrapi(cy, cells);
      const px = cx + 0.5 + (hash2i(wx, wy, seed) - 0.5) * jitter;
      const py = cy + 0.5 + (hash2i(wx, wy, seed ^ 0x5bf03635) - 0.5) * jitter;
      const dx = px - x, dy = py - y;
      const d = dx * dx + dy * dy;
      if (d < f1) { f2 = f1; f1 = d; id = wy * cells + wx; bx = px; by = py; }
      else if (d < f2) { f2 = d; }
    }
  }
  _w.f1 = Math.sqrt(f1); _w.f2 = Math.sqrt(f2); _w.id = id; _w.cx = bx; _w.cy = by;
  return _w;
}

const _hx = { f1: 0, f2: 0, edge: 0, id: 0, cx: 0, cy: 0 };
/**
 * Tileable hexagonal lattice (Voronoi of an offset point lattice = perfect hexagons).
 * `rows` must be EVEN so the row-parity offset wraps. rows ≈ cols * 1.1547 gives regular hexes.
 * Returns `{ f1, f2, edge, id, cx, cy }` in UV units; `edge` is distance to the cell border.
 */
export function hexCell(u, v, cols, rows) {
  const j0 = Math.round(v * rows - 0.5);
  let f1 = 1e9, f2 = 1e9, id = 0, bx = 0, by = 0;
  for (let dj = -1; dj <= 1; dj++) {
    const j = j0 + dj;
    const wj = wrapi(j, rows);
    const off = (wj & 1) ? 0.5 : 0;
    const i0 = Math.round(u * cols - 0.5 - off);
    for (let di = -1; di <= 1; di++) {
      const i = i0 + di;
      const cx = (i + 0.5 + off) / cols, cy = (j + 0.5) / rows;
      const dx = u - cx, dy = v - cy;
      const d = dx * dx + dy * dy;
      if (d < f1) { f2 = f1; f1 = d; id = wj * cols + wrapi(i, cols); bx = cx; by = cy; }
      else if (d < f2) { f2 = d; }
    }
  }
  _hx.f1 = Math.sqrt(f1); _hx.f2 = Math.sqrt(f2);
  _hx.edge = (_hx.f2 - _hx.f1) * 0.5; _hx.id = id; _hx.cx = bx; _hx.cy = by;
  return _hx;
}

// ---------------------------------------------------------------------------------------
// scalar field helpers
// ---------------------------------------------------------------------------------------

/** Build a Float32 height/mask field of size*size by evaluating fn(u,v,x,y). */
export function field(size, fn) {
  const a = new Float32Array(size * size);
  let i = 0;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++, i++) a[i] = fn(x / size, v, x, y);
  }
  return a;
}

/** Normalise a field into [0,1] in place. */
export function normalizeField(a) {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < a.length; i++) { const v = a[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
  const d = hi - lo;
  if (d < 1e-9) { a.fill(0.5); return a; }
  const inv = 1 / d;
  for (let i = 0; i < a.length; i++) a[i] = (a[i] - lo) * inv;
  return a;
}

/** Separable box blur with wrap-around (used for cavity AO). */
export function blurField(a, size, radius) {
  const tmp = new Float32Array(a.length);
  const out = new Float32Array(a.length);
  const n = radius * 2 + 1;
  for (let y = 0; y < size; y++) {
    const row = y * size;
    for (let x = 0; x < size; x++) {
      let s = 0;
      for (let k = -radius; k <= radius; k++) s += a[row + wrapi(x + k, size)];
      tmp[row + x] = s / n;
    }
  }
  for (let x = 0; x < size; x++) {
    for (let y = 0; y < size; y++) {
      let s = 0;
      for (let k = -radius; k <= radius; k++) s += tmp[wrapi(y + k, size) * size + x];
      out[y * size + x] = s / n;
    }
  }
  return out;
}

/** Cavity-style AO derived from a height field: creases darken, ridges stay lit. */
export function aoFromHeight(height, size, radius = 6, strength = 1.15) {
  const blurred = blurField(height, size, radius);
  const ao = new Float32Array(height.length);
  for (let i = 0; i < ao.length; i++) {
    ao[i] = clamp01(1 - (blurred[i] - height[i]) * 3.4 * strength);
  }
  return ao;
}

// ---------------------------------------------------------------------------------------
// texture construction
// ---------------------------------------------------------------------------------------

function registerTexture(t, size) {
  _owned.add(t);
  _bytes += size * size * 4 * 1.34;
  return t;
}

/** Wrap a Uint8ClampedArray RGBA buffer in a mip-mapped, anisotropic DataTexture. */
export function makeTexture(data, size, {
  srgb = false, wrap = THREE.RepeatWrapping, aniso = _aniso, mips = true,
} = {}) {
  const t = new THREE.DataTexture(
    data instanceof Uint8Array ? data : new Uint8Array(data.buffer, data.byteOffset, data.length),
    size, size, THREE.RGBAFormat, THREE.UnsignedByteType,
  );
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.wrapS = t.wrapT = wrap;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = mips ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
  t.generateMipmaps = mips;
  t.anisotropy = Math.max(1, aniso);
  t.needsUpdate = true;
  return registerTexture(t, size);
}

/** Pack ao/roughness/metalness scalar FIELDS into one ORM texture (r=AO, g=rough, b=metal). */
export function packORM(ao, rough, metal, size) {
  const n = size * size;
  const d = new Uint8Array(n * 4);
  for (let i = 0, o = 0; i < n; i++, o += 4) {
    d[o] = clamp01(ao ? ao[i] : 1) * 255;
    d[o + 1] = clamp01(rough[i]) * 255;
    d[o + 2] = clamp01(metal ? metal[i] : 0) * 255;
    d[o + 3] = 255;
  }
  return makeTexture(d, size, { srgb: false });
}

function packORMConst(ao, rough, metalConst, size) {
  const n = size * size;
  const d = new Uint8Array(n * 4);
  const m = clamp01(metalConst) * 255;
  for (let i = 0, o = 0; i < n; i++, o += 4) {
    d[o] = clamp01(ao ? ao[i] : 1) * 255;
    d[o + 1] = clamp01(rough[i]) * 255;
    d[o + 2] = m;
    d[o + 3] = 255;
  }
  return makeTexture(d, size, { srgb: false });
}

/**
 * Real tangent-space normal map from a height source.
 * @param {HTMLCanvasElement|OffscreenCanvas|ImageData|Float32Array|{data,size}} source
 * @param {number} strength  1 = subtle, 4 = pronounced
 * @param {{size?:number, srgbSource?:boolean}} [opts]
 * @returns {THREE.DataTexture} OpenGL-convention (+Y up) normal map, NoColorSpace.
 */
export function normalFromHeight(source, strength = 2, opts = {}) {
  let h = null, size = opts.size | 0;

  if (source instanceof Float32Array) {
    h = source;
    size = size || Math.round(Math.sqrt(source.length));
  } else if (source && source.data && source.size) {
    h = source.data; size = source.size;
  } else if (source && typeof source.width === 'number' && typeof source.getContext === 'function') {
    size = source.width;
    const ctx = source.getContext('2d', { willReadFrequently: true });
    const img = ctx.getImageData(0, 0, size, source.height);
    h = new Float32Array(size * size);
    for (let i = 0, o = 0; i < h.length; i++, o += 4) {
      h[i] = (img.data[o] * 0.299 + img.data[o + 1] * 0.587 + img.data[o + 2] * 0.114) / 255;
    }
  } else if (source && source.data && typeof source.width === 'number') { // ImageData
    size = source.width;
    h = new Float32Array(size * size);
    for (let i = 0, o = 0; i < h.length; i++, o += 4) {
      h[i] = (source.data[o] * 0.299 + source.data[o + 1] * 0.587 + source.data[o + 2] * 0.114) / 255;
    }
  } else {
    throw new Error('normalFromHeight: unsupported source');
  }

  const out = new Uint8Array(size * size * 4);
  const s = strength * size / 512;   // keep slope resolution-independent
  for (let y = 0; y < size; y++) {
    const ym = wrapi(y - 1, size) * size, yp = wrapi(y + 1, size) * size, yc = y * size;
    for (let x = 0; x < size; x++) {
      const xm = wrapi(x - 1, size), xp = wrapi(x + 1, size);
      // Sobel — smoother and less staircase-y than a central difference
      const tl = h[ym + xm], t = h[ym + x], tr = h[ym + xp];
      const l = h[yc + xm], r = h[yc + xp];
      const bl = h[yp + xm], b = h[yp + x], br = h[yp + xp];
      const dx = (tr + 2 * r + br) - (tl + 2 * l + bl);
      const dy = (bl + 2 * b + br) - (tl + 2 * t + tr);
      let nx = -dx * s, ny = -dy * s, nz = 1;
      const inv = 1 / Math.sqrt(nx * nx + ny * ny + 1);
      nx *= inv; ny *= inv; nz *= inv;
      const o = (yc + x) * 4;
      out[o] = (nx * 0.5 + 0.5) * 255;
      out[o + 1] = (ny * 0.5 + 0.5) * 255;
      out[o + 2] = (nz * 0.5 + 0.5) * 255;
      out[o + 3] = 255;
    }
  }
  return makeTexture(out, size, { srgb: false });
}

// ---------------------------------------------------------------------------------------
// cache
// ---------------------------------------------------------------------------------------

function cached(key, build) {
  let v = _cache.get(key);
  if (v) return v;
  v = build();
  v.key = key;
  _cache.set(key, v);
  return v;
}

const S = (o, d) => Math.max(64, Math.round((o && o.size ? o.size : d) * _sizeScale));

// ---------------------------------------------------------------------------------------
// GENERATORS
// Each returns { map, normalMap, roughnessMap, metalnessMap, aoMap, emissiveMap?, height, size }
// (roughnessMap / metalnessMap / aoMap are the SAME packed ORM texture).
// ---------------------------------------------------------------------------------------

/**
 * Woven fabric / cloth. Neutral albedo — tint with `material.color`.
 * opts: { size, seed, threads, weave:'plain'|'twill', wrinkle }
 */
export function fabric(opts = {}) {
  const size = S(opts, 512);
  const seed = opts.seed ?? 21;
  // Coarse on purpose. A 48-thread weave tiled 3x over a torso is ~150 threads across a
  // fighter that is 200 px tall on screen: it aliases into pale noise and eats the tint.
  const threads = opts.threads ?? 16;
  const twill = (opts.weave ?? 'twill') === 'twill';
  const wrinkleAmt = opts.wrinkle ?? 0.5;
  const key = `fabric|${size}|${seed}|${threads}|${twill}|${wrinkleAmt}`;
  return cached(key, () => {
    const n = size * size;
    const height = new Float32Array(n);
    const rough = new Float32Array(n);
    const alb = new Uint8Array(n * 4);
    // Mid-value and low-contrast: this map is a MODULATOR for `material.color`, not a colour.
    // The old near-white base + white lint highlights meant the weave, not the palette, was
    // what you read at a glance.
    const base = rgbBytes(0xcecbc5), deep = rgbBytes(0xa4a19c), lint = rgbBytes(0xdddad5);
    const c = [0, 0, 0];

    let i = 0;
    for (let y = 0; y < size; y++) {
      const v = y / size;
      for (let x = 0; x < size; x++, i++) {
        const u = x / size;
        const tu = u * threads, tv = v * threads;
        const iu = Math.floor(tu), iv = Math.floor(tv);
        const fu = tu - iu, fv = tv - iv;
        // over/under pattern: twill steps diagonally, plain alternates
        const over = twill ? (((iu + iv * 2) % 3) < 1.5 ? 1 : 0) : ((iu + iv) & 1);
        const warp = Math.sin(fu * Math.PI);
        const weft = Math.sin(fv * Math.PI);
        const bundle = over ? warp * 0.62 + weft * 0.16 : weft * 0.62 + warp * 0.16;
        // per-thread thickness variation — small. At 0.28 the per-thread value jump was the
        // loudest thing in the map and the twill's 3-thread repeat read as a tiled block
        // pattern rather than a weave.
        const tvar = 0.93 + 0.14 * hash2i(over ? iu : 0, over ? 0 : iv, seed);
        // fibre fuzz
        const fuzz = fbm(u, v, threads * 3, threads * 3, 2, 0.5, seed + 5);
        // large soft wrinkles / folds — the ONLY feature meant to survive at gameplay distance
        const wr = warpedFbm(u, v, 2, 2, 4, 0.55, seed + 31, 0.13);
        const h = bundle * tvar * 0.62 + fuzz * 0.1 + (wr - 0.5) * wrinkleAmt * 0.8;
        height[i] = h;

        // Low albedo contrast on purpose. Round 1 tiled this map ~13 threads across a small
        // fighter's whole chest, and at 0.45 albedo contrast that is not a weave, it is a
        // chequerboard of quantised colour steps. The weave now lives in the NORMAL (a ~3 mm
        // bump under a sheen lobe) and only whispers in the albedo.
        const shade = clamp01(0.79 + bundle * tvar * 0.21);
        mix3(deep, base, shade, c);
        mix3(c, lint, fuzz * 0.12, c);
        const tone = 0.95 + (wr - 0.5) * 0.22;
        const o = i * 4;
        alb[o] = clamp(c[0] * tone, 0, 255);
        alb[o + 1] = clamp(c[1] * tone, 0, 255);
        alb[o + 2] = clamp(c[2] * tone, 0, 255);
        alb[o + 3] = 255;
        rough[i] = 0.74 + 0.18 * fuzz + (1 - shade) * 0.08;
      }
    }
    normalizeField(height);
    const ao = aoFromHeight(height, size, 4, 1.1);
    for (let k = 0; k < n; k++) ao[k] = 0.45 + ao[k] * 0.55;
    const orm = packORMConst(ao, rough, 0, size);
    return {
      size, height,
      map: makeTexture(alb, size, { srgb: true }),
      normalMap: normalFromHeight(height, 1.4, { size }),
      roughnessMap: orm, metalnessMap: orm, aoMap: orm, ormMap: orm,
    };
  });
}

/**
 * Brushed / anisotropic metal. Streaks run along U.
 * opts: { size, seed, grain, scratches }
 */
export function brushedMetal(opts = {}) {
  const size = S(opts, 512);
  const seed = opts.seed ?? 77;
  const grain = opts.grain ?? 1;
  const key = `brushed|${size}|${seed}|${grain}`;
  return cached(key, () => {
    const n = size * size;
    const height = new Float32Array(n);
    const rough = new Float32Array(n);
    const alb = new Uint8Array(n * 4);
    const steel = rgbBytes(0xc9ccd2), dark = rgbBytes(0x7b8189), hot = rgbBytes(0xf2f4f7);
    const c = [0, 0, 0];

    let i = 0;
    for (let y = 0; y < size; y++) {
      const v = y / size;
      for (let x = 0; x < size; x++, i++) {
        const u = x / size;
        // Anisotropic: low period along u, high along v -> long streaks. Periods are ~1/3 of
        // what they were; 1024 lines across a 512px map is sub-texel and just aliases into
        // sparkle once it hits a metal specular lobe.
        const s1 = fbm(u, v, 3, 80, 4, 0.55, seed);
        const s2 = fbm(u, v, 2, 160, 3, 0.5, seed + 91);
        const s3 = valueNoise(u, v, 6, 320, seed + 17);
        const streak = (s1 * 0.55 + s2 * 0.32 + s3 * 0.13);
        // occasional deeper scratch — a long, thin band that runs WITH the grain
        const band = valueNoise(u, v, 2, 56, seed + 303);
        const scratch = smoothstep(0.90, 1.0, band) * (0.45 + 0.55 * valueNoise(u, v, 12, 112, seed + 55));
        // broad plate warp so it isn't perfectly flat
        const warp = fbm(u, v, 3, 3, 3, 0.5, seed + 7);
        const h = streak * 0.6 * grain + scratch * 0.3 + warp * 0.24;
        height[i] = h;

        const t = clamp01(0.3 + streak * 0.78);
        mix3(dark, steel, t, c);
        mix3(c, hot, clamp01(streak - 0.8) * 1.4, c);
        const o = i * 4;
        alb[o] = c[0]; alb[o + 1] = c[1]; alb[o + 2] = c[2]; alb[o + 3] = 255;
        // roughness floor of 0.26: a mirror-smooth metal under a punchy IBL is pure white.
        rough[i] = clamp01(0.26 + (1 - streak) * 0.3 + scratch * 0.22 + warp * 0.06);
      }
    }
    normalizeField(height);
    const ao = aoFromHeight(height, size, 3, 0.7);
    for (let k = 0; k < n; k++) ao[k] = 0.6 + ao[k] * 0.4;
    const orm = packORMConst(ao, rough, 1, size);
    return {
      size, height,
      map: makeTexture(alb, size, { srgb: true }),
      normalMap: normalFromHeight(height, 1.1, { size }),
      roughnessMap: orm, metalnessMap: orm, aoMap: orm, ormMap: orm,
    };
  });
}

/**
 * Hammered / beaten metal — worley dents with polished rims.
 * opts: { size, seed, cells, depth }
 */
export function hammeredMetal(opts = {}) {
  const size = S(opts, 512);
  const seed = opts.seed ?? 404;
  const cells = opts.cells ?? 6;
  const depth = opts.depth ?? 1;
  const key = `hammered|${size}|${seed}|${cells}|${depth}`;
  return cached(key, () => {
    const n = size * size;
    const height = new Float32Array(n);
    const rough = new Float32Array(n);
    const alb = new Uint8Array(n * 4);
    const steel = rgbBytes(0xbfc4cb), dark = rgbBytes(0x6b7178), rim = rgbBytes(0xeef1f5);
    const c = [0, 0, 0];

    let i = 0;
    for (let y = 0; y < size; y++) {
      const v = y / size;
      for (let x = 0; x < size; x++, i++) {
        const u = x / size;
        const w = worley(u, v, cells, seed, 0.95);
        const w2 = worley(u, v, cells * 2, seed + 131, 0.9).f1;
        // bowl profile: deepest at the cell centre, sharp rim at the border
        const bowl = 1 - smoothstep(0.0, 0.62, w.f1);
        const border = smoothstep(0.0, 0.16, w.f2 - w.f1);
        const facet = fbm(u, v, 24, 24, 3, 0.5, seed + 9);
        const h = (1 - bowl * 0.85 * depth) * 0.7 + (1 - border) * 0.22 + w2 * 0.1 + facet * 0.1;
        height[i] = h;

        const t = clamp01(0.3 + (1 - bowl) * 0.55 + (1 - border) * 0.25);
        mix3(dark, steel, t, c);
        mix3(c, rim, clamp01(1 - border) * 0.35, c);
        const o = i * 4;
        alb[o] = c[0]; alb[o + 1] = c[1]; alb[o + 2] = c[2]; alb[o + 3] = 255;
        rough[i] = clamp01(0.3 + bowl * 0.26 + facet * 0.16 - (1 - border) * 0.08);
      }
    }
    normalizeField(height);
    const ao = aoFromHeight(height, size, 5, 1.0);
    for (let k = 0; k < n; k++) ao[k] = 0.5 + ao[k] * 0.5;
    const orm = packORMConst(ao, rough, 1, size);
    return {
      size, height,
      map: makeTexture(alb, size, { srgb: true }),
      normalMap: normalFromHeight(height, 2.1, { size }),
      roughnessMap: orm, metalnessMap: orm, aoMap: orm, ormMap: orm,
    };
  });
}

/**
 * Leather — two-scale cellular grain with deep creases.
 * opts: { size, seed, cells, tint }
 */
export function leather(opts = {}) {
  const size = S(opts, 512);
  const seed = opts.seed ?? 88;
  const cells = opts.cells ?? 9;
  const tint = opts.tint ?? 0xc2bdb4;   // neutral mid-value, tinted by material.color
  const key = `leather|${size}|${seed}|${cells}|${tint}`;
  return cached(key, () => {
    const n = size * size;
    const height = new Float32Array(n);
    const rough = new Float32Array(n);
    const alb = new Uint8Array(n * 4);
    const base = rgbBytes(tint);
    const dark = [base[0] * 0.42, base[1] * 0.4, base[2] * 0.38];
    const sheen = [Math.min(255, base[0] * 1.22), Math.min(255, base[1] * 1.2), Math.min(255, base[2] * 1.18)];
    const c = [0, 0, 0];

    let i = 0;
    for (let y = 0; y < size; y++) {
      const v = y / size;
      for (let x = 0; x < size; x++, i++) {
        const u = x / size;
        const wx = (fbm(u, v, 6, 6, 3, 0.5, seed + 3) - 0.5) * 0.055;
        const wy = (fbm(u, v, 6, 6, 3, 0.5, seed + 4) - 0.5) * 0.055;
        const a = worley(u + wx, v + wy, cells, seed, 1);
        const b = worley(u + wx, v + wy, cells * 2, seed + 61, 1);
        const crease = smoothstep(0.16, 0.0, a.f2 - a.f1);          // big grain valleys
        const micro = smoothstep(0.13, 0.0, b.f2 - b.f1) * 0.55;     // pebble grain
        const puff = 1 - smoothstep(0.0, 0.55, a.f1);
        const grain = fbm(u, v, 48, 48, 3, 0.5, seed + 12);
        const h = 0.5 + puff * 0.26 - crease * 0.42 - micro * 0.16 + grain * 0.1;
        height[i] = h;

        const t = clamp01(0.5 + puff * 0.42 - crease * 0.55 - micro * 0.18);
        mix3(dark, base, t, c);
        mix3(c, sheen, clamp01(puff - 0.68) * 0.45, c);
        const o = i * 4;
        alb[o] = c[0]; alb[o + 1] = c[1]; alb[o + 2] = c[2]; alb[o + 3] = 255;
        rough[i] = clamp01(0.6 + crease * 0.18 + micro * 0.07 + grain * 0.08 - puff * 0.09);
      }
    }
    normalizeField(height);
    const ao = aoFromHeight(height, size, 4, 1.3);
    for (let k = 0; k < n; k++) ao[k] = 0.38 + ao[k] * 0.62;
    const orm = packORMConst(ao, rough, 0, size);
    return {
      size, height,
      map: makeTexture(alb, size, { srgb: true }),
      normalMap: normalFromHeight(height, 2.2, { size }),
      roughnessMap: orm, metalnessMap: orm, aoMap: orm, ormMap: orm,
    };
  });
}

/**
 * Scale / plate armour — overlapping domed scales on a hex lattice with a bevelled lip.
 * opts: { size, seed, cols, metal, wear }
 */
export function scaleArmor(opts = {}) {
  const size = S(opts, 512);
  const seed = opts.seed ?? 512;
  const cols = opts.cols ?? 6;      // fewer, bigger scales — they must read as plates, not noise
  const rows = Math.max(2, Math.round(cols * 1.1547 / 2) * 2);
  const metal = opts.metal ?? 0.9;
  const wear = opts.wear ?? 0.5;
  const key = `scale|${size}|${seed}|${cols}|${metal}|${wear}`;
  return cached(key, () => {
    const n = size * size;
    const height = new Float32Array(n);
    const rough = new Float32Array(n);
    const met = new Float32Array(n);
    const alb = new Uint8Array(n * 4);
    const plate = rgbBytes(0xb0b5bc), edge = rgbBytes(0xd8dde3), gap = rgbBytes(0x24272c);
    const c = [0, 0, 0];
    // Scale ellipse half-extents. b > 0.5/rows so a scale hangs over the row below it —
    // that overhang is what turns a hex lattice into overlapping armour.
    const ea = 0.66 / cols, eb = 0.86 / rows;

    let i = 0;
    for (let y = 0; y < size; y++) {
      const v = y / size;
      for (let x = 0; x < size; x++, i++) {
        const u = x / size;
        // Find the scale covering this pixel. Scales are drawn like roof tiles: the one
        // whose centre is LOWEST (largest cy) sits on top, so we keep the max-cy hit.
        let best = -1e9, bd = 1, bid = 0, bry = 0, second = 1;
        const j0 = Math.round(v * rows - 0.5);
        for (let dj = -1; dj <= 1; dj++) {
          const j = j0 + dj;
          const wj = wrapi(j, rows);
          const off = (wj & 1) ? 0.5 : 0;
          const cy = (j + 0.5) / rows;
          const i0 = Math.round(u * cols - 0.5 - off);
          for (let di = -1; di <= 1; di++) {
            const gi = i0 + di;
            const cx = (gi + 0.5 + off) / cols;
            const ry = (v - cy) / eb;
            // teardrop: narrower toward the top of the scale, round at the bottom
            const k = 1 - 0.34 * clamp01(-ry);
            const rx = (u - cx) / (ea * k);
            const d = Math.sqrt(rx * rx + ry * ry);
            if (d < 1 && cy > best) { best = cy; bd = d; bry = ry; bid = wj * cols + wrapi(gi, cols); }
            else if (d < second) second = d;
          }
        }
        const covered = best > -1e8;
        const rnd = hash2i(bid, 7, seed);
        // dome cross-section of the winning scale + a bright bevelled lip at its rim
        const dome = covered ? Math.sqrt(clamp01(1 - bd * bd)) : 0;
        const lip = covered ? smoothstep(1.0, 0.86, bd) : 0;
        const rim = covered ? smoothstep(0.72, 0.98, bd) : 0;
        const scuff = fbm(u, v, 32, 32, 3, 0.55, seed + 21);
        const dent = worley(u, v, cols * 2, seed + 44, 1).f1;
        // a shadow trough in the gap between scales
        const trough = covered ? 0 : smoothstep(1.25, 1.0, second);
        // contact shadow under the lip of the scale that overlaps this one
        const occl = covered ? smoothstep(-0.1, -0.95, bry) : 0;

        const h = dome * 0.6 * lip + lip * 0.2 + (0.5 + (rnd - 0.5) * 0.5) * 0.06
                + scuff * 0.06 * wear - trough * 0.3 - (1 - lip) * 0.22
                + (1 - smoothstep(0.15, 0.55, dent)) * 0.04 * wear;
        height[i] = h;

        const shade = clamp01(0.16 + dome * 0.62 * lip + lip * 0.16
                              + (rnd - 0.5) * 0.18 - occl * 0.55);
        mix3(gap, plate, clamp01(lip * 1.2), c);
        mix3(c, edge, rim * lip * 0.5 + clamp01(dome - 0.8) * 1.4, c);
        mix3(c, gap, occl * 0.5, c);
        const w = scuff * wear;
        const tone = 0.62 + shade * 0.62;
        const o = i * 4;
        alb[o] = clamp(c[0] * tone, 0, 255);
        alb[o + 1] = clamp(c[1] * tone, 0, 255);
        alb[o + 2] = clamp(c[2] * tone, 0, 255);
        alb[o + 3] = 255;
        rough[i] = clamp01(0.3 + w * 0.34 + (1 - lip) * 0.36 + (1 - dome) * 0.12);
        met[i] = clamp01(metal * lip - w * 0.25 * metal);
      }
    }
    normalizeField(height);
    const ao = aoFromHeight(height, size, 5, 1.35);
    for (let k = 0; k < n; k++) ao[k] = 0.22 + ao[k] * 0.78;
    const orm = packORM(ao, rough, met, size);
    return {
      size, height,
      map: makeTexture(alb, size, { srgb: true }),
      normalMap: normalFromHeight(height, 2.6, { size }),
      roughnessMap: orm, metalnessMap: orm, aoMap: orm, ormMap: orm,
    };
  });
}

/**
 * Stone / granite with mineral veining and cracks.
 * opts: { size, seed, base, vein, veinColor, crackDepth }
 */
export function stone(opts = {}) {
  const size = S(opts, 512);
  const seed = opts.seed ?? 909;
  const key = `stone|${size}|${seed}|${opts.base ?? 'd'}|${opts.veinColor ?? 'd'}`;
  return cached(key, () => {
    const n = size * size;
    const height = new Float32Array(n);
    const rough = new Float32Array(n);
    const alb = new Uint8Array(n * 4);
    const base = rgbBytes(opts.base ?? 0x9aa0a6);
    const dark = rgbBytes(0x4b5058);
    const light = rgbBytes(0xd6dae0);
    const vein = rgbBytes(opts.veinColor ?? 0xe6e2d6);
    const c = [0, 0, 0];

    let i = 0;
    for (let y = 0; y < size; y++) {
      const v = y / size;
      for (let x = 0; x < size; x++, i++) {
        const u = x / size;
        const macro = warpedFbm(u, v, 3, 3, 4, 0.52, seed, 0.09);
        const meso = fbm(u, v, 10, 10, 4, 0.5, seed + 41);
        const grit = fbm(u, v, 56, 56, 2, 0.55, seed + 77);
        // cracks: thin worley borders, twice, warped
        const wx = (macro - 0.5) * 0.06, wy = (meso - 0.5) * 0.06;
        const cA = worley(u + wx, v + wy, 5, seed + 5, 1);
        const cB = worley(u + wx, v + wy, 11, seed + 6, 1);
        const crackA = smoothstep(0.055, 0.0, cA.f2 - cA.f1);
        const crackB = smoothstep(0.035, 0.0, cB.f2 - cB.f1) * 0.6;
        const crack = clamp01(crackA + crackB);
        // veining: ridged fbm threaded through the rock
        const veinM = Math.pow(ridged(u, v, 4, 4, 4, 0.55, seed + 900), 6) * 2.4;
        // Mica specks. These used to be 60 worley cells with a bright albedo pop AND a
        // roughness dip — i.e. thousands of tiny mirrors per platform, which is where the
        // stage glitter came from. Fewer, softer, and albedo-only now.
        const speck = worley(u, v, 26, seed + 12, 1).f1;
        const spark = smoothstep(0.40, 0.18, speck);

        const h = macro * 0.5 + meso * 0.26 + grit * 0.1 - crack * 0.42 + veinM * 0.06;
        height[i] = h;

        const t = clamp01(0.28 + macro * 0.5 + meso * 0.26 + grit * 0.14);
        mix3(dark, base, t, c);
        mix3(c, light, spark * 0.18, c);
        mix3(c, vein, clamp01(veinM) * 0.6, c);
        const shade = 1 - crack * 0.55;
        const o = i * 4;
        alb[o] = clamp(c[0] * shade, 0, 255);
        alb[o + 1] = clamp(c[1] * shade, 0, 255);
        alb[o + 2] = clamp(c[2] * shade, 0, 255);
        alb[o + 3] = 255;
        rough[i] = clamp01(0.74 + grit * 0.2 + crack * 0.14 - clamp01(veinM) * 0.18);
      }
    }
    normalizeField(height);
    const ao = aoFromHeight(height, size, 7, 1.3);
    for (let k = 0; k < n; k++) ao[k] = 0.25 + ao[k] * 0.75;
    const orm = packORMConst(ao, rough, 0, size);
    return {
      size, height,
      map: makeTexture(alb, size, { srgb: true }),
      normalMap: normalFromHeight(height, 2.4, { size }),
      roughnessMap: orm, metalnessMap: orm, aoMap: orm, ormMap: orm,
    };
  });
}

/**
 * Cracked lava crust with glowing ember veins. Returns an emissiveMap.
 * opts: { size, seed, hot ('#ffdd88'), warm, crust, glow }
 */
export function lava(opts = {}) {
  const size = S(opts, 512);
  const seed = opts.seed ?? 666;
  const glow = opts.glow ?? 1;
  const key = `lava|${size}|${seed}|${glow}|${opts.hot ?? 'd'}|${opts.warm ?? 'd'}`;
  return cached(key, () => {
    const n = size * size;
    const height = new Float32Array(n);
    const rough = new Float32Array(n);
    const alb = new Uint8Array(n * 4);
    const emi = new Uint8Array(n * 4);
    const crust = rgbBytes(0x1b1512), crustLo = rgbBytes(0x0a0807), ash = rgbBytes(0x4a4340);
    const warm = rgbBytes(opts.warm ?? 0xff4d10);
    const hot = rgbBytes(opts.hot ?? 0xffe9a8);
    const c = [0, 0, 0], e = [0, 0, 0];

    let i = 0;
    for (let y = 0; y < size; y++) {
      const v = y / size;
      for (let x = 0; x < size; x++, i++) {
        const u = x / size;
        const wx = (fbm(u, v, 5, 5, 3, 0.5, seed + 2) - 0.5) * 0.08;
        const wy = (fbm(u, v, 5, 5, 3, 0.5, seed + 3) - 0.5) * 0.08;
        const a = worley(u + wx, v + wy, 5, seed, 1);
        const b = worley(u + wx, v + wy, 11, seed + 51, 1);
        const gapA = a.f2 - a.f1, gapB = b.f2 - b.f1;
        const crackA = smoothstep(0.10, 0.0, gapA);
        const crackB = smoothstep(0.055, 0.0, gapB) * 0.65;
        const crack = clamp01(crackA + crackB * (0.4 + crackA * 0.6));
        const rough1 = ridged(u, v, 8, 8, 4, 0.55, seed + 21);
        const grit = fbm(u, v, 48, 48, 3, 0.55, seed + 31);
        const plate = 1 - smoothstep(0.05, 0.5, a.f1);

        const h = 0.62 + rough1 * 0.22 + grit * 0.14 + plate * 0.1 - crack * 0.62;
        height[i] = h;

        // albedo: cold basalt, faintly warmed at the crack shoulders
        const t = clamp01(0.3 + rough1 * 0.4 + grit * 0.3);
        mix3(crustLo, crust, t, c);
        mix3(c, ash, clamp01(rough1 - 0.6) * 0.9, c);
        mix3(c, warm, clamp01(crack * 1.3 - 0.25) * 0.55, c);
        let o = i * 4;
        alb[o] = c[0]; alb[o + 1] = c[1]; alb[o + 2] = c[2]; alb[o + 3] = 255;

        // emissive: black crust -> deep red edges -> yellow-white core
        const flick = 0.72 + 0.28 * fbm(u, v, 14, 14, 3, 0.55, seed + 71);
        const core = Math.pow(clamp01(crack), 2.1) * flick * glow;
        mix3([0, 0, 0], warm, clamp01(core * 2.2), e);
        mix3(e, hot, clamp01(core * 1.5 - 0.45) * 1.6, e);
        emi[o] = clamp(e[0], 0, 255); emi[o + 1] = clamp(e[1], 0, 255);
        emi[o + 2] = clamp(e[2], 0, 255); emi[o + 3] = 255;

        rough[i] = clamp01(0.82 + grit * 0.16 - crack * 0.22);
      }
    }
    normalizeField(height);
    const ao = aoFromHeight(height, size, 5, 1.4);
    for (let k = 0; k < n; k++) ao[k] = 0.28 + ao[k] * 0.72;
    const orm = packORMConst(ao, rough, 0, size);
    return {
      size, height,
      map: makeTexture(alb, size, { srgb: true }),
      emissiveMap: makeTexture(emi, size, { srgb: true }),
      normalMap: normalFromHeight(height, 2.8, { size }),
      roughnessMap: orm, metalnessMap: orm, aoMap: orm, ormMap: orm,
    };
  });
}

/**
 * Frost / ice crystal — faceted cells plus feathered frost ferns.
 * opts: { size, seed, frost (0..1) }
 */
export function ice(opts = {}) {
  const size = S(opts, 512);
  const seed = opts.seed ?? 1201;
  const frostAmt = opts.frost ?? 0.75;
  const key = `ice|${size}|${seed}|${frostAmt}`;
  return cached(key, () => {
    const n = size * size;
    const height = new Float32Array(n);
    const rough = new Float32Array(n);
    const alb = new Uint8Array(n * 4);
    const emi = new Uint8Array(n * 4);
    const deep = rgbBytes(0x7fa8c9), pale = rgbBytes(0xdff0fb), white = rgbBytes(0xffffff);
    const inner = rgbBytes(0x2e7fbf);
    const c = [0, 0, 0], e = [0, 0, 0];

    let i = 0;
    for (let y = 0; y < size; y++) {
      const v = y / size;
      for (let x = 0; x < size; x++, i++) {
        const u = x / size;
        const wx = (fbm(u, v, 4, 4, 3, 0.5, seed + 1) - 0.5) * 0.05;
        const wy = (fbm(u, v, 4, 4, 3, 0.5, seed + 2) - 0.5) * 0.05;
        const a = worley(u + wx, v + wy, 6, seed, 1);
        const aid = a.id, acx = a.cx / 6, acy = a.cy / 6;
        // FLAT tilted planes per cell (not cones) — this is what makes ice read as facets
        const pnx = hash2i(aid, 1, seed + 71) * 2 - 1;
        const pny = hash2i(aid, 2, seed + 71) * 2 - 1;
        const plane = ((u - acx) * pnx + (v - acy) * pny) * 4.5;
        const b = worley(u + wx, v + wy, 13, seed + 31, 1);
        const bid = b.id, bcx = b.cx / 13, bcy = b.cy / 13;
        const qnx = hash2i(bid, 1, seed + 91) * 2 - 1;
        const qny = hash2i(bid, 2, seed + 91) * 2 - 1;
        const plane2 = ((u - bcx) * qnx + (v - bcy) * qny) * 5.0;
        const edgeA = smoothstep(0.09, 0.0, a.f2 - a.f1);
        const edgeB = smoothstep(0.05, 0.0, b.f2 - b.f1);
        // frost ferns: sharp ridged filaments
        const fern = Math.pow(ridged(u, v, 9, 9, 5, 0.6, seed + 400), 3.2) * frostAmt;
        const dust = fbm(u, v, 150, 150, 3, 0.5, seed + 55);
        const facetQ = clamp01(0.5 + plane * 0.5 + plane2 * 0.22);

        const h = facetQ * 0.62 + fern * 0.4 + dust * 0.06 - edgeA * 0.26 - edgeB * 0.12;
        height[i] = h;

        const t = clamp01(0.3 + facetQ * 0.55 + fern * 0.5);
        mix3(deep, pale, t, c);
        mix3(c, white, clamp01(fern * 1.4) * 0.85, c);
        mix3(c, inner, edgeA * 0.4, c);
        let o = i * 4;
        alb[o] = c[0]; alb[o + 1] = c[1]; alb[o + 2] = c[2]; alb[o + 3] = 255;

        // faint internal glow along the crystal edges — reads great with bloom
        const gl = clamp01(edgeA * 0.7 + fern * 0.55);
        mix3([0, 0, 0], rgbBytes(0x8fd8ff), gl * 0.85, e);
        emi[o] = e[0]; emi[o + 1] = e[1]; emi[o + 2] = e[2]; emi[o + 3] = 255;

        rough[i] = clamp01(0.06 + dust * 0.2 + fern * 0.34 + edgeA * 0.18);
      }
    }
    normalizeField(height);
    const ao = aoFromHeight(height, size, 4, 0.9);
    for (let k = 0; k < n; k++) ao[k] = 0.5 + ao[k] * 0.5;
    const orm = packORMConst(ao, rough, 0, size);
    return {
      size, height,
      map: makeTexture(alb, size, { srgb: true }),
      emissiveMap: makeTexture(emi, size, { srgb: true }),
      normalMap: normalFromHeight(height, 3.4, { size }),
      roughnessMap: orm, metalnessMap: orm, aoMap: orm, ormMap: orm,
    };
  });
}

/**
 * Energy circuit board — tileable trace maze with pads/vias, emissive traces.
 * Traces are WHITE in the emissive map so `material.emissive` tints them per character.
 * opts: { size, seed, cells, width }
 */
export function circuit(opts = {}) {
  const size = S(opts, 512);
  const seed = opts.seed ?? 3131;
  const cells = opts.cells ?? 6;
  const width = opts.width ?? 0.030;      // trace width in UV units (~18% of a cell)
  const key = `circuit|${size}|${seed}|${cells}|${width}`;
  return cached(key, () => {
    const n = size * size;
    const height = new Float32Array(n);
    const rough = new Float32Array(n);
    const met = new Float32Array(n);
    const alb = new Uint8Array(n * 4);
    const emi = new Uint8Array(n * 4);
    const panel = rgbBytes(0x14181f), panelHi = rgbBytes(0x2b323c);
    const trace = rgbBytes(0x9fb2c6);
    const c = [0, 0, 0];

    // Edge connectivity is derived from the SHARED edge hash so neighbouring cells agree,
    // and the indices wrap -> the maze tiles seamlessly.
    const edgeH = (i, j) => hash2i(wrapi(i, cells), wrapi(j, cells), seed + 11) > 0.42;
    const edgeV = (i, j) => hash2i(wrapi(i, cells), wrapi(j, cells), seed + 23) > 0.42;

    const segDist = (px, py, ax, ay, bx, by) => {
      const vx = bx - ax, vy = by - ay;
      const wx2 = px - ax, wy2 = py - ay;
      const dd = vx * vx + vy * vy;
      let t = dd > 0 ? (wx2 * vx + wy2 * vy) / dd : 0;
      t = clamp01(t);
      const dx = wx2 - vx * t, dy = wy2 - vy * t;
      return Math.sqrt(dx * dx + dy * dy);
    };

    const inv = 1 / cells;
    const half = width * 0.5;
    const reach = inv + half * 3;     // nothing a cell owns can reach further than this
    let i = 0;
    for (let y = 0; y < size; y++) {
      const v = y / size;
      for (let x = 0; x < size; x++, i++) {
        const u = x / size;
        const ci = Math.floor(u * cells), cj = Math.floor(v * cells);
        // Everything below is evaluated per NEIGHBOUR cell (never only for the centre cell)
        // and every index goes through the wrapping edge hash, so the maze tiles exactly.
        let d = 1e9, pad = 0, via = 0;
        for (let dj = -1; dj <= 1; dj++) {
          const gj = cj + dj;
          const cy = (gj + 0.5) * inv;
          if (Math.abs(v - cy) > reach) continue;
          for (let di = -1; di <= 1; di++) {
            const gi = ci + di;
            const cx = (gi + 0.5) * inv;
            if (Math.abs(u - cx) > reach) continue;
            let k = 0;
            if (edgeH(gi, gj)) { d = Math.min(d, segDist(u, v, cx, cy, cx + inv, cy)); k++; }
            if (edgeH(gi - 1, gj)) { d = Math.min(d, segDist(u, v, cx, cy, cx - inv, cy)); k++; }
            if (edgeV(gi, gj)) { d = Math.min(d, segDist(u, v, cx, cy, cx, cy + inv)); k++; }
            if (edgeV(gi, gj - 1)) { d = Math.min(d, segDist(u, v, cx, cy, cx, cy - inv)); k++; }
            if (k === 0) continue;
            const ddx = u - cx, ddy = v - cy;
            const dc = Math.sqrt(ddx * ddx + ddy * ddy);
            const padR = k >= 3 ? half * 2.2 : half * 1.45;
            if (dc < padR) {
              const p2 = smoothstep(padR, padR * 0.62, dc);
              if (p2 > pad) pad = p2;
              if (k >= 3 && dc < padR * 0.44) {
                const v2 = smoothstep(padR * 0.44, padR * 0.3, dc);
                if (v2 > via) via = v2;
              }
            }
          }
        }
        const line = smoothstep(half, half * 0.55, d);
        const t = clamp01(Math.max(line, pad) - via * 0.9);

        // substrate detail
        const grain = fbm(u, v, 32, 32, 3, 0.55, seed + 5);
        const sheen = fbm(u, v, 5, 5, 3, 0.5, seed + 71);
        const h = 0.42 + grain * 0.08 + sheen * 0.08 + t * 0.34 - via * 0.3;
        height[i] = h;

        mix3(panel, panelHi, sheen * 0.7 + grain * 0.3, c);
        mix3(c, trace, t, c);
        const o = i * 4;
        alb[o] = c[0]; alb[o + 1] = c[1]; alb[o + 2] = c[2]; alb[o + 3] = 255;

        // emissive: bright core along the trace centreline
        const core = clamp01(smoothstep(half * 0.9, half * 0.2, d) + pad * 0.55) * (1 - via);
        const pulse = 0.55 + 0.45 * hash2i(ci, cj, seed + 99);
        const g = clamp01(core * (0.55 + pulse * 0.6)) * 255;
        emi[o] = g; emi[o + 1] = g; emi[o + 2] = g; emi[o + 3] = 255;

        rough[i] = clamp01(0.52 - t * 0.28 + grain * 0.2);
        met[i] = clamp01(0.05 + t * 0.85);
      }
    }
    normalizeField(height);
    const ao = aoFromHeight(height, size, 4, 1.0);
    for (let k = 0; k < n; k++) ao[k] = 0.4 + ao[k] * 0.6;
    const orm = packORM(ao, rough, met, size);
    return {
      size, height,
      map: makeTexture(alb, size, { srgb: true }),
      emissiveMap: makeTexture(emi, size, { srgb: true }),
      normalMap: normalFromHeight(height, 2.6, { size }),
      roughnessMap: orm, metalnessMap: orm, aoMap: orm, ormMap: orm,
    };
  });
}

/**
 * Soft skin — pores, subdermal mottling, fine wrinkle grain.
 * Albedo is near-neutral so `material.color` supplies the character's skin tone; the map
 * carries hue *variation* (blood reds, sallow greens) rather than absolute colour.
 * opts: { size, seed, pores, blemish }
 */
export function skin(opts = {}) {
  const size = S(opts, 512);
  const seed = opts.seed ?? 4242;
  const pores = opts.pores ?? 1;
  const cells = opts.cells ?? 128;
  const key = `skin|${size}|${seed}|${pores}|${cells}`;
  return cached(key, () => {
    const n = size * size;
    const height = new Float32Array(n);
    const rough = new Float32Array(n);
    const alb = new Uint8Array(n * 4);
    // Mid-value modulator, low contrast: `material.color` owns the skin tone. The old
    // near-white base plus strong blotching read as blemished pale wax on a 200px fighter.
    const neutral = rgbBytes(0xdcd8d5);
    const blood = rgbBytes(0xe2c4ba);
    const sallow = rgbBytes(0xd2cec0);
    const shadow = rgbBytes(0xb6a9a3);
    const c = [0, 0, 0];

    let i = 0;
    for (let y = 0; y < size; y++) {
      const v = y / size;
      for (let x = 0; x < size; x++, i++) {
        const u = x / size;
        // PORES. Round 1 shipped 56 worley pits at 0.20 depth over a per-part UV island: that
        // came out as ~2 cm craters and three separate critics called it pox / rotten potato /
        // cellulite. They are now 128 cells at 0.045 depth on a UV that is measured in metres
        // (Rig.js), i.e. roughly 6x the spatial frequency at a quarter the amplitude — genuine
        // pore-scale micro-breakup that only shows up as a roughness break at close range.
        const p = worley(u, v, cells, seed + 7, 1);
        const pore = (1 - smoothstep(0.0, 0.30, p.f1)) * pores;
        const poreVar = 0.45 + 0.55 * hash2i(p.id, 3, seed + 8);
        // fine skin grain (the diamond micro-texture of real dermis)
        const micro = fbm(u, v, 160, 160, 3, 0.5, seed + 19);
        const micro2 = ridged(u, v, 128, 128, 2, 0.5, seed + 20);
        // subdermal blotching, very low frequency. COLOUR ONLY — the low-frequency term used to
        // go into the height field too, which is where the broad "cellulite" lumps came from.
        const sub = warpedFbm(u, v, 3, 3, 4, 0.55, seed + 3, 0.14);
        const sub2 = fbm(u, v, 7, 7, 3, 0.5, seed + 4);
        // sparse freckles / blemishes — colour only, and fainter
        const fr = worley(u, v, 24, seed + 61, 1);
        const freck = (hash2i(fr.id, 11, seed + 62) > 0.92)
          ? (1 - smoothstep(0.0, 0.14, fr.f1)) : 0;

        const h = 0.55 + micro * 0.055 + micro2 * 0.035 - pore * poreVar * 0.045;
        height[i] = h;

        // Colour: nearly flat. `material.color` owns the skin tone; this map only whispers a
        // hue shift. Head geometry gets a tiny UV island, so the map is MAGNIFIED there —
        // anything with real contrast here shows up as blotches on a fighter's face.
        mix3(neutral, blood, clamp01((sub - 0.46) * 1.9) * 0.16, c);
        mix3(c, sallow, clamp01((0.5 - sub2) * 1.7) * 0.09, c);
        mix3(c, shadow, pore * poreVar * 0.05 + freck * 0.07, c);
        const tone = 0.99 + micro * 0.02;
        const o = i * 4;
        alb[o] = clamp(c[0] * tone, 0, 255);
        alb[o + 1] = clamp(c[1] * tone, 0, 255);
        alb[o + 2] = clamp(c[2] * tone, 0, 255);
        alb[o + 3] = 255;

        // Oily on the ridges, matte in the pores. This is the SKIN archetype's signature: a
        // tight, mobile micro-specular break rather than the broad low-gloss lobe every other
        // surface in the game used to share. Range 0.30..0.62 — noticeably glossier than cloth
        // (0.74..0.92) and much rougher than metal (0.16..0.45).
        rough[i] = clamp01(0.30 + pore * 0.22 + micro2 * 0.18 - clamp01(sub2 - 0.55) * 0.20);
      }
    }
    normalizeField(height);
    // Shallow AO: the height field no longer has craters to occlude, so a strong cavity pass
    // here would just re-introduce the blotching in the albedo.
    const ao = aoFromHeight(height, size, 3, 0.45);
    for (let k = 0; k < n; k++) ao[k] = 0.78 + ao[k] * 0.22;
    const orm = packORMConst(ao, rough, 0, size);
    return {
      size, height,
      map: makeTexture(alb, size, { srgb: true }),
      normalMap: normalFromHeight(height, 0.7, { size }),
      roughnessMap: orm, metalnessMap: orm, aoMap: orm, ormMap: orm,
    };
  });
}

/**
 * Sci-fi hex / panel plating with bevels, seams, rivets and a few emissive strips.
 * opts: { size, seed, cols, emissiveStrips }
 */
export function hexPanel(opts = {}) {
  const size = S(opts, 512);
  const seed = opts.seed ?? 8080;
  const cols = opts.cols ?? 5;
  const rows = Math.max(2, Math.round(cols * 1.1547 / 2) * 2);
  const strips = opts.emissiveStrips ?? 0.16;
  const key = `hexpanel|${size}|${seed}|${cols}|${strips}`;
  return cached(key, () => {
    const n = size * size;
    const height = new Float32Array(n);
    const rough = new Float32Array(n);
    const met = new Float32Array(n);
    const alb = new Uint8Array(n * 4);
    const emi = new Uint8Array(n * 4);
    const dark = rgbBytes(0x22272e), mid = rgbBytes(0x7c858f), hi = rgbBytes(0xc3ccd6);
    const c = [0, 0, 0];
    const seamW = 0.055 / cols;                 // thin dark seam
    const ringR = 0.5 / cols * 0.78;
    const aStep = (Math.PI * 2) / 6;

    let i = 0;
    for (let y = 0; y < size; y++) {
      const v = y / size;
      for (let x = 0; x < size; x++, i++) {
        const u = x / size;
        const h6 = hexCell(u, v, cols, rows);
        const r1 = hash2i(h6.id, 1, seed);
        const r2 = hash2i(h6.id, 2, seed);
        const seam = smoothstep(0.0, seamW, h6.edge);            // 0 in the gap, 1 on the plate
        const bevel = smoothstep(seamW, seamW * 2.6, h6.edge);   // short lip, then FLAT plate
        const brush = fbm(u, v, 6, 48, 3, 0.5, seed + 12);
        const grime = fbm(u, v, 24, 24, 4, 0.55, seed + 30);
        // recessed sub-panel on some plates
        const inset = r1 > 0.6 ? smoothstep(seamW * 5.5, seamW * 6.8, h6.edge) : 0;
        // rivets in a ring near the plate border
        const dux = u - h6.cx, dvy = v - h6.cy;
        const ang = Math.atan2(dvy, dux);
        const dr = Math.sqrt(dux * dux + dvy * dvy) - ringR;
        const aRem = (ang / aStep - Math.round(ang / aStep)) * aStep * ringR;
        const rd = Math.sqrt(dr * dr + aRem * aRem);
        const rivet = (r2 > 0.4) ? smoothstep(0.006, 0.002, rd) * seam : 0;

        const h = seam * 0.55 + bevel * 0.18 - inset * 0.14 + brush * 0.035
                + rivet * 0.22 - (1 - seam) * 0.3;
        height[i] = h;

        const shade = clamp01(0.24 + seam * 0.3 + bevel * 0.2 + brush * 0.26
                              + (r1 - 0.5) * 0.16 - inset * 0.12);
        mix3(dark, mid, clamp01(seam * 1.25), c);
        mix3(c, hi, clamp01(shade - 0.52) * 1.7, c);
        mix3(c, dark, grime * 0.3 * (1 - seam * 0.4) + inset * 0.16, c);
        const o = i * 4;
        alb[o] = c[0]; alb[o + 1] = c[1]; alb[o + 2] = c[2]; alb[o + 3] = 255;

        // a minority of plates get a glowing seam strip
        const lit = (r2 < strips) ? clamp01(smoothstep(seamW * 4.2, seamW * 1.6, h6.edge) * seam) : 0;
        const g = lit * 255;
        emi[o] = g; emi[o + 1] = g; emi[o + 2] = g; emi[o + 3] = 255;

        rough[i] = clamp01(0.36 + grime * 0.32 + (1 - seam) * 0.38 + inset * 0.1 - brush * 0.08);
        met[i] = clamp01(0.9 * seam - grime * 0.25);
      }
    }
    normalizeField(height);
    const ao = aoFromHeight(height, size, 5, 1.3);
    for (let k = 0; k < n; k++) ao[k] = 0.28 + ao[k] * 0.72;
    const orm = packORM(ao, rough, met, size);
    return {
      size, height,
      map: makeTexture(alb, size, { srgb: true }),
      emissiveMap: makeTexture(emi, size, { srgb: true }),
      normalMap: normalFromHeight(height, 3.0, { size }),
      roughnessMap: orm, metalnessMap: orm, aoMap: orm, ormMap: orm,
    };
  });
}

/**
 * Wood planks with growth rings, knots and gaps (stage set dressing).
 * opts: { size, seed, planks }
 */
export function wood(opts = {}) {
  const size = S(opts, 512);
  const seed = opts.seed ?? 5150;
  const planks = opts.planks ?? 5;
  const key = `wood|${size}|${seed}|${planks}`;
  return cached(key, () => {
    const n = size * size;
    const height = new Float32Array(n);
    const rough = new Float32Array(n);
    const alb = new Uint8Array(n * 4);
    const lightW = rgbBytes(0xc9a274), darkW = rgbBytes(0x5d3f27), deepW = rgbBytes(0x2c1c11);
    const c = [0, 0, 0];

    let i = 0;
    for (let y = 0; y < size; y++) {
      const v = y / size;
      const row = Math.floor(v * planks);
      const fv = v * planks - row;
      for (let x = 0; x < size; x++, i++) {
        const u = x / size;
        const shift = hash2i(row, 0, seed) * 0.7;
        const pu = u + shift;
        const rnd = hash2i(row, 1, seed);
        // growth rings along the plank
        const warpY = (fbm(pu, fv, 3, 3, 3, 0.5, seed + row) - 0.5) * 0.35;
        const ring = Math.abs(Math.sin((fv * 5.5 + warpY + rnd * 3) * Math.PI * 2.2));
        const ringS = Math.pow(ring, 0.55);
        const fibre = fbm(pu, v, 220, 14, 3, 0.5, seed + 3);
        const knotW = worley(pu, v, 4, seed + 9, 1);
        const knot = (hash2i(knotW.id, 5, seed + 10) > 0.82)
          ? 1 - smoothstep(0.0, 0.2, knotW.f1) : 0;
        const gapV = smoothstep(0.035, 0.0, Math.min(fv, 1 - fv));

        const h = 0.6 + ringS * 0.12 + fibre * 0.14 - knot * 0.2 - gapV * 0.6;
        height[i] = h;

        const t = clamp01(0.3 + ringS * 0.45 + fibre * 0.3 + (rnd - 0.5) * 0.2);
        mix3(darkW, lightW, t, c);
        mix3(c, deepW, knot * 0.85 + gapV * 0.9, c);
        const o = i * 4;
        alb[o] = c[0]; alb[o + 1] = c[1]; alb[o + 2] = c[2]; alb[o + 3] = 255;
        rough[i] = clamp01(0.6 + fibre * 0.22 + knot * 0.15 - ringS * 0.1);
      }
    }
    normalizeField(height);
    const ao = aoFromHeight(height, size, 5, 1.2);
    for (let k = 0; k < n; k++) ao[k] = 0.3 + ao[k] * 0.7;
    const orm = packORMConst(ao, rough, 0, size);
    return {
      size, height,
      map: makeTexture(alb, size, { srgb: true }),
      normalMap: normalFromHeight(height, 2.6, { size }),
      roughnessMap: orm, metalnessMap: orm, aoMap: orm, ormMap: orm,
    };
  });
}

/**
 * Eye / iris sheet — one iris centred in UV, sclera around it. Not tileable by design.
 * opts: { size, seed, iris (hex), pupil }
 */
export function iris(opts = {}) {
  const size = S(opts, 256);
  const seed = opts.seed ?? 31;
  const irisHex = opts.iris ?? 0x8fd2ff;
  const key = `iris|${size}|${seed}|${irisHex}`;
  return cached(key, () => {
    const n = size * size;
    const height = new Float32Array(n);
    const rough = new Float32Array(n);
    const alb = new Uint8Array(n * 4);
    const emi = new Uint8Array(n * 4);
    const sclera = rgbBytes(0xece7e4), vein = rgbBytes(0xd08b86);
    const irisC = rgbBytes(irisHex);
    const irisDark = [irisC[0] * 0.28, irisC[1] * 0.3, irisC[2] * 0.36];
    const limbal = rgbBytes(0x14161c);
    const c = [0, 0, 0], ic = [0, 0, 0];

    let i = 0;
    for (let y = 0; y < size; y++) {
      const v = y / size;
      for (let x = 0; x < size; x++, i++) {
        const u = x / size;
        const dx = u - 0.5, dy = v - 0.5;
        const r = Math.sqrt(dx * dx + dy * dy) * 2;   // 0..1 at the edge
        const a = Math.atan2(dy, dx);
        const fibres = 0.5 + 0.5 * Math.sin(a * 46 + hash2i((a * 46) | 0, 0, seed) * 6.2 + r * 9);
        const strand = fbm(u, v, 30, 30, 3, 0.55, seed + 2);
        const irisMask = smoothstep(0.68, 0.6, r);
        const pupil = smoothstep(0.26, 0.2, r);
        const limb = smoothstep(0.6, 0.68, r) * smoothstep(0.78, 0.68, r);

        // sclera with faint veins
        const vn = Math.pow(ridged(u, v, 8, 8, 3, 0.5, seed + 5), 5) * smoothstep(0.6, 1.0, r);
        mix3(sclera, vein, clamp01(vn * 3) * 0.6, c);
        // iris
        const it = clamp01(0.25 + fibres * 0.5 + strand * 0.35 - r * 0.25);
        mix3(irisDark, irisC, it, ic);
        mix3(c, ic, irisMask, c);
        mix3(c, limbal, limb * 0.9 + pupil, c);

        const o = i * 4;
        alb[o] = clamp(c[0], 0, 255); alb[o + 1] = clamp(c[1], 0, 255);
        alb[o + 2] = clamp(c[2], 0, 255); alb[o + 3] = 255;

        const gl = irisMask * (1 - pupil) * (0.25 + fibres * 0.5) * 0.7;
        emi[o] = clamp(irisC[0] * gl, 0, 255);
        emi[o + 1] = clamp(irisC[1] * gl, 0, 255);
        emi[o + 2] = clamp(irisC[2] * gl, 0, 255);
        emi[o + 3] = 255;

        height[i] = 0.5 - irisMask * 0.12 + pupil * 0.06 + fibres * 0.03 * irisMask;
        rough[i] = clamp01(0.08 + (1 - irisMask) * 0.12);
      }
    }
    normalizeField(height);
    const orm = packORMConst(null, rough, 0, size);
    return {
      size, height,
      map: makeTexture(alb, size, { srgb: true, wrap: THREE.ClampToEdgeWrapping }),
      emissiveMap: makeTexture(emi, size, { srgb: true, wrap: THREE.ClampToEdgeWrapping }),
      normalMap: normalFromHeight(height, 1.2, { size }),
      roughnessMap: orm, metalnessMap: orm, aoMap: orm, ormMap: orm,
    };
  });
}

/**
 * Generic tileable noise texture for shader use (scroll/dissolve/foam).
 * r = fbm, g = ridged, b = worley F1, a = high-freq fbm.
 */
export function noiseTexture(opts = {}) {
  const size = S(opts, 256);
  const seed = opts.seed ?? 9;
  const key = `noiseTex|${size}|${seed}`;
  return cached(key, () => {
    const n = size * size;
    const d = new Uint8Array(n * 4);
    let i = 0;
    for (let y = 0; y < size; y++) {
      const v = y / size;
      for (let x = 0; x < size; x++, i++) {
        const u = x / size;
        const o = i * 4;
        d[o] = fbm(u, v, 4, 4, 5, 0.5, seed) * 255;
        d[o + 1] = ridged(u, v, 6, 6, 4, 0.55, seed + 1) * 255;
        d[o + 2] = clamp01(worley(u, v, 8, seed + 2, 1).f1 * 1.4) * 255;
        d[o + 3] = fbm(u, v, 16, 16, 4, 0.5, seed + 3) * 255;
      }
    }
    return { size, map: makeTexture(d, size, { srgb: false }) };
  });
}

// ---------------------------------------------------------------------------------------
// VFX SPRITES  (white RGB + alpha falloff so material.color / vertexColors tints them)
// ---------------------------------------------------------------------------------------

/**
 * Sprite builder. `fn(u, v, data, offset)` writes RGBA.  A border guard forces alpha to 0
 * within ~4% of the quad edge — a VFX sprite that does not fade out at its own border shows
 * up in game as a visible rectangle, which is the classic tell of programmer-art particles.
 */
function spriteTex(size, fn, srgb = true, guard = true) {
  const d = new Uint8Array(size * size * 4);
  let i = 0;
  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size;
    for (let x = 0; x < size; x++, i++) {
      const u = (x + 0.5) / size;
      const o = i * 4;
      fn(u, v, d, o);
      if (guard) {
        const eu = Math.min(u, 1 - u), ev = Math.min(v, 1 - v);
        d[o + 3] *= smoothstep(0.0, 0.045, Math.min(eu, ev));
      }
    }
  }
  return makeTexture(d, size, { srgb, wrap: THREE.ClampToEdgeWrapping });
}

/**
 * Radial gradient sprite. `power` shapes the falloff (1 = linear, 3 = tight hot core).
 * opts: { size, power, inner, outer, coreBoost }
 */
export function radialGradient(opts = {}) {
  const size = S(opts, 128);
  const power = opts.power ?? 2.2;
  const coreBoost = opts.coreBoost ?? 0.35;
  const key = `radial|${size}|${power}|${coreBoost}`;
  return cached(key, () => ({
    size,
    map: spriteTex(size, (u, v, d, o) => {
      const dx = u - 0.5, dy = v - 0.5;
      const r = clamp01(Math.sqrt(dx * dx + dy * dy) * 2);
      const a = Math.pow(1 - r, power);
      const core = Math.pow(clamp01(1 - r * 2.6), 3) * coreBoost;
      const c = clamp01(a + core);
      d[o] = 255; d[o + 1] = 255; d[o + 2] = 255;
      d[o + 3] = clamp01(c) * 255;
    }),
  })).map;
}

/** Soft round particle with fbm break-up in the alpha — the workhorse VFX sprite. */
export function softParticle(opts = {}) {
  const size = S(opts, 128);
  const seed = opts.seed ?? 12;
  const breakup = opts.breakup ?? 0.35;
  const power = opts.power ?? 2.0;
  const key = `soft|${size}|${seed}|${breakup}|${power}`;
  return cached(key, () => ({
    size,
    map: spriteTex(size, (u, v, d, o) => {
      const dx = u - 0.5, dy = v - 0.5;
      const r = clamp01(Math.sqrt(dx * dx + dy * dy) * 2);
      const nz = fbm(u, v, 4, 4, 4, 0.55, seed);
      const a = Math.pow(clamp01(1 - r), power) * (1 - breakup + breakup * (0.4 + nz * 1.2));
      const hot = Math.pow(clamp01(1 - r * 1.8), 4) * 0.5;
      d[o] = 255; d[o + 1] = 255; d[o + 2] = 255;
      d[o + 3] = clamp01(a + hot) * 255;
    }),
  })).map;
}

/** Elongated hot spark streak (u = along the streak). */
export function sparkStreak(opts = {}) {
  const size = S(opts, 128);
  const key = `spark|${size}`;
  return cached(key, () => ({
    size,
    map: spriteTex(size, (u, v, d, o) => {
      const across = Math.abs(v - 0.5) * 2;
      const along = Math.abs(u - 0.5) * 2;
      const taper = Math.pow(clamp01(1 - along), 1.5);
      const w = Math.pow(clamp01(1 - across / Math.max(0.06, taper)), 2.2);
      const head = Math.pow(clamp01(1 - Math.sqrt((u - 0.28) ** 2 + (v - 0.5) ** 2) * 5.5), 2.5);
      const a = clamp01(w * taper + head * 0.9) * smoothstep(1.0, 0.9, along);
      d[o] = 255; d[o + 1] = 255; d[o + 2] = 255;
      d[o + 3] = a * 255;
    }),
  })).map;
}

/** Billowing smoke puff — soft, noisy, no hard edge. */
export function smokePuff(opts = {}) {
  const size = S(opts, 256);
  const seed = opts.seed ?? 77;
  const key = `smoke|${size}|${seed}`;
  return cached(key, () => ({
    size,
    map: spriteTex(size, (u, v, d, o) => {
      const dx = u - 0.5, dy = v - 0.5;
      const r = clamp01(Math.sqrt(dx * dx + dy * dy) * 2);
      const nz = warpedFbm(u, v, 3, 3, 5, 0.55, seed, 0.18);
      const lump = clamp01(1 - r * (0.75 + nz * 0.75)) * smoothstep(1.0, 0.72, r);
      const a = Math.pow(lump, 1.6) * (0.55 + nz * 0.7);
      const lit = clamp01(0.55 + nz * 0.75);
      const g = clamp01(lit) * 255;
      d[o] = g; d[o + 1] = g; d[o + 2] = g;
      d[o + 3] = clamp01(a) * 255;
    }),
  })).map;
}

/** Expanding shockwave ring — thin bright annulus with a soft outer wash. */
export function shockRing(opts = {}) {
  const size = S(opts, 256);
  const thickness = opts.thickness ?? 0.09;
  const key = `ring|${size}|${thickness}`;
  return cached(key, () => ({
    size,
    map: spriteTex(size, (u, v, d, o) => {
      const dx = u - 0.5, dy = v - 0.5;
      const r = Math.sqrt(dx * dx + dy * dy) * 2;
      const band = Math.pow(clamp01(1 - Math.abs(r - 0.82) / thickness), 2.0);
      const inner = Math.pow(clamp01(1 - r / 0.82), 3) * 0.16;
      const fade2 = smoothstep(1.0, 0.86, r);
      const a = clamp01((band + inner) * fade2);
      d[o] = 255; d[o + 1] = 255; d[o + 2] = 255;
      d[o + 3] = a * 255;
    }),
  })).map;
}

/** Angular shard / debris chip silhouette. */
export function shardSprite(opts = {}) {
  const size = S(opts, 128);
  const seed = opts.seed ?? 5;
  const key = `shard|${size}|${seed}`;
  return cached(key, () => ({
    size,
    map: spriteTex(size, (u, v, d, o) => {
      const dx = (u - 0.5) * 2, dy = (v - 0.5) * 2;
      const a = Math.atan2(dy, dx);
      const r = Math.sqrt(dx * dx + dy * dy);
      // 5-sided irregular polygon radius
      const k = 5;
      const seg = Math.round(a / (Math.PI * 2 / k));
      const rad = 0.6 + hash1i(seg, seed) * 0.3;
      const ang = a - seg * (Math.PI * 2 / k);
      const poly = rad * Math.cos(Math.PI / k) / Math.max(1e-3, Math.cos(ang));
      const inside = smoothstep(poly, poly - 0.09, r);
      const facet = 0.55 + 0.45 * hash1i(seg, seed + 3);
      const edgeLit = smoothstep(poly - 0.28, poly - 0.03, r) * 0.6;
      const g = clamp01(facet + edgeLit) * 255;
      d[o] = g; d[o + 1] = g; d[o + 2] = g;
      d[o + 3] = inside * 255;
    }),
  })).map;
}

/** Lens-flare style glow: hot core + anamorphic horizontal streak. */
export function flareSprite(opts = {}) {
  const size = S(opts, 256);
  const key = `flare|${size}`;
  return cached(key, () => ({
    size,
    map: spriteTex(size, (u, v, d, o) => {
      const dx = u - 0.5, dy = v - 0.5;
      const r = Math.sqrt(dx * dx + dy * dy) * 2;
      const core = Math.pow(clamp01(1 - r * 3.4), 2.4);
      const halo = Math.pow(clamp01(1 - r), 3.2) * 0.42;
      const streak = Math.pow(clamp01(1 - Math.abs(dy) * 26), 2.0) * Math.pow(clamp01(1 - Math.abs(dx) * 2.05), 2.0) * 0.7;
      const cross = Math.pow(clamp01(1 - Math.abs(dx) * 34), 2.0) * Math.pow(clamp01(1 - Math.abs(dy) * 2.4), 2.4) * 0.32;
      const a = clamp01(core + halo + streak + cross);
      d[o] = 255; d[o + 1] = 255; d[o + 2] = 255;
      d[o + 3] = a * 255;
    }),
  })).map;
}

/** Long soft trail ribbon gradient (u = along the ribbon, v = across). */
export function trailRamp(opts = {}) {
  const size = S(opts, 128);
  const key = `trailRamp|${size}`;
  return cached(key, () => ({
    size,
    map: spriteTex(size, (u, v, d, o) => {
      const across = Math.abs(v - 0.5) * 2;
      const w = Math.pow(clamp01(1 - across), 1.4);
      // fade in at the head as well as out at the tail so a stretched quad has no hard end
      const along = Math.pow(clamp01(1 - u), 1.9) * smoothstep(0.0, 0.06, u);
      const hot = Math.pow(clamp01(1 - across * 3.2), 3) * 0.6;
      const a = clamp01((w + hot) * along);
      d[o] = 255; d[o + 1] = 255; d[o + 2] = 255;
      d[o + 3] = a * 255;
    }),
  })).map;
}

// ---------------------------------------------------------------------------------------
// module facade
// ---------------------------------------------------------------------------------------

const GENERATORS = {
  fabric, brushedMetal, hammeredMetal, leather, scaleArmor, stone, lava, ice,
  circuit, skin, hexPanel, wood, iris, noiseTexture,
};

const SPRITES = {
  glow: () => radialGradient({ power: 2.4 }),
  soft: () => softParticle({}),
  spark: () => sparkStreak({}),
  smoke: () => smokePuff({}),
  ring: () => shockRing({}),
  shard: () => shardSprite({}),
  flare: () => flareSprite({}),
  trail: () => trailRamp({}),
  ember: () => radialGradient({ size: 64, power: 1.5, coreBoost: 0.7 }),
};

const _spriteCache = new Map();

export const Textures = {
  /** Call once with the WebGLRenderer so we can use the real anisotropy cap. */
  init(renderer) {
    _renderer = renderer || null;
    const cap = renderer?.capabilities?.getMaxAnisotropy?.() ?? 8;
    _aniso = clamp(cap, 1, 16);
    return _aniso;
  },
  get renderer() { return _renderer; },
  get anisotropy() { return _aniso; },

  /** 1 = full res, 0.5 = half res everywhere (low quality tier). Call before init/generation. */
  setSizeScale(s) { _sizeScale = clamp(s, 0.25, 2); },

  // primitives
  hash2i, hash1i, valueNoise, fbm, ridged, warpedFbm, worley, hexCell,
  field, normalizeField, blurField, aoFromHeight, normalFromHeight,
  makeTexture, packORM, rgbBytes,

  // generators
  ...GENERATORS,

  // sprites
  radialGradient, softParticle, sparkStreak, smokePuff, shockRing, shardSprite,
  flareSprite, trailRamp,

  /** Named VFX sprite (cached): 'glow'|'soft'|'spark'|'smoke'|'ring'|'shard'|'flare'|'trail'|'ember' */
  sprite(name) {
    let t = _spriteCache.get(name);
    if (t) return t;
    const make = SPRITES[name] || SPRITES.soft;
    t = make();
    _spriteCache.set(name, t);
    return t;
  },
  spriteNames() { return Object.keys(SPRITES); },

  /** Fetch a previously generated surface by cache key. */
  get(key) { return _cache.get(key) || null; },

  stats() {
    return {
      surfaces: _cache.size,
      textures: _owned.size,
      megabytes: +(_bytes / (1024 * 1024)).toFixed(2),
      anisotropy: _aniso,
    };
  },

  dispose() {
    for (const t of _owned) t.dispose();
    _owned.clear();
    _cache.clear();
    _spriteCache.clear();
    _bytes = 0;
  },
};

export default Textures;
