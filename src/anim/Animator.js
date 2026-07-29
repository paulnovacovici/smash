// ---------------------------------------------------------------------------
// SMASH — clip sampler, cross-fader and procedural overlay.   [agent: anim] §4.4
// ---------------------------------------------------------------------------
//   import { Animator } from '../anim/Animator.js';
//   const anim = new Animator(rig, clipTable);      // rig from Rig.js (§5)
//   anim.update(fighter.pose, dt, fighter);         // 3rd arg optional
//
// VIEW layer: reads sim state, never writes it. Zero allocation per frame.
//
// SPACE CONTRACT (see the header of Clips.js for the full axis table)
//   Clip rotations are DELTAS FROM THE RIG'S REST POSE, in the PARENT bone's
//   axes:      bone.quaternion = q(clipEulerXYZ) * restQuaternion
//              bone.position   = restPosition + clipPos * posScale
//   The rest pose is captured from the rig at construction time, so an all-zero
//   clip reproduces the rig's own A-pose exactly and a missing track holds rest.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { clips as SHARED_CLIPS, clipsFor } from './Clips.js';

const DEG = Math.PI / 180;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

/** Segment easing. `step`/`hold` return 0 so the previous key is held. */
const EASE = {
  linear: (t) => t,
  step: () => 0,
  hold: () => 0,
  smooth: (t) => t * t * (3 - 2 * t),
  smoother: (t) => t * t * t * (t * (t * 6 - 15) + 10),
  in: (t) => t * t,
  out: (t) => 1 - (1 - t) * (1 - t),
  inOut: (t) => (t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) * (1 - t)),
  /** hard, fast settle — impacts and snaps */
  snap: (t) => 1 - Math.pow(1 - t, 3.4),
  /** back-out: overshoots then settles — fast attacks, elastic recoveries */
  over: (t) => { const c = 1.9; const u = t - 1; return 1 + (c + 1) * u * u * u + c * u * u; },
  /** back-in: dips the wrong way first — anticipation */
  anticipate: (t) => { const c = 1.6; return t * t * ((c + 1) * t - c); },
};
const easeFn = (e) => (typeof e === 'function' ? e : EASE[e] || EASE.smooth);

const _warned = new Set();
function warnOnce(msg) {
  if (_warned.has(msg)) return;
  _warned.add(msg);
  if (typeof console !== 'undefined') console.warn('[anim] ' + msg);
}

// --------------------------------------------------------------------- eval
const _k = [0, 0, 0];

/**
 * Sample one [frame,x,y,z] key list at time `t` (frames) into `out`.
 * Linear scan — key lists are <= 10 long, so this beats a binary search.
 */
function evalKeys(keys, t, eases, fallback, out) {
  const n = keys.length;
  if (n === 0) { out[0] = 0; out[1] = 0; out[2] = 0; return; }
  const first = keys[0];
  if (n === 1 || t <= first[0]) { out[0] = first[1]; out[1] = first[2]; out[2] = first[3]; return; }
  const last = keys[n - 1];
  if (t >= last[0]) { out[0] = last[1]; out[1] = last[2]; out[2] = last[3]; return; }
  let i = 0;
  while (i < n - 2 && keys[i + 1][0] <= t) i++;
  const A = keys[i]; const B = keys[i + 1];
  const span = B[0] - A[0];
  let u = span > 0 ? (t - A[0]) / span : 1;
  const fn = (eases && eases[i]) || fallback;
  u = fn(u);
  out[0] = A[1] + (B[1] - A[1]) * u;
  out[1] = A[2] + (B[2] - A[2]) * u;
  out[2] = A[3] + (B[3] - A[3]) * u;
}

// ---------------------------------------------------------------------------

