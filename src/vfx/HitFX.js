// src/vfx/HitFX.js — the whole combat VFX layer.  [agent: vfx]
//
// `VFX` subscribes to core/Events itself and owns every impact visual in the game:
// shaped hitspark flashes, shockwave rings, element-specific bursts, KO explosions,
// shield hits/breaks, landings, jumps, dashes, dodges, parries, charge swirls, respawn
// beams and projectile visuals — plus the swing ribbons and afterimages in Trails.js.
//
// Impact language (deliberately copied from the genre's best):
//   1. a bright, SHAPED flash that snaps to full size in ~4 frames and holds for the hitlag
//   2. an expanding radial SHOCKWAVE, slightly elliptical along the launch angle
//   3. a directional spray of sparks along that same angle
//   4. an element-specific layer on top (embers, shards, lightning, dust, ...)
//   5. on big knockback, a speed-line burst behind the victim
//
// Budget: <= MAX_LIVE mesh effects at once (oldest dropped), everything pooled, all
// particles funnelled into the two instanced batches in Particles.js.

import * as THREE from 'three';
import { Events } from '../core/Events.js';
import { vrng } from '../core/Rand.js';
import { ParticleSystem, FXTex, linColor } from './Particles.js';
import { TrailSystem } from './Trails.js';

const TAU = Math.PI * 2;
const DEG = Math.PI / 180;
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const MAX_LIVE = 72;

// ---------------------------------------------------------------------------------------
// element palette — core (white-hot), main (the element's identity), rim (deep saturated)
// ---------------------------------------------------------------------------------------

const PAL = {
  fire: { core: '#fff3cc', main: '#ff7a1e', rim: '#ff2400', dust: '#3c2a20' },
  ice: { core: '#ffffff', main: '#8fe6ff', rim: '#2f7dff', dust: '#bcd9ea' },
  electric: { core: '#ffffff', main: '#ffe75a', rim: '#8a5bff', dust: '#6b5bd6' },
  slash: { core: '#ffffff', main: '#daf3ff', rim: '#4fb0ff', dust: '#8494a3' },
  blunt: { core: '#fffbe8', main: '#ffd268', rim: '#ff8a2b', dust: '#4a4038' },
  wind: { core: '#f4fffb', main: '#a8f7dc', rim: '#2fd2a4', dust: '#cbe9df' },
  dark: { core: '#f7e2ff', main: '#a552ff', rim: '#3d0d78', dust: '#20102e' },
  holy: { core: '#ffffff', main: '#ffe7a6', rim: '#ffb02e', dust: '#e9dcc2' },
};
const pal = (e) => PAL[e] || PAL.blunt;

/** Launch direction of a hit, in radians, already mirrored by `dir`. */
function launchAngle(e) {
  let deg = e && e.angle !== undefined ? e.angle : 45;
  if (deg >= 360) deg = 40;                       // Sakurai angle -> shallow launch
  const r = deg * DEG;
  const d = (e && e.dir < 0) ? -1 : 1;
  return Math.atan2(Math.sin(r), Math.cos(r) * d);
}

// ---------------------------------------------------------------------------------------
// shared geometry
// ---------------------------------------------------------------------------------------

let _quad = null;
function quadGeo() {
  if (!_quad) _quad = new THREE.PlaneGeometry(1, 1);
  return _quad;
}

let _arcGeo = null;
function arcGeo() {
  if (_arcGeo) return _arcGeo;
  const SEG = 56, verts = (SEG + 1) * 2;
  const pos = new Float32Array(verts * 3);
  const uv = new Float32Array(verts * 2);
  const idx = new Uint16Array(SEG * 6);
  const a0 = -1.5, a1 = 1.5, ri = 0.48, ro = 1.0;
  for (let i = 0; i <= SEG; i++) {
    const u = i / SEG, a = a0 + (a1 - a0) * u;
    const c = Math.cos(a), s = Math.sin(a);
    const o = i * 6;
    pos[o] = c * ri; pos[o + 1] = s * ri; pos[o + 2] = 0;
    pos[o + 3] = c * ro; pos[o + 4] = s * ro; pos[o + 5] = 0;
    uv[i * 4] = u; uv[i * 4 + 1] = 0;
    uv[i * 4 + 2] = u; uv[i * 4 + 3] = 1;
  }
  for (let i = 0; i < SEG; i++) {
    const a = i * 2, o = i * 6;
    idx[o] = a; idx[o + 1] = a + 1; idx[o + 2] = a + 3;
    idx[o + 3] = a; idx[o + 4] = a + 3; idx[o + 5] = a + 2;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 2);
  _arcGeo = g;
  return g;
}

let _shellGeo = null;
function shellGeo() {
  if (!_shellGeo) _shellGeo = new THREE.IcosahedronGeometry(0.5, 3);
  return _shellGeo;
}

let _beamGeo = null;
function beamGeo() {
  if (!_beamGeo) _beamGeo = new THREE.CylinderGeometry(0.5, 0.72, 1, 24, 1, true);
  return _beamGeo;
}

// ---------------------------------------------------------------------------------------
// shaders
// ---------------------------------------------------------------------------------------

const UV_VERT = /* glsl */`
  varying vec2 vUv;
  void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
`;

// expanding shockwave ring — radius and width animate in TEXTURE space so the ring genuinely
// thins as it grows instead of just being a scaled-up sprite
const RING_FRAG = /* glsl */`
  uniform vec3  uColor;
  uniform float uAlpha;
  uniform float uRadius;
  uniform float uWidth;
  uniform float uSharp;
  uniform float uCore;
  varying vec2 vUv;
  void main() {
    vec2 p = vUv * 2.0 - 1.0;
    float d = length(p);
    float w = max(uWidth, 0.0012);
    float g = exp(-pow((d - uRadius) / w, 2.0));
    float band = pow(g, uSharp);
    float core = exp(-pow((d - uRadius) / (w * 0.30), 2.0));
    // soft coloured wash trailing INSIDE the ring — a shockwave, not a wireframe circle
    float inner = exp(-pow(max(0.0, uRadius - d) / (w * 3.4), 2.0)) * step(d, uRadius);
    float clipEdge = 1.0 - smoothstep(0.955, 1.0, d);
    float a = (band + inner * 0.22) * uAlpha * clipEdge;
    if (a < 0.003) discard;
    vec3 c = uColor + vec3(uCore) * core;
    gl_FragColor = vec4(c * a, a);
  }
`;

// swept crescent / lightning ribbon
const SWEEP_FRAG = /* glsl */`
  uniform vec3  uColor;
  uniform float uAlpha;
  uniform float uHead;
  uniform float uTail;
  uniform float uCore;
  varying vec2 vUv;
  void main() {
    float d = uHead - vUv.x;
    float m = (d >= 0.0 && d <= uTail) ? (1.0 - d / uTail) : 0.0;
    m = pow(m, 1.25);
    float across = 1.0 - abs(vUv.y * 2.0 - 1.0);
    float edge = pow(max(across, 0.0), 1.45);
    float core = pow(max(across, 0.0), 10.0);
    float a = m * edge * uAlpha;
    if (a < 0.003) discard;
    gl_FragColor = vec4((uColor + vec3(uCore) * core) * a, a);
  }
`;

// fresnel shell for the KO blast
const SHELL_VERT = /* glsl */`
  varying vec3 vN;
  varying vec3 vV;
  varying vec3 vP;
  void main() {
    vN = normalMatrix * normal;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vV = -mv.xyz;
    vP = position;
    gl_Position = projectionMatrix * mv;
  }
`;
const SHELL_FRAG = /* glsl */`
  uniform vec3  uColor;
  uniform vec3  uCoreColor;
  uniform float uAlpha;
  uniform float uPow;
  varying vec3 vN;
  varying vec3 vV;
  varying vec3 vP;
  void main() {
    float f = 1.0 - abs(dot(normalize(vN), normalize(vV)));
    float rim = pow(clamp(f, 0.0, 1.0), uPow);
    float ripple = 0.72 + 0.28 * sin(vP.y * 42.0 + vP.x * 31.0);
    float a = rim * uAlpha * ripple;
    if (a < 0.003) discard;
    gl_FragColor = vec4((uColor + uCoreColor * pow(rim, 4.0)) * a, a);
  }
`;

// respawn / holy light column
const BEAM_VERT = /* glsl */`
  varying vec2 vUv;
  varying vec3 vN;
  varying vec3 vV;
  void main() {
    vUv = uv;
    vN = normalMatrix * normal;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vV = -mv.xyz;
    gl_Position = projectionMatrix * mv;
  }
`;
const BEAM_FRAG = /* glsl */`
  uniform vec3  uColor;
  uniform float uAlpha;
  uniform float uTime;
  varying vec2 vUv;
  varying vec3 vN;
  varying vec3 vV;
  void main() {
    float rim = pow(1.0 - abs(dot(normalize(vN), normalize(vV))), 1.35);
    float grad = pow(clamp(vUv.y, 0.0, 1.0), 0.85);
    float bands = 0.68 + 0.32 * sin(vUv.y * 34.0 - uTime * 9.0 + vUv.x * 6.0);
    float a = rim * grad * bands * uAlpha;
    if (a < 0.003) discard;
    gl_FragColor = vec4((uColor + vec3(0.55) * pow(rim, 4.0)) * a, a);
  }
`;

// =======================================================================================
// GRAPHIC impact language — hard alpha, authored shapes, dark keylines.
//
// Everything above this point is the photographic/additive layer (glows, lens bars, soft
// gradients).  Ultimate's impact reads as *illustration*: an opaque coloured cel with a
// 2-3 px black keyline, asymmetric spikes rotated to the launch vector, and a transparent
// hole so the effect FRAMES the fighters instead of swallowing them.  These three shaders
// are alpha-blended (never additive) so the keyline genuinely darkens what is behind it,
// and every edge is antialiased with fwidth() so it is exactly as crisp at 3 m as at 30 cm.
// =======================================================================================

// Six asymmetric spikes.  The direction basis (cx, cy) is derived without atan() so there
// is no seam at +-PI; cos3a / sin3a come from the Chebyshev identities.
const IMPACT_FRAG = /* glsl */`
  uniform vec3  uCore;      // opaque cel colour (luma-capped by the caller)
  uniform vec3  uRim;       // colour just inside the keyline
  uniform vec3  uLine;      // the keyline itself — near black
  uniform float uAlpha;
  uniform float uStretch;   // >1 = elongated along the local +X (== the knockback vector)
  uniform float uHole;      // transparent hole radius, in units of the shape's half-height
  uniform float uLineW;     // keyline thickness in shape units (floored to ~2.5 px)
  uniform float uSkew;      // spike asymmetry phase
  uniform float uGrow;      // 0..1 spike extension
  varying vec2 vUv;

  void main() {
    vec2 p = vUv * 2.0 - 1.0;
    vec2 q = vec2(p.x * uStretch, p.y);          // world offset / size (isotropic)

    float ru = max(length(p), 1e-5);
    float cx = p.x / ru, cy = p.y / ru;
    float c3 = 4.0 * cx * cx * cx - 3.0 * cx;
    float s3 = 3.0 * cy - 4.0 * cy * cy * cy;

    // Sharp spikes with concave flanks — a star, not a flower.  The base radius sits INSIDE
    // the torso hole, so the valleys are hidden and it reads as six discrete blades.
    float lobes = pow(abs(c3), 3.4);
    float asym  = 0.70 + 0.30 * (c3 * cos(uSkew) - s3 * sin(uSkew));   // 3 long / 3 short
    float axis  = 1.0 + 0.20 * pow(abs(cx), 4.0);
    float R = (0.30 + 0.70 * lobes * asym) * axis * 0.74 * uGrow;

    float d  = ru - R;
    float aa = fwidth(ru) * 0.9 + 1e-6;
    float lw = max(uLineW, aa * 2.6);

    float rw   = length(q);
    float body = 1.0 - smoothstep(-aa, aa, d);
    float hole = smoothstep(uHole - aa, uHole + aa, rw);
    float a = body * hole * uAlpha;
    if (!(a > 0.004)) discard;

    float coreOut = 1.0 - smoothstep(-lw - aa, -lw + aa, d);
    float coreIn  = smoothstep(uHole + lw - aa, uHole + lw + aa, rw);
    float coreM   = min(coreOut, coreIn);
    // white-hot only in a narrow band hugging the hole; the element colour owns the spikes,
    // otherwise the whole cel washes out to cream and vanishes against a bright background
    float ramp    = smoothstep(uHole * 1.55, uHole * 1.04, rw);
    vec3 col = mix(uLine, mix(uRim, uCore, ramp), coreM);
    gl_FragColor = vec4(col * a, a);
  }
`;

// Crisp expanding torus: a hard annulus with a keyline on BOTH edges.
const HARDRING_FRAG = /* glsl */`
  uniform vec3  uFill;
  uniform vec3  uLine;
  uniform float uAlpha;
  uniform float uRadius;
  uniform float uWidth;
  uniform float uLineW;
  uniform float uEll;
  varying vec2 vUv;
  void main() {
    vec2 p = vUv * 2.0 - 1.0;
    p.x /= max(uEll, 1e-3);
    float r = length(p);
    float d = abs(r - uRadius) - uWidth;
    float aa = fwidth(r) * 0.9 + 1e-6;
    float lw = max(uLineW, aa * 2.4);
    float a = (1.0 - smoothstep(-aa, aa, d)) * uAlpha;
    if (!(a > 0.004)) discard;
    float coreM = 1.0 - smoothstep(-lw - aa, -lw + aa, d);
    gl_FragColor = vec4(mix(uLine, uFill, coreM) * a, a);
  }
`;

// Hard-alpha directional dart: needle tail, fat middle, pointed head, keyline all round.
const HARDSTREAK_FRAG = /* glsl */`
  uniform vec3  uFill;
  uniform vec3  uLine;
  uniform float uAlpha;
  uniform float uThick;
  uniform float uBias;
  uniform float uLineW;
  varying vec2 vUv;
  void main() {
    vec2 p = vUv * 2.0 - 1.0;
    float u = clamp((p.x + 1.0) * 0.5, 0.0, 1.0);
    float w = uThick * pow(u, uBias) * (1.0 - smoothstep(0.70, 1.0, u));
    float d = abs(p.y) - w;
    float aa = fwidth(p.y) * 0.9 + 1e-6;
    float lw = max(uLineW, aa * 2.2);
    float a = (1.0 - smoothstep(-aa, aa, d)) * uAlpha;
    if (!(a > 0.004)) discard;
    float coreM = 1.0 - smoothstep(-lw - aa, -lw + aa, d);
    gl_FragColor = vec4(mix(uLine, uFill, coreM) * a, a);
  }
`;

