// src/vfx/Trails.js — swing ribbons + afterimages.  [agent: vfx]
//
// Two things live here:
//
//  1. RIBBONS.  A pooled, camera-facing, tapering trail renderer.  Control points are
//     recorded as the emitter moves; every frame the ribbon is resampled with a
//     Catmull-Rom spline through those points, so a 6-point path renders as a smooth
//     24-segment curve instead of a polygon fan.  Width tapers to a point at the tail and
//     the shader keeps a hot white core inside a coloured envelope — the Smash swing look.
//
//  2. AFTERIMAGES.  Real frozen-pose ghosts.  For a SkinnedMesh we snapshot the skeleton's
//     bone matrices into a private, frozen THREE.Skeleton and render the same geometry
//     against it in detached bind mode, so the ghost holds the pose *and* the world position
//     it had at snapshot time while the live fighter keeps moving.  Everything is guarded:
//     if no model was registered, or the model is not skinned, we degrade gracefully.
//
// Nothing here allocates per frame after warm-up.

import * as THREE from 'three';
import { linColor } from './Particles.js';

const DETACHED = THREE.DetachedBindMode || 'detached';
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

// =======================================================================================
// ribbon shader
// =======================================================================================

const RIBBON_VERT = /* glsl */`
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

// Soft, feathered, filamented streak.  Every pixel of alpha comes from a smooth falloff
// (across the width AND along the length) multiplied by a generated fibre texture, so the
// ribbon can never read as a solid untextured cone the way a flat gradient does.
const RIBBON_FRAG = /* glsl */`
  uniform sampler2D uTex;
  uniform vec3  uColorA;    // head
  uniform vec3  uColorB;    // tail
  uniform float uAlpha;
  uniform float uCore;      // white-hot centreline strength
  uniform float uHead;      // 0..1 — hides the ribbon ahead of the emitter while it warms up
  uniform float uSoft;      // cross-section falloff exponent (bigger = thinner hot core)
  uniform float uFade;      // length falloff exponent  (bigger = dies sooner behind the head)
  uniform float uFib;       // 0..1 filament texture strength
  varying vec2 vUv;

  void main() {
    float u = clamp(vUv.x, 0.0, 1.0);
    float across = 1.0 - abs(vUv.y * 2.0 - 1.0);

    // feathered cross-section: soft at BOTH edges, hot only on the centreline
    float body = pow(max(across, 0.0), uSoft) * smoothstep(0.0, 0.38, across);
    float core = pow(max(across, 0.0), 18.0);

    // fade along the length, plus a soft head so the streak never butts hard into the emitter
    float len = pow(1.0 - u, uFade);
    len *= smoothstep(0.0, 0.08, uHead - u + 0.08);

    // filament detail — keeps the surface from looking like flat geometry
    float fib = mix(1.0, texture2D(uTex, vec2(u * 1.6, vUv.y)).r * 1.7, uFib);

    float a = body * len * uAlpha * fib;
    if (a < 0.004) discard;
    vec3 c = mix(uColorA, uColorB, sqrt(u)) + vec3(uCore) * core * len;
    gl_FragColor = vec4(c * a, a);
  }
