// render/Rig.js — procedural skeleton + auto-skinned character mesh generator.
//
// CONVENTION — matches anim/Clips.js and anim/Animator.js exactly.
//   up      = +Y
//   forward = +X   (the character's nose and toes point along +X in the bind pose)
//   right   = +Z   (the character's own right hand side)
//   The model therefore faces world +X at yaw 0 and -X at yaw PI (no 90deg offset).
//
//   Bone-local axis meanings, which is what clip authors actually need:
//     spine / legs / arms hang along -Y (arms) or +Y (spine); limb bones point down.
//       rot.z  = swing forward / back        (the plane containing +X)
//       rot.x  = splay out to the side       (the plane containing +Z)
//       rot.y  = twist along the bone
//     clavicles point sideways along +/-Z:
//       rot.x  = shoulder up / down
//   The rest pose is a relaxed A-pose: upperArm bones carry rest rotation.x = -/+16deg so the
//   arms hang ~16deg clear of the body. Animator.js reads that rest pose at construction and
//   treats every clip key as a DELTA from it, so an all-zero clip reproduces this A-pose.
//
// Everything is generated in code: no external assets, no textures loaded, no randomness that
// is not seeded from the character id (so a given character always builds identically).

import * as THREE from 'three';

/** Material slot order. Geometry groups are emitted in exactly this order. */
export const SLOTS = ['skin', 'cloth', 'accent', 'metal', 'hair', 'emissive', 'eye'];

/** The model's forward is +X, so yaw is 0 facing right and PI facing left. */
export const FACING_YAW = (facing) => (facing >= 0 ? 0 : -Math.PI);

/** A-pose spread of the upper arms, in degrees, baked into the bind rest rotation. */
export const ARM_SPREAD_DEG = 16;

export const RIG_CONVENTION = Object.freeze({
  up: 'y+', forward: 'x+', right: 'z+',
  yawFacingRight: 0, yawFacingLeft: -Math.PI,
  limbs: { bindAxis: '-y (points down)', swing: 'z (forward/back)', splay: 'x (out to the side)', twist: 'y' },
  spine: { bindAxis: '+y', pitch: 'z (bow/arch)', roll: 'x (side bend)', twist: 'y' },
  clavicle: { bindAxis: '+/-z (sideways)', lift: 'x (shoulder up/down)' },
  rest: {
    // non-zero bind rest rotations, in degrees; every other bone rests at identity
    upperArmR: { x: -ARM_SPREAD_DEG }, upperArmL: { x: ARM_SPREAD_DEG },
    forearmR: { x: -3, z: 5 }, forearmL: { x: 3, z: 5 },
    handR: { z: 3 }, handL: { z: 3 },
  },
});

// ---------------------------------------------------------------------------------------------
// defaults & presets
// ---------------------------------------------------------------------------------------------

const DEFAULT_DESIGN = {
  silhouette: 'lean',
  palette: {
    primary: '#4f7ddb', secondary: '#1b2233', accent: '#ffd166',
    skin: '#c98d63', emissive: '#7fd4ff', metal: '#8c93a3',
  },
  proportions: { headScale: 1, armLen: 1, legLen: 1, shoulderW: 1, torsoDepth: 1 },
  features: { hair: 'short', cape: false, scarf: false, armor: 'light', horns: false, glowMarks: true },
  weapon: null,
};

// Per-silhouette shape multipliers. These are the primary "identifiable as a 30px black shape"
// knob, so they are deliberately extreme — a timid spread here and all four read as the same
// mannequin at gameplay distance, which is exactly the failure mode this table exists to prevent.
const SILHOUETTE = {
  // narrow waist, long sprinter legs, small head: a fast vertical wedge
  lean:  { bulk: 0.84, shoulder: 1.04, leg: 1.10, arm: 1.06, head: 0.95, neck: 1.14, chest: 0.94, hip: 0.86, foot: 1.00 },
  // a WALL. Shoulders nearly as wide as he is tall, no neck, tiny sunken head, slab feet.
  bulk:  { bulk: 1.44, shoulder: 1.46, leg: 0.88, arm: 1.10, head: 1.02, neck: 0.42, chest: 1.34, hip: 1.18, foot: 1.34 },
  // a column: long legs, long neck, narrow shoulders, almost no hip
  tall:  { bulk: 0.86, shoulder: 0.96, leg: 1.22, arm: 1.16, head: 0.84, neck: 1.52, chest: 0.96, hip: 0.82, foot: 0.94 },
  // a mascot: enormous head over a tiny crouched body
  small: { bulk: 1.14, shoulder: 0.82, leg: 0.80, arm: 0.86, head: 1.52, neck: 0.40, chest: 1.06, hip: 1.08, foot: 1.20 },
};

// Bone layout, as fractions of total height H.
const L = {
  hipY: 0.520,          // hips bone (ARCHITECTURE: ~0.52 * height)
  hipJointY: 0.505,
  spineLowY: 0.578,
  spineMidY: 0.640,
  chestY: 0.702,
  clavY: 0.778,
  clavZ: 0.030,
  neckY: 0.812,
  headY: 0.866,
  headCY: 0.930,
  shoulderSpan: 0.110,  // clav origin -> shoulder joint, along X
  upperArm: 0.158,
  forearm: 0.150,
  hand: 0.076,
  thighZ: 0.062,
  thigh: 0.244,
  shin: 0.234,
  footLen: 0.118,
  heel: 0.046,
};

const D2R = Math.PI / 180;

// ---------------------------------------------------------------------------------------------
// tiny helpers
// ---------------------------------------------------------------------------------------------

function hexToColor(hex, fallback) {
  const c = new THREE.Color();
  try {
    if (typeof hex === 'string' && hex.length) { c.set(hex); return c; }
  } catch (e) { /* fall through */ }
  c.set(fallback || '#ffffff');
  return c;
}

function seedFrom(str) {
  let h = 2166136261 >>> 0;
  const s = String(str || 'char');
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h >>> 0;
}
function makeRand(seed) {
  let s = seed >>> 0 || 1;
  return function rand() {
    s ^= s << 13; s >>>= 0; s ^= s >> 17; s ^= s << 5; s >>>= 0;
    return (s >>> 8) / 16777216;
  };
}

const smooth = (t) => t * t * (3 - 2 * t);
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;

/** Evaluate a keyed radius profile: keys = [[t, ra, rb, offA, offB], ...] sorted by t. */
function profile(keys, t) {
  const n = keys.length;
  if (t <= keys[0][0]) return keys[0];
  if (t >= keys[n - 1][0]) return keys[n - 1];
  for (let i = 0; i < n - 1; i++) {
    const k0 = keys[i], k1 = keys[i + 1];
    if (t <= k1[0]) {
      const u = smooth((t - k0[0]) / Math.max(1e-6, k1[0] - k0[0]));
      return [
        t,
        lerp(k0[1], k1[1], u),
        lerp(k0[2], k1[2], u),
        lerp(k0[3] || 0, k1[3] || 0, u),
        lerp(k0[4] || 0, k1[4] || 0, u),
      ];
    }
  }
  return keys[n - 1];
}

// ---------------------------------------------------------------------------------------------
// Mesh builder: accumulates all body parts into one interleaved vertex pool with per-slot
// index arrays. Vertices that share a position share an "ngroup" so normals weld across UV
// seams and skin weights are solved once per unique point.
// ---------------------------------------------------------------------------------------------

class Builder {
  constructor() {
    this.px = []; this.py = []; this.pz = [];
    this.u = []; this.v = [];
    this.ng = [];                 // vertex -> ngroup
    this.ngx = []; this.ngy = []; this.ngz = [];
    this.ngPart = [];             // ngroup -> skin group name
    this.ngAdj = [];              // ngroup -> array of neighbour ngroups
    this.idx = {};                // slot -> index array
    for (const s of SLOTS) this.idx[s] = [];
    // Outline shell membership. The inverted-hull outline may only see CLOSED, full-size body
    // shells: a thin band (belt, bracer, greave, pauldron rim) is barely wider than the limb it
    // wraps, so its expanded hull pops out through the limb and paints a black ring at the
    // shoulder / elbow / hip / knee — which is exactly what made the fighters read as
    // disassembled mannequins. Emitters set `B.outline = false` around those pieces.
    this.outline = true;
    this.outIdx = [];
  }

  ngroup(x, y, z, part) {
    const id = this.ngx.length;
    this.ngx.push(x); this.ngy.push(y); this.ngz.push(z);
    this.ngPart.push(part);
    this.ngAdj.push([]);
    return id;
  }

  vert(x, y, z, u, v, ng) {
    const i = this.px.length;
    this.px.push(x); this.py.push(y); this.pz.push(z);
    this.u.push(u); this.v.push(v);
    this.ng.push(ng);
    return i;
  }

  link(a, b) {
    if (a === b) return;
    const la = this.ngAdj[a];
    if (la.indexOf(b) < 0) la.push(b);
    const lb = this.ngAdj[b];
    if (lb.indexOf(a) < 0) lb.push(a);
  }

  tri(slot, a, b, c) {
    const arr = this.idx[slot] || this.idx.skin;
    arr.push(a, b, c);
    if (this.outline) this.outIdx.push(a, b, c);
    const ga = this.ng[a], gb = this.ng[b], gc = this.ng[c];
    this.link(ga, gb); this.link(gb, gc); this.link(gc, ga);
  }

  quad(slot, a, b, c, d) { this.tri(slot, a, b, c); this.tri(slot, a, c, d); }
}

// ---------------------------------------------------------------------------------------------
// Sweep: loft a variable-radius elliptical profile along a ring path.
// rings: [{ p:[x,y,z], ra, rb, oa, ob }]   ra along e1, rb along e2, oa/ob shift the centre.
// axisU picks e1's world reference direction, so a part's "width" and "depth" axes are explicit
// (chest wider than deep, hands flat, calves swollen at the back, ...).
// ---------------------------------------------------------------------------------------------

const _t = new THREE.Vector3(), _e1 = new THREE.Vector3(), _e2 = new THREE.Vector3(),
  _au = new THREE.Vector3(), _tmp = new THREE.Vector3();

function sweep(B, opts) {
  const {
    slot = 'skin', rings, radial = 16, axisU = [0, 0, 1], uvRect = [0, 0, 1, 1],
    part = 'torso', deform = null, closed = false,
  } = opts;
  const n = rings.length;
  if (n < 2) return;

  const [ux, uy, uw, uh] = uvRect;
  const rows = [];
  _au.set(axisU[0], axisU[1], axisU[2]).normalize();

  // total arc length for a well-proportioned V coordinate
  let total = 0;
  const seg = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const a = rings[i - 1].p, b = rings[i].p;
    const d = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    seg[i] = d; total += d;
  }
  if (total < 1e-6) total = 1;

  // ---- WORLD-SCALE UV -------------------------------------------------------------------
  // 1 uv unit = 1 metre of surface. The old code squeezed every part into its own atlas rect,
  // so a 0.28 m arm and a 1.1 m torso both got 0.25 uv of texture: the same pore map came out
  // as 2 cm craters on the arm and pinpricks on the chest, and a 16-thread weave came out as a
  // 12-square chequerboard across a small fighter's chest. Metres are the only scale under
  // which one detail map can serve every body part at one density.
  //
  // U spans the ring circumference (mean over the part, so a taper shears instead of stepping),
  // V spans arc length along the sweep. Materials pick the tile size via texture.repeat.
  const worldUV = opts.worldUV !== false;
  let circU = 1;
  if (worldUV) {
    let cs = 0;
    for (let i = 0; i < n; i++) cs += Math.PI * (rings[i].ra + rings[i].rb);
    circU = Math.max(1e-4, cs / n);
  }

  let acc = 0;
  for (let i = 0; i < n; i++) {
    acc += seg[i];
    const r = rings[i];
    const p = r.p;
    // tangent (central difference)
    const pa = rings[Math.max(0, i - 1)].p, pb = rings[Math.min(n - 1, i + 1)].p;
    _t.set(pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]);
    if (_t.lengthSq() < 1e-12) _t.set(0, 1, 0);
    _t.normalize();
    // e1 = axisU orthogonalised against t
    _e1.copy(_au).addScaledVector(_t, -_au.dot(_t));
    if (_e1.lengthSq() < 1e-8) {
      _e1.set(_t.y, -_t.x, 0);
      if (_e1.lengthSq() < 1e-8) _e1.set(1, 0, 0);
    }
    _e1.normalize();
    _e2.crossVectors(_t, _e1).normalize();
    _e1.crossVectors(_e2, _t).normalize();

    const ra = r.ra, rb = r.rb, oa = r.oa || 0, ob = r.ob || 0;
    const vcoord = worldUV ? acc : uy + (acc / total) * uh;
    const uSpan = worldUV ? circU : uw;
    const uBase = worldUV ? 0 : ux;
    const row = new Array(radial + 1);
    const grow = new Array(radial);
    for (let j = 0; j < radial; j++) {
      const a = (j / radial) * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      let x = p[0] + _e1.x * (ca * ra + oa) + _e2.x * (sa * rb + ob);
      let y = p[1] + _e1.y * (ca * ra + oa) + _e2.y * (sa * rb + ob);
      let z = p[2] + _e1.z * (ca * ra + oa) + _e2.z * (sa * rb + ob);
      if (deform) { _tmp.set(x, y, z); deform(_tmp, acc / total, a, i); x = _tmp.x; y = _tmp.y; z = _tmp.z; }
      const g = B.ngroup(x, y, z, part);
      grow[j] = g;
      row[j] = B.vert(x, y, z, uBase + (j / radial) * uSpan, vcoord, g);
    }
    // duplicate the seam vertex for a clean UV wrap, sharing the ngroup
    row[radial] = B.vert(B.px[row[0]], B.py[row[0]], B.pz[row[0]], uBase + uSpan, vcoord, grow[0]);
    rows.push(row);
  }

  for (let i = 0; i < n - 1; i++) {
    const r0 = rows[i], r1 = rows[i + 1];
    for (let j = 0; j < radial; j++) {
      B.quad(slot, r0[j], r0[j + 1], r1[j + 1], r1[j]);
    }
  }
  if (closed) {
    const r0 = rows[n - 1], r1 = rows[0];
    for (let j = 0; j < radial; j++) B.quad(slot, r0[j], r0[j + 1], r1[j + 1], r1[j]);
  }
  return rows;
}

/** Append hemispherical cap rings so a swept tube ends in a smooth dome instead of a hole. */
function domeEnd(rings, steps = 3) {
  const n = rings.length;
  const last = rings[n - 1], prev = rings[n - 2];
  const dx = last.p[0] - prev.p[0], dy = last.p[1] - prev.p[1], dz = last.p[2] - prev.p[2];
  const dl = Math.hypot(dx, dy, dz) || 1;
  const tx = dx / dl, ty = dy / dl, tz = dz / dl;
  const r = Math.max(last.ra, last.rb);
  for (let s = 1; s <= steps; s++) {
    const a = (s / steps) * (Math.PI * 0.5);
    const k = Math.cos(a), h = Math.sin(a) * r * 0.92;
    rings.push({
      p: [last.p[0] + tx * h, last.p[1] + ty * h, last.p[2] + tz * h],
      ra: Math.max(last.ra * k, 1e-4), rb: Math.max(last.rb * k, 1e-4),
      oa: last.oa || 0, ob: last.ob || 0,
    });
  }
  return rings;
}

function domeStart(rings, steps = 3) {
  const first = rings[0], next = rings[1];
  const dx = first.p[0] - next.p[0], dy = first.p[1] - next.p[1], dz = first.p[2] - next.p[2];
  const dl = Math.hypot(dx, dy, dz) || 1;
  const tx = dx / dl, ty = dy / dl, tz = dz / dl;
  const r = Math.max(first.ra, first.rb);
  const add = [];
  for (let s = steps; s >= 1; s--) {
    const a = (s / steps) * (Math.PI * 0.5);
    const k = Math.cos(a), h = Math.sin(a) * r * 0.92;
    add.push({
      p: [first.p[0] + tx * h, first.p[1] + ty * h, first.p[2] + tz * h],
      ra: Math.max(first.ra * k, 1e-4), rb: Math.max(first.rb * k, 1e-4),
      oa: first.oa || 0, ob: first.ob || 0,
    });
  }
  rings.unshift(...add);
  return rings;
}

/** Build ring list by sampling a Catmull-Rom spline through joints with a keyed radius profile. */
function limbRings(points, keys, count, bias) {
  const curve = new THREE.CatmullRomCurve3(
    points.map((p) => new THREE.Vector3(p[0], p[1], p[2])), false, 'catmullrom', 0.4,
  );
  const rings = [];
  for (let i = 0; i < count; i++) {
    let t = i / (count - 1);
    if (bias) t = bias(t);
    const p = curve.getPoint(t);
    const k = profile(keys, t);
    rings.push({ p: [p.x, p.y, p.z], ra: k[1], rb: k[2], oa: k[3], ob: k[4] });
  }
  return rings;
}

// ---------------------------------------------------------------------------------------------
// Skin binding: allowed-bone sets per body region. Distance falloff does the rest.
// ---------------------------------------------------------------------------------------------

