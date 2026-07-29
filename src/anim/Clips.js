// ---------------------------------------------------------------------------
// SMASH — shared animation library.   [agent: anim]  §4.2 / §4.3
// ---------------------------------------------------------------------------
// VIEW layer. Pure data + tiny authoring helpers — no three.js, no DOM.
//
// AXIS / SPACE CONTRACT  (Animator.js applies these, Rig.js must match)
// ---------------------------------------------------------------------------
//  * The character's REST POSE is a relaxed A-pose facing +X, +Y up.
//    Because facing is +X and up is +Y, the character's RIGHT side is +Z
//    (toward the camera) and their LEFT side is -Z.
//  * Every `rot` value in this file is a DELTA FROM REST, in DEGREES, Euler XYZ,
//    expressed in the PARENT bone's axes (Animator does `q = delta * restQ`).
//    So an all-zero pose == the rig's own A-pose, and a missing track == rest.
//  * Sign conventions (memorise these, everything below uses them):
//      rot.z  sagittal swing, CCW seen from the character's right (+Z).
//             - hanging limbs (thigh/shin/upperArm/forearm): +z swings the tip
//               FORWARD (+X), -z swings it BACK.
//             - upright chains (spine/neck/head): +z leans BACK, -z leans FWD.
//             - feet (point +X): +z = toes up, -z = plantar flex / toe-off.
//      rot.x  frontal plane. +x tilts the torso toward the character's RIGHT
//             (+Z); on a hanging limb +x swings the tip toward the LEFT (-Z),
//             so the RIGHT arm abducts with -x and the LEFT arm with +x.
//      rot.y  twist about vertical. +y turns the front (+X) toward -Z, i.e.
//             turns/twists to the character's LEFT.  -y opens toward camera.
//             +y on hips/chest also means "RIGHT shoulder/hip drives FORWARD".
//  * `pos` values are metres, added onto the bone's rest position, in the
//    parent's frame. Only used on `hips` (and rarely `chest`) — everything else
//    is rotation, so it retargets onto any silhouette.
//
// AUTHORING MODEL
// ---------------------------------------------------------------------------
//  Poses are named plain objects  { boneName: { r:[x,y,z], p:[x,y,z] } }.
//  Clips are timelines of poses; `makeClip` explodes them into the §4.2 track
//  format. Compose with `add` (sum, for cycles/deltas) and `merge` (override).
//  `mirror` flips a pose left<->right so a 2-step cycle is authored once.
// ---------------------------------------------------------------------------

/** Canonical bone list (§4.1). All rigs provide these. */
export const BONE_NAMES = [
  'root', 'hips', 'spineLow', 'spineMid', 'chest', 'neck', 'head',
  'clavL', 'upperArmL', 'forearmL', 'handL',
  'clavR', 'upperArmR', 'forearmR', 'handR',
  'thighL', 'shinL', 'footL',
  'thighR', 'shinR', 'footR',
];

/** Optional bones — animated procedurally (springs) by the Animator if present. */
export const OPTIONAL_BONES = [
  'propL', 'propR', 'hairA', 'hairB', 'capeA', 'capeB', 'scarfA', 'scarfB', 'tail',
];

// ---------------------------------------------------------------------------
// authoring helpers
// ---------------------------------------------------------------------------

/** rotation-only bone entry */
export const R = (x, y, z) => ({ r: [x, y, z] });
/** rotation + position bone entry */
export const RP = (x, y, z, px, py, pz) => ({ r: [x, y, z], p: [px, py, pz] });
/** position-only bone entry */
export const P = (px, py, pz) => ({ p: [px, py, pz] });

const ZERO3 = [0, 0, 0];

/** Channel-level override merge: later poses win per channel. */
export function merge(...poses) {
  const out = {};
  for (let i = 0; i < poses.length; i++) {
    const p = poses[i];
    if (!p) continue;
    for (const k in p) {
      const s = p[k];
      if (!s) continue;
      const d = out[k] || (out[k] = {});
      if (s.r) d.r = s.r;
      if (s.p) d.p = s.p;
    }
  }
  return out;
}

/** Channel-level SUM — the workhorse for cycles and attack deltas. */
export function add(...poses) {
  const out = {};
  for (let i = 0; i < poses.length; i++) {
    const p = poses[i];
    if (!p) continue;
    for (const k in p) {
      const s = p[k];
      if (!s) continue;
      const d = out[k] || (out[k] = {});
      if (s.r) {
        const a = d.r || ZERO3;
        d.r = [a[0] + s.r[0], a[1] + s.r[1], a[2] + s.r[2]];
      }
      if (s.p) {
        const a = d.p || ZERO3;
        d.p = [a[0] + s.p[0], a[1] + s.p[1], a[2] + s.p[2]];
      }
    }
  }
  return out;
}

/** Scale every channel of a pose (for easing a delta in/out by hand). */
export function scale(pose, k) {
  const out = {};
  for (const b in pose) {
    const s = pose[b]; const d = {};
    if (s.r) d.r = [s.r[0] * k, s.r[1] * k, s.r[2] * k];
    if (s.p) d.p = [s.p[0] * k, s.p[1] * k, s.p[2] * k];
    out[b] = d;
  }
  return out;
}

/** Linear blend between two poses (union of bones; missing side = rest). */
export function lerpPose(a, b, t) {
  const out = {};
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  for (const k of keys) {
    const s = (a && a[k]) || {}; const e = (b && b[k]) || {};
    const sr = s.r || ZERO3; const er = e.r || ZERO3;
    const sp = s.p || ZERO3; const ep = e.p || ZERO3;
    const d = { r: [sr[0] + (er[0] - sr[0]) * t, sr[1] + (er[1] - sr[1]) * t, sr[2] + (er[2] - sr[2]) * t] };
    if (s.p || e.p) d.p = [sp[0] + (ep[0] - sp[0]) * t, sp[1] + (ep[1] - sp[1]) * t, sp[2] + (ep[2] - sp[2]) * t];
    out[k] = d;
  }
  return out;
}

function mirrorName(n) {
  const last = n.charCodeAt(n.length - 1);
  if (last === 76 /* L */) return n.slice(0, -1) + 'R';
  if (last === 82 /* R */) return n.slice(0, -1) + 'L';
  return n;
}

/**
 * Reflect a pose across the sagittal plane (z -> -z): swaps L/R bones,
 * negates rot.x and rot.y, negates pos.z. Used to build the second half of a
 * locomotion cycle from the first.
 */
export function mirror(pose) {
  const out = {};
  for (const k in pose) {
    const s = pose[k]; const d = {};
    if (s.r) d.r = [-s.r[0], -s.r[1], s.r[2]];
    if (s.p) d.p = [s.p[0], s.p[1], -s.p[2]];
    out[mirrorName(k)] = d;
  }
  return out;
}

/**
 * Build a §4.2 clip from a timeline of poses.
 *
 * makeClip({
 *   frames: 24, loop:false, blendIn:4,
 *   base: STANCE,                      // merged UNDER every key (optional)
 *   keys: [ [frame, pose, easeForSegmentStartingHere], ... ],
 *   lerp: 'linear'|'step',             // optional, whole clip
 *   ease: 'smooth',                    // default segment ease
 *   tracks: { bone: {rot:[...]} },     // optional raw track overrides
 * })
 */
export function makeClip(spec) {
  const {
    frames: framesIn, loop = false, wrap = true, blendIn = 4,
    base = null, keys = [], lerp = null, ease = 'smooth',
    tracks: extra = null, additive = false, name = '',
  } = spec;

  const resolved = [];
  let last = 0;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const f = k[0];
    if (f > last) last = f;
    resolved.push([f, base ? merge(base, k[1]) : (k[1] || {}), k[2] || ease]);
  }
  const frames = Math.max(framesIn || 0, last, 1);

  const bones = new Set();
  for (let i = 0; i < resolved.length; i++) for (const b in resolved[i][1]) bones.add(b);

  const tracks = {};
  for (const bone of bones) {
    const rot = []; const pos = []; const eases = [];
    let anyRot = false; let anyPos = false;
    for (let i = 0; i < resolved.length; i++) {
      const f = resolved[i][0];
      const e = resolved[i][1][bone];
      const r = e && e.r; const p = e && e.p;
      rot.push([f, r ? r[0] : 0, r ? r[1] : 0, r ? r[2] : 0]);
      pos.push([f, p ? p[0] : 0, p ? p[1] : 0, p ? p[2] : 0]);
      if (r) anyRot = true;
      if (p) anyPos = true;
      eases.push(resolved[i][2]);
    }
    const t = {};
    if (anyRot) t.rot = rot;
    if (anyPos) t.pos = pos;
    if (lerp) t.lerp = lerp;
    t.eases = eases;
    tracks[bone] = t;
  }
  if (extra) for (const b in extra) tracks[b] = Object.assign(tracks[b] || {}, extra[b]);

  return { name, frames, loop, wrap, blendIn, additive, tracks };
}

/** Additive layer clip (flinch / breathe / quiver). Sampled on top of the base. */
export function makeAdditive(spec) {
  return makeClip(Object.assign({ blendIn: 0 }, spec, { additive: true }));
}

// ---------------------------------------------------------------------------
// POSE LIBRARY
// ---------------------------------------------------------------------------

/**
 * Neutral fighting stance. Hips open toward camera (-y), shoulders counter-
 * rotated back to near-profile, head looking down-range at +X: the classic
 * fighting-game "spiral" that keeps the face readable and the pose alive.
 */
export const STANCE = {
  hips: RP(0, -20, 0, 0, -0.02, 0),
  spineLow: R(0, 7, -3),
  spineMid: R(0, 6, -3),
  chest: R(0, 5, -2),
  neck: R(0, 2, 5),
  head: R(0, 2, 2),
  clavR: R(0, 5, -3),
  upperArmR: R(-10, 0, 14),
  forearmR: R(0, -12, 52),
  handR: R(0, 0, 8),
  clavL: R(0, -4, -2),
  upperArmL: R(8, 0, 2),
  forearmL: R(0, 14, 44),
  handL: R(0, 0, 6),
  thighR: R(-3, 0, 9),
  shinR: R(0, 0, -15),
  footR: R(0, 0, 6),
  thighL: R(4, 0, -7),
  shinL: R(0, 0, -13),
  footL: R(0, 0, 8),
};

/** stance + deltas (the common case for attack poses) */
const g = (o) => add(STANCE, o);
/** stance with channels replaced (for poses that redefine the whole body) */
const sm = (o) => merge(STANCE, o);

/** Airborne neutral: legs trail apart, arms out for balance, torso open. */
export const AIR = {
  hips: RP(0, -16, 0, 0, 0.01, 0),
  spineLow: R(0, 6, 2),
  spineMid: R(0, 5, 2),
  chest: R(0, 4, 1),
  neck: R(0, 2, 3),
  head: R(0, 3, 0),
  clavR: R(-4, 4, -6),
  upperArmR: R(-24, 0, 34),
  forearmR: R(0, -18, 40),
  handR: R(0, 0, 10),
  clavL: R(4, -3, -5),
  upperArmL: R(22, 0, -26),
  forearmL: R(0, 20, 34),
  handL: R(0, 0, 8),
  thighR: R(-6, 0, 26),
  shinR: R(0, 0, -34),
  footR: R(0, 0, -14),
  thighL: R(7, 0, -18),
  shinL: R(0, 0, -46),
  footL: R(0, 0, -20),
};
const a = (o) => add(AIR, o);
/** airborne base with channels replaced */
const am = (o) => merge(AIR, o);

/** Deep crouch — hips sunk, spine curled, chin up so the face still reads. */
export const CROUCH_POSE = sm({
  hips: RP(0, -26, 0, -0.02, -0.34, 0),
  spineLow: R(0, 9, -15),
  spineMid: R(0, 7, -11),
  chest: R(0, 6, -8),
  neck: R(0, 2, 14),
  head: R(0, 3, 10),
  clavR: R(2, 6, -6),
  upperArmR: R(-16, 0, 30),
  forearmR: R(0, -14, 74),
  handR: R(0, 0, 12),
  clavL: R(-2, -5, -4),
  upperArmL: R(14, 0, 18),
  forearmL: R(0, 16, 66),
  handL: R(0, 0, 10),
  thighR: R(-8, 0, 54),
  shinR: R(0, 0, -96),
  footR: R(0, 0, 42),
  thighL: R(9, 0, 44),
  shinL: R(0, 0, -88),
  footL: R(0, 0, 40),
});

/** Flat on the back, head toward -X, feet toward +X. hips.p drops to the deck. */
export const LIE = {
  hips: RP(0, -20, 88, -0.24, -0.70, 0),
  spineLow: R(0, 8, 4),
  spineMid: R(0, 6, 3),
  chest: R(0, 6, 2),
  neck: R(0, 4, -14),
  head: R(0, 6, -10),
  clavR: R(-6, 2, -8),
  upperArmR: R(-13, 0, -6),
  forearmR: R(0, -10, 18),
  handR: R(0, 0, 6),
  clavL: R(6, -2, -6),
  upperArmL: R(11, 0, -2),
  forearmL: R(0, 12, 14),
  handL: R(0, 0, 4),
  thighR: R(-3, 0, -2),
  shinR: R(0, 0, -7),
  footR: R(0, 0, -12),
  thighL: R(4, 0, -7),
  shinL: R(0, 0, -3),
  footL: R(0, 0, -10),
};

// --------------------------------------------------------------- locomotion
// Cycle poses are authored as DELTAS on top of a locomotion base, right leg
// leading; the second half of every cycle is `mirror()` of the first.

const WALK_BASE = {
  hips: RP(0, -14, 0, 0, -0.01, 0),
  spineLow: R(0, 5, -4),
  spineMid: R(0, 4, -4),
  chest: R(0, 3, -3),
  neck: R(0, 2, 6),
  head: R(0, 3, 2),
  clavR: R(0, 3, -2),
  upperArmR: R(-7, 0, 6),
  forearmR: R(0, -10, 30),
  handR: R(0, 0, 6),
  clavL: R(0, -3, -1),
  upperArmL: R(6, 0, 4),
  forearmL: R(0, 12, 28),
  handL: R(0, 0, 5),
  thighR: R(-2, 0, 0),
  shinR: R(0, 0, -7),
  footR: R(0, 0, 2),
  thighL: R(3, 0, 0),
  shinL: R(0, 0, -7),
  footL: R(0, 0, 2),
};

// contact: right heel strikes forward, left toe pushing off behind
const W_CONTACT = {
  hips: RP(3, 9, 0, 0, -0.012, 0),
  chest: R(0, -9, 0), head: R(0, 5, 0),
  thighR: R(0, 0, 26), shinR: R(0, 0, -5), footR: R(0, 0, 14),
  thighL: R(0, 0, -24), shinL: R(0, 0, -26), footL: R(0, 0, -26),
  clavR: R(0, -4, 0), upperArmR: R(0, 0, -22), forearmR: R(0, 0, 8),
  clavL: R(0, 4, 0), upperArmL: R(0, 0, 24), forearmL: R(0, 0, 10),
};
// down: weight absorbed on the lead leg, hips at their lowest
const W_DOWN = {
  hips: RP(4, 5, 0, 0, -0.045, 0),
  spineLow: R(0, 0, -2), chest: R(0, -5, 0), head: R(0, 3, 1),
  thighR: R(0, 0, 14), shinR: R(0, 0, -22), footR: R(0, 0, 2),
  thighL: R(0, 0, -30), shinL: R(0, 0, -16), footL: R(0, 0, -20),
  upperArmR: R(0, 0, -12), upperArmL: R(0, 0, 14),
};
// pass: swing leg under the body, hips rising
const W_PASS = {
  hips: RP(-3, 0, 0, 0, 0.012, 0),
  chest: R(0, 0, 0), head: R(0, 0, 0),
  thighR: R(0, 0, -1), shinR: R(0, 0, -5), footR: R(0, 0, 0),
  thighL: R(0, 0, -2), shinL: R(0, 0, -48), footL: R(0, 0, -8),
  upperArmR: R(0, 0, 0), upperArmL: R(0, 0, 0),
};
// up: toe-off, hips at their highest
const W_UP = {
  hips: RP(-4, -5, 0, 0, 0.026, 0),
  chest: R(0, 5, 0), head: R(0, -2, 0),
  thighR: R(0, 0, -14), shinR: R(0, 0, -9), footR: R(0, 0, -24),
  thighL: R(0, 0, 15), shinL: R(0, 0, -30), footL: R(0, 0, 0),
  upperArmR: R(0, 0, 9), upperArmL: R(0, 0, -9),
};

const RUN_BASE = {
  hips: RP(0, -12, 0, 0.03, -0.03, 0),
  spineLow: R(0, 5, -11),
  spineMid: R(0, 4, -10),
  chest: R(0, 4, -7),
  neck: R(0, 2, 16),
  head: R(0, 3, 6),
  clavR: R(-2, 4, -8),
  upperArmR: R(-9, 0, 10),
  forearmR: R(0, -14, 86),
  handR: R(0, 0, 10),
  clavL: R(2, -4, -7),
  upperArmL: R(8, 0, 6),
  forearmL: R(0, 16, 82),
  handL: R(0, 0, 9),
  thighR: R(-2, 0, 6),
  shinR: R(0, 0, -14),
  footR: R(0, 0, 0),
  thighL: R(3, 0, 4),
  shinL: R(0, 0, -14),
  footL: R(0, 0, 0),
};

const N_CONTACT = {
  hips: RP(5, 15, 0, 0, -0.02, 0),
  spineLow: R(0, 0, -3), chest: R(0, -15, 0), head: R(0, 9, 0),
  thighR: R(0, 0, 44), shinR: R(0, 0, -22), footR: R(0, 0, 16),
  thighL: R(0, 0, -40), shinL: R(0, 0, -18), footL: R(0, 0, -34),
  clavR: R(0, -7, 0), upperArmR: R(-4, 0, -44), forearmR: R(0, 0, 14),
  clavL: R(0, 7, 0), upperArmL: R(4, 0, 46), forearmL: R(0, 0, 12),
};
const N_DOWN = {
  hips: RP(7, 9, 0, 0, -0.075, 0),
  spineLow: R(0, 0, -6), chest: R(0, -9, 0), head: R(0, 6, 2),
  thighR: R(0, 0, 24), shinR: R(0, 0, -46), footR: R(0, 0, 4),
  thighL: R(0, 0, -50), shinL: R(0, 0, -26), footL: R(0, 0, -28),
  upperArmR: R(0, 0, -24), upperArmL: R(0, 0, 26),
};
const N_PASS = {
  hips: RP(-5, 0, 0, 0, 0.055, 0),
  chest: R(0, 0, 0), head: R(0, 0, 0),
  thighR: R(0, 0, -22), shinR: R(0, 0, -16), footR: R(0, 0, -32),
  thighL: R(0, 0, 8), shinL: R(0, 0, -104), footL: R(0, 0, -14),
  upperArmR: R(0, 0, 4), upperArmL: R(0, 0, -4),
};
const N_UP = {
  hips: RP(-7, -9, 0, 0, 0.075, 0),
  chest: R(0, 9, 0), head: R(0, -5, 0),
  thighR: R(0, 0, -44), shinR: R(0, 0, -26), footR: R(0, 0, -30),
  thighL: R(0, 0, 40), shinL: R(0, 0, -72), footL: R(0, 0, -6),
  upperArmR: R(0, 0, 30), upperArmL: R(0, 0, -32),
};