// Hard-alpha pin star (KO blast point / clean pop).
const PINSTAR_FRAG = /* glsl */`
  uniform vec3  uFill;
  uniform vec3  uCore;
  uniform vec3  uLine;
  uniform float uAlpha;
  uniform float uPoints;
  uniform float uSharp;
  uniform float uLineW;
  uniform float uGrow;
  varying vec2 vUv;
  void main() {
    vec2 p = vUv * 2.0 - 1.0;
    float r = max(length(p), 1e-5);
    float cx = p.x / r, cy = p.y / r;
    float a2 = atan(cy, cx);
    float k = abs(cos(a2 * uPoints * 0.5));
    float R = (0.16 + 0.78 * pow(k, uSharp)) * 0.92 * uGrow;
    float d = r - R;
    float aa = fwidth(r) * 0.9 + 1e-6;
    float lw = max(uLineW, aa * 2.4);
    float a = (1.0 - smoothstep(-aa, aa, d)) * uAlpha;
    if (!(a > 0.004)) discard;
    float coreM = 1.0 - smoothstep(-lw - aa, -lw + aa, d);
    float hot = smoothstep(R * 0.72, R * 0.12, r);
    gl_FragColor = vec4(mix(uLine, mix(uFill, uCore, hot), coreM) * a, a);
  }
`;

function addShader(uniforms, vert, frag, opts = {}) {
  return new THREE.ShaderMaterial({
    uniforms,
    vertexShader: vert,
    fragmentShader: frag,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    side: opts.side || THREE.DoubleSide,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
  });
}

/** Premultiplied ALPHA blending — the mode that lets a dark keyline actually read. */
function hardShader(uniforms, frag) {
  return new THREE.ShaderMaterial({
    uniforms,
    vertexShader: UV_VERT,
    fragmentShader: frag,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor,
    blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
  });
}

/**
 * Linear colour with its luma capped, so an opaque cel can never blow out the characters
 * it is sitting on top of. `cap` is measured in the renderer's linear working space.
 */
function capLuma(v, cap = 0.82) {
  const c = linColor(v);
  const l = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  const k = l > cap ? cap / l : 1;
  return [Math.min(c[0] * k, cap * 1.08), Math.min(c[1] * k, cap * 1.08), Math.min(c[2] * k, cap * 1.08)];
}

/** Near-black keyline, faintly tinted by the element so it never reads as a grey outline. */
function keyline(v, amount = 0.055) {
  const c = linColor(v);
  return [c[0] * amount + 0.006, c[1] * amount + 0.006, c[2] * amount + 0.008];
}

// =======================================================================================
// pooled effect objects
// =======================================================================================

class FXBase {
  constructor(mesh) {
    this.mesh = mesh;
    this.mesh.frustumCulled = false;
    this.t = 0;
    this.life = 1;
    this.follow = null;
    this.fx = 0; this.fy = 0;
    this.vx = 0; this.vy = 0;
    this.kind = 'fx';
  }
  _base(o) {
    this.t = 0;
    this.life = Math.max(0.02, o.life ?? 0.3);
    this.follow = o.follow || null;
    this.fx = o.ox || 0; this.fy = o.oy || 0;
    this.vx = o.vx || 0; this.vy = o.vy || 0;
    this.px = o.x || 0; this.py = o.y || 0; this.pz = o.z ?? 0.45;
    this.fadeIn = o.fadeIn ?? 0.12;
    this.hold = o.hold ?? 0;
    this.alphaPow = o.alphaPow ?? 1.8;
    this.mesh.visible = true;
  }
  /** normalised alpha envelope: quick attack, optional hold, power decay */
  env(u) {
    const fi = Math.max(1e-4, this.fadeIn);
    const h = clamp(this.hold, 0, 0.9);
    if (u < fi) return u / fi;
    if (u < fi + h) return 1;
    const k = (u - fi - h) / Math.max(1e-4, 1 - fi - h);
    return Math.pow(clamp01(1 - k), this.alphaPow);
  }
  _pos() {
    let x = this.px, y = this.py;
    if (this.follow) {
      x = (this.follow.x ?? 0) + this.fx;
      y = (this.follow.y ?? 0) + this.fy;
    } else {
      x += this.vx * this.t;
      y += this.vy * this.t;
    }
    this.mesh.position.set(x, y, this.pz);
  }
  free() { this.mesh.visible = false; this.follow = null; }
}

// ---------------------------------------------------------------------- billboard

class Billboard extends FXBase {
  constructor(mat) {
    super(new THREE.Mesh(quadGeo(), mat));
    this.mat = mat;
    this.kind = 'billboard';
    this.mesh.renderOrder = 24;
  }
  spawn(o) {
    this._base(o);
    const t = FXTex.get(o.tex || 'glow');
    if (this.mat.map !== t) { this.mat.map = t; this.mat.needsUpdate = true; }
    this.mat.blending = o.soft ? THREE.NormalBlending : THREE.AdditiveBlending;
    const c = linColor(o.color ?? '#ffffff');
    const i = o.intensity ?? 2.0;
    this.mat.color.setRGB(c[0] * i, c[1] * i, c[2] * i);
    this.mat.opacity = 0;
    this.s0 = o.size0 ?? 0.2;
    this.s1 = o.size1 ?? 1.0;
    this.rot = o.rot ?? 0;
    this.rotVel = o.rotVel ?? 0;
    this.ax = o.aspectX ?? 1;
    this.ay = o.aspectY ?? 1;
    this.face = o.face !== false;
    this.flat = !!o.flat;
    this.ease = o.ease ?? 2.4;
    this.mesh.renderOrder = o.renderOrder ?? 24;
    if (this.flat) this.mesh.rotation.set(-Math.PI / 2, 0, this.rot);
    return this;
  }
  step(dt, cam) {
    this.t += dt;
    const u = this.t / this.life;
    if (u >= 1) return false;
    const e = 1 - Math.pow(1 - u, this.ease);
    const s = this.s0 + (this.s1 - this.s0) * e;
    this.mesh.scale.set(s * this.ax, s * this.ay, 1);
    this._pos();
    const rot = this.rot + this.rotVel * this.t;
    if (this.flat) this.mesh.rotation.set(-Math.PI / 2, 0, rot);
    else if (this.face && cam) { this.mesh.quaternion.copy(cam.quaternion); this.mesh.rotateZ(rot); }
    else this.mesh.rotation.set(0, 0, rot);
    this.mat.opacity = this.env(u);
    return true;
  }
}

// --------------------------------------------------------------------------- ring

class RingFX extends FXBase {
  constructor() {
    const mat = addShader({
      uColor: { value: new THREE.Color(1, 1, 1) },
      uAlpha: { value: 1 },
      uRadius: { value: 0.2 },
      uWidth: { value: 0.2 },
      uSharp: { value: 1.4 },
      uCore: { value: 0.8 },
    }, UV_VERT, RING_FRAG);
    super(new THREE.Mesh(quadGeo(), mat));
    this.mat = mat;
    this.kind = 'ring';
    this.mesh.renderOrder = 23;
  }
  spawn(o) {
    this._base(o);
    const c = linColor(o.color ?? '#ffffff');
    const i = o.intensity ?? 2.2;
    this.mat.uniforms.uColor.value.setRGB(c[0] * i, c[1] * i, c[2] * i);
    this.mat.uniforms.uCore.value = o.core ?? 0.9;
    this.mat.uniforms.uSharp.value = o.sharp ?? 1.4;
    this.r0 = o.r0 ?? 0.05;
    this.r1 = o.r1 ?? 0.95;
    this.w0 = o.w0 ?? 0.30;
    this.w1 = o.w1 ?? 0.05;
    this.radius = o.radius ?? 1.2;              // world radius at uRadius = 1
    this.ellipse = o.ellipse ?? 1;
    this.rot = o.rot ?? 0;
    this.flat = !!o.flat;
    this.face = o.face !== false;
    this.ease = o.ease ?? 2.6;
    const sx = this.radius * 2 * this.ellipse, sy = this.radius * 2;
    this.mesh.scale.set(sx, sy, 1);
    if (this.flat) this.mesh.rotation.set(-Math.PI / 2, 0, this.rot);
    return this;
  }
  step(dt, cam) {
    this.t += dt;
    const u = this.t / this.life;
    if (u >= 1) return false;
    const e = 1 - Math.pow(1 - u, this.ease);
    this.mat.uniforms.uRadius.value = this.r0 + (this.r1 - this.r0) * e;
    this.mat.uniforms.uWidth.value = this.w0 + (this.w1 - this.w0) * e;
    this.mat.uniforms.uAlpha.value = this.env(u);
    this._pos();
    if (this.flat) this.mesh.rotation.set(-Math.PI / 2, 0, this.rot);
    else if (this.face && cam) { this.mesh.quaternion.copy(cam.quaternion); this.mesh.rotateZ(this.rot); }
    return true;
  }
}

// -------------------------------------------------------------------------- shell

class ShellFX extends FXBase {
  constructor() {
    const mat = addShader({
      uColor: { value: new THREE.Color(1, 1, 1) },
      uCoreColor: { value: new THREE.Color(1, 1, 1) },
      uAlpha: { value: 1 },
      uPow: { value: 2.2 },
    }, SHELL_VERT, SHELL_FRAG, { side: THREE.DoubleSide });
    super(new THREE.Mesh(shellGeo(), mat));
    this.mat = mat;
    this.kind = 'shell';
    this.mesh.renderOrder = 21;
  }
  spawn(o) {
    this._base(o);
    const c = linColor(o.color ?? '#ffffff');
    const k = linColor(o.core ?? '#ffffff');
    const i = o.intensity ?? 3.0;
    this.mat.uniforms.uColor.value.setRGB(c[0] * i, c[1] * i, c[2] * i);
    this.mat.uniforms.uCoreColor.value.setRGB(k[0] * i * 0.8, k[1] * i * 0.8, k[2] * i * 0.8);
    this.mat.uniforms.uPow.value = o.pow ?? 2.2;
    this.s0 = o.size0 ?? 0.3;
    this.s1 = o.size1 ?? 4.0;
    this.ease = o.ease ?? 3.0;
    this.spin = o.spin ?? 0.7;
    return this;
  }
  step(dt) {
    this.t += dt;
    const u = this.t / this.life;
    if (u >= 1) return false;
    const e = 1 - Math.pow(1 - u, this.ease);
    const s = this.s0 + (this.s1 - this.s0) * e;
    this.mesh.scale.setScalar(s);
    this.mesh.rotation.y += this.spin * dt;
    this.mesh.rotation.x += this.spin * 0.4 * dt;
    this._pos();
    this.mat.uniforms.uAlpha.value = this.env(u);
    return true;
  }
}

// ---------------------------------------------------------------------------- arc

class ArcFX extends FXBase {
  constructor() {
    const mat = addShader({
      uColor: { value: new THREE.Color(1, 1, 1) },
      uAlpha: { value: 1 },
      uHead: { value: 0 },
      uTail: { value: 0.55 },
      uCore: { value: 1.2 },
    }, UV_VERT, SWEEP_FRAG);
    super(new THREE.Mesh(arcGeo(), mat));
    this.mat = mat;
    this.kind = 'arc';
    this.mesh.renderOrder = 24;
  }
  spawn(o) {
    this._base(o);
    const c = linColor(o.color ?? '#ffffff');
    const i = o.intensity ?? 2.6;
    this.mat.uniforms.uColor.value.setRGB(c[0] * i, c[1] * i, c[2] * i);
    this.mat.uniforms.uTail.value = o.tail ?? 0.6;
    this.mat.uniforms.uCore.value = o.core ?? 1.3;
    this.radius = o.radius ?? 1.1;
    this.rot = o.rot ?? 0;
    this.thin = o.thin ?? 1;
    this.mesh.scale.set(this.radius, this.radius * this.thin, 1);
    return this;
  }
  step(dt, cam) {
    this.t += dt;
    const u = this.t / this.life;
    if (u >= 1) return false;
    this.mat.uniforms.uHead.value = (1 - Math.pow(1 - u, 2.0)) * (1 + this.mat.uniforms.uTail.value);
    this.mat.uniforms.uAlpha.value = this.env(u);
    this._pos();
    if (cam) { this.mesh.quaternion.copy(cam.quaternion); this.mesh.rotateZ(this.rot); }
    return true;
  }
}

// --------------------------------------------------------------------------- bolt

const BSEG = 18;

class BoltFX extends FXBase {
  constructor() {
    const verts = (BSEG + 1) * 2;
    const pos = new Float32Array(verts * 3);
    const uv = new Float32Array(verts * 2);
    const idx = new Uint16Array(BSEG * 6);
    for (let i = 0; i <= BSEG; i++) {
      const u = i / BSEG;
      uv[i * 4] = u; uv[i * 4 + 1] = 0;
      uv[i * 4 + 2] = u; uv[i * 4 + 3] = 1;
    }
    for (let i = 0; i < BSEG; i++) {
      const a = i * 2, o = i * 6;
      idx[o] = a; idx[o + 1] = a + 1; idx[o + 2] = a + 3;
      idx[o + 3] = a; idx[o + 4] = a + 3; idx[o + 5] = a + 2;
    }
    const g = new THREE.BufferGeometry();
    const pa = new THREE.BufferAttribute(pos, 3);
    pa.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', pa);
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e5);

    const mat = addShader({
      uColor: { value: new THREE.Color(1, 1, 1) },
      uAlpha: { value: 1 },
      uHead: { value: 2 },
      uTail: { value: 2 },
      uCore: { value: 2.0 },
    }, UV_VERT, SWEEP_FRAG);