const GROUP_BONES = {
  torso: {
    hips: 1, spineLow: 1, spineMid: 1, chest: 1, neck: 0.5,
    clavL: 0.55, clavR: 0.55, upperArmL: 0.14, upperArmR: 0.14, thighL: 0.18, thighR: 0.18,
  },
  neck: { chest: 0.55, neck: 1, head: 0.8 },
  head: { neck: 0.45, head: 1 },
  armR: { chest: 0.22, clavR: 0.55, upperArmR: 1, forearmR: 1, handR: 0.9 },
  armL: { chest: 0.22, clavL: 0.55, upperArmL: 1, forearmL: 1, handL: 0.9 },
  handR: { forearmR: 0.8, handR: 1 },
  handL: { forearmL: 0.8, handL: 1 },
  legR: { hips: 0.26, spineLow: 0.09, thighR: 1, shinR: 1, footR: 0.8 },
  legL: { hips: 0.26, spineLow: 0.09, thighL: 1, shinL: 1, footL: 0.8 },
  footR: { shinR: 0.7, footR: 1 },
  footL: { shinL: 0.7, footL: 1 },
  hair: { head: 1, hairA: 1.35, hairB: 1.35 },
  cape: { chest: 0.7, spineMid: 0.35, clavL: 0.2, clavR: 0.2, capeA: 1.5, capeB: 1.6 },
  scarf: { neck: 0.8, chest: 0.35, head: 0.15, scarfA: 1.5, scarfB: 1.6 },
  tail: { hips: 0.55, spineLow: 0.12, tail: 1.6, tailB: 1.7 },
};

// ---------------------------------------------------------------------------------------------
// buildRig
// ---------------------------------------------------------------------------------------------

/**
 * @param {object} charDef  character definition (ARCHITECTURE §3). May be partial or null.
 * @param {object} [materialSet] { skin, cloth, accent, metal, hair, emissive, eye } — optional;
 *        a decent procedural PBR fallback set is generated when absent.
 * @returns {{root:THREE.Group, bones:Object, skeleton:THREE.Skeleton, meshes:THREE.SkinnedMesh[],
 *           slots:string[], materials:object, stats:object, chains:Array, props:object}}
 */
export function buildRig(charDef, materialSet) {
  const def = charDef || {};
  const design = mergeDesign(def.design);
  const stats = def.stats || {};
  const H = Math.max(0.8, stats.height || 1.68);
  const sil = SILHOUETTE[design.silhouette] || SILHOUETTE.lean;
  const pr = design.proportions;
  const rand = makeRand(seedFrom(def.id || design.silhouette));

  const P = {
    H,
    bulk: sil.bulk * (pr.torsoDepth ? lerp(1, pr.torsoDepth, 0.45) : 1),
    // limbs take only part of the bulk: a limb whose radius approaches its bone length has no
    // room left for a joint and any skin will pinch there.
    limb: 1,
    depth: sil.bulk * (pr.torsoDepth || 1),
    // shoulderW is a silhouette intent, not a literal multiplier: taken raw, Titan's 1.58 x the
    // preset's 1.46 gives a torso wider than he is tall. Half the excess reads as "a wall"; all
    // of it reads as a bug.
    shoulder: 1 + (sil.shoulder * (pr.shoulderW || 1) - 1) * 0.46,
    arm: sil.arm * (pr.armLen || 1),
    leg: sil.leg * (pr.legLen || 1),
    head: sil.head * (pr.headScale || 1),
    neck: sil.neck,
    chest: sil.chest,
    hip: sil.hip,
    foot: sil.foot,
  };
  P.limb = 1 + (P.bulk - 1) * 0.42;

  // ---- optional shape hints straight off design.features ------------------------------------
  // Every one of these is optional and defaults to "do nothing", so a character definition that
  // has never heard of them builds exactly as before.
  const F = design.features;
  const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
  P.hunch = clamp(num(F.hunch, 0), 0, 1);              // head sunk forward between the shoulders
  P.footW = num(F.footWidth, 1);                        // slab feet
  P.pauldron = num(F.pauldronScale, F.armor === 'heavy' ? 1.2 : 1.0);
  P.asym = (F.asymShoulder === 'R' || F.asymShoulder === 'L') ? F.asymShoulder : null;
  P.earKind = F.ears || null;
  P.earLen = num(F.earLength, 1.2);
  P.earSweep = num(F.earSweep, -22);
  P.tailKind = F.tail || null;
  P.tailLen = num(F.tailLength, 1.2);
  P.tailAngle = num(F.tailAngle, 40);
  P.tailSegs = clamp(Math.round(num(F.tailSegments, 4)), 2, 6);
  P.backSpikes = clamp(Math.round(num(F.backSpikes, 0)), 0, 8);
  P.hornSpread = num(F.hornSpread, 1);
  P.hornLength = num(F.hornLength, 1);
  P.mask = !!F.mask;
  P.hood = !!F.hood;
  P.neckPlate = !!F.neckPlate;
  P.scarfLen = num(F.scarfLength, 1);
  P.hairSweep = num(F.hairSweep, 1);
  // a heavy build wears a short tattered half-cape; everyone else gets the full floor-length one
  P.capeShort = (design.silhouette === 'bulk') || F.armor === 'heavy';

  // ---- joint layout (rig space, root at the feet) -------------------------------------------
  const J = layout(P);
  P.S = J.S;    // art unit — all mesh radii are fractions of this, so proportions stay coherent

  // ---- bones ---------------------------------------------------------------------------------
  const { root, bones, boneList, chains } = buildSkeleton(P, J, design);
  const group = new THREE.Group();
  group.name = `rig_${def.id || 'char'}`;
  group.add(root);
  group.updateMatrixWorld(true);

  // bind-space world positions for every bone
  const bindPos = {};
  for (const b of boneList) {
    const v = new THREE.Vector3();
    b.getWorldPosition(v);
    bindPos[b.name] = v;
  }

  // The arm geometry follows the actual bind chain rather than a duplicated analytic copy of
  // it, so the mesh can never drift out of the skeleton when the rest rotations are tuned.
  J.arm = {};
  for (const S of ['R', 'L']) {
    const sh = bindPos[`upperArm${S}`], el = bindPos[`forearm${S}`], wr = bindPos[`hand${S}`];
    const pr = bindPos[`prop${S}`];
    const dir = new THREE.Vector3().subVectors(pr, wr);
    if (dir.lengthSq() < 1e-9) dir.set(0, -1, 0);
    dir.normalize();
    J.arm[S] = {
      sh, el, wr,
      tip: new THREE.Vector3().copy(wr).addScaledVector(dir, J.handLen),
      dir,
    };
  }

  // ---- geometry ------------------------------------------------------------------------------
  const B = new Builder();
  buildTorso(B, P, J);
  buildNeck(B, P, J);
  buildHead(B, P, J, design);
  for (const side of [1, -1]) {
    buildArm(B, P, J, side);
    buildLeg(B, P, J, side);
    buildFoot(B, P, J, side);
  }
  buildFeatures(B, P, J, design, rand);
  buildArmor(B, P, J, design);

  // ---- normals, ambient occlusion, vertex colour ---------------------------------------------
  const nrm = computeNormals(B);
  const col = shadeVertices(B, nrm, P);

  // ---- auto skin -----------------------------------------------------------------------------
  const segs = boneSegments(bones, bindPos, P);
  const { skinIndex, skinWeight } = autoSkin(B, segs, boneList);

  // ---- assemble geometry ---------------------------------------------------------------------
  const geo = assemble(B, nrm, col, skinIndex, skinWeight);
  // A second index buffer over the SAME vertex attributes holding only the closed, full-size
  // body shells. render/CharacterModel.js grows its inverted-hull outline off this, so the
  // outline sees one silhouette instead of every bracer, belt and eyelid in the model.
  const outlineGeo = outlineGeometry(geo, B.outIdx);

  const materials = resolveMaterials(materialSet, design);
  const matArray = SLOTS.map((s) => materials[s]);

  const mesh = new THREE.SkinnedMesh(geo, matArray);
  mesh.name = `body_${def.id || 'char'}`;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.matrixAutoUpdate = true;
  group.add(mesh);
  group.updateMatrixWorld(true);

  const skeleton = new THREE.Skeleton(boneList);
  mesh.bind(skeleton, mesh.matrixWorld.clone());

  // generous bounding sphere: skinned poses reach well past the bind pose
  geo.computeBoundingSphere();
  if (geo.boundingSphere) {
    geo.boundingSphere.center.set(0, H * 0.55, 0);
    geo.boundingSphere.radius = H * 1.15;
  }
  geo.computeBoundingBox();

  // ---- props / weapons -------------------------------------------------------------------------
  const props = buildWeapon(design, bones, P, materials);

  const stats2 = {
    vertices: B.px.length,
    triangles: SLOTS.reduce((a, s) => a + B.idx[s].length / 3, 0),
    bones: boneList.length,
  };

  if (outlineGeo) {
    outlineGeo.boundingSphere = geo.boundingSphere ? geo.boundingSphere.clone() : null;
    outlineGeo.boundingBox = geo.boundingBox ? geo.boundingBox.clone() : null;
  }

  return {
    root: group,
    bones,
    boneList,
    skeleton,
    meshes: [mesh],
    outlineGeometry: outlineGeo,
    slots: SLOTS.slice(),
    materials,
    chains,
    props,
    design,
    height: H,
    stats: stats2,
  };
}

/**
 * Index-only view of the body geometry containing the outline-eligible triangles.
 * Attributes are SHARED with the source geometry: one upload, one skinning cost, no copy.
 */
function outlineGeometry(geo, outIdx) {
  if (!outIdx || !outIdx.length) return null;
  const g = new THREE.BufferGeometry();
  for (const name of ['position', 'normal', 'uv', 'color', 'skinIndex', 'skinWeight']) {
    const a = geo.getAttribute(name);
    if (a) g.setAttribute(name, a);
  }
  const nV = geo.getAttribute('position').count;
  const arr = nV > 65535 ? new Uint32Array(outIdx) : new Uint16Array(outIdx);
  g.setIndex(new THREE.BufferAttribute(arr, 1));
  g.addGroup(0, arr.length, 0);
  return g;
}

function mergeDesign(d) {
  const src = d || {};
  return {
    silhouette: src.silhouette || DEFAULT_DESIGN.silhouette,
    palette: { ...DEFAULT_DESIGN.palette, ...(src.palette || {}) },
    proportions: { ...DEFAULT_DESIGN.proportions, ...(src.proportions || {}) },
    features: { ...DEFAULT_DESIGN.features, ...(src.features || {}) },
    weapon: src.weapon || null,
    trailColor: src.trailColor || (src.palette && src.palette.emissive) || DEFAULT_DESIGN.palette.emissive,
    clips: src.clips || null,
  };
}

// ---------------------------------------------------------------------------------------------
// joint layout
// ---------------------------------------------------------------------------------------------

function layout(P) {
  const H = P.H;              // nominal total height; rescaled to exactly this at the end
  const legK = P.leg, armK = P.arm;

  // legs are laid out from the ground up so the feet always land on y=0 for any leg length
  const ankleY = (L.hipJointY - L.thigh - L.shin) * H;
  const thighLen = L.thigh * H * legK;
  const shinLen = L.shin * H * legK;
  const kneeY = ankleY + shinLen;
  const hipJointY = kneeY + thighLen;

  const hipY = hipJointY + 0.015 * H;
  const torsoScale = lerp(1, 1 / Math.max(0.5, legK), 0.35);
  const spineLowY = hipY + (L.spineLowY - L.hipY) * H * torsoScale;
  const spineMidY = spineLowY + (L.spineMidY - L.spineLowY) * H * torsoScale;
  const chestY = spineMidY + (L.chestY - L.spineMidY) * H * torsoScale;
  const clavY = chestY + (L.clavY - L.chestY) * H * torsoScale;
  const neckY = chestY + (L.neckY - L.chestY) * H * torsoScale;
  const headY = neckY + (L.headY - L.neckY) * H * P.neck;
  const headCY = headY + (L.headCY - L.headY) * H * P.head;

  const clavZ = L.clavZ * H;
  // the shoulder joint must sit outside the torso shell or the deltoid buries itself in the
  // chest and the whole arm deforms from inside the body (a real problem on bulky builds)
  const torsoShelf = 0.126 * H * P.bulk * P.shoulder;
  const shoulderZ = Math.max(clavZ + L.shoulderSpan * H * P.shoulder, torsoShelf * 0.94);
  const upperArm = L.upperArm * H * armK;
  const forearm = L.forearm * H * armK;
  const handLen = L.hand * H * armK;

  // `hunch` sinks the head forward and down between the shoulders — the single strongest cue
  // that a character is heavy. It is a pure translation of the neck/head, so nothing distorts.
  const hunch = P.hunch || 0;
  const neckX = hunch * 0.030 * H;
  const headX = hunch * 0.072 * H;
  const sink = hunch * 0.018 * H;

  const J = {
    H,
    neckX, headX,
    hipY, hipJointY, spineLowY, spineMidY, chestY, clavY,
    neckY: neckY - sink * 0.45, headY: headY - sink, headCY: headCY - sink,
    thighZ: L.thighZ * H * P.hip,
    kneeY, ankleY, thighLen, shinLen,
    footLen: L.footLen * H * P.foot, heel: L.heel * H * P.foot,
    clavZ, shoulderZ, upperArm, forearm, handLen,
    headR: 0.081 * H * P.head,
  };

  // Normalise: whatever the proportion knobs did, the top of the skull lands exactly at
  // stats.height so the art matches the simulation hurtbox. Hair/horns may exceed it (they
  // should — that is silhouette). Everything scales uniformly, so nothing distorts.
  const top = J.headCY + J.headR * 1.16;
  const k = H / Math.max(1e-4, top);
  if (Math.abs(k - 1) > 1e-6) {
    for (const key in J) {
      if (key === 'H') continue;
      J[key] *= k;
    }
  }
  J.k = k;
  J.S = H * k;      // art unit: every radius in the mesh builders is a fraction of this
  return J;
}

// ---------------------------------------------------------------------------------------------
// skeleton
// ---------------------------------------------------------------------------------------------

function bone(name, x, y, z, list) {
  const b = new THREE.Bone();
  b.name = name;
  b.position.set(x, y, z);
  list.push(b);
  return b;
}

function buildSkeleton(P, J, design) {
  const list = [];
  const bones = {};
  const add = (name, parent, x, y, z, rot) => {
    const b = bone(name, x, y, z, list);
    if (rot) b.rotation.set(rot[0] * D2R, rot[1] * D2R, rot[2] * D2R);
    b.userData.restPos = b.position.clone();
    b.userData.restQuat = b.quaternion.clone();
    bones[name] = b;
    if (parent) parent.add(b);
    return b;
  };

  const root = add('root', null, 0, 0, 0);
  const hips = add('hips', root, 0, J.hipY, 0);
  const spineLow = add('spineLow', hips, 0, J.spineLowY - J.hipY, 0);
  const spineMid = add('spineMid', spineLow, 0, J.spineMidY - J.spineLowY, 0);
  const chest = add('chest', spineMid, 0, J.chestY - J.spineMidY, 0);
  const neck = add('neck', chest, J.neckX, J.neckY - J.chestY, 0);
  add('head', neck, J.headX - J.neckX, J.headY - J.neckY, 0);

  // arms: clavicle points sideways along +/-Z, the arm chain hangs down along -Y and the
  // A-pose spread comes from the upper arm's rest rotation about X.
  for (const side of [1, -1]) {
    const S = side > 0 ? 'R' : 'L';
    const s = side;
    const A = ARM_SPREAD_DEG;
    const clav = add(`clav${S}`, chest, 0, J.clavY - J.chestY, s * J.clavZ);
    const ua = add(`upperArm${S}`, clav, 0, 0, s * (J.shoulderZ - J.clavZ), [-s * A, 0, 0]);
    const fa = add(`forearm${S}`, ua, 0, -J.upperArm, 0, [-s * 3, 0, 5]);
    const hand = add(`hand${S}`, fa, 0, -J.forearm, 0, [0, 0, 3]);
    add(`prop${S}`, hand, 0, -J.handLen * 0.55, 0);
  }

  // legs: bind straight down
  for (const side of [1, -1]) {
    const S = side > 0 ? 'R' : 'L';
    const s = side;
    const thigh = add(`thigh${S}`, hips, 0, J.hipJointY - J.hipY, s * J.thighZ);
    const shin = add(`shin${S}`, thigh, 0, -J.thighLen, 0);
    add(`foot${S}`, shin, 0, -J.shinLen, 0);
  }

  // ---- feature bones + secondary-motion chains ------------------------------------------------
  const chains = [];
  const f = design.features;

  const makeChain = (name, a, b, tipVec, tune) => {
    const axisA = b.position.clone();
    const lenA = axisA.length() || 1e-4;
    axisA.multiplyScalar(1 / lenA);
    const axisB = tipVec.clone();
    const lenB = axisB.length() || 1e-4;
    axisB.multiplyScalar(1 / lenB);
    chains.push({
      name, bones: [a, b], lengths: [lenA, lenB],
      axes: [axisA, axisB], tip: tipVec.clone(), ...tune,
    });
  };

  // feature chains trail BEHIND the character, i.e. toward -X
  if (f.hair && f.hair !== 'none' && f.hair !== 'bald' && f.hair !== 'helm') {
    const long = f.hair === 'long' || f.hair === 'ponytail';
    const head = bones.head;
    const l1 = long ? J.headR * 1.45 : J.headR * 0.80;
    const l2 = long ? J.headR * 1.55 : J.headR * 0.74;
    const dirY = long ? -0.75 : 0.34;
    const dirX = long ? -0.66 : -0.94;
    const nA = Math.hypot(dirY, dirX);
    const a = add('hairA', head,
      -J.headR * 0.50 + (dirX / nA) * l1 * 0.30,
      (J.headCY - J.headY) * 0.85 + (dirY / nA) * l1 * 0.30, 0);
    const b = add('hairB', a, (dirX / nA) * l1, (dirY / nA) * l1, 0);
    makeChain('hair', a, b, new THREE.Vector3((dirX / nA) * l2, (dirY / nA) * l2, 0), {
      stiff: long ? 0.16 : 0.42, damp: long ? 0.90 : 0.80,
      gravity: long ? -13 : -3.5, maxAngle: long ? 1.15 : 0.50,
    });
  }

  if (f.scarf) {
    const nk = bones.neck;
    const l1 = J.S * 0.13 * P.scarfLen, l2 = J.S * 0.15 * P.scarfLen;
    const a = add('scarfA', nk, -J.S * 0.048, 0.012 * J.S, 0);
    const b = add('scarfB', a, -l1 * 0.89, -l1 * 0.45, 0);
    makeChain('scarf', a, b, new THREE.Vector3(-l2 * 0.91, -l2 * 0.42, 0), {
      stiff: 0.13, damp: 0.905, gravity: -11, maxAngle: 1.3,
    });
  }

  if (P.tailKind) {
    const H = P.S;
    const a0 = P.tailAngle * D2R;
    const total = 0.52 * H * P.tailLen;
    const dx = -Math.cos(a0), dy = Math.sin(a0);
    const l1 = total * 0.46, l2 = total * 0.54;
    const a = add('tail', hips, -0.070 * H * P.depth - 0.020 * H, 0.010 * H, 0);
    const b = add('tailB', a, dx * l1, dy * l1, 0);
    makeChain('tail', a, b, new THREE.Vector3(dx * l2, dy * l2, 0), {
      stiff: 0.17, damp: 0.90, gravity: -6, maxAngle: 0.85,
    });
  }

  if (f.cape) {
    const ch = bones.chest;
    const l1 = J.S * (P.capeShort ? 0.15 : 0.30), l2 = J.S * (P.capeShort ? 0.19 : 0.36);
    const a = add('capeA', ch, -J.S * 0.055, J.clavY - J.chestY, 0);
    const b = add('capeB', a, -J.S * 0.012, -l1, 0);
    makeChain('cape', a, b, new THREE.Vector3(-J.S * 0.015, -l2, 0), {
      stiff: 0.10, damp: 0.915, gravity: -12, maxAngle: 1.05,
    });
  }

  return { root, bones, boneList: list, chains };
}