export class Animator {
  /**
   * @param rig    { bones: Record<string,THREE.Bone|THREE.Object3D>, ... } from Rig.js
   * @param table  clip table, or a character definition (its design.clips are merged)
   * @param opts   { blendIn, posScale, secondary, lean, squash }
   */
  constructor(rig, table = null, opts = {}) {
    this.rig = rig || null;
    this.table = Animator.resolveTable(table);

    // ---- bone slots -------------------------------------------------------
    const bonesMap = (rig && rig.bones) || null;
    this.names = [];
    this.bones = [];
    this.index = new Map();
    if (bonesMap) {
      for (const key of Object.keys(bonesMap)) {
        const b = bonesMap[key];
        if (!b || !b.quaternion || !b.position) continue;
        this.index.set(key, this.bones.length);
        this.names.push(key);
        this.bones.push(b);
      }
    }
    const n = this.n = this.bones.length;
    if (!n) warnOnce('Animator constructed without a rig — animation disabled');

    this.restQ = []; this.restP = [];
    this.qA = []; this.qB = []; this.qM = []; this.qL = [];
    this.pA = []; this.pB = []; this.pM = []; this.pL = [];
    for (let i = 0; i < n; i++) {
      const b = this.bones[i];
      this.restQ.push(b.quaternion.clone());
      this.restP.push(b.position.clone());
      this.qA.push(new THREE.Quaternion()); this.qB.push(new THREE.Quaternion());
      this.qM.push(new THREE.Quaternion()); this.qL.push(new THREE.Quaternion());
      this.pA.push(new THREE.Vector3()); this.pB.push(new THREE.Vector3());
      this.pM.push(new THREE.Vector3()); this.pL.push(new THREE.Vector3());
    }
    this.proc = new Float32Array(n * 3);      // procedural euler deg per bone
    this.procP = new Float32Array(n * 3);     // procedural position per bone

    // ---- playback state ---------------------------------------------------
    this.defaultBlend = opts.blendIn ?? 4;
    this.clipName = null;
    this.cur = null; this.curTime = 0;
    this.prev = null; this.prevTime = 0; this.prevSpeed = 1;
    this.fadeT = 0; this.fadeDur = 0; this.frozen = false;
    this.layers = [];
    this.elapsed = 0;

    // ---- procedural knobs (CharacterModel may set these directly) ---------
    this.lean = 0;              // -1..1, world +X (multiplied by facing)
    this.squash = 1;            // 0.78..1.18
    this.facing = 1;
    this.posScale = opts.posScale ?? 1;
    this.weights = {
      lean: opts.lean ?? 1,
      squash: opts.squash ?? 1,
      secondary: opts.secondary ?? 1,
    };

    this._compiled = new Map();
    this._e = new THREE.Euler(0, 0, 0, 'XYZ');
    this._q = new THREE.Quaternion();
    this._q2 = new THREE.Quaternion();
    this._springs = this._buildSprings();
  }

  /** Accepts a clip table, a character definition, or null. */
  static resolveTable(t) {
    if (!t) return SHARED_CLIPS;
    if (t.moves || t.design || t.stats) return clipsFor(t);   // character def
    return t;
  }

  setClipTable(t) {
    this.table = Animator.resolveTable(t);
    this._compiled = new Map();
    this.cur = null; this.prev = null; this.clipName = null;
    for (let i = this.layers.length - 1; i >= 0; i--) this.layers.pop();
  }

  /** Character height in units — scales `pos` tracks off the 1.68u reference. */
  setScale(heightUnits) { this.posScale = heightUnits ? heightUnits / 1.68 : 1; }
  setFacing(f) { this.facing = f < 0 ? -1 : 1; }

