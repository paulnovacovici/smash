// render/CameraRig.js — the dynamic multi-target camera.
//
// In Smash the camera IS the game feel. This rig does five jobs at once:
//   1. exact framing   — solve the camera distance from the required world-space framing width
//   2. smoothing       — critically damped springs on centre + zoom (no lerp jitter, no KO lag)
//   3. action bias     — the centre is pulled toward fighters in hitstun / attacking
//   4. juice           — trauma shake, zoom punch, KO push-in, roll toward momentum
//   5. 3D-ness         — a small parallax dolly + look-at offset so the stage never feels flat
//
// VIEW layer: reads sim state, never mutates it. No Math.random in gameplay-visible paths
// (shake uses deterministic value noise driven by accumulated dt, so freezeView captures are
// reproducible frame for frame).
//
// Constructed by view/View.js as `new CameraRig(aspect, stageDef)` — stageDef may be null at
// construction time and assigned later via `rig.stage = stageDef`; both are handled.

import * as THREE from 'three';

const DEG = Math.PI / 180;

// ---------------------------------------------------------------- scratch (zero per-frame alloc)
const _v = new THREE.Vector3();
const _right = new THREE.Vector3();
const _up = new THREE.Vector3();

// ---------------------------------------------------------------- small maths helpers
function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
function mix(a, b, t) { return a + (b - a) * t; }
function smoothstep(t) { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); }
function num(v, fallback) { return (typeof v === 'number' && Number.isFinite(v)) ? v : fallback; }
function finite(v) { return typeof v === 'number' && Number.isFinite(v); }
/** frame-rate independent exponential blend factor */
function expo(k, dt) { return 1 - Math.exp(-k * dt); }

// Deterministic 1D value noise — smooth, zero-mean-ish, allocation free.
function hash1(n) {
  const s = Math.sin(n * 127.1) * 43758.5453123;
  return s - Math.floor(s);
}
function vnoise(t, seed) {
  const i = Math.floor(t);
  const f = t - i;
  const u = f * f * (3 - 2 * f);
  const a = hash1(i + seed * 57.31);
  const b = hash1(i + 1 + seed * 57.31);
  return (a + (b - a) * u) * 2 - 1;
}
/**
 * Two octaves — the second adds the grit that makes an impact read as an impact.
 * Gained up to roughly full [-1,1] range (raw smoothed value noise rarely reaches its extremes).
 */
function noise2(t, seed) {
  const n = vnoise(t, seed) * 0.68 + vnoise(t * 2.31 + 3.7, seed + 13) * 0.32;
  return clamp(n * 1.7, -1, 1);
}

/**
 * Implicit critically-damped spring (Ryan Juckett's stable form, zeta = 1).
 * Unconditionally stable at any dt, no overshoot, no residual jitter.
 * @param {{x:number,v:number}} s  spring state, mutated in place
 */
function spring(s, target, omega, dt) {
  if (!(dt > 0)) return s.x;
  if (!finite(target)) target = s.x;
  const f = 1 + 2 * dt * omega;
  const oo = omega * omega;
  const hoo = dt * oo;
  const hhoo = dt * hoo;
  const det = 1 / (f + hhoo);
  const nx = (s.x * f + s.v * dt + target * hhoo) * det;
  const nv = (s.v + hoo * (target - s.x)) * det;
  s.x = finite(nx) ? nx : target;
  s.v = finite(nv) ? nv : 0;
  return s.x;
}

// States whose fighters must not drag the framing around (matches game/Fighter.js `S`).
const IGNORED_STATES = new Set(['dead', 'respawn']);
// States that mean "this fighter is where the action is".
const ATTACK_STATES = new Set(['attack', 'smashCharge', 'special', 'grabbing', 'throw']);

const DEFAULT_CAM = { center: { x: 0, y: 2.6 }, minZoom: 11, maxZoom: 26, pad: 4.2 };
const DEFAULT_BLAST = { left: -24, right: 24, top: 18, bottom: -14 };

// ---------------------------------------------------------------- framing tuning
// The stage's `camera` block is a HINT giving the outer envelope. This rig deliberately frames
// far tighter than the hint: Smash-style composition wants the fighters to read as heavy, present
// bodies, not ants on a diorama.
//
// Round-2 rebuild. Three things drive the solve now, in this order:
//   * a SAFE AREA — the HUD owns the bottom ~14% of the frame and the camera must compose
//     entirely above it, so the lowest pair of feet never sits behind a damage plate;
//   * a HEAD LINE — the highest fighter's head is parked ~12% down from the top edge instead of
//     the ~27% of empty sky the round-1 rig left there;
//   * CONVERGENCE — when two fighters close on each other *and* the action is hot, the padding
//     collapses and the shot pushes in hard, so a scramble is unmistakably not a neutral still.
const TUNE = {
  minWidth: 6.2,     // hard floor — a KO push-in, right in their faces
  maxWidth: 18.5,    // ceiling — everyone scattered to the ledges

  // Padding, blended between "neutral" and "scramble" by the convergence term.
  padX: 0.95, padXTight: 0.28,       // air outside the outermost silhouette
  padTop: 0.62, padTopTight: 0.28,   // air above the highest head
  padBot: 0.55, padBotTight: 0.36,   // air below the lowest pair of feet

  // --- safe area, expressed as fractions of frame height measured from the TOP edge.
  feetLine: 0.845,   // HARD guard: the lowest feet never fall below this (HUD band lives below)
  feetAnchor: 0.78,  // ...and we aim to park them right here
  headLine: 0.12,    // the highest head is never allowed more sky than this above it
  comPull: 0.12,     // drift toward the action's centre of mass on top of that

  lead: 0.036,       // camera lead per unit/s of group momentum
  leadMax: 1.7,

  // --- convergence push-in
  convFar: 5.4,      // pair distance where the push-in starts
  convNear: 2.0,     // ...and where it is fully applied
  convHeatFloor: 0.22,  // proximity with no action still buys this fraction of the push-in
  convCrop: 0.34,    // extra width the push-in may steal from the full bounding box

  // --- drama (KO / big launch)
  koFill: 0.52,      // victim occupies this fraction of frame height at full drama
  koDur: 1.0,        // seconds
  koRelax: 0.45,     // how far the painted-world clamp relaxes during drama

  // A small camera lift with a compensating look-down. Content on the z=0 plane is unmoved, but
  // everything far away (the backdrop mountain ridge) rides UP the frame, which is what pulls the
  // ridge line off the fighters' heads.
  pitchLift: 0.34,

  // The world only exists out to roughly the blast zone; past that the backdrop runs out and we
  // start framing black void. Keep the *visible rectangle* inside this shrunken box.
  safeX: 0.70,       // fraction of the horizontal blast distance that is actually painted
  safeT: 0.84,
  safeB: 0.78,

  // --- showcase / portrait
  // `f.h` is the COLLISION height; every character's art overshoots it (titan's horns, bolt's
  // ear blades and crest, ember's spikes). `showCrown` is that overshoot budget as a fraction of
  // f.h, picked per character from design.features, and the framing solves for the SILHOUETTE
  // rather than the capsule. That is what puts all four portraits on the same head/feet lines
  // instead of cropping whoever has the tallest hair.
  showFill: 0.74,    // silhouette occupies this fraction of frame height
  showHead: 0.075,   // silhouette top sits this far down from the top edge
  showCrownBase: 0.12,
  showCrownHorns: 0.18,
  showCrownHair: 0.30,
  showCrownEars: 0.34,
};