    super(new THREE.Mesh(g, mat));
    this.geo = g;
    this.posArr = pos;
    this.posAttr = pa;
    this.mat = mat;
    this.kind = 'bolt';
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 25;
  }
  spawn(o) {
    this._base(o);
    const c = linColor(o.color ?? '#ffffff');
    const i = o.intensity ?? 4.0;
    this.mat.uniforms.uColor.value.setRGB(c[0] * i, c[1] * i, c[2] * i);
    this.mat.uniforms.uCore.value = o.core ?? 2.2;
    this.x0 = o.x ?? 0; this.y0 = o.y ?? 0;
    this.x1 = o.x1 ?? (this.x0 + 1); this.y1 = o.y1 ?? this.y0;
    this.z = o.z ?? 0.5;
    this.jitter = o.jitter ?? 0.22;
    this.width = o.width ?? 0.07;
    this.reJitter = o.reJitter ?? 0.045;
    this._rj = 0;
    this.rebuild();
    return this;
  }
  rebuild() {
    const dx = this.x1 - this.x0, dy = this.y1 - this.y0;
    const L = Math.hypot(dx, dy) || 1;
    const px = -dy / L, py = dx / L;
    const out = this.posArr;
    let drift = 0;
    for (let i = 0; i <= BSEG; i++) {
      const t = i / BSEG;
      const env = Math.sin(t * Math.PI);
      drift = drift * 0.55 + (vrng() * 2 - 1) * this.jitter;
      const j = drift * env;
      const bx = this.x0 + dx * t + px * j;
      const by = this.y0 + dy * t + py * j;
      const w = this.width * (0.28 + 0.72 * env);
      const o = i * 6;
      out[o] = bx - px * w; out[o + 1] = by - py * w; out[o + 2] = this.z;
      out[o + 3] = bx + px * w; out[o + 4] = by + py * w; out[o + 5] = this.z;
    }
    this.posAttr.needsUpdate = true;
  }
  step(dt) {
    this.t += dt;
    const u = this.t / this.life;
    if (u >= 1) return false;
    this._rj += dt;
    if (this._rj >= this.reJitter) { this._rj = 0; this.rebuild(); }
    this.mat.uniforms.uAlpha.value = this.env(u) * (0.55 + 0.45 * vrng());
    return true;
  }
}

// --------------------------------------------------------------------------- beam

class BeamFX extends FXBase {
  constructor() {
    const mat = addShader({
      uColor: { value: new THREE.Color(1, 1, 1) },
      uAlpha: { value: 1 },
      uTime: { value: 0 },
    }, BEAM_VERT, BEAM_FRAG);
    super(new THREE.Mesh(beamGeo(), mat));
    this.mat = mat;
    this.kind = 'beam';
    this.mesh.renderOrder = 20;
  }
  spawn(o) {
    this._base(o);
    const c = linColor(o.color ?? '#cfe8ff');
    const i = o.intensity ?? 2.2;
    this.mat.uniforms.uColor.value.setRGB(c[0] * i, c[1] * i, c[2] * i);
    this.h = o.height ?? 9;
    this.r0 = o.radius0 ?? 0.35;
    this.r1 = o.radius1 ?? 1.1;
    this.mesh.rotation.set(0, 0, 0);
    return this;
  }
  step(dt) {
    this.t += dt;
    const u = this.t / this.life;
    if (u >= 1) return false;
    const r = this.r0 + (this.r1 - this.r0) * (1 - Math.pow(1 - u, 2));
    this.mesh.scale.set(r, this.h, r);
    this.mesh.position.set(this.px, this.py + this.h * 0.5, this.pz);
    this.mesh.rotation.y += dt * 1.6;
    this.mat.uniforms.uTime.value = this.t;
    this.mat.uniforms.uAlpha.value = this.env(u);
    return true;
  }
}

// -------------------------------------------------------------------- hard impact

/**
 * The hitspark.  An opaque, keylined, six-spiked cel whose long axis is rotated to the
 * knockback vector and stretched ~1.6:1 along it, with a transparent hole cut out for the
 * victim's torso.  Centred on the VICTIM, and it follows them through the hitlag.
 */
class ImpactFX extends FXBase {
  constructor() {
    const mat = hardShader({
      uCore: { value: new THREE.Color(1, 1, 1) },
      uRim: { value: new THREE.Color(1, 0.6, 0.2) },
      uLine: { value: new THREE.Color(0.01, 0.01, 0.012) },
      uAlpha: { value: 1 },
      uStretch: { value: 1.6 },
      uHole: { value: 0.34 },
      uLineW: { value: 0.022 },
      uSkew: { value: 0.7 },
      uGrow: { value: 1 },
    }, IMPACT_FRAG);
    super(new THREE.Mesh(quadGeo(), mat));
    this.mat = mat;
    this.kind = 'impact';
    this.mesh.renderOrder = 27;
  }
  spawn(o) {
    this._base(o);
    const U = this.mat.uniforms;
    const core = capLuma(o.color ?? '#ffffff', o.lumaCap ?? 0.82);
    const rim = capLuma(o.rim ?? o.color ?? '#ffffff', o.lumaCap ?? 0.82);
    const line = keyline(o.line ?? o.rim ?? '#000000');
    U.uCore.value.setRGB(core[0], core[1], core[2]);
    U.uRim.value.setRGB(rim[0], rim[1], rim[2]);
    U.uLine.value.setRGB(line[0], line[1], line[2]);
    U.uStretch.value = o.stretch ?? 1.6;
    U.uSkew.value = o.skew ?? (vrng() * TAU);
    U.uLineW.value = o.lineW ?? 0.020;
    this.size = o.size ?? 1.4;                 // world half-height at full growth
    this.hole = o.hole ?? 0.45;                // world radius of the torso hole
    this.rot = o.rot ?? 0;
    this.spin = o.spin ?? 0;
    this.g0 = o.grow0 ?? 0.42;
    this.s0 = o.size0 ?? 0.66;
    return this;
  }
  step(dt, cam) {
    this.t += dt;
    const u = this.t / this.life;
    if (u >= 1) return false;
    const snap = clamp01(u / 0.16);                   // full size in ~2.5 frames
    const e = 1 - Math.pow(1 - snap, 3);
    const s = this.size * (this.s0 + (1 - this.s0) * e) * (1 + u * 0.18);
    const st = this.mat.uniforms.uStretch.value;
    this.mesh.scale.set(s * 2 * st, s * 2, 1);
    this.mat.uniforms.uGrow.value = this.g0 + (1 - this.g0) * e;
    this.mat.uniforms.uHole.value = clamp(this.hole / Math.max(s, 1e-3), 0.05, 0.62);
    this.mat.uniforms.uAlpha.value = this.env(u);
    this._pos();
    const rot = this.rot + this.spin * this.t;
    if (cam) { this.mesh.quaternion.copy(cam.quaternion); this.mesh.rotateZ(rot); }
    else this.mesh.rotation.set(0, 0, rot);
    return true;
  }
}

/** Crisp expanding torus — a hard alpha ring, deliberately living only 4-6 frames. */
class HardRingFX extends FXBase {
  constructor() {
    const mat = hardShader({
      uFill: { value: new THREE.Color(1, 1, 1) },
      uLine: { value: new THREE.Color(0.01, 0.01, 0.012) },
      uAlpha: { value: 1 },
      uRadius: { value: 0.4 },
      uWidth: { value: 0.08 },
      uLineW: { value: 0.02 },
      uEll: { value: 1 },
    }, HARDRING_FRAG);
    super(new THREE.Mesh(quadGeo(), mat));
    this.mat = mat;
    this.kind = 'hring';
    this.mesh.renderOrder = 26;
  }
  spawn(o) {
    this._base(o);
    const U = this.mat.uniforms;
    const f = capLuma(o.color ?? '#ffffff', o.lumaCap ?? 0.80);
    const l = keyline(o.line ?? o.color ?? '#000000');
    U.uFill.value.setRGB(f[0], f[1], f[2]);
    U.uLine.value.setRGB(l[0], l[1], l[2]);
    U.uEll.value = o.ellipse ?? 1;
    U.uLineW.value = o.lineW ?? 0.014;
    this.radius = o.radius ?? 1.4;
    this.r0 = o.r0 ?? 0.16;
    this.r1 = o.r1 ?? 0.90;
    this.w0 = o.w0 ?? 0.12;
    this.w1 = o.w1 ?? 0.022;
    this.rot = o.rot ?? 0;
    this.ease = o.ease ?? 2.4;
    this.mesh.scale.set(this.radius * 2 * U.uEll.value, this.radius * 2, 1);
    return this;
  }
  step(dt, cam) {
    this.t += dt;
    const u = this.t / this.life;
    if (u >= 1) return false;
    const e = 1 - Math.pow(1 - u, this.ease);
    this.mat.uniforms.uRadius.value = this.r0 + (this.r1 - this.r0) * e;
    this.mat.uniforms.uWidth.value = this.w0 + (this.w1 - this.w0) * e;
    this.mat.uniforms.uAlpha.value = this.env(u);
    this._pos();
    if (cam) { this.mesh.quaternion.copy(cam.quaternion); this.mesh.rotateZ(this.rot); }
    return true;
  }
}

/** Hard-alpha directional dart along the knockback vector. */
class StreakFX extends FXBase {
  constructor() {
    const mat = hardShader({
      uFill: { value: new THREE.Color(1, 1, 1) },
      uLine: { value: new THREE.Color(0.01, 0.01, 0.012) },
      uAlpha: { value: 1 },
      uThick: { value: 0.5 },
      uBias: { value: 0.55 },
      uLineW: { value: 0.06 },
    }, HARDSTREAK_FRAG);
    super(new THREE.Mesh(quadGeo(), mat));
    this.mat = mat;
    this.kind = 'streak';
    this.mesh.renderOrder = 26;
  }
  spawn(o) {
    this._base(o);
    const U = this.mat.uniforms;
    const f = capLuma(o.color ?? '#ffffff', o.lumaCap ?? 0.80);
    const l = keyline(o.line ?? o.color ?? '#000000');
    U.uFill.value.setRGB(f[0], f[1], f[2]);
    U.uLine.value.setRGB(l[0], l[1], l[2]);
    U.uThick.value = o.thick ?? 0.55;
    U.uBias.value = o.bias ?? 0.55;
    U.uLineW.value = o.lineW ?? 0.07;
    this.len0 = o.len0 ?? 0.5;
    this.len1 = o.len1 ?? 2.2;
    this.wid = o.width ?? 0.28;
    this.rot = o.rot ?? 0;
    this.ease = o.ease ?? 2.6;
    this.push = o.push ?? 0;             // slide outward along its own axis
    return this;
  }
  step(dt, cam) {
    this.t += dt;
    const u = this.t / this.life;
    if (u >= 1) return false;
    const e = 1 - Math.pow(1 - u, this.ease);
    const L = this.len0 + (this.len1 - this.len0) * e;
    this.mesh.scale.set(L, this.wid, 1);
    this.mat.uniforms.uAlpha.value = this.env(u);
    const d = this.push * e;
    let x = this.px, y = this.py;
    if (this.follow) { x = (this.follow.x ?? 0) + this.fx; y = (this.follow.y ?? 0) + this.fy; }
    else { x += this.vx * this.t; y += this.vy * this.t; }
    this.mesh.position.set(x + Math.cos(this.rot) * (d + L * 0.5), y + Math.sin(this.rot) * (d + L * 0.5), this.pz);
    if (cam) { this.mesh.quaternion.copy(cam.quaternion); this.mesh.rotateZ(this.rot); }
    return true;
  }
}

/** Hard-alpha pin star — the crisp punctuation at a KO blast point. */
class PinStarFX extends FXBase {
  constructor() {
    const mat = hardShader({
      uFill: { value: new THREE.Color(1, 1, 1) },
      uCore: { value: new THREE.Color(1, 1, 1) },
      uLine: { value: new THREE.Color(0.01, 0.01, 0.012) },
      uAlpha: { value: 1 },
      uPoints: { value: 4 },
      uSharp: { value: 5 },
      uLineW: { value: 0.02 },
      uGrow: { value: 1 },
    }, PINSTAR_FRAG);
    super(new THREE.Mesh(quadGeo(), mat));
    this.mat = mat;
    this.kind = 'pin';
    this.mesh.renderOrder = 28;
  }
  spawn(o) {
    this._base(o);
    const U = this.mat.uniforms;
    const f = capLuma(o.color ?? '#ffffff', o.lumaCap ?? 0.82);
    const c = capLuma(o.core ?? '#ffffff', o.lumaCap ?? 0.82);
    const l = keyline(o.line ?? o.color ?? '#000000');
    U.uFill.value.setRGB(f[0], f[1], f[2]);
    U.uCore.value.setRGB(c[0], c[1], c[2]);
    U.uLine.value.setRGB(l[0], l[1], l[2]);
    U.uPoints.value = o.points ?? 4;
    U.uSharp.value = o.sharp ?? 5;
    U.uLineW.value = o.lineW ?? 0.018;
    this.size = o.size ?? 2.0;
    this.s0 = o.size0 ?? 0.3;
    this.rot = o.rot ?? 0;
    this.spin = o.spin ?? 0;
    this.ease = o.ease ?? 3.2;
    return this;
  }
  step(dt, cam) {
    this.t += dt;
    const u = this.t / this.life;
    if (u >= 1) return false;
    const e = 1 - Math.pow(1 - u, this.ease);
    const s = this.size * (this.s0 + (1 - this.s0) * e);
    this.mesh.scale.set(s * 2, s * 2, 1);
    this.mat.uniforms.uGrow.value = 0.55 + 0.45 * e;
    this.mat.uniforms.uAlpha.value = this.env(u);
    this._pos();
    const rot = this.rot + this.spin * this.t;
    if (cam) { this.mesh.quaternion.copy(cam.quaternion); this.mesh.rotateZ(rot); }
    return true;
  }
}

/**
 * A tumbling, keylined silhouette shard — the KO afterimage.  Real frozen-pose ghosts need
 * a live model; at KO time the victim is already hidden, so the launch is spelled out with
 * these instead: a chain of hard shapes shrinking along the launch vector.
 */