  // ------------------------------------------------------------- compilation
  _compile(clip) {
    let c = this._compiled.get(clip);
    if (c) return c;
    const list = [];
    const tracks = clip.tracks || {};
    for (const bone in tracks) {
      const i = this.index.get(bone);
      if (i === undefined) continue;              // bone absent on this rig
      const t = tracks[bone];
      const forced = t.lerp ? easeFn(t.lerp) : null;
      const base = t.ease ? easeFn(t.ease) : EASE.smooth;
      let eases = null;
      if (!forced && t.eases) {
        eases = new Array(t.eases.length);
        for (let k = 0; k < t.eases.length; k++) eases[k] = easeFn(t.eases[k]);
      }
      list.push({
        i,
        rot: t.rot || null,
        pos: t.pos || null,
        eases: forced ? null : eases,
        fallback: forced || base,
      });
    }
    c = {
      src: clip,
      frames: Math.max(1, clip.frames || 1),
      loop: !!clip.loop,
      wrap: clip.wrap !== false,
      blendIn: clip.blendIn === undefined ? this.defaultBlend : clip.blendIn,
      additive: !!clip.additive,
      list,
    };
    this._compiled.set(clip, c);
    return c;
  }

  _resolve(name) {
    const t = this.table;
    let clip = t[name];
    if (!clip) {
      if (name) warnOnce(`missing clip "${name}" — falling back to idle`);
      clip = t.idle || SHARED_CLIPS.idle;
    }
    return clip ? this._compile(clip) : null;
  }

  // ---------------------------------------------------------------- sampling
  _sample(c, t, qBuf, pBuf) {
    const n = this.n;
    for (let i = 0; i < n; i++) { qBuf[i].set(0, 0, 0, 1); pBuf[i].set(0, 0, 0); }
    if (!c) return;
    const list = c.list; const e = this._e; const q = this._q;
    for (let j = 0; j < list.length; j++) {
      const tr = list[j];
      if (tr.rot) {
        evalKeys(tr.rot, t, tr.eases, tr.fallback, _k);
        e.set(_k[0] * DEG, _k[1] * DEG, _k[2] * DEG, 'XYZ');
        qBuf[tr.i].setFromEuler(e);
      }
      if (tr.pos) {
        evalKeys(tr.pos, t, tr.eases, tr.fallback, _k);
        pBuf[tr.i].set(_k[0], _k[1], _k[2]);
      }
    }
    void q;
  }

  /** frames-position for a clip given the sim pose */
  _timeOf(c, pose) {
    if (!c) return 0;
    if (c.loop) {
      let nrm = pose && Number.isFinite(pose.norm) ? pose.norm : null;
      if (nrm === null) nrm = ((pose && pose.frame) || 0) / c.frames;
      if (c.wrap) { nrm -= Math.floor(nrm); if (!Number.isFinite(nrm)) nrm = 0; }
      else nrm = clamp(nrm, 0, 1);
      return nrm * c.frames;
    }
    const f = (pose && pose.frame) || 0;
    return clamp(f, 0, c.frames);
  }

  // ------------------------------------------------------------------ layers
  /**
   * Additive layer on top of the base pose (flinch / breathing / charge quiver).
   * @param name   clip name (must be an `additive` clip, but any clip works)
   * @param weight 0..1 target weight; <=0 fades the layer out and removes it
   * @param opts   { restart, speed, blend }  blend = seconds to reach `weight`
   */
  additive(name, weight = 1, opts = null) {
    if (!this.n) return null;
    let L = null;
    for (let i = 0; i < this.layers.length; i++) if (this.layers[i].name === name) { L = this.layers[i]; break; }
    if (weight <= 0) { if (L) L.target = 0; return L; }
    if (!L) {
      const clip = this.table[name] || SHARED_CLIPS[name];
      if (!clip) { warnOnce(`missing additive clip "${name}"`); return null; }
      L = { name, c: this._compile(clip), w: 0, target: weight, time: 0, speed: 1, blend: 0.07 };
      this.layers.push(L);
    }
    L.target = weight;
    if (opts) {
      if (opts.speed !== undefined) L.speed = opts.speed;
      if (opts.blend !== undefined) L.blend = opts.blend;
      if (opts.restart) L.time = 0;
    } else if (L.c && !L.c.loop && L.time >= L.c.frames) L.time = 0;
    return L;
  }

  clearLayers() { for (let i = this.layers.length - 1; i >= 0; i--) this.layers[i].target = 0; }