// ---------------------------------------------------------------------------------------------
// body parts
// ---------------------------------------------------------------------------------------------

function buildTorso(B, P, J) {
  const H = P.S, k = P.bulk, d = P.depth, ch = P.chest, hip = P.hip;
  // spline runs up the body; small -X offsets push mass toward the back (forward is +X)
  const pts = [
    [-0.010 * H, J.hipJointY - 0.055 * H, 0],
    [-0.006 * H, J.hipY, 0],
    [0.004 * H, J.spineLowY, 0],
    [0.002 * H, J.spineMidY, 0],
    [-0.004 * H, J.chestY, 0],
    [-0.006 * H, J.clavY + 0.010 * H, 0],
    [-0.004 * H, J.neckY + 0.004 * H, 0],
  ];
  // t=0 pelvis bottom -> t=1 neck base
  // ra = half-width across the body (Z), rb = depth front-to-back (X): the chest is wider than
  // it is deep, which is most of what makes a torso read as a torso.
  const keys = [
    [0.00, 0.086 * H * k * hip, 0.066 * H * d * hip, 0, -0.004 * H],
    [0.10, 0.103 * H * k * hip, 0.079 * H * d * hip, 0, -0.008 * H],
    [0.22, 0.106 * H * k * hip, 0.080 * H * d * hip, 0, -0.006 * H],
    [0.38, 0.091 * H * k, 0.064 * H * d, 0, 0],
    [0.50, 0.087 * H * k, 0.060 * H * d, 0, 0.002 * H],
    [0.62, 0.099 * H * k * ch, 0.070 * H * d * ch, 0, 0.004 * H],
    [0.74, 0.114 * H * k * ch, 0.079 * H * d * ch, 0, 0.006 * H],
    [0.86, 0.126 * H * k * P.shoulder, 0.079 * H * d, 0, 0.002 * H],
    [0.94, 0.112 * H * k * P.shoulder, 0.071 * H * d, 0, -0.002 * H],
    [1.00, 0.070 * H * k, 0.063 * H * d, 0, -0.004 * H],
  ];
  const rings = limbRings(pts, keys, 20);
  domeStart(rings, 3);
  sweep(B, {
    slot: 'cloth', rings, radial: 26, axisU: [0, 0, 1],
    uvRect: [0.0, 0.5, 0.5, 0.5], part: 'torso',
    // trapezius shelf: lifts the top rings toward the sides so the neck sits in muscle
    deform: (v, t, a) => {
      if (t > 0.70) {
        const w = smooth(clamp((t - 0.70) / 0.30, 0, 1));
        v.y += w * 0.014 * H * Math.max(0, Math.abs(Math.cos(a)) - 0.35);
      }
    },
  });
}

function buildNeck(B, P, J) {
  const H = P.S, k = P.bulk;
  const r = 0.043 * H * k * lerp(1.15, 0.85, clamp(P.neck - 0.7, 0, 1))
    * (1 + (1 - clamp(P.neck, 0.3, 1.6)) * 0.55);     // no neck => thick trunk of muscle
  const pts = [
    [-0.004 * H, J.neckY - 0.020 * H, 0],
    [J.neckX * 0.6, lerp(J.neckY, J.headY, 0.5), 0],
    [J.headX + 0.002 * H, J.headY + 0.014 * H, 0],
  ];
  const keys = [
    [0.0, r * 1.22, r * 1.18, 0, 0],
    [0.5, r * 0.96, r * 1.00, 0, 0],
    [1.0, r * 0.92, r * 0.96, 0, 0],
  ];
  const rings = limbRings(pts, keys, 6);
  sweep(B, { slot: 'skin', rings, radial: 14, axisU: [0, 0, 1], uvRect: [0.75, 0.94, 0.25, 0.06], part: 'neck' });
}

/**
 * The head sculpt, as a pure function of the lat/long parameters.
 *
 * Extracted so that FACE FEATURES CAN BE PLACED AGAINST THE ACTUAL SURFACE instead of guessed
 * fractions of R. Every face part in round 1 (and in this round's first attempt) was authored at
 * 0.58–0.86 R while the sculpted skull reaches 0.90–0.98 R across the whole face — brow ridge
 * +0.11, chin +0.14, nose +0.085 — so the eyes, brows, mouth and the entire masked faceplate
 * were buried inside the head and the fighters shipped with blank egg faces. Solve, don't guess.
 *
 * @returns {number[]} `[x, y, z]` in rig space.
 */
function sculptHead(phi, th, cx, cy, R, jawW) {
  const sp = Math.sin(phi), cp = Math.cos(phi);
  // lat = across the head (+Z is the character's right), fwd = +X is the face
  let lat = sp * Math.cos(th);
  let fwd = sp * Math.sin(th);
  let y = cp;

  // base ovoid
  lat *= 0.92; y *= 1.14; fwd *= 1.00;

  const front = clamp(fwd, 0, 1);         // 1 at the face
  const back = clamp(-fwd, 0, 1);
  const up = y;

  // cranium: broaden and push the occiput back
  if (up > 0.05) {
    const w = smooth(clamp((up - 0.05) / 0.9, 0, 1));
    lat *= 1 + 0.06 * w;
    fwd -= back * 0.10 * w;
    y *= 1 + 0.02 * w;
  }
  // jaw: taper the width, square the bottom, bring the chin forward
  if (up < -0.05) {
    const w = smooth(clamp((-up - 0.05) / 0.85, 0, 1));
    lat *= lerp(1, jawW, w);
    fwd *= lerp(1, 0.86, w * 0.7);
    fwd += front * 0.14 * w;                   // chin forward (+X)
    y = lerp(y, Math.max(y, -0.90), w * 0.55); // flatten under the jaw
  }
  // brow ridge
  const browBand = Math.exp(-Math.pow((up - 0.16) / 0.13, 2));
  fwd += front * browBand * 0.11;
  y += front * browBand * 0.012;
  // eye sockets
  const ex = Math.abs(Math.abs(lat) - 0.36), ey = up - 0.03;
  const socket = Math.exp(-(ex * ex) / 0.030 - (ey * ey) / 0.014) * front;
  fwd -= socket * 0.075;
  // cheekbone
  const cxr = Math.abs(Math.abs(lat) - 0.40), cyr = up + 0.13;
  const cheek = Math.exp(-(cxr * cxr) / 0.045 - (cyr * cyr) / 0.020) * clamp(front + 0.35, 0, 1);
  lat += Math.sign(lat || 1) * cheek * 0.055;
  fwd += cheek * 0.030;
  // nose bridge + tip
  const nb = Math.exp(-(lat * lat) / 0.010 - Math.pow((up - 0.02) / 0.18, 2)) * front;
  fwd += nb * 0.085;
  // temples pinch
  const temple = Math.exp(-Math.pow((up - 0.30) / 0.16, 2)) * Math.exp(-Math.pow((Math.abs(lat) - 0.55) / 0.22, 2));
  lat *= 1 - temple * 0.07;

  return [cx + fwd * R, cy + y * R, lat * R];
}

/**
 * Invert the base ovoid: given a desired height and lateral offset (both in units of R, i.e. the
 * same space `sculptHead`'s `up`/`lat` live in), return the lat/long parameters that land there.
 * Always picks the FRONT solution (sin(th) > 0), which is the only half a face lives on.
 */
function faceUV(up, lat) {
  const cp = clamp(up / 1.14, -0.9995, 0.9995);
  const phi = Math.acos(cp);
  const sp = Math.max(1e-4, Math.sin(phi));
  const th = Math.acos(clamp(lat / (0.92 * sp), -1, 1));   // 0..PI  =>  fwd = sin(th) >= 0
  return [phi, th];
}

/**
 * Sculpted head: cranium + brow ridge + cheekbones + jaw + chin, built from a lat/long grid and
 * shaped by explicit anatomical deformers. Never a bare sphere.
 */
function buildHead(B, P, J, design) {
  const H = P.S;
  const R = J.headR;
  const cy = J.headCY, cx = J.headX + 0.004 * H;
  const wSeg = 30, hSeg = 24;
  const heavy = design.features.armor === 'heavy';
  const jawW = heavy ? 0.90 : 0.74;
  /** Point on the sculpted skull at (height, lateral) in R units, pushed `out` R along +X. */
  const face = (up, lat, out = 0) => {
    const [phi, th] = faceUV(up, lat);
    const p = sculptHead(phi, th, cx, cy, R, jawW);
    p[0] += out * R;
    return p;
  };

  const rows = [];
  // world-scale UV: 1 unit = 1 metre of skull surface (see `sweep`)
  const headU = Math.PI * 2 * R * 0.92, headV = Math.PI * R * 1.14;
  for (let i = 0; i <= hSeg; i++) {
    const phi = (i / hSeg) * Math.PI;          // 0 = top
    const row = new Array(wSeg + 1);
    const grow = new Array(wSeg);
    for (let j = 0; j < wSeg; j++) {
      const th = (j / wSeg) * Math.PI * 2;
      const [px, py, pz] = sculptHead(phi, th, cx, cy, R, jawW);
      const g = B.ngroup(px, py, pz, 'head');
      grow[j] = g;
      row[j] = B.vert(px, py, pz, (j / wSeg) * headU, (1 - i / hSeg) * headV, g);
    }
    row[wSeg] = B.vert(B.px[row[0]], B.py[row[0]], B.pz[row[0]], headU, (1 - i / hSeg) * headV, grow[0]);
    rows.push(row);
  }
  // lat/long parameterisation winds clockwise seen from outside, so emit a,d,c,b
  for (let i = 0; i < hSeg; i++) {
    for (let j = 0; j < wSeg; j++) {
      const a = rows[i][j], b = rows[i][j + 1], c = rows[i + 1][j + 1], d = rows[i + 1][j];
      if (i === 0) B.tri('skin', a, d, c);
      else if (i === hSeg - 1) B.tri('skin', a, c, b);
      else B.quad('skin', a, d, c, b);
    }
  }

  // ---- face ---------------------------------------------------------------------------------
  // A face has to survive being 14 px tall. What survives is VALUE, not detail: a dark band
  // across the eyes, a bright sclera inside it, and a hot iris. Everything else is showcase
  // dressing. `features.mask` swaps the whole lot for a faceplate with glowing eye slits.
  //
  // NOTHING in this block joins the outline hull. Every piece here is a small shell sitting a
  // couple of millimetres proud of the skull; expanding it by the outline width would bury the
  // whole face in black.
  const outlineWas = B.outline;
  B.outline = false;

  if (P.mask) {
    buildFacePlate(B, P, J, cx, cy, R, jawW);
    B.outline = outlineWas;
    if (!P.earKind) buildEars(B, cx, cy, R);
    return;
  }

  // Every feature below is solved against the sculpted surface via `face(up, lat, out)` and then
  // pushed `out` clear of it, so it is proud of the skin on every silhouette — a bulk build's
  // wide jaw and a small build's giant cranium included.
  const eyeUp = 0.045, eyeLat = 0.345;
  const eyeSurf = face(eyeUp, eyeLat, 0);              // the skin the eye has to clear
  const eyeR = [0.170 * R, 0.200 * R, 0.250 * R];
  const eyeX = eyeSurf[0] - eyeR[0] * 0.62;           // eyeball centre: cornea stands ~0.06 R out
  const eyeY = eyeSurf[1], eyeZ = Math.abs(eyeSurf[2]);
  for (const s of [1, -1]) {
    // 1. eye socket rim — a dark ellipsoid a touch larger than the eyeball and set slightly
    //    back, so all that shows is a hard liner ring framing the sclera. Near-black on every
    //    palette (the `hair` slot), which is what actually survives downsampling.
    blob(B, 'hair', 'head', [eyeX - 0.085 * R, eyeY, s * eyeZ],
      [eyeR[0] * 1.08, eyeR[1] * 1.16, eyeR[2] * 1.16], 12, 9);

    // 2. eyeball: sclera + iris + pupil straight off the iris map, front-projected so the pupil
    //    lands dead centre on the cornea. Both sides are built — no more one-eyed fighters.
    eyeball(B, [eyeX, eyeY, s * eyeZ], eyeR, s, 14, 11);

    // 3. upper lid — a heavy angled wedge over the top third of the eye. This is the whole
    //    expression: without it a bare sphere reads as a googly eye.
    const lidPts = [
      face(eyeUp + 0.20, s * (eyeLat - 0.20), 0.055),
      face(eyeUp + 0.23, s * eyeLat, 0.075),
      face(eyeUp + 0.16, s * (eyeLat + 0.21), 0.055),
    ];
    const lidKeys = [
      [0.0, 0.026 * R, 0.032 * R, 0, 0],
      [0.5, 0.058 * R, 0.064 * R, 0, 0],
      [1.0, 0.022 * R, 0.028 * R, 0, 0],
    ];
    const lr = limbRings(lidPts, lidKeys, 7);
    domeStart(lr, 2); domeEnd(lr, 2);
    sweep(B, { slot: 'hair', rings: lr, radial: 8, axisU: [1, 0, 0], part: 'head' });

    // 4. brow ridge above the lid, raked down toward the nose — the anger line
    const browPts = [
      face(0.24, s * (eyeLat - 0.24), 0.045),
      face(0.31, s * eyeLat, 0.065),
      face(0.36, s * (eyeLat + 0.24), 0.045),
    ];
    const browKeys = [
      [0.0, 0.030 * R, 0.040 * R, 0, 0],
      [0.5, 0.062 * R, 0.074 * R, 0, 0],
      [1.0, 0.026 * R, 0.036 * R, 0, 0],
    ];
    const br = limbRings(browPts, browKeys, 6);
    domeStart(br, 2); domeEnd(br, 2);
    sweep(B, { slot: 'hair', rings: br, radial: 8, axisU: [1, 0, 0], part: 'head' });
  }

  // mouth: a wide dark line with a shadowed corner at each end. Wider and further forward than
  // it was — a 0.22 R slot on a 14 px face is a sub-pixel scratch — and, critically, solved
  // against the chin rather than authored at 0.66 R where the jaw had long since overtaken it.
  const mPts = [face(-0.38, -0.30, 0.030), face(-0.43, 0, 0.045), face(-0.38, 0.30, 0.030)];
  const mKeys = [
    [0, 0.016 * R, 0.024 * R, 0, 0],
    [0.5, 0.030 * R, 0.046 * R, 0, 0],
    [1, 0.016 * R, 0.024 * R, 0, 0],
  ];
  const mr = limbRings(mPts, mKeys, 6);
  domeStart(mr, 2); domeEnd(mr, 2);
  sweep(B, { slot: 'hair', rings: mr, radial: 8, axisU: [1, 0, 0], part: 'head' });

  B.outline = outlineWas;

  // human ears — suppressed on anything that carries a big animal ear instead
  if (!P.earKind) buildEars(B, cx, cy, R);
}