export class CameraRig {
  /**
   * @param {number} aspect  width / height
   * @param {object|null} stageDef  a game/Stage.js Stage (or null — assign `rig.stage` later)
   */
  constructor(aspect, stageDef) {
    this.aspect = num(aspect, 16 / 9);
    if (this.aspect < 0.2) this.aspect = 16 / 9;

    // Vertical FOV in degrees. Deliberately long-lens: at these tight framing widths a wide lens
    // throws the platform's front face and the foreground set dressing violently outward and
    // bends the stage. A longer lens sits the camera further back for the same framing width,
    // which keeps the platform flat and Smash-like and stops near-camera props eating the edges.
    this.fov = 32;
    this.camera = new THREE.PerspectiveCamera(this.fov, this.aspect, 0.5, 400);
    this.camera.name = 'SmashCamera';

    this.stage = stageDef || null;
    this._stageRef = undefined;
    this._readStage(this.stage);

    // ---- smoothed state (spring x = value, v = velocity) ----
    this.sX = { x: this.homeX, v: 0 };
    this.sY = { x: this.homeY, v: 0 };
    this.sW = { x: clamp(this.stgW + this.pad * 1.6, this.minWidth, this.maxWidth), v: 0 };

    // stiffnesses — centre fast, zoom slow (asymmetric: zooming OUT is urgent, IN is lazy)
    this.omegaCenter = 10.0;
    this.omegaZoomIn = 4.5;
    this.omegaZoomOut = 7.2;

    // ---- action momentum (drives roll / parallax / look-at offset) ----
    this.momX = 0; this.momY = 0;

    // ---- trauma shake ----
    // Screen displacement at 1080p, roughly: light hit ~3px, mid ~13px, heavy ~30px, KO ~58px.
    this.trauma = 0;
    this.traumaDecay = 1.8;              // per second
    this.traumaGain = 0.95;              // shake(amount) -> trauma
    this.traumaExp = 1.85;               // trauma^exp drives amplitude (classic trauma curve)
    this.shakeTime = 0;
    this.shakeFreq = 23.5;               // Hz
    this.biasX = 0; this.biasY = 0;      // directional impact bias, unit-ish
    this.maxShakeAngle = 0.032;          // rad (~1.8deg) yaw/pitch at trauma 1
    this.maxShakeRoll = 0.020;           // rad (~1.15deg)
    this.maxShakeOffset = 0.42;          // world units

    // ---- zoom punch ----
    this.punchAmt = 0;                   // 0..1 fraction of framing width removed at peak
    this.punchT = 0;
    this.punchDur = 0.22;

    // ---- KO / drama cam ----
    this._koF = null;
    this.koT = 0;
    this.koDur = TUNE.koDur;
    this.koX = 0; this.koY = 0;
    this._koH = 1.68;
    this.koWeight = 0;                   // explicit koCam() envelope
    this.dramaWeight = 0;                // koCam OR an auto-detected kill launch
    this.dramaVignette = 0;              // 0..1 — read by PostFX (see camera.userData.smash)
    this.dramaDesat = 0;                 // 0..1 — background desaturation request
    this.suppressForeground = false;     // foreground set dressing must not occlude the money shot
    this._launch = 0;                    // smoothed auto-launch drama
    this._launchF = null;
    this.postfx = null;                  // optional: assign to drive vignette/grade directly

    // ---- convergence push-in ----
    this.conv = 0;                       // smoothed 0..1
    this._pxBuf = new Float64Array(16);
    this._pyBuf = new Float64Array(16);

    // ---- showcase / portrait mode ----
    this.showcaseF = null;
    this.showcaseOpts = null;
    this.sShow = { x: 0, v: 0 };         // 0 = gameplay framing, 1 = portrait framing

    // ---- misc ----
    this.time = 0;                       // accumulated view time (stops when frozen)
    this.frameWidth = this.sW.x;         // last applied framing width (post punch), read-only
    this.distance = 20;
    this.roll = 0;
    this._focus = { x: this.homeX, y: this.homeY, z: 0 };
    this._koLead = 0;

    this._snapNext = true;              // the very first update lands exactly, no opening swoop

    this.resize(this.aspect);
    this._apply(
      this.homeX, this.homeY, this.distanceForWidth(this.sW.x),
      this.homeX, this.homeY, 0, 0, 0, 0, 0, 0,
    );
  }