const wk = (p) => add(WALK_BASE, p);
const rn = (p) => add(RUN_BASE, p);

// ---------------------------------------------------------------------------
// CLIPS
// ---------------------------------------------------------------------------

export const clips = {

  // ------------------------------------------------------------- locomotion
  /** 96f breathing loop with a weight shift so it never looks locked. */
  idle: makeClip({
    frames: 96, loop: true, blendIn: 6, name: 'idle',
    keys: [
      [0, g({})],
      [16, g({ // inhale: chest opens, shoulders lift, hips float up
        hips: P(0, 0.012, 0), spineLow: R(0, 0, 1.5), spineMid: R(0, 0, 1.5), chest: R(0, 0, 2),
        clavR: R(-2.5, 0, 0), clavL: R(2.5, 0, 0), neck: R(0, 0, -1.5), head: R(0, -1, -1),
        upperArmR: R(-2, 0, 1), upperArmL: R(2, 0, 1),
      })],
      [34, g({ // exhale + settle onto the front foot
        hips: RP(0, 2, 0, 0, -0.014, 0.012), spineLow: R(0, 0, -1),
        chest: R(0, -1, -1), head: R(0, 2, 1),
        thighR: R(0, 0, 3), shinR: R(0, 0, -4), thighL: R(0, 0, -2),
        forearmR: R(0, 0, 3), forearmL: R(0, 0, 2),
      })],
      [52, g({ // weight shift onto the back foot, hips swing away from camera
        hips: RP(-2, -5, 0, 0, -0.006, -0.02), spineLow: R(0, 2, 1), spineMid: R(0, 1, 1),
        chest: R(0, 2, 1), neck: R(0, -2, 0), head: R(0, -3, 1),
        thighR: R(0, 0, -4), shinR: R(0, 0, 3), thighL: R(0, 0, 4), shinL: R(0, 0, -5),
        clavR: R(1, 0, 2), upperArmR: R(3, 0, -4), upperArmL: R(-2, 0, 3),
      })],
      [70, g({ // inhale again, smaller
        hips: P(0, 0.008, -0.006), spineMid: R(0, 0, 1), chest: R(0, -1, 1.5),
        clavR: R(-1.5, 0, 0), clavL: R(1.5, 0, 0), head: R(0, 1, -1),
        forearmR: R(0, 0, -3), forearmL: R(0, 0, -2),
      })],
      [96, g({})],
    ],
  }),

  /** 2-step walk: contact / down / pass / up, mirrored. */
  walk: makeClip({
    frames: 40, loop: true, blendIn: 5, name: 'walk',
    keys: [
      [0, wk(W_CONTACT)], [5, wk(W_DOWN)], [10, wk(W_PASS)], [15, wk(W_UP)],
      [20, wk(mirror(W_CONTACT))], [25, wk(mirror(W_DOWN))],
      [30, wk(mirror(W_PASS))], [35, wk(mirror(W_UP))],
      [40, wk(W_CONTACT)],
    ],
  }),

  /** 2-step run: bigger stride, airborne pass, forward lean baked in. */
  run: makeClip({
    frames: 32, loop: true, blendIn: 4, name: 'run',
    keys: [
      [0, rn(N_CONTACT)], [4, rn(N_DOWN)], [8, rn(N_PASS)], [12, rn(N_UP)],
      [16, rn(mirror(N_CONTACT))], [20, rn(mirror(N_DOWN))],
      [24, rn(mirror(N_PASS))], [28, rn(mirror(N_UP))],
      [32, rn(N_CONTACT)],
    ],
  }),

  /** Explosive dash-start: one coil frame, then a low driving push into run. */
  dash: makeClip({
    frames: 12, blendIn: 2, name: 'dash',
    keys: [
      [0, g({ hips: P(-0.03, -0.05, 0), spineLow: R(0, 0, 4), thighR: R(0, 0, -6), shinL: R(0, 0, -14) }), 'snap'],
      [2, add(RUN_BASE, N_DOWN, { // load the back leg, torso already committed
        hips: RP(0, 6, 0, -0.02, -0.06, 0), spineLow: R(0, 0, -10), spineMid: R(0, 0, -8),
        neck: R(0, 0, 10), head: R(0, 4, 4),
        thighL: R(0, 0, -22), shinL: R(0, 0, 26), footL: R(0, 0, -30),
        upperArmR: R(0, 0, -30), upperArmL: R(0, 0, 26),
      }), 'out'],
      [6, add(RUN_BASE, N_UP, { hips: P(0.02, 0.01, 0), spineLow: R(0, 0, -4) })],
      [12, rn(N_CONTACT)],
    ],
  }),

  /** Skid stop: heels dug in, torso whipping back, arms flung out. */
  brake: makeClip({
    frames: 12, blendIn: 3, name: 'brake',
    keys: [
      [0, add(RUN_BASE, N_CONTACT)],
      [3, g({ // heel dig, weight slams back
        hips: RP(4, 6, 0, -0.05, -0.10, 0), spineLow: R(0, 0, 16), spineMid: R(0, 0, 12), chest: R(0, -8, 8),
        neck: R(0, 0, -8), head: R(0, 8, -6),
        clavR: R(-8, 0, 0), clavL: R(8, 0, 0),
        upperArmR: R(-34, 0, -30), forearmR: R(0, 0, -20),
        upperArmL: R(30, 0, -24), forearmL: R(0, 0, -16),
        thighR: R(0, 0, 40), shinR: R(0, 0, -18), footR: R(0, 0, 26),
        thighL: R(0, 0, -20), shinL: R(0, 0, -34), footL: R(0, 0, -14),
      }), 'over'],
      [7, g({ hips: RP(2, 2, 0, -0.01, -0.05, 0), spineLow: R(0, 0, 4), upperArmR: R(-10, 0, -8), upperArmL: R(8, 0, -6), thighR: R(0, 0, 14), shinR: R(0, 0, -6) })],
      [12, g({})],
    ],
  }),

  /** Pivot: head and chest lead, hips follow, weight drops. */
  turn: makeClip({
    frames: 8, blendIn: 2, name: 'turn',
    keys: [
      [0, g({})],
      [2, g({ hips: RP(0, 14, 0, 0, -0.03, 0), chest: R(0, 22, 0), neck: R(0, 8, 0), head: R(0, 14, 0), upperArmR: R(0, 0, -14), upperArmL: R(0, 0, 12) }), 'snap'],
      [5, g({ hips: RP(0, 26, 0, 0, -0.045, 0), spineLow: R(0, -6, -4), chest: R(0, -6, 0), head: R(0, -10, 0), thighR: R(0, 0, -12), thighL: R(0, 0, 14), shinL: R(0, 0, -18) }), 'out'],
      [8, g({ hips: R(0, 8, 0), chest: R(0, -2, 0) })],
    ],
  }),

  /** Hold-style: frame 0 IS the crouch (the state re-enters and restarts). */
  crouch: makeClip({
    frames: 12, blendIn: 3, name: 'crouch',
    keys: [
      [0, CROUCH_POSE],
      [5, add(CROUCH_POSE, { hips: P(0, -0.015, 0), spineLow: R(0, 0, -2), head: R(0, 0, 2) })],
      [12, add(CROUCH_POSE, { hips: P(0, -0.005, 0) })],
    ],
  }),

  /** 4f of coil — arms swing down and back, head drops, ankles load. */
  jumpsquat: makeClip({
    frames: 8, blendIn: 2, name: 'jumpsquat',
    keys: [
      [0, g({})],
      [1, g({ hips: P(0, -0.06, 0), thighR: R(0, 0, 12), shinR: R(0, 0, -20), thighL: R(0, 0, 10), shinL: R(0, 0, -18), upperArmR: R(0, 0, -12), upperArmL: R(0, 0, -10) }), 'out'],
      [3, g({ // deepest coil
        hips: RP(0, 4, 0, -0.01, -0.20, 0), spineLow: R(0, 0, -14), spineMid: R(0, 0, -10), chest: R(0, 0, -8),
        neck: R(0, 0, 10), head: R(0, 2, 6),
        clavR: R(6, -6, 0), clavL: R(-6, 6, 0),
        upperArmR: R(-6, 0, -42), forearmR: R(0, 0, -30), upperArmL: R(6, 0, -46), forearmL: R(0, 0, -28),
        thighR: R(0, 0, 40), shinR: R(0, 0, -74), footR: R(0, 0, 34),
        thighL: R(0, 0, 34), shinL: R(0, 0, -70), footL: R(0, 0, 32),
      })],
      [8, g({ hips: P(0, -0.18, 0), thighR: R(0, 0, 36), shinR: R(0, 0, -68), thighL: R(0, 0, 30), shinL: R(0, 0, -64) })],
    ],
  }),

  /** Launch: full extension at frame 0-3, then tuck, then float-ready. */
  jump: makeClip({
    frames: 26, blendIn: 2, name: 'jump',
    keys: [
      [0, g({ // explosive extension, arms thrown up
        hips: RP(0, -4, 0, 0, 0.05, 0), spineLow: R(0, 0, 6), spineMid: R(0, 0, 5), chest: R(0, 0, 4),
        neck: R(0, 0, -6), head: R(0, 0, -4),
        clavR: R(-10, 0, 0), clavL: R(10, 0, 0),
        upperArmR: R(-14, 0, 78), forearmR: R(0, 0, -26), upperArmL: R(12, 0, 70), forearmL: R(0, 0, -22),
        thighR: R(0, 0, -12), shinR: R(0, 0, 14), footR: R(0, 0, -34),
        thighL: R(0, 0, -16), shinL: R(0, 0, 12), footL: R(0, 0, -36),
      }), 'out'],
      [5, g({ // apex of the stretch, slight overshoot
        hips: P(0, 0.06, 0), spineLow: R(0, 0, 8), chest: R(0, 0, 5),
        clavR: R(-12, 0, 0), clavL: R(12, 0, 0),
        upperArmR: R(-18, 0, 96), upperArmL: R(16, 0, 88), forearmR: R(0, 0, -34), forearmL: R(0, 0, -30),
        thighR: R(0, 0, -18), shinR: R(0, 0, 12), footR: R(0, 0, -40),
        thighL: R(0, 0, -22), shinL: R(0, 0, 10), footL: R(0, 0, -42),
      }), 'over'],
      [13, a({ hips: P(0, 0.02, 0), thighR: R(0, 0, 18), shinR: R(0, 0, -30), thighL: R(0, 0, 10), shinL: R(0, 0, -24), upperArmR: R(0, 0, 20), upperArmL: R(0, 0, 16) })],
      [26, a({})],
    ],
  }),

  /** Double jump: a scissor-kick flourish with a body twist. */
  doubleJump: makeClip({
    frames: 26, blendIn: 2, name: 'doubleJump',
    keys: [
      [0, a({ hips: R(0, 0, -22), thighR: R(0, 0, 30), shinR: R(0, 0, -50), thighL: R(0, 0, 22), shinL: R(0, 0, -46), upperArmR: R(0, 0, -30), upperArmL: R(0, 0, -26) }), 'snap'],
      [5, a({ // kick out and up
        hips: RP(0, -10, 18, 0, 0.04, 0), spineLow: R(0, 0, 8), chest: R(0, 0, 6), head: R(0, 0, -6),
        clavR: R(-12, 0, 0), clavL: R(12, 0, 0),
        upperArmR: R(-16, 0, 84), upperArmL: R(14, 0, 76), forearmR: R(0, 0, -30), forearmL: R(0, 0, -26),
        thighR: R(0, 0, 48), shinR: R(0, 0, -16), footR: R(0, 0, -20),
        thighL: R(0, 0, -44), shinL: R(0, 0, -30), footL: R(0, 0, -18),
      }), 'out'],
      [12, a({ hips: R(0, -4, 6), thighR: R(0, 0, -18), shinR: R(0, 0, -20), thighL: R(0, 0, 24), shinL: R(0, 0, -34), upperArmR: R(0, 0, 24), upperArmL: R(0, 0, 20) })],
      [26, a({})],
    ],
  }),

  /** Airborne float loop — slow drift so nothing is ever static in the air. */
  fall: makeClip({
    frames: 48, loop: true, blendIn: 6, name: 'fall',
    keys: [
      [0, a({})],
      [12, a({ hips: RP(0, -3, 0, 0, 0.008, 0), chest: R(0, 0, 2), head: R(0, -2, 1), clavR: R(-3, 0, 0), clavL: R(3, 0, 0), upperArmR: R(-6, 0, 8), upperArmL: R(6, 0, -6), thighR: R(0, 0, 6), shinR: R(0, 0, -8), thighL: R(0, 0, -5), shinL: R(0, 0, 6) })],
      [24, a({ hips: R(0, 3, 0), chest: R(0, 0, -1), head: R(0, 3, -1), upperArmR: R(4, 0, -6), upperArmL: R(-4, 0, 5), thighR: R(0, 0, -5), shinR: R(0, 0, 5), thighL: R(0, 0, 7), shinL: R(0, 0, -9) })],
      [36, a({ hips: P(0, -0.006, 0), upperArmR: R(-3, 0, 4), upperArmL: R(3, 0, -3), thighR: R(0, 0, 3), thighL: R(0, 0, -3) })],
      [48, a({})],
    ],
  }),

  /** Landing absorb — impact at frame 0, deepest at 2, recovered by 9. */
  land: makeClip({
    frames: 16, blendIn: 2, name: 'land',
    keys: [
      [0, g({ hips: P(0, -0.10, 0), spineLow: R(0, 0, -10), thighR: R(0, 0, 26), shinR: R(0, 0, -44), thighL: R(0, 0, 22), shinL: R(0, 0, -40), upperArmR: R(-10, 0, -18), upperArmL: R(10, 0, -14) }), 'out'],
      [2, g({ // deepest absorb
        hips: RP(0, 6, 0, 0.01, -0.24, 0), spineLow: R(0, 0, -20), spineMid: R(0, 0, -14), chest: R(0, -4, -10),
        neck: R(0, 0, 16), head: R(0, 4, 10),
        clavR: R(8, -4, 0), clavL: R(-8, 4, 0),
        upperArmR: R(-20, 0, -34), forearmR: R(0, 0, 18), upperArmL: R(18, 0, -30), forearmL: R(0, 0, 16),
        thighR: R(0, 0, 50), shinR: R(0, 0, -86), footR: R(0, 0, 40),
        thighL: R(0, 0, 44), shinL: R(0, 0, -80), footL: R(0, 0, 38),
      })],
      [6, g({ hips: P(0, -0.09, 0), spineLow: R(0, 0, -8), thighR: R(0, 0, 22), shinR: R(0, 0, -38), thighL: R(0, 0, 18), shinL: R(0, 0, -34), upperArmR: R(0, 0, -10), upperArmL: R(0, 0, -8) }), 'out'],
      [10, g({ hips: P(0, 0.012, 0), spineLow: R(0, 0, 2) }), 'over'],
      [16, g({})],
    ],
  }),

  // -------------------------------------------------------------- defensive
  /** Hold-style brace (SHIELD and SHIELD_STUN both restart this clip at 0). */
  shield: makeClip({
    frames: 14, blendIn: 3, name: 'shield',
    keys: [
      [0, SHIELD_POSE()],
      [6, SHIELD_POSE({ hips: P(0, -0.02, 0), spineLow: R(0, 0, -3), neck: R(0, 0, 3), forearmR: R(0, 0, 5), forearmL: R(0, 0, 4), thighR: R(0, 0, 5), shinR: R(0, 0, -7) })],
      [14, SHIELD_POSE({ hips: P(0, -0.008, 0), forearmR: R(0, 0, 2), forearmL: R(0, 0, 1.5) })],
    ],
  }),

  /** 3s of stagger: whiplash, arms fly out, then a drunken wobble. */
  shieldBreak: makeClip({
    frames: 56, blendIn: 2, name: 'shieldBreak',
    keys: [
      [0, g({ hips: P(0, 0.02, 0), spineLow: R(0, 0, 14), neck: R(0, 0, -22), head: R(0, 0, -18), upperArmR: R(-20, 0, -20), upperArmL: R(18, 0, -18) }), 'snap'],
      [6, sm({ // launched, spine arched hard, limbs limp and trailing
        hips: RP(0, -22, -12, 0, 0.10, 0), spineLow: R(0, 6, 30), spineMid: R(0, 5, 24), chest: R(0, 5, 18),
        neck: R(0, 0, -34), head: R(0, 6, -28),
        clavR: R(-16, -6, 0), upperArmR: R(-52, 0, -46), forearmR: R(0, 0, 24), handR: R(0, 0, -18),
        clavL: R(16, 6, 0), upperArmL: R(48, 0, -40), forearmL: R(0, 0, 20), handL: R(0, 0, -16),
        thighR: R(-10, 0, 22), shinR: R(0, 0, -46), footR: R(0, 0, -16),
        thighL: R(10, 0, 14), shinL: R(0, 0, -38), footL: R(0, 0, -14),
      }), 'out'],
      [16, sm({ // crash back down, knees buckle
        hips: RP(0, -14, -4, -0.02, -0.22, 0), spineLow: R(0, 6, -10), spineMid: R(0, 5, -6), chest: R(0, 5, -4),
        neck: R(0, 0, 12), head: R(0, 8, 10),
        upperArmR: R(-30, 0, -22), forearmR: R(0, 0, 30), upperArmL: R(28, 0, -18), forearmL: R(0, 0, 26),
        thighR: R(-8, 0, 44), shinR: R(0, 0, -80), footR: R(0, 0, 34),
        thighL: R(9, 0, 36), shinL: R(0, 0, -72), footL: R(0, 0, 32),
      })],
      [28, g({ hips: RP(8, 14, 0, -0.05, -0.10, 0), spineLow: R(0, 0, 8), neck: R(0, 0, -10), head: R(0, -16, -8), upperArmR: R(-24, 0, -16), upperArmL: R(20, 0, -12), thighR: R(0, 0, 16), shinL: R(0, 0, -20) })],
      [42, g({ hips: RP(-8, -16, 0, 0.04, -0.09, 0), spineLow: R(0, 0, 6), neck: R(0, 0, -8), head: R(0, 18, -6), upperArmR: R(-18, 0, -10), upperArmL: R(16, 0, -8), thighL: R(0, 0, 14), shinR: R(0, 0, -18) })],
      [56, g({ hips: RP(3, 6, 0, -0.01, -0.07, 0), spineLow: R(0, 0, 5), neck: R(0, 0, -6), head: R(0, -6, -4), upperArmR: R(-14, 0, -8), upperArmL: R(12, 0, -6) })],
    ],
  }),

  /** Forward roll: tuck into a ball, 360° about the hips, land in a crouch. */
  roll: makeClip({
    frames: 30, blendIn: 2, name: 'roll',
    keys: [
      [0, CROUCH_POSE, 'snap'],
      [4, sm({ // dive, hands lead
        hips: RP(0, -16, -70, 0.06, -0.42, 0), spineLow: R(0, 6, -26), spineMid: R(0, 5, -20), chest: R(0, 5, -14),
        neck: R(0, 0, 24), head: R(0, 4, 18),
        clavR: R(-6, 8, -8), upperArmR: R(-14, 0, 96), forearmR: R(0, -10, 26), handR: R(0, 0, 16),
        clavL: R(6, -6, -6), upperArmL: R(12, 0, 88), forearmL: R(0, 12, 24), handL: R(0, 0, 14),
        thighR: R(-6, 0, 74), shinR: R(0, 0, -108), footR: R(0, 0, 26),
        thighL: R(7, 0, 66), shinL: R(0, 0, -102), footL: R(0, 0, 24),
      }), 'linear'],
      [11, sm({
        hips: RP(0, -12, -168, 0.02, -0.56, 0), spineLow: R(0, 4, -34), spineMid: R(0, 4, -26), chest: R(0, 4, -18),
        neck: R(0, 0, 30), head: R(0, 3, 22),
        upperArmR: R(-10, 0, 120), forearmR: R(0, 0, 40), upperArmL: R(10, 0, 112), forearmL: R(0, 0, 38),
        thighR: R(-4, 0, 108), shinR: R(0, 0, -132), footR: R(0, 0, 30),
        thighL: R(5, 0, 100), shinL: R(0, 0, -128), footL: R(0, 0, 28),
      }), 'linear'],
      [19, sm({
        hips: RP(0, -14, -286, -0.02, -0.50, 0), spineLow: R(0, 5, -28), spineMid: R(0, 4, -22), chest: R(0, 4, -16),
        neck: R(0, 0, 26), head: R(0, 4, 20),
        upperArmR: R(-12, 0, 78), forearmR: R(0, 0, 46), upperArmL: R(12, 0, 72), forearmL: R(0, 0, 44),
        thighR: R(-5, 0, 92), shinR: R(0, 0, -120), footR: R(0, 0, 28),
        thighL: R(6, 0, 84), shinL: R(0, 0, -114), footL: R(0, 0, 26),
      }), 'linear'],
      [25, add(CROUCH_POSE, { hips: RP(0, 0, -360, 0, -0.06, 0), upperArmR: R(0, 0, -16), upperArmL: R(0, 0, -12) }), 'out'],
      [30, add(CROUCH_POSE, { hips: R(0, 0, -360), spineLow: R(0, 0, 4) })],
    ],
  }),

  /** Spotdodge: weave back and turn edge-on, then return. */
  spotdodge: makeClip({
    frames: 22, blendIn: 2, name: 'spotdodge',
    keys: [
      [0, g({}), 'snap'],
      [3, g({ hips: RP(0, -14, 0, -0.05, -0.14, 0), spineLow: R(0, 6, 10), chest: R(0, 8, 6), neck: R(0, 0, -8), head: R(0, 6, -4), upperArmR: R(-14, 0, 26), forearmR: R(0, 0, 30), upperArmL: R(12, 0, 18), forearmL: R(0, 0, 26), thighR: R(0, 0, 22), shinR: R(0, 0, -34), thighL: R(0, 0, 16), shinL: R(0, 0, -30) }), 'out'],
      [8, g({ hips: RP(0, -22, 0, -0.08, -0.19, 0), spineLow: R(0, 10, 14), spineMid: R(0, 6, 8), chest: R(0, 12, 8), neck: R(0, -2, -10), head: R(0, 10, -6), upperArmR: R(-18, 0, 34), forearmR: R(0, 0, 40), upperArmL: R(16, 0, 24), forearmL: R(0, 0, 34), thighR: R(0, 0, 28), shinR: R(0, 0, -44), thighL: R(0, 0, 20), shinL: R(0, 0, -38) })],
      [14, g({ hips: RP(0, -10, 0, -0.04, -0.12, 0), spineLow: R(0, 4, 6), chest: R(0, 6, 4), upperArmR: R(-8, 0, 18), upperArmL: R(8, 0, 12), thighR: R(0, 0, 16), shinR: R(0, 0, -26) }), 'out'],
      [22, g({})],
    ],
  }),

  /** Airdodge: hard tuck, one full rotation, uncurl into the fall pose. */
  airdodge: makeClip({
    frames: 32, blendIn: 2, name: 'airdodge',
    keys: [
      [0, a({}), 'snap'],
      [3, a({ hips: RP(0, -8, -40, 0, -0.05, 0), spineLow: R(0, 0, -22), spineMid: R(0, 0, -16), neck: R(0, 0, 18), head: R(0, 0, 14), upperArmR: R(6, 0, 34), forearmR: R(0, 0, 56), upperArmL: R(-6, 0, 40), forearmL: R(0, 0, 52), thighR: R(0, 0, 66), shinR: R(0, 0, -96), thighL: R(0, 0, 58), shinL: R(0, 0, -92) }), 'linear'],
      [11, a({ hips: RP(0, -8, -150, 0, -0.06, 0), spineLow: R(0, 0, -26), spineMid: R(0, 0, -18), neck: R(0, 0, 20), head: R(0, 0, 16), upperArmR: R(6, 0, 40), forearmR: R(0, 0, 64), upperArmL: R(-6, 0, 46), forearmL: R(0, 0, 60), thighR: R(0, 0, 78), shinR: R(0, 0, -112), thighL: R(0, 0, 70), shinL: R(0, 0, -108) }), 'linear'],
      [20, a({ hips: RP(0, -8, -284, 0, -0.04, 0), spineLow: R(0, 0, -20), neck: R(0, 0, 16), head: R(0, 0, 12), upperArmR: R(4, 0, 30), forearmR: R(0, 0, 50), upperArmL: R(-4, 0, 34), forearmL: R(0, 0, 46), thighR: R(0, 0, 60), shinR: R(0, 0, -90), thighL: R(0, 0, 54), shinL: R(0, 0, -86) }), 'out'],
      [26, a({ hips: R(0, 0, -360), upperArmR: R(0, 0, 8), upperArmL: R(0, 0, 6), thighR: R(0, 0, 12), shinR: R(0, 0, -16) }), 'over'],
      [32, a({ hips: R(0, 0, -360) })],
    ],
  }),

  /** Helpless: arms flail overhead, legs limp, slow sway. */
  helpless: makeClip({
    frames: 40, loop: true, blendIn: 4, name: 'helpless',
    keys: [
      [0, a({ hips: R(2, 0, 6), spineLow: R(0, 0, 10), neck: R(0, 0, -10), head: R(0, 0, -8), clavR: R(-14, 0, 0), clavL: R(14, 0, 0), upperArmR: R(-28, 0, 86), forearmR: R(0, 0, -30), upperArmL: R(26, 0, 78), forearmL: R(0, 0, -26), thighR: R(0, 0, 10), shinR: R(0, 0, -22), thighL: R(0, 0, -8), shinL: R(0, 0, -18) })],
      [10, a({ hips: R(-4, -8, 4), spineLow: R(0, 0, 8), head: R(0, -8, -6), upperArmR: R(-38, 0, 100), forearmR: R(0, 0, -46), upperArmL: R(18, 0, 66), forearmL: R(0, 0, -14), thighR: R(0, 0, 20), shinR: R(0, 0, -34), thighL: R(0, 0, -16), shinL: R(0, 0, -10) })],
      [20, a({ hips: R(0, 0, 6), spineLow: R(0, 0, 12), head: R(0, 4, -10), upperArmR: R(-22, 0, 76), forearmR: R(0, 0, -22), upperArmL: R(34, 0, 94), forearmL: R(0, 0, -40), thighR: R(0, 0, -10), shinR: R(0, 0, -16), thighL: R(0, 0, 18), shinL: R(0, 0, -30) })],
      [30, a({ hips: R(4, 8, 4), spineLow: R(0, 0, 8), head: R(0, 10, -6), upperArmR: R(-34, 0, 92), forearmR: R(0, 0, -38), upperArmL: R(20, 0, 70), forearmL: R(0, 0, -18), thighR: R(0, 0, 14), shinR: R(0, 0, -28), thighL: R(0, 0, -12), shinL: R(0, 0, -14) })],
      [40, a({ hips: R(2, 0, 6), spineLow: R(0, 0, 10), neck: R(0, 0, -10), head: R(0, 0, -8), clavR: R(-14, 0, 0), clavL: R(14, 0, 0), upperArmR: R(-28, 0, 86), forearmR: R(0, 0, -30), upperArmL: R(26, 0, 78), forearmL: R(0, 0, -26), thighR: R(0, 0, 10), shinR: R(0, 0, -22), thighL: R(0, 0, -8), shinL: R(0, 0, -18) })],
    ],
  }),

  // --------------------------------------------------------------- reactions
  /** Impact is frame 0 — arch, whiplash, limbs trailing, then a loose drift. */
  hitstun: makeClip({
    frames: 26, blendIn: 1, name: 'hitstun',
    keys: [
      [0, sm({
        hips: RP(0, -18, -6, -0.04, 0.01, 0), spineLow: R(0, 6, 22), spineMid: R(0, 5, 18), chest: R(0, 6, 14),
        neck: R(0, 0, -30), head: R(0, 8, -24),
        clavR: R(-14, -8, 0), upperArmR: R(-44, 0, -34), forearmR: R(0, 0, 30), handR: R(0, 0, -20),
        clavL: R(14, 8, 0), upperArmL: R(40, 0, -30), forearmL: R(0, 0, 26), handL: R(0, 0, -18),
        thighR: R(-8, 0, 34), shinR: R(0, 0, -54), footR: R(0, 0, -18),
        thighL: R(9, 0, 24), shinL: R(0, 0, -44), footL: R(0, 0, -16),
      }), 'out'],
      [4, sm({ // overshoot the arch, then it starts to trail
        hips: RP(0, -20, -10, -0.05, 0.02, 0), spineLow: R(0, 6, 28), spineMid: R(0, 5, 22), chest: R(0, 6, 17),
        neck: R(0, 0, -34), head: R(0, 10, -28),
        clavR: R(-16, -10, 0), upperArmR: R(-54, 0, -44), forearmR: R(0, 0, 36), handR: R(0, 0, -24),
        clavL: R(16, 10, 0), upperArmL: R(48, 0, -38), forearmL: R(0, 0, 32), handL: R(0, 0, -22),
        thighR: R(-9, 0, 42), shinR: R(0, 0, -66), footR: R(0, 0, -22),
        thighL: R(10, 0, 30), shinL: R(0, 0, -54), footL: R(0, 0, -20),
      }), 'over'],
      [12, sm({
        hips: RP(0, -16, -2, -0.03, 0, 0), spineLow: R(0, 6, 16), spineMid: R(0, 5, 12), chest: R(0, 5, 10),
        neck: R(0, 0, -22), head: R(0, 6, -18),
        clavR: R(-10, -5, 0), upperArmR: R(-34, 0, -20), forearmR: R(0, 0, 40), handR: R(0, 0, -14),
        clavL: R(10, 5, 0), upperArmL: R(30, 0, -16), forearmL: R(0, 0, 36), handL: R(0, 0, -12),
        thighR: R(-6, 0, 22), shinR: R(0, 0, -40), footR: R(0, 0, -14),
        thighL: R(7, 0, 16), shinL: R(0, 0, -32), footL: R(0, 0, -12),
      })],
      [26, sm({
        hips: RP(0, -16, 2, -0.02, 0, 0), spineLow: R(0, 6, 12), spineMid: R(0, 5, 9), chest: R(0, 5, 7),
        neck: R(0, 0, -16), head: R(0, 5, -12),
        upperArmR: R(-28, 0, -10), forearmR: R(0, 0, 44), upperArmL: R(26, 0, -8), forearmL: R(0, 0, 40),
        thighR: R(-5, 0, 16), shinR: R(0, 0, -32), thighL: R(6, 0, 10), shinL: R(0, 0, -26),
      })],
    ],
  }),

  /** Tumble: a full backward rotation with flailing limbs. */
  tumble: makeClip({
    frames: 40, loop: true, blendIn: 3, name: 'tumble',
    keys: [
      [0, tumblePose(0, 0)],
      [10, tumblePose(-90, 1)],
      [20, tumblePose(-180, 2)],
      [30, tumblePose(-270, 3)],
      [40, tumblePose(-360, 0)],
    ],
    lerp: 'linear',
  }),

  /** Crash down, bounce, settle flat on the back. */
  knockdown: makeClip({
    frames: 44, blendIn: 2, name: 'knockdown',
    keys: [
      [0, sm({ hips: RP(0, -26, 46, -0.12, -0.30, 0), spineLow: R(0, 6, 18), chest: R(0, 6, 12), neck: R(0, 0, -24), head: R(0, 8, -18), upperArmR: R(-46, 0, -30), upperArmL: R(42, 0, -26), thighR: R(-8, 0, 30), shinR: R(0, 0, -50), thighL: R(9, 0, 20), shinL: R(0, 0, -40) }), 'out'],
      [4, add(LIE, { hips: P(0, -0.02, 0), spineLow: R(0, 0, 6), neck: R(0, 0, -8), upperArmR: R(-10, 0, 14), upperArmL: R(8, 0, 12), thighR: R(0, 0, -14), thighL: R(0, 0, -10) }), 'out'],
      [9, add(LIE, { hips: P(0, 0.045, 0), spineLow: R(0, 0, -4), thighR: R(0, 0, 10), shinR: R(0, 0, -14), thighL: R(0, 0, 8), shinL: R(0, 0, -10), upperArmR: R(-6, 0, -8), upperArmL: R(6, 0, -6) })],
      [15, LIE, 'out'],
      [30, add(LIE, { chest: R(0, 0, 2), neck: R(0, 0, -3), upperArmR: R(-3, 0, 4), upperArmL: R(3, 0, 3) })],
      [44, LIE],
    ],
  }),

  /** Get-up: roll to the side, push off one hand, rise, settle. */
  getup: makeClip({
    frames: 28, blendIn: 3, name: 'getup',
    keys: [
      [0, LIE],
      [6, add(LIE, { hips: RP(0, 22, -18, 0.04, 0.10, 0), spineLow: R(0, 8, -14), chest: R(0, 8, -10), neck: R(0, 0, 16), head: R(0, 6, 12), upperArmR: R(20, 0, -46), forearmR: R(0, 0, 54), upperArmL: R(-16, 0, -30), thighR: R(0, 0, 44), shinR: R(0, 0, -70), thighL: R(0, 0, 30), shinL: R(0, 0, -54) }), 'out'],
      [13, sm({ // hips up into a deep crouch, one hand planted
        hips: RP(0, -18, 8, 0.02, -0.44, 0), spineLow: R(0, 10, -30), spineMid: R(0, 8, -22), chest: R(0, 8, -16),
        neck: R(0, 0, 30), head: R(0, 6, 22),
        clavR: R(-6, 10, -8), upperArmR: R(-16, 0, 104), forearmR: R(0, -10, 20), handR: R(0, 0, 20),
        clavL: R(6, -6, -6), upperArmL: R(16, 0, 34), forearmL: R(0, 14, 70), handL: R(0, 0, 12),
        thighR: R(-8, 0, 72), shinR: R(0, 0, -114), footR: R(0, 0, 42),
        thighL: R(9, 0, 60), shinL: R(0, 0, -104), footL: R(0, 0, 40),
      })],
      [20, add(CROUCH_POSE, { hips: P(0, 0.14, 0), spineLow: R(0, 0, 10), thighR: R(0, 0, -22), shinR: R(0, 0, 40), thighL: R(0, 0, -18), shinL: R(0, 0, 36), upperArmR: R(0, 0, -20), upperArmL: R(0, 0, -16) }), 'out'],
      [24, g({ hips: P(0, 0.03, 0), spineLow: R(0, 0, 5), chest: R(0, 0, 3) }), 'over'],
      [28, g({})],
    ],
  }),

  /**
   * Ledge hang. The sim puts the origin so the hands land at ~y + h*0.86 and
   * the ledge sits ~0.37u in FRONT of the fighter (Fighter.catchLedge).
   * Hold-style: LEDGE_CATCH -> LEDGE_HANG restarts the clip at frame 0.
   */
  ledgeHang: makeClip({
    frames: 26, blendIn: 4, name: 'ledgeHang',
    keys: [
      [0, LEDGE_POSE()],
      [7, add(LEDGE_POSE(), { hips: P(0.01, -0.03, 0), spineLow: R(0, 0, 3), thighR: R(0, 0, 8), shinR: R(0, 0, -10), thighL: R(0, 0, -6), head: R(0, 0, -3) }), 'out'],
      [16, add(LEDGE_POSE(), { hips: P(-0.005, 0.012, 0), spineLow: R(0, 0, -2), thighR: R(0, 0, -5), thighL: R(0, 0, 5), shinL: R(0, 0, -8) })],
      [26, LEDGE_POSE()],
    ],
  }),

  /** Held by an opponent: recoil, then struggle. */
  grabbed: makeClip({
    frames: 32, blendIn: 3, name: 'grabbed',
    keys: [
      [0, g({ hips: RP(0, 6, 0, -0.04, -0.02, 0), spineLow: R(0, 0, 10), neck: R(0, 0, -16), head: R(0, -6, -12), clavR: R(-10, -6, 0), upperArmR: R(-30, 0, 30), forearmR: R(0, 0, 40), clavL: R(10, 6, 0), upperArmL: R(28, 0, 24), forearmL: R(0, 0, 36), thighR: R(0, 0, 20), shinR: R(0, 0, -34), thighL: R(0, 0, 12), shinL: R(0, 0, -28) }), 'snap'],
      [9, g({ hips: RP(6, -12, 0, -0.02, -0.05, 0), spineLow: R(0, -6, 6), chest: R(0, -8, 4), head: R(0, 12, -8), upperArmR: R(-20, 0, 46), forearmR: R(0, 0, 52), upperArmL: R(34, 0, 10), forearmL: R(0, 0, 20), thighR: R(0, 0, 34), shinR: R(0, 0, -46), thighL: R(0, 0, -6), shinL: R(0, 0, -20) })],
      [18, g({ hips: RP(-6, 14, 0, -0.05, -0.01, 0), spineLow: R(0, 8, 12), chest: R(0, 10, 6), head: R(0, -14, -10), upperArmR: R(-36, 0, 14), forearmR: R(0, 0, 28), upperArmL: R(18, 0, 40), forearmL: R(0, 0, 48), thighR: R(0, 0, 8), shinR: R(0, 0, -22), thighL: R(0, 0, 26), shinL: R(0, 0, -40) })],
      [26, g({ hips: RP(5, -10, 0, -0.03, -0.04, 0), spineLow: R(0, -4, 8), chest: R(0, -6, 5), head: R(0, 10, -9), upperArmR: R(-24, 0, 38), forearmR: R(0, 0, 46), upperArmL: R(30, 0, 16), forearmL: R(0, 0, 26), thighR: R(0, 0, 28), shinR: R(0, 0, -40), thighL: R(0, 0, 4), shinL: R(0, 0, -24) })],
      [32, g({ hips: RP(0, 4, 0, -0.04, -0.02, 0), spineLow: R(0, 2, 10), neck: R(0, 0, -14), head: R(0, -4, -11), upperArmR: R(-30, 0, 28), forearmR: R(0, 0, 40), upperArmL: R(26, 0, 26), forearmL: R(0, 0, 38), thighR: R(0, 0, 18), shinR: R(0, 0, -32), thighL: R(0, 0, 14), shinL: R(0, 0, -30) })],
    ],
  }),

  /** Holding a victim: gripping arm out, braced legs, free arm cocked back. */
  grabHold: makeClip({
    frames: 24, blendIn: 3, name: 'grabHold',
    keys: [
      [0, GRAB_HOLD_POSE()],
      [8, add(GRAB_HOLD_POSE(), { hips: RP(0, 4, 0, 0.01, -0.02, 0), chest: R(0, 4, 0), upperArmR: R(0, 0, 5), forearmR: R(0, 0, -4), head: R(0, -2, 0) })],
      [16, add(GRAB_HOLD_POSE(), { hips: RP(0, -3, 0, -0.01, 0.006, 0), chest: R(0, -3, 0), upperArmR: R(0, 0, -4), forearmR: R(0, 0, 3), head: R(0, 2, -1) })],
      [24, GRAB_HOLD_POSE()],
    ],
  }),

  /** Taunt: anticipation, big flourish, hold, second beat, return. */
  taunt: makeClip({
    frames: 62, blendIn: 4, name: 'taunt',
    keys: [
      [0, g({})],
      [6, g({ hips: P(0, -0.06, 0), spineLow: R(0, 0, -8), neck: R(0, 0, 8), head: R(0, 0, 6), upperArmR: R(0, 0, -22), upperArmL: R(0, 0, -18), thighR: R(0, 0, 14), shinR: R(0, 0, -22) }), 'anticipate'],
      [16, sm({ // flourish: chest up, arms flung wide, head back
        hips: RP(0, -34, 0, 0.02, 0.03, 0), spineLow: R(0, 12, 14), spineMid: R(0, 9, 11), chest: R(0, 10, 9),
        neck: R(0, 4, -14), head: R(0, 8, -12),
        clavR: R(-18, 8, 0), upperArmR: R(-58, 0, 62), forearmR: R(0, -16, 34), handR: R(0, 0, 22),
        clavL: R(18, -6, 0), upperArmL: R(54, 0, 48), forearmL: R(0, 18, 30), handL: R(0, 0, 18),
        thighR: R(-4, 0, -6), shinR: R(0, 0, -6), footR: R(0, 0, 2),
        thighL: R(5, 0, -14), shinL: R(0, 0, -8), footL: R(0, 0, 12),
      }), 'over'],
      [28, sm({
        hips: RP(0, -30, 0, 0.01, 0.015, 0), spineLow: R(0, 11, 11), spineMid: R(0, 8, 9), chest: R(0, 9, 7),
        neck: R(0, 3, -11), head: R(0, 7, -9),
        clavR: R(-15, 7, 0), upperArmR: R(-50, 0, 56), forearmR: R(0, -14, 40), handR: R(0, 0, 20),
        clavL: R(15, -5, 0), upperArmL: R(46, 0, 42), forearmL: R(0, 16, 36), handL: R(0, 0, 16),
        thighR: R(-4, 0, -4), shinR: R(0, 0, -8), footR: R(0, 0, 3),
        thighL: R(5, 0, -12), shinL: R(0, 0, -10), footL: R(0, 0, 11),
      })],
      [40, g({ hips: R(0, 10, 0), chest: R(0, 14, 0), neck: R(0, -6, 0), head: R(0, -10, 2), upperArmR: R(-20, 0, 64), forearmR: R(0, 0, 20), upperArmL: R(6, 0, -12), forearmL: R(0, 0, 14) }), 'snap'],
      [52, g({ hips: R(0, 3, 0), chest: R(0, 4, 0), upperArmR: R(-6, 0, 18), forearmR: R(0, 0, 6) }), 'out'],
      [62, g({})],
    ],
  }),

  /** Victory loop: a confident pose with breath and a slow arm drift. */
  victory: makeClip({
    frames: 96, loop: true, blendIn: 8, name: 'victory',
    keys: [
      [0, VICTORY_POSE()],
      [24, add(VICTORY_POSE(), { hips: P(0, 0.014, 0), spineLow: R(0, 0, 2), chest: R(0, -2, 2.5), clavR: R(-3, 0, 0), clavL: R(3, 0, 0), head: R(0, -3, -2), upperArmR: R(-4, 0, 6), forearmR: R(0, 0, -5) })],
      [48, add(VICTORY_POSE(), { hips: RP(0, -4, 0, 0, -0.01, 0.012), chest: R(0, 3, -1), head: R(0, 5, 1), upperArmR: R(3, 0, -5), upperArmL: R(-3, 0, 4), thighR: R(0, 0, 4), shinR: R(0, 0, -5) })],
      [72, add(VICTORY_POSE(), { hips: P(0, 0.01, -0.006), chest: R(0, 0, 2), clavR: R(-2, 0, 0), clavL: R(2, 0, 0), head: R(0, -2, -1.5), forearmL: R(0, 0, -4) })],
      [96, VICTORY_POSE()],
    ],
  }),

  /** Parry: a hard braced snap outward. */
  parry: makeClip({
    frames: 22, blendIn: 1, name: 'parry',
    keys: [
      [0, g({ hips: P(0, -0.05, 0), spineLow: R(0, 0, 6), upperArmR: R(-24, 0, 40), forearmR: R(0, 0, 30), upperArmL: R(22, 0, 32), forearmL: R(0, 0, 28), thighR: R(0, 0, 18), shinR: R(0, 0, -30), thighL: R(0, 0, 14), shinL: R(0, 0, -26) }), 'snap'],
      [3, g({ hips: RP(0, -10, 0, -0.02, -0.08, 0), spineLow: R(0, 4, 10), chest: R(0, 6, 6), neck: R(0, 0, -6), head: R(0, 4, -4), clavR: R(-12, 6, 0), upperArmR: R(-36, 0, 52), forearmR: R(0, 0, 44), clavL: R(12, -4, 0), upperArmL: R(32, 0, 44), forearmL: R(0, 0, 40), thighR: R(0, 0, 24), shinR: R(0, 0, -40), thighL: R(0, 0, 18), shinL: R(0, 0, -34) }), 'over'],
      [12, g({ hips: P(0, -0.05, 0), spineLow: R(0, 0, 4), upperArmR: R(-20, 0, 34), forearmR: R(0, 0, 34), upperArmL: R(18, 0, 28), forearmL: R(0, 0, 30), thighR: R(0, 0, 16), shinR: R(0, 0, -26) }), 'out'],
      [22, g({})],
    ],
  }),

  /** Tech: a fast ground-slap recovery. */
  tech: makeClip({
    frames: 24, blendIn: 2, name: 'tech',
    keys: [
      [0, add(LIE, { hips: RP(0, 14, -14, 0.02, 0.10, 0), upperArmR: R(10, 0, -30), thighR: R(0, 0, 30), shinR: R(0, 0, -50) }), 'snap'],
      [7, add(CROUCH_POSE, { hips: P(0, -0.06, 0), upperArmR: R(-10, 0, 60), forearmR: R(0, 0, -30), thighR: R(0, 0, 14), shinR: R(0, 0, -18) }), 'out'],
      [14, add(CROUCH_POSE, { hips: P(0, 0.10, 0), thighR: R(0, 0, -18), shinR: R(0, 0, 34), thighL: R(0, 0, -14), shinL: R(0, 0, 30) })],
      [24, g({})],
    ],
  }),

  /** Entry / drop-in from the respawn platform. */
  entry: makeClip({
    frames: 40, blendIn: 6, name: 'entry',
    keys: [
      [0, a({ hips: R(0, 0, 4), spineLow: R(0, 0, 6), neck: R(0, 0, -6), head: R(0, 0, -4), clavR: R(-10, 0, 0), clavL: R(10, 0, 0), upperArmR: R(-30, 0, 30), upperArmL: R(28, 0, 24), thighR: R(0, 0, -12), thighL: R(0, 0, 10) })],
      [18, a({ hips: R(0, -6, -4), spineLow: R(0, 0, -6), head: R(0, 4, 6), upperArmR: R(-14, 0, 12), upperArmL: R(12, 0, 8), thighR: R(0, 0, 14), shinR: R(0, 0, -20), thighL: R(0, 0, -10) })],
      [28, g({ hips: P(0, -0.10, 0), spineLow: R(0, 0, -8), thighR: R(0, 0, 26), shinR: R(0, 0, -44), thighL: R(0, 0, 20), shinL: R(0, 0, -38) }), 'out'],
      [40, g({})],
    ],
  }),

  /** Thrown: a short tumble that resolves rather than loops. */
  thrown: makeClip({
    frames: 30, blendIn: 2, name: 'thrown',
    keys: [
      [0, tumblePose(0, 0), 'linear'],
      [10, tumblePose(-120, 1), 'linear'],
      [20, tumblePose(-240, 2), 'linear'],
      [30, tumblePose(-330, 3)],
    ],
  }),

  // ---------------------------------------------------------------- jabs
  /** Right straight. 1f coil, extension by f3, held to f6, unwind. */
  jab1: makeClip({
    frames: 15, blendIn: 2, name: 'jab1',
    keys: [
      [0, g({}), 'anticipate'],
      [1, g({ hips: R(0, 10, 0), chest: R(0, -16, 0), head: R(0, 9, 0), clavR: R(2, -8, 0), upperArmR: R(0, 0, -20), forearmR: R(0, 0, 12), upperArmL: R(0, 0, 12), thighR: R(0, 0, -5), shinL: R(0, 0, -6) }), 'snap'],
      [3, sm({
        hips: RP(0, -6, 0, 0.02, -0.03, 0),
        spineLow: R(0, 8, -4), spineMid: R(0, 8, -4), chest: R(0, 16, -3),
        neck: R(0, -8, 4), head: R(0, -12, 3),
        clavR: R(-4, 16, -6), upperArmR: R(-8, 0, 80), forearmR: R(0, -4, 6), handR: R(0, 0, 0),
        clavL: R(6, -12, -2), upperArmL: R(10, 0, -26), forearmL: R(0, 16, 72), handL: R(0, 0, 10),
        thighR: R(-3, 0, 14), shinR: R(0, 0, -18), footR: R(0, 0, 8),
        thighL: R(4, 0, -12), shinL: R(0, 0, -10), footL: R(0, 0, 4),
      }), 'over'],
      [6, sm({
        hips: RP(0, -8, 0, 0.015, -0.025, 0),
        spineLow: R(0, 8, -4), spineMid: R(0, 7, -4), chest: R(0, 14, -3),
        neck: R(0, -7, 4), head: R(0, -10, 3),
        clavR: R(-4, 14, -6), upperArmR: R(-8, 0, 74), forearmR: R(0, -4, 12), handR: R(0, 0, 2),
        clavL: R(6, -10, -2), upperArmL: R(10, 0, -22), forearmL: R(0, 16, 68), handL: R(0, 0, 10),
        thighR: R(-3, 0, 12), shinR: R(0, 0, -16), footR: R(0, 0, 7),
        thighL: R(4, 0, -10), shinL: R(0, 0, -10), footL: R(0, 0, 4),
      })],
      [10, g({ hips: R(0, -2, 0), chest: R(0, 5, 0), upperArmR: R(0, 0, 22), forearmR: R(0, 0, -14), upperArmL: R(0, 0, -6) }), 'out'],
      [15, g({})],
    ],
  }),

  /** Left straight — the body unwinds the other way. */
  jab2: makeClip({
    frames: 15, blendIn: 2, name: 'jab2',
    keys: [
      [0, g({}), 'anticipate'],
      [1, g({ hips: R(0, -8, 0), chest: R(0, 14, 0), head: R(0, -8, 0), clavL: R(-2, 8, 0), upperArmL: R(0, 0, -18), forearmL: R(0, 0, 10), upperArmR: R(0, 0, 10), thighL: R(0, 0, -5) }), 'snap'],
      [3, sm({
        hips: RP(0, -34, 0, 0.02, -0.03, 0),
        spineLow: R(0, 2, -4), spineMid: R(0, 2, -4), chest: R(0, -6, -3),
        neck: R(0, 12, 4), head: R(0, 18, 3),
        clavL: R(4, -18, -6), upperArmL: R(6, 0, 84), forearmL: R(0, 4, 6), handL: R(0, 0, 0),
        clavR: R(-6, 14, -2), upperArmR: R(-12, 0, -24), forearmR: R(0, -16, 70), handR: R(0, 0, 10),
        thighL: R(4, 0, 14), shinL: R(0, 0, -18), footL: R(0, 0, 8),
        thighR: R(-3, 0, -12), shinR: R(0, 0, -10), footR: R(0, 0, 4),
      }), 'over'],
      [6, sm({
        hips: RP(0, -32, 0, 0.015, -0.025, 0),
        spineLow: R(0, 3, -4), spineMid: R(0, 3, -4), chest: R(0, -4, -3),
        neck: R(0, 11, 4), head: R(0, 16, 3),
        clavL: R(4, -16, -6), upperArmL: R(6, 0, 78), forearmL: R(0, 4, 12), handL: R(0, 0, 2),
        clavR: R(-6, 12, -2), upperArmR: R(-12, 0, -20), forearmR: R(0, -16, 66), handR: R(0, 0, 10),
        thighL: R(4, 0, 12), shinL: R(0, 0, -16), footL: R(0, 0, 7),
        thighR: R(-3, 0, -10), shinR: R(0, 0, -10), footR: R(0, 0, 4),
      })],
      [10, g({ hips: R(0, 4, 0), chest: R(0, -5, 0), upperArmL: R(0, 0, 20), forearmL: R(0, 0, -12), upperArmR: R(0, 0, -6) }), 'out'],
      [15, g({})],
    ],
  }),

  /** Finisher: rising right hook with a full hip drive and follow-through. */
  jab3: makeClip({
    frames: 22, blendIn: 2, name: 'jab3',
    keys: [
      [0, g({}), 'anticipate'],
      [3, g({ hips: RP(0, 16, 0, -0.03, -0.06, 0), chest: R(0, -22, 0), head: R(0, 12, 0), clavR: R(4, -10, 4), upperArmR: R(-18, 0, -30), forearmR: R(0, 0, 26), upperArmL: R(0, 0, 16), thighR: R(0, 0, -8), shinL: R(0, 0, -12) }), 'snap'],
      [6, sm({ // hook lands, arm swung wide of the torso
        hips: RP(-4, 4, 0, 0.03, -0.01, 0),
        spineLow: R(0, 6, 2), spineMid: R(0, 7, 1), chest: R(0, 20, 0),
        neck: R(0, -10, 2), head: R(0, -14, -2),
        clavR: R(-14, 14, -4), upperArmR: R(-46, 0, 64), forearmR: R(0, -20, 58), handR: R(0, 0, 8),
        clavL: R(10, -14, 0), upperArmL: R(16, 0, -34), forearmL: R(0, 20, 84), handL: R(0, 0, 12),
        thighR: R(-4, 0, 20), shinR: R(0, 0, -26), footR: R(0, 0, 12),
        thighL: R(5, 0, -16), shinL: R(0, 0, -8), footL: R(0, 0, -8),
      }), 'over'],
      [10, sm({
        hips: RP(-3, 8, 0, 0.02, -0.015, 0),
        spineLow: R(0, 6, 1), spineMid: R(0, 6, 0), chest: R(0, 16, 0),
        neck: R(0, -8, 3), head: R(0, -11, 0),
        clavR: R(-12, 12, -4), upperArmR: R(-40, 0, 56), forearmR: R(0, -18, 66), handR: R(0, 0, 8),
        clavL: R(9, -12, 0), upperArmL: R(15, 0, -28), forearmL: R(0, 18, 80), handL: R(0, 0, 12),
        thighR: R(-4, 0, 17), shinR: R(0, 0, -23), footR: R(0, 0, 11),
        thighL: R(5, 0, -14), shinL: R(0, 0, -9), footL: R(0, 0, -6),
      })],
      [16, g({ hips: R(0, -4, 0), chest: R(0, 6, 0), upperArmR: R(-12, 0, 16), forearmR: R(0, 0, 10), upperArmL: R(0, 0, -8) }), 'out'],
      [22, g({})],
    ],
  }),

  // ---------------------------------------------------------------- tilts
  /** Forward tilt: stepping palm/forearm strike at chest height. */
  ftilt: makeClip({
    frames: 26, blendIn: 3, name: 'ftilt',
    keys: [
      [0, g({}), 'anticipate'],
      [4, g({ hips: RP(0, 14, 0, -0.05, -0.07, 0), spineLow: R(0, 0, 6), chest: R(0, -20, 2), head: R(0, 12, -2), clavR: R(4, -10, 2), upperArmR: R(-14, 0, -32), forearmR: R(0, 0, 22), upperArmL: R(0, 0, 18), thighR: R(0, 0, -12), shinR: R(0, 0, 6), thighL: R(0, 0, 10), shinL: R(0, 0, -22) }), 'snap'],
      [7, sm({ // full extension, front foot planted forward
        hips: RP(0, -4, 0, 0.05, -0.05, 0),
        spineLow: R(0, 8, -6), spineMid: R(0, 8, -5), chest: R(0, 18, -4),
        neck: R(0, -9, 6), head: R(0, -13, 4),
        clavR: R(-6, 18, -8), upperArmR: R(-14, 0, 86), forearmR: R(0, -6, 10), handR: R(0, 0, -6),
        clavL: R(8, -14, -2), upperArmL: R(14, 0, -34), forearmL: R(0, 18, 78), handL: R(0, 0, 12),
        thighR: R(-4, 0, 30), shinR: R(0, 0, -32), footR: R(0, 0, 14),
        thighL: R(5, 0, -26), shinL: R(0, 0, -14), footL: R(0, 0, -18),
      }), 'over'],
      [11, sm({
        hips: RP(0, -6, 0, 0.045, -0.045, 0),
        spineLow: R(0, 8, -5), spineMid: R(0, 7, -4), chest: R(0, 16, -3),
        neck: R(0, -8, 6), head: R(0, -11, 4),
        clavR: R(-6, 16, -8), upperArmR: R(-14, 0, 80), forearmR: R(0, -6, 16), handR: R(0, 0, -4),
        clavL: R(8, -12, -2), upperArmL: R(14, 0, -30), forearmL: R(0, 18, 74), handL: R(0, 0, 12),
        thighR: R(-4, 0, 27), shinR: R(0, 0, -29), footR: R(0, 0, 13),
        thighL: R(5, 0, -23), shinL: R(0, 0, -14), footL: R(0, 0, -15),
      })],
      [17, g({ hips: RP(0, -2, 0, 0.02, -0.02, 0), chest: R(0, 6, 0), upperArmR: R(0, 0, 24), forearmR: R(0, 0, -18), thighR: R(0, 0, 10) }), 'out'],
      [26, g({})],
    ],
  }),

  /** Up tilt: sweeping arc from low-back to straight overhead. */
  utilt: makeClip({
    frames: 26, blendIn: 3, name: 'utilt',
    keys: [
      [0, g({}), 'anticipate'],
      [4, g({ hips: RP(0, 8, 0, -0.02, -0.09, 0), spineLow: R(0, 0, -10), neck: R(0, 0, 10), head: R(0, 6, 6), clavR: R(6, -6, 0), upperArmR: R(-6, 0, -46), forearmR: R(0, 0, -18), upperArmL: R(0, 0, -20), thighR: R(0, 0, 22), shinR: R(0, 0, -36), thighL: R(0, 0, 16), shinL: R(0, 0, -30) }), 'snap'],
      [8, sm({ // arm straight up, chest arched, on the toes
        hips: RP(0, -14, 0, 0, 0.045, 0),
        spineLow: R(0, 6, 12), spineMid: R(0, 6, 10), chest: R(0, 10, 8),
        neck: R(0, -4, -14), head: R(0, -6, -12),
        clavR: R(-18, 8, 0), upperArmR: R(-16, 0, 168), forearmR: R(0, -8, 8), handR: R(0, 0, -10),
        clavL: R(12, -8, 0), upperArmL: R(24, 0, -34), forearmL: R(0, 16, 62), handL: R(0, 0, 10),
        thighR: R(-3, 0, -8), shinR: R(0, 0, -6), footR: R(0, 0, -26),
        thighL: R(4, 0, -14), shinL: R(0, 0, -8), footL: R(0, 0, -22),
      }), 'over'],
      [12, sm({
        hips: RP(0, -16, 0, 0, 0.03, 0),
        spineLow: R(0, 6, 10), spineMid: R(0, 6, 8), chest: R(0, 9, 7),
        neck: R(0, -3, -12), head: R(0, -5, -10),
        clavR: R(-16, 7, 0), upperArmR: R(-15, 0, 158), forearmR: R(0, -8, 16), handR: R(0, 0, -8),
        clavL: R(11, -7, 0), upperArmL: R(22, 0, -30), forearmL: R(0, 15, 58), handL: R(0, 0, 10),
        thighR: R(-3, 0, -6), shinR: R(0, 0, -8), footR: R(0, 0, -20),
        thighL: R(4, 0, -12), shinL: R(0, 0, -9), footL: R(0, 0, -16),
      })],
      [18, g({ hips: P(0, -0.03, 0), spineLow: R(0, 0, 4), clavR: R(-6, 0, 0), upperArmR: R(-8, 0, 60), forearmR: R(0, 0, -20), thighR: R(0, 0, 12), shinR: R(0, 0, -18) }), 'out'],
      [26, g({})],
    ],
  }),

  /** Down tilt: low crouching leg poke, support hand on the deck. */
  dtilt: makeClip({
    frames: 26, blendIn: 3, name: 'dtilt',
    keys: [
      [0, g({}), 'anticipate'],
      [4, add(CROUCH_POSE, { hips: P(0, -0.03, 0), upperArmR: R(0, 0, -20), thighR: R(0, 0, -10), shinR: R(0, 0, 12) }), 'snap'],
      [8, sm({ // lead leg fires out low and clear of the body
        hips: RP(0, -24, 0, -0.04, -0.44, 0),
        spineLow: R(0, 10, -20), spineMid: R(0, 8, -14), chest: R(0, 8, -10),
        neck: R(0, 2, 22), head: R(0, 4, 16),
        clavR: R(-4, 10, -6), upperArmR: R(-10, 0, 118), forearmR: R(0, -8, 24), handR: R(0, 0, 16),
        clavL: R(8, -6, -4), upperArmL: R(18, 0, 26), forearmL: R(0, 18, 74), handL: R(0, 0, 12),
        thighR: R(-6, 0, 96), shinR: R(0, 0, -8), footR: R(0, 0, 24),
        thighL: R(9, 0, 52), shinL: R(0, 0, -112), footL: R(0, 0, 44),
      }), 'over'],
      [12, sm({
        hips: RP(0, -24, 0, -0.035, -0.42, 0),
        spineLow: R(0, 10, -19), spineMid: R(0, 8, -13), chest: R(0, 8, -9),
        neck: R(0, 2, 21), head: R(0, 4, 15),
        clavR: R(-4, 9, -6), upperArmR: R(-10, 0, 112), forearmR: R(0, -8, 28), handR: R(0, 0, 15),
        clavL: R(8, -6, -4), upperArmL: R(17, 0, 25), forearmL: R(0, 17, 72), handL: R(0, 0, 11),
        thighR: R(-6, 0, 88), shinR: R(0, 0, -16), footR: R(0, 0, 22),
        thighL: R(9, 0, 50), shinL: R(0, 0, -110), footL: R(0, 0, 43),
      })],
      [18, add(CROUCH_POSE, { hips: P(0, -0.02, 0), thighR: R(0, 0, 8), shinR: R(0, 0, -10) }), 'out'],
      [26, g({})],
    ],
  }),

  // --------------------------------------------------------------- smashes
  /** Forward smash: deep coil on the back leg, whole-body drive, overshoot. */
  fsmash: makeClip({
    frames: 42, blendIn: 3, name: 'fsmash',
    keys: [
      // frame 0 already holds a light coil so a charge RELEASE (which restarts
      // the move at frame 0) never un-winds before it fires.
      [0, FSMASH_COIL(0.8), 'anticipate'],
      [6, FSMASH_COIL(1), 'anticipate'],
      [14, sm({ // impact: everything committed forward, front foot stomped
        hips: RP(-4, 2, 0, 0.09, -0.06, 0),
        spineLow: R(0, 5, -10), spineMid: R(0, 5, -8), chest: R(0, 13, -6),
        neck: R(0, -12, 8), head: R(0, -16, 6),
        clavR: R(-10, 22, -10), upperArmR: R(-20, 0, 96), forearmR: R(0, -8, 6), handR: R(0, 0, -8),
        clavL: R(12, -18, -2), upperArmL: R(20, 0, -44), forearmL: R(0, 22, 92), handL: R(0, 0, 14),
        thighR: R(-5, 0, 42), shinR: R(0, 0, -40), footR: R(0, 0, 18),
        thighL: R(6, 0, -36), shinL: R(0, 0, -16), footL: R(0, 0, -26),
      }), 'over'],
      [19, sm({ // hold the impact pose so the eye can read it
        hips: RP(-4, 0, 0, 0.085, -0.055, 0),
        spineLow: R(0, 5, -9), spineMid: R(0, 5, -7), chest: R(0, 12, -5),
        neck: R(0, -11, 8), head: R(0, -15, 6),
        clavR: R(-10, 20, -10), upperArmR: R(-19, 0, 90), forearmR: R(0, -8, 12), handR: R(0, 0, -6),
        clavL: R(11, -16, -2), upperArmL: R(19, 0, -40), forearmL: R(0, 21, 88), handL: R(0, 0, 13),
        thighR: R(-5, 0, 39), shinR: R(0, 0, -37), footR: R(0, 0, 17),
        thighL: R(6, 0, -33), shinL: R(0, 0, -16), footL: R(0, 0, -23),
      })],
      [26, g({ hips: RP(0, -6, 0, 0.05, -0.06, 0), spineLow: R(0, 0, -12), chest: R(0, 10, -4), neck: R(0, 0, 10), head: R(0, -4, 6), clavR: R(4, 8, 0), upperArmR: R(-6, 0, 40), forearmR: R(0, 0, -26), upperArmL: R(0, 0, -14), thighR: R(0, 0, 24), shinR: R(0, 0, -30), thighL: R(0, 0, -18) }), 'out'],
      [34, g({ hips: P(0.02, -0.03, 0), chest: R(0, 4, 0), upperArmR: R(0, 0, 12), thighR: R(0, 0, 8), shinR: R(0, 0, -10) })],
      [42, g({})],
    ],
  }),

  /** Charging fsmash — sampled by CHARGE AMOUNT (pose.norm), not time. */
  fsmashCharge: makeClip({
    frames: 20, loop: true, wrap: false, blendIn: 4, name: 'fsmashCharge',
    keys: [[0, FSMASH_COIL(0.72)], [8, FSMASH_COIL(0.92)], [20, FSMASH_COIL(1.18)]],
  }),

  /** Up smash: crouch load, then a full vertical explosion onto the toes. */
  usmash: makeClip({
    frames: 40, blendIn: 3, name: 'usmash',
    keys: [
      [0, USMASH_COIL(0.8), 'anticipate'],
      [6, USMASH_COIL(1), 'anticipate'],
      [13, sm({ // both arms punch straight up, body fully extended
        hips: RP(0, -12, 0, 0.01, 0.075, 0),
        spineLow: R(0, 6, 7), spineMid: R(0, 6, 6), chest: R(0, 8, 5),
        neck: R(0, -2, -10), head: R(0, -4, -9),
        clavR: R(-22, 6, 0), upperArmR: R(-14, 0, 168), forearmR: R(0, -6, 6), handR: R(0, 0, -12),
        clavL: R(22, -4, 0), upperArmL: R(12, 0, 162), forearmL: R(0, 8, 8), handL: R(0, 0, -10),
        thighR: R(-3, 0, -10), shinR: R(0, 0, -4), footR: R(0, 0, -34),
        thighL: R(4, 0, -14), shinL: R(0, 0, -6), footL: R(0, 0, -32),
      }), 'over'],
      [18, sm({
        hips: RP(0, -14, 0, 0.005, 0.055, 0),
        spineLow: R(0, 6, 6), spineMid: R(0, 6, 5), chest: R(0, 8, 4),
        neck: R(0, -2, -9), head: R(0, -4, -8),
        clavR: R(-20, 5, 0), upperArmR: R(-13, 0, 162), forearmR: R(0, -6, 14), handR: R(0, 0, -10),
        clavL: R(20, -4, 0), upperArmL: R(11, 0, 156), forearmL: R(0, 8, 16), handL: R(0, 0, -8),
        thighR: R(-3, 0, -8), shinR: R(0, 0, -6), footR: R(0, 0, -28),
        thighL: R(4, 0, -12), shinL: R(0, 0, -8), footL: R(0, 0, -26),
      })],
      [26, g({ hips: P(0, -0.10, 0), spineLow: R(0, 0, -8), neck: R(0, 0, 8), clavR: R(-6, 0, 0), clavL: R(6, 0, 0), upperArmR: R(-8, 0, 46), forearmR: R(0, 0, -22), upperArmL: R(8, 0, 44), forearmL: R(0, 0, -20), thighR: R(0, 0, 30), shinR: R(0, 0, -48), thighL: R(0, 0, 24), shinL: R(0, 0, -42) }), 'out'],
      [32, g({ hips: P(0, -0.03, 0), upperArmR: R(0, 0, 16), upperArmL: R(0, 0, 14), thighR: R(0, 0, 10), shinR: R(0, 0, -16) })],
      [40, g({})],
    ],
  }),

  usmashCharge: makeClip({
    frames: 20, loop: true, wrap: false, blendIn: 4, name: 'usmashCharge',
    keys: [[0, USMASH_COIL(0.72)], [8, USMASH_COIL(0.94)], [20, USMASH_COIL(1.2)]],
  }),

  /** Down smash: rise onto the toes, then slam both arms out low, legs split. */
  dsmash: makeClip({
    frames: 38, blendIn: 3, name: 'dsmash',
    keys: [
      [0, DSMASH_COIL(0.8), 'anticipate'],
      [6, DSMASH_COIL(1), 'anticipate'],
      [12, sm({ // both arms driven down and wide, hips sunk, legs split
        hips: RP(0, -22, 0, 0, -0.34, 0),
        spineLow: R(0, 10, -22), spineMid: R(0, 8, -16), chest: R(0, 8, -12),
        neck: R(0, 2, 24), head: R(0, 4, 18),
        clavR: R(14, 6, -6), upperArmR: R(-30, 0, -12), forearmR: R(0, -10, 22), handR: R(0, 0, 16),
        clavL: R(-14, -6, -6), upperArmL: R(28, 0, -6), forearmL: R(0, 12, 20), handL: R(0, 0, 14),
        thighR: R(-16, 0, 52), shinR: R(0, 0, -46), footR: R(0, 0, 22),
        thighL: R(17, 0, -46), shinL: R(0, 0, -40), footL: R(0, 0, 20),
      }), 'over'],
      [17, sm({
        hips: RP(0, -22, 0, 0, -0.31, 0),
        spineLow: R(0, 10, -20), spineMid: R(0, 8, -15), chest: R(0, 8, -11),
        neck: R(0, 2, 22), head: R(0, 4, 17),
        clavR: R(13, 6, -6), upperArmR: R(-28, 0, -8), forearmR: R(0, -10, 26), handR: R(0, 0, 15),
        clavL: R(-13, -6, -6), upperArmL: R(26, 0, -3), forearmL: R(0, 12, 24), handL: R(0, 0, 13),
        thighR: R(-15, 0, 48), shinR: R(0, 0, -43), footR: R(0, 0, 21),
        thighL: R(16, 0, -42), shinL: R(0, 0, -38), footL: R(0, 0, 19),
      })],
      [24, g({ hips: P(0, -0.14, 0), spineLow: R(0, 0, -10), neck: R(0, 0, 8), upperArmR: R(-14, 0, 14), forearmR: R(0, 0, 12), upperArmL: R(12, 0, 12), forearmL: R(0, 0, 10), thighR: R(-6, 0, 30), shinR: R(0, 0, -40), thighL: R(7, 0, -18), shinL: R(0, 0, -32) }), 'out'],
      [30, g({ hips: P(0, -0.04, 0), upperArmR: R(-4, 0, 6), thighR: R(0, 0, 10), shinR: R(0, 0, -14) })],
      [38, g({})],
    ],
  }),

  dsmashCharge: makeClip({
    frames: 20, loop: true, wrap: false, blendIn: 4, name: 'dsmashCharge',
    keys: [[0, DSMASH_COIL(0.72)], [8, DSMASH_COIL(0.94)], [20, DSMASH_COIL(1.2)]],
  }),

  /** Dash attack: lunge, strike, then a long skidding recovery. */
  dashAttack: makeClip({
    frames: 32, blendIn: 2, name: 'dashAttack',
    keys: [
      [0, add(RUN_BASE, N_DOWN), 'anticipate'],
      [3, add(RUN_BASE, N_DOWN, { hips: RP(0, 10, 0, -0.03, -0.08, 0), spineLow: R(0, 0, -8), clavR: R(4, -8, 0), upperArmR: R(0, 0, -34), forearmR: R(0, 0, 26), thighL: R(0, 0, -16), shinL: R(0, 0, 20) }), 'snap'],
      [8, sm({ // committed lunge — body a diagonal line, trailing leg up
        hips: RP(-4, -4, 0, 0.14, -0.10, 0),
        spineLow: R(0, 8, -26), spineMid: R(0, 7, -20), chest: R(0, 16, -14),
        neck: R(0, -8, 24), head: R(0, -12, 16),
        clavR: R(-12, 20, -10), upperArmR: R(-24, 0, 82), forearmR: R(0, -8, 18), handR: R(0, 0, -6),
        clavL: R(14, -16, -2), upperArmL: R(22, 0, -52), forearmL: R(0, 22, 96), handL: R(0, 0, 14),
        thighR: R(-5, 0, 56), shinR: R(0, 0, -28), footR: R(0, 0, 10),
        thighL: R(6, 0, -46), shinL: R(0, 0, -62), footL: R(0, 0, -30),
      }), 'over'],
      [13, sm({
        hips: RP(-4, -6, 0, 0.13, -0.09, 0),
        spineLow: R(0, 8, -24), spineMid: R(0, 7, -18), chest: R(0, 15, -13),
        neck: R(0, -7, 22), head: R(0, -11, 15),
        clavR: R(-11, 18, -10), upperArmR: R(-23, 0, 78), forearmR: R(0, -8, 24), handR: R(0, 0, -4),
        clavL: R(13, -15, -2), upperArmL: R(21, 0, -48), forearmL: R(0, 21, 92), handL: R(0, 0, 13),
        thighR: R(-5, 0, 52), shinR: R(0, 0, -26), footR: R(0, 0, 9),
        thighL: R(6, 0, -42), shinL: R(0, 0, -58), footL: R(0, 0, -28),
      })],
      [21, g({ hips: RP(0, 6, 0, 0.04, -0.14, 0), spineLow: R(0, 0, 8), neck: R(0, 0, -6), head: R(0, 6, -4), upperArmR: R(-16, 0, -10), forearmR: R(0, 0, 22), upperArmL: R(14, 0, -14), thighR: R(0, 0, 34), shinR: R(0, 0, -44), footR: R(0, 0, 18), thighL: R(0, 0, -14), shinL: R(0, 0, -20) }), 'out'],
      [32, g({})],
    ],
  }),

  // --------------------------------------------------------------- aerials
  /** Neutral air: tuck, then a spread-eagle spin-out, legs trailing. */
  nair: makeClip({
    frames: 34, blendIn: 2, name: 'nair',
    keys: [
      [0, a({}), 'anticipate'],
      [3, a({ hips: R(0, 8, -14), spineLow: R(0, 0, -14), neck: R(0, 0, 12), upperArmR: R(10, 0, -22), forearmR: R(0, 0, 40), upperArmL: R(-10, 0, 30), forearmL: R(0, 0, 36), thighR: R(0, 0, 30), shinR: R(0, 0, -46), thighL: R(0, 0, 24), shinL: R(0, 0, -30) }), 'snap'],
      [6, am({ // spread: everything out and clear of the torso
        hips: RP(0, -26, 10, 0, 0.02, 0),
        spineLow: R(0, 8, 8), spineMid: R(0, 6, 6), chest: R(0, 8, 5),
        neck: R(0, 0, -8), head: R(0, 4, -6),
        clavR: R(-14, 6, -4), upperArmR: R(-58, 0, 74), forearmR: R(0, -12, 12), handR: R(0, 0, -10),
        clavL: R(14, -6, -4), upperArmL: R(54, 0, -62), forearmL: R(0, 14, 14), handL: R(0, 0, -8),
        thighR: R(-26, 0, 68), shinR: R(0, 0, -14), footR: R(0, 0, -10),
        thighL: R(27, 0, -54), shinL: R(0, 0, -18), footL: R(0, 0, -8),
      }), 'over'],
      [12, am({
        hips: RP(0, -24, 6, 0, 0.015, 0),
        spineLow: R(0, 7, 7), spineMid: R(0, 6, 5), chest: R(0, 7, 4),
        neck: R(0, 0, -7), head: R(0, 4, -5),
        clavR: R(-12, 5, -4), upperArmR: R(-52, 0, 68), forearmR: R(0, -12, 18), handR: R(0, 0, -8),
        clavL: R(12, -5, -4), upperArmL: R(48, 0, -56), forearmL: R(0, 13, 20), handL: R(0, 0, -6),
        thighR: R(-23, 0, 60), shinR: R(0, 0, -18), footR: R(0, 0, -10),
        thighL: R(24, 0, -48), shinL: R(0, 0, -22), footL: R(0, 0, -8),
      })],
      [21, a({ hips: R(0, -4, 2), upperArmR: R(-16, 0, 18), forearmR: R(0, 0, -14), upperArmL: R(14, 0, -14), thighR: R(0, 0, 14), shinR: R(0, 0, -12), thighL: R(0, 0, -10) }), 'out'],
      [34, a({})],
    ],
  }),

  /** Forward air: overhead arcing chop — big readable arc, body compact. */
  fair: makeClip({
    frames: 32, blendIn: 2, name: 'fair',
    keys: [
      [0, a({}), 'anticipate'],
      [4, am({ // wind up high and back
        hips: RP(0, 6, 6, 0, 0.01, 0),
        spineLow: R(0, 2, 10), spineMid: R(0, 2, 8), chest: R(0, -10, 6),
        neck: R(0, 4, -6), head: R(0, 8, -4),
        clavR: R(-22, -8, 0), upperArmR: R(-30, 0, -74), forearmR: R(0, -10, 96), handR: R(0, 0, 10),
        clavL: R(10, 6, -4), upperArmL: R(24, 0, 16), forearmL: R(0, 16, 54), handL: R(0, 0, 8),
        thighR: R(-6, 0, 40), shinR: R(0, 0, -62), footR: R(0, 0, -12),
        thighL: R(7, 0, -12), shinL: R(0, 0, -44), footL: R(0, 0, -16),
      }), 'snap'],
      [7, am({ // strike: arm swept through, well clear of the silhouette
        hips: RP(0, -16, -12, 0.02, -0.01, 0),
        spineLow: R(0, 8, -14), spineMid: R(0, 7, -11), chest: R(0, 18, -8),
        neck: R(0, -10, 14), head: R(0, -14, 10),
        clavR: R(-10, 18, -8), upperArmR: R(-16, 0, 116), forearmR: R(0, -8, 14), handR: R(0, 0, -8),
        clavL: R(12, -14, -4), upperArmL: R(20, 0, -40), forearmL: R(0, 20, 82), handL: R(0, 0, 12),
        thighR: R(-8, 0, 62), shinR: R(0, 0, -70), footR: R(0, 0, -8),
        thighL: R(9, 0, -30), shinL: R(0, 0, -50), footL: R(0, 0, -14),
      }), 'over'],
      [11, am({
        hips: RP(0, -16, -10, 0.015, -0.005, 0),
        spineLow: R(0, 8, -12), spineMid: R(0, 7, -10), chest: R(0, 16, -7),
        neck: R(0, -9, 13), head: R(0, -13, 9),
        clavR: R(-9, 16, -8), upperArmR: R(-15, 0, 110), forearmR: R(0, -8, 20), handR: R(0, 0, -6),
        clavL: R(11, -13, -4), upperArmL: R(19, 0, -36), forearmL: R(0, 19, 78), handL: R(0, 0, 11),
        thighR: R(-8, 0, 56), shinR: R(0, 0, -66), footR: R(0, 0, -8),
        thighL: R(9, 0, -28), shinL: R(0, 0, -48), footL: R(0, 0, -13),
      })],
      [18, a({ hips: R(0, -4, -2), chest: R(0, 6, 0), upperArmR: R(-10, 0, 30), forearmR: R(0, 0, -20), thighR: R(0, 0, 12) }), 'out'],
      [32, a({})],
    ],
  }),

  /** Back air: body twists to look back, rear leg fires at -X. */
  bair: makeClip({
    frames: 30, blendIn: 2, name: 'bair',
    keys: [
      [0, a({}), 'anticipate'],
      [3, a({ hips: R(0, 22, 8), chest: R(0, 20, 0), neck: R(0, 14, 0), head: R(0, 20, 0), thighL: R(0, 0, 44), shinL: R(0, 0, -66), upperArmR: R(0, 0, 24), upperArmL: R(0, 0, -20) }), 'snap'],
      [6, am({ // rear leg extended straight back, head looking over the shoulder
        hips: RP(0, 34, 6, -0.03, 0, 0),
        spineLow: R(0, 14, 6), spineMid: R(0, 12, 5), chest: R(0, 20, 4),
        neck: R(0, 12, -4), head: R(0, 18, -2),
        clavR: R(-8, 10, -4), upperArmR: R(-30, 0, 54), forearmR: R(0, -14, 46), handR: R(0, 0, 10),
        clavL: R(8, -12, -6), upperArmL: R(34, 0, 30), forearmL: R(0, 18, 62), handL: R(0, 0, 12),
        thighR: R(-8, 0, 44), shinR: R(0, 0, -74), footR: R(0, 0, -18),
        thighL: R(6, 0, -78), shinL: R(0, 0, -6), footL: R(0, 0, -34),
      }), 'over'],
      [10, am({
        hips: RP(0, 32, 4, -0.025, 0, 0),
        spineLow: R(0, 13, 6), spineMid: R(0, 11, 4), chest: R(0, 18, 3),
        neck: R(0, 11, -4), head: R(0, 17, -2),
        clavR: R(-8, 9, -4), upperArmR: R(-28, 0, 50), forearmR: R(0, -14, 50), handR: R(0, 0, 10),
        clavL: R(8, -11, -6), upperArmL: R(32, 0, 28), forearmL: R(0, 17, 60), handL: R(0, 0, 11),
        thighR: R(-8, 0, 40), shinR: R(0, 0, -70), footR: R(0, 0, -16),
        thighL: R(6, 0, -70), shinL: R(0, 0, -12), footL: R(0, 0, -32),
      })],
      [17, a({ hips: R(0, 12, 2), chest: R(0, 8, 0), head: R(0, 6, 0), thighL: R(0, 0, -20), shinL: R(0, 0, -14), thighR: R(0, 0, 10) }), 'out'],
      [30, a({})],
    ],
  }),

  /** Up air: curl, then a whipping flip-kick straight overhead. */
  uair: makeClip({
    frames: 28, blendIn: 2, name: 'uair',
    keys: [
      [0, a({}), 'anticipate'],
      [3, a({ hips: R(0, 4, -18), spineLow: R(0, 0, -18), spineMid: R(0, 0, -12), neck: R(0, 0, 16), head: R(0, 0, 12), thighR: R(0, 0, 44), shinR: R(0, 0, -70), thighL: R(0, 0, 36), shinL: R(0, 0, -60), upperArmR: R(0, 0, -20), upperArmL: R(0, 0, -16) }), 'snap'],
      [6, am({ // leg snaps up past vertical, spine arches back under it
        hips: RP(0, -18, 18, -0.02, 0.02, 0),
        spineLow: R(0, 8, 20), spineMid: R(0, 6, 16), chest: R(0, 8, 12),
        neck: R(0, 0, -20), head: R(0, 4, -16),
        clavR: R(-10, 4, -2), upperArmR: R(-26, 0, -34), forearmR: R(0, -12, 48), handR: R(0, 0, 10),
        clavL: R(10, -4, -2), upperArmL: R(24, 0, -28), forearmL: R(0, 14, 44), handL: R(0, 0, 8),
        thighR: R(-6, 0, 132), shinR: R(0, 0, -24), footR: R(0, 0, -16),
        thighL: R(8, 0, 46), shinL: R(0, 0, -86), footL: R(0, 0, -12),
      }), 'over'],
      [10, am({
        hips: RP(0, -18, 14, -0.015, 0.015, 0),
        spineLow: R(0, 8, 18), spineMid: R(0, 6, 14), chest: R(0, 8, 11),
        neck: R(0, 0, -18), head: R(0, 4, -14),
        clavR: R(-9, 4, -2), upperArmR: R(-24, 0, -30), forearmR: R(0, -12, 52), handR: R(0, 0, 10),
        clavL: R(9, -4, -2), upperArmL: R(22, 0, -24), forearmL: R(0, 13, 48), handL: R(0, 0, 8),
        thighR: R(-6, 0, 122), shinR: R(0, 0, -30), footR: R(0, 0, -14),
        thighL: R(8, 0, 42), shinL: R(0, 0, -80), footL: R(0, 0, -10),
      })],
      [16, a({ hips: R(0, -4, 6), spineLow: R(0, 0, 6), thighR: R(0, 0, 30), shinR: R(0, 0, -30), thighL: R(0, 0, 14), shinL: R(0, 0, -20) }), 'out'],
      [28, a({})],
    ],
  }),

  /** Down air: knees up, then both legs stomp straight down. A spike reads. */
  dair: makeClip({
    frames: 34, blendIn: 2, name: 'dair',
    keys: [
      [0, a({}), 'anticipate'],
      [4, a({ hips: RP(0, 0, -10, 0, 0.02, 0), spineLow: R(0, 0, -12), neck: R(0, 0, 10), clavR: R(-12, 0, 0), clavL: R(12, 0, 0), upperArmR: R(-16, 0, 46), forearmR: R(0, 0, -18), upperArmL: R(14, 0, 40), forearmL: R(0, 0, -16), thighR: R(0, 0, 58), shinR: R(0, 0, -78), thighL: R(0, 0, 50), shinL: R(0, 0, -70) }), 'snap'],
      [8, am({ // full vertical line: arms up, legs rigid and straight down
        hips: RP(0, -16, 0, 0, -0.045, 0),
        spineLow: R(0, 6, 6), spineMid: R(0, 5, 5), chest: R(0, 6, 4),
        neck: R(0, 0, -10), head: R(0, 4, -8),
        clavR: R(-20, 4, 0), upperArmR: R(-18, 0, 148), forearmR: R(0, -8, 22), handR: R(0, 0, -10),
        clavL: R(20, -4, 0), upperArmL: R(16, 0, 142), forearmL: R(0, 10, 20), handL: R(0, 0, -8),
        thighR: R(-4, 0, -6), shinR: R(0, 0, 4), footR: R(0, 0, -46),
        thighL: R(5, 0, -2), shinL: R(0, 0, 2), footL: R(0, 0, -44),
      }), 'over'],
      [13, am({
        hips: RP(0, -16, 0, 0, -0.04, 0),
        spineLow: R(0, 6, 5), spineMid: R(0, 5, 4), chest: R(0, 6, 3),
        neck: R(0, 0, -9), head: R(0, 4, -7),
        clavR: R(-18, 4, 0), upperArmR: R(-17, 0, 140), forearmR: R(0, -8, 28), handR: R(0, 0, -8),
        clavL: R(18, -4, 0), upperArmL: R(15, 0, 136), forearmL: R(0, 10, 26), handL: R(0, 0, -6),
        thighR: R(-4, 0, -4), shinR: R(0, 0, 2), footR: R(0, 0, -42),
        thighL: R(5, 0, 0), shinL: R(0, 0, 0), footL: R(0, 0, -40),
      })],
      [21, a({ hips: P(0, -0.01, 0), clavR: R(-6, 0, 0), clavL: R(6, 0, 0), upperArmR: R(-8, 0, 40), forearmR: R(0, 0, -14), upperArmL: R(6, 0, 36), thighR: R(0, 0, -8), shinR: R(0, 0, 10) }), 'out'],
      [34, a({})],
    ],
  }),

  /** Z-air / air grab: tether arm out, body trailing. */
  zair: makeClip({
    frames: 28, blendIn: 2, name: 'zair',
    keys: [
      [0, a({}), 'anticipate'],
      [3, a({ hips: R(0, 10, 0), chest: R(0, -14, 0), upperArmR: R(0, 0, -26), forearmR: R(0, 0, 20) }), 'snap'],
      [6, am({
        hips: RP(0, -8, 4, 0.01, 0, 0),
        spineLow: R(0, 6, -6), spineMid: R(0, 6, -5), chest: R(0, 16, -4),
        neck: R(0, -9, 8), head: R(0, -13, 5),
        clavR: R(-8, 18, -6), upperArmR: R(-14, 0, 92), forearmR: R(0, -6, 8), handR: R(0, 0, 16),
        clavL: R(10, -12, -4), upperArmL: R(20, 0, -26), forearmL: R(0, 20, 72), handL: R(0, 0, 10),
        thighR: R(-6, 0, 34), shinR: R(0, 0, -44), footR: R(0, 0, -12),
        thighL: R(8, 0, -22), shinL: R(0, 0, -52), footL: R(0, 0, -16),
      }), 'over'],
      [12, a({ hips: R(0, -2, 2), chest: R(0, 8, 0), upperArmR: R(-8, 0, 50), forearmR: R(0, 0, -20), handR: R(0, 0, 12) })],
      [19, a({ upperArmR: R(0, 0, 16), forearmR: R(0, 0, -8) }), 'out'],
      [28, a({})],
    ],
  }),

  // -------------------------------------------------------------- specials
  /** Neutral special: gather at the hip, thrust both palms forward. */
  nspecial: makeClip({
    frames: 42, blendIn: 3, name: 'nspecial',
    keys: [
      [0, g({}), 'anticipate'],
      [6, g({ // gather — hands drawn to the back hip, weight loaded back
        hips: RP(0, 18, 0, -0.05, -0.09, 0), spineLow: R(0, 0, 4), chest: R(0, -26, 2),
        neck: R(0, 12, 0), head: R(0, 18, 2),
        clavR: R(6, -12, 4), upperArmR: R(-8, 0, -40), forearmR: R(0, -10, 44), handR: R(0, 0, 14),
        clavL: R(-4, 10, 2), upperArmL: R(-6, 0, -30), forearmL: R(0, 10, 40), handL: R(0, 0, 12),
        thighR: R(0, 0, -14), shinR: R(0, 0, 8), thighL: R(0, 0, 12), shinL: R(0, 0, -26),
      }), 'anticipate'],
      [13, sm({ // release — palms out, hips driven through
        hips: RP(0, -10, 0, 0.05, -0.04, 0),
        spineLow: R(0, 8, -6), spineMid: R(0, 8, -5), chest: R(0, 14, -4),
        neck: R(0, -8, 6), head: R(0, -12, 4),
        clavR: R(-8, 16, -8), upperArmR: R(-18, 0, 90), forearmR: R(0, -8, 14), handR: R(0, 0, -16),
        clavL: R(6, -10, -8), upperArmL: R(16, 0, 74), forearmL: R(0, 10, 20), handL: R(0, 0, -14),
        thighR: R(-4, 0, 26), shinR: R(0, 0, -30), footR: R(0, 0, 14),
        thighL: R(5, 0, -22), shinL: R(0, 0, -14), footL: R(0, 0, -16),
      }), 'over'],
      [20, sm({
        hips: RP(0, -12, 0, 0.045, -0.035, 0),
        spineLow: R(0, 8, -5), spineMid: R(0, 7, -4), chest: R(0, 12, -3),
        neck: R(0, -7, 6), head: R(0, -10, 4),
        clavR: R(-7, 14, -8), upperArmR: R(-17, 0, 84), forearmR: R(0, -8, 20), handR: R(0, 0, -14),
        clavL: R(5, -9, -8), upperArmL: R(15, 0, 70), forearmL: R(0, 10, 26), handL: R(0, 0, -12),
        thighR: R(-4, 0, 23), shinR: R(0, 0, -27), footR: R(0, 0, 13),
        thighL: R(5, 0, -19), shinL: R(0, 0, -14), footL: R(0, 0, -13),
      })],
      [30, g({ hips: P(0.02, -0.03, 0), chest: R(0, 6, 0), upperArmR: R(0, 0, 26), forearmR: R(0, 0, -18), upperArmL: R(0, 0, 20), thighR: R(0, 0, 10) }), 'out'],
      [42, g({})],
    ],
  }),

  /** Side special: deep coil into a committed shoulder-charge lunge. */
  sspecial: makeClip({
    frames: 46, blendIn: 3, name: 'sspecial',
    keys: [
      [0, g({}), 'anticipate'],
      [7, g({ hips: RP(0, 22, 0, -0.07, -0.12, 0), spineLow: R(0, 0, 8), chest: R(0, -28, 4), neck: R(0, 12, -4), head: R(0, 20, -2), clavR: R(8, -14, 4), upperArmR: R(-16, 0, -44), forearmR: R(0, 0, 30), upperArmL: R(10, 0, -34), forearmL: R(0, 0, 26), thighR: R(0, 0, -18), shinR: R(0, 0, 10), thighL: R(0, 0, 18), shinL: R(0, 0, -34) }), 'anticipate'],
      [14, sm({ // the lunge — one long diagonal from trailing toe to head
        hips: RP(-6, -2, 0, 0.16, -0.06, 0),
        spineLow: R(0, 5, -30), spineMid: R(0, 5, -22), chest: R(0, 14, -16),
        neck: R(0, -12, 26), head: R(0, -18, 18),
        clavR: R(-14, 24, -12), upperArmR: R(-26, 0, 44), forearmR: R(0, -16, 74), handR: R(0, 0, 12),
        clavL: R(16, -20, -2), upperArmL: R(24, 0, -58), forearmL: R(0, 24, 88), handL: R(0, 0, 14),
        thighR: R(-6, 0, 50), shinR: R(0, 0, -34), footR: R(0, 0, 12),
        thighL: R(7, 0, -52), shinL: R(0, 0, -58), footL: R(0, 0, -34),
      }), 'over'],
      [24, sm({
        hips: RP(-6, -4, 0, 0.15, -0.055, 0),
        spineLow: R(0, 5, -28), spineMid: R(0, 5, -21), chest: R(0, 13, -15),
        neck: R(0, -11, 24), head: R(0, -17, 17),
        clavR: R(-13, 22, -12), upperArmR: R(-25, 0, 40), forearmR: R(0, -16, 78), handR: R(0, 0, 12),
        clavL: R(15, -19, -2), upperArmL: R(23, 0, -54), forearmL: R(0, 23, 84), handL: R(0, 0, 13),
        thighR: R(-6, 0, 46), shinR: R(0, 0, -32), footR: R(0, 0, 11),
        thighL: R(7, 0, -48), shinL: R(0, 0, -54), footL: R(0, 0, -32),
      })],
      [32, g({ hips: RP(0, 4, 0, 0.05, -0.16, 0), spineLow: R(0, 0, 10), neck: R(0, 0, -8), head: R(0, 8, -6), upperArmR: R(-18, 0, -12), forearmR: R(0, 0, 26), upperArmL: R(16, 0, -16), thighR: R(0, 0, 36), shinR: R(0, 0, -48), footR: R(0, 0, 20), thighL: R(0, 0, -16) }), 'out'],
      [46, g({})],
    ],
  }),

  /** Up special: crouch, then a rising spiral uppercut into helpless. */
  uspecial: makeClip({
    frames: 48, blendIn: 3, name: 'uspecial',
    keys: [
      [0, g({}), 'anticipate'],
      [5, USMASH_COIL(0.9), 'anticipate'],
      [10, sm({ // launch — lead arm spearing straight up, legs trailing
        hips: RP(0, -10, -10, 0, 0.07, 0),
        spineLow: R(0, 6, 7), spineMid: R(0, 6, 5), chest: R(0, 10, 4),
        neck: R(0, -4, -9), head: R(0, -6, -8),
        clavR: R(-24, 8, 0), upperArmR: R(-16, 0, 170), forearmR: R(0, -6, 4), handR: R(0, 0, -12),
        clavL: R(14, -6, 0), upperArmL: R(22, 0, -30), forearmL: R(0, 16, 66), handL: R(0, 0, 10),
        thighR: R(-4, 0, -16), shinR: R(0, 0, -14), footR: R(0, 0, -40),
        thighL: R(5, 0, -24), shinL: R(0, 0, -20), footL: R(0, 0, -38),
      }), 'out'],
      [18, sm({ // mid-spiral
        hips: RP(0, -10, -150, 0, 0.05, 0),
        spineLow: R(0, 6, 5), spineMid: R(0, 6, 4), chest: R(0, 10, 3),
        neck: R(0, -4, -7), head: R(0, -6, -6),
        clavR: R(-22, 8, 0), upperArmR: R(-14, 0, 168), forearmR: R(0, -6, 8), handR: R(0, 0, -10),
        clavL: R(16, -6, 0), upperArmL: R(24, 0, -20), forearmL: R(0, 16, 58), handL: R(0, 0, 10),
        thighR: R(-4, 0, -12), shinR: R(0, 0, -22), footR: R(0, 0, -34),
        thighL: R(5, 0, -20), shinL: R(0, 0, -28), footL: R(0, 0, -32),
      }), 'linear'],
      [26, sm({
        hips: RP(0, -10, -300, 0, 0.02, 0),
        spineLow: R(0, 6, 8), spineMid: R(0, 6, 6), chest: R(0, 9, 5),
        neck: R(0, -3, -10), head: R(0, -5, -8),
        clavR: R(-18, 6, 0), upperArmR: R(-14, 0, 160), forearmR: R(0, -6, 16), handR: R(0, 0, -8),
        clavL: R(16, -6, 0), upperArmL: R(26, 0, -8), forearmL: R(0, 16, 52), handL: R(0, 0, 9),
        thighR: R(-5, 0, 4), shinR: R(0, 0, -32), footR: R(0, 0, -26),
        thighL: R(6, 0, -12), shinL: R(0, 0, -36), footL: R(0, 0, -24),
      }), 'out'],
      [34, a({ hips: R(0, 0, -360), spineLow: R(0, 0, 8), clavR: R(-10, 0, 0), upperArmR: R(-20, 0, 70), forearmR: R(0, 0, -20), upperArmL: R(18, 0, 50), forearmL: R(0, 0, -14) }), 'over'],
      [48, a({ hips: R(0, 0, -360), spineLow: R(0, 0, 6), clavR: R(-8, 0, 0), upperArmR: R(-18, 0, 60), upperArmL: R(16, 0, 44) })],
    ],
  }),

  /** Down special: drop into a braced counter/guard, then burst open. */
  dspecial: makeClip({
    frames: 42, blendIn: 3, name: 'dspecial',
    keys: [
      [0, g({}), 'anticipate'],
      [5, sm({ // guard: arms crossed, head tucked, weight low
        hips: RP(0, -30, 0, -0.02, -0.20, 0),
        spineLow: R(0, 10, -16), spineMid: R(0, 8, -12), chest: R(0, 8, -9),
        neck: R(0, 2, 16), head: R(0, 4, 12),
        clavR: R(-6, 14, -10), upperArmR: R(-20, 0, 72), forearmR: R(0, -30, 104), handR: R(0, 0, 16),
        clavL: R(6, -12, -10), upperArmL: R(18, 0, 62), forearmL: R(0, 32, 100), handL: R(0, 0, 14),
        thighR: R(-8, 0, 40), shinR: R(0, 0, -70), footR: R(0, 0, 32),
        thighL: R(9, 0, 32), shinL: R(0, 0, -62), footL: R(0, 0, 30),
      }), 'out'],
      [16, sm({
        hips: RP(0, -30, 0, -0.02, -0.185, 0),
        spineLow: R(0, 10, -15), spineMid: R(0, 8, -11), chest: R(0, 8, -8),
        neck: R(0, 2, 15), head: R(0, 4, 11),
        clavR: R(-6, 13, -10), upperArmR: R(-19, 0, 68), forearmR: R(0, -29, 100), handR: R(0, 0, 15),
        clavL: R(6, -11, -10), upperArmL: R(17, 0, 58), forearmL: R(0, 31, 96), handL: R(0, 0, 13),
        thighR: R(-8, 0, 37), shinR: R(0, 0, -66), footR: R(0, 0, 30),
        thighL: R(9, 0, 30), shinL: R(0, 0, -58), footL: R(0, 0, 28),
      })],
      [22, sm({ // burst — arms fling wide, chest opens, body extends
        hips: RP(0, -22, 0, 0.01, 0.03, 0),
        spineLow: R(0, 8, 14), spineMid: R(0, 7, 11), chest: R(0, 10, 9),
        neck: R(0, 0, -14), head: R(0, 4, -12),
        clavR: R(-20, 10, -2), upperArmR: R(-64, 0, 54), forearmR: R(0, -18, 12), handR: R(0, 0, -14),
        clavL: R(20, -8, -2), upperArmL: R(60, 0, 42), forearmL: R(0, 20, 14), handL: R(0, 0, -12),
        thighR: R(-10, 0, 2), shinR: R(0, 0, -10), footR: R(0, 0, -18),
        thighL: R(11, 0, -12), shinL: R(0, 0, -12), footL: R(0, 0, -16),
      }), 'over'],
      [30, g({ hips: P(0, -0.04, 0), spineLow: R(0, 0, 4), clavR: R(-8, 0, 0), clavL: R(8, 0, 0), upperArmR: R(-24, 0, 20), upperArmL: R(22, 0, 16), thighR: R(0, 0, 12), shinR: R(0, 0, -18) }), 'out'],
      [42, g({})],
    ],
  }),

  // ------------------------------------------------------------ grab/throws
  /** Grab: short coil, arm spears forward with an open hand. */
  grab: makeClip({
    frames: 28, blendIn: 2, name: 'grab',
    keys: [
      [0, g({}), 'anticipate'],
      [2, g({ hips: R(0, 8, 0), chest: R(0, -12, 0), upperArmR: R(0, 0, -18), forearmR: R(0, 0, 14) }), 'snap'],
      [6, sm({
        hips: RP(0, -8, 0, 0.03, -0.05, 0),
        spineLow: R(0, 8, -8), spineMid: R(0, 7, -6), chest: R(0, 16, -5),
        neck: R(0, -8, 8), head: R(0, -12, 5),
        clavR: R(-8, 18, -8), upperArmR: R(-12, 0, 88), forearmR: R(0, -6, 12), handR: R(0, 0, 22),
        clavL: R(8, -12, -4), upperArmL: R(16, 0, -22), forearmL: R(0, 18, 76), handL: R(0, 0, 12),
        thighR: R(-4, 0, 26), shinR: R(0, 0, -30), footR: R(0, 0, 12),
        thighL: R(5, 0, -20), shinL: R(0, 0, -14), footL: R(0, 0, -12),
      }), 'over'],
      [10, sm({
        hips: RP(0, -10, 0, 0.025, -0.045, 0),
        spineLow: R(0, 8, -7), spineMid: R(0, 7, -5), chest: R(0, 14, -4),
        neck: R(0, -7, 8), head: R(0, -10, 5),
        clavR: R(-7, 16, -8), upperArmR: R(-12, 0, 82), forearmR: R(0, -6, 18), handR: R(0, 0, 20),
        clavL: R(7, -11, -4), upperArmL: R(15, 0, -18), forearmL: R(0, 17, 72), handL: R(0, 0, 11),
        thighR: R(-4, 0, 23), shinR: R(0, 0, -27), footR: R(0, 0, 11),
        thighL: R(5, 0, -18), shinL: R(0, 0, -14), footL: R(0, 0, -10),
      })],
      [16, g({ hips: R(0, -2, 0), chest: R(0, 5, 0), upperArmR: R(0, 0, 24), forearmR: R(0, 0, -16) }), 'out'],
      [28, g({})],
    ],
  }),

  /** Dash grab: the same reach off a sliding lunge. */
  dashGrab: makeClip({
    frames: 30, blendIn: 2, name: 'dashGrab',
    keys: [
      [0, add(RUN_BASE, N_DOWN), 'snap'],
      [6, sm({
        hips: RP(-3, -6, 0, 0.11, -0.12, 0),
        spineLow: R(0, 8, -22), spineMid: R(0, 7, -16), chest: R(0, 18, -12),
        neck: R(0, -10, 20), head: R(0, -14, 14),
        clavR: R(-10, 20, -10), upperArmR: R(-14, 0, 94), forearmR: R(0, -6, 10), handR: R(0, 0, 22),
        clavL: R(12, -16, -2), upperArmL: R(18, 0, -46), forearmL: R(0, 20, 88), handL: R(0, 0, 14),
        thighR: R(-5, 0, 44), shinR: R(0, 0, -34), footR: R(0, 0, 16),
        thighL: R(6, 0, -40), shinL: R(0, 0, -44), footL: R(0, 0, -28),
      }), 'over'],
      [11, sm({
        hips: RP(-3, -8, 0, 0.10, -0.11, 0),
        spineLow: R(0, 8, -20), spineMid: R(0, 7, -15), chest: R(0, 16, -11),
        neck: R(0, -9, 19), head: R(0, -13, 13),
        clavR: R(-9, 18, -10), upperArmR: R(-14, 0, 88), forearmR: R(0, -6, 16), handR: R(0, 0, 20),
        clavL: R(11, -15, -2), upperArmL: R(17, 0, -42), forearmL: R(0, 19, 84), handL: R(0, 0, 13),
        thighR: R(-5, 0, 40), shinR: R(0, 0, -32), footR: R(0, 0, 15),
        thighL: R(6, 0, -36), shinL: R(0, 0, -42), footL: R(0, 0, -26),
      })],
      [19, g({ hips: RP(0, 4, 0, 0.04, -0.14, 0), spineLow: R(0, 0, 8), upperArmR: R(-10, 0, -6), forearmR: R(0, 0, 20), thighR: R(0, 0, 30), shinR: R(0, 0, -40) }), 'out'],
      [30, g({})],
    ],
  }),

  /** Forward throw: wind the victim back, then drive both arms through. */
  fthrow: makeClip({
    frames: 36, blendIn: 3, name: 'fthrow',
    keys: [
      [0, GRAB_HOLD_POSE(), 'anticipate'],
      [5, add(GRAB_HOLD_POSE(), { hips: RP(0, 16, 0, -0.05, -0.06, 0), chest: R(0, -20, 2), head: R(0, 14, 0), upperArmR: R(0, 0, -26), forearmR: R(0, 0, 22), upperArmL: R(0, 0, -18), thighL: R(0, 0, 14), shinL: R(0, 0, -22) }), 'anticipate'],
      [12, sm({ // release
        hips: RP(-3, -4, 0, 0.08, -0.05, 0),
        spineLow: R(0, 8, -12), spineMid: R(0, 8, -9), chest: R(0, 20, -6),
        neck: R(0, -11, 10), head: R(0, -15, 6),
        clavR: R(-10, 20, -10), upperArmR: R(-16, 0, 92), forearmR: R(0, -8, 16), handR: R(0, 0, -10),
        clavL: R(-4, 16, -8), upperArmL: R(4, 0, 78), forearmL: R(0, 10, 22), handL: R(0, 0, -8),
        thighR: R(-4, 0, 34), shinR: R(0, 0, -34), footR: R(0, 0, 16),
        thighL: R(5, 0, -30), shinL: R(0, 0, -16), footL: R(0, 0, -24),
      }), 'over'],
      [17, sm({
        hips: RP(-3, -6, 0, 0.075, -0.045, 0),
        spineLow: R(0, 8, -11), spineMid: R(0, 8, -8), chest: R(0, 18, -6),
        neck: R(0, -10, 10), head: R(0, -14, 6),
        clavR: R(-9, 18, -10), upperArmR: R(-15, 0, 86), forearmR: R(0, -8, 22), handR: R(0, 0, -8),
        clavL: R(-4, 14, -8), upperArmL: R(4, 0, 72), forearmL: R(0, 10, 28), handL: R(0, 0, -6),
        thighR: R(-4, 0, 31), shinR: R(0, 0, -31), footR: R(0, 0, 15),
        thighL: R(5, 0, -27), shinL: R(0, 0, -16), footL: R(0, 0, -21),
      })],
      [25, g({ hips: P(0.03, -0.03, 0), chest: R(0, 6, 0), upperArmR: R(0, 0, 26), forearmR: R(0, 0, -18), upperArmL: R(0, 0, 20) }), 'out'],
      [36, g({})],
    ],
  }),

  /** Back throw: full body rotation, throw out behind. */
  bthrow: makeClip({
    frames: 38, blendIn: 3, name: 'bthrow',
    keys: [
      [0, GRAB_HOLD_POSE(), 'anticipate'],
      [6, add(GRAB_HOLD_POSE(), { hips: RP(0, -14, 0, 0.04, -0.05, 0), chest: R(0, 12, 0), head: R(0, -10, 0), upperArmR: R(0, 0, 16), thighR: R(0, 0, 12), shinR: R(0, 0, -18) }), 'anticipate'],
      [15, sm({ // swung through to the rear
        hips: RP(4, 62, 0, -0.06, -0.07, 0),
        spineLow: R(0, 16, -8), spineMid: R(0, 14, -6), chest: R(0, 26, -4),
        neck: R(0, -14, 8), head: R(0, -22, 4),
        clavR: R(-10, 14, -8), upperArmR: R(-30, 0, 52), forearmR: R(0, -12, 30), handR: R(0, 0, -8),
        clavL: R(10, -10, -6), upperArmL: R(26, 0, 30), forearmL: R(0, 14, 40), handL: R(0, 0, -6),
        thighR: R(-6, 0, -22), shinR: R(0, 0, -22), footR: R(0, 0, -14),
        thighL: R(7, 0, 30), shinL: R(0, 0, -40), footL: R(0, 0, 18),
      }), 'over'],
      [20, sm({
        hips: RP(4, 58, 0, -0.055, -0.065, 0),
        spineLow: R(0, 15, -7), spineMid: R(0, 13, -6), chest: R(0, 24, -4),
        neck: R(0, -13, 8), head: R(0, -20, 4),
        clavR: R(-9, 13, -8), upperArmR: R(-28, 0, 48), forearmR: R(0, -12, 34), handR: R(0, 0, -6),
        clavL: R(9, -9, -6), upperArmL: R(24, 0, 28), forearmL: R(0, 13, 42), handL: R(0, 0, -4),
        thighR: R(-6, 0, -20), shinR: R(0, 0, -20), footR: R(0, 0, -12),
        thighL: R(7, 0, 27), shinL: R(0, 0, -37), footL: R(0, 0, 17),
      })],
      [28, g({ hips: R(0, 18, 0), chest: R(0, 8, 0), head: R(0, -8, 0), upperArmR: R(-10, 0, 16), thighL: R(0, 0, 10) }), 'out'],
      [38, g({})],
    ],
  }),

  /** Up throw: load low, launch straight up on the toes. */
  uthrow: makeClip({
    frames: 36, blendIn: 3, name: 'uthrow',
    keys: [
      [0, GRAB_HOLD_POSE(), 'anticipate'],
      [6, add(GRAB_HOLD_POSE(), { hips: P(0, -0.14, 0), spineLow: R(0, 0, -10), neck: R(0, 0, 10), upperArmR: R(0, 0, -14), forearmR: R(0, 0, 20), upperArmL: R(0, 0, -12), thighR: R(0, 0, 26), shinR: R(0, 0, -44), thighL: R(0, 0, 22), shinL: R(0, 0, -40) }), 'anticipate'],
      [13, sm({ // launch
        hips: RP(0, -12, 0, 0, 0.07, 0),
        spineLow: R(0, 6, 7), spineMid: R(0, 6, 6), chest: R(0, 8, 5),
        neck: R(0, -2, -10), head: R(0, -4, -9),
        clavR: R(-22, 6, 0), upperArmR: R(-16, 0, 166), forearmR: R(0, -6, 10), handR: R(0, 0, -12),
        clavL: R(22, -4, 0), upperArmL: R(14, 0, 158), forearmL: R(0, 8, 12), handL: R(0, 0, -10),
        thighR: R(-3, 0, -10), shinR: R(0, 0, -4), footR: R(0, 0, -36),
        thighL: R(4, 0, -14), shinL: R(0, 0, -6), footL: R(0, 0, -34),
      }), 'over'],
      [18, sm({
        hips: RP(0, -14, 0, 0, 0.05, 0),
        spineLow: R(0, 6, 6), spineMid: R(0, 6, 5), chest: R(0, 8, 4),
        neck: R(0, -2, -8), head: R(0, -4, -7),
        clavR: R(-20, 5, 0), upperArmR: R(-15, 0, 160), forearmR: R(0, -6, 18), handR: R(0, 0, -10),
        clavL: R(20, -4, 0), upperArmL: R(13, 0, 152), forearmL: R(0, 8, 20), handL: R(0, 0, -8),
        thighR: R(-3, 0, -8), shinR: R(0, 0, -6), footR: R(0, 0, -30),
        thighL: R(4, 0, -12), shinL: R(0, 0, -8), footL: R(0, 0, -28),
      })],
      [26, g({ hips: P(0, -0.08, 0), clavR: R(-6, 0, 0), clavL: R(6, 0, 0), upperArmR: R(-8, 0, 44), forearmR: R(0, 0, -20), upperArmL: R(6, 0, 40), thighR: R(0, 0, 24), shinR: R(0, 0, -38) }), 'out'],
      [36, g({})],
    ],
  }),

  /** Down throw: lift, then slam straight into the deck. */
  dthrow: makeClip({
    frames: 36, blendIn: 3, name: 'dthrow',
    keys: [
      [0, GRAB_HOLD_POSE(), 'anticipate'],
      [6, add(GRAB_HOLD_POSE(), { hips: P(0, 0.045, 0), spineLow: R(0, 0, 8), neck: R(0, 0, -8), head: R(0, 0, -6), clavR: R(-14, 0, 0), upperArmR: R(-14, 0, 54), forearmR: R(0, 0, -22), clavL: R(12, 0, 0), upperArmL: R(12, 0, 46), thighR: R(0, 0, -10) }), 'anticipate'],
      [13, sm({ // slam
        hips: RP(0, -24, 0, 0.02, -0.30, 0),
        spineLow: R(0, 10, -26), spineMid: R(0, 8, -20), chest: R(0, 8, -14),
        neck: R(0, 2, 26), head: R(0, 4, 20),
        clavR: R(12, 10, -6), upperArmR: R(-22, 0, 30), forearmR: R(0, -12, 16), handR: R(0, 0, 14),
        clavL: R(-12, -8, -6), upperArmL: R(20, 0, 24), forearmL: R(0, 14, 14), handL: R(0, 0, 12),
        thighR: R(-8, 0, 46), shinR: R(0, 0, -76), footR: R(0, 0, 34),
        thighL: R(9, 0, 34), shinL: R(0, 0, -66), footL: R(0, 0, 32),
      }), 'over'],
      [18, sm({
        hips: RP(0, -24, 0, 0.018, -0.28, 0),
        spineLow: R(0, 10, -24), spineMid: R(0, 8, -18), chest: R(0, 8, -13),
        neck: R(0, 2, 24), head: R(0, 4, 19),
        clavR: R(11, 9, -6), upperArmR: R(-21, 0, 26), forearmR: R(0, -12, 20), handR: R(0, 0, 13),
        clavL: R(-11, -7, -6), upperArmL: R(19, 0, 21), forearmL: R(0, 13, 18), handL: R(0, 0, 11),
        thighR: R(-8, 0, 43), shinR: R(0, 0, -72), footR: R(0, 0, 32),
        thighL: R(9, 0, 32), shinL: R(0, 0, -62), footL: R(0, 0, 30),
      })],
      [26, g({ hips: P(0, -0.10, 0), spineLow: R(0, 0, -8), upperArmR: R(-8, 0, 10), forearmR: R(0, 0, 14), thighR: R(0, 0, 26), shinR: R(0, 0, -40) }), 'out'],
      [36, g({})],
    ],
  }),

  /** Ledge attack: climb up and sweep through. */
  ledgeAttack: makeClip({
    frames: 32, blendIn: 3, name: 'ledgeAttack',
    keys: [
      [0, add(LEDGE_POSE(), { hips: P(0, 0.05, 0), upperArmR: R(0, 0, -14), upperArmL: R(0, 0, -12) }), 'out'],
      [7, add(CROUCH_POSE, { hips: RP(0, 6, 0, 0.04, -0.08, 0), spineLow: R(0, 0, -8), upperArmR: R(0, 0, 26), forearmR: R(0, 0, -30), thighR: R(0, 0, 14), shinR: R(0, 0, -14) }), 'snap'],
      [13, sm({ // sweeping strike while rising
        hips: RP(0, -20, 0, 0.05, -0.30, 0),
        spineLow: R(0, 10, -18), spineMid: R(0, 8, -13), chest: R(0, 14, -9),
        neck: R(0, -6, 20), head: R(0, -10, 14),
        clavR: R(-6, 16, -8), upperArmR: R(-12, 0, 104), forearmR: R(0, -8, 20), handR: R(0, 0, 12),
        clavL: R(8, -10, -4), upperArmL: R(18, 0, 20), forearmL: R(0, 18, 70), handL: R(0, 0, 12),
        thighR: R(-6, 0, 92), shinR: R(0, 0, -22), footR: R(0, 0, 20),
        thighL: R(9, 0, 44), shinL: R(0, 0, -100), footL: R(0, 0, 40),
      }), 'over'],
      [18, add(CROUCH_POSE, { hips: RP(0, 0, 0, 0.03, 0.02, 0), upperArmR: R(-6, 0, 40), forearmR: R(0, -6, -20), thighR: R(0, 0, 20), shinR: R(0, 0, 40), footR: R(0, 0, -14) })],
      [24, add(CROUCH_POSE, { hips: P(0, 0.10, 0), thighR: R(0, 0, -18), shinR: R(0, 0, 34), thighL: R(0, 0, -14), shinL: R(0, 0, 30) }), 'out'],
      [32, g({})],
    ],
  }),

  /** Get-up attack: a spinning ground sweep on the way to standing. */
  getupAttack: makeClip({
    frames: 30, blendIn: 3, name: 'getupAttack',
    keys: [
      [0, LIE, 'snap'],
      [6, add(LIE, { hips: RP(0, 26, -26, 0.04, 0.14, 0), spineLow: R(0, 8, -16), chest: R(0, 8, -12), neck: R(0, 0, 18), head: R(0, 6, 14), upperArmR: R(18, 0, -50), forearmR: R(0, 0, 60), thighR: R(0, 0, 50), shinR: R(0, 0, -76), thighL: R(0, 0, 34) }), 'out'],
      [12, sm({ // sweep — one leg whips around, weight on the planted hand
        hips: RP(0, -18, -14, 0.02, -0.46, 0),
        spineLow: R(0, 12, -26), spineMid: R(0, 9, -18), chest: R(0, 8, -13),
        neck: R(0, 2, 28), head: R(0, 6, 20),
        clavR: R(-6, 10, -8), upperArmR: R(-14, 0, 112), forearmR: R(0, -10, 18), handR: R(0, 0, 20),
        clavL: R(8, -6, -4), upperArmL: R(20, 0, 30), forearmL: R(0, 18, 70), handL: R(0, 0, 12),
        thighR: R(-22, 0, 84), shinR: R(0, 0, -10), footR: R(0, 0, 20),
        thighL: R(12, 0, 40), shinL: R(0, 0, -108), footL: R(0, 0, 42),
      }), 'over'],
      [17, add(CROUCH_POSE, { hips: RP(0, 0, 0, 0, -0.06, 0), thighR: R(0, 0, 24), shinR: R(0, 0, 30), upperArmR: R(0, 0, 30), forearmR: R(0, 0, -30) })],
      [23, add(CROUCH_POSE, { hips: P(0, 0.12, 0), thighR: R(0, 0, -20), shinR: R(0, 0, 36), thighL: R(0, 0, -16), shinL: R(0, 0, 32) }), 'out'],
      [30, g({})],
    ],
  }),
};