/** Human ears. Part of the head silhouette, so they DO join the outline hull. */
function buildEars(B, cx, cy, R) {
  for (const s of [1, -1]) {
    blob(B, 'skin', 'head', [cx - 0.10 * R, cy - 0.02 * R, s * 0.86 * R],
      [0.13 * R, 0.20 * R, 0.09 * R], 8, 7);
  }
}

/**
 * A masked face: a hard plate standing clear of the skull with two angled glowing eye slits.
 *
 * The plate used to sit at 0.80–0.86 R, i.e. INSIDE both the skull's brow (0.85 R) and the hood
 * (1.06 R) — which is why the masked fighter shipped as a featureless cream egg. It now stands
 * at 1.02–1.10 R, in front of everything, and the hood is cut back off the face (see
 * `buildFeatures`).
 */
function buildFacePlate(B, P, J, cx, cy, R, jawW) {
  // THE NUMBER THAT MATTERS: the sculpted skull reaches x ≈ 0.95–0.98 R across the whole face
  // (base ovoid 0.91 + brow ridge 0.11 + chin 0.14 + nose 0.085). Round 1 authored this plate at
  // 0.80–0.86 R and this round's first attempt at 0.90–0.97 R; BOTH sit at or inside the skin,
  // which is why the masked fighter kept shipping as a blank cream egg with no face at all.
  //
  // So the plate is no longer authored in absolute R at all: every point is SOLVED against the
  // sculpt and then pushed out along +X by a standoff, i.e. it is a mask worn over a face rather
  // than a guess at where the face might be.
  const widAt = (v) => lerp(0.60, 0.40, smooth(v));
  const standoff = (v) => lerp(0.08, 0.15, Math.sin(v * Math.PI));
  /** A point on the plate. v: 0 = top, 1 = chin. u: 0..1 across, 0.5 = centre line. */
  const plateP = (v, u, push = 0) => {
    const ang = (u - 0.5) * Math.PI * 1.02;
    const up = lerp(0.56, -0.58, v);
    const lat = Math.sin(ang) * widAt(v);
    const [phi, th] = faceUV(up, lat);
    const p = sculptHead(phi, th, cx, cy, R, jawW);
    p[0] += (standoff(v) + push) * R;
    return p;
  };

  const wSegM = 15, hSegM = 10;
  const rowsM = [];
  const uSpan = Math.PI * 1.02 * R * 0.58, vSpan = 1.14 * R;
  for (let i = 0; i <= hSegM; i++) {
    const v = i / hSegM;
    const row = new Array(wSegM + 1);
    const grow = new Array(wSegM);
    for (let j = 0; j < wSegM; j++) {
      const u = j / (wSegM - 1);
      const [x, y, z] = plateP(v, u);
      const g = B.ngroup(x, y, z, 'head'); grow[j] = g;
      row[j] = B.vert(x, y, z, u * uSpan, (1 - v) * vSpan, g);
    }
    row[wSegM] = row[wSegM - 1];
    rowsM.push(row);
  }
  for (let i = 0; i < hSegM; i++) {
    for (let j = 0; j < wSegM - 1; j++) {
      B.quad('metal', rowsM[i][j], rowsM[i][j + 1], rowsM[i + 1][j + 1], rowsM[i + 1][j]);
    }
  }

  // ---- visor band -----------------------------------------------------------------------------
  // The plate is `metal`, and on a pale palette (Frost: #6d80b8 steel under a bright key) it
  // shades to the same value as the skull it is bolted to — which is why the masked fighter kept
  // shipping as a blank egg no matter how well the plate itself was placed. A face needs a VALUE
  // BREAK before it needs detail: a near-black band across the plate at eye height, in the `hair`
  // slot, with the hot slits sitting inside it. Dark socket + hot iris is exactly what the
  // unmasked face does, and it is the part that survives at 14 px.
  //
  // It is a CONFORMAL patch — quads solved on the plate's own parameterisation and lifted a few
  // millimetres — not a swept tube. A tube here erupts through the plate's curvature and turns
  // the face into a spray of intersecting spikes.
  {
    const vSegs = 4, uSegs = 12;
    const bandRows = [];
    for (let i = 0; i <= vSegs; i++) {
      const v = lerp(0.245, 0.425, i / vSegs);
      const row = [];
      for (let j = 0; j <= uSegs; j++) {
        const u = lerp(0.04, 0.96, j / uSegs);
        // bow the band down at the temples so it rakes like a visor rather than sitting flat
        const [x, y, z] = plateP(v + Math.pow(Math.abs(u - 0.5) * 2, 2) * 0.05, u, 0.006);
        const g = B.ngroup(x, y, z, 'head');
        row.push(B.vert(x, y, z, u * 0.28 * R, (1 - i / vSegs) * 0.14 * R, g));
      }
      bandRows.push(row);
    }
    for (let i = 0; i < vSegs; i++) {
      for (let j = 0; j < uSegs; j++) {
        B.quad('hair', bandRows[i][j], bandRows[i][j + 1], bandRows[i + 1][j + 1], bandRows[i + 1][j]);
      }
    }
  }

  // Two angled hot slits inside the band. A PAIR reads as a face at 14 px where a single
  // horizontal bar reads as a letterbox. They stand 0.05 R proud of the band, which is enough to
  // catch the key on their upper edge and nowhere near enough to break the plate's silhouette.
  for (const s of [1, -1]) {
    const uIn = 0.5 + s * 0.09, uOut = 0.5 + s * 0.36;
    const slitPts = [
      plateP(0.335, uIn, 0.050),
      plateP(0.315, (uIn + uOut) * 0.5, 0.055),
      plateP(0.280, uOut, 0.046),
    ];
    const slitKeys = [
      [0.0, 0.030 * R, 0.038 * R, 0, 0],
      [0.5, 0.048 * R, 0.058 * R, 0, 0],
      [1.0, 0.024 * R, 0.030 * R, 0, 0],
    ];
    const sr = limbRings(slitPts, slitKeys, 7);
    domeStart(sr, 2); domeEnd(sr, 2);
    sweep(B, { slot: 'emissive', rings: sr, radial: 8, axisU: [1, 0, 0], part: 'head' });
  }

  // a dark breather grille under the slits so the lower half of the plate is not a blank shield
  const gPts = [plateP(0.78, 0.34, 0.03), plateP(0.80, 0.5, 0.035), plateP(0.78, 0.66, 0.03)];
  const gKeys = [
    [0, 0.026 * R, 0.036 * R, 0, 0],
    [0.5, 0.048 * R, 0.062 * R, 0, 0],
    [1, 0.026 * R, 0.036 * R, 0, 0],
  ];
  const gr = limbRings(gPts, gKeys, 6);
  domeStart(gr, 2); domeEnd(gr, 2);
  sweep(B, { slot: 'hair', rings: gr, radial: 8, axisU: [1, 0, 0], part: 'head' });
}

/**
 * One eyeball, UV-projected onto the front so `Textures.iris` lands its iris + pupil dead centre
 * on the cornea. This is the only part in the whole rig that wants an atlas island rather than
 * world-scale metres — everything else tiles.
 */
function eyeball(B, c, r, s, wSeg = 14, hSeg = 11) {
  const rows = [];
  const K = 0.62;                       // iris disc ends up ~55% of the visible eyeball width
  for (let i = 0; i <= hSeg; i++) {
    const phi = (i / hSeg) * Math.PI;
    const sp = Math.sin(phi), cp = Math.cos(phi);
    const row = new Array(wSeg + 1);
    const grow = new Array(wSeg);
    for (let j = 0; j < wSeg; j++) {
      const th = (j / wSeg) * Math.PI * 2;
      const x = c[0] + sp * Math.cos(th) * r[0];
      const y = c[1] + cp * r[1];
      const z = c[2] - sp * Math.sin(th) * r[2];
      const u = 0.5 + (s * (z - c[2]) / r[2]) * K;
      const v = 0.5 + ((y - c[1]) / r[1]) * K;
      const g = B.ngroup(x, y, z, 'head');
      grow[j] = g;
      row[j] = B.vert(x, y, z, u, v, g);
    }
    row[wSeg] = B.vert(B.px[row[0]], B.py[row[0]], B.pz[row[0]], B.u[row[0]], B.v[row[0]], grow[0]);
    rows.push(row);
  }
  for (let i = 0; i < hSeg; i++) {
    for (let j = 0; j < wSeg; j++) {
      const a = rows[i][j], b = rows[i][j + 1], cc = rows[i + 1][j + 1], d = rows[i + 1][j];
      if (i === 0) B.tri('eye', a, d, cc);
      else if (i === hSeg - 1) B.tri('eye', a, cc, b);
      else B.quad('eye', a, d, cc, b);
    }
  }
}

/**
 * Small ellipsoid helper (ears, joint caps, orbs).
 *
 * UVs are world-scale metres like every other builder (see `sweep`). `uvRect` is accepted for
 * source compatibility but only honoured when `worldUV` is explicitly false — the eyeball is the
 * one part that genuinely needs an atlas island, and it has its own builder.
 */
function blob(B, slot, part, c, r, wSeg = 10, hSeg = 8, uvRect = [0, 0, 1, 1], worldUV = true) {
  const rows = [];
  const uSpan = worldUV ? Math.PI * (r[0] + r[2]) : uvRect[2];
  const vSpan = worldUV ? Math.PI * r[1] : uvRect[3];
  const uBase = worldUV ? 0 : uvRect[0];
  const vBase = worldUV ? 0 : uvRect[1];
  for (let i = 0; i <= hSeg; i++) {
    const phi = (i / hSeg) * Math.PI;
    const sp = Math.sin(phi), cp = Math.cos(phi);
    const row = new Array(wSeg + 1);
    const grow = new Array(wSeg);
    const vc = vBase + (1 - i / hSeg) * vSpan;
    for (let j = 0; j < wSeg; j++) {
      const th = (j / wSeg) * Math.PI * 2;
      const x = c[0] + sp * Math.cos(th) * r[0];
      const y = c[1] + cp * r[1];
      const z = c[2] - sp * Math.sin(th) * r[2];
      const g = B.ngroup(x, y, z, part);
      grow[j] = g;
      row[j] = B.vert(x, y, z, uBase + (j / wSeg) * uSpan, vc, g);
    }
    row[wSeg] = B.vert(B.px[row[0]], B.py[row[0]], B.pz[row[0]], uBase + uSpan, vc, grow[0]);
    rows.push(row);
  }
  for (let i = 0; i < hSeg; i++) {
    for (let j = 0; j < wSeg; j++) {
      const a = rows[i][j], b = rows[i][j + 1], cc = rows[i + 1][j + 1], d = rows[i + 1][j];
      if (i === 0) B.tri(slot, a, d, cc);
      else if (i === hSeg - 1) B.tri(slot, a, cc, b);
      else B.quad(slot, a, d, cc, b);
    }
  }
}

function buildArm(B, P, J, side) {
  const H = P.S, k = P.limb;
  const s = side;
  const S = side > 0 ? 'R' : 'L';
  const A = J.arm[S];
  const V = (v) => [v.x, v.y, v.z];
  const mid = (a, b, t, dx) => [lerp(a.x, b.x, t) + (dx || 0), lerp(a.y, b.y, t), lerp(a.z, b.z, t)];
  const sh = V(A.sh), el = V(A.el), wr = V(A.wr), tp = V(A.tip);
  // control points: shoulder, upper-arm mid, elbow, forearm mid, wrist, hand tip
  const pts = [
    sh,
    mid(A.sh, A.el, 0.45),
    el,
    mid(A.el, A.wr, 0.45),
    wr,
    mid(A.wr, A.tip, 0.6, 0.004 * H),
    tp,
  ];
  // t is arc-parameterised over the whole arm; ra = front/back radius (X), rb = lateral (Z),
  // so the mitt flattens across the palm exactly like a relaxed hand
  const keys = [
    [0.00, 0.064 * H * k * P.shoulder, 0.062 * H * k * P.shoulder, 0, 0],
    [0.08, 0.058 * H * k, 0.058 * H * k, 0, 0],
    [0.22, 0.047 * H * k, 0.046 * H * k, 0, 0],
    [0.36, 0.042 * H * k, 0.041 * H * k, 0, 0],
    [0.44, 0.040 * H * k, 0.040 * H * k, 0, 0],
    [0.55, 0.046 * H * k, 0.044 * H * k, 0, 0],
    [0.72, 0.035 * H * k, 0.032 * H * k, 0, 0],
    [0.84, 0.028 * H * k, 0.024 * H * k, 0, 0],
    [0.88, 0.036 * H * k, 0.021 * H * k, 0, 0],
    [0.96, 0.040 * H * k, 0.020 * H * k, 0, 0],
    [1.00, 0.032 * H * k, 0.016 * H * k, 0, 0],
  ];
  // ring density biased toward the elbow and wrist so bends stay smooth
  const rings = limbRings(pts, keys, 20);
  domeStart(rings, 2);
  domeEnd(rings, 3);
  sweep(B, {
    slot: 'skin', rings, radial: 15, axisU: [1, 0, 0],
    uvRect: side > 0 ? [0.5, 0.25, 0.25, 0.25] : [0.75, 0.25, 0.25, 0.25],
    part: `arm${S}`,
  });

  // thumb: sits on the inboard face of the fist, angled forward
  const base = _pt.copy(A.wr).addScaledVector(A.dir, J.handLen * 0.30);
  const tPts = [
    [base.x + 0.006 * H, base.y, base.z - s * 0.004 * H],
    [base.x + 0.026 * H, base.y - 0.014 * H, base.z - s * 0.014 * H],
    [base.x + 0.036 * H, base.y - 0.030 * H, base.z - s * 0.018 * H],
  ];
  const tKeys = [[0, 0.017 * H * k, 0.019 * H * k, 0, 0], [1, 0.012 * H * k, 0.013 * H * k, 0, 0]];
  const tr = limbRings(tPts, tKeys, 4);
  domeEnd(tr, 2);
  sweep(B, { slot: 'skin', rings: tr, radial: 8, axisU: [1, 0, 0], uvRect: [0.5, 0.2, 0.06, 0.05], part: `hand${S}` });
}
const _pt = new THREE.Vector3();

function buildLeg(B, P, J, side) {
  const H = P.S, k = P.limb;
  const s = side, S = side > 0 ? 'R' : 'L';
  const hz = s * J.thighZ;
  const pts = [
    [0, J.hipJointY + 0.030 * H, hz],
    [0.004 * H, lerp(J.hipJointY, J.kneeY, 0.45), hz * 1.02],
    [0.008 * H, J.kneeY, hz * 1.04],
    [-0.004 * H, lerp(J.kneeY, J.ankleY, 0.42), hz * 1.04],
    [-0.002 * H, J.ankleY, hz * 1.02],
  ];
  // ra = lateral radius (Z), rb = front/back (X); ob pushes mass backward (-X) for glute + calf
  const keys = [
    [0.00, 0.084 * H * k * P.hip, 0.082 * H * k * P.hip, 0, -0.010 * H],
    [0.12, 0.078 * H * k, 0.076 * H * k, 0, -0.008 * H],
    [0.32, 0.064 * H * k, 0.062 * H * k, 0, -0.002 * H],
    [0.48, 0.053 * H * k, 0.055 * H * k, 0, 0],
    [0.56, 0.052 * H * k, 0.056 * H * k, 0, 0.002 * H],
    [0.66, 0.059 * H * k, 0.060 * H * k, 0, -0.012 * H],
    [0.82, 0.043 * H * k, 0.042 * H * k, 0, -0.004 * H],
    [0.95, 0.033 * H * k, 0.034 * H * k, 0, 0],
    [1.00, 0.031 * H * k, 0.032 * H * k, 0, 0],
  ];
  const rings = limbRings(pts, keys, 20);
  domeStart(rings, 2);
  sweep(B, {
    slot: 'cloth', rings, radial: 17, axisU: [0, 0, 1],
    uvRect: side > 0 ? [0.0, 0.0, 0.25, 0.5] : [0.25, 0.0, 0.25, 0.5],
    part: `leg${S}`,
  });
}

function buildFoot(B, P, J, side) {
  const H = P.S, k = P.limb;
  const s = side, S = side > 0 ? 'R' : 'L';
  const z = s * J.thighZ * 1.02;
  const soleY = 0.010 * H;
  const ankleY = J.ankleY;
  // heel behind (-X), toes forward (+X)
  const pts = [
    [-J.heel, ankleY + 0.010 * H, z],
    [-J.heel * 0.2, ankleY - 0.014 * H, z],
    [J.footLen * 0.35, soleY + 0.030 * H, z],
    [J.footLen * 0.78, soleY + 0.024 * H, z],
    [J.footLen, soleY + 0.016 * H, z],
  ];
  // ra = vertical (the boot gets shallower toward the toe), rb = lateral width
  const fw = P.footW || 1;
  const keys = [
    [0.00, 0.034 * H * k, 0.032 * H * k * fw, 0, 0],
    [0.18, 0.040 * H * k, 0.038 * H * k * fw, 0, 0],
    [0.50, 0.032 * H * k, 0.042 * H * k * fw, 0, 0],
    [0.80, 0.026 * H * k, 0.040 * H * k * fw, 0, 0],
    [1.00, 0.020 * H * k, 0.033 * H * k * fw, 0, 0],
  ];
  const rings = limbRings(pts, keys, 9);
  domeStart(rings, 2);
  domeEnd(rings, 3);
  sweep(B, {
    slot: 'metal', rings, radial: 13, axisU: [0, 1, 0],
    uvRect: side > 0 ? [0.0, 0.0, 0.25, 0.12] : [0.25, 0.0, 0.25, 0.12],
    part: `foot${S}`,
    deform: (v) => { if (v.y < soleY) v.y = soleY; },
  });
}