  // =============================================================== stage config
  _readStage(s) {
    this._stageRef = s;
    const c = (s && s.camera) || DEFAULT_CAM;
    // The stage hint is an outer envelope: the rig never frames LOOSER than the hint asks, and is
    // free to frame tighter. `Math.min` on both ends is what pushes the fighters up in the frame.
    this.minWidth = Math.max(3, Math.min(num(c.minZoom, DEFAULT_CAM.minZoom), TUNE.minWidth));
    this.maxWidth = Math.max(this.minWidth + 0.5,
      Math.min(num(c.maxZoom, DEFAULT_CAM.maxZoom), TUNE.maxWidth));
    this.pad = TUNE.padX;
    this.homeX = num(c.center && c.center.x, DEFAULT_CAM.center.x);
    this.homeY = num(c.center && c.center.y, DEFAULT_CAM.center.y);

    const b = (s && s.blast) || DEFAULT_BLAST;
    this.blastL = num(b.left, DEFAULT_BLAST.left);
    this.blastR = num(b.right, DEFAULT_BLAST.right);
    this.blastT = num(b.top, DEFAULT_BLAST.top);
    this.blastB = num(b.bottom, DEFAULT_BLAST.bottom);
    // painted-world rectangle — the frame must not wander outside this or we show the void
    this.safeL = this.blastL * TUNE.safeX;
    this.safeR = this.blastR * TUNE.safeX;
    this.safeT = this.blastT * TUNE.safeT;
    this.safeB = this.blastB * TUNE.safeB;

    // stage geometry bounds — used when there are no live fighters (title / stage_wide shots)
    let x1 = Infinity, x2 = -Infinity, y1 = Infinity, y2 = -Infinity;
    const plats = (s && s.platforms) || null;
    if (plats) {
      for (let i = 0; i < plats.length; i++) {
        const p = plats[i];
        if (!finite(p.x1) || !finite(p.x2) || !finite(p.y)) continue;
        if (p.x1 < x1) x1 = p.x1;
        if (p.x2 > x2) x2 = p.x2;
        if (p.y < y1) y1 = p.y;
        if (p.y > y2) y2 = p.y;
      }
    }
    if (!finite(x1) || x2 <= x1) { x1 = -8.6; x2 = 8.6; y1 = 0; y2 = 5.85; }
    const bottom = num(s && s.bodyBottom, y1 - 2);
    this.stgX1 = x1; this.stgX2 = x2;
    this.stgY1 = Math.min(bottom * 0.35, y1);   // don't count the whole hanging body
    this.stgY2 = y2 + 1.9;
    this.stgW = x2 - x1;
    this.stgCX = (x1 + x2) * 0.5;
    this.stgCY = (this.stgY1 + this.stgY2) * 0.5;
  }

  /** Explicit setter (View.js also just assigns `rig.stage = def`, which is fine). */
  setStage(stageDef) {
    this.stage = stageDef || null;
    this._readStage(this.stage);
  }

  // =============================================================== framing maths
  /** world half-height visible at distance d */
  _halfHeightAt(d) { return d * Math.tan(this.fov * 0.5 * DEG); }
  /** exact camera distance that fits `width` world units horizontally */
  distanceForWidth(width) {
    const t = Math.tan(this.fov * 0.5 * DEG) * this.aspect;
    return (width * 0.5) / Math.max(1e-4, t);
  }
  /** the framing width currently in use (post punch / KO) */
  get width() { return this.frameWidth; }
  get height() { return this.frameWidth / this.aspect; }

  resize(aspect) {
    const a = num(aspect, this.aspect);
    this.aspect = (a > 0.2 && a < 12) ? a : (16 / 9);
    this.camera.aspect = this.aspect;
    this.camera.fov = this.fov;
    this.camera.near = 0.5;
    this.camera.far = 400;
    this.camera.updateProjectionMatrix();
  }

  // =============================================================== public juice API
  /**
   * Trauma-based screen shake.
   * @param {number} amount 0..2 — 0.5 is a solid hit, 1.6 is a KO
   * @param {number} [x] world x of the impact (directional bias)
   * @param {number} [y] world y of the impact
   */
  shake(amount, x, y) {
    const a = num(amount, 0);
    if (a <= 0) return;
    // trauma is added, not set, but saturates — spamming hits never makes it nauseating
    const add = clamp(a, 0, 2) * this.traumaGain;
    this.trauma = clamp(this.trauma + add * (1 - this.trauma * 0.55), 0, 1);
    if (finite(x) && finite(y)) {
      let dx = x - this.sX.x;
      let dy = y - this.sY.x;
      const l = Math.hypot(dx, dy);
      if (l > 1e-3) { dx /= l; dy /= l; } else { dx = 0; dy = 0; }
      const w = clamp(a * 0.8, 0, 1);
      this.biasX = mix(this.biasX, dx, w);
      this.biasY = mix(this.biasY, dy, w);
    }
  }

  /**
   * Quick zoom-IN spike that eases back out.
   * @param {number} zoom01 fraction of the framing width to remove at the peak (0.05..0.30)
   * @param {number} [ms=220]
   */
  punch(zoom01, ms) {
    const z = clamp(num(zoom01, 0), 0, 0.4);
    if (z <= 0) return;
    const dur = clamp(num(ms, 220), 60, 900) / 1000;
    // keep whatever is still ringing out; take the stronger of the two
    const residual = this.punchAmt * this._punchEnv();
    if (z >= residual) {
      this.punchAmt = z;
      this.punchDur = dur;
      this.punchT = 0;
    }
  }

  _punchEnv() {
    if (this.punchAmt <= 0) return 0;
    const u = this.punchT / this.punchDur;
    if (u >= 1) return 0;
    const attack = 0.17;
    if (u < attack) return smoothstep(u / attack);
    const r = (u - attack) / (1 - attack);
    // ease-out cubic release: snappy in, silky out
    const e = 1 - r;
    return e * e * e;
  }