class TumbleFX extends FXBase {
  constructor() {
    const mat = hardShader({
      uFill: { value: new THREE.Color(1, 1, 1) },
      uCore: { value: new THREE.Color(1, 1, 1) },
      uLine: { value: new THREE.Color(0.01, 0.01, 0.012) },
      uAlpha: { value: 1 },
      uPoints: { value: 4 },
      uSharp: { value: 1.6 },
      uLineW: { value: 0.05 },
      uGrow: { value: 1 },
    }, PINSTAR_FRAG);
    super(new THREE.Mesh(quadGeo(), mat));
    this.mat = mat;
    this.kind = 'tumble';
    this.mesh.renderOrder = 26;
  }
  spawn(o) {
    this._base(o);
    const U = this.mat.uniforms;
    const f = capLuma(o.color ?? '#ffffff', 0.72);
    const c = capLuma(o.core ?? o.color ?? '#ffffff', 0.80);
    const l = keyline(o.line ?? o.color ?? '#000000', 0.03);
    U.uFill.value.setRGB(f[0], f[1], f[2]);
    U.uCore.value.setRGB(c[0], c[1], c[2]);
    U.uLine.value.setRGB(l[0], l[1], l[2]);
    U.uPoints.value = o.points ?? 4;
    U.uSharp.value = o.sharp ?? 1.5;
    U.uLineW.value = o.lineW ?? 0.05;
    this.size = o.size ?? 0.4;
    this.rot = o.rot ?? 0;
    this.spin = o.spin ?? 6;
    this.squash = o.squash ?? 1.35;
    return this;
  }
  step(dt, cam) {
    this.t += dt;
    const u = this.t / this.life;
    if (u >= 1) return false;
    const s = this.size * (1 - u * 0.45);
    this.mesh.scale.set(s * 2 * this.squash, s * 2, 1);
    this.mat.uniforms.uAlpha.value = this.env(u);
    this._pos();
    const rot = this.rot + this.spin * this.t;
    if (cam) { this.mesh.quaternion.copy(cam.quaternion); this.mesh.rotateZ(rot); }
    return true;
  }
}

/** Full-screen white beat, locked to the camera. Used for the 3-frame KO freeze. */
class ScreenFlashFX extends FXBase {
  constructor() {
    const mat = new THREE.MeshBasicMaterial({
      color: 0xffffff, transparent: true, opacity: 1,
      depthTest: false, depthWrite: false, fog: false, toneMapped: false,
      side: THREE.DoubleSide,
    });
    super(new THREE.Mesh(quadGeo(), mat));
    this.mat = mat;
    this.kind = 'screen';
    this.mesh.renderOrder = 999;
    this.mesh.frustumCulled = false;
  }
  spawn(o) {
    this._base(o);
    const c = linColor(o.color ?? '#ffffff');
    this.mat.color.setRGB(c[0], c[1], c[2]);
    this.peak = clamp01(o.peak ?? 0.9);
    return this;
  }
  step(dt, cam) {
    this.t += dt;
    const u = this.t / this.life;
    if (u >= 1) return false;
    if (!cam) return true;
    // park a big quad just in front of the near plane
    const dist = (cam.near ?? 0.1) * 4 + 0.2;
    this.mesh.quaternion.copy(cam.quaternion);
    this.mesh.position.copy(cam.position);
    const fwd = _v3.set(0, 0, -1).applyQuaternion(cam.quaternion);
    this.mesh.position.addScaledVector(fwd, dist);
    const hh = Math.tan(((cam.fov ?? 45) * DEG) * 0.5) * dist * 2.4;
    this.mesh.scale.set(hh * (cam.aspect || 1.78), hh, 1);
    this.mat.opacity = this.peak * this.env(u);
    return true;
  }
}

const _v3 = new THREE.Vector3();

// ---------------------------------------------------------------------- stun stars

class StunStars extends FXBase {
  constructor(mat) {
    const g = new THREE.Group();
    super(g);
    this.mat = mat;
    this.kind = 'stars';
    this.stars = [];
    for (let i = 0; i < 4; i++) {
      const m = new THREE.Mesh(quadGeo(), mat);
      m.frustumCulled = false;
      m.renderOrder = 26;
      g.add(m);
      this.stars.push(m);
    }
  }
  spawn(o) {
    this._base(o);
    const t = FXTex.get('stunstar');
    if (this.mat.map !== t) { this.mat.map = t; this.mat.needsUpdate = true; }
    const c = linColor(o.color ?? '#ffe98a');
    const i = o.intensity ?? 3.0;
    this.mat.color.setRGB(c[0] * i, c[1] * i, c[2] * i);
    this.radius = o.radius ?? 0.42;
    this.size = o.size ?? 0.26;
    this.spin = o.spin ?? 4.2;
    this.n = clamp(o.count ?? 3, 1, 4);
    for (let k = 0; k < this.stars.length; k++) this.stars[k].visible = k < this.n;
    return this;
  }
  step(dt, cam) {
    this.t += dt;
    const u = this.t / this.life;
    if (u >= 1) return false;
    let x = this.px, y = this.py;
    if (this.follow) { x = (this.follow.x ?? 0) + this.fx; y = (this.follow.y ?? 0) + this.fy; }
    const a0 = this.t * this.spin;
    for (let k = 0; k < this.n; k++) {
      const a = a0 + (k / this.n) * TAU;
      const m = this.stars[k];
      m.position.set(x + Math.cos(a) * this.radius, y + Math.sin(a) * this.radius * 0.34, this.pz + Math.sin(a) * 0.25);
      const s = this.size * (0.75 + 0.25 * Math.sin(a));
      m.scale.set(s, s, 1);
      if (cam) { m.quaternion.copy(cam.quaternion); m.rotateZ(this.t * 2.4 + k); }
    }
    this.mat.opacity = this.env(u);
    return true;
  }
}

// =======================================================================================
// VFX
// =======================================================================================

export class VFX {
  /**
   * @param {THREE.Scene} scene
   * @param {object} materials  render/Materials.js facade (optional — guarded)
   * @param {THREE.Camera} camera
   */
  constructor(scene, materials, camera) {
    this.scene = scene;
    this.materials = materials;
    this.camera = camera;
    this.time = 0;
    this.enabled = true;
    this.quality = 1;

    this.root = new THREE.Group();
    this.root.name = 'VFX';
    this.root.matrixAutoUpdate = false;
    this.root.frustumCulled = false;
    scene?.add?.(this.root);

    this.particles = new ParticleSystem(this.root, { capacity: 3200, softCapacity: 1400 });
    this.trails = new TrailSystem(this.root, camera, materials);

    /** @type {FXBase[]} */
    this.live = [];
    this.pools = {
      billboard: [], ring: [], shell: [], arc: [], bolt: [], beam: [], stars: [],
      impact: [], hring: [], streak: [], pin: [], tumble: [], screen: [],
    };

    this.fighters = new Map();      // id -> fighter (harvested from events)
    this.swings = new Map();        // fighter id -> active swing trail state
    this.projectiles = new Map();   // pid -> { p, key, t }
    this.launching = new Set();     // fighter ids currently drawing a launch streak
    this._chargeT = new Map();      // fighter id -> next charge emit time
    this._tint = new Map();         // fighter id -> palette of whatever last launched them
    this._launchT = new Map();      // fighter id -> next launch-trail particle emit time

    this._unsub = [];
    this._bind();
  }

  // ------------------------------------------------------------------ plumbing

  /** Character models let us do real frozen-pose afterimages. Optional. */
  registerModel(fighterId, object3D) { this.trails.registerModel(fighterId, object3D); }
  unregisterModel(fighterId) { this.trails.unregisterModel(fighterId); }
  /** Optional: gives launch streaks something to follow before the first hit lands. */
  registerFighter(f) { if (f && f.id !== undefined) this.fighters.set(f.id, f); }

  setQuality(q) {
    const d = q === 'low' ? 0.42 : q === 'med' ? 0.7 : q === 'ultra' ? 1.25 : 1;
    this.quality = d;
    this.particles.setDensity(d);
  }

  /** The CameraRig owns the camera; call this if the instance is ever swapped. */
  setCamera(cam) { this.camera = cam; this.trails.setCamera(cam); }

  /** Debug counters for window.SMASH.stats(). */
  stats() {
    return {
      fx: this.live.length,
      ribbons: this.trails.live.length,
      particles: this.particles.liveCount,
      swings: this.swings.size,
      projectiles: this.projectiles.size,
    };
  }

  _mat() {
    // Prefer the shared fx material library when it exists; fall back to our own.
    let m = null;
    try {
      const base = this.materials?.fx?.('additive') || this.materials?.fx?.('hitspark');
      if (base && base.isMeshBasicMaterial) m = base.clone();
    } catch (err) { m = null; }
    if (!m) m = new THREE.MeshBasicMaterial({});
    m.transparent = true;
    m.depthWrite = false;
    m.depthTest = true;
    m.blending = THREE.AdditiveBlending;
    m.side = THREE.DoubleSide;
    m.fog = false;
    m.opacity = 1;
    return m;
  }

  _take(kind) {
    const pool = this.pools[kind];
    let o = pool.pop();
    if (!o) {
      switch (kind) {
        case 'billboard': o = new Billboard(this._mat()); break;
        case 'ring': o = new RingFX(); break;
        case 'shell': o = new ShellFX(); break;
        case 'arc': o = new ArcFX(); break;
        case 'bolt': o = new BoltFX(); break;
        case 'beam': o = new BeamFX(); break;
        case 'stars': o = new StunStars(this._mat()); break;
        case 'impact': o = new ImpactFX(); break;
        case 'hring': o = new HardRingFX(); break;
        case 'streak': o = new StreakFX(); break;
        case 'pin': o = new PinStarFX(); break;
        case 'tumble': o = new TumbleFX(); break;
        case 'screen': o = new ScreenFlashFX(); break;
        default: return null;
      }
      o.mesh.visible = false;   // never let a fresh pool object render at the origin
      this.root.add(o.mesh);
    }
    if (this.live.length >= MAX_LIVE) {
      const old = this.live.shift();
      if (old) { old.free(); this.pools[old.kind]?.push(old); }
    }
    this.live.push(o);
    return o;
  }

  // ------------------------------------------------------------ spawn shortcuts

  flash(o) { const b = this._take('billboard'); return b ? b.spawn(o) : null; }
  ring(o) { const r = this._take('ring'); return r ? r.spawn(o) : null; }
  shell(o) { const s = this._take('shell'); return s ? s.spawn(o) : null; }
  arc(o) { const a = this._take('arc'); return a ? a.spawn(o) : null; }
  bolt(o) { const b = this._take('bolt'); return b ? b.spawn(o) : null; }
  beam(o) { const b = this._take('beam'); return b ? b.spawn(o) : null; }
  stars(o) { const s = this._take('stars'); return s ? s.spawn(o) : null; }
  impact(o) { const i = this._take('impact'); return i ? i.spawn(o) : null; }
  hardRing(o) { const r = this._take('hring'); return r ? r.spawn(o) : null; }
  streak(o) { const s = this._take('streak'); return s ? s.spawn(o) : null; }
  pin(o) { const p = this._take('pin'); return p ? p.spawn(o) : null; }
  tumble(o) { const t = this._take('tumble'); return t ? t.spawn(o) : null; }
  screenFlash(o) { const s = this._take('screen'); return s ? s.spawn(o) : null; }

  // ---------------------------------------------------------------- event wiring

  _bind() {
    const on = (t, fn) => this._unsub.push(Events.on(t, (e) => {
      if (!this.enabled) return;
      try { fn(e); } catch (err) { /* a VFX bug must never take the match down */ }
    }));

    on('hit', (e) => this.onHit(e));
    on('ko', (e) => this.onKO(e));
    on('shieldHit', (e) => this.onShieldHit(e));
    on('shieldBreak', (e) => this.onShieldBreak(e));
    on('clank', (e) => this.onClank(e));
    on('armorHit', (e) => this.onArmorHit(e));
    on('parry', (e) => this.onParry(e));
    on('land', (e) => this.onLand(e));
    on('jump', (e) => this.onJump(e));
    on('dash', (e) => this.onDash(e));
    on('turn', (e) => this.onTurn(e));
    on('roll', (e) => this.onRoll(e));
    on('airdodge', (e) => this.onAirdodge(e));
    on('footstep', (e) => this.onFootstep(e));
    on('swing', (e) => this.onSwing(e));
    on('whiff', (e) => this.onWhiff(e));
    on('chargeStart', (e) => this.onChargeStart(e));
    on('chargeTick', (e) => this.onChargeTick(e));
    on('chargeRelease', (e) => this.onChargeRelease(e));
    on('grab', (e) => this.onGrab(e));
    on('throw', (e) => this.onThrow(e));
    on('ledgeGrab', (e) => this.onLedgeGrab(e));
    on('respawn', (e) => this.onRespawn(e));
    on('projectileSpawn', (e) => this.onProjectileSpawn(e));
    on('projectileEnd', (e) => this.onProjectileEnd(e));
    on('reflect', (e) => this.onReflect(e));
    on('wallHit', (e) => this.onWallHit(e));
    on('ceilingHit', (e) => this.onCeilingHit(e));
    on('fastfall', (e) => this.onFastfall(e));
    on('matchStart', (e) => { for (const f of e?.fighters || []) this.registerFighter(f); });
  }

  _note(...fs) {
    for (const f of fs) if (f && f.id !== undefined) this.fighters.set(f.id, f);
  }

  // ======================================================================= HIT