// ---------------------------------------------------------------------------------------------
// features: hair, horns, scarf, cape, glow marks
// ---------------------------------------------------------------------------------------------

function buildFeatures(B, P, J, design, rand) {
  const H = P.S, R = J.headR;
  const cy = J.headCY, cx = J.headX + 0.004 * H;
  const f = design.features;
  const hair = f.hair || 'short';

  if (hair !== 'none' && hair !== 'bald') {
    // skull cap: a shell that follows the cranium
    const capSlot = (hair === 'helm') ? 'metal' : (P.hood ? 'cloth' : 'hair');
    const wSeg = 22, hSeg = 9;
    const rows = [];
    // The hairline is cut per-column, not at one flat latitude: a cap that reaches the same
    // height all the way round comes down over the brow and hides the eyes, which is most of
    // why the faces used to be blank ovals.
    // A masked fighter wears the plate OVER the face, so the hood has to be cut back further or
    // it swallows the plate and the head ships as a blank egg (round 1's Frost, exactly).
    //
    // The cut is driven by `fr`, how forward-facing a column is. Raising it to a fractional
    // power widens the OPENING as well as deepening it: with the raw sine, only a narrow cone
    // around the nose was cleared and the hood still wrapped the temples and cheeks like a
    // balaclava — which is why the plate was still a 2 cm shard peeking out of a knit ball.
    const faceCut = P.mask ? 0.40 : 0.27;
    const frPow = P.mask ? 0.35 : 1.0;
    const capU = Math.PI * 2 * R * 1.02, capV = 0.60 * Math.PI * R * 1.13;
    for (let i = 0; i <= hSeg; i++) {
      const row = new Array(wSeg + 1);
      const grow = new Array(wSeg);
      const vc = (1 - i / hSeg) * capV;
      for (let j = 0; j < wSeg; j++) {
        const th = (j / wSeg) * Math.PI * 2;
        const fr = Math.pow(clamp(Math.sin(th), 0, 1), frPow); // 1 dead ahead, 0 at the back
        const phi = (i / hSeg) * Math.PI * (0.60 - faceCut * fr);
        const sp = Math.sin(phi), cp = Math.cos(phi);
        const nlat = sp * Math.cos(th), nfwd = sp * Math.sin(th), ny = cp;
        const front = clamp(nfwd, 0, 1);
        // hairline: pull the cap back off the forehead
        const grow2 = 1.06 + 0.05 * (1 - front);
        const z = nlat * 0.96 * R * grow2;
        const x = cx + nfwd * 1.02 * R * grow2 - clamp(-nfwd, 0, 1) * 0.08 * R;
        const y = cy + ny * 1.13 * R * (front > 0.55 ? 1.02 : 1.0) + front * 0.06 * R;
        const g = B.ngroup(x, y, z, 'head');
        grow[j] = g;
        row[j] = B.vert(x, y, z, (j / wSeg) * capU, vc, g);
      }
      row[wSeg] = B.vert(B.px[row[0]], B.py[row[0]], B.pz[row[0]], capU, vc, grow[0]);
      rows.push(row);
    }
    for (let i = 0; i < hSeg; i++) {
      for (let j = 0; j < wSeg; j++) {
        const a = rows[i][j], b = rows[i][j + 1], c = rows[i + 1][j + 1], d = rows[i + 1][j];
        if (i === 0) B.tri(capSlot, a, d, c); else B.quad(capSlot, a, d, c, b);
      }
    }

    if (hair === 'spiked') {
      // A rake of long backswept blades. Length and sweep are pushed hard: at gameplay distance
      // this crest is half of what tells Ember apart from everyone else.
      const count = 11;
      const sw = P.hairSweep;
      for (let i = 0; i < count; i++) {
        const u = i / (count - 1);
        const th = lerp(-1.30, 1.30, u);
        const bz = Math.sin(th) * R * 0.74;
        const bx = cx + Math.cos(th) * R * 0.34 - R * 0.14;
        const by = cy + R * 0.88 - Math.abs(Math.sin(th)) * R * 0.24;
        const len = R * (1.20 + 0.60 * Math.cos(th * 1.05)) * (0.82 + rand() * 0.36);
        const spread = (0.85 + rand() * 0.25) * sw;
        const pts = [
          [bx, by, bz],
          [bx - len * spread * 0.42, by + len * 0.50, bz * 1.20],
          [bx - len * spread * 0.86, by + len * 0.74, bz * 1.42],
          [bx - len * spread * 1.30, by + len * 0.82, bz * 1.58],
        ];
        const kk = [
          [0.0, R * 0.23, R * 0.20, 0, 0],
          [0.5, R * 0.13, R * 0.10, 0, 0],
          [1.0, R * 0.018, R * 0.014, 0, 0],
        ];
        const rr = limbRings(pts, kk, 6);
        domeEnd(rr, 2);
        sweep(B, { slot: 'hair', rings: rr, radial: 7, axisU: [0, 0, 1], uvRect: [0.56, 0.62, 0.16, 0.08], part: 'hair' });
      }
    } else if (hair === 'mane') {
      // A shaggy collar of matted hair that fills the gap where a neck should be, then a row of
      // longer strands falling over the gorget. Reads as "no neck, just shoulders and skull".
      const strands = 14;
      for (let i = 0; i < strands; i++) {
        const u = i / (strands - 1);
        const th = lerp(-2.75, 2.75, u);          // wraps the BACK of the skull, clear of the face
        const bz = Math.sin(th) * R * 0.92;
        const bx = cx + Math.cos(th) * R * 0.82;
        const by = cy - R * 0.10;
        const back = clamp(-Math.cos(th), 0, 1);
        const len = R * (0.28 + 1.05 * back) * (0.80 + rand() * 0.40);
        const pts = [
          [bx, by, bz],
          [bx - len * 0.30, by - len * 0.55, bz * 1.10],
          [bx - len * 0.52, by - len * 1.05, bz * 1.16],
        ];
        const kk = [
          [0.0, R * 0.24, R * 0.20, 0, 0],
          [0.6, R * 0.19, R * 0.15, 0, 0],
          [1.0, R * 0.07, R * 0.05, 0, 0],
        ];
        const rr = limbRings(pts, kk, 5);
        domeEnd(rr, 2);
        sweep(B, { slot: 'hair', rings: rr, radial: 7, axisU: [0, 0, 1], uvRect: [0.56, 0.62, 0.16, 0.08], part: 'head' });
      }
    } else if (hair === 'crest') {
      const count = 7;
      for (let i = 0; i < count; i++) {
        const u = i / (count - 1);
        const th = lerp(-0.9, 1.0, u);
        const by = cy + Math.cos(th) * R * 1.16;
        const bx = cx - Math.sin(th) * R * 1.02;
        const len = R * (0.55 + 0.45 * Math.sin(u * Math.PI));
        const pts = [
          [bx, by, 0],
          [bx - Math.sin(th) * len * 0.6, by + Math.cos(th) * len * 0.6, 0],
          [bx - Math.sin(th) * len, by + Math.cos(th) * len, 0],
        ];
        // a thin blade across the midline: wide front-to-back, narrow across
        const kk = [
          [0.0, R * 0.16, R * 0.030, 0, 0],
          [0.6, R * 0.10, R * 0.020, 0, 0],
          [1.0, R * 0.03, R * 0.006, 0, 0],
        ];
        const rr = limbRings(pts, kk, 4);
        domeEnd(rr, 2);
        sweep(B, { slot: 'hair', rings: rr, radial: 7, axisU: [1, 0, 0], uvRect: [0.56, 0.62, 0.16, 0.08], part: 'hair' });
      }
    } else if (hair === 'long' || hair === 'ponytail') {
      // trailing mass, skinned to hairA/hairB. Under a hood it falls as a narrower rope so the
      // two shells do not fight each other into a lumpy mess.
      const l = R * (P.hood ? 3.4 : 3.1);
      const bx = cx - R * (P.hood ? 1.02 : 0.95), by = cy + R * (P.hood ? 0.10 : 0.55);
      const pts = [
        [bx, by, 0],
        [bx - l * 0.20, by - l * 0.30, 0],
        [bx - l * 0.24, by - l * 0.66, 0],
        [bx - l * 0.14, by - l * 1.00, 0],
      ];
      const w = P.hood ? 0.62 : 1;
      const kk = [
        [0.00, R * 0.34 * w, R * 0.52 * w, 0, 0],
        [0.25, R * 0.30 * w, R * 0.46 * w, 0, 0],
        [0.60, R * 0.24 * w, R * 0.38 * w, 0, 0],
        [0.85, R * 0.16 * w, R * 0.26 * w, 0, 0],
        [1.00, R * 0.07 * w, R * 0.10 * w, 0, 0],
      ];
      const rr = limbRings(pts, kk, 12);
      domeStart(rr, 2); domeEnd(rr, 3);
      sweep(B, { slot: 'hair', rings: rr, radial: 12, axisU: [1, 0, 0], uvRect: [0.56, 0.55, 0.18, 0.14], part: 'hair' });
    }
  }

  if (f.horns) {
    const hl = P.hornLength, hs = P.hornSpread;
    for (const s of [1, -1]) {
      const pts = [
        [cx - R * 0.24, cy + R * 0.60, s * R * 0.70 * hs],
        [cx - R * 0.55 * hl, cy + R * 1.10 * hl, s * R * 1.24 * hs],
        [cx - R * 0.30 * hl, cy + R * 1.80 * hl, s * R * 1.48 * hs],
        [cx + R * 0.55 * hl, cy + R * 2.15 * hl, s * R * 1.30 * hs],
        [cx + R * 1.35 * hl, cy + R * 2.05 * hl, s * R * 1.02 * hs],
      ];
      const kk = [
        [0.0, R * 0.30, R * 0.30, 0, 0],
        [0.35, R * 0.20, R * 0.20, 0, 0],
        [0.70, R * 0.12, R * 0.12, 0, 0],
        [1.0, R * 0.02, R * 0.02, 0, 0],
      ];
      const rr = limbRings(pts, kk, 11);
      domeEnd(rr, 3);
      sweep(B, { slot: 'cloth', rings: rr, radial: 9, axisU: [0, 0, 1], uvRect: [0.74, 0.62, 0.12, 0.10], part: 'head' });
      // bronze cap band a third of the way up — the "horn caps" the palette asks for
      const c0 = rr[3], c1 = rr[5];
      band(B, 'metal', 'head', c0.p, c1.p, Math.max(c0.ra, c1.ra) * 1.12, Math.max(c0.rb, c1.rb) * 1.12,
        [0, 0, 1], [0.74, 0.62, 0.10, 0.06]);
    }
  }

  // ---- animal ears: two long swept blades. THE read for the small character. ------------------
  if (P.earKind) {
    const el = P.earLen;
    const sweepRad = P.earSweep * D2R;              // negative = raked backwards
    for (const s of [1, -1]) {
      // the two ears are deliberately staggered in rake and offset fore/aft: from the pure side
      // view this game is played in, identical ears would collapse into one shape.
      const bx = cx - R * 0.24 + s * R * 0.14, by = cy + R * 0.72, bz = s * R * 0.52;
      const L1 = R * 1.05 * el, L2 = R * 1.15 * el;
      const rake = sweepRad + s * 9 * D2R;
      // direction: mostly up, tipped back by earSweep, splayed outwards as it rises
      const dx = Math.sin(rake), dy = Math.cos(rake);
      const pts = [
        [bx, by, bz],
        [bx + dx * L1 * 0.55, by + dy * L1 * 0.55, bz * 1.35],
        [bx + dx * L1, by + dy * L1, bz * 1.72],
        [bx + dx * (L1 + L2 * 0.55) + R * 0.10, by + dy * (L1 + L2 * 0.55), bz * 2.00],
        [bx + dx * (L1 + L2) + R * 0.22, by + dy * (L1 + L2), bz * 2.18],
      ];
      // flat blade: thin across (ra, lateral) and broad fore/aft (rb)
      const kk = [
        [0.00, R * 0.070, R * 0.24, 0, 0],
        [0.22, R * 0.062, R * 0.27, 0, 0],
        [0.60, R * 0.045, R * 0.18, 0, 0],
        [0.84, R * 0.030, R * 0.10, 0, 0],
        [1.00, R * 0.009, R * 0.018, 0, 0],
      ];
      const rr = limbRings(pts, kk, 13);
      domeStart(rr, 2);
      // Split the SAME ring list between two slots instead of overlaying a second cone: an
      // overlay sized to match the ear just hides inside it, which is why the tips read yellow.
      const cut = 10;                      // ring index where the shell hands over to the tip
      const lower = rr.slice(0, cut + 1);
      const upper = rr.slice(cut);
      domeEnd(upper, 2);
      sweep(B, { slot: 'cloth', rings: lower, radial: 9, axisU: [0, 0, 1], uvRect: [0.56, 0.62, 0.16, 0.10], part: 'head' });
      sweep(B, { slot: 'accent', rings: upper, radial: 9, axisU: [0, 0, 1], uvRect: [0.74, 0.62, 0.12, 0.10], part: 'head' });
    }
  }

  // ---- hood: a cowl sitting proud of the skull, peaked at the back --------------------------
  //
  // THIS is what shipped Frost as a blank cream egg, not the skull and not the hair cap: a
  // closed cowl at 1.16 R that swept 130 deg from the crown on EVERY column, front included, so
  // it enclosed the whole head — face, mask plate and glowing eye slits — inside a knit ball.
  // Its old comment claimed it was "cut away at the front"; all it actually did was drop the
  // front edge by 0.12 R, which is nothing next to a 2.3 R head.
  //
  // The sweep angle is now cut back on forward-facing columns (same trick as the hair cap: a
  // fractional power on the frontness so the OPENING is wide, not a slot), leaving a real cowl
  // opening with the face inside it.
  if (P.hood) {
    const wSegH = 20, hSegH = 8;
    const rowsH = [];
    const hoodU = Math.PI * 2 * R * 1.16, hoodV = 0.72 * Math.PI * R * 1.30;
    for (let i = 0; i <= hSegH; i++) {
      const row = new Array(wSegH + 1); const grow = new Array(wSegH);
      const vc = (1 - i / hSegH) * hoodV;
      for (let j = 0; j < wSegH; j++) {
        const th = (j / wSegH) * Math.PI * 2;
        const frH = Math.pow(clamp(Math.sin(th), 0, 1), 0.35);
        const phi = (i / hSegH) * Math.PI * (0.72 - 0.46 * frH);
        const sp = Math.sin(phi), cp = Math.cos(phi);
        const nlat = sp * Math.cos(th), nfwd = sp * Math.sin(th), ny = cp;
        const front = clamp(nfwd, 0, 1), back = clamp(-nfwd, 0, 1);
        // one smooth cowl: a uniform offset from the skull, drawn to a soft peak at the back
        const g2 = 1.16 + 0.10 * back;
        const rise = smooth(clamp(ny, 0, 1));
        const z = nlat * 1.00 * R * g2;
        const x = cx + nfwd * 1.00 * R * g2 - back * rise * 0.30 * R;
        const y = cy + ny * 1.14 * R * g2 + back * rise * 0.26 * R - front * 0.12 * R;
        const g = B.ngroup(x, y, z, 'head'); grow[j] = g;
        row[j] = B.vert(x, y, z, (j / wSegH) * hoodU, vc, g);
      }
      row[wSegH] = B.vert(B.px[row[0]], B.py[row[0]], B.pz[row[0]], hoodU, vc, grow[0]);
      rowsH.push(row);
    }
    for (let i = 0; i < hSegH; i++) {
      for (let j = 0; j < wSegH; j++) {
        const a = rowsH[i][j], b = rowsH[i][j + 1], c = rowsH[i + 1][j + 1], d = rowsH[i + 1][j];
        if (i === 0) B.tri('cloth', a, d, c); else B.quad('cloth', a, d, c, b);
      }
    }
  }

  // ---- back spikes: basalt shards along the spine, readable in pure silhouette ---------------
  if (P.backSpikes > 0) {
    const n = P.backSpikes;
    for (let i = 0; i < n; i++) {
      const u = i / (n - 1 || 1);
      const y = lerp(J.spineLowY, J.clavY + 0.020 * H, u);
      const back = -0.062 * H * P.depth - 0.010 * H;
      const len = 0.055 * H * (0.72 + 0.75 * Math.sin((0.18 + u * 0.75) * Math.PI));
      const pts = [
        [back + 0.012 * H, y, 0],
        [back - len * 0.70, y + len * 0.40, 0],
        [back - len * 1.45, y + len * 0.95, 0],
      ];
      const kk = [
        [0.0, 0.030 * H, 0.016 * H, 0, 0],
        [0.55, 0.018 * H, 0.010 * H, 0, 0],
        [1.0, 0.004 * H, 0.003 * H, 0, 0],
      ];
      const rr = limbRings(pts, kk, 5);
      domeStart(rr, 2); domeEnd(rr, 2);
      sweep(B, { slot: 'cloth', rings: rr, radial: 7, axisU: [0, 0, 1], uvRect: [0.30, 0.55, 0.12, 0.10], part: 'torso' });
    }
  }

  // ---- orbiting shards: faceted crystals ringing the shoulders -------------------------------
  if (f.shards) {
    const sh = f.shards;
    const n = clamp(Math.round(+sh.count || 6), 2, 10);
    const rad = (+sh.radius || 0.30) * H * 0.58;
    const sy = J.chestY + 0.085 * H;
    // small: these are sparks of magic orbiting her, not a ring of standing stones
    const size = (+sh.size || 0.11) * H * 0.20;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + 0.35;
      const cxs = Math.cos(a) * rad * 0.68, czs = Math.sin(a) * rad;
      const yy = sy + Math.sin(a * 2 + 1.1) * 0.055 * H;
      const pts = [
        [cxs, yy - size * 1.5, czs],
        [cxs, yy, czs],
        [cxs, yy + size * 1.6, czs],
      ];
      const kk = [
        [0.0, size * 0.10, size * 0.10, 0, 0],
        [0.42, size * 0.62, size * 0.62, 0, 0],
        [1.0, size * 0.06, size * 0.06, 0, 0],
      ];
      const rr = limbRings(pts, kk, 5);
      domeStart(rr, 2); domeEnd(rr, 2);
      sweep(B, { slot: 'emissive', rings: rr, radial: 5, axisU: [1, 0, 0], uvRect: [0.9, 0.5, 0.06, 0.08], part: 'torso' });
    }
  }

  // ---- lightning tail: hard zigzag kicked up behind the hips ---------------------------------
  if (P.tailKind) buildTail(B, P, J);

  if (f.scarf) {
    // collar ring around the neck (path circles in the XZ plane)
    const ny = J.neckY + 0.012 * H;
    const ring = [];
    const rr = 0.062 * H * P.bulk;
    for (let i = 0; i <= 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      ring.push({
        p: [-0.004 * H + Math.sin(a) * rr * 0.92, ny + Math.sin(a) * 0.004 * H, Math.cos(a) * rr * 1.05],
        ra: 0.020 * H, rb: 0.020 * H,
      });
    }
    sweep(B, { slot: 'cloth', rings: ring, radial: 8, axisU: [0, 1, 0], uvRect: [0.62, 0.46, 0.12, 0.06], part: 'scarf', closed: true });
    // trailing tail — long and broad enough to be a silhouette element, not a shoelace
    const l = 0.29 * H * P.scarfLen;
    const pts = [
      [-0.055 * H, ny + 0.010 * H, 0],
      [-0.055 * H - l * 0.34, ny - l * 0.20, 0.016 * H],
      [-0.055 * H - l * 0.58, ny - l * 0.52, -0.014 * H],
      [-0.055 * H - l * 0.62, ny - l * 0.88, 0.010 * H],
      [-0.055 * H - l * 0.48, ny - l * 1.18, -0.006 * H],
    ];
    // a streamer, not a fin: narrow enough to read as cloth, long enough to trail
    const kk = [
      [0.0, 0.016 * H, 0.042 * H, 0, 0],
      [0.30, 0.013 * H, 0.046 * H, 0, 0],
      [0.70, 0.010 * H, 0.034 * H, 0, 0],
      [1.0, 0.005 * H, 0.014 * H, 0, 0],
    ];
    const tr = limbRings(pts, kk, 13);
    domeStart(tr, 2); domeEnd(tr, 2);
    sweep(B, { slot: 'cloth', rings: tr, radial: 10, axisU: [1, 0, 0], uvRect: [0.62, 0.32, 0.14, 0.14], part: 'scarf' });
  }

  if (f.cape) buildCape(B, P, J);

  if (f.glowMarks) {
    // emissive bands: forearms, thighs, chest emblem — reads as energy piping at any distance
    for (const s of [1, -1]) {
      const S = s > 0 ? 'R' : 'L';
      const A = J.arm[S];
      const a = [lerp(A.el.x, A.wr.x, 0.36), lerp(A.el.y, A.wr.y, 0.36), lerp(A.el.z, A.wr.z, 0.36)];
      const b = [lerp(A.el.x, A.wr.x, 0.52), lerp(A.el.y, A.wr.y, 0.52), lerp(A.el.z, A.wr.z, 0.52)];
      band(B, 'emissive', `arm${S}`, a, b, 0.047 * H * P.bulk, 0.045 * H * P.bulk, [1, 0, 0]);
      const c = [0, lerp(J.hipJointY, J.kneeY, 0.62), s * J.thighZ * 1.03];
      const d = [0, lerp(J.hipJointY, J.kneeY, 0.74), s * J.thighZ * 1.03];
      band(B, 'emissive', `leg${S}`, c, d, 0.060 * H * P.bulk, 0.058 * H * P.bulk, [0, 0, 1]);
    }
    const wasE = B.outline;
    B.outline = false;      // a chest emblem sitting 1 cm proud of the plate: never a silhouette
    blob(B, 'emissive', 'torso', [0.078 * H * P.depth * P.chest, lerp(J.chestY, J.clavY, 0.35), 0],
      [0.016 * H, 0.030 * H, 0.030 * H], 12, 8);
    B.outline = wasE;
  }
}