// ---------------------------------------------------------------------------
// pose builders used above (function declarations — hoisted on purpose)
// ---------------------------------------------------------------------------

/** Braced shield stance; `o` adds a settle delta. */
function SHIELD_POSE(o) {
  const base = merge(STANCE, {
    hips: RP(0, -30, 0, -0.03, -0.13, 0),
    spineLow: R(0, 10, -12), spineMid: R(0, 8, -9), chest: R(0, 8, -7),
    neck: R(0, 2, 12), head: R(0, 4, 8),
    clavR: R(-8, 10, -10), upperArmR: R(-26, 0, 56), forearmR: R(0, -22, 96), handR: R(0, 0, 14),
    clavL: R(8, -8, -8), upperArmL: R(24, 0, 44), forearmL: R(0, 24, 92), handL: R(0, 0, 12),
    thighR: R(-6, 0, 30), shinR: R(0, 0, -54), footR: R(0, 0, 24),
    thighL: R(7, 0, 24), shinL: R(0, 0, -48), footL: R(0, 0, 26),
  });
  return o ? add(base, o) : base;
}

/**
 * Ledge hang. Fighter.catchLedge puts the origin so the ledge lip is at
 * local (+0.37, +0.86*h) — the hands must land there: arms up-and-forward
 * with a bent elbow, hips dropped, legs dangling and slightly back.
 */