  _stepLayers(df) {
    for (let i = this.layers.length - 1; i >= 0; i--) {
      const L = this.layers[i];
      L.time += df * L.speed;
      if (!L.c.loop && L.time >= L.c.frames) { L.time = L.c.frames; L.target = 0; }
      else if (L.c.loop && L.time > L.c.frames) L.time -= L.c.frames * Math.floor(L.time / L.c.frames);
      const rate = L.blend > 0 ? (df / 60) / L.blend : 1;
      const d = L.target - L.w;
      L.w += Math.abs(d) <= rate ? d : Math.sign(d) * rate;
      if (L.w <= 0.0005 && L.target <= 0) { this.layers.splice(i, 1); }
    }
  }

  // -------------------------------------------------------------------- main
  /**
   * @param poseOrFighter  fighter.pose  (or the fighter itself)
   * @param dt             seconds since the last render frame
   * @param fighter        optional — supplies lean/squash/facing/velocity
   */
  update(poseOrFighter, dt = 1 / 60, fighter = null) {
    if (!this.n) return;
    let pose = poseOrFighter; let f = fighter;
    if (poseOrFighter && poseOrFighter.pose) { f = f || poseOrFighter; pose = poseOrFighter.pose; }
    if (!pose) pose = { clip: 'idle', frame: 0, norm: 0, speed: 1, loop: true };

    const d = clamp(dt || 0, 0, 1 / 15);
    const df = d * 60;                       // dt in 60fps frames
    this.elapsed += d;

    if (f) {
      if (Number.isFinite(f.lean)) this.lean = f.lean;
      if (Number.isFinite(f.squash)) this.squash = f.squash;
      if (f.facing) this.facing = f.facing < 0 ? -1 : 1;
    }

    // ---- clip selection + cross-fade bookkeeping --------------------------
    const name = pose.clip || 'idle';
    const c = this._resolve(name);
    if (!c) return;
    const t = this._timeOf(c, pose);

    if (this.cur === null) {
      this.cur = c; this.clipName = name; this.curTime = t;
      this.fadeT = 0; this.fadeDur = 0; this.prev = null; this.frozen = false;
    } else if (name !== this.clipName) {
      // cross-fade out of whatever was playing (it keeps animating while it fades)
      this.prev = this.cur; this.prevTime = this.curTime;
      this.prevSpeed = pose.speed || 1;
      this.frozen = false;
      this.fadeT = 0; this.fadeDur = Math.max(1, c.blendIn);
      this.cur = c; this.clipName = name;
    } else if (!c.loop && t < this.curTime - 1.5) {
      // same clip restarted (jab -> jab, crouchStart -> crouch, charge release):
      // freeze the pose we are showing and blend out of it, never rewind.
      for (let i = 0; i < this.n; i++) { this.qB[i].copy(this.qM[i]); this.pB[i].copy(this.pM[i]); }
      this.prev = null; this.frozen = true;
      this.fadeT = 0; this.fadeDur = Math.max(1, Math.min(c.blendIn, 4));
    }
    this.curTime = t;

    // ---- sample -----------------------------------------------------------
    this._sample(this.cur, this.curTime, this.qA, this.pA);

    let w = 1;
    if (this.fadeDur > 0) {
      this.fadeT += df;
      w = clamp(this.fadeT / this.fadeDur, 0, 1);
      w = EASE.smooth(w);
      if (this.fadeT >= this.fadeDur) { this.fadeDur = 0; this.prev = null; this.frozen = false; w = 1; }
    }

    if (w >= 1) {
      for (let i = 0; i < this.n; i++) { this.qM[i].copy(this.qA[i]); this.pM[i].copy(this.pA[i]); }
    } else {
      if (!this.frozen && this.prev) {
        this.prevTime += df * this.prevSpeed;
        if (this.prev.loop) {
          const fr = this.prev.frames;
          if (this.prev.wrap && this.prevTime > fr) this.prevTime -= fr * Math.floor(this.prevTime / fr);
        } else if (this.prevTime > this.prev.frames) this.prevTime = this.prev.frames;
        this._sample(this.prev, this.prevTime, this.qB, this.pB);
      }
      for (let i = 0; i < this.n; i++) {
        this.qM[i].slerpQuaternions(this.qB[i], this.qA[i], w);
        this.pM[i].lerpVectors(this.pB[i], this.pA[i], w);
      }
    }

    // ---- additive layers --------------------------------------------------
    if (this.layers.length) {
      this._stepLayers(df);
      for (let j = 0; j < this.layers.length; j++) {
        const L = this.layers[j];
        if (L.w <= 0.0005) continue;
        this._sample(L.c, L.time, this.qL, this.pL);
        const list = L.c.list;
        for (let m = 0; m < list.length; m++) {
          const i = list[m].i;
          this._q.set(0, 0, 0, 1).slerp(this.qL[i], L.w);
          this.qM[i].premultiply(this._q);
          this.pM[i].addScaledVector(this.pL[i], L.w);
        }
      }
    }

    // ---- procedural overlays ---------------------------------------------
    this.proc.fill(0); this.procP.fill(0);
    this._applyLean();
    this._applySquash();
    this._applySecondary(f, d);

    // ---- write to the skeleton -------------------------------------------
    const S = this.posScale;
    const e = this._e; const tq = this._q; const acc = this._q2;
    for (let i = 0; i < this.n; i++) {
      const b = this.bones[i];
      const o = i * 3;
      const px = this.proc[o]; const py = this.proc[o + 1]; const pz = this.proc[o + 2];
      if (px || py || pz) {
        e.set(px * DEG, py * DEG, pz * DEG, 'XYZ');
        tq.setFromEuler(e);
        acc.copy(this.qM[i]).premultiply(tq);
        b.quaternion.copy(acc).multiply(this.restQ[i]);
      } else {
        b.quaternion.copy(this.qM[i]).multiply(this.restQ[i]);
      }
      const rp = this.restP[i]; const mp = this.pM[i];
      b.position.set(
        rp.x + mp.x * S + this.procP[o],
        rp.y + mp.y * S + this.procP[o + 1],
        rp.z + mp.z * S + this.procP[o + 2],
      );
    }
  }