  onHit(e) {
    if (!e) return;
    this._note(e.attacker, e.victim);
    const P = pal(e.effect);
    const kb = e.kb || 0;
    const dmg = e.damage || 0;
    // A clean 17% smash lands around kb 70-90, so THAT has to already read as huge.
    const s = clamp01(kb / 95);                       // 0..1 "how big was that"
    const dm = clamp01(dmg / 20);
    const pw = clamp01(s * 0.68 + dm * 0.32);         // combined power, drives every scale
    const ang = launchAngle(e);
    const ca = Math.cos(ang), sa = Math.sin(ang);
    const cx0 = e.x || 0, cy0 = e.y || 0;          // contact point (attacker's hitbox)
    const z = 0.5;
    const big = 0.62 + pw * 1.35 + dm * 0.35;
    const hold = clamp((e.hitlag || 6) / 60 * 0.6, 0.03, 0.18);

    // --- WHERE the effect lives -------------------------------------------------------
    // Critics measured round 1's spark sitting on the ATTACKER'S HAND.  An impact belongs on
    // the body that took it: centre on the victim's torso and bias only ~28% back toward the
    // contact point so the collision still reads.
    const V = e.victim;
    const vh = V?.char?.stats?.height || V?.h || 1.68;
    const torsoX = V ? (V.x ?? cx0) : cx0;
    const torsoY = V ? (V.y ?? cy0) + vh * 0.54 : cy0;
    const x = torsoX + (cx0 - torsoX) * 0.28;
    const y = torsoY + (cy0 - torsoY) * 0.28;
    const holeR = clamp(vh * 0.20, 0.22, 0.44);    // sized to the victim's torso
    const followOpts = V ? { follow: V, ox: x - (V.x ?? x), oy: y - (V.y ?? y) } : {};

    // remember which element launched this victim so the launch streak is tinted by it
    if (e.victim && e.victim.id !== undefined) {
      this._tint.set(e.victim.id, { core: P.core, main: P.main, rim: P.rim });
    }

    // --- 1. THE HITSPARK: an opaque, keylined, six-spiked cel ------------------------
    // Hard alpha, not a gaussian.  Long axis rotated to the knockback vector, stretched
    // 1.6:1 along it, transparent hole cut for the torso, core luma capped so the fighters
    // stay readable through it.
    // Scale discipline: the whole cel is ~1.5-2.6 u tall against a 1.68 u fighter.  Anything
    // bigger stops being an impact and starts being a screen wipe.
    const impSize = clamp(0.50 + pw * 0.36 + dm * 0.08, 0.46, 0.94);
    this.impact({
      ...followOpts, x, y, z: z + 0.26,
      size: impSize, hole: holeR, stretch: 1.55 + pw * 0.25,
      rot: ang, spin: (vrng() < 0.5 ? -1 : 1) * (0.5 + pw * 0.9),
      skew: vrng() * TAU, lineW: 0.011 + pw * 0.004,
      color: P.core, rim: P.main, line: P.rim, lumaCap: 0.82,
      life: 0.30 + hold * 0.9, hold: 0.46, fadeIn: 0.085, alphaPow: 2.2,
    });
    // a second, counter-rotated cel gives the shape a read at two scales
    this.impact({
      ...followOpts, x, y, z: z + 0.30,
      size: impSize * 0.46, hole: holeR * 0.42, stretch: 1.85,
      rot: ang + 0.44, spin: (vrng() < 0.5 ? 1 : -1) * (1.1 + pw * 1.4),
      skew: vrng() * TAU, lineW: 0.016,
      color: '#ffffff', rim: P.core, line: P.rim, lumaCap: 0.84,
      life: 0.24 + hold * 0.8, hold: 0.40, fadeIn: 0.11, alphaPow: 2.6,
    });

    // --- 2. the crisp expanding TORUS — hard alpha, keylined ------------------------
    // The lead ring lives 5 frames (the genre's timing); a slower aftershock keeps a crisp
    // ring on screen for the impact-frame hold instead of leaving a soft haze behind.
    this.hardRing({
      ...followOpts, x, y, z: z + 0.18,
      radius: 0.95 + pw * 0.95, ellipse: 1.0 + 0.30 * pw, rot: ang,
      r0: 0.20, r1: 0.93, w0: 0.115, w1: 0.024, lineW: 0.011,
      color: P.core, line: P.rim, lumaCap: 0.80,
      life: 0.085 + pw * 0.022, fadeIn: 0.14, alphaPow: 1.5, ease: 2.2,
    });
    this.hardRing({
      ...followOpts, x, y, z: z + 0.16,
      radius: 1.45 + pw * 1.15, ellipse: 1.0 + 0.45 * pw, rot: ang,
      r0: 0.10, r1: 0.95, w0: 0.060, w1: 0.013, lineW: 0.009,
      color: P.main, line: P.rim, lumaCap: 0.74,
      life: 0.30 + pw * 0.08, hold: 0.16, fadeIn: 0.08, alphaPow: 2.0, ease: 3.0,
    });

    // --- 3. 4-6 hard directional streaks along the knockback vector ------------------
    const nStreak = 4 + Math.round(pw * 2);
    const long = 0.95 + pw * 1.15;
    for (let i = 0; i < nStreak; i++) {
      const jitter = ((i % 2) ? 1 : -1) * (0.10 + 0.16 * vrng()) * (1 - pw * 0.35);
      this.streak({
        x: x + ca * (holeR * 0.85), y: y + sa * (holeR * 0.85), z: z + 0.10,
        rot: ang + jitter,
        len0: long * 0.30, len1: long * (0.75 + vrng() * 0.55),
        width: (0.15 + pw * 0.13) * (0.6 + vrng() * 0.7),
        thick: 0.62, bias: 0.5 + vrng() * 0.3, lineW: 0.05,
        color: i % 2 ? P.core : P.main, line: P.rim, lumaCap: 0.80,
        push: holeR * 0.5 + pw * 0.55,
        life: 0.26 + vrng() * 0.10, hold: 0.34, fadeIn: 0.10, alphaPow: 2.0, ease: 2.4,
      });
    }
    // one short counter-dart back at the attacker sells the collision
    this.streak({
      x, y, z: z + 0.08, rot: ang + Math.PI,
      len0: 0.20, len1: 0.55 + pw * 0.45, width: 0.12 + pw * 0.09,
      thick: 0.6, bias: 0.6, lineW: 0.06,
      color: P.main, line: P.rim, lumaCap: 0.72,
      life: 0.20, hold: 0.28, fadeIn: 0.14, alphaPow: 2.2,
    });

    // --- 4. a restrained additive underlay --------------------------------------------
    // Just enough bloom fuel to feel hot; the SHAPE above is what carries the hit now.
    this.flash({
      tex: 'glow', x, y, z: z - 0.06,
      size0: big * 0.55, size1: big * 1.45,
      color: P.main, intensity: 0.55 + pw * 0.45,
      life: 0.42 + pw * 0.22, fadeIn: 0.07, alphaPow: 1.8, ease: 1.7,
    });

    // --- 3. directional spark spray -------------------------------------------------
    // long-lived streaks so a frozen frame shows a fan of embers along the launch vector
    this.particles.emit('spark', {
      x, y, z, dir: ang, spread: 0.42,
      count: 16 + Math.round(pw * 34), speed: [8 + pw * 8, 20 + pw * 26],
      size: [0.13, 0.30], sizeEnd: 0.045,
      color: P.core, color2: P.main, scale: 1.0 + pw * 0.9,
      intensity: 3.8 + pw * 2.0, life: [0.28, 0.62 + pw * 0.34], drag: 2.4, gravity: 15,
    });
    // a thinner counter-spray straight back at the attacker sells the collision
    this.particles.emit('spark', {
      x, y, z, dir: ang + Math.PI, spread: 0.7,
      count: 5 + Math.round(pw * 10), speed: [5, 13 + pw * 8],
      color: P.core, color2: P.rim, scale: 0.8 + pw * 0.4,
      intensity: 3.6, life: [0.2, 0.45], drag: 3.2,
    });
    this.particles.emit('sparkFine', {
      x, y, z, count: 14 + Math.round(pw * 26), speed: [3, 11 + pw * 12],
      size: [0.05, 0.12], sizeEnd: 0.02,
      color: P.main, color2: P.rim, intensity: 3.4, scale: 1.0 + pw * 0.6,
      life: [0.25, 0.7],
    });
    this.particles.emit('glow', {
      x, y, z: z - 0.06, count: 4, size: big * 0.4, sizeEnd: big * 1.6,
      color: P.main, intensity: 2.0 + pw * 1.2, life: [0.22, 0.44],
    });

    // --- 4. lingering smoke puff ----------------------------------------------------
    this.particles.emit('smoke', {
      x, y, z: z - 0.28, dir: ang, spread: 1.5,
      count: 4 + Math.round(pw * 7), speed: [0.7, 2.4 + pw * 2.0],
      color: '#6d6058', color2: P.dust, intensity: 0.34, scale: 0.45 + pw * 0.45,
      life: [0.7, 1.5], delay: 0.05, delayVar: 0.10, gravity: -0.7,
    });

    // --- 5. element-specific layer --------------------------------------------------
    this._element(e.effect, x, y, z, ang, pw, big, P);

    // --- 6. impact frame behind the victim ------------------------------------------
    if (kb > 45 && e.victim) {
      const vx = e.victim.x ?? x, vy = (e.victim.y ?? y) + 0.85;
      this.flash({
        tex: 'speedlines', x: vx - ca * 0.35, y: vy - sa * 0.35, z: -0.3,
        size0: 1.8, size1: 3.8 + pw * 2.4,
        rot: vrng() * TAU, rotVel: 0.4,
        color: P.main, intensity: 0.9 + pw * 0.8,
        life: 0.30 + hold, hold: hold, fadeIn: 0.09, alphaPow: 2.2, ease: 2.4, renderOrder: 12,
      });
    }
  }

  _element(effect, x, y, z, ang, s, big, P) {
    switch (effect) {
      case 'fire': {
        // embers survive well past the flash so the hit still reads a third of a second later
        this.particles.emit('ember', {
          x, y, z, count: 16 + Math.round(s * 24), speed: [2, 8 + s * 9],
          size: [0.09, 0.20], sizeEnd: 0.035,
          color: P.core, color2: P.rim, intensity: 3.4, scale: 1.0 + s * 0.6,
          life: [0.55, 1.35],
        });
        // a jet of flame thrown along the launch vector
        this.particles.emit('flame', {
          x, y, z: z - 0.08, count: 10 + Math.round(s * 12), dir: ang, spread: 0.55,
          speed: [3, 9 + s * 7],
          color: P.main, color2: P.rim, intensity: 2.6, scale: 1.0 + s * 0.7,
          life: [0.26, 0.5],
        });
        this.particles.emit('flame', {
          x, y, z: z - 0.10, count: 6 + Math.round(s * 6), spread: Math.PI,
          color: P.core, color2: P.main, intensity: 2.2, scale: 0.9 + s * 0.5,
        });
        break;
      }
      case 'ice': {
        this.particles.emit('shard', {
          x, y, z, count: 12 + Math.round(s * 18), speed: [4, 12 + s * 10],
          color: P.core, color2: P.main, intensity: 3.0, scale: 0.9 + s * 0.6,
        });
        this.particles.emit('flake', {
          x, y, z, count: 10 + Math.round(s * 12), color: P.main, color2: '#ffffff',
          intensity: 2.6, scale: 0.9,
        });
        this.ring({
          x, y, z: z + 0.02, radius: 0.55 + s * 1.2, r0: 0.3, r1: 0.9,
          w0: 0.24, w1: 0.10, color: P.main, intensity: 2.4, core: 1.4,
          life: 0.30, fadeIn: 0.1, alphaPow: 2.0, ease: 2.0, sharp: 0.8,
        });
        break;
      }
      case 'electric': {
        const n = 2 + Math.round(s * 3);
        for (let i = 0; i < n; i++) {
          const a = vrng() * TAU;
          const L = 0.7 + vrng() * (1.1 + s * 2.4);
          this.bolt({
            x, y, z: z + 0.15,
            x1: x + Math.cos(a) * L, y1: y + Math.sin(a) * L,
            jitter: 0.14 + s * 0.16, width: 0.045 + s * 0.05,
            color: P.main, intensity: 4.5 + s * 3,
            life: 0.10 + vrng() * 0.10, fadeIn: 0.05, alphaPow: 1.4,
          });
        }
        this.flash({
          tex: 'sparkle', x, y, z: z + 0.2, size0: big * 0.6, size1: big * 3.4,
          rot: vrng() * TAU, color: '#ffffff', intensity: 4.0 + s * 3,
          life: 0.10, fadeIn: 0.14, alphaPow: 3.0, ease: 4,
        });
        this.particles.emit('zap', {
          x, y, z, count: 10 + Math.round(s * 12), color: P.core, color2: P.rim,
          intensity: 5.0, scale: 0.9 + s * 0.5,
        });
        break;
      }
      case 'slash': {
        this.arc({
          x, y, z: z + 0.1, radius: 0.9 + s * 1.8, rot: ang + Math.PI * 0.5,
          thin: 0.9, tail: 0.55, color: P.core, intensity: 3.0 + s * 2,
          life: 0.16 + s * 0.08, fadeIn: 0.08, alphaPow: 2.2, core: 1.6,
        });
        this.arc({
          x, y, z: z + 0.05, radius: 1.25 + s * 2.4, rot: ang + Math.PI * 0.5 + 0.16,
          thin: 0.8, tail: 0.42, color: P.main, intensity: 2.0 + s * 1.6,
          life: 0.20 + s * 0.1, fadeIn: 0.1, alphaPow: 2.4, core: 0.7,
        });
        this.particles.emit('spark', {
          x, y, z, dir: ang + Math.PI * 0.5, spread: 0.28,
          count: 8 + Math.round(s * 10), speed: [8, 18], color: P.core, color2: P.main,
          intensity: 4.2, scale: 0.8,
        });
        break;
      }
      case 'wind': {
        for (let i = 0; i < 2; i++) {
          this.ring({
            x, y, z: z + i * 0.05, radius: 0.8 + s * 2.0 + i * 0.5,
            ellipse: 2.1, rot: ang + (i ? 0.5 : -0.35),
            r0: 0.15, r1: 0.98, w0: 0.12, w1: 0.03,
            color: P.main, intensity: 1.8, core: 0.5,
            life: 0.30 + i * 0.08, fadeIn: 0.1, alphaPow: 2.0, ease: 2.2,
          });
        }
        this.particles.emit('wisp', {
          x, y, z, dir: ang, spread: 0.9, count: 10 + Math.round(s * 10),
          color: P.main, color2: P.core, intensity: 1.6, scale: 1 + s * 0.6,
        });
        break;
      }
      case 'dark': {
        this.shell({
          x, y, z: 0, size0: big * 0.5, size1: big * 3.2,
          color: P.rim, core: P.main, intensity: 2.2 + s * 2,
          life: 0.28 + s * 0.14, fadeIn: 0.1, alphaPow: 2.2, pow: 1.6,
        });
        this.particles.emit('sparkFine', {
          x, y, z, count: 16 + Math.round(s * 16), spawnRadius: 1.2 + s * 1.4, inward: true,
          speed: [3, 8], color: P.main, color2: P.core, intensity: 3.6, life: [0.18, 0.34],
        });
        this.particles.emit('smoke', {
          x, y, z: z - 0.2, count: 6, color: P.dust, color2: P.rim,
          intensity: 0.7, scale: 0.9 + s * 0.6, gravity: 0.6,
        });
        break;
      }
      case 'holy': {
        this.beam({
          x, y: y - 0.4, z: 0, height: 3.4 + s * 3.0, radius0: 0.22 + s * 0.2, radius1: 0.5 + s * 0.5,
          color: P.main, intensity: 2.4 + s * 1.6, life: 0.30 + s * 0.14, fadeIn: 0.08, alphaPow: 2.4,
        });
        this.flash({
          tex: 'sparkle', x, y, z: z + 0.2, size0: big * 0.5, size1: big * 3.0,
          color: P.core, intensity: 4.0, life: 0.18, fadeIn: 0.12, alphaPow: 2.6,
        });
        this.particles.emit('sparkle', {
          x, y, z, count: 12 + Math.round(s * 10), color: P.core, color2: P.main,
          intensity: 5.0, scale: 1 + s * 0.4,
        });
        break;
      }
      case 'blunt':
      default: {
        // warm, lit dust — never a grey outline
        this.ring({
          x, y, z: z - 0.02, radius: 0.5 + s * 0.9, r0: 0.25, r1: 0.95,
          w0: 0.34, w1: 0.14, color: '#ffcb86', intensity: 1.5, core: 0.35,
          life: 0.26, fadeIn: 0.08, alphaPow: 1.8, ease: 2.0, sharp: 0.7,
        });
        this.particles.emit('star', {
          x, y, z: z + 0.05, dir: ang, spread: 0.8, count: 5 + Math.round(s * 8),
          speed: [4, 12 + s * 8], color: P.core, color2: P.main,
          intensity: 4.0, scale: 1.0 + s * 0.6, life: [0.24, 0.55],
        });
        this.particles.emit('debris', {
          x, y, z, dir: ang, spread: 1.1, count: 6 + Math.round(s * 10),
          color: '#9d8a76', color2: '#5d5047', intensity: 0.95, scale: 0.9 + s * 0.6,
        });
        this.particles.emit('dust', {
          x, y, z: z - 0.15, dir: ang, spread: 1.4, count: 8 + Math.round(s * 8),
          color: '#e0cdb4', color2: '#9c8a78', intensity: 0.7, scale: 0.9 + s * 0.5,
        });
        break;
      }
    }
  }