function LEDGE_POSE() {
  return merge(STANCE, {
    hips: RP(0, -12, 0, -0.05, -0.26, 0),
    spineLow: R(0, 6, 4), spineMid: R(0, 5, 3), chest: R(0, 6, 2),
    neck: R(0, 2, -6), head: R(0, 4, -6),
    clavR: R(-20, 10, -4), upperArmR: R(-14, 0, 104), forearmR: R(0, -12, 26), handR: R(0, 0, -14),
    clavL: R(20, -8, -4), upperArmL: R(12, 0, 100), forearmL: R(0, 14, 24), handL: R(0, 0, -12),
    thighR: R(-6, 0, 16), shinR: R(0, 0, -46), footR: R(0, 0, -14),
    thighL: R(7, 0, -12), shinL: R(0, 0, -22), footL: R(0, 0, -10),
  });
}

/** Holding a grabbed opponent at ~0.85u in front. */
function GRAB_HOLD_POSE() {
  return merge(STANCE, {
    hips: RP(0, -14, 0, 0.01, -0.06, 0),
    spineLow: R(0, 8, -6), spineMid: R(0, 7, -5), chest: R(0, 12, -4),
    neck: R(0, -6, 6), head: R(0, -9, 4),
    clavR: R(-6, 14, -8), upperArmR: R(-14, 0, 76), forearmR: R(0, -8, 26), handR: R(0, 0, 18),
    clavL: R(6, -8, -4), upperArmL: R(16, 0, -18), forearmL: R(0, 16, 70), handL: R(0, 0, 14),
    thighR: R(-5, 0, 20), shinR: R(0, 0, -30), footR: R(0, 0, 14),
    thighL: R(6, 0, -16), shinL: R(0, 0, -22), footL: R(0, 0, 12),
  });
}