/**
 * Tail geometry. `lightning` is a hard zigzag ribbon — flat across, broad fore/aft — kicked up
 * behind the hips. It is skinned to tailA/tailB so the secondary-motion solver whips it around.
 * Anything else falls back to a smooth tapering tube.
 */
function buildTail(B, P, J) {
  const H = P.S;
  const zig = P.tailKind === 'lightning' ? 40 : 0;
  const segs = P.tailSegs;
  const total = 0.52 * H * P.tailLen;
  const a0 = P.tailAngle * D2R;
  const segLen = total / segs;

  const path = [];
  let px = -0.070 * H * P.depth - 0.020 * H;
  let py = J.hipY + 0.010 * H;
  path.push([px, py, 0]);
  for (let i = 0; i < segs; i++) {
    const a = a0 + ((i % 2 === 0) ? 1 : -1) * zig * D2R;
    const dx = -Math.cos(a) * segLen, dy = Math.sin(a) * segLen;
    // two samples per segment keeps the corners crisp without exploding the ring count
    path.push([px + dx * 0.55, py + dy * 0.55, 0]);
    px += dx; py += dy;
    path.push([px, py, 0]);
  }

  const n = path.length;
  const rings = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const w = lerp(0.082, 0.012, smooth(t)) * H;      // fore/aft blade width
    const th = lerp(0.024, 0.006, smooth(t)) * H;     // lateral thickness
    rings.push({ p: path[i], ra: th, rb: w });
  }
  domeStart(rings, 2); domeEnd(rings, 2);
  sweep(B, { slot: 'accent', rings, radial: 8, axisU: [0, 0, 1], uvRect: [0.30, 0.30, 0.14, 0.18], part: 'tail' });

  // a hot core running the first two thirds, so the tail glows without losing its dark rim
  const core = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    if (t > 0.72) break;
    core.push({ p: path[i], ra: lerp(0.021, 0.008, t / 0.72) * H, rb: lerp(0.030, 0.010, t / 0.72) * H });
  }
  if (core.length > 2) {
    domeStart(core, 2); domeEnd(core, 2);
    sweep(B, { slot: 'emissive', rings: core, radial: 8, axisU: [0, 0, 1], uvRect: [0.30, 0.30, 0.14, 0.18], part: 'tail' });
  }
}

/**
 * A short slightly-oversized tube segment used for glow bands, bracers, greaves and belts.
 *
 * NEVER part of the outline hull. A band is a couple of millimetres wider than the limb it
 * wraps, so an inverted hull grown off it erupts through the limb and paints a black ring at the
 * elbow, knee, hip and shoulder — the "disassembled mannequin" defect from round 1.
 */
function band(B, slot, part, a, b, ra, rb, axisU, uvRect) {
  const rings = [
    { p: a, ra, rb },
    { p: [lerp(a[0], b[0], 0.5), lerp(a[1], b[1], 0.5), lerp(a[2], b[2], 0.5)], ra: ra * 1.06, rb: rb * 1.06 },
    { p: b, ra, rb },
  ];
  const was = B.outline;
  B.outline = false;
  sweep(B, { slot, rings, radial: 14, axisU, uvRect: uvRect || [0.86, 0.4, 0.12, 0.08], part });
  B.outline = was;
}

function buildCape(B, P, J) {
  const H = P.S;
  const heavy = P.capeShort;
  const topY = J.clavY + 0.020 * H;
  // Long enough to break the leg line and wide enough to be the widest thing about her: a cape
  // that stops at the hips is indistinguishable from a jacket at 30 px.
  const botY = heavy ? J.hipY - 0.02 * H : J.ankleY + 0.035 * H;
  const topW = 0.128 * H * P.shoulder;
  const botW = heavy ? 0.230 * H : 0.330 * H;
  const cols = 20, rowsN = 20;           // enough columns to actually resolve the folds below
  const back = -0.070 * H * P.depth;     // behind the body is -X
  // World-scale UVs, in METRES, like every other builder (`sweep`). The cape used to carry a
  // hand-authored 0.2 x 0.2 atlas island, which stretched the 24 cm fabric tile to ~70 cm across
  // the panel: the weave landed below one cycle over the whole cape and the garment had no
  // surface texture at all. Now the same fabric reads at the same density here as on a sleeve.
  const dropM = Math.abs(topY - botY);
  const grid = [];
  for (let r = 0; r <= rowsN; r++) {
    const v = r / rowsN;
    const y = lerp(topY, botY, v);
    const w = lerp(topW, botW, smooth(v));
    const x0 = back - Math.sin(v * 2.1) * 0.032 * H - v * 0.055 * H;
    // split tail: the hem is cut into a deep V so the bottom edge reads as two points
    const split = heavy ? 0 : smooth(clamp((v - 0.70) / 0.30, 0, 1));
    const line = [];
    for (let c = 0; c <= cols; c++) {
      const u = c / cols;
      const ang = (u - 0.5) * Math.PI * (0.98 - v * 0.10);
      // botY is BELOW topY, so the magnitude has to be taken explicitly: using the signed
      // difference cut the hem downwards and punched the cape through the floor.
      const notch = split * Math.max(0, 1 - Math.abs(u - 0.5) * 5.4) * Math.abs(botY - topY) * 0.34;
      // FOLDS. Round 1's ripple was 1 cm at 3 waves — invisible, which is why a floor-length
      // cape rendered as one flat fill with no material read whatsoever. Five waves fanning out
      // from the gathered shoulder toward the hem (the way real cloth falls) give the surface a
      // normal that actually swings across the light.
      //
      // The displacement is PURELY along the sheet normal (-X) and is tapered to zero at both
      // side edges by sin(u*PI): displacing the boundary ring, or wobbling `y` per column,
      // serrates the silhouette and the outline hull inks every tooth.
      const foldAmp = (heavy ? 0.016 : 0.028) * H;
      const fold = (Math.sin(u * Math.PI * 5 - v * 0.9) + Math.sin(u * Math.PI * 11 + 1.7) * 0.25)
        * foldAmp * Math.sin(Math.min(1, u) * Math.PI) * smooth(clamp(v * 1.5, 0, 1));
      const z = Math.sin(ang) * w;
      const x = x0 + (1 - Math.cos(ang)) * w * 0.55 - fold;
      const yy = y + notch;
      const g = B.ngroup(x, yy, z, 'cape');
      const arc = w * Math.PI * (0.98 - v * 0.10);          // metres across this row
      line.push({ g, i: B.vert(x, yy, z, u * arc, (1 - v) * dropM, g) });
    }
    grid.push(line);
  }
  for (let r = 0; r < rowsN; r++) {
    for (let c = 0; c < cols; c++) {
      const a = grid[r][c].i, b = grid[r][c + 1].i, cc = grid[r + 1][c + 1].i, d = grid[r + 1][c].i;
      B.quad('cloth', a, b, cc, d);
    }
  }
  // Inner face (offset toward the body), so the cape has thickness and reads from both sides.
  //
  // THICKNESS: 0.010 H was thinner than the outline hull's own expansion, so the two faces'
  // inverted hulls punched through each other and speckled the whole cape with black. 0.024 H
  // (~4 cm on Frost) is clear of the line at every camera distance.
  const inner = [];
  for (let r = 0; r <= rowsN; r++) {
    const line = [];
    for (let c = 0; c <= cols; c++) {
      const src = grid[r][c].i;
      const x = B.px[src] + 0.024 * H, y = B.py[src], z = B.pz[src];
      const g = B.ngroup(x, y, z, 'cape');
      line.push({ g, i: B.vert(x, y, z, B.u[src], B.v[src], g) });
    }
    inner.push(line);
  }
  // SLOT: the lining used to be `accent`, which is metalness 1.0 at envMapIntensity 1.45 — a
  // chrome sheet the size of a door. On Frost (violet accent, near-white primary) that mirrored
  // the sky and made her the brightest object in the frame: a glowing white-violet lamp with no
  // cloth read at all. A cape lining is CLOTH. The accent survives as a hem/edge trim below,
  // which is the only place the palette ever meant it to be.
  for (let r = 0; r < rowsN; r++) {
    for (let c = 0; c < cols; c++) {
      const a = inner[r][c].i, b = inner[r][c + 1].i, cc = inner[r + 1][c + 1].i, d = inner[r + 1][c].i;
      B.quad('cloth', a, d, cc, b);
    }
  }
  // Side seams stay CLOTH. They are ~4 cm wide and run the full height of the silhouette, so a
  // metal accent there renders as two chrome strips down the cape — a pair of blown-out white
  // lines, which is the same lamp bug in miniature. Only the hem below gets the trim.
  for (let r = 0; r < rowsN; r++) {
    for (const c of [0, cols]) {
      const a = grid[r][c].i, b = grid[r + 1][c].i, cc = inner[r + 1][c].i, d = inner[r][c].i;
      if (c === 0) B.quad('cloth', a, d, cc, b); else B.quad('cloth', a, b, cc, d);
    }
  }
  for (let c = 0; c < cols; c++) {
    const a = grid[rowsN][c].i, b = grid[rowsN][c + 1].i, cc = inner[rowsN][c + 1].i, d = inner[rowsN][c].i;
    B.quad('accent', a, b, cc, d);
  }
}

// ---------------------------------------------------------------------------------------------
// armour: pauldrons, chest plate, belt, bracers, greaves
// ---------------------------------------------------------------------------------------------