  /**
   * Dramatic push-in tracking the KO'd fighter toward the blast zone.
   * The victim is framed at ~47% of the frame height, the normal bounding-box solve is thrown
   * away for the duration, the painted-world clamp relaxes so the shot can chase them out past
   * the ledge, and `dramaVignette` / `dramaDesat` / `suppressForeground` go hot for the post
   * chain and the stage's foreground dressing.
   * @param {object} fighter
   * @param {{duration?:number}} [opts]
   */
  koCam(fighter, opts) {
    if (!fighter) return;
    this._koF = fighter;
    this.koT = 0;
    this.koDur = clamp(num(opts && opts.duration, TUNE.koDur), 0.25, 3);
    this.koX = num(fighter.x, this.sX.x);
    this.koY = num(fighter.y, this.sY.x) + num(fighter.h, 1.68) * 0.5;
    this._koH = num(fighter.h, 1.68);
    this._koLead = 0;
    // the drama must arrive on the very next frame, not spring in over 200ms
    this._launch = Math.max(this._launch, 0.55);
  }

  /**
   * Portrait framing for character-select / showcase screenshots.
   * Close, slightly low, three-quarter angle, gentle orbit.
   * Persists until `endShowcase()` (or `showcase(null)`), so the capture harness can
   * keep pumping update() and still get the portrait.
   * @param {object|null} fighter
   * @param {object} [opts] {height, azimuth, elevation, orbit, orbitSpeed, yOffset, snap, distMul}
   */
  showcase(fighter, opts) {
    if (!fighter) { this.endShowcase(); return; }
    this.showcaseF = fighter;
    this.showcaseOpts = opts || null;
    if (opts && opts.snap) { this.sShow.x = 1; this.sShow.v = 0; this._snapShow = true; }
  }
  endShowcase() { this.showcaseF = null; this.showcaseOpts = null; }

  /** Current look-at point. Same object every call (no per-frame allocation). */
  focusPoint() { return this._focus; }

  /** Kill all smoothing and settle instantly on the current target (used by capture scenarios). */
  snap() { this._snapNext = true; }

  /** Full reset — call between matches. */
  reset() {
    this.trauma = 0; this.biasX = 0; this.biasY = 0;
    this.punchAmt = 0; this.punchT = 0;
    this._koF = null; this.koT = this.koDur; this.koWeight = 0;
    this.dramaWeight = 0; this.dramaVignette = 0; this.dramaDesat = 0;
    this.suppressForeground = false;
    this._launch = 0; this._launchF = null; this.conv = 0;
    this.momX = 0; this.momY = 0;
    this.endShowcase();
    this.sShow.x = 0; this.sShow.v = 0;
    this.sX.x = this.homeX; this.sX.v = 0;
    this.sY.x = this.homeY; this.sY.v = 0;
    this.sW.x = clamp(this.stgW + this.pad * 1.6, this.minWidth, this.maxWidth); this.sW.v = 0;
    this._snapNext = true;
  }