/** Victory: chest proud, weight on the back leg, lead arm presented. */
function VICTORY_POSE() {
  return merge(STANCE, {
    hips: RP(0, -30, 0, -0.01, -0.02, 0.02),
    spineLow: R(0, 10, 6), spineMid: R(0, 8, 5), chest: R(0, 10, 4),
    neck: R(0, 2, -8), head: R(0, 6, -6),
    clavR: R(-12, 8, -4), upperArmR: R(-34, 0, 46), forearmR: R(0, -18, 74), handR: R(0, 0, 14),
    clavL: R(10, -6, -2), upperArmL: R(16, 0, -14), forearmL: R(0, 18, 34), handL: R(0, 0, 8),
    thighR: R(-4, 0, 14), shinR: R(0, 0, -12), footR: R(0, 0, 8),
    thighL: R(6, 0, -14), shinL: R(0, 0, -20), footL: R(0, 0, 14),
  });
}

/** One frame of the tumble spin: `spin` deg about the hips, `i` picks a flail. */
function tumblePose(spin, i) {
  const flail = [
    { armR: 70, armL: -50, thighR: 34, thighL: -20, sh: -40 },
    { armR: 40, armL: -80, thighR: -18, thighL: 40, sh: -60 },
    { armR: 84, armL: -30, thighR: 26, thighL: -30, sh: -30 },
    { armR: 30, armL: -66, thighR: -24, thighL: 30, sh: -54 },
  ][i & 3];
  return merge(AIR, {
    hips: RP(0, -16, spin, 0, 0.01, 0),
    spineLow: R(0, 6, 12), spineMid: R(0, 5, 9), chest: R(0, 6, 8),
    neck: R(0, 0, -14), head: R(0, 4, -12),
    clavR: R(-14, 0, 0), upperArmR: R(-40, 0, flail.armR), forearmR: R(0, -14, 30), handR: R(0, 0, -14),
    clavL: R(14, 0, 0), upperArmL: R(38, 0, flail.armL), forearmL: R(0, 16, 26), handL: R(0, 0, -12),
    thighR: R(-10, 0, flail.thighR), shinR: R(0, 0, flail.sh), footR: R(0, 0, -16),
    thighL: R(11, 0, flail.thighL), shinL: R(0, 0, flail.sh - 14), footL: R(0, 0, -14),
  });
}