  // ======================================================================== KO

  onKO(e) {
    if (!e) return;
    this._note(e.fighter, e.by);
    const x = e.x || 0, y = e.y || 0;
    const P = pal(e.by?.lastEffect || 'holy');
    const F = e.fighter;
    const trail = F?.char?.design?.trailColor || P.main;
    const by = y + 0.85;                     // blast point, at chest height

    // ---- the launch vector: the fighter's real velocity when we have it -------------
    const side = e.side || 'top';
    let dx = 0, dy = 1;
    if (side === 'left') { dx = -1; dy = 0.18; }
    else if (side === 'right') { dx = 1; dy = 0.18; }
    else if (side === 'bottom') { dx = 0; dy = -1; }
    const fvx = F?.vx || 0, fvy = F?.vy || 0;
    if (Math.hypot(fvx, fvy) > 6) { dx = fvx; dy = fvy; }
    const inv = 1 / (Math.hypot(dx, dy) || 1);
    dx *= inv; dy *= inv;
    const a = Math.atan2(dy, dx);
    const spd = clamp(e.speed || Math.hypot(fvx, fvy) || 24, 14, 60);

    // =============================== BEAT 1 =========================================
    // A hard white full-screen slam, 3 frames. Short enough that it is a beat, not a wipe.
    this.screenFlash({ color: '#ffffff', peak: 0.94, life: 0.052, fadeIn: 0.06, alphaPow: 1.1 });

    // =============================== BEAT 2 =========================================
    // The fighter shrinks along the launch vector, trailing a REAL ribbon anchored to the
    // actual victim's exit path, with 10 tumbling afterimages strung along it.
    const L = 7.2 + spd * 0.10;                    // ribbon length, world units
    const key = `ko${F?.id ?? 'x'}`;
    this.trails.begin(key, {
      color: '#ffffff', color2: trail,
      width: 0.62, alpha: 1.0,
      intensity: 2.6, intensityTail: 0.8, core: 1.5,
      pointLife: 2.2, fadeOut: 0.55, taper: 1.25, maxLen: 0,
      soft: 2.1, fade: 1.35, fib: 0.45,
    });
    // fed tail-first so index 0 (the widest end) ends up at the blast point
    for (let i = 12; i >= 0; i--) {
      const t = i / 12;
      const wob = Math.sin(t * 7.0) * 0.16 * (1 - t) * L * 0.06;
      this.trails.feed(key, x - dx * L * t - dy * wob, by - dy * L * t + dx * wob, 0.28);
    }
    this.trails.end(key);

    const NG = 11;
    for (let i = 0; i < NG; i++) {
      const t = (i + 0.5) / NG;                    // 0 = blast point, 1 = deep in the stage
      const sz = 0.50 - 0.34 * (1 - t);            // shrinks toward the blast point
      this.tumble({
        x: x - dx * L * t, y: by - dy * L * t, z: 0.30,
        vx: dx * spd * 0.10 * (1 - t), vy: dy * spd * 0.10 * (1 - t),
        size: Math.max(0.12, sz), points: 4, sharp: 1.35 + vrng() * 0.5,
        squash: 1.25 + vrng() * 0.5, lineW: 0.055,
        rot: vrng() * TAU, spin: (vrng() < 0.5 ? -1 : 1) * (5 + vrng() * 9),
        color: trail, core: '#ffffff', line: P.rim,
        life: 0.40 + t * 0.30, fadeIn: 0.02, alphaPow: 1.3,
      });
    }
    // embers shed along the same path so the trail has grain, not just a gradient
    for (let i = 0; i < 7; i++) {
      const t = (i + 0.5) / 7;
      this.particles.emit('ember', {
        x: x - dx * L * t, y: by - dy * L * t, z: 0.2,
        count: 5, speed: [1.5, 5.5], color: trail, color2: '#fff2d8',
        intensity: 3.0, scale: 0.9, life: [0.5, 1.2],
      });
    }

    // =============================== BEAT 3 =========================================
    // A crisp, keylined star pin-flash punched exactly on the blast point.
    this.pin({
      x, y: by, z: 0.62, size: 2.9, size0: 0.20,
      points: 4, sharp: 4.2, lineW: 0.014, rot: a, spin: 0.35,
      color: trail, core: '#ffffff', line: P.rim, lumaCap: 0.84,
      life: 0.42, hold: 0.05, fadeIn: 0.09, alphaPow: 2.2, ease: 3.4,
    });
    this.pin({
      x, y: by, z: 0.60, size: 5.4, size0: 0.10,
      points: 4, sharp: 8.0, lineW: 0.010, rot: a + Math.PI / 4, spin: -0.2,
      color: '#ffffff', core: '#ffffff', line: P.rim, lumaCap: 0.80,
      life: 0.34, fadeIn: 0.07, alphaPow: 2.6, ease: 3.8,
    });
    this.hardRing({
      x, y: by, z: 0.5, radius: 3.4, r0: 0.10, r1: 0.94, w0: 0.10, w1: 0.016, lineW: 0.008,
      color: '#ffffff', line: P.rim, lumaCap: 0.80,
      life: 0.13, fadeIn: 0.12, alphaPow: 1.5, ease: 2.4,
    });
    this.hardRing({
      x, y: by, z: 0.48, radius: 6.2, r0: 0.06, r1: 0.96, w0: 0.05, w1: 0.010, lineW: 0.007,
      color: trail, line: P.rim, lumaCap: 0.70,
      life: 0.18, fadeIn: 0.09, alphaPow: 1.7, ease: 3.0,
    });
    for (let i = 0; i < 8; i++) {
      const aa = a + (i - 3.5) * 0.16;
      this.streak({
        x, y: by, z: 0.45, rot: aa,
        len0: 0.6, len1: 3.0 + vrng() * 2.6, width: 0.22 + vrng() * 0.26,
        thick: 0.6, bias: 0.5, lineW: 0.045,
        color: i % 2 ? '#ffffff' : trail, line: P.rim, lumaCap: 0.80,
        push: 0.5, life: 0.16 + vrng() * 0.10, fadeIn: 0.14, alphaPow: 2.0, ease: 2.6,
      });
    }

    // a restrained additive bed under the graphic layer
    this.shell({
      x, y: by, z: 0, size0: 0.4, size1: 5.6,
      color: trail, core: '#ffffff', intensity: 2.0,
      life: 0.30, fadeIn: 0.06, alphaPow: 2.4, pow: 2.2, spin: 1.2,
    });
    this.particles.emit('spark', {
      x, y: by, z: 0.4, count: 60, speed: [10, 34], spread: Math.PI,
      color: '#fff6da', color2: trail, intensity: 4.4, scale: 1.5, life: [0.3, 0.9],
    });
    this.particles.emit('debris', {
      x, y: by, z: 0.2, count: 20, speed: [6, 20], spread: Math.PI,
      color: '#8a7c6d', color2: '#4a4038', intensity: 1.0, scale: 1.5, life: [0.6, 1.3],
    });
    this.particles.emit('smoke', {
      x, y: y + 0.6, z: 0, count: 18, speed: [1.2, 4.2], spread: 1.2,
      color: '#5a4c42', color2: '#241d18', intensity: 0.8, scale: 2.0,
      life: [1.2, 2.4], delayVar: 0.35, gravity: -1.4,
    });

    if (F) {
      this.launching.delete(F.id);
      this.trails.end(`launch${F.id}`);
      this.swings.delete(F.id);
      this.trails.end(`sw${F.id}`);
    }
  }

  // ================================================================== defensive

  onShieldHit(e) {
    if (!e) return;
    this._note(e.attacker, e.victim);
    const x = e.x || 0, y = e.y || 0;
    const col = e.poke ? '#ffd0d0' : '#9fd8ff';
    this.flash({
      tex: 'hex', x, y, z: 0.55, size0: 0.5, size1: 2.0,
      rot: vrng() * 0.5, color: col, intensity: 3.0,
      life: 0.22, fadeIn: 0.12, alphaPow: 2.4, ease: 3,
    });
    this.ring({
      x, y, z: 0.5, radius: 1.0, r0: 0.15, r1: 0.95, w0: 0.2, w1: 0.05,
      color: col, intensity: 2.2, core: 0.8, life: 0.24, fadeIn: 0.08, alphaPow: 2.0,
    });
    this.particles.emit('sparkFine', {
      x, y, z: 0.5, count: 12, speed: [3, 9], color: col, color2: '#ffffff',
      intensity: 3.4, scale: 0.9,
    });
    this.particles.emit('hexlet', {
      x, y, z: 0.5, count: 5, color: col, intensity: 2.6, scale: 1.0,
    });
  }

  onShieldBreak(e) {
    if (!e) return;
    this._note(e.fighter);
    const x = e.x || 0, y = (e.y || 0) + 0.9;
    this.flash({
      tex: 'star4', x, y, z: 0.6, size0: 0.6, size1: 4.6,
      color: '#eaf6ff', intensity: 4.5, life: 0.26, hold: 0.06, fadeIn: 0.1, alphaPow: 2.6, ease: 3.4,
    });
    this.ring({
      x, y, z: 0.5, radius: 3.0, r0: 0.05, r1: 0.98, w0: 0.2, w1: 0.02,
      color: '#bfe6ff', intensity: 3.0, core: 1.4, life: 0.4, fadeIn: 0.05, alphaPow: 2.0,
    });
    this.particles.emit('shard', {
      x, y, z: 0.45, count: 44, speed: [6, 18], spread: Math.PI,
      color: '#dff2ff', color2: '#63b8ff', intensity: 3.2, scale: 1.5, life: [0.4, 0.9],
    });
    this.particles.emit('sparkFine', {
      x, y, z: 0.45, count: 24, speed: [3, 12], color: '#ffffff', color2: '#9fd8ff', intensity: 3.6,
    });
    this.stars({
      x, y: y + 0.55, z: 0.6, follow: e.fighter, oy: 1.62, ox: 0,
      color: '#ffe98a', intensity: 3.4, radius: 0.46, size: 0.3, count: 3,
      life: 2.4, fadeIn: 0.06, alphaPow: 1.2,
    });
  }

  onClank(e) {
    if (!e) return;
    this._note(e.a, e.b);
    const x = e.x || 0, y = e.y || 0;
    for (let i = 0; i < 2; i++) {
      this.flash({
        tex: 'streak', x, y, z: 0.55, size0: 0.4, size1: 2.6, aspectY: 0.18,
        rot: (i ? 0.9 : -0.9), color: '#fff3d0', intensity: 4.0,
        life: 0.16, fadeIn: 0.1, alphaPow: 2.6, ease: 3.6,
      });
    }
    this.flash({
      tex: 'star4', x, y, z: 0.6, size0: 0.3, size1: 1.5,
      color: '#ffffff', intensity: 4.5, life: 0.13, fadeIn: 0.14, alphaPow: 2.8, ease: 4,
    });
    this.ring({
      x, y, z: 0.5, radius: 1.1, r0: 0.1, r1: 0.95, w0: 0.18, w1: 0.04,
      color: '#ffd88a', intensity: 2.4, core: 1.0, life: 0.2, fadeIn: 0.07, alphaPow: 2.2,
    });
    this.particles.emit('spark', {
      x, y, z: 0.5, count: 26, speed: [7, 18], spread: Math.PI,
      color: '#fff6da', color2: '#ffa53d', intensity: 4.5, scale: 1.1,
    });
  }

  onArmorHit(e) {
    if (!e) return;
    const x = e.x || 0, y = e.y || 0;
    this.flash({
      tex: 'hex', x, y, z: 0.55, size0: 0.4, size1: 1.7,
      color: '#ffcf8a', intensity: 3.0, life: 0.2, fadeIn: 0.12, alphaPow: 2.4,
    });
    this.particles.emit('spark', {
      x, y, z: 0.5, count: 14, speed: [5, 13], spread: Math.PI,
      color: '#ffe3ad', color2: '#ff9a3d', intensity: 4.0, scale: 0.9,
    });
  }

  onParry(e) {
    if (!e) return;
    this._note(e.defender, e.attacker);
    const x = e.x || 0, y = e.y || 0;
    this.flash({
      tex: 'disc', x, y, z: 0.6, size0: 0.4, size1: 2.6,
      color: '#ffffff', intensity: 5.5, life: 0.16, hold: 0.10, fadeIn: 0.08, alphaPow: 3.2, ease: 4.5,
    });
    this.ring({
      x, y, z: 0.55, radius: 2.4, r0: 0.05, r1: 0.98, w0: 0.16, w1: 0.02,
      color: '#ffffff', intensity: 3.6, core: 1.8, life: 0.36, fadeIn: 0.04, alphaPow: 2.0,
    });
    this.ring({
      x, y, z: 0.5, radius: 1.4, r0: 0.1, r1: 0.9, w0: 0.24, w1: 0.06,
      color: '#bfe4ff', intensity: 2.4, core: 0.8, life: 0.5, fadeIn: 0.1, alphaPow: 1.6,
    });
    this.particles.emit('sparkle', {
      x, y, z: 0.5, count: 22, speed: [0.6, 3.2], color: '#ffffff', color2: '#cfe8ff',
      intensity: 5.5, scale: 1.4, life: [0.6, 1.5],
    });
    this.particles.emit('spark', {
      x, y, z: 0.5, count: 14, speed: [6, 14], spread: Math.PI,
      color: '#ffffff', color2: '#9fd8ff', intensity: 4.4, scale: 0.9,
    });
  }