  // =============================================================== per-frame
  /**
   * @param {number} dt seconds (0 when the view is frozen for a capture)
   * @param {Array} fighters
   * @param {object} stage  game/Stage.js Stage (may be null)
   */
  update(dt, fighters, stage) {
    let h = num(dt, 0);
    if (h < 0) h = 0;
    if (h > 1 / 15) h = 1 / 15;          // never let a hitch throw the camera

    const st = stage || this.stage || null;
    if (st !== this._stageRef) this._readStage(st);
    if (st && !this.stage) this.stage = st;

    this.time += h;

    // ---------------------------------------------------------- 1. gather live fighters
    const list = fighters || null;
    const n = list ? list.length : 0;

    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    let wSum = 0, wcx = 0, wcy = 0;
    let vSum = 0, vx = 0, vy = 0;
    let live = 0;
    let maxHeat = 0;                       // 0..1 "is anything actually happening"
    let bestLaunch = 0, launchF = null;    // auto-detected kill launch
    const bx = this._pxBuf, by = this._pyBuf;
    const blastSpan = Math.max(1, Math.max(-this.blastL, this.blastR));

    for (let i = 0; i < n; i++) {
      const f = list[i];
      if (!f) continue;
      if (f.visible === false) continue;
      if (IGNORED_STATES.has(f.state)) continue;
      if (typeof f.stocks === 'number' && f.stocks <= 0) continue;
      const fx = f.x, fy = f.y;
      if (!finite(fx) || !finite(fy)) continue;
      const fh = num(f.h, 1.68);
      const fw = num(f.w, 0.62) * 0.5;

      if (fx - fw < minX) minX = fx - fw;
      if (fx + fw > maxX) maxX = fx + fw;
      if (fy < minY) minY = fy;
      if (fy + fh > maxY) maxY = fy + fh;
      if (live < bx.length) { bx[live] = fx; by[live] = fy + fh * 0.5; }
      live++;

      const hitstun = num(f.hitstun, 0);
      const hitlag = num(f.hitlag, 0);
      const spd = Math.hypot(num(f.vx, 0), num(f.vy, 0));

      // --- action weight: hitstun and attacks pull the frame toward them
      let w = 1;
      if (hitstun > 0) w += 1.7;
      if (hitlag > 0) w += 0.6;
      if (ATTACK_STATES.has(f.state)) w += 1.0;
      if (f.state === 'smashCharge') w += 0.5 + num(f.chargeGlow, 0) * 0.8;
      if (num(f.comboCount, 0) > 1) w += 0.25;
      w += clamp(spd / 18, 0, 1) * 0.9;

      // --- heat: how hard the push-in is allowed to bite. A 3u standoff between two idle
      //     fighters is not a scramble; a 3u standoff mid-combo is.
      let heat = clamp(spd / 16, 0, 1) * 0.55;
      if (f.shielding) heat = Math.max(heat, 0.35);
      if (ATTACK_STATES.has(f.state)) heat = Math.max(heat, 0.85);
      if (f.state === 'smashCharge') heat = Math.max(heat, 0.70 + num(f.chargeGlow, 0) * 0.30);
      if (hitstun > 0 || hitlag > 0) heat = 1;
      if (heat > maxHeat) maxHeat = heat;

      // --- kill-launch detection. Both gates must be satisfied: deep hitstun, and already well
      //     outside the play area (past the ledge, heading for the blast zone). That fighter is
      //     effectively dead, so hijacking the frame for them costs the survivors nothing — and
      //     it is the single biggest beat in the game, so it must NOT be framed as a wide shot.
      const outX = Math.abs(fx) / blastSpan;
      let lg = Math.min(
        clamp((hitstun - 16) / 12, 0, 1),
        clamp((outX - 0.40) / 0.14, 0, 1),
      );
      // needs to actually be travelling, or be very deep into the blast corridor
      if (spd < 14 && outX < 0.55) lg = 0;
      if (lg > bestLaunch) { bestLaunch = lg; launchF = f; }

      wSum += w;
      wcx += (fx) * w;
      wcy += (fy + fh * 0.5) * w;

      vSum += w;
      vx += num(f.vx, 0) * w;
      vy += num(f.vy, 0) * w;
    }

    // ---------------------------------------------------------- 1b. convergence
    // Closest pair of body centres. Two fighters inside `convNear` with the action hot is a
    // scramble: the padding collapses and the shot bites into the bounding box.
    let pairD = Infinity;
    for (let i = 0; i < live && i < bx.length; i++) {
      for (let j = i + 1; j < live && j < bx.length; j++) {
        const d = Math.hypot(bx[i] - bx[j], by[i] - by[j]);
        if (d < pairD) pairD = d;
      }
    }
    let convT = 0;
    if (live > 1 && finite(pairD)) {
      const prox = clamp((TUNE.convFar - pairD) / (TUNE.convFar - TUNE.convNear), 0, 1);
      convT = prox * (TUNE.convHeatFloor + (1 - TUNE.convHeatFloor) * maxHeat);
    }
    // push in eagerly, release lazily (same asymmetry as the zoom springs)
    this.conv = mix(this.conv, convT, expo(convT > this.conv ? 9 : 3.2, h));
    if (!finite(this.conv)) this.conv = 0;
    const conv = clamp(this.conv, 0, 1);

    // A three- or four-way brawl still on stage should not be abandoned for one launched player;
    // a 1v1 (or a match already down to two) commits fully.
    if (live > 2) bestLaunch *= 0.6;
    this._launch = mix(this._launch, bestLaunch, expo(bestLaunch > this._launch ? 26 : 4.5, h));
    if (!finite(this._launch)) this._launch = 0;
    if (bestLaunch > 0) this._launchF = launchF;

    // ---------------------------------------------------------- 2. target centre + width
    //
    // Two-stage solve, and the order matters:
    //   a) the ZOOM comes from the padded bounding box alone, so an action bias can never inflate
    //      the framing (the old rig measured the required half-width about the *biased* centre,
    //      which fed back into itself and made every exchange zoom out);
    //   b) the CENTRE is then placed wherever the drama is and simply clamped into the slack that
    //      the chosen zoom leaves. Whenever there is slack — which is nearly always, because the
    //      shot is width-driven — the vertical target is anchored off the lowest pair of feet, so
    //      the stage floor settles into the lower third instead of us staring at sky.
    let tcx, tcy, tw;

    if (live === 0) {
      // no live fighters -> frame the stage itself
      tcx = this.stgCX;
      tcy = mix(this.stgCY, this.homeY, 0.5);
      const bw = (this.stgX2 - this.stgX1) + TUNE.padX * 1.55;
      const bh = (this.stgY2 - this.stgY1) + TUNE.padX * 1.15;
      tw = clamp(Math.max(bw, bh * this.aspect), this.minWidth, this.maxWidth);
      this.momX = mix(this.momX, 0, expo(3, h));
      this.momY = mix(this.momY, 0, expo(3, h));
    } else {
      // --- a) padding collapses as the fighters converge
      const padX = mix(TUNE.padX, TUNE.padXTight, conv);
      const padT = mix(TUNE.padTop, TUNE.padTopTight, conv);
      const padB = mix(TUNE.padBot, TUNE.padBotTight, conv);

      const cL = minX - padX, cR = maxX + padX;
      const cB = minY - padB, cT = maxY + padT;
      const contentH = maxY - minY;

      // --- b) the zoom must satisfy three separate constraints:
      //     1. the padded box fits horizontally
      //     2. the padded box fits vertically
      //     3. the SAFE AREA holds — with the lowest feet parked on `feetLine`, the highest head
      //        plus its padding still clears the top edge. This is what stops the HUD from
      //        eating a fighter's boots, and it is a *width* constraint because the frame is
      //        16:9: hh >= (contentH + padT) / (2 * feetLine).
      // A scramble is additionally allowed to bite into the horizontal box, so bystanders ride
      // the frame edge. This is applied to the horizontal term ONLY and before the max, so it can
      // never undercut the safe-area constraint and push a fighter's feet behind the HUD.
      // ...but it may only eat the PADDING, never a silhouette: a fighter sliced by the frame
      // edge reads as a bug, not as tension.
      const wFromX = Math.max((cR - cL) * (1 - TUNE.convCrop * conv), maxX - minX);
      const wFromY = (cT - cB) * this.aspect;
      // (1.03 margin: at exact equality loY and hiY below collapse onto each other and float
      // noise flips the solve into the degenerate branch, which is worth 40px of drift)
      const wFromSafe = ((contentH + padT) / TUNE.feetLine) * this.aspect * 1.03;
      tw = clamp(Math.max(wFromX, wFromY, wFromSafe), this.minWidth, this.maxWidth);
      const hw = tw * 0.5;
      const hh = hw / this.aspect;

      // momentum (also used for roll / parallax below)
      const mvx = vSum > 0 ? vx / vSum : 0;
      const mvy = vSum > 0 ? vy / vSum : 0;
      this.momX = mix(this.momX, clamp(mvx, -26, 26), expo(4.5, h));
      this.momY = mix(this.momY, clamp(mvy, -26, 26), expo(4.0, h));

      // --- c) where we WANT to look
      const boxCX = (minX + maxX) * 0.5;
      const actCX = wcx / wSum;
      const actCY = wcy / wSum;                       // action-weighted centre of mass
      const bias = live > 1 ? mix(0.5, 0.82, conv) : 0.85;
      const lead = clamp(this.momX * TUNE.lead, -TUNE.leadMax, TUNE.leadMax);
      const desX = mix(boxCX, actCX, bias) + lead;

      // Vertical. Screen fraction s (from the top) maps to world y = cy + hh * (1 - 2s), so a
      // LARGER cy drops the content down the frame. Two competing anchors:
      //   cyFeet — park the lowest pair of feet on `feetAnchor` (floor in the lower quarter)
      //   cyHead — never leave more than `headLine` of sky above the highest head
      // `max` picks whichever demands the camera sit higher, which means: a short content box
      // (everyone on the deck in a scramble) is floor-anchored, and a tall one (someone up on the
      // top platform) is head-anchored and pushes the floor down toward the HUD instead of
      // wasting a third of the frame on sky. Round 1 only ever did the first of those.
      const cyFeet = minY + hh * (2 * TUNE.feetAnchor - 1);
      const cyHead = maxY - hh * (1 - 2 * TUNE.headLine);
      const desY = mix(Math.max(cyFeet, cyHead), actCY, TUNE.comPull);

      // --- clamp the desire into the slack the zoom leaves, so nobody falls out of frame,
      //     and hard-stop the lowest feet from sinking into the HUD band.
      const loX = cR - hw, hiX = cL + hw;
      const loY = cT - hh;
      const hiY = Math.min(cB + hh, minY + hh * (2 * TUNE.feetLine - 1));
      tcx = loX <= hiX ? clamp(desX, loX, hiX) : desX;
      // If the two conflict the HUD guard wins: a fighter's boots disappearing behind a damage
      // plate reads as a bug, a tall outlier kissing the top edge reads as framing.
      tcy = loY <= hiY ? clamp(desY, loY, hiY) : hiY;
    }

    // ---------------------------------------------------------- 3. KO / drama cam
    let koW = 0;
    if (this._koF) {
      this.koT += h;
      const f = this._koF;
      if (finite(f.x) && finite(f.y)) {
        const lead = 0.11;
        this.koX = f.x + clamp(num(f.vx, 0) * lead, -3.0, 3.0);
        this.koY = f.y + num(f.h, 1.68) * 0.5 + clamp(num(f.vy, 0) * lead * 0.8, -2.4, 2.4);
        this._koH = num(f.h, this._koH);
      }
      const u = clamp(this.koT / this.koDur, 0, 1);
      const inT = 0.12, outT = 0.72;
      koW = u < inT ? smoothstep(u / inT)
        : (u > outT ? 1 - smoothstep((u - outT) / (1 - outT)) : 1);
      if (u >= 1) { this._koF = null; koW = 0; }
    }
    this.koWeight = koW;

    // The auto-launch cam is the same shot at slightly lower authority. It exists because a
    // fighter deep in hitstun, at kill speed, already past half the blast distance is the single
    // biggest beat in the game and it must not be framed as a wide two-shot.
    let dramaW = koW;
    let dramaX = this.koX, dramaY = this.koY, dramaH = this._koH;
    if (koW < 0.999 && this._launch > 0.01 && this._launchF) {
      const f = this._launchF;
      const lw = clamp(this._launch, 0, 1) * 0.96;
      if (lw > dramaW && finite(f.x) && finite(f.y)) {
        dramaW = lw;
        dramaH = num(f.h, 1.68);
        dramaX = f.x + clamp(num(f.vx, 0) * 0.10, -3.0, 3.0);
        dramaY = f.y + dramaH * 0.5 + clamp(num(f.vy, 0) * 0.08, -2.4, 2.4);
      }
    }
    if (bestLaunch <= 0.001 && koW <= 0.001) this._launchF = null;

    this.dramaWeight = dramaW;
    if (dramaW > 0) {
      tcx = mix(tcx, dramaX, dramaW * 0.96);
      tcy = mix(tcy, dramaY, dramaW * 0.96);
      // victim fills `koFill` of the frame height
      const koWidth = clamp((dramaH / TUNE.koFill) * this.aspect, this.minWidth, this.maxWidth);
      tw = mix(tw, koWidth, dramaW);
    }
    // published for PostFX / StageArt (see camera.userData.smash at the end of _apply)
    this.dramaVignette = dramaW;
    this.dramaDesat = dramaW * 0.75;
    this.suppressForeground = dramaW > 0.15;
    if (this.postfx) {
      this.postfx.setVignette?.(0.18 + 0.62 * dramaW);
    }

    // ---------------------------------------------------------- 4. painted-world clamp
    // Keep the whole visible rectangle inside the part of the world that actually has art in it.
    // Past this the backdrop runs out and the frame edges go to black void. Relaxed hard during a
    // KO push-in — that shot is close enough that the void never reaches the edge, and it has to
    // be free to chase the victim out past the ledge.
    {
      const hw = tw * 0.5;
      const hh = hw / this.aspect;
      const slack = 1 - TUNE.koRelax * dramaW;
      const mx = hw * slack;
      const my = hh * slack;
      const loX = this.safeL + mx, hiX = this.safeR - mx;
      const loY = this.safeB + my, hiY = this.safeT - my;
      tcx = loX <= hiX ? clamp(tcx, loX, hiX) : (this.safeL + this.safeR) * 0.5;
      tcy = loY <= hiY ? clamp(tcy, loY, hiY) : (this.safeB + this.safeT) * 0.5;
    }

    if (!finite(tcx)) tcx = this.homeX;
    if (!finite(tcy)) tcy = this.homeY;
    if (!finite(tw)) tw = this.maxWidth;

    // ---------------------------------------------------------- 5. springs
    // centre: fast, and faster still the further behind it is (KO launches never lag)
    const dist = Math.hypot(tcx - this.sX.x, tcy - this.sY.x);
    const omC = this.omegaCenter + Math.min(9, dist * 1.7) + dramaW * 16;
    // zoom: slow when tightening, urgent when the fight is escaping the frame — but a scramble
    // push-in is a *snap*, not a drift, or the still frame never shows it
    const omZ = (tw > this.sW.x ? this.omegaZoomOut : this.omegaZoomIn + conv * 6)
      + dramaW * 22;

    if (this._snapNext) {
      this._snapNext = false;
      this.sX.x = tcx; this.sX.v = 0;
      this.sY.x = tcy; this.sY.v = 0;
      this.sW.x = tw; this.sW.v = 0;
      this.conv = convT;
      this._launch = bestLaunch;
    } else {
      spring(this.sX, tcx, omC, h);
      spring(this.sY, tcy, omC * 0.92, h);
      spring(this.sW, tw, omZ, h);
    }
    if (!finite(this.sX.x)) { this.sX.x = tcx; this.sX.v = 0; }
    if (!finite(this.sY.x)) { this.sY.x = tcy; this.sY.v = 0; }
    if (!finite(this.sW.x)) { this.sW.x = tw; this.sW.v = 0; }

    let cx = this.sX.x;
    let cy = this.sY.x;
    let width = clamp(this.sW.x, this.minWidth * 0.55, this.maxWidth * 1.35);

    // ---------------------------------------------------------- 6. zoom punch
    if (this.punchAmt > 0) {
      this.punchT += h;
      const env = this._punchEnv();
      if (env <= 0 && this.punchT >= this.punchDur) { this.punchAmt = 0; this.punchT = 0; }
      width *= (1 - this.punchAmt * env);
    }
    this.frameWidth = width;

    // ---------------------------------------------------------- 7. shake
    this.shakeTime += h;
    if (this.trauma > 0) {
      this.trauma = Math.max(0, this.trauma - this.traumaDecay * h);
      if (this.trauma <= 0.0005) { this.trauma = 0; this.biasX = 0; this.biasY = 0; }
    }
    const mag = Math.pow(this.trauma, this.traumaExp);
    let shX = 0, shY = 0, shYaw = 0, shPitch = 0, shRoll = 0;
    if (mag > 0) {
      const t = this.shakeTime * this.shakeFreq;
      const nA = noise2(t, 1.0);
      const nB = noise2(t, 5.0);
      const nC = noise2(t * 0.72, 9.0);
      const nD = noise2(t * 1.13, 17.0);
      // isotropic component + a component that oscillates along the impact direction
      const dirAmp = 0.75;
      const ox = nA * 0.72 + this.biasX * nD * dirAmp;
      const oy = nB * 0.72 + this.biasY * nD * dirAmp;
      shYaw = -ox * mag * this.maxShakeAngle;
      shPitch = oy * mag * this.maxShakeAngle * 0.92;
      shRoll = nC * mag * this.maxShakeRoll;
      const off = mag * this.maxShakeOffset;
      shX = ox * off;
      shY = oy * off;
    }

    // ---------------------------------------------------------- 8. parallax / look-at / roll
    // A small look-at offset with an opposing camera offset gives real parallax without
    // meaningfully changing the framing.
    const lookX = clamp(this.momX * 0.026, -0.6, 0.6);
    const lookY = clamp(this.momY * 0.016, -0.4, 0.4);
    const speed01 = clamp(Math.hypot(this.momX, this.momY) / 20, 0, 1);
    // dolly: pull back a hair on fast action, plus a very slow breath so static shots live
    const dolly = speed01 * 0.55 + Math.sin(this.time * 0.37) * 0.14;
    // roll toward the action's momentum, max ~3 degrees
    const rollTarget = clamp(-this.momX * 0.0022 - this.momY * 0.0006, -3 * DEG, 3 * DEG);
    this.roll = mix(this.roll, rollTarget, expo(3.2, h));
    if (!finite(this.roll)) this.roll = 0;

    // A small camera LIFT with the look-at left on the focus plane. Content at z=0 is unmoved
    // (the optical axis still passes through the focus point), but the far backdrop rides up the
    // frame by ~(lift/distance)/tan(fov/2) — which is what lifts the mountain ridge line off the
    // fighters' heads without spending a single pixel of headroom.
    const lift = TUNE.pitchLift;
    const camX = cx - lookX * 0.55;
    const camY = cy - lookY * 0.42 + lift;
    const targetX = cx + lookX * 0.45;
    const targetY = cy + lookY * 0.35;

    // ---------------------------------------------------------- 9. showcase blend
    const showTarget = this.showcaseF ? 1 : 0;
    spring(this.sShow, showTarget, 12, h);
    if (!finite(this.sShow.x)) { this.sShow.x = showTarget; this.sShow.v = 0; }
    if (this._snapShow) { this._snapShow = false; this.sShow.x = showTarget; this.sShow.v = 0; }
    const sw = clamp(this.sShow.x, 0, 1);

    let px = camX, py = camY, pz = this.distanceForWidth(width) + dolly;
    let lx = targetX, ly = targetY, lz = 0;
    let rollTotal = this.roll + shRoll;

    if (sw > 0.0005) {
      const s = this._showcasePose();
      px = mix(px, s.px, sw); py = mix(py, s.py, sw); pz = mix(pz, s.pz, sw);
      lx = mix(lx, s.lx, sw); ly = mix(ly, s.ly, sw); lz = mix(lz, s.lz, sw);
      rollTotal = mix(rollTotal, shRoll, sw);
    }

    this.distance = pz;
    this._apply(px, py, pz, lx, ly, lz, rollTotal, shYaw, shPitch, shX, shY);
  }