/** Forward-smash coil, scaled by `k` (charge deepens it). */
function FSMASH_COIL(k) {
  return g(scale({
    hips: RP(2, 26, 0, -0.08, -0.13, 0),
    spineLow: R(0, -2, 10), spineMid: R(0, -2, 7), chest: R(0, -32, 5),
    neck: R(0, 14, -6), head: R(0, 22, -4),
    clavR: R(10, -16, 6), upperArmR: R(-20, 0, -52), forearmR: R(0, 0, 34), handR: R(0, 0, 10),
    clavL: R(-8, 12, 2), upperArmL: R(10, 0, -34), forearmL: R(0, 0, 28), handL: R(0, 0, 8),
    thighR: R(0, 0, -20), shinR: R(0, 0, 12), footR: R(0, 0, -6),
    thighL: R(0, 0, 20), shinL: R(0, 0, -40), footL: R(0, 0, 18),
  }, k));
}

/** Up-smash coil: crouch load with the arms cocked low. */
function USMASH_COIL(k) {
  return g(scale({
    hips: RP(0, 8, 0, -0.01, -0.24, 0),
    spineLow: R(0, 0, -16), spineMid: R(0, 0, -11), chest: R(0, -8, -8),
    neck: R(0, 4, 16), head: R(0, 8, 12),
    clavR: R(10, -8, 4), upperArmR: R(-6, 0, -54), forearmR: R(0, 0, -22), handR: R(0, 0, 8),
    clavL: R(-10, 8, 4), upperArmL: R(6, 0, -50), forearmL: R(0, 0, -20), handL: R(0, 0, 6),
    thighR: R(0, 0, 40), shinR: R(0, 0, -72), footR: R(0, 0, 34),
    thighL: R(0, 0, 34), shinL: R(0, 0, -66), footL: R(0, 0, 32),
  }, k));
}