  // ================================================================== locomotion

  onLand(e) {
    if (!e) return;
    this._note(e.fighter);
    const x = e.x || 0, y = e.y || 0;
    const vy = Math.abs(e.vy || 0);
    const s = clamp01(vy / 18);
    const heavy = !!e.heavy;
    this.ring({
      x, y: y + 0.03, z: 0, flat: true, face: false,
      radius: 0.75 + s * 1.5 + (heavy ? 0.8 : 0),
      r0: 0.14, r1: 0.96, w0: 0.26, w1: 0.07,
      color: '#d8c9b4', intensity: heavy ? 1.4 : 0.85, core: 0.15,
      life: 0.34 + s * 0.16, fadeIn: 0.08, alphaPow: 1.9, ease: 2.2,
    });
    this.particles.emit('dust', {
      x, y: y + 0.05, z: 0.1, count: 8 + Math.round(s * 14), dir: 0, spread: Math.PI,
      speed: [1.6, 4.5 + s * 4], color: '#d6c6b0', color2: '#8d7d6c',
      intensity: 0.62, scale: 0.8 + s * 0.8, gravity: 1.2,
    });
    if (heavy) {
      this.ring({
        x, y: y + 0.4, z: 0.4, radius: 1.5 + s * 1.4, r0: 0.06, r1: 0.98, w0: 0.14, w1: 0.02,
        color: '#fff0cf', intensity: 1.8, core: 0.8, life: 0.28, fadeIn: 0.05, alphaPow: 2.2,
      });
      this.particles.emit('debris', {
        x, y: y + 0.06, z: 0.15, count: 8, dir: 0, spread: Math.PI, speed: [3, 8],
        color: '#93826f', color2: '#4a4038', intensity: 0.9, scale: 1.0,
      });
      this.flash({
        tex: 'ring', x, y: y + 0.02, z: 0, flat: true, face: false,
        size0: 0.8, size1: 3.4, color: '#cbb9a4', intensity: 0.7, soft: false,
        life: 0.4, fadeIn: 0.06, alphaPow: 2.0,
      });
    }
  }

  onJump(e) {
    if (!e) return;
    this._note(e.fighter);
    const x = e.x || 0, y = e.y || 0;
    if (e.kind === 'air' || e.kind === 'wall') {
      // the signature double-jump ring
      const col = e.fighter?.char?.design?.trailColor || '#bfe4ff';
      this.ring({
        x, y: y + 0.85, z: 0.35, radius: 1.35, ellipse: 1.25, rot: 0,
        r0: 0.08, r1: 0.97, w0: 0.22, w1: 0.035,
        color: col, intensity: 2.6, core: 1.1,
        life: 0.34, fadeIn: 0.06, alphaPow: 2.0, ease: 2.6,
      });
      this.flash({
        tex: 'glow', x, y: y + 0.85, z: 0.3, size0: 0.5, size1: 1.6,
        color: col, intensity: 2.0, life: 0.2, fadeIn: 0.1, alphaPow: 2.6,
      });
      this.particles.emit('sparkFine', {
        x, y: y + 0.85, z: 0.3, count: 14, speed: [2, 7], color: col, color2: '#ffffff',
        intensity: 3.0, scale: 0.9,
      });
      this.particles.emit('dust', {
        x, y: y + 0.7, z: 0.1, count: 6, speed: [1, 3.4], color: '#cfd8e2', intensity: 0.4, scale: 0.9,
      });
    } else {
      this.particles.emit('dust', {
        x, y: y + 0.05, z: 0.1, count: 7, spread: Math.PI, speed: [1.2, 3.6],
        color: '#d6c6b0', color2: '#9c8b78', intensity: 0.5, scale: 0.8, gravity: 1.0,
      });
      this.ring({
        x, y: y + 0.02, z: 0, flat: true, face: false, radius: 0.6,
        r0: 0.2, r1: 0.95, w0: 0.26, w1: 0.09,
        color: '#cdbca7', intensity: 0.6, core: 0.1, life: 0.28, fadeIn: 0.1, alphaPow: 2.0,
      });
    }
  }

  onDash(e) {
    if (!e) return;
    this._note(e.fighter);
    const x = e.x || 0, y = e.y || 0;
    const dir = (e.dir || e.fighter?.facing || 1) >= 0 ? 1 : -1;
    const col = e.fighter?.char?.design?.trailColor || '#cfe0ef';
    this.particles.emit('dust', {
      x: x - dir * 0.28, y: y + 0.1, z: 0.1, dir: dir > 0 ? Math.PI : 0, spread: 0.7,
      count: 12, speed: [2.5, 7], color: '#dccdb8', color2: '#8d7d6c',
      intensity: 0.62, scale: 0.9, gravity: 1.4,
    });
    this.flash({
      tex: 'streak', x: x - dir * 0.55, y: y + 0.45, z: 0.15,
      size0: 0.6, size1: 2.6, aspectY: 0.30,
      rot: 0, color: col, intensity: 1.5,
      life: 0.20, fadeIn: 0.08, alphaPow: 2.2, ease: 2.4,
    });
    this.ring({
      x, y: y + 0.02, z: 0, flat: true, face: false, radius: 0.7,
      r0: 0.2, r1: 0.95, w0: 0.22, w1: 0.07, ellipse: 1.6, rot: 0,
      color: '#cdbca7', intensity: 0.55, core: 0.1, life: 0.26, fadeIn: 0.08, alphaPow: 2.0,
    });
    if (e.fighter) this.trails.afterimage(e.fighter.id, { count: 4, interval: 0.032, life: 0.22, color: col, alpha: 0.38 });
  }

  onTurn(e) {
    if (!e) return;
    this.particles.emit('dust', {
      x: e.x || 0, y: (e.y || 0) + 0.05, z: 0.1, count: 4, spread: Math.PI,
      speed: [1, 2.8], color: '#cfc0ad', intensity: 0.4, scale: 0.7,
    });
  }

  onRoll(e) {
    if (!e) return;
    this._note(e.fighter);
    const dir = (e.dir || 1) >= 0 ? 1 : -1;
    this.particles.emit('dust', {
      x: e.x || 0, y: (e.y || 0) + 0.08, z: 0.1, dir: dir > 0 ? Math.PI : 0, spread: 0.6,
      count: 9, speed: [2, 5.5], color: '#d6c6b0', intensity: 0.5, scale: 0.85, gravity: 1.2,
    });
    if (e.fighter) this.trails.afterimage(e.fighter.id, { count: 3, interval: 0.04, life: 0.2, color: '#a8c4dd', alpha: 0.3 });
  }

  onAirdodge(e) {
    if (!e) return;
    this._note(e.fighter);
    const x = e.x || 0, y = (e.y || 0) + 0.85;
    const col = e.fighter?.char?.design?.trailColor || '#bfe4ff';
    const dx = e.dx || 0, dy = e.dy || 0;
    const a = (dx || dy) ? Math.atan2(dy, dx) : 0;
    const ok = e.fighter ? this.trails.afterimage(e.fighter.id, {
      count: 5, interval: 0.028, life: 0.24, color: col, alpha: 0.45,
    }) : false;
    if (!ok) {
      // no model registered — a streak billboard still sells the dodge
      this.flash({
        tex: 'streak', x, y, z: 0.3, size0: 0.9, size1: 3.0, aspectY: 0.34,
        rot: a, color: col, intensity: 1.6, life: 0.22, fadeIn: 0.08, alphaPow: 2.2,
      });
    }
    this.ring({
      x, y, z: 0.35, radius: 1.0, ellipse: 1.5, rot: a,
      r0: 0.12, r1: 0.96, w0: 0.18, w1: 0.04,
      color: col, intensity: 1.8, core: 0.6, life: 0.24, fadeIn: 0.07, alphaPow: 2.2,
    });
    this.particles.emit('sparkFine', {
      x, y, z: 0.3, count: 8, speed: [1.5, 5], color: col, color2: '#ffffff',
      intensity: 2.6, scale: 0.8,
    });
  }

  onFootstep(e) {
    if (!e) return;
    this.particles.emit('dust', {
      x: e.x || 0, y: (e.y || 0) + 0.04, z: 0.08, count: 3, spread: Math.PI,
      speed: [0.6, 2], color: '#cfc0ad', intensity: 0.32, scale: 0.55, life: [0.24, 0.42],
    });
  }

  onWallHit(e) {
    if (!e) return;
    const dir = (e.dir || 1) >= 0 ? 1 : -1;
    this.particles.emit('spark', {
      x: e.x || 0, y: (e.y || 0) + 0.8, z: 0.35, dir: dir > 0 ? Math.PI : 0, spread: 0.9,
      count: 10, speed: [4, 10], color: '#ffe0a8', color2: '#ff9a3d', intensity: 3.2, scale: 0.8,
    });
    this.particles.emit('dust', {
      x: e.x || 0, y: (e.y || 0) + 0.8, z: 0.2, count: 6, spread: Math.PI, speed: [1, 3.5],
      color: '#c9b9a4', intensity: 0.45, scale: 0.8,
    });
  }

  onCeilingHit(e) {
    if (!e) return;
    this.particles.emit('dust', {
      x: e.x || 0, y: (e.y || 0) + 1.6, z: 0.2, count: 7, spread: Math.PI, speed: [1.5, 4],
      color: '#c9b9a4', intensity: 0.45, scale: 0.85, gravity: 4,
    });
  }

  onFastfall(e) {
    if (!e) return;
    this.flash({
      tex: 'speedlines', x: e.x || 0, y: (e.y || 0) + 0.85, z: -0.4,
      size0: 1.6, size1: 3.0, color: '#a8c4dd', intensity: 0.7,
      life: 0.2, fadeIn: 0.15, alphaPow: 2.4, renderOrder: 12,
    });
  }

  // ====================================================================== moves

  onSwing(e) {
    if (!e || !e.fighter) return;
    this._note(e.fighter);
    const f = e.fighter;
    const design = f.char?.design;
    const col = design?.trailColor || '#dff0ff';
    const move = f.char?.moves?.[e.move];
    const total = move?.total || 30;
    const arc = e.arc || move?.arc || null;
    const key = `sw${f.id}`;
    // Without an authored arc AND without a registered model there is nothing to trace —
    // don't burn a ribbon slot on an invisible trail.
    if (!arc && !this.trails.models.has(f.id)) return;

    this.trails.begin(key, {
      color: '#ffffff', color2: col, width: 0.30, alpha: 0.95,
      intensity: 1.9, intensityTail: 0.5, core: 1.3, pointLife: 0.30, fadeOut: 0.12, taper: 1.0,
      maxLen: 2.6, soft: 2.2, fade: 1.5, fib: 0.5,
    });
    this.swings.set(f.id, {
      f, move: e.move, arc, total, key, t: 0,
      bone: arc ? null : ['propR', 'handR', 'propL', 'handL'],
    });
  }

  onWhiff(e) {
    if (!e) return;
    this.particles.emit('wisp', {
      x: e.x || 0, y: (e.y || 0) + 0.9, z: 0.2, dir: (e.fighter?.facing || 1) > 0 ? 0 : Math.PI,
      spread: 0.5, count: 5, speed: [3, 7], color: '#c9dcea', intensity: 0.8, scale: 0.9,
    });
  }

  onChargeStart(e) {
    if (!e || !e.fighter) return;
    this._note(e.fighter);
    this._chargeT.set(e.fighter.id, 0);
  }

  onChargeTick(e) {
    if (!e || !e.fighter) return;
    const f = e.fighter;
    const next = this._chargeT.get(f.id) || 0;
    if (this.time < next) return;
    this._chargeT.set(f.id, this.time + 0.05);

    const t = clamp01(e.t ?? 0);
    const col = f.char?.design?.palette?.emissive || f.char?.design?.trailColor || '#ffd166';
    const x = f.x || 0, y = (f.y || 0) + 0.95;
    this.particles.emit('sparkFine', {
      x, y, z: 0.3, count: 3 + Math.round(t * 6),
      spawnRadius: 1.5 + t * 1.2, inward: true, speed: [5 + t * 8, 9 + t * 12],
      color: col, color2: '#ffffff', intensity: 3.0 + t * 3, life: [0.16, 0.28],
    });
    if (vrng() < 0.18 + t * 0.35) {
      this.ring({
        x, y, z: 0.28, radius: 1.4 + t * 0.8, r0: 0.98, r1: 0.12,
        w0: 0.05, w1: 0.20, color: col, intensity: 1.4 + t * 2.2, core: 0.6,
        life: 0.26, fadeIn: 0.1, alphaPow: 1.6, ease: 1.4,
      });
    }
    if (t > 0.6 && vrng() < 0.25) {
      this.particles.emit('ember', {
        x, y, z: 0.3, count: 3, speed: [1, 3], color: col, intensity: 3.0, scale: 0.8,
      });
    }
  }

  onChargeRelease(e) {
    if (!e || !e.fighter) return;
    const f = e.fighter;
    const t = clamp01(e.t ?? 0);
    const col = f.char?.design?.palette?.emissive || f.char?.design?.trailColor || '#ffd166';
    const x = f.x || 0, y = (f.y || 0) + 0.95;
    this.flash({
      tex: 'star6', x, y, z: 0.45, size0: 0.3, size1: 1.4 + t * 2.4,
      rot: vrng() * TAU, color: col, intensity: 3.0 + t * 2.5,
      life: 0.2, fadeIn: 0.1, alphaPow: 2.4, ease: 3.4,
    });
    this.ring({
      x, y, z: 0.4, radius: 1.2 + t * 2.0, r0: 0.08, r1: 0.96, w0: 0.2, w1: 0.03,
      color: col, intensity: 2.0 + t * 2, core: 1.0, life: 0.28, fadeIn: 0.06, alphaPow: 2.0,
    });
    this._chargeT.delete(f.id);
  }