  // =============================================================== showcase framing
  _showcasePose() {
    const f = this.showcaseF;
    const o = this.showcaseOpts || {};
    const out = this._showPose || (this._showPose = { px: 0, py: 0, pz: 0, lx: 0, ly: 0, lz: 0 });

    const fh = num(f && f.h, 1.68);
    const fx = num(f && f.x, 0);
    const fy = num(f && f.y, 0);
    const facing = (f && f.facing < 0) ? -1 : 1;

    // ---- vertical safe area ----
    // The HUD owns the bottom of the frame and the top edge crops horns/hair, so the portrait is
    // solved from two screen fractions rather than a magic world height: the SILHOUETTE top sits
    // at `showHead` and the silhouette occupies `showFill` of the frame height, which lands the
    // feet at ~0.82 — comfortably clear of the HUD band. `crown` is how far the art reaches past
    // the collision capsule, taken from design.features so each character's signature feature
    // survives the crop.
    const feat = (f && f.char && f.char.design && f.char.design.features) || null;
    let crown = num(o.crown, -1);
    if (crown < 0) {
      crown = TUNE.showCrownBase;
      if (feat) {
        if (feat.horns) crown = Math.max(crown, TUNE.showCrownHorns);
        const hair = feat.hair;
        if (hair === 'crest' || hair === 'spiked' || hair === 'mohawk' || hair === 'tall') {
          crown = Math.max(crown, TUNE.showCrownHair);
        }
        if (feat.ears === 'blade' || feat.antenna || feat.antennae) {
          crown = Math.max(crown, TUNE.showCrownEars);
        }
      }
    }
    const silhH = fh * (1 + clamp(crown, 0, 1.2));
    // Perspective at portrait range gains ~5% over the flat solve; solve flat for fill/1.05 so the
    // rendered silhouette lands on `showFill`.
    const fill = clamp(num(o.fill, TUNE.showFill), 0.25, 0.95) / 1.05;
    const headFrac = clamp(num(o.headFrac, TUNE.showHead), 0.02, 0.4);
    const height = clamp(num(o.height, silhH / fill), 1.1, 14);
    const yOff = num(o.yOffset, 0);
    const tx = fx;
    // look-at y such that the silhouette top lands exactly on `headFrac`
    const ty = fy + silhH - (0.5 - headFrac) * height + yOff;

    // exact distance so `height` world units fill the frame vertically, and at least
    // `height * 0.62` fills it horizontally (protects portrait-aspect windows)
    const tanH = Math.tan(this.fov * 0.5 * DEG);
    const dV = (height * 0.5) / tanH;
    const dH = (height * 0.62 * 0.5) / Math.max(1e-4, tanH * this.aspect);
    const R = Math.max(dV, dH) * clamp(num(o.distMul, 1), 0.4, 3);

    const orbitAmp = num(o.orbit, 5.0) * DEG;
    const orbitSpd = num(o.orbitSpeed, 0.11);
    const az = (num(o.azimuth, 26) * DEG) * facing + Math.sin(this.time * Math.PI * 2 * orbitSpd) * orbitAmp * facing;
    const el = num(o.elevation, -4.0) * DEG;      // negative => camera slightly below, looking up

    const ce = Math.cos(el), se = Math.sin(el);
    out.px = tx + R * ce * Math.sin(az);
    out.py = ty + R * se;
    out.pz = R * ce * Math.cos(az);
    out.lx = tx + Math.sin(az) * 0.06;
    out.ly = ty;
    out.lz = 0;
    return out;
  }