function buildArmor(B, P, J, design) {
  const H = P.S, k = P.bulk;
  const armor = design.features.armor || 'light';
  if (armor === 'none') {
    // still cap the deltoid so the shoulder join never shows a step. It sits INSIDE the arm and
    // torso shells, so it must stay out of the outline hull or it rings the shoulder in black.
    const was0 = B.outline;
    B.outline = false;
    for (const s of [1, -1]) {
      blob(B, 'skin', s > 0 ? 'armR' : 'armL', [0, J.clavY, s * J.shoulderZ],
        [0.062 * H * k, 0.062 * H * k, 0.066 * H * k * P.shoulder], 12, 8);
    }
    B.outline = was0;
    return;
  }
  const heavy = armor === 'heavy';
  // Heavy plate is the character's MASS, so it takes the primary colour (a near-black basalt on
  // Titan) and metal is reserved for the trim. Full-metal plate turned him into a bronze blob
  // with no value separation from the background.
  const plateSlot = heavy ? 'cloth' : 'accent';

  // pauldrons — the loudest thing in the upper silhouette, so they carry the asymmetry hint too
  for (const s of [1, -1]) {
    const side = s > 0 ? 'R' : 'L';
    const asym = P.asym ? (P.asym === side ? 1.16 : 0.80) : 1;
    // every one of these knobs is already extreme on a heavy build, so they compound softly
    const ps = 1 + (P.pauldron * asym - 1) * 0.5;
    const kk2 = 1 + (k - 1) * 0.45;
    const cz = s * J.shoulderZ * 1.02, cy = J.clavY - 0.008 * H;
    const rz = 0.074 * H * kk2 * P.shoulder * ps;
    const ry = 0.055 * H * kk2 * ps;
    const rx = 0.068 * H * kk2 * ps;
    const rows = [];
    const wSeg = 16, hSeg = 8;
    const pU = Math.PI * (rx + rz), pV = Math.PI * 0.72 * ry;
    for (let i = 0; i <= hSeg; i++) {
      const phi = (i / hSeg) * (Math.PI * 0.72);
      const sp = Math.sin(phi), cp = Math.cos(phi);
      const row = new Array(wSeg + 1); const grow = new Array(wSeg);
      const vc = (1 - i / hSeg) * pV;
      for (let j = 0; j < wSeg; j++) {
        const th = (j / wSeg) * Math.PI * 2;
        // flare outward (away from the body) without mirroring the winding
        const flare = 1 + 0.18 * Math.max(0, s * Math.cos(th)) * (i / hSeg);
        const z = cz + sp * Math.cos(th) * rz * flare;
        const y = cy + cp * ry;
        const x = sp * Math.sin(th) * rx;
        const g = B.ngroup(x, y, z, s > 0 ? 'armR' : 'armL'); grow[j] = g;
        row[j] = B.vert(x, y, z, (j / wSeg) * pU, vc, g);
      }
      row[wSeg] = B.vert(B.px[row[0]], B.py[row[0]], B.pz[row[0]], pU, vc, grow[0]);
      rows.push(row);
    }
    for (let i = 0; i < hSeg; i++) {
      for (let j = 0; j < wSeg; j++) {
        const a = rows[i][j], b = rows[i][j + 1], c = rows[i + 1][j + 1], d = rows[i + 1][j];
        if (i === 0) B.tri(plateSlot, a, d, c); else B.quad(plateSlot, a, d, c, b);
      }
    }
    // bronze rim around the lower edge — the trim that says "armour" rather than "lump"
    const rimY = cy + Math.cos(Math.PI * 0.72) * ry;
    const rimK = Math.sin(Math.PI * 0.72) * 1.01;
    band(B, 'metal', s > 0 ? 'armR' : 'armL',
      [0, rimY + ry * 0.10, cz], [0, rimY - ry * 0.05, cz],
      rx * rimK, rz * rimK, [1, 0, 0], [0.86, 0.40, 0.12, 0.06]);
  }

  // chest plate: a slightly inflated sleeve over the upper torso. Open-ended tube -> the hull
  // would show its own interior as two black bands across the chest, so it stays out of the
  // outline; the torso underneath already carries the silhouette.
  {
    const wasCP = B.outline;
    B.outline = false;
    const y0 = lerp(J.chestY, J.clavY, -0.15), y1 = J.clavY + 0.006 * H;
    const g = 1.045;
    const rings = [];
    const steps = 6;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const y = lerp(y0, y1, t);
      const ra = lerp(0.104, 0.126, smooth(t)) * H * k * P.chest * P.shoulder * g;
      const rb = lerp(0.074, 0.080, smooth(t)) * H * P.depth * P.chest * g;
      rings.push({ p: [0.002 * H, y, 0], ra, rb: rb * (heavy ? 1.05 : 1.0) });
    }
    sweep(B, { slot: plateSlot, rings, radial: 22, axisU: [0, 0, 1], uvRect: [0.02, 0.52, 0.46, 0.2], part: 'torso' });
    B.outline = wasCP;
  }

  // gorget: a raised collar that swallows what little neck a heavy build has
  if (P.neckPlate) {
    const wasG = B.outline;
    B.outline = false;
    const y0 = J.clavY - 0.010 * H, y1 = J.neckY + 0.030 * H;
    const rings = [];
    for (let i = 0; i <= 4; i++) {
      const t = i / 4;
      rings.push({
        p: [lerp(0.004 * H, J.neckX * 0.5, t), lerp(y0, y1, t), 0],
        ra: lerp(0.098, 0.070, smooth(t)) * H * k,
        rb: lerp(0.078, 0.058, smooth(t)) * H * P.depth,
      });
    }
    sweep(B, { slot: 'metal', rings, radial: 18, axisU: [0, 0, 1], uvRect: [0.02, 0.44, 0.46, 0.06], part: 'neck' });
    B.outline = wasG;
  }

  // belt
  band(B, 'metal', 'torso', [0, J.hipY + 0.006 * H, 0], [-0.002 * H, J.hipY - 0.020 * H, 0],
    0.110 * H * k * P.hip, 0.083 * H * P.depth * P.hip, [0, 0, 1], [0.02, 0.46, 0.46, 0.05]);

  for (const s of [1, -1]) {
    const S = s > 0 ? 'R' : 'L';
    const A = J.arm[S];
    const along = (t) => [lerp(A.el.x, A.wr.x, t), lerp(A.el.y, A.wr.y, t), lerp(A.el.z, A.wr.z, t)];
    // bracer
    band(B, plateSlot, `arm${S}`, along(0.55), along(0.94), 0.043 * H * k, 0.038 * H * k, [1, 0, 0], [0.86, 0.24, 0.12, 0.1]);
    // greave
    const c = [0.004 * H, lerp(J.kneeY, J.ankleY, 0.10), s * J.thighZ * 1.04];
    const d = [-0.006 * H, lerp(J.kneeY, J.ankleY, 0.62), s * J.thighZ * 1.03];
    band(B, plateSlot, `leg${S}`, c, d, 0.062 * H * k, 0.064 * H * k, [0, 0, 1], [0.86, 0.12, 0.12, 0.1]);
    if (heavy) {
      // knee cop — a small proud disc; keep it out of the hull so the knee has no black ring
      const wasK = B.outline;
      B.outline = false;
      blob(B, 'metal', `leg${S}`, [0.030 * H, J.kneeY + 0.004 * H, s * J.thighZ * 1.04],
        [0.036 * H * k, 0.048 * H * k, 0.050 * H * k], 12, 8);
      B.outline = wasK;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// weapons — parented to propR / propL (fall back to handR / handL)
// ---------------------------------------------------------------------------------------------

/**
 * WEAPONS.
 *
 * Two things were wrong before and both are worth spelling out, because they are the easy
 * mistakes to make again:
 *
 *  1. SIZE. `design.weapon.length` is a length in METRES (a 1.9 m maul, a 1.52 m staff), not a
 *     multiple of the character's height. Multiplying by the art unit produced a 3.6 m pole.
 *
 *  2. ORIENTATION. A weapon is NOT held along the bone axis. The hand bone's -Y runs out of the
 *     wrist through the fingertips, so a shaft built along -Y points wherever the fingers point —
 *     which, in the idle pose, is straight forward out of frame. A gripped haft runs along the
 *     knuckle line, and in this rig the palm is flat in the local X/Y plane with its thickness on
 *     Z, so the knuckle line is local X. Everything below is therefore modelled along +Y (butt at
 *     -Y, business end at +Y) and then rotated by the grip group so +Y maps onto the hand's local
 *     +X (weapon head up) or -X (weapon head down, resting).
 */
const WEAPON_SPEC = {
  // headUp: true  -> the business end rides above the fist (staffs, spears)
  // headUp: false -> it hangs below it (a maul resting head-down beside its owner)
  staff:    { headUp: true, tilt: -8, defLen: 1.6, grip: 0.34, maxLen: 0.92 },
  blade:    { headUp: true, tilt: 6, defLen: 1.05, grip: 0.12, maxLen: 0.75 },
  // head DOWN and raked back so a two-metre maul rests its head on the floor behind its owner
  // instead of burying it under the stage or swinging it through his face.
  hammer:   { headUp: false, tilt: -38, defLen: 1.4, grip: 0.22, maxLen: 0.72 },
  // a gauntlet is worn, not gripped: it stays aligned with the hand bone itself
  gauntlet: { worn: true, tilt: 0, defLen: 0.30, grip: 0.45 },
};

function buildWeapon(design, bones, P, materials) {
  const w = design.weapon;
  const out = { mesh: null, meshes: [], bone: null, geometries: [], materials: [] };
  if (!w || !w.kind) return out;
  const kind = w.kind;
  const spec = WEAPON_SPEC[kind] || WEAPON_SPEC.gauntlet;

  const targets = [];
  const push = (name) => {
    const b = bones[name];
    if (b && targets.indexOf(b) < 0) targets.push(b);
  };
  push(w.bone || 'handR');
  if (w.mirror) push(w.mirror);
  if (!targets.length) push('handR');
  if (!targets.length) return out;

  // Absolute metres. Clamped against the character's own height so a silly value in a character
  // file can never produce the flagpole this function used to build.
  const HH = P.H;
  const L = clamp(+w.length || spec.defLen, 0.18, HH * (spec.maxLen || 1.0));
  const grip = spec.grip;                 // fraction of L below the fist
  const down = L * grip;                  // butt distance below the grip
  const up = L - down;                    // business end above the grip
  const S = L;                            // every radius below is a fraction of the weapon length

  const B = new Builder();

  if (kind === 'blade') {
    const guard = up * 0.14;
    // grip wrap
    const hp = [[0, -down, 0], [0, -down * 0.4, 0], [0, guard * 0.35, 0]];
    const hk = [[0, S * 0.026, S * 0.026, 0, 0], [0.5, S * 0.030, S * 0.030, 0, 0], [1, S * 0.026, S * 0.026, 0, 0]];
    const hr = limbRings(hp, hk, 4); domeStart(hr, 2); domeEnd(hr, 2);
    sweep(B, { slot: 'cloth', rings: hr, radial: 8, axisU: [1, 0, 0], uvRect: [0, 0, 1, 1], part: 'prop' });
    // crossguard, across the blade's flat
    band(B, 'accent', 'prop', [0, guard * 0.30, -S * 0.10], [0, guard * 0.30, S * 0.10], S * 0.030, S * 0.026, [1, 0, 0]);
    // blade: wide in Z (the flat), thin in X
    const bp = [[0, guard * 0.5, 0], [0, up * 0.55, 0], [0, up * 0.92, 0], [0, up, 0]];
    const bk = [
      [0.00, S * 0.020, S * 0.075, 0, 0],
      [0.55, S * 0.018, S * 0.072, 0, 0],
      [0.88, S * 0.014, S * 0.052, 0, 0],
      [1.00, S * 0.003, S * 0.006, 0, 0],
    ];
    const br = limbRings(bp, bk, 9); domeEnd(br, 2);
    sweep(B, { slot: 'metal', rings: br, radial: 8, axisU: [1, 0, 0], uvRect: [0, 0, 1, 1], part: 'prop' });
  } else if (kind === 'hammer') {
    const headH = S * 0.135 * (+w.headScale || 1.4) / 1.4;
    const headW = S * 0.115 * (+w.headWidth || 0.7) / 0.7;
    const headTop = up - headH * 0.9;
    // haft, thickening toward the head
    const sp = [[0, -down, 0], [0, up * 0.35, 0], [0, headTop, 0]];
    const sk = [[0, S * 0.020, S * 0.020, 0, 0], [0.6, S * 0.026, S * 0.026, 0, 0], [1, S * 0.030, S * 0.030, 0, 0]];
    const sr = limbRings(sp, sk, 5); domeStart(sr, 2);
    sweep(B, { slot: 'cloth', rings: sr, radial: 9, axisU: [1, 0, 0], uvRect: [0, 0, 1, 1], part: 'prop' });
    // pommel
    blob(B, 'metal', 'prop', [0, -down - S * 0.008, 0], [S * 0.032, S * 0.030, S * 0.032], 9, 6, [0, 0, 1, 1]);
    // Head: a squat basalt block swept ACROSS the haft along weapon-local X. That axis maps into
    // the camera's X/Y plane once the grip rotation is applied, which is the whole point — a head
    // built along Z points straight into the screen and reads as a thin bar from the side.
    const hy = headTop + headH * 0.35;
    const hp = [[-headW, hy, 0], [-headW * 0.55, hy, 0], [headW * 0.55, hy, 0], [headW, hy, 0]];
    const hk = [
      [0.00, headH * 0.62, headH * 0.60, 0, 0],
      [0.16, headH * 1.00, headH * 0.94, 0, 0],
      [0.84, headH * 1.00, headH * 0.94, 0, 0],
      [1.00, headH * 0.62, headH * 0.60, 0, 0],
    ];
    // The head stays metal even on a "stone" maul: its owner is already a near-black basalt
    // wedge, and a dark head on a dark body simply vanishes. Contrast beats material accuracy.
    const headSlot = 'metal';
    const hr = limbRings(hp, hk, 8); domeStart(hr, 2); domeEnd(hr, 2);
    sweep(B, { slot: headSlot, rings: hr, radial: 10, axisU: [0, 1, 0], uvRect: [0, 0, 1, 1], part: 'prop' });
    // molten banding around the head + a glowing seam down the middle
    band(B, 'accent', 'prop', [-headW * 0.66, hy, 0], [-headW * 0.46, hy, 0], headH * 1.04, headH * 1.00, [0, 1, 0]);
    band(B, 'accent', 'prop', [headW * 0.46, hy, 0], [headW * 0.66, hy, 0], headH * 1.04, headH * 1.00, [0, 1, 0]);
    band(B, 'emissive', 'prop', [-headW * 0.07, hy, 0], [headW * 0.07, hy, 0], headH * 1.03, headH * 0.99, [0, 1, 0]);
  } else if (kind === 'staff') {
    const headR = S * 0.5 * (+w.headSize || 0.16);
    // shaft
    const sp = [[0, -down, 0], [0, up * 0.4, 0], [0, up - headR * 1.5, 0]];
    const sk = [[0, S * 0.011, S * 0.011, 0, 0], [0.5, S * 0.015, S * 0.015, 0, 0], [1, S * 0.013, S * 0.013, 0, 0]];
    const sr = limbRings(sp, sk, 6); domeStart(sr, 2); domeEnd(sr, 2);
    sweep(B, { slot: 'metal', rings: sr, radial: 8, axisU: [1, 0, 0], uvRect: [0, 0, 1, 1], part: 'prop' });
    // crown: three prongs cradling the shard
    for (let i = 0; i < 3; i++) {
      const a = (i / 3) * Math.PI * 2 + 0.4;
      const cxp = Math.cos(a), czp = Math.sin(a);
      const pp = [
        [0, up - headR * 2.0, 0],
        [cxp * headR * 0.95, up - headR * 0.9, czp * headR * 0.95],
        [cxp * headR * 0.72, up + headR * 0.30, czp * headR * 0.72],
      ];
      const pk = [[0, S * 0.014, S * 0.014, 0, 0], [0.6, S * 0.011, S * 0.011, 0, 0], [1, S * 0.004, S * 0.004, 0, 0]];
      const pr = limbRings(pp, pk, 5); domeEnd(pr, 2);
      sweep(B, { slot: 'metal', rings: pr, radial: 6, axisU: [1, 0, 0], uvRect: [0, 0, 1, 1], part: 'prop' });
    }
    // the shard itself — a faceted spike, not a ball
    const shp = [
      [0, up - headR * 0.95, 0],
      [0, up - headR * 0.15, 0],
      [0, up + headR * 1.25, 0],
    ];
    const shk = [
      [0.0, headR * 0.20, headR * 0.20, 0, 0],
      [0.35, headR * 0.86, headR * 0.86, 0, 0],
      [1.0, headR * 0.04, headR * 0.04, 0, 0],
    ];
    const shr = limbRings(shp, shk, 7); domeStart(shr, 2); domeEnd(shr, 2);
    sweep(B, { slot: 'emissive', rings: shr, radial: 6, axisU: [1, 0, 0], uvRect: [0, 0, 1, 1], part: 'prop' });
    // grip wrap
    band(B, 'accent', 'prop', [0, -down * 0.25, 0], [0, down * 0.55, 0], S * 0.020, S * 0.020, [1, 0, 0]);
    blob(B, 'accent', 'prop', [0, -down, 0], [S * 0.020, S * 0.026, S * 0.020], 8, 6, [0, 0, 1, 1]);
  } else { // gauntlet — worn on the hand, so it is sized off the HAND, not off `length`
    // hand-local: +Y = back toward the wrist, -Y = out through the fingers, +X = forward
    const g = P.S * 0.050;
    const gp = [[0, g * 1.9, 0], [0, g * 0.5, 0], [0, -g * 1.0, 0], [0, -g * 2.0, 0]];
    const gk = [
      [0.00, g * 0.66, g * 0.52, 0, 0],
      [0.35, g * 0.92, g * 0.66, 0, 0],
      [0.72, g * 1.00, g * 0.70, 0, 0],
      [1.00, g * 0.72, g * 0.56, 0, 0],
    ];
    const gr = limbRings(gp, gk, 6); domeStart(gr, 2); domeEnd(gr, 2);
    sweep(B, { slot: 'metal', rings: gr, radial: 10, axisU: [1, 0, 0], uvRect: [0, 0, 1, 1], part: 'prop' });
    // knuckle studs proud of the front of the fist
    for (let i = 0; i < 3; i++) {
      blob(B, 'accent', 'prop', [g * 0.80, -g * (0.9 + i * 0.50), 0],
        [g * 0.30, g * 0.22, g * 0.40], 8, 6, [0, 0, 1, 1]);
    }
    // a hot core burning inside the casing, level with the wrist
    band(B, 'emissive', 'prop', [0, g * 1.35, 0], [0, g * 0.95, 0], g * 0.92, g * 0.66, [1, 0, 0]);
  }

  const nrm = computeNormals(B);
  const col = new Float32Array(B.px.length * 3).fill(1);
  const geo = assemble(B, nrm, col, null, null);
  out.geometries.push(geo);

  // grip frame: +Y of the model onto the hand's knuckle line, plus a little tilt so the weapon
  // does not sit dead parallel to the forearm.
  const zRot = spec.worn ? 0 : ((spec.headUp ? -Math.PI / 2 : Math.PI / 2) + spec.tilt * D2R);
  const matArray = SLOTS.map((k2) => materials[k2]);

  for (const target of targets) {
    const gripGroup = new THREE.Group();
    gripGroup.name = `grip_${kind}`;
    gripGroup.rotation.set(0, 0, zRot);
    const mesh = new THREE.Mesh(geo, matArray);
    mesh.name = `weapon_${kind}`;
    mesh.castShadow = true;
    mesh.receiveShadow = false;
    gripGroup.add(mesh);
    target.add(gripGroup);
    out.meshes.push(mesh);
    if (!out.mesh) { out.mesh = mesh; out.bone = target; }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// normals / AO / vertex colour
// ---------------------------------------------------------------------------------------------

function computeNormals(B) {
  const nGroups = B.ngx.length;
  const gn = new Float32Array(nGroups * 3);
  const px = B.px, py = B.py, pz = B.pz, ng = B.ng;
  for (const slot of SLOTS) {
    const idx = B.idx[slot];
    for (let i = 0; i < idx.length; i += 3) {
      const a = idx[i], b = idx[i + 1], c = idx[i + 2];
      const ax = px[a], ay = py[a], az = pz[a];
      const e1x = px[b] - ax, e1y = py[b] - ay, e1z = pz[b] - az;
      const e2x = px[c] - ax, e2y = py[c] - ay, e2z = pz[c] - az;
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      const ga = ng[a] * 3, gb = ng[b] * 3, gc = ng[c] * 3;
      gn[ga] += nx; gn[ga + 1] += ny; gn[ga + 2] += nz;
      gn[gb] += nx; gn[gb + 1] += ny; gn[gb + 2] += nz;
      gn[gc] += nx; gn[gc + 1] += ny; gn[gc + 2] += nz;
    }
  }
  for (let g = 0; g < nGroups; g++) {
    const i = g * 3;
    const l = Math.hypot(gn[i], gn[i + 1], gn[i + 2]);
    if (l > 1e-9) { gn[i] /= l; gn[i + 1] /= l; gn[i + 2] /= l; }
    else { gn[i] = 0; gn[i + 1] = 1; gn[i + 2] = 0; }
  }
  const out = new Float32Array(px.length * 3);
  for (let v = 0; v < px.length; v++) {
    const g = ng[v] * 3, o = v * 3;
    out[o] = gn[g]; out[o + 1] = gn[g + 1]; out[o + 2] = gn[g + 2];
  }
  out.groupNormals = gn;
  return out;
}

/**
 * Bake a cheap point-cloud ambient occlusion into vertex colours: armpits, the neck join, under
 * the chin, between the legs and every armour overlap darken automatically. This is what stops
 * the model reading as flat plastic under a single key light.
 */
function shadeVertices(B, nrm, P) {
  const n = B.ngx.length;
  const R = P.S * 0.085;
  const cell = R;
  const map = new Map();
  const key = (x, y, z) => `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
  for (let g = 0; g < n; g++) {
    const k = key(B.ngx[g], B.ngy[g], B.ngz[g]);
    let a = map.get(k);
    if (!a) { a = []; map.set(k, a); }
    a.push(g);
  }
  const gn = nrm.groupNormals;
  const ao = new Float32Array(n);
  const R2 = R * R;
  const neigh = [];
  for (let g = 0; g < n; g++) {
    const x = B.ngx[g], y = B.ngy[g], z = B.ngz[g];
    const nx = gn[g * 3], ny = gn[g * 3 + 1], nz = gn[g * 3 + 2];
    const cx = Math.floor(x / cell), cy = Math.floor(y / cell), cz = Math.floor(z / cell);
    let occ = 0;
    neigh.length = 0;
    for (let ix = -1; ix <= 1; ix++) {
      for (let iy = -1; iy <= 1; iy++) {
        for (let iz = -1; iz <= 1; iz++) {
          const arr = map.get(`${cx + ix},${cy + iy},${cz + iz}`);
          if (arr) neigh.push(arr);
        }
      }
    }
    for (let a = 0; a < neigh.length; a++) {
      const arr = neigh[a];
      for (let b = 0; b < arr.length; b++) {
        const h = arr[b];
        if (h === g) continue;
        const dx = B.ngx[h] - x, dy = B.ngy[h] - y, dz = B.ngz[h] - z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > R2 || d2 < 1e-10) continue;
        const d = Math.sqrt(d2);
        const dot = (dx * nx + dy * ny + dz * nz) / d;
        if (dot <= 0.06) continue;
        occ += dot * (1 - d / R);
      }
    }
    ao[g] = occ;
  }
  // normalise against the median-ish occlusion so density changes don't shift the look
  let sum = 0;
  for (let g = 0; g < n; g++) sum += ao[g];
  const avg = Math.max(1e-4, sum / n);
  const col = new Float32Array(B.px.length * 3);
  for (let v = 0; v < B.px.length; v++) {
    const g = B.ng[v];
    let a = 1 - clamp((ao[g] / (avg * 2.15)), 0, 1) * 0.55;
    a = clamp(a, 0.42, 1);
    // gentle vertical gradient: feet sit in shadow, shoulders catch the key
    const h = clamp(B.py[v] / (P.S * 1.02), 0, 1);
    const grad = 0.90 + 0.16 * h;
    const c = clamp(a * grad, 0.30, 1.08);
    col[v * 3] = c; col[v * 3 + 1] = c; col[v * 3 + 2] = c;
  }
  return col;
}

// ---------------------------------------------------------------------------------------------
// auto-skin
// ---------------------------------------------------------------------------------------------

function boneSegments(bones, bindPos, P) {
  const H = P.S;
  const segs = [];
  const push = (name, tailName, tailOffset, radius, blend) => {
    const b = bones[name];
    if (!b) return;
    const a = bindPos[name];
    let t;
    if (tailName && bindPos[tailName]) t = bindPos[tailName];
    else if (tailOffset) t = new THREE.Vector3().copy(a).add(tailOffset);
    else t = new THREE.Vector3().copy(a).add(new THREE.Vector3(0, H * 0.05, 0));
    const seg = { name, a: a.clone(), b: t.clone(), R: radius, blend };
    seg.dx = seg.b.x - seg.a.x; seg.dy = seg.b.y - seg.a.y; seg.dz = seg.b.z - seg.a.z;
    seg.len2 = seg.dx * seg.dx + seg.dy * seg.dy + seg.dz * seg.dz;
    seg.len = Math.sqrt(seg.len2) || 1e-5;
    seg.invBlend2 = 1 / (blend * blend);
    seg.invR2 = 1 / (radius * radius);
    segs.push(seg);
  };
  const r = (f) => H * f;

  // `blend` is the axial cross-fade half-width in metres — a LENGTH along the bone, not a
  // fraction of the limb's thickness. This is what keeps a bulky character's elbow from
  // collapsing: the transition band stays one joint wide no matter how thick the arm is.
  push('hips', 'spineLow', null, r(0.18), r(0.075));
  push('spineLow', 'spineMid', null, r(0.18), r(0.075));
  push('spineMid', 'chest', null, r(0.19), r(0.075));
  push('chest', 'neck', null, r(0.21), r(0.085));
  push('neck', 'head', null, r(0.10), r(0.045));
  push('head', null, new THREE.Vector3(0, H * 0.10, 0), r(0.17), r(0.075));
  for (const S of ['R', 'L']) {
    push(`clav${S}`, `upperArm${S}`, null, r(0.11), r(0.030));
    push(`upperArm${S}`, `forearm${S}`, null, r(0.105), r(0.042));
    push(`forearm${S}`, `hand${S}`, null, r(0.095), r(0.045));
    push(`hand${S}`, `prop${S}`, new THREE.Vector3(0, -H * 0.04, 0), r(0.07), r(0.030));
    push(`thigh${S}`, `shin${S}`, null, r(0.14), r(0.048));
    push(`shin${S}`, `foot${S}`, null, r(0.13), r(0.055));
    push(`foot${S}`, null, new THREE.Vector3(H * 0.09, 0, 0), r(0.09), r(0.038));
  }
  for (const nm of ['hairA', 'hairB', 'capeA', 'capeB', 'scarfA', 'scarfB', 'tail', 'tailB']) {
    const b = bones[nm];
    if (!b) continue;
    const child = b.children.find((c) => c.isBone);
    let tail;
    if (child) { tail = new THREE.Vector3(); child.getWorldPosition(tail); }
    else {
      const dir = b.userData.restPos ? b.userData.restPos.clone().normalize() : new THREE.Vector3(0, -1, 0);
      tail = new THREE.Vector3().copy(bindPos[nm]).addScaledVector(dir, H * 0.14);
    }
    const seg = { name: nm, a: bindPos[nm].clone(), b: tail, R: r(0.30), blend: r(0.13) };
    seg.dx = seg.b.x - seg.a.x; seg.dy = seg.b.y - seg.a.y; seg.dz = seg.b.z - seg.a.z;
    seg.len2 = seg.dx * seg.dx + seg.dy * seg.dy + seg.dz * seg.dz;
    seg.len = Math.sqrt(seg.len2) || 1e-5;
    seg.invBlend2 = 1 / (seg.blend * seg.blend);
    seg.invR2 = 1 / (seg.R * seg.R);
    segs.push(seg);
  }
  return segs;
}

/**
 * Split the distance to a bone into an AXIAL overshoot past the segment ends and a
 * PERPENDICULAR component. Weights fall off sharply in the axial direction (so a vertex knows
 * which bone it belongs to along the limb) and gently in the perpendicular one (so nearby
 * limbs/torso still share influence).
 * Writes into `_op` to avoid allocating in the inner loop.
 */
const _op = { o: 0, d: 0 };
function segDist(px, py, pz, s) {
  const rx = px - s.a.x, ry = py - s.a.y, rz = pz - s.a.z;
  const t = (rx * s.dx + ry * s.dy + rz * s.dz) / s.len2;
  // perpendicular distance to the INFINITE line (unclamped t removes the whole axial part)
  const cx = rx - s.dx * t, cy = ry - s.dy * t, cz = rz - s.dz * t;
  _op.d = Math.sqrt(cx * cx + cy * cy + cz * cz);
  _op.o = t < 0 ? -t * s.len : t > 1 ? (t - 1) * s.len : 0;
  return _op;
}

function distToSeg(px, py, pz, s) {
  const r = segDist(px, py, pz, s);
  return Math.sqrt(r.d * r.d + r.o * r.o);
}

function autoSkin(B, segs, boneList) {
  const nB = boneList.length;
  const boneIndex = new Map();
  boneList.forEach((b, i) => boneIndex.set(b.name, i));
  const nG = B.ngx.length;
  const W = new Float32Array(nG * nB);

  const segByName = new Map();
  for (const s of segs) segByName.set(s.name, s);

  for (let g = 0; g < nG; g++) {
    const x = B.ngx[g], y = B.ngy[g], z = B.ngz[g];
    const part = B.ngPart[g];
    const allow = GROUP_BONES[part] || GROUP_BONES.torso;
    let total = 0;
    const base = g * nB;
    for (const name in allow) {
      const s = segByName.get(name);
      if (!s) continue;
      const bi = boneIndex.get(name);
      if (bi === undefined) continue;
      const r2 = segDist(x, y, z, s);
      const perp = r2.d, over = r2.o;
      const d2 = perp * perp + over * over;
      const dd = Math.max(Math.sqrt(d2), 1e-3);
      // axial cross-fade (bone-length scaled) x lateral cutoff x nearest-surface pull
      const axial = Math.exp(-over * over * s.invBlend2);
      const lateral = Math.exp(-d2 * s.invR2);
      const w = allow[name] * axial * lateral / (dd * dd * dd + 1e-6);
      if (w > 0) { W[base + bi] += w; total += w; }
    }
    if (total <= 0) {
      // never leave an orphan vertex — snap it to the nearest allowed bone
      let best = -1, bd = Infinity;
      for (const name in allow) {
        const s = segByName.get(name);
        if (!s) continue;
        const d = distToSeg(x, y, z, s);
        if (d < bd) { bd = d; best = boneIndex.get(name); }
      }
      if (best === undefined || best < 0) best = boneIndex.get('hips') || 0;
      W[base + best] = 1;
    } else {
      for (let i = 0; i < nB; i++) if (W[base + i] > 0) W[base + i] /= total;
    }
  }

  // ---- smooth the weight field across the surface so joints bend without collapsing ---------
  const adj = B.ngAdj;
  const tmp = new Float32Array(nG * nB);
  const ITER = 2, K = 0.45;
  for (let it = 0; it < ITER; it++) {
    tmp.set(W);
    for (let g = 0; g < nG; g++) {
      const nb = adj[g];
      if (!nb.length) continue;
      const base = g * nB;
      const inv = K / nb.length;
      for (let i = 0; i < nB; i++) {
        let acc = 0;
        for (let m = 0; m < nb.length; m++) acc += tmp[nb[m] * nB + i];
        W[base + i] = tmp[base + i] * (1 - K) + acc * inv;
      }
      // renormalise
      let s = 0;
      for (let i = 0; i < nB; i++) s += W[base + i];
      if (s > 1e-8) for (let i = 0; i < nB; i++) W[base + i] /= s;
    }
  }

  // ---- top 4 per unique point, then expand to vertices --------------------------------------
  const nV = B.px.length;
  const skinIndex = new Uint16Array(nV * 4);
  const skinWeight = new Float32Array(nV * 4);
  const gi = new Uint16Array(nG * 4);
  const gw = new Float32Array(nG * 4);
  for (let g = 0; g < nG; g++) {
    const base = g * nB;
    let i0 = 0, i1 = 0, i2 = 0, i3 = 0;
    let w0 = -1, w1 = -1, w2 = -1, w3 = -1;
    for (let i = 0; i < nB; i++) {
      const w = W[base + i];
      if (w <= 0) continue;
      if (w > w0) { w3 = w2; i3 = i2; w2 = w1; i2 = i1; w1 = w0; i1 = i0; w0 = w; i0 = i; }
      else if (w > w1) { w3 = w2; i3 = i2; w2 = w1; i2 = i1; w1 = w; i1 = i; }
      else if (w > w2) { w3 = w2; i3 = i2; w2 = w; i2 = i; }
      else if (w > w3) { w3 = w; i3 = i; }
    }
    w0 = Math.max(w0, 0); w1 = Math.max(w1, 0); w2 = Math.max(w2, 0); w3 = Math.max(w3, 0);
    let s = w0 + w1 + w2 + w3;
    if (s < 1e-8) { w0 = 1; s = 1; }
    const o = g * 4;
    gi[o] = i0; gi[o + 1] = i1; gi[o + 2] = i2; gi[o + 3] = i3;
    gw[o] = w0 / s; gw[o + 1] = w1 / s; gw[o + 2] = w2 / s; gw[o + 3] = w3 / s;
  }
  for (let v = 0; v < nV; v++) {
    const g = B.ng[v] * 4, o = v * 4;
    skinIndex[o] = gi[g]; skinIndex[o + 1] = gi[g + 1]; skinIndex[o + 2] = gi[g + 2]; skinIndex[o + 3] = gi[g + 3];
    skinWeight[o] = gw[g]; skinWeight[o + 1] = gw[g + 1]; skinWeight[o + 2] = gw[g + 2]; skinWeight[o + 3] = gw[g + 3];
  }
  return { skinIndex, skinWeight };
}

// ---------------------------------------------------------------------------------------------
// geometry assembly
// ---------------------------------------------------------------------------------------------

function assemble(B, nrm, col, skinIndex, skinWeight) {
  const nV = B.px.length;
  const pos = new Float32Array(nV * 3);
  const uv = new Float32Array(nV * 2);
  for (let i = 0; i < nV; i++) {
    pos[i * 3] = B.px[i]; pos[i * 3 + 1] = B.py[i]; pos[i * 3 + 2] = B.pz[i];
    uv[i * 2] = B.u[i]; uv[i * 2 + 1] = B.v[i];
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  if (skinIndex) {
    geo.setAttribute('skinIndex', new THREE.BufferAttribute(skinIndex, 4));
    geo.setAttribute('skinWeight', new THREE.BufferAttribute(skinWeight, 4));
  }

  let total = 0;
  for (const s of SLOTS) total += B.idx[s].length;
  const indices = total > 65535 ? new Uint32Array(total) : new Uint16Array(total);
  let off = 0;
  const groups = [];
  SLOTS.forEach((s, si) => {
    const arr = B.idx[s];
    for (let i = 0; i < arr.length; i++) indices[off + i] = arr[i];
    groups.push({ start: off, count: arr.length, materialIndex: si });
    off += arr.length;
  });
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  for (const g of groups) if (g.count > 0) geo.addGroup(g.start, g.count, g.materialIndex);
  return geo;
}

// ---------------------------------------------------------------------------------------------
// fallback material set (used when render/Materials.js is unavailable or incomplete)
// ---------------------------------------------------------------------------------------------

function fallbackMaterials(design) {
  const p = design.palette;
  const mk = (color, opts) => {
    const m = new THREE.MeshStandardMaterial({
      color: hexToColor(color, '#888888'),
      roughness: 0.62, metalness: 0.0, vertexColors: true,
      ...opts,
    });
    m.userData.procedural = true;
    return m;
  };
  return {
    skin: mk(p.skin, { roughness: 0.58, metalness: 0.0 }),
    cloth: mk(p.primary, { roughness: 0.78, metalness: 0.02 }),
    accent: mk(p.accent, { roughness: 0.42, metalness: 0.25 }),
    metal: mk(p.metal, { roughness: 0.28, metalness: 0.92 }),
    hair: mk(p.secondary, { roughness: 0.45, metalness: 0.05 }),
    emissive: mk(p.emissive, {
      roughness: 0.35, metalness: 0.0,
      emissive: hexToColor(p.emissive, '#7fd4ff'), emissiveIntensity: 2.4,
    }),
    eye: mk('#f4f7ff', { roughness: 0.12, metalness: 0.0 }),
  };
}

function resolveMaterials(set, design) {
  const fb = fallbackMaterials(design);
  if (!set) return fb;
  const out = {};
  for (const s of SLOTS) {
    const m = set[s];
    out[s] = (m && m.isMaterial) ? m : fb[s];
  }
  // dispose unused fallbacks
  for (const s of SLOTS) if (out[s] !== fb[s]) fb[s].dispose();
  return out;
}

export default buildRig;