`;

// ------------------------------------------------------------------ fibre texture
// A tiny seamless-in-U streak noise. Generated once, shared by every ribbon.
let _ribTex = null;
function ribbonTex() {
  if (_ribTex) return _ribTex;
  const W = 128, H = 32;
  const d = new Uint8Array(W * H * 4);
  const TAU = Math.PI * 2;
  for (let y = 0; y < H; y++) {
    const v = (y + 0.5) / H;
    for (let x = 0; x < W; x++) {
      const u = (x + 0.5) / W;
      // every U term is an integer number of cycles -> tiles cleanly in U
      let n = 0.5
        + 0.30 * Math.sin(v * TAU * 5 + u * TAU * 3)
        + 0.20 * Math.sin(v * TAU * 13 - u * TAU * 2 + 1.7)
        + 0.12 * Math.sin(v * TAU * 27 + u * TAU * 5 + 0.4);
      n = 0.42 + 0.62 * clamp01(n);
      const b = Math.max(0, Math.min(255, (n * 255) | 0));
      const o = (y * W + x) * 4;
      d[o] = b; d[o + 1] = b; d[o + 2] = b; d[o + 3] = 255;
    }
  }
  const t = new THREE.DataTexture(d, W, H, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.colorSpace = THREE.NoColorSpace;
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.ClampToEdgeWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.name = 'vfx.ribbonFibre';
  t.needsUpdate = true;
  _ribTex = t;
  return t;
}

const SEG = 26;              // ribbon quads
const MAXPTS = 14;           // recorded control points

// =======================================================================================
// Ribbon
// =======================================================================================

class Ribbon {
  constructor() {
    const verts = (SEG + 1) * 2;
    this.pos = new Float32Array(verts * 3);
    const uv = new Float32Array(verts * 2);
    const idx = new Uint16Array(SEG * 6);
    for (let i = 0; i <= SEG; i++) {
      const u = i / SEG;
      uv[i * 4] = u; uv[i * 4 + 1] = 0;
      uv[i * 4 + 2] = u; uv[i * 4 + 3] = 1;
    }
    for (let i = 0; i < SEG; i++) {
      const a = i * 2, o = i * 6;
      idx[o] = a; idx[o + 1] = a + 1; idx[o + 2] = a + 3;
      idx[o + 3] = a; idx[o + 4] = a + 3; idx[o + 5] = a + 2;
    }

    const geo = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(this.pos, 3);
    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', this.posAttr);
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e5);

    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uTex: { value: ribbonTex() },
        uColorA: { value: new THREE.Color(1, 1, 1) },
        uColorB: { value: new THREE.Color(1, 1, 1) },
        uAlpha: { value: 1 },
        uCore: { value: 0.9 },
        uHead: { value: 1 },
        uSoft: { value: 2.4 },
        uFade: { value: 1.7 },
        uFib: { value: 0.55 },
      },
      vertexShader: RIBBON_VERT,
      fragmentShader: RIBBON_FRAG,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
    });

    this.geometry = geo;
    this.material = mat;
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 20;
    this.mesh.visible = false;

    // control points: x,y,z,age
    this.pts = new Float32Array(MAXPTS * 4);
    this.n = 0;

    this.active = false;
    this.feeding = false;
    this.width = 0.2;
    this.alpha = 1;
    this.pointLife = 0.20;
    this.fadeOut = 0.14;
    this.fade = 1;
    this.age = 0;
    this.key = null;
    this.taper = 0.55;
    this.maxLen = 0;      // world-space cap on the trail's length (0 = time-based only)
  }

  reset(o) {
    this.n = 0;
    this.active = true;
    this.feeding = true;
    this.age = 0;
    this.fade = 1;
    this.width = o.width ?? 0.22;
    this.alpha = o.alpha ?? 0.95;
    this.pointLife = o.pointLife ?? 0.20;
    this.fadeOut = o.fadeOut ?? 0.14;
    this.taper = o.taper ?? 0.9;
    this.maxLen = o.maxLen ?? 0;
    const a = linColor(o.color ?? '#ffffff');
    const b = linColor(o.color2 ?? o.color ?? '#ffffff');
    const ia = o.intensity ?? 1.8;
    const ib = o.intensityTail ?? ia * 0.35;
    const U = this.material.uniforms;
    U.uColorA.value.setRGB(a[0] * ia, a[1] * ia, a[2] * ia);
    U.uColorB.value.setRGB(b[0] * ib, b[1] * ib, b[2] * ib);
    U.uCore.value = o.core ?? 1.0;
    U.uHead.value = 1;
    U.uSoft.value = o.soft ?? 2.4;
    U.uFade.value = o.fade ?? 1.7;
    U.uFib.value = o.fib ?? 0.55;
    this.mesh.visible = false;
  }

  /** Record a control point (head insert). */
  feed(x, y, z) {
    const p = this.pts;
    if (this.n > 0) {
      const dx = x - p[0], dy = y - p[1], dz = z - p[2];
      if (dx * dx + dy * dy + dz * dz < 1e-6) { p[0] = x; p[1] = y; p[2] = z; p[3] = 0; return; }
    }
    const m = Math.min(this.n, MAXPTS - 1);
    for (let i = m; i > 0; i--) {
      const d = i * 4, s = (i - 1) * 4;
      p[d] = p[s]; p[d + 1] = p[s + 1]; p[d + 2] = p[s + 2]; p[d + 3] = p[s + 3];
    }
    p[0] = x; p[1] = y; p[2] = z; p[3] = 0;
    this.n = Math.min(this.n + 1, MAXPTS);
  }

  /** @returns {boolean} still alive */
  step(dt, camera) {
    if (!this.active) return false;
    this.age += dt;
    const p = this.pts;
    for (let i = 0; i < this.n; i++) p[i * 4 + 3] += dt;

    // retire points that outlived the trail window
    while (this.n > 0 && p[(this.n - 1) * 4 + 3] > this.pointLife) this.n--;

    // ...and cap the trail by WORLD LENGTH, so a streak is the same physical size whether
    // the game is running at 30 fps or 144 fps (time-based culling alone is frame-rate bound).
    if (this.maxLen > 0 && this.n > 2) {
      let acc = 0, keep = this.n;
      for (let i = 1; i < this.n; i++) {
        const a = (i - 1) * 4, b = i * 4;
        acc += Math.hypot(p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]);
        if (acc >= this.maxLen) { keep = i + 1; break; }
      }
      if (keep < this.n) this.n = Math.max(2, keep);
    }

    if (!this.feeding) {
      this.fade -= dt / Math.max(0.02, this.fadeOut);
      if (this.fade <= 0) { this.active = false; this.mesh.visible = false; return false; }
    }
    if (this.n < 2) {
      this.mesh.visible = false;
      if (!this.feeding) { this.active = false; return false; }
      return true;
    }

    this._build(camera);
    this.material.uniforms.uAlpha.value = this.alpha * clamp01(this.fade);
    this.material.uniforms.uHead.value = Math.min(1, this.age * 14 + 0.25);
    this.mesh.visible = true;
    return true;
  }

  _build(camera) {
    const p = this.pts, m = this.n, out = this.pos;
    const last = m - 1;
    const cpx = camera ? camera.position.x : 0;
    const cpy = camera ? camera.position.y : 0;
    const cpz = camera ? camera.position.z : 14;

    let px = 0, py = 0, pz = 0;
    for (let j = 0; j <= SEG; j++) {
      const t = (j / SEG) * last;
      let i = Math.floor(t);
      if (i > last - 1) i = Math.max(0, last - 1);
      const f = t - i;

      const i0 = Math.max(0, i - 1) * 4;
      const i1 = i * 4;
      const i2 = Math.min(last, i + 1) * 4;
      const i3 = Math.min(last, i + 2) * 4;

      // Catmull-Rom, evaluated component-wise to avoid Vector3 churn
      const f2 = f * f, f3 = f2 * f;
      const cx = 0.5 * ((2 * p[i1]) + (-p[i0] + p[i2]) * f
        + (2 * p[i0] - 5 * p[i1] + 4 * p[i2] - p[i3]) * f2
        + (-p[i0] + 3 * p[i1] - 3 * p[i2] + p[i3]) * f3);
      const cy = 0.5 * ((2 * p[i1 + 1]) + (-p[i0 + 1] + p[i2 + 1]) * f
        + (2 * p[i0 + 1] - 5 * p[i1 + 1] + 4 * p[i2 + 1] - p[i3 + 1]) * f2
        + (-p[i0 + 1] + 3 * p[i1 + 1] - 3 * p[i2 + 1] + p[i3 + 1]) * f3);
      const cz = 0.5 * ((2 * p[i1 + 2]) + (-p[i0 + 2] + p[i2 + 2]) * f
        + (2 * p[i0 + 2] - 5 * p[i1 + 2] + 4 * p[i2 + 2] - p[i3 + 2]) * f2
        + (-p[i0 + 2] + 3 * p[i1 + 2] - 3 * p[i2 + 2] + p[i3 + 2]) * f3);

      // tangent from the previous sample (first sample looks forward instead)
      let tx, ty, tz;
      if (j === 0) {
        tx = p[i1] - p[Math.min(last, 1) * 4];
        ty = p[i1 + 1] - p[Math.min(last, 1) * 4 + 1];
        tz = p[i1 + 2] - p[Math.min(last, 1) * 4 + 2];
      } else {
        tx = cx - px; ty = cy - py; tz = cz - pz;
      }
      let tl = Math.hypot(tx, ty, tz);
      if (tl < 1e-6) { tx = 1; ty = 0; tz = 0; tl = 1; }
      tx /= tl; ty /= tl; tz /= tl;

      // view vector -> camera-facing ribbon plane
      const vx = cpx - cx, vy = cpy - cy, vz = cpz - cz;
      let bx = ty * vz - tz * vy;
      let by = tz * vx - tx * vz;
      let bz = tx * vy - ty * vx;
      let bl = Math.hypot(bx, by, bz);
      if (bl < 1e-6) { bx = 0; by = 0; bz = 1; bl = 1; }
      bx /= bl; by /= bl; bz /= bl;

      const u = j / SEG;
      const w = this.width * Math.pow(1 - u, this.taper)
        * (0.22 + 0.78 * Math.sin(Math.min(1, (1 - u) * 4.5) * 1.5708));
      const o = j * 6;
      out[o] = cx - bx * w; out[o + 1] = cy - by * w; out[o + 2] = cz - bz * w;
      out[o + 3] = cx + bx * w; out[o + 4] = cy + by * w; out[o + 5] = cz + bz * w;

      px = cx; py = cy; pz = cz;
    }
    this.posAttr.needsUpdate = true;
  }

  dispose() { this.geometry.dispose(); this.material.dispose(); }
}

// =======================================================================================
// afterimage ghosts
// =======================================================================================

class GhostSet {
  /**
   * @param {THREE.Object3D} obj3D  the registered character model root
   * @param {THREE.Object3D} parent
   * @param {number} poolSize
   */
  constructor(obj3D, parent, poolSize = 5) {
    this.source = obj3D;
    this.parent = parent;
    this.ghosts = [];
    this.poolSize = poolSize;
    this.ok = false;
    this.srcMeshes = [];
    this._collect();
  }

  _collect() {
    const out = this.srcMeshes;
    out.length = 0;
    this.source?.traverse?.((n) => {
      if (n.isSkinnedMesh && n.geometry && n.skeleton) out.push(n);
      else if (n.isMesh && !n.isSkinnedMesh && n.geometry && n.visible) out.push(n);
    });
    this.ok = out.length > 0;
    return this.ok;
  }

  _makeGhost() {
    const group = new THREE.Group();
    group.matrixAutoUpdate = false;
    group.frustumCulled = false;
    const mat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.35,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
      side: THREE.FrontSide,
      fog: false,
      toneMapped: true,
    });
    const meshes = [];
    for (const src of this.srcMeshes) {
      let g;
      try {
        if (src.isSkinnedMesh) {
          const skel = new THREE.Skeleton(src.skeleton.bones, src.skeleton.boneInverses);
          skel.update = () => {};
          skel.computeBoneTexture();
          g = new THREE.SkinnedMesh(src.geometry, mat);
          g.bindMode = DETACHED;
          g.bind(skel, src.bindMatrix);
          g._srcSkeleton = src.skeleton;
          g._frozen = skel;
        } else {
          g = new THREE.Mesh(src.geometry, mat);
        }
      } catch (err) {
        continue;
      }
      g.castShadow = false;
      g.receiveShadow = false;
      g.frustumCulled = false;
      g.matrixAutoUpdate = false;
      g.matrixWorldAutoUpdate = false;
      g.matrix.identity();
      g.matrixWorld.identity();
      g._src = src;
      meshes.push(g);
      group.add(g);
    }
    const ghost = { group, mat, meshes, alive: false, t: 0, life: 0.3, a0: 0.4 };
    group.visible = false;
    this.parent.add(group);
    this.ghosts.push(ghost);
    return ghost;
  }

  /** Freeze the current pose into a free ghost. */
  snapshot(color, life, alpha) {
    if (!this.ok && !this._collect()) return null;
    let g = null;
    for (const c of this.ghosts) if (!c.alive) { g = c; break; }
    if (!g) {
      if (this.ghosts.length < this.poolSize) g = this._makeGhost();
      else { g = this.ghosts[0]; for (const c of this.ghosts) if (c.t / c.life > g.t / g.life) g = c; }
    }
    if (!g || g.meshes.length === 0) return null;

    for (const m of g.meshes) {
      const src = m._src;
      if (!src) continue;
      if (m.isSkinnedMesh && m._frozen && m._srcSkeleton) {
        try {
          m._srcSkeleton.update();
          const dst = m._frozen.boneMatrices, s = m._srcSkeleton.boneMatrices;
          const n = Math.min(dst.length, s.length);
          for (let i = 0; i < n; i++) dst[i] = s[i];
          if (m._frozen.boneTexture) m._frozen.boneTexture.needsUpdate = true;
        } catch (err) { /* skeleton shape changed underneath us — skip this ghost mesh */ }
        m.matrixWorld.identity();
      } else {
        m.matrixWorld.copy(src.matrixWorld);
      }
      m.visible = src.visible !== false;
    }

    const c = linColor(color ?? '#ffffff');
    g.mat.color.setRGB(c[0], c[1], c[2]);
    g.a0 = alpha ?? 0.42;
    g.mat.opacity = g.a0;
    g.life = life ?? 0.26;
    g.t = 0;
    g.alive = true;
    g.group.visible = true;
    return g;
  }

  step(dt) {
    for (const g of this.ghosts) {
      if (!g.alive) continue;
      g.t += dt;
      const u = g.t / g.life;
      if (u >= 1) { g.alive = false; g.group.visible = false; continue; }
      g.mat.opacity = g.a0 * (1 - u) * (1 - u);
    }
  }

  hideAll() {
    for (const g of this.ghosts) { g.alive = false; g.group.visible = false; }
  }

  dispose() {
    for (const g of this.ghosts) {
      this.parent.remove(g.group);
      g.mat.dispose();
      for (const m of g.meshes) { m._frozen?.boneTexture?.dispose?.(); m._frozen?.dispose?.(); }
    }
    this.ghosts.length = 0;
  }
}

// =======================================================================================
// TrailSystem
// =======================================================================================

export class TrailSystem {
  /**
   * @param {THREE.Object3D} parent
   * @param {THREE.Camera} camera
   * @param {object} [materials]  render/Materials.js (optional; only used for fx overrides)
   */
  constructor(parent, camera, materials) {
    this.parent = parent;
    this.camera = camera;
    this.materials = materials;
    this.pool = [];
    this.live = [];
    this.byKey = new Map();
    this.maxLive = 10;

    this.models = new Map();      // fighterId -> object3D
    this.ghostSets = new Map();   // fighterId -> GhostSet
    this.emitters = [];           // staggered afterimage emitters

    this._bonePos = new THREE.Vector3();
  }

  setCamera(cam) { this.camera = cam; }

  // ----------------------------------------------------------------- ribbons

  _take() {
    let r = this.pool.pop();
    if (!r) { r = new Ribbon(); this.parent.add(r.mesh); }
    if (this.live.length >= this.maxLive) {
      const old = this.live.shift();
      if (old) { old.active = false; old.feeding = false; old.mesh.visible = false; this._retire(old); }
    }
    this.live.push(r);
    return r;
  }

  _retire(r) {
    if (r.key && this.byKey.get(r.key) === r) this.byKey.delete(r.key);
    r.key = null;
    r.mesh.visible = false;
    r.active = false;
    if (this.pool.length < 16) this.pool.push(r);
  }

  /**
   * Start (or restart) a named ribbon.
   * @param {string|number} key
   * @param {{color?, color2?, width?, alpha?, intensity?, intensityTail?, core?,
   *          pointLife?, fadeOut?, taper?}} [o]
   */
  begin(key, o = {}) {
    let r = this.byKey.get(key);
    if (!r || !r.active) {
      r = this._take();
      r.key = key;
      this.byKey.set(key, r);
    }
    r.reset(o);
    r.key = key;
    this.byKey.set(key, r);
    return r;
  }

  has(key) { const r = this.byKey.get(key); return !!(r && r.active && r.feeding); }

  /** Append a point to a named ribbon (no-op if it was never begun). */
  feed(key, x, y, z) {
    const r = this.byKey.get(key);
    if (r && r.active && r.feeding) r.feed(x, y, z || 0);
  }

  /**
   * Append a point, subdividing the gap since the previous one so the recorded path is
   * sampled by DISTANCE rather than by frame.  A fighter launched at 34 u/s traces the same
   * curve at 30 fps as at 144 fps instead of collapsing to a two-point wedge.
   */
  feedPath(key, x, y, z, step = 0.3) {
    const r = this.byKey.get(key);
    if (!r || !r.active || !r.feeding) return;
    if (r.n > 0) {
      const p = r.pts;
      const sx = p[0], sy = p[1], sz = p[2];
      const dx = x - sx, dy = y - sy, dz = (z || 0) - sz;
      const d = Math.hypot(dx, dy, dz);
      if (d > step * 1.5) {
        const n = Math.min(MAXPTS, Math.floor(d / step));
        for (let i = 1; i < n; i++) {
          const t = i / n;
          r.feed(sx + dx * t, sy + dy * t, sz + dz * t);
        }
      }
    }
    r.feed(x, y, z || 0);
  }

  /** Stop feeding; the ribbon fades out on its own. */
  end(key) {
    const r = this.byKey.get(key);
    if (r) { r.feeding = false; this.byKey.delete(key); }
  }

  // -------------------------------------------------------------- afterimages

  registerModel(fighterId, object3D) {
    if (!object3D) return;
    this.models.set(fighterId, object3D);
    const old = this.ghostSets.get(fighterId);
    if (old) { old.dispose(); this.ghostSets.delete(fighterId); }
  }

  unregisterModel(fighterId) {
    this.models.delete(fighterId);
    const g = this.ghostSets.get(fighterId);
    if (g) { g.dispose(); this.ghostSets.delete(fighterId); }
  }

  _ghostSet(id) {
    let g = this.ghostSets.get(id);
    if (g) return g;
    const obj = this.models.get(id);
    if (!obj) return null;
    try { g = new GhostSet(obj, this.parent, 5); } catch (err) { return null; }
    if (!g.ok) { return null; }
    this.ghostSets.set(id, g);
    return g;
  }

  /**
   * Spawn a staggered run of frozen-pose ghosts.
   * @param {*} fighterId  the id passed to registerModel
   * @param {{count?:number, interval?:number, life?:number, color?:*, alpha?:number}} [o]
   * @returns {boolean} false when no model is registered (caller may draw a fallback)
   */
  afterimage(fighterId, o = {}) {
    const set = this._ghostSet(fighterId);
    if (!set) return false;
    const count = Math.max(1, Math.min(6, o.count ?? 4));
    set.snapshot(o.color, o.life ?? 0.26, o.alpha ?? 0.42);
    if (count > 1) {
      this.emitters.push({
        set, left: count - 1, interval: o.interval ?? 0.035, t: o.interval ?? 0.035,
        color: o.color, life: o.life ?? 0.26, alpha: (o.alpha ?? 0.42) * 0.85,
      });
    }
    return true;
  }

  /**
   * World position of the first matching bone of a registered model.
   * @returns {THREE.Vector3|null} shared scratch vector — copy it if you keep it.
   */
  bonePosition(fighterId, names) {
    const obj = this.models.get(fighterId);
    if (!obj) return null;
    let found = null;
    const want = Array.isArray(names) ? names : [names];
    for (const n of want) {
      obj.traverse?.((o) => { if (!found && o.name === n) found = o; });
      if (found) break;
    }
    if (!found) return null;
    found.getWorldPosition(this._bonePos);
    return this._bonePos;
  }

  // ------------------------------------------------------------------ update

  update(dt) {
    const d = Math.min(dt || 0, 0.1);

    for (let i = 0; i < this.emitters.length;) {
      const e = this.emitters[i];
      e.t -= d;
      if (e.t <= 0) {
        e.set.snapshot(e.color, e.life, e.alpha);
        e.alpha *= 0.82;
        e.left--;
        e.t += e.interval;
      }
      if (e.left <= 0) this.emitters.splice(i, 1); else i++;
    }

    for (const g of this.ghostSets.values()) g.step(d);

    let w = 0;
    for (let i = 0; i < this.live.length; i++) {
      const r = this.live[i];
      if (r.step(d, this.camera)) { this.live[w++] = r; }
      else this._retire(r);
    }
    this.live.length = w;
  }

  reset() {
    for (const r of this.live) { r.active = false; r.feeding = false; r.mesh.visible = false; this._retire(r); }
    this.live.length = 0;
    this.byKey.clear();
    this.emitters.length = 0;
    for (const g of this.ghostSets.values()) g.hideAll();
  }

  dispose() {
    this.reset();
    for (const r of this.pool) { this.parent.remove(r.mesh); r.dispose(); }
    this.pool.length = 0;
    for (const g of this.ghostSets.values()) g.dispose();
    this.ghostSets.clear();
    this.models.clear();
  }
}

export default TrailSystem;