  // =============================================================== apply to the THREE camera
  _apply(px, py, pz, lx, ly, lz, roll, shYaw, shPitch, shX, shY) {
    const cam = this.camera;
    if (!finite(px) || !finite(py) || !finite(pz)) {
      px = this.homeX; py = this.homeY; pz = this.distanceForWidth(this.maxWidth);
      lx = this.homeX; ly = this.homeY; lz = 0;
      roll = 0; shYaw = 0; shPitch = 0; shX = 0; shY = 0;
      this.sX.x = px; this.sX.v = 0; this.sY.x = py; this.sY.v = 0;
      this.sW.x = this.maxWidth; this.sW.v = 0;
      this.trauma = 0;
    }
    pz = clamp(pz, 1.2, 320);

    cam.position.set(px, py, pz);
    cam.up.set(0, 1, 0);
    _v.set(num(lx, px), num(ly, py), num(lz, 0));
    cam.lookAt(_v);

    if (roll) cam.rotateZ(roll);
    if (shYaw) cam.rotateY(shYaw);
    if (shPitch) cam.rotateX(shPitch);

    if (shX || shY) {
      _right.set(1, 0, 0).applyQuaternion(cam.quaternion);
      _up.set(0, 1, 0).applyQuaternion(cam.quaternion);
      cam.position.addScaledVector(_right, shX).addScaledVector(_up, shY);
    }

    cam.updateMatrixWorld(true);

    this._focus.x = _v.x;
    this._focus.y = _v.y;
    this._focus.z = _v.z;

    // Publish the rig's dramatic state on the camera itself. StageArt.update() and PostFX both
    // already receive the camera, so this is a zero-coupling channel: read it if you want it.
    const ud = cam.userData.smash || (cam.userData.smash = {});
    ud.frameWidth = this.frameWidth;
    ud.koWeight = this.koWeight;
    ud.dramaWeight = this.dramaWeight;
    ud.vignette = this.dramaVignette;
    ud.desaturate = this.dramaDesat;
    ud.suppressForeground = this.suppressForeground;
    ud.convergence = this.conv;
  }

  dispose() {
    this._koF = null;
    this.showcaseF = null;
    this.showcaseOpts = null;
    this.stage = null;
  }
}

export default CameraRig;