  onGrab(e) {
    if (!e) return;
    this._note(e.attacker, e.victim);
    const x = e.x || 0, y = e.y || 0;
    this.ring({
      x, y, z: 0.5, radius: 0.8, r0: 0.9, r1: 0.15, w0: 0.06, w1: 0.22,
      color: '#cfe0ef', intensity: 1.8, core: 0.5, life: 0.2, fadeIn: 0.08, alphaPow: 2.0, ease: 1.4,
    });
    this.particles.emit('sparkFine', {
      x, y, z: 0.45, count: 8, speed: [2, 6], color: '#e6f2ff', intensity: 2.4, scale: 0.8,
    });
  }

  onThrow(e) {
    if (!e) return;
    const x = e.x || 0, y = (e.y || 0) + 0.9;
    const dir = (e.dir || 1) >= 0 ? 0 : Math.PI;
    this.flash({
      tex: 'star4', x, y, z: 0.5, size0: 0.3, size1: 1.5,
      rot: vrng() * TAU, color: '#fff3d0', intensity: 3.0,
      life: 0.16, fadeIn: 0.12, alphaPow: 2.6, ease: 3.4,
    });
    this.particles.emit('spark', {
      x, y, z: 0.45, dir, spread: 0.8, count: 12, speed: [5, 12],
      color: '#fff0c8', color2: '#ffb04a', intensity: 3.6, scale: 0.9,
    });
    this.particles.emit('dust', {
      x, y: y - 0.5, z: 0.2, count: 6, spread: Math.PI, speed: [1.5, 4],
      color: '#c9b9a4', intensity: 0.45, scale: 0.9,
    });
  }

  onLedgeGrab(e) {
    if (!e) return;
    this.particles.emit('dust', {
      x: e.x || 0, y: e.y || 0, z: 0.15, count: 6, spread: Math.PI, speed: [1, 3.5],
      color: '#cbbba6', intensity: 0.45, scale: 0.7, gravity: 6,
    });
    this.particles.emit('debris', {
      x: e.x || 0, y: e.y || 0, z: 0.15, count: 4, spread: 1.2, dir: -Math.PI / 2,
      speed: [1, 3], color: '#8a7c6d', intensity: 0.8, scale: 0.8,
    });
  }

  onRespawn(e) {
    if (!e) return;
    this._note(e.fighter);
    const x = e.x || 0, y = e.y || 0;
    const col = e.fighter?.char?.design?.trailColor || '#bfe4ff';
    this.beam({
      x, y: y - 1.2, z: 0, height: 11, radius0: 0.5, radius1: 1.25,
      color: col, intensity: 2.0, life: 1.15, fadeIn: 0.08, alphaPow: 2.0,
    });
    this.ring({
      x, y: y + 0.02, z: 0.4, radius: 2.2, r0: 0.9, r1: 0.1, w0: 0.06, w1: 0.24,
      color: col, intensity: 2.4, core: 1.0, life: 0.6, fadeIn: 0.08, alphaPow: 1.8, ease: 1.5,
    });
    this.flash({
      tex: 'glow', x, y: y + 0.8, z: 0.4, size0: 2.4, size1: 0.6,
      color: '#ffffff', intensity: 3.0, life: 0.55, fadeIn: 0.1, alphaPow: 1.8, ease: 1.4,
    });
    this.particles.emit('sparkle', {
      x, y: y + 0.8, z: 0.3, count: 26, spawnRadius: 2.4, inward: true, speed: [2, 5],
      color: col, color2: '#ffffff', intensity: 4.5, scale: 1.2, life: [0.5, 1.1], delayVar: 0.3,
    });
    this.particles.emit('ember', {
      x, y: y - 0.5, z: 0.25, count: 16, speed: [0.6, 2.4], color: col, color2: '#ffffff',
      intensity: 3.0, scale: 0.9, gravity: -2.6, life: [0.7, 1.5], delayVar: 0.4,
    });
  }

  // ================================================================= projectiles

  onProjectileSpawn(e) {
    const p = e?.p;
    if (!p) return;
    const P = pal(p.effect);
    const key = `pj${p.pid}`;
    this.projectiles.set(p.pid, { p, key, t: 0 });
    this.trails.begin(key, {
      color: P.core, color2: P.rim, width: 0.14 + (p.r || 0.25) * 0.35,
      intensity: 1.8, intensityTail: 0.4, core: 1.0,
      pointLife: 0.30, fadeOut: 0.14, taper: 1.1, alpha: 0.9, maxLen: 2.2,
      soft: 2.6, fade: 1.8, fib: 0.6,
    });
    this.flash({
      tex: 'star4', x: p.x, y: p.y, z: 0.45, size0: 0.15, size1: 0.9 + (p.r || 0.25) * 1.4,
      rot: vrng() * TAU, color: P.core, intensity: 3.2,
      life: 0.14, fadeIn: 0.14, alphaPow: 2.6, ease: 3.6,
    });
    this.particles.emit('spark', {
      x: p.x, y: p.y, z: 0.4, dir: Math.atan2(p.vy || 0, p.vx || 1), spread: 0.8,
      count: 8, speed: [3, 9], color: P.core, color2: P.main, intensity: 3.4, scale: 0.8,
    });
  }

  onProjectileEnd(e) {
    const p = e?.p;
    if (!p) return;
    const rec = this.projectiles.get(p.pid);
    if (rec) { this.trails.end(rec.key); this.projectiles.delete(p.pid); }
    if (e.reason === 'oob') return;
    const P = pal(p.effect);
    const big = 0.5 + (p.r || 0.25) * 1.4;
    this.flash({
      tex: 'star6', x: p.x, y: p.y, z: 0.5, size0: big * 0.4, size1: big * 2.4,
      rot: vrng() * TAU, color: P.core, intensity: 3.4,
      life: 0.18, fadeIn: 0.12, alphaPow: 2.4, ease: 3.4,
    });
    this.ring({
      x: p.x, y: p.y, z: 0.45, radius: big * 1.4, r0: 0.1, r1: 0.95, w0: 0.24, w1: 0.05,
      color: P.main, intensity: 2.2, core: 0.9, life: 0.24, fadeIn: 0.07, alphaPow: 2.0,
    });
    this.particles.emit('spark', {
      x: p.x, y: p.y, z: 0.4, count: 16, spread: Math.PI, speed: [4, 12],
      color: P.core, color2: P.main, intensity: 4.0, scale: 1.0,
    });
    if (p.effect === 'fire') {
      this.particles.emit('ember', { x: p.x, y: p.y, z: 0.35, count: 10, color: P.main, color2: P.rim, intensity: 3.0 });
      this.particles.emit('smoke', { x: p.x, y: p.y, z: 0.2, count: 4, color: P.dust, intensity: 0.5, scale: 0.8 });
    } else if (p.effect === 'ice') {
      this.particles.emit('shard', { x: p.x, y: p.y, z: 0.35, count: 12, color: P.core, color2: P.main, intensity: 2.8 });
    } else if (p.effect === 'electric') {
      this.particles.emit('zap', { x: p.x, y: p.y, z: 0.4, count: 8, color: P.main, intensity: 5.0 });
    }
  }

  onReflect(e) {
    const p = e?.p;
    if (!p) return;
    this.flash({
      tex: 'hex', x: p.x, y: p.y, z: 0.5, size0: 0.4, size1: 2.2,
      color: '#a8e0ff', intensity: 3.4, life: 0.24, fadeIn: 0.1, alphaPow: 2.4, ease: 3,
    });
    this.particles.emit('hexlet', { x: p.x, y: p.y, z: 0.45, count: 6, color: '#a8e0ff', intensity: 3.0 });
  }

  // ====================================================================== update

  /**
   * @param {number} dt   seconds since the previous rendered frame
   * @param {number} elapsed  total view time (unused internally; kept for the §6 signature)
   */
  update(dt, elapsed) {
    const d = Math.min(dt || 0, 0.1);
    this.time += d;

    this._updateSwings(d);
    this._updateLaunchStreaks();
    this._updateProjectiles(d);

    const cam = this.camera;
    let w = 0;
    for (let i = 0; i < this.live.length; i++) {
      const o = this.live[i];
      if (o.step(d, cam)) this.live[w++] = o;
      else { o.free(); this.pools[o.kind]?.push(o); }
    }
    this.live.length = w;

    this.trails.update(d);
    this.particles.update(d);
  }

  _updateSwings(dt) {
    if (this.swings.size === 0) return;
    for (const [id, s] of this.swings) {
      const f = s.f;
      if (!f || f.visible === false) { this.trails.end(s.key); this.swings.delete(id); continue; }

      s.t += dt;
      // Prefer the sim's own move clock so hitlag freezes the trail with the fighter.
      const frame = (typeof f.moveFrame === 'number' && f.moveId === s.move) ? f.moveFrame : s.t * 60;
      const span = Math.max(6, s.total * 0.8);
      const u = frame / span;

      if (u >= 1 || (f.moveId !== undefined && f.moveId !== s.move && frame > 2)) {
        this.trails.end(s.key);
        this.swings.delete(id);
        continue;
      }

      let px, py, pz = 0.12;
      if (s.arc) {
        const from = (s.arc.from ?? -30) * DEG;
        const to = (s.arc.to ?? 120) * DEG;
        const r = s.arc.radius ?? 1.05;
        const k = u * u * (3 - 2 * u);
        const a = from + (to - from) * k;
        const face = (f.facing || 1) >= 0 ? 1 : -1;
        px = (f.x || 0) + Math.cos(a) * r * face;
        py = (f.y || 0) + 0.95 + Math.sin(a) * r;
      } else {
        const bp = this.trails.bonePosition(id, s.bone);
        if (!bp) { continue; }
        px = bp.x; py = bp.y; pz = bp.z;
      }
      this.trails.feedPath(s.key, px, py, pz, 0.22);
    }
  }

  /**
   * The streak that chases a launched fighter.  It must read as a soft, tapering, additive
   * smear coloured by whatever element launched them — never a solid cone — so it is kept
   * narrow, short-lived and heavily feathered, with embers shedding along the real path.
   */
  _updateLaunchStreaks() {
    for (const f of this.fighters.values()) {
      if (!f) continue;
      const key = `launch${f.id}`;
      const speed = Math.hypot(f.vx || 0, f.vy || 0);
      const hot = f.visible !== false && (f.hitstun > 0 || f.state === 'tumble') && speed > 4;
      if (hot) {
        const tint = this._tint.get(f.id);
        const head = tint?.main || f.char?.design?.trailColor || '#ffb154';
        const main = tint?.core || '#fff4e0';
        const tail = tint?.rim || head;
        if (!this.launching.has(f.id)) {
          this.launching.add(f.id);
          // saturated element colour in the envelope, white only on the thin centreline —
          // a washed-out white streak reads as untextured geometry, a coloured one reads as fire
          this.trails.begin(key, {
            color: head, color2: tail,
            width: 0.32, alpha: 0.95,
            intensity: 3.4, intensityTail: 1.1, core: 1.4,
            pointLife: 0.45, fadeOut: 0.22, taper: 1.35, maxLen: 2.9,
            soft: 2.8, fade: 2.0, fib: 0.65,
          });
          this._launchT.set(f.id, 0);
          this.trails.afterimage(f.id, { count: 3, interval: 0.03, life: 0.20, color: main, alpha: 0.30 });
        }
        const lx = f.x || 0, ly = (f.y || 0) + 0.85;
        this.trails.feedPath(key, lx, ly, 0, 0.26);

        // shed embers along the actual path — this is what sells the launch in a still frame
        if (this.time >= (this._launchT.get(f.id) || 0)) {
          this._launchT.set(f.id, this.time + 0.028);
          const back = Math.atan2(-(f.vy || 0), -(f.vx || 1));
          const q = clamp01((speed - 5.5) / 26);
          this.particles.emit('ember', {
            x: lx, y: ly, z: 0.18, dir: back, spread: 0.85,
            count: 2 + Math.round(q * 3), speed: [1.2, 4.5 + q * 4],
            color: head, color2: main, intensity: 3.2, scale: 0.8 + q * 0.5,
            life: [0.24, 0.6], gravity: -1.2,
          });
          this.particles.emit('sparkFine', {
            x: lx, y: ly, z: 0.2, dir: back, spread: 0.6,
            count: 2 + Math.round(q * 3), speed: [2, 7 + q * 5],
            color: main, color2: tail, intensity: 3.0, scale: 0.8, life: [0.16, 0.4],
          });
        }
      } else if (this.launching.has(f.id)) {
        this.launching.delete(f.id);
        this._launchT.delete(f.id);
        this.trails.end(key);
      }
    }
  }

  _updateProjectiles(dt) {
    if (this.projectiles.size === 0) return;
    for (const [pid, rec] of this.projectiles) {
      const p = rec.p;
      if (!p || p.dead) { this.trails.end(rec.key); this.projectiles.delete(pid); continue; }
      this.trails.feedPath(rec.key, p.x, p.y, 0.06, 0.2);
      rec.t += dt;
      if (rec.t >= 0.035) {
        rec.t = 0;
        const P = pal(p.effect);
        const preset = p.effect === 'ice' ? 'flake' : p.effect === 'electric' ? 'zap' : 'ember';
        this.particles.emit(preset, {
          x: p.x, y: p.y, z: 0.28, count: 2, speed: [0.5, 2.2],
          color: P.core, color2: P.main, intensity: 3.0, scale: 0.7 + (p.r || 0.25),
          life: [0.18, 0.4],
        });
      }
    }
  }

  // ======================================================================= admin

  /** Kill every live effect (match restart / scenario switch). */
  reset() {
    for (const o of this.live) { o.free(); this.pools[o.kind]?.push(o); }
    this.live.length = 0;
    this.particles.reset();
    this.trails.reset();
    this.swings.clear();
    this.projectiles.clear();
    this.launching.clear();
    this._chargeT.clear();
    this._tint.clear();
    this._launchT.clear();
    this.fighters.clear();
    this.time = 0;
  }

  dispose() {
    for (const u of this._unsub) { try { u(); } catch (err) { /* already gone */ } }
    this._unsub.length = 0;
    this.reset();
    for (const k in this.pools) {
      for (const o of this.pools[k]) {
        this.root.remove(o.mesh);
        o.mat?.dispose?.();
        if (o.geo) o.geo.dispose();
      }
      this.pools[k].length = 0;
    }
    this.trails.dispose();
    this.particles.dispose();
    this.scene?.remove?.(this.root);
  }
}

export default VFX;