  // ------------------------------------------------------------- procedural
  _add(name, x, y, z) {
    const i = this.index.get(name);
    if (i === undefined) return;
    const o = i * 3;
    this.proc[o] += x; this.proc[o + 1] += y; this.proc[o + 2] += z;
  }

  _addPos(name, x, y, z) {
    const i = this.index.get(name);
    if (i === undefined) return;
    const o = i * 3;
    this.procP[o] += x; this.procP[o + 1] += y; this.procP[o + 2] += z;
  }

  /** fighter.lean -> spine/chest counter-rotation, head stays level. */
  _applyLean() {
    const k = clamp(this.lean, -1, 1) * this.facing * this.weights.lean;
    if (Math.abs(k) < 0.002) return;
    this._add('hips', 0, 0, -k * 2.0);
    this._add('spineLow', 0, 0, -k * 4.6);
    this._add('spineMid', 0, 0, -k * 4.0);
    this._add('chest', 0, -k * 2.4, -k * 3.0);
    this._add('neck', 0, 0, k * 4.6);
    this._add('head', 0, k * 1.6, k * 4.2);
    this._add('thighR', 0, 0, -k * 1.6);
    this._add('thighL', 0, 0, -k * 1.6);
    this._addPos('hips', k * 0.012 * this.posScale, 0, 0);
  }