/** Down-smash coil: up onto the toes, arms lifted, ready to slam. */
function DSMASH_COIL(k) {
  return g(scale({
    hips: RP(0, -6, 0, 0, 0.05, 0),
    spineLow: R(0, 0, 10), spineMid: R(0, 0, 8), chest: R(0, 2, 6),
    neck: R(0, 0, -10), head: R(0, 2, -8),
    clavR: R(-22, 4, 0), upperArmR: R(-14, 0, 78), forearmR: R(0, -10, -18), handR: R(0, 0, -8),
    clavL: R(22, -4, 0), upperArmL: R(12, 0, 72), forearmL: R(0, 12, -16), handL: R(0, 0, -6),
    thighR: R(0, 0, -12), shinR: R(0, 0, 10), footR: R(0, 0, -26),
    thighL: R(0, 0, -10), shinL: R(0, 0, 8), footL: R(0, 0, -24),
  }, k));
}

// ---------------------------------------------------------------------------
// ADDITIVE LAYERS — Animator.additive(name, weight)
// ---------------------------------------------------------------------------

Object.assign(clips, {
  /** Hit reaction: a one-shot jolt. Fires on every connected hit. */
  flinch: makeAdditive({
    frames: 14, name: 'flinch',
    keys: [
      [0, {}],
      [2, {
        hips: R(0, -4, -3), spineLow: R(0, 0, 7), spineMid: R(0, 0, 5), chest: R(0, -5, 4),
        neck: R(0, 3, -10), head: R(0, 5, -9),
        clavR: R(-5, -3, 0), upperArmR: R(-8, 0, -12), clavL: R(5, 3, 0), upperArmL: R(8, 0, -10),
        thighR: R(0, 0, 6), shinR: R(0, 0, -8), thighL: R(0, 0, 4), shinL: R(0, 0, -6),
      }, 'snap'],
      [6, { spineLow: R(0, 0, -3), chest: R(0, 2, -2), neck: R(0, -1, 4), head: R(0, -2, 4), upperArmR: R(0, 0, 5), upperArmL: R(0, 0, 4) }, 'out'],
      [14, {}],
    ],
  }),

  /** Slow idle breath — usable on top of any clip that lacks its own. */
  breathe: makeAdditive({
    frames: 130, loop: true, name: 'breathe',
    keys: [
      [0, {}],
      [40, { spineLow: R(0, 0, 1.2), spineMid: R(0, 0, 1.2), chest: R(0, 0, 1.8), clavR: R(-2, 0, 0), clavL: R(2, 0, 0), neck: R(0, 0, -1.4), head: R(0, 0, -0.8) }],
      [86, { spineLow: R(0, 0, -0.5), chest: R(0, 0, -0.6), clavR: R(0.8, 0, 0), clavL: R(-0.8, 0, 0), head: R(0, 0, 0.5) }],
      [130, {}],
    ],
  }),

  /** Charge quiver — drive with weight = chargeGlow on smash charges. */
  quiver: makeAdditive({
    frames: 6, loop: true, name: 'quiver',
    keys: [
      [0, { hips: R(0.9, 0.6, 0), chest: R(-1.1, 0, 0.7), head: R(1.4, -0.8, 0), forearmR: R(0, 0, 1.6), forearmL: R(0, 0, -1.4) }],
      [2, { hips: R(-1.1, -0.5, 0.4), chest: R(1.3, 0.4, -0.6), head: R(-1.2, 0.9, 0.5), forearmR: R(0, 0, -1.8), forearmL: R(0, 0, 1.5) }],
      [4, { hips: R(0.7, -0.7, -0.3), chest: R(-0.9, -0.5, 0.5), head: R(1.1, 0.6, -0.4), forearmR: R(0, 0, 1.3), forearmL: R(0, 0, -1.1) }],
      [6, { hips: R(0.9, 0.6, 0), chest: R(-1.1, 0, 0.7), head: R(1.4, -0.8, 0), forearmR: R(0, 0, 1.6), forearmL: R(0, 0, -1.4) }],
    ],
    lerp: 'linear',
  }),

  /** Shield-break / dizzy wobble. */
  woozy: makeAdditive({
    frames: 74, loop: true, name: 'woozy',
    keys: [
      [0, { hips: R(3, 4, 0), chest: R(-2, -3, 2), neck: R(0, 2, -3), head: R(4, -6, -2) }],
      [18, { hips: R(-3, -5, 1), chest: R(2, 4, -2), neck: R(0, -2, 2), head: R(-4, 7, 1) }],
      [37, { hips: R(2, 5, -1), chest: R(-3, -4, 3), neck: R(0, 3, -2), head: R(5, -5, -3) }],
      [56, { hips: R(-2, -4, 0), chest: R(3, 3, -1), neck: R(0, -3, 1), head: R(-3, 6, 2) }],
      [74, { hips: R(3, 4, 0), chest: R(-2, -3, 2), neck: R(0, 2, -3), head: R(4, -6, -2) }],
    ],
  }),
});

// ---------------------------------------------------------------------------
// table access
// ---------------------------------------------------------------------------

export const CLIP_NAMES = Object.keys(clips);

const _tableCache = new WeakMap();

/**
 * Clip table for a character: shared clips with `design.clips` merged over the
 * top (§4.3). Cached per character definition — safe to call every frame.
 */
export function clipsFor(charDef) {
  const over = charDef && charDef.design && charDef.design.clips;
  if (!over) return clips;
  let t = _tableCache.get(charDef);
  if (!t) { t = Object.assign(Object.create(null), clips, over); _tableCache.set(charDef, t); }
  return t;
}

export function hasClip(name) { return Object.prototype.hasOwnProperty.call(clips, name); }

export { clips as sharedClips };
export default clips;