  /** fighter.squash -> skeletal compress/stretch, so every clip gets it free. */
  _applySquash() {
    const k = (1 - this.squash) * this.weights.squash;   // >0 squashed, <0 stretched
    if (Math.abs(k) < 0.002) return;
    this._addPos('hips', 0, -k * 0.20 * this.posScale, 0);
    this._add('spineLow', 0, 0, -k * 3.4);
    this._add('spineMid', 0, 0, -k * 2.6);
    this._add('chest', 0, 0, -k * 2.0);
    this._add('neck', 0, 0, k * 3.4);
    this._add('head', 0, 0, k * 2.8);
    this._add('thighR', 0, 0, k * 19); this._add('shinR', 0, 0, -k * 34); this._add('footR', 0, 0, k * 15);
    this._add('thighL', 0, 0, k * 17); this._add('shinL', 0, 0, -k * 31); this._add('footL', 0, 0, k * 14);
    this._add('upperArmR', 0, 0, -k * 7); this._add('upperArmL', 0, 0, -k * 6);
    this._add('clavR', k * 3, 0, 0); this._add('clavL', -k * 3, 0, 0);
  }

  // --------------------------------------------------- secondary (hair/cape)
  _buildSprings() {
    const out = [];
    const defs = [
      // name,      up-pointing?, stiffness, damping, gain, droop
      ['hairA', true, 150, 17, 1.6, 0],
      ['hairB', true, 105, 14, 2.3, 0],
      ['scarfA', false, 130, 15, 2.1, 0],
      ['scarfB', false, 90, 12, 3.0, 0],
      ['capeA', false, 120, 15, 2.4, 0],
      ['capeB', false, 82, 12, 3.4, 0],
      ['tail', false, 110, 14, 2.6, 0],
    ];
    for (let i = 0; i < defs.length; i++) {
      const dfn = defs[i];
      if (!this.index.has(dfn[0])) continue;
      out.push({ name: dfn[0], up: dfn[1], k: dfn[2], c: dfn[3], gain: dfn[4], droop: dfn[5], z: 0, vz: 0, x: 0, vx: 0, phase: out.length * 1.7 });
    }
    return out;
  }

  /** Damped-spring trailing motion for optional hair/cape/scarf/tail bones. */
  _applySecondary(f, dt) {
    const springs = this._springs;
    if (!springs.length || this.weights.secondary <= 0) return;
    const lvx = f ? (f.vx || 0) * this.facing : 0;
    const lvy = f ? (f.vy || 0) : 0;
    const lean = clamp(this.lean, -1, 1) * this.facing;
    const w = this.weights.secondary;
    const h = clamp(dt, 0, 1 / 30);
    for (let i = 0; i < springs.length; i++) {
      const s = springs[i];
      const dirSign = s.up ? 1 : -1;
      let tz = dirSign * (lvx * s.gain + lean * 5) + (s.up ? Math.max(0, -lvy) * 0.55 : -Math.max(0, -lvy) * 0.9);
      tz = clamp(tz, -68, 68) + s.droop;
      const tx = Math.sin(this.elapsed * 1.7 + s.phase) * 2.6 + clamp(lvy * 0.25, -6, 6);
      s.vz += ((tz - s.z) * s.k - s.vz * s.c) * h;
      s.z += s.vz * h;
      s.vx += ((tx - s.x) * s.k * 0.6 - s.vx * s.c) * h;
      s.x += s.vx * h;
      this._add(s.name, s.x * w, 0, s.z * w);
    }
  }

  // ------------------------------------------------------------------ misc
  /** Snap the skeleton back to its rest pose and clear playback state. */
  reset() {
    for (let i = 0; i < this.n; i++) {
      this.bones[i].quaternion.copy(this.restQ[i]);
      this.bones[i].position.copy(this.restP[i]);
      this.qM[i].set(0, 0, 0, 1); this.pM[i].set(0, 0, 0);
    }
    this.cur = null; this.prev = null; this.clipName = null;
    this.fadeDur = 0; this.frozen = false;
    this.layers.length = 0;
    for (let i = 0; i < this._springs.length; i++) {
      const s = this._springs[i]; s.z = 0; s.vz = 0; s.x = 0; s.vx = 0;
    }
  }

  dispose() {
    this._compiled.clear();
    this.layers.length = 0;
    this.bones.length = 0;
    this.index.clear();
    this.n = 0;
  }
}

export { EASE, clipsFor };
export default Animator;
