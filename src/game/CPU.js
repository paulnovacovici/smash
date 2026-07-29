// CPU.js — the AI opponent.
//
// PURE SIM: no three.js, no DOM, no Math.random (deterministic `rng()` only), no allocation
// inside `think()`. Runs up to 4x per 60Hz sim frame.
//
// The controller drives a real `InputState` and reproduces `InputManager.poll`'s derived-state
// pass (press buffers + smash-flick history) exactly, so buffering, smash inputs, DI and SDI
// behave identically for CPUs and humans. Everything the AI "knows" about its opponents is read
// through a delay ring buffer whose depth is the level's reaction time — low levels literally see
// an older world.
//
// Layers, highest priority first:
//   hitlag DI/SDI -> respawn -> grabbed mash -> hitstun -> knockdown getup -> ledge options ->
//   grab-hold throw choice -> RECOVERY (offstage) -> threat reaction (shield/roll/spotdodge/
//   airdodge/jump) -> punish -> combo -> edgeguard -> neutral spacing.

import { CFG, DT } from '../core/Config.js';
import { rng } from '../core/Rand.js';
import { InputState, BTN } from '../core/Input.js';
import { S } from './Fighter.js';
import * as KB from './Knockback.js';

// ---- constants mirrored from core/Input.js (keep in sync) ----
const BUFFER_FRAMES = 8;
const SMASH_THRESH = 0.79;
const RING = 28;                 // perception history depth (>= max reaction + slack)

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const sgn = (v) => (v < 0 ? -1 : v > 0 ? 1 : 0);

// ---------------------------------------------------------------------------
// Level tuning. Index 0 == level 1.
const LV = {
  reaction:   [18, 16, 14, 12, 10, 8, 6, 4, 3],
  optimal:    [0.20, 0.30, 0.40, 0.52, 0.62, 0.72, 0.82, 0.90, 0.96],
  defense:    [0.06, 0.12, 0.20, 0.30, 0.42, 0.55, 0.70, 0.82, 0.92],
  aggression: [0.30, 0.38, 0.46, 0.55, 0.63, 0.71, 0.79, 0.87, 0.94],
  techRate:   [0.05, 0.12, 0.22, 0.35, 0.50, 0.62, 0.75, 0.86, 0.95],
  diQ:        [0.00, 0.10, 0.22, 0.36, 0.50, 0.65, 0.78, 0.90, 1.00],
  jitter:     [0.34, 0.29, 0.24, 0.19, 0.15, 0.11, 0.08, 0.05, 0.03],
  fuzz:       [1.50, 1.30, 1.10, 0.90, 0.72, 0.56, 0.42, 0.28, 0.18],
  planEvery:  [11, 10, 9, 8, 7, 6, 4, 3, 2],
  mash:       [0.15, 0.22, 0.30, 0.40, 0.50, 0.60, 0.72, 0.85, 0.95],
  shieldMax:  [10, 14, 18, 22, 26, 30, 32, 34, 36],
  combo:      [0.05, 0.12, 0.22, 0.35, 0.48, 0.60, 0.74, 0.86, 0.95],
  edge:       [0.02, 0.06, 0.12, 0.22, 0.35, 0.50, 0.66, 0.80, 0.92],
  attackGap:  [40, 34, 28, 23, 18, 14, 11, 8, 6],   // min frames between attack attempts
  // how often recovery is routed through the LEDGE instead of flying back onto the stage.
  // Real players live on the ledge; a level 1 CPU has never heard of it.
  ledgeAim:   [0.08, 0.16, 0.26, 0.40, 0.54, 0.68, 0.80, 0.89, 0.95],
  // how reliably a shielding opponent gets closed down and grabbed
  shieldPun:  [0.03, 0.06, 0.11, 0.19, 0.30, 0.44, 0.60, 0.76, 0.90],
  // how much the AI trusts its own mobility (drift away, reposition) over blocking
  evade:      [0.10, 0.18, 0.28, 0.40, 0.52, 0.64, 0.75, 0.85, 0.93],
};

const GROUND_MOVES = ['jab1', 'ftilt', 'utilt', 'dtilt', 'dashAttack', 'fsmash', 'usmash', 'dsmash', 'nspecial', 'sspecial', 'dspecial'];
const AIR_MOVES = ['nair', 'fair', 'bair', 'uair', 'dair'];

// ---------------------------------------------------------------------------
/** One delayed observation of an opponent. Pooled — never reallocated. */
function makeSnap() {
  return {
    valid: false, x: 0, y: 0, vx: 0, vy: 0, facing: 1, state: S.IDLE, move: null, moveId: null,
    moveFrame: 0, damage: 0, weight: 100, w: 0.6, h: 1.68, grounded: false, hitstun: 0, hitlag: 0,
    shielding: false, stocks: 1, intangible: 0, invuln: 0, jumpsUsed: 0, stateFrame: 0,
  };
}

export class CPU {
  constructor(fighter, match, level = 5) {
    this.f = fighter;
    this.level = clamp(Math.round(level) || 5, 1, 9);
    const i = this.level - 1;
    this.P = {
      reaction: LV.reaction[i], optimal: LV.optimal[i], defense: LV.defense[i],
      aggression: LV.aggression[i], techRate: LV.techRate[i], diQ: LV.diQ[i],
      jitter: LV.jitter[i], fuzz: LV.fuzz[i], planEvery: LV.planEvery[i], mash: LV.mash[i],
      shieldMax: LV.shieldMax[i], combo: LV.combo[i], edge: LV.edge[i], attackGap: LV.attackGap[i],
      ledgeAim: LV.ledgeAim[i], shieldPun: LV.shieldPun[i], evade: LV.evade[i],
    };

    // ---- the input surface handed back to the sim ----
    this.inp = new InputState();
    this.inp.kind = 'cpu';
    this.inp.connected = true;
    this.inp.shieldAnalog = 0;

    // ---- runtime scratch (all preallocated) ----
    this.t = 0;
    this.head = 0;
    this.warm = false;
    this.match = null;
    this.opps = [];
    this.ring = [];
    this.ledgeL = -8.6; this.ledgeR = 8.6; this.ledgeY = 0;
    this.mainX1 = -8.6; this.mainX2 = 8.6;
    this.blast = CFG.blastZone;

    this.moveInfo = Object.create(null);
    this.recent = new Array(14).fill(null);
    this.recentAt = 0;
    this.lastSeenMoveId = null;

    this.plan = 'neutral';
    this.planUntil = 0;
    this.planDir = 1;
    this.attackCool = 0;
    this.shieldFrames = 0;
    this.shieldCool = 0;
    this.def = 0;              // 0 none, 1 shield, 2 roll, 3 spotdodge
    this.defUntil = 0;
    this.defDir = 1;
    this.idleFrames = 0;
    this.holdJump = 0;
    this.chargeHold = 0;
    this.diSign = 1;
    this.usedDJ = false;
    this.reactJitter = 0;
    this.target = null;
    this.tView = null;
    this.tIndex = -1;
    this.wantFullHop = false;
    this.ledgeWait = 0;
    this.spaceErr = 0;
    this.tauntCool = 240;

    // ---- mobility / ledge / chase scratch (preallocated) ----
    this.goLedge = true;        // this offstage trip is routed through the ledge
    this.tripDecided = false;
    this.chaseUntil = 0;        // offstage edgeguard commitment window
    this.usY0 = 0;              // uspecial height bookkeeping (adaptive recovery estimate)
    this.usPeak = 0;
    this.usX0 = 0;
    this.usActive = false;
    this.disengage = 0;         // hit-and-run timer for mobile characters
    this.predX = 0; this.predY = 0;   // predicted target position (combo continuation)

    this._scanMoves();
    this._profile();
    if (match) this._bind(match);
  }

  /**
   * Turn the character's own stats into play-style weights, so the four are not piloted
   * identically. `evasion` is the master dial: 0 = grounded bruiser that blocks and swings,
   * 1 = airborne glass cannon that never stands where the hitbox is.
   */
  _profile() {
    const st = this.f.stats;
    const D = CFG.fighter;
    const air = st.airSpeed / D.airSpeed;
    const light = D.weight / st.weight;
    const squat = D.jumpsquat / st.jumpsquat;
    this.evasion = clamp(
      ((air - 1) * 1.6 + (light - 1) * 1.3 + (st.jumps - 2) * 0.28 + (squat - 1) * 0.18) * 0.75,
      0, 1);
    this.airBias = 0.20 + this.evasion * 0.62;      // preference for aerial approach
    this.shieldBias = clamp(1.0 - this.evasion * 0.75, 0.35, 1.0);
    // fast characters get to act more often; the flat attack gap otherwise erases their frame data
    this.gapMul = clamp(0.55 + this.fastest * 0.09, 0.55, 1.1);
    this.P.attackGap = Math.max(4, Math.round(this.P.attackGap * this.gapMul));
    // how far out this character likes to sit, scaled by how well it can escape
    this.grappler = clamp(
      (this.grabRange / Math.max(0.6, this.pokeRange) - 0.55) * 1.7 + (st.weight / D.weight - 1) * 1.1, 0, 1);
    this.standoff = (this.evasion - 0.32) * 1.1;
    // Zoner dial: a projectile plus a long poke plus low ground speed = hold the space and make
    // them come to you. Derived from the character's own kit, never hard-coded per id.
    // A slow character with a long grab is a GRAPPLER, not a zoner — keep the two exclusive or
    // Titan gets piloted as a camper, which is the opposite of his design.
    this.zoning = this.hasProjectile
      ? clamp(0.30 + (this.pokeRange - 1.5) * 0.55, 0, 1) * (1 - this.grappler)
      : 0;
    this.P.shieldMax = Math.max(6, Math.round(this.P.shieldMax * this.shieldBias));
    // double-jump height, used for the offstage-chase safety budget
    this.djRise = (st.doubleJumpVel * st.doubleJumpVel) / (2 * st.gravity);
  }

  // =========================================================================
  // setup
  // =========================================================================
  _bind(match) {
    this.match = match;
    const f = this.f;
    this.opps.length = 0;
    this.ring.length = 0;
    for (let i = 0; i < match.fighters.length; i++) {
      const o = match.fighters[i];
      if (o === f) continue;
      this.opps.push(o);
      const buf = new Array(RING);
      for (let k = 0; k < RING; k++) buf[k] = makeSnap();
      this.ring.push(buf);
    }
    const st = match.stage;
    if (st) {
      this.blast = st.blast || CFG.blastZone;
      let main = null;
      for (const p of st.platforms) {
        if (p.ledgeL || p.ledgeR) { main = p; break; }
      }
      if (!main) main = st.platforms[0];
      if (main) {
        this.mainX1 = main.x1; this.mainX2 = main.x2; this.ledgeY = main.y;
        this.ledgeL = main.x1; this.ledgeR = main.x2;
      }
    }
    this.warm = false;
  }

  /** Precompute a frame-data summary per move so `think` never walks hitbox arrays blindly. */
  _scanMoves() {
    const moves = this.f?.char?.moves || {};
    for (const id in moves) {
      const m = moves[id];
      if (!m) continue;
      const info = {
        id, def: m,
        startup: 999, endActive: 0, total: m.total ?? 30, iasa: m.iasa ?? (m.total ?? 30),
        dmg: 0, reach: 0.4, lowY: 0.2, highY: 1.4, bkb: 0, kbg: 0, angle: 45,
        spike: false, aerial: !!m.aerial, grounded: !!m.grounded, special: !!m.special,
        helpless: !!m.helpless, charge: !!m.charge, rise: 0, dash: 0,
        armor: m.armor || null,
        chargeMul: m.charge?.damageMul ?? 1.38,
      };
      if (m.hitboxes && m.hitboxes.length) {
        info.lowY = 99; info.highY = -99;
        for (let k = 0; k < m.hitboxes.length; k++) {
          const h = m.hitboxes[k];
          const r = h.r ?? 0.4;
          const fr = h.frames || [4, 6];
          if (fr[0] < info.startup) info.startup = fr[0];
          if (fr[1] > info.endActive) info.endActive = fr[1];
          if ((h.damage || 0) > info.dmg) {
            info.dmg = h.damage || 0;
            info.angle = h.angle === 361 ? 40 : (h.angle ?? 45);
            info.bkb = h.bkb ?? 20; info.kbg = h.kbg ?? 100;
          }
          const rx = Math.abs(h.x ?? 0) + r;
          if (rx > info.reach) info.reach = rx;
          const hy = h.y ?? 0.9;
          if (hy - r < info.lowY) info.lowY = hy - r;
          if (hy + r > info.highY) info.highY = hy + r;
          const a = h.angle ?? 45;
          if (a >= 250 && a <= 300) info.spike = true;
        }
      }
      if (info.startup === 999) info.startup = Math.max(2, Math.round(info.total * 0.3));
      if (info.lowY > info.highY) { info.lowY = 0.2; info.highY = 1.4; }

      // recovery-relevant momentum: how much height / distance the move grants
      if (m.momentum) {
        let vy = 0, vx = 0;
        for (let k = 0; k < m.momentum.length; k++) {
          const mm = m.momentum[k];
          if ((mm.vy ?? 0) > vy) vy = mm.vy;
          if (Math.abs(mm.vx ?? 0) > Math.abs(vx)) vx = mm.vx;
        }
        const g = this.f.stats?.gravity || 42;
        let rise = (vy * vy) / (2 * g);
        if (m.gravityOff) rise += vy * Math.max(0, (m.gravityOff[1] - m.gravityOff[0])) * DT;
        info.rise = clamp(rise, 0, 11);
        info.dash = Math.abs(vx) * Math.max(0.15, (m.total ?? 30) * DT * 0.5);
      }
      this.moveInfo[id] = info;
    }
    const us = this.moveInfo.uspecial;
    // The balance contract guarantees uspecial recovers ~4u below the ledge at 6u out, but the
    // static estimate only sees a `momentum` block — a recovery driven by `onFrame` (Bolt) reads
    // as 0 and one with a big momentum spike (Ember) reads ~55% too high. Overestimating the
    // recovery is how a CPU dies offstage, so START PESSIMISTIC and learn the real number from
    // watching our own uspecial in `_learnRecovery`.
    this.usRise = us ? clamp(us.rise || 0, 3.4, 5.0) : 0;
    this.usReach = us ? clamp(us.dash || 0, 1.0, 4.0) : 0;
    this.hasUspecial = !!us;

    // longest safe poke — the spacing the AI wants to sit at
    let poke = 1.1;
    for (const id of ['ftilt', 'dtilt', 'jab1', 'fair', 'bair', 'dashAttack']) {
      const mi = this.moveInfo[id];
      if (mi && mi.startup <= 14 && mi.reach > poke) poke = mi.reach;
    }
    this.pokeRange = poke;
    this.grabRange = this.moveInfo.grab ? this.moveInfo.grab.reach : 0.9;

    // Does this character own a real zoning tool? A projectile plus a long poke means the
    // gameplan is "hold the middle of the screen", not "walk in and press buttons".
    // The best "swing through it" option this character owns. Only Titan has armour, and it is
    // his entire defensive identity — blocking is what gets a grappler grabbed.
    this.armorMove = null; this.armorThresh = 0; this.armorLo = 0; this.armorHi = 0;
    for (const id of GROUND_MOVES) {
      const mi = this.moveInfo[id];
      if (!mi || !mi.armor || !mi.dmg) continue;
      if (mi.armor.frames[0] > 9 || mi.startup > 18) continue;
      if ((mi.armor.threshold || 0) > this.armorThresh) {
        this.armorThresh = mi.armor.threshold; this.armorMove = id;
        this.armorLo = mi.armor.frames[0]; this.armorHi = mi.armor.frames[1];
      }
    }

    this.hasProjectile = false;
    for (const id in this.moveInfo) {
      const mi = this.moveInfo[id];
      if (mi.special && mi.def.projectiles && mi.def.projectiles.length) { this.hasProjectile = true; break; }
    }

    // fastest thing we own — used to decide whether to beat an incoming move instead of shielding
    let fast = 99;
    for (const id of ['jab1', 'ftilt', 'dtilt', 'utilt', 'nair', 'grab']) {
      const mi = this.moveInfo[id];
      if (mi && mi.startup < fast) fast = mi.startup;
    }
    this.fastest = fast === 99 ? 6 : fast;
  }

  // =========================================================================
  // input plumbing — mirrors InputManager.poll
  // =========================================================================
  _beginFrame() {
    const p = this.inp;
    p.px = p.x; p.py = p.y;
    for (let i = 0; i < BTN.length; i++) { const b = BTN[i]; p.prev[b] = p.down[b]; p.down[b] = false; }
    p.x = 0; p.y = 0; p.cx = 0; p.cy = 0;
  }

  _endFrame() {
    const p = this.inp;
    this._guardEdge();
    p.x = clamp(p.x, -1, 1); p.y = clamp(p.y, -1, 1);
    p.rawX = p.x; p.rawY = p.y;
    p.shieldAnalog = p.down.shield ? 1 : 0;

    for (let i = 0; i < BTN.length; i++) {
      const b = BTN[i];
      if (p.down[b] && !p.prev[b]) p.buffer[b] = BUFFER_FRAMES;
      else if (!p.down[b]) p.buffer[b] = 0;   // a CPU never leaves a stale buffered press behind
    }

    p._histX.shift(); p._histX.push(p.x);
    p._histY.shift(); p._histY.push(p.y);
    p.smashX = 0; p.smashY = 0;
    if (Math.abs(p.x) >= SMASH_THRESH) {
      const old = p._histX[0];
      if (Math.abs(old) < 0.35 && Math.sign(p.x) !== -Math.sign(old)) p.smashX = Math.sign(p.x);
    }
    if (Math.abs(p.y) >= SMASH_THRESH) {
      const old = p._histY[0];
      if (Math.abs(old) < 0.35) p.smashY = Math.sign(p.y);
    }
  }

  /**
   * The one hard safety rail, applied to EVERY path that writes the stick.
   *
   * `Fighter.airControl` only runs for JUMP/FALL/HELPLESS, and nothing transitions DASH/RUN/WALK
   * to FALL when the ground runs out — so a CPU that runs off the main platform keeps its ground
   * state all the way down, with no air drift, no double jump and no uspecial. It is an
   * unrecoverable suicide. Never hold outward at the brink; inward and neutral stay free, so
   * ledge-adjacent edgeguard spacing still works.
   */
  _guardEdge() {
    const f = this.f;
    const p = this.inp;
    if (!f.grounded || f.state === S.ROLL || this.def === 2) return;
    const plat = f.plat;
    if (!plat) return;
    // A dash carries momentum that outlives the stick, so reserve the braking distance too:
    // BRAKE/TURN shed speed at groundFriction * ~1.5.
    const stop = Math.min(1.7, (f.vx * f.vx) / (2 * Math.max(1, f.stats.groundFriction * 1.5)));
    const m = f.w * 0.5 + 0.20 + stop;
    const nearL = f.x - m <= plat.x1;
    const nearR = f.x + m >= plat.x2;
    if (!nearL && !nearR) return;
    // Only block the step-off when it is actually lethal. Walking off a soft platform onto the
    // stage below is normal play; blocking it strands the CPU on the platform forever.
    // NOTE: the correction must stay under Input's SMASH_THRESH. A 0.8+ counter-steer registers
    // as a smash flick, which turns a safety nudge into an unintended dash — and, with an attack
    // buffered, into an fsmash pointed at the middle of the stage. That cost Titan whole stocks.
    const CS = 0.7;
    if (nearL && (p.x < 0 || f.vx < -0.5) && this._walkOffFatal(-1, plat)) p.x = f.vx < -1.5 ? CS : 0;
    else if (nearR && (p.x > 0 || f.vx > 0.5) && this._walkOffFatal(1, plat)) p.x = f.vx > 1.5 ? -CS : 0;
  }

  /**
   * Would stepping off `plat` on side `dir` end with us standing safely on the main platform?
   *
   * Ground states carry their vx with NO air control and S.LAND reads no stick either, so the
   * whole trajectory is already determined the moment we leave the lip: free-fall to stage
   * level, then a friction slide through the landing lag. Budgeting against the main platform
   * is deliberately conservative — an intermediate soft platform only ever bleeds speed.
   */
  _walkOffFatal(dir, plat) {
    const f = this.f;
    const edgeX = dir < 0 ? plat.x1 : plat.x2;
    const vx = Math.max(Math.abs(f.vx), f.stats.walkSpeed * 0.6);
    const g = f.stats.gravity;
    const mf = f.stats.maxFall;
    let y = f.y, vy = 0, t = 0;
    for (let i = 0; i < 120 && y > this.ledgeY; i++) {
      vy = vy - g * DT; if (vy < -mf) vy = -mf;
      y += vy * DT; t += DT;
    }
    const slide = (vx * vx) / (2 * Math.max(1, f.stats.groundFriction * 0.8));
    const restX = edgeX + dir * (vx * t + slide);
    return restX < this.mainX1 + 0.4 || restX > this.mainX2 - 0.4;
  }

  _stick(x, y) { const p = this.inp; p.x = clamp(x, -1, 1); p.y = clamp(y, -1, 1); }
  _cstick(x, y) { const p = this.inp; p.cx = clamp(x, -1, 1); p.cy = clamp(y, -1, 1); }
  _press(b) { this.inp.down[b] = true; }
  /** horizontal locomotion with level-scaled analog jitter */
  _walk(dir, strength = 1) {
    const j = (rng() - 0.5) * this.P.jitter;
    this.inp.x = clamp(dir * strength + j * dir, -1, 1);
  }
  /** true when the stick has been near neutral long enough for a smash flick to register */
  _flickReadyX() { return Math.abs(this.inp._histX[0]) < 0.3; }
  _flickReadyY() { return Math.abs(this.inp._histY[0]) < 0.3; }

  // =========================================================================
  // perception
  // =========================================================================
  _observe() {
    this.head = (this.head + 1) % RING;
    for (let i = 0; i < this.opps.length; i++) {
      const o = this.opps[i];
      const buf = this.ring[i];
      const n = this.warm ? 1 : RING;
      for (let k = 0; k < n; k++) {
        const s = buf[this.warm ? this.head : k];
        s.valid = true;
        s.x = o.x; s.y = o.y; s.vx = o.vx; s.vy = o.vy; s.facing = o.facing;
        s.state = o.state; s.move = o.move; s.moveId = o.moveId; s.moveFrame = o.moveFrame;
        s.damage = o.damage; s.weight = o.weight; s.w = o.w; s.h = o.h;
        s.grounded = o.grounded; s.hitstun = o.hitstun; s.hitlag = o.hitlag;
        s.shielding = o.shielding; s.stocks = o.stocks; s.intangible = o.intangible;
        s.invuln = o.invuln; s.jumpsUsed = o.jumpsUsed; s.stateFrame = o.stateFrame;
      }
    }
    this.warm = true;
  }

  _snap(i) {
    const d = clamp(this.P.reaction + this.reactJitter, 0, RING - 2) | 0;
    return this.ring[i][(this.head - d + RING * 2) % RING];
  }

  /** Pick a target: closest live opponent, biased toward the vulnerable one. */
  _pickTarget() {
    let best = -1, bestScore = -1e9;
    const f = this.f;
    for (let i = 0; i < this.opps.length; i++) {
      const o = this.opps[i];
      if (o.stocks <= 0 && o.state === S.DEAD) continue;
      if (o.state === S.DEAD) continue;
      const v = this._snap(i);
      if (!v.valid) continue;
      const d = Math.hypot(v.x - f.x, (v.y - f.y) * 0.7);
      let sc = -d;
      if (v.hitstun > 0) sc += 6;
      if (v.state === S.RESPAWN || v.invuln > 0) sc -= 14;
      if (this._snapOffstage(v)) sc += 3;
      if (i === this.tIndex) sc += 1.2;     // hysteresis, no target flicker
      if (sc > bestScore) { bestScore = sc; best = i; }
    }
    this.tIndex = best;
    this.target = best >= 0 ? this.opps[best] : null;
    this.tView = best >= 0 ? this._snap(best) : null;
  }

  _snapOffstage(v) {
    return v.y < this.ledgeY - 0.35 || v.x < this.mainX1 - 0.2 || v.x > this.mainX2 + 0.2;
  }

  // ------------------------------------------------------------------ ledge geometry
  // Physics.findLedge only snaps when the hands are in a narrow band below the lip and the
  // body is on the OUTER side of it. Recovering to any other point is strictly worse: it gives
  // up 40 frames of ledge intangibility and lands you inside the opponent's range.
  /** Lowest y from which the ledge can still be caught. */
  _hangLo() { return this.ledgeY - 1.35 - 0.82 * this.f.h; }
  /** Highest y from which the ledge can still be caught. */
  _hangHi() { return this.ledgeY + 0.28 - 0.82 * this.f.h; }

  /**
   * Watch our own uspecial and remember how much height and distance it actually bought.
   * Deterministic, allocation-free, and self-correcting for recoveries the static scan cannot see.
   */
  _learnRecovery() {
    const f = this.f;
    const inUs = f.moveId === 'uspecial' || (this.usActive && f.state === S.HELPLESS);
    if (inUs) {
      if (!this.usActive) { this.usActive = true; this.usY0 = f.y; this.usX0 = f.x; this.usPeak = f.y; }
      if (f.y > this.usPeak) this.usPeak = f.y;
      return;
    }
    if (!this.usActive) return;
    this.usActive = false;
    const gain = this.usPeak - this.usY0;
    const reach = Math.abs(f.x - this.usX0);
    // only trust a rise measured from a real airborne recovery attempt
    if (gain > 0.4 && gain < 14) this.usRise = clamp(this.usRise * 0.45 + gain * 0.55, 2.5, 12);
    if (reach > 0.2 && reach < 14) this.usReach = clamp(this.usReach * 0.5 + reach * 0.5, 0.5, 12);
  }

  /** Height we can still climb from here: remaining double jumps plus the uspecial. */
  _recoverBudget() {
    const f = this.f;
    const jl = Math.max(0, (f.stats.jumps - 1) - f.jumpsUsed);
    const us = (this.hasUspecial && f.state !== S.HELPLESS) ? this.usRise : 0;
    return jl * this.djRise * 0.9 + us;
  }

  /** Frames until an opponent hitbox that can reach me becomes active (999 = no threat). */
  _threatFrames(v) {
    const m = v.move;
    if (!m || !m.hitboxes || v.hitstun > 0) return 999;
    const f = this.f;
    const hw = f.w * 0.5 + 0.22;
    let best = 999;
    for (let k = 0; k < m.hitboxes.length; k++) {
      const h = m.hitboxes[k];
      const fr = h.frames;
      if (!fr || v.moveFrame > fr[1] + 1) continue;
      const hx = v.x + (h.x ?? 0) * v.facing;
      const hy = v.y + (h.y ?? 0);
      const r = (h.r ?? 0.4) + hw;
      // predict a little travel for both of us over the startup window
      const t = fr[0] - v.moveFrame;
      const px = hx + v.vx * Math.max(0, t) * DT;
      const dx = Math.abs(px - f.x);
      const lo = f.y, hi = f.y + f.h;
      const dy = hy < lo ? lo - hy : hy > hi ? hy - hi : 0;
      if (dx * dx + dy * dy > r * r) continue;
      if (t < best) best = t;
    }
    return best;
  }

  /** Frames until an incoming projectile reaches me (999 = none). */
  _projectileThreat(match) {
    const list = match?.projectiles;
    if (!list || !list.length) return 999;
    const f = this.f;
    let best = 999;
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (!p || p.dead || p.owner === f) continue;
      const dx = f.x - p.x;
      if (dx * (p.vx || 0) <= 0) continue;                 // not coming at me
      const dy = (f.y + f.h * 0.5) - p.y;
      if (Math.abs(dy) > f.h * 0.7 + (p.r || 0.25)) continue;
      const speed = Math.abs(p.vx) + 0.001;
      const t = (Math.abs(dx) - (p.r || 0.25)) / speed / DT;
      if (t < best) best = t;
    }
    return best;
  }

  // =========================================================================
  // move evaluation
  // =========================================================================
  _recentCount(id) {
    let n = 0;
    for (let i = 0; i < this.recent.length; i++) if (this.recent[i] === id) n++;
    return n;
  }

  _noteOwnMove() {
    const id = this.f.moveId;
    if (id && id !== this.lastSeenMoveId) {
      this.recent[this.recentAt] = id;
      this.recentAt = (this.recentAt + 1) % this.recent.length;
    }
    this.lastSeenMoveId = id;
  }

  /** Would this move plausibly KO the target from where they are standing? */
  _kills(info, v, charged) {
    if (!info || !info.dmg) return false;
    const mul = charged && info.charge ? info.chargeMul : 1;
    const kb = KB.knockback(info.dmg * mul, v.damage, v.weight || 100, info.bkb, info.kbg * mul);
    const speed = kb * CFG.kb.scale;
    const a = (info.angle * Math.PI) / 180;
    const vx = Math.abs(Math.cos(a)) * speed;
    const vy = Math.sin(a) * speed;
    const dSide = v.x >= this.f.x ? this.blast.right - v.x : v.x - this.blast.left;
    const dTop = this.blast.top - (v.y + v.h);
    const reachX = (vx * vx) / (2 * CFG.kb.launchDecel);
    const g = CFG.kb.launchDecel + (this.f.stats.gravity || 42) * CFG.kb.launchGravityMul;
    const reachY = vy > 0 ? (vy * vy) / (2 * g) : 0;
    return reachX > dSide * 0.82 || reachY > dTop * 0.9;
  }

  /** Score-and-pick the best grounded attack, or null. */
  _chooseGround(v, dx, dy, dist) {
    const f = this.f;
    const adx = Math.abs(dx);
    let bestId = null, best = 0.5;
    const rushing = f.state === S.DASH || f.state === S.RUN;
    const opts = this.P.optimal;

    // Grab beats shields outright and is the only answer to one. It is also a real neutral
    // option at point blank — a grab that trades with a jab still wins, because it cannot be
    // shielded. Grabs whiff on an airborne or already-launched victim, so require neither.
    const grabSafe = f.x > this.mainX1 + 1.5 && f.x < this.mainX2 - 1.5;
    if (this.moveInfo.grab && grabSafe && Math.abs(dy) < 1.1 && adx < this.grabRange + 0.3
        && v.grounded && v.hitstun === 0 && v.intangible <= 0) {
      const shielded = v.shielding || v.state === S.SHIELD || v.state === S.SHIELD_STUN;
      const p = shielded ? 0.55 + opts * 0.4 : (0.05 + opts * 0.13) * (1 + this.grappler * 2.2);
      if (rng() < p) return rushing ? 'dashGrab' : 'grab';
    }

    for (let i = 0; i < GROUND_MOVES.length; i++) {
      const id = GROUND_MOVES[i];
      const mi = this.moveInfo[id];
      if (!mi || mi.aerial) continue;
      if (id === 'dashAttack' && !rushing) continue;
      if ((id === 'fsmash' || id === 'usmash' || id === 'dsmash') && rushing) continue;

      const isProjectile = mi.special && (mi.def.projectiles?.length > 0);
      const reach = mi.reach + (id === 'dashAttack' ? 1.2 : 0);
      // Range-check against where they will be on the move's ACTIVE frames, not where they are
      // now. A 15-frame fsmash aimed at a target's current position is a whiff by definition.
      this._lead(v, mi.startup);
      const ldx = this.predX - f.x, ldy = this.predY - f.y;
      const aldx = Math.abs(ldx);
      if (!isProjectile) {
        if (aldx + this.spaceErr > reach + 0.12) continue;
        if (ldy > mi.highY + 0.35 || ldy + v.h < mi.lowY - 0.35) continue;
      } else if (adx < 2.0 || Math.abs(dy) > 1.6) continue;

      let sc = mi.dmg * 0.9 + 6;
      sc -= mi.startup * 0.7;
      sc -= (mi.total - mi.iasa) * 0.12;
      sc -= this._recentCount(id) * 9;
      if (v.shielding && !isProjectile) sc -= 26;
      if (v.hitstun > mi.startup + 2) sc += 22;              // guaranteed follow-up
      if (v.intangible > mi.startup || v.invuln > mi.startup) sc -= 40;
      if (mi.charge) {
        sc -= 12;
        if (this._kills(mi, v, false)) sc += 46;
        if (v.hitstun > mi.startup + 3 || v.state === S.LAND_LAG || v.state === S.SHIELD_BREAK) sc += 20;
      } else if (this._kills(mi, v, false)) sc += 26;
      if (id === 'usmash' || id === 'utilt') sc += ldy > 0.7 ? 12 : -8;
      if (id === 'dtilt') sc += ldy < 0.4 ? 6 : -6;
      if (isProjectile) sc += 8 - Math.min(10, adx * 0.4) * (1 - this.zoning) + this.zoning * Math.min(14, adx * 1.6);
      // spacing preference: reward hitting near the tip
      sc -= Math.max(0, reach - aldx - 0.6) * 2.5;
      sc += (rng() - 0.5) * 30 * (1 - opts);
      if (sc > best) { best = sc; bestId = id; }
    }
    return bestId;
  }

  _chooseAir(v, dx, dy, dist) {
    const f = this.f;
    const adx = Math.abs(dx);
    let bestId = null, best = 0.5;
    const opts = this.P.optimal;
    const belowStage = f.y < this.ledgeY - 0.2;

    for (let i = 0; i < AIR_MOVES.length; i++) {
      const id = AIR_MOVES[i];
      const mi = this.moveInfo[id];
      if (!mi || mi.grounded) continue;
      this._lead(v, mi.startup);
      const ldx = this.predX - f.x, ldy = this.predY - f.y;
      const aldx = Math.abs(ldx);
      if (aldx + this.spaceErr > mi.reach + 0.5) continue;
      if (ldy > mi.highY + 0.5 || ldy + v.h < mi.lowY - 0.5) continue;
      // never spike yourself into the blast zone chasing a spike
      if (mi.spike && belowStage && this.level < 7) continue;
      if (mi.spike && f.y < this.ledgeY - 2.2) continue;

      let sc = mi.dmg * 0.9 + 6 - mi.startup * 0.6;
      sc -= this._recentCount(id) * 9;
      if (id === 'uair') sc += ldy > 0.6 ? 14 : -10;
      if (id === 'dair') sc += ldy < -0.4 ? 16 : -14;
      if (id === 'fair') sc += sgn(ldx) === f.facing ? 8 : -12;
      if (id === 'bair') sc += sgn(ldx) === -f.facing ? 10 : -12;
      if (v.hitstun > mi.startup + 2) sc += 20;
      if (this._kills(mi, v, false)) sc += 24;
      if (v.intangible > mi.startup) sc -= 40;
      sc += (rng() - 0.5) * 28 * (1 - opts);
      if (sc > best) { best = sc; bestId = id; }
    }
    return bestId;
  }

  /** Execute a chosen move id via the input surface. Returns true if inputs were written. */
  _fire(id, dx, dy, chargeIt) {
    const f = this.f;
    const mi = this.moveInfo[id];
    if (!mi) return false;
    const dir = sgn(dx) || f.facing;

    switch (id) {
      case 'jab1':
        this._stick(0, 0); this._press('attack'); return true;
      case 'ftilt':
        this._stick(dir * 0.62, 0); this._press('attack'); return true;
      case 'utilt':
        this._stick(0, 0.68); this._press('attack'); return true;
      case 'dtilt':
        this._stick(0, -0.68); this._press('attack'); return true;
      case 'dashAttack':
        this._stick(dir * 0.9, 0); this._press('attack'); return true;
      case 'grab':
      case 'dashGrab':
        this._stick(0, 0); this._press('grab'); return true;
      case 'fsmash':
        if (chargeIt && this._flickReadyX()) { this._stick(dir, 0); this._press('attack'); this.chargeHold = 8 + (rng() * 34) | 0; }
        else this._cstick(dir, 0);
        return true;
      case 'usmash':
        if (chargeIt && this._flickReadyY()) { this._stick(0, 1); this._press('attack'); this.chargeHold = 8 + (rng() * 30) | 0; }
        else this._cstick(0, 1);
        return true;
      case 'dsmash':
        if (chargeIt && this._flickReadyY()) { this._stick(0, -1); this._press('attack'); this.chargeHold = 8 + (rng() * 30) | 0; }
        else this._cstick(0, -1);
        return true;
      case 'nspecial':
        this._stick(0, 0); this._press('special'); return true;
      case 'sspecial':
        this._stick(dir * 0.85, 0); this._press('special'); return true;
      case 'uspecial':
        this._stick(0, 1); this._press('special'); return true;
      case 'dspecial':
        this._stick(0, -0.85); this._press('special'); return true;
      case 'nair': this._cstickAerialNeutral(); return true;
      case 'fair': this._cstick(f.facing, 0); return true;
      case 'bair': this._cstick(-f.facing, 0); return true;
      case 'uair': this._cstick(0, 1); return true;
      case 'dair': this._cstick(0, -1); return true;
      default:
        return false;
    }
  }

  _cstickAerialNeutral() {
    // nair has no c-stick shortcut: press attack with a centred stick.
    this._stick(0, 0);
    this._press('attack');
  }

  // =========================================================================
  // main entry
  // =========================================================================
  /** @returns {InputState} an InputState-shaped object for Fighter.step */
  think(match) {
    if (match && match !== this.match) this._bind(match);
    const m = this.match || match;
    this._beginFrame();
    this.t++;
    this._noteOwnMove();

    if (this.attackCool > 0) this.attackCool--;
    if (this.shieldCool > 0) this.shieldCool--;
    if (this.tauntCool > 0) this.tauntCool--;
    if (this.chargeHold > 0) this.chargeHold--;
    if (this.holdJump > 0) this.holdJump--;
    if (this.disengage > 0) this.disengage--;
    this._learnRecovery();
    // a "trip" is one excursion off the stage; the ledge-vs-stage choice is made once per trip
    if (this.f.grounded || this.f.state === S.LEDGE_HANG || this.f.state === S.LEDGE_CATCH
        || this.f.state === S.DEAD || this.f.state === S.RESPAWN) {
      this.tripDecided = false; this.chaseUntil = 0;
    }
    if ((this.t & 31) === 0) this.reactJitter = ((rng() * 5) | 0) - 2;
    // per-frame spacing misjudgement — the single biggest skill differentiator
    if ((this.t & 7) === 0) this.spaceErr = (rng() - 0.5) * this.P.fuzz * 1.5;

    if (m) {
      this._observe();
      this._pickTarget();
      this._decide(m);
    }

    this._endFrame();
    return this.inp;
  }

  // =========================================================================
  // decision layers
  // =========================================================================
  _decide(match) {
    const f = this.f;
    const st = f.state;

    if (st === S.DEAD) return;

    // ---- hitlag: this is where DI and SDI are read ----
    if (f.hitlag > 0) { this._diAndSdi(); return; }

    if (st === S.RESPAWN) { this._respawn(); return; }
    if (st === S.GRABBED) { this._mashOut(); return; }
    if (st === S.HITSTUN || st === S.TUMBLE) { this._inHitstun(); return; }
    if (st === S.KNOCKDOWN) { this._getUp(); return; }
    if (st === S.LEDGE_HANG || st === S.LEDGE_CATCH) { this._ledgeOptions(); return; }
    if (st === S.SHIELD_BREAK) return;
    if (st === S.GRAB_HOLD || st === S.GRABBING) { this._throwChoice(); return; }

    // keep holding attack while a smash charges
    if (st === S.SMASH_CHARGE) {
      if (this.chargeHold > 0) this._press('attack');
      return;
    }

    // ---- recovery has absolute priority once we are off the stage ----
    if (this._isOffstage()) {
      if (this._offstageChase(this.tView)) return;   // ...unless the stock is right there
      this._recover();
      return;
    }

    // ---- reactive defense ----
    if (this._defense(match)) return;

    // ---- offense / neutral ----
    this._fight(match);
  }

  // ------------------------------------------------------------------ DI/SDI
  _diAndSdi() {
    const f = this.f;
    const p = f._pendingLaunch;
    if (!p) { this._stick(0, 0); return; }
    const q = this.P.diQ;
    // survival DI: perpendicular to the launch vector, biased back toward the stage
    const ang = (p.angle || 45) * Math.PI / 180;
    const horizontal = Math.abs(Math.sin(ang)) < 0.72;
    const toCenter = f.x > 0 ? -1 : 1;
    let dx, dy;
    if (horizontal) { dx = toCenter * 0.35; dy = 1; }        // send it upward, live longer
    else { dx = toCenter; dy = 0.25; }                        // vertical launch: DI to the side
    // low levels DI badly (or not at all)
    if (rng() > q + 0.08) { dx = (rng() - 0.5) * 2; dy = (rng() - 0.5) * 2; }
    const mlen = Math.hypot(dx, dy) || 1;
    dx /= mlen; dy /= mlen;

    // SDI: alternate the stick hard enough to satisfy Fighter.sdi's change test, but land on the
    // true DI vector for the final hitlag frame (that is the one applyLaunch reads).
    if (f.hitlag > 1 && rng() < q * 0.9 + 0.05) {
      const a = (this.t & 1) ? 0.75 : -0.75;
      const ca = Math.cos(a), sa = Math.sin(a);
      this._stick(dx * ca - dy * sa, dx * sa + dy * ca);
    } else {
      this._stick(dx, dy);
    }
  }

  // ------------------------------------------------------------------ states
  _respawn() {
    const f = this.f;
    if (f.stateFrame > 26 + (1 - this.P.aggression) * 60) {
      this._stick(f.x > 0 ? -0.6 : 0.6, 0);
      if ((this.t & 3) === 0) this._press('jump');
    }
  }

  _mashOut() {
    if (rng() < this.P.mash) {
      const k = this.t % 3;
      this._press(k === 0 ? 'attack' : k === 1 ? 'jump' : 'special');
    }
    this._stick((this.t & 1) ? 0.9 : -0.9, 0);
  }

  _inHitstun() {
    const f = this.f;
    // hold DI-ish drift back toward the stage; escape tumble as soon as we can
    const toStage = clamp((clamp(f.x, this.mainX1 + 1, this.mainX2 - 1) - f.x) * 0.8, -1, 1);
    this._stick(toStage || (f.x > 0 ? -0.5 : 0.5), 0.15);
    if (f.hitstun <= 1 && f.state === S.TUMBLE && rng() < this.P.optimal) this._press('jump');
  }

  _getUp() {
    const f = this.f;
    if (f.stateFrame < 13) return;
    if (rng() < this.P.techRate * 0.35 + 0.05) {
      // roll away from the nearest opponent when one is close, otherwise neutral getup
      const v = this.tView;
      if (v && Math.abs(v.x - f.x) < 2.4 && rng() < this.P.optimal) this._stick(v.x > f.x ? -0.9 : 0.9, 0);
      else this._press('attack');
    }
  }

  /**
   * Ledge options. Catching the ledge grants CFG.shield.ledgeInvuln frames of intangibility and
   * every getup carries some of it onto the stage — so the whole point is to LEAVE while it is
   * still running. A skilled CPU acts inside that window; a level 1 CPU hangs until it expires
   * and then walks into a smash attack.
   */
  _ledgeOptions() {
    const f = this.f;
    const L = f.ledge;
    if (!L) { this._stick(0, 0.8); return; }
    this.ledgeWait++;
    const v = this.tView;
    const close = v ? Math.abs(v.x - f.x) < 3.4 && Math.abs(v.y - f.y) < 2.8 : false;
    if (f.stateFrame < 3) return;

    // Skill dial: high levels get up while intangibility is still worth something, low levels
    // dawdle and lose it. `inv` counts down from ledgeInvuln (40) at the moment of the catch.
    const inv = f.intangible;
    const floor = Math.round(8 + this.P.optimal * 16);        // lvl1 ~10, lvl9 ~23 frames left
    const ready = inv <= 40 - (close ? 6 : 10) && (inv >= floor || inv <= 0);
    const bored = this.ledgeWait > (close ? 46 : 26);
    if (!ready && !bored) return;
    this.ledgeWait = 0;

    const r = rng();
    if (close && r < 0.30 * this.P.optimal + 0.05 && this.moveInfo.ledgeAttack) {
      this._press('attack');                     // ledge attack
    } else if (close && r < 0.34 + this.airBias * 0.30) {
      this._press('jump'); this._stick(-L.side * 0.4, 0.3);   // ledge jump, most mixups beaten
    } else if (r < 0.80) {
      this._stick(0, 0.9);                       // normal getup (carries 14f of intangibility)
    } else {
      this._press('shield'); this._stick(0, 0);  // ledge roll (carries 18f)
    }
  }

  _throwChoice() {
    const f = this.f;
    const v = this.tView;
    const held = f.grabbing;
    const dmg = held ? held.damage : (v ? v.damage : 0);
    const n = f.grabHoldFrames || 0;

    // Never milk a grab that is airborne or hanging over the edge. Losing the grab there is the
    // worst outcome available: `Fighter.stepGrabbed` puts an escaping victim into S.IDLE even in
    // midair, and `airControl` ignores S.IDLE, so they fall with no drift, no jump and no
    // uspecial. Throw immediately and bank the damage.
    const unsafe = (!f.grounded || f.x < this.mainX1 + 1.8 || f.x > this.mainX2 - 1.8);
    if (unsafe) { if (n < 2) return; }
    else {
      // pummel a couple of times first
      if (n < 10 + this.P.optimal * 14 && (this.t & 7) === 0 && this.moveInfo.pummel) {
        this._press('attack'); return;
      }
      if (n < 6) return;
    }

    // kill throw at high percent, combo throw otherwise
    let bestId = null, best = -1e9;
    const ids = ['uthrow', 'dthrow', 'fthrow', 'bthrow'];
    for (let i = 0; i < ids.length; i++) {
      const mi = this.moveInfo[ids[i]];
      if (!mi) continue;
      let sc = mi.dmg;
      if (v && this._kills(mi, v, false)) sc += 60;
      if (dmg < 60 && (ids[i] === 'dthrow' || ids[i] === 'uthrow')) sc += 16;   // combo starters
      if (ids[i] === 'bthrow' && Math.abs(f.x) > 4.5) sc += 14;                 // toward the ledge
      sc -= this._recentCount(ids[i]) * 6;
      sc += (rng() - 0.5) * 26 * (1 - this.P.optimal);
      if (sc > best) { best = sc; bestId = ids[i]; }
    }
    if (!bestId) { this._stick(0, 0.9); return; }
    if (bestId === 'uthrow') this._stick(0, 0.9);
    else if (bestId === 'dthrow') this._stick(0, -0.9);
    else if (bestId === 'fthrow') this._stick(f.facing * 0.9, 0);
    else this._stick(-f.facing * 0.9, 0);
  }

  // ------------------------------------------------------------------ recovery
  _isOffstage() {
    const f = this.f;
    if (f.grounded) return false;
    const g = this.match?.stage?.groundAt(f.x, f.y + 0.1);
    if (g === undefined) return false;
    if (g === -Infinity) return true;
    return f.y < this.ledgeY - 0.5 && (f.x < this.mainX1 || f.x > this.mainX2);
  }

  /**
   * Get home. This is the one thing bad AI always fails, so it is deliberately explicit:
   * pick a side, close the horizontal gap first, keep the double jump for altitude, and fire
   * uspecial while it can still reach.
   *
   * The aim point is the LEDGE, not the stage. Landing on stage from offstage hands the
   * opponent a free read; catching the ledge is 40 frames of intangibility and a menu of
   * getup options. High levels almost always go for the ledge, level 1 almost never does.
   */
  _recover() {
    const f = this.f;
    const side = f.x < 0 ? -1 : 1;
    const ledgeX = side < 0 ? this.ledgeL : this.ledgeR;
    const ly = this.ledgeY;
    const underStage = f.x > this.mainX1 + 0.2 && f.x < this.mainX2 - 0.2 && f.y < ly - 0.4;

    // one ledge-vs-stage decision per excursion, so we do not oscillate mid-flight
    if (!this.tripDecided) { this.tripDecided = true; this.goLedge = rng() < this.P.ledgeAim; }

    const hangHi = this._hangHi();
    const hangLo = this._hangLo();
    // Only aim for the ledge while we are actually below/near the lip. From high above, dropping
    // onto the stage is both faster and safer, and diving for the ledge would be a suicide.
    const wantLedge = this.goLedge && !underStage && f.y < ly + 2.0 && !f.grounded;

    // where we want to be: just OUTSIDE the lip (findLedge wants dx in [-0.35, +1.25] outward)
    const aimX = wantLedge ? ledgeX + side * 0.48 : ledgeX - side * 1.2;
    const targetX = underStage ? (ledgeX + side * 0.9) : aimX;
    const dx = targetX - f.x;
    // how much height we still have to buy. Aiming at the ledge means aiming BELOW the lip.
    const aimY = wantLedge ? hangHi - 0.25 : ly + 0.15;
    const need = aimY - f.y;

    if (f.state === S.HELPLESS || f.state === S.AIRDODGE) {
      // helpless can still drift — steer into the ledge grab box instead of into the wall
      this._stick(clamp(dx * 1.5, -1, 1), 0);
      return;
    }

    // already lined up in the snap band and drifting in: do nothing that would break the snap
    // (a rise of more than 2.2 u/s cancels the ledge catch outright).
    if (wantLedge && f.y <= hangHi && f.y >= hangLo - 0.15 && Math.abs(dx) < 0.7 && f.vy <= 1.5) {
      this._stick(clamp(dx * 1.2, -1, 1) * 0.6, 0);
      return;
    }

    // horizontal drive — always toward the stage, never away (anti-suicide)
    let sx = clamp(dx * 1.3, -1, 1);
    if (Math.abs(dx) < 0.25) sx *= 0.3;
    this._stick(sx, 0);

    const jumpsLeft = (f.stats.jumps - 1) - f.jumpsUsed;
    const rise = this.usRise;
    const falling = f.vy < 1.0;
    // low levels hesitate — a few dropped frames here is exactly how weak CPUs die offstage
    const slop = rng() > 0.55 + this.P.optimal * 0.45;

    // 1) burn the double jump once we are clearly below and falling
    if (jumpsLeft > 0 && falling && (need > 0.6 || f.y < aimY - 1.0) && !slop) {
      const urgent = need > (rise * 0.75) || f.vy < -(f.stats.maxFall * 0.48);
      if (urgent || need > 1.4) {
        this._press('jump');
        this.inp.x = clamp(dx * 1.2, -1, 1);   // tryJump reads x for double-jump drift
        return;
      }
    }

    // 2) uspecial — fire while it still reaches; never hoard it
    if (this.hasUspecial && jumpsLeft <= 0 && falling && !(slop && need < rise * 0.95)) {
      const mustNow = need > rise * (0.80 - Math.min(0.3, f.stats.gravity / 190));
      const worth = need > rise * 0.30;
      if (mustNow || (worth && f.vy < -2)) {
        this._stick(clamp(dx, -1, 1) * 0.4, 1);
        this._press('special');
        return;
      }
    }

    // 3) sspecial as a horizontal extender when it does not cause helplessness
    const ss = this.moveInfo.sspecial;
    if (ss && !ss.helpless && Math.abs(dx) > 4.5 && need < rise * 0.5 && this.level >= 4 && jumpsLeft <= 0) {
      this._stick(sgn(dx) * 0.9, 0);
      this._press('special');
      return;
    }

    // 4) otherwise drift in; ledge snap is automatic. Never fast-fall offstage.
    if (!wantLedge && f.y > ly - 0.25 && Math.abs(dx) < 0.4) this._stick(sx * 0.4, 0);
  }

  /**
   * Go out and take the stock. `_isOffstage` flips true the instant we cross the ledge x at ANY
   * height, so without this the recovery layer swallows every edgeguard attempt and the AI
   * simply turns around. Gated on a hard "can I still get home" budget: this must never trade
   * a stock for a stock, and must never self-destruct.
   */
  _offstageChase(v) {
    const f = this.f;
    if (this.level < 4 || !v) return false;
    if (f.state === S.HELPLESS || !f.actionable || f.hitstun > 0) return false;
    if (v.state === S.DEAD || v.intangible > 4 || v.invuln > 4) return false;
    if (!this._snapOffstage(v)) return false;

    const side = f.x < 0 ? -1 : 1;
    const ledgeX = side < 0 ? this.ledgeL : this.ledgeR;
    const depth = Math.max(0, this.ledgeY - f.y);
    const budget = this._recoverBudget();
    // hard bail: we always keep enough left to climb back to the lip with 60% margin
    if (budget < (depth + 1.4) * 1.6) { this.chaseUntil = 0; return false; }
    if (Math.abs(f.x - ledgeX) > 3.6) { this.chaseUntil = 0; return false; }

    const dx = v.x - f.x, dy = v.y - f.y;
    const committed = this.t < this.chaseUntil;
    if (!committed) {
      if (f.damage > 120) return false;                       // too expensive to trade at this %
      if (Math.abs(dx) > 3.2 || dy > 2.2 || dy < -3.2) return false;
      if (rng() > this.P.edge * 0.5) return false;
      this.chaseUntil = this.t + 26 + ((rng() * 20) | 0);
    }

    // drift onto them, then swing. Never a spike below the lip — that is how CPUs kill themselves.
    const sx = clamp(dx * 1.2, -1, 1);
    this._stick(sx, 0);
    if (this.attackCool <= 0 && Math.abs(dx) < 2.2 && dy > -2.6 && dy < 2.2) {
      const id = this._chooseAir(v, dx, dy, Math.hypot(dx, dy));
      if (id && this._fire(id, dx, dy, false)) {
        this.inp.x = id === 'nair' ? clamp(sx, -0.3, 0.3) : sx;
        this.attackCool = this.P.attackGap + ((rng() * 8) | 0);
        return true;
      }
    }
    // a jump only while we can still afford to spend it
    if (dy > 1.0 && f.vy < 0 && budget - this.djRise > (depth + 1.4) * 1.6
        && f.jumpsUsed < f.stats.jumps - 1 && rng() < this.P.edge * 0.08) {
      this._press('jump');
      this.inp.x = sx;
    }
    return true;
  }

  // ------------------------------------------------------------------ defense
  _defense(match) {
    const f = this.f;
    if (!f.actionable && f.state !== S.SHIELD) return false;

    // an in-progress defensive commitment
    if (this.def && this.t < this.defUntil) {
      if (this.def === 1) {
        this.shieldFrames++;
        if (this.shieldFrames > this.P.shieldMax || !this._shieldSafe()) { this._endDefense(); return false; }
        this._press('shield'); this._stick(0, 0);
        // out-of-shield punish: grab or usmash the moment the attacker is stuck in recovery
        const v = this.tView;
        if (v && rng() < this.P.optimal * 0.35) {
          const adx = Math.abs(v.x - f.x);
          const rec = v.move ? (v.move.total ?? 30) - v.moveFrame : 0;
          if (rec > 8 && adx < this.grabRange + 0.4) { this._press('grab'); this._endDefense(); }
          else if (rec > 14 && adx < 1.6 && this.moveInfo.usmash) { this._stick(0, 0.9); this._endDefense(); }
        }
        return true;
      }
      if (this.def === 2) { this._press('shield'); this._stick(this.defDir * 0.95, 0); return true; }   // roll safety checked at commit
      if (this.def === 3) { this._press('shield'); this._stick(0, -0.9); return true; }
    }
    if (this.def && this.t >= this.defUntil) this._endDefense();

    // ---- look for something to be afraid of ----
    let tf = 999, grabThreat = false, threatX = f.x, threatDmg = 99;
    for (let i = 0; i < this.opps.length; i++) {
      const v = this._snap(i);
      if (!v.valid || v.state === S.DEAD) continue;
      const t = this._threatFrames(v);
      if (t < tf) {
        tf = t; threatX = v.x;
        grabThreat = v.moveId === 'grab' || v.moveId === 'dashGrab';
        threatDmg = 0;
        const hbs = v.move?.hitboxes;
        if (hbs) for (let k = 0; k < hbs.length; k++) if ((hbs[k].damage || 0) > threatDmg) threatDmg = hbs[k].damage;
      }
    }
    const pt = this._projectileThreat(match);
    if (pt < tf) { tf = pt; grabThreat = false; }

    // ---- armour: swing through the hit ----
    // A grappler that shields is a grappler that gets grabbed. This has to be tested before the
    // reaction-window early-out below, because the armour window sits well past it: usmash is
    // armoured on frames 6-14, so the decision is made ~10 frames before the hit, not ~3.
    if (this.armorMove && f.grounded && f.actionable && this.attackCool <= 0
        && !grabThreat && tf >= this.armorLo - 1 && tf <= this.armorHi
        && threatDmg < this.armorThresh * 0.92
        && Math.abs(threatX - f.x) < (this.moveInfo[this.armorMove].reach + 0.6)
        && rng() < this.P.optimal * (0.30 + this.grappler * 0.55)) {
      this.faceTarget(sgn(threatX - f.x) || f.facing);
      if (this._fire(this.armorMove, threatX - f.x, 0, false)) {
        this.attackCool = this.P.attackGap + ((rng() * 6) | 0);
        return true;
      }
    }

    const window = 3 + this.P.reaction * 0.5;
    if (tf > window || tf < -3) return false;
    // beat them to the punch: if our fastest option lands first, take the trade instead of turtling
    if (tf > this.fastest + 2 && rng() < this.P.optimal * 0.7) return false;
    if (rng() > this.P.defense) return false;
    if (this.shieldCool > 0 && f.grounded) return false;

    const away = f.x < threatX ? -1 : 1;
    const r = rng();

    if (!f.grounded) {
      // AIRDODGE IS A COMMITMENT HERE: Fighter.stepAirdodge drops into HELPLESS after 32 frames,
      // so an airdodge near the ledge is a stock. Mobility is the better answer for everyone and
      // the only answer for the light, fast end of the cast.
      const overStage = f.x > this.mainX1 + 0.5 && f.x < this.mainX2 - 0.5;
      const high = f.y > this.ledgeY + 2.2;
      const hasJump = f.jumpsUsed < f.stats.jumps - 1;
      const canDodge = overStage && high && tf <= 4 && this.level >= 3;

      if (hasJump && r < 0.30 + this.P.evade * 0.42 + this.evasion * 0.20 && f.y < 9) {
        // jump away: keeps every option alive and costs nothing but a jump
        this._press('jump'); this._stick(away * 0.9, 0.1);
      } else if (canDodge && r < 0.30 + 0.34 * this.shieldBias) {
        this._press('shield'); this._stick(away * 0.7, 0.2);
      } else {
        // pure drift — free, and for a high-air-speed character it beats most of what is coming
        this._stick(away * (0.75 + this.evasion * 0.25), 0);
      }
      this.def = 0; this.defUntil = this.t + 4;
      return true;
    }

    if (grabThreat) {
      // never shield a grab
      if (r < 0.5 && f.jumpsUsed === 0) { this._press('jump'); this._stick(away * 0.6, 0); }
      else { this.def = 3; this.defUntil = this.t + 6; this._press('shield'); }
      return true;
    }
    // A light, fast character that sits in shield gets grabbed and thrown off the top. Spend the
    // mobility instead — this is the single option-select that separates Bolt from Titan.
    const shieldOk = this._shieldSafe();
    if (!shieldOk && f.jumpsUsed === 0 && r < 0.55) {
      // no room to block here — leave instead
      this._press('jump'); this._stick(away * 0.6, 0);
      this.def = 0; this.defUntil = this.t + 4;
      return true;
    }
    if (this.evasion > 0.45 && tf > 3 && r < this.evasion * this.P.evade * 0.55
        && f.grounded && f.state !== S.SHIELD) {
      this._press('jump'); this._stick(away * 0.7, 0);
      this.def = 0; this.defUntil = this.t + 4;
      return true;
    }
    if (!shieldOk || (tf <= 3 && r < 0.22 + this.P.optimal * 0.18)) {
      this.def = 3; this.defUntil = this.t + 8;             // spotdodge — no slide, no parry
    } else if (r < 0.20 + (1 - this.shieldBias) * 0.22 && this._rollSafe(away)) {
      this.def = 2; this.defDir = away; this.defUntil = this.t + 5;   // roll away
    } else {
      this.def = 1; this.shieldFrames = 0;
      this.defUntil = this.t + 6 + ((rng() * 10) | 0);      // shield, then re-evaluate
    }
    this._press('shield');
    this._stick(0, 0);
    return true;
  }

  /**
   * Is it safe to put up a shield here?
   *
   * S.PARRY and S.SHIELD_STUN run no friction and read no stick for up to ~22 frames, so
   * whatever horizontal speed we have when the shield is hit is carried, uncontrollably,
   * straight off the platform — and both states exit via `setState(S.IDLE)` with no grounded
   * check, which is an unrecoverable airborne IDLE. Shielding at speed near an edge is a stock.
   */
  _shieldSafe() {
    const f = this.f;
    const p = f.plat;
    if (!p) return false;
    const hw = f.w * 0.5;
    const slide = Math.abs(f.vx) * 24 * DT + 0.55;
    if (f.vx < -0.2 && f.x - hw - slide < p.x1) return false;
    if (f.vx > 0.2 && f.x + hw + slide > p.x2) return false;
    return (f.x - hw - 0.5) > p.x1 && (f.x + hw + 0.5) < p.x2;
  }

  /** Would a roll in `dir` end with us standing on air? (S.ROLL also exits straight to IDLE.) */
  _rollSafe(dir) {
    const f = this.f;
    const p = f.plat;
    if (!p) return false;
    const end = f.x + dir * (CFG.shield.rollDist * 0.85);
    return end - f.w * 0.5 > p.x1 + 0.2 && end + f.w * 0.5 < p.x2 - 0.2;
  }

  _endDefense() {
    this.def = 0;
    this.defUntil = 0;
    this.shieldCool = 16 + ((rng() * 26) | 0);
    this.shieldFrames = 0;
  }

  // ------------------------------------------------------------------ offense
  _fight(match) {
    const f = this.f;
    const v = this.tView;
    if (!v) { this._wander(); return; }

    const dx = v.x - f.x;
    const dy = v.y - f.y;
    const adx = Math.abs(dx);
    const dist = Math.hypot(dx, dy * 0.7);
    const dir = sgn(dx) || f.facing;

    // ---- edgeguard: they are offstage and I am safe ----
    if (this._snapOffstage(v) && f.grounded && rng() < this.P.edge * 0.6 + 0.02) {
      if (this._edgeguard(v)) return;
    }

    // ---- airborne combat ----
    if (!f.grounded) { this._airFight(v, dx, dy, dist); return; }

    // ---- a shield is a free grab; take it ----
    if (this._grabShield(v, dx, dy)) return;

    // ---- punish a whiff ----
    let punish = false;
    if (v.move && v.state !== S.SHIELD) {
      const rec = (v.move.total ?? 30) - v.moveFrame;
      let lastActive = 0;
      const hbs = v.move.hitboxes;
      if (hbs) for (let i = 0; i < hbs.length; i++) if (hbs[i].frames && hbs[i].frames[1] > lastActive) lastActive = hbs[i].frames[1];
      if (v.moveFrame > lastActive && rec > 6) punish = true;
    }
    if (v.state === S.LAND_LAG || v.state === S.SHIELD_BREAK || v.hitstun > 4) punish = true;
    if (punish && rng() > 0.22 + this.P.optimal * 0.78) punish = false;   // low levels miss punishes

    // ---- pick an attack ----
    const canAct = this.attackCool <= 0 || punish;
    if (canAct && f.actionable) {
      const id = this._chooseGround(v, dx, dy, dist);
      if (id) {
        const mi = this.moveInfo[id];
        const charge = !!(mi && mi.charge) && (adx > 2.2 || v.hitstun > 20 || v.state === S.SHIELD_BREAK);
        // `_chooseGround` already range-checked against the predicted position, so do not
        // second-guess it with the stale one — that is what made lead-in attacks impossible.
        if (mi) {
          // A grab hitbox is facing-relative and `startMove('grab')` never turns you, so a grab
          // thrown backwards is a guaranteed whiff. Spend one frame turning instead.
          if ((id === 'grab' || id === 'dashGrab') && dir !== f.facing) { this._walk(dir, 0.5); return; }
          if (id !== 'grab' && id !== 'dashGrab') this.faceTarget(dir);
          if (this._fire(id, dx, dy, charge)) {
            this.attackCool = this.P.attackGap + ((rng() * 8) | 0);
            this.idleFrames = 0;
            if (rng() < this.evasion * this.P.evade * 0.6) this.disengage = 9 + ((rng() * 13) | 0);
            return;
          }
        }
      }
    }

    // ---- movement / spacing ----
    this._space(v, dx, dy, dist, punish);
  }

  /**
   * Read the opponent's state: if they are holding shield (or stuck in shield stun) and we can
   * reach them, walk in and grab. Grabs beat shields outright in `Fighter.resolveHits`, and every
   * character here has a 6-8 frame grab — the AI simply never used it, which is why shielding was
   * a free option against it.
   *
   * `startMove('grab')` does NOT turn the fighter, and the grab hitbox is facing-relative, so a
   * grab thrown while facing the wrong way always whiffs. Turn first, grab second.
   */
  _grabShield(v, dx, dy) {
    const f = this.f;
    if (!this.moveInfo.grab || !f.actionable || !f.grounded) return false;
    if (Math.abs(dy) > 1.2) return false;
    const shielded = v.shielding || v.state === S.SHIELD || v.state === S.SHIELD_STUN;
    if (!shielded) return false;
    if (f.x < this.mainX1 + 1.5 || f.x > this.mainX2 - 1.5) return false;
    const adx = Math.abs(dx);
    if (adx > 4.2) return false;
    if (rng() > this.P.shieldPun) return false;

    const dir = sgn(dx) || f.facing;
    const gr = this.grabRange + 0.3;
    if (adx > gr) {
      // close the gap — the grab is only free if we are standing next to them
      this._dashToward(dir, adx > 2.4 ? 1 : 0.6);
      return true;
    }
    if (this.attackCool > 0) { this._walk(dir, 0.35); return true; }
    if (dir !== f.facing) { this._walk(dir, 0.5); return true; }   // turn, then grab next frame
    this._stick(0, 0);
    this._press('grab');
    this.attackCool = this.P.attackGap + ((rng() * 6) | 0);
    this.idleFrames = 0;
    return true;
  }

  /**
   * Where the victim will be when their hitstun runs out. Mirrors `Fighter.stepHitstun`:
   * the knockback vector decays LINEARLY at CFG.kb.launchDecel and gravity is added on top.
   * Writes into `this.predX/predY` — no allocation.
   */
  _predict(v, frames) {
    const t = Math.max(0, Math.min(frames, 24)) * DT;
    const sp = Math.hypot(v.vx, v.vy);
    let fx = v.vx, fy = v.vy;
    if (sp > 1e-4) {
      const ns = Math.max(0, sp - CFG.kb.launchDecel * t);
      const avg = (sp + ns) * 0.5 / sp;          // mean speed fraction over the window
      fx *= avg; fy *= avg;
    }
    // the snapshot carries no gravity, so use the roster default — close enough over <=24 frames
    const g = CFG.fighter.gravity * CFG.kb.launchGravityMul;
    const px = v.x + fx * t;
    let py = v.y + fy * t - 0.5 * g * t * t;
    // they cannot fall through the stage, so clamp to the floor when they land back on it
    if (px > this.mainX1 && px < this.mainX2 && py < this.ledgeY) py = this.ledgeY;
    this.predX = px; this.predY = py;
  }

  /**
   * Victim position `frames` from now, into predX/predY. Uses the knockback model while they are
   * in hitstun (where their path is fully determined) and damped extrapolation otherwise.
   */
  _lead(v, frames) {
    // During hitstun the victim's path is fully determined, so lead it exactly — this is the
    // case that matters for combo continuation.
    if (v.hitstun > 1) { this._predict(v, Math.min(frames, v.hitstun)); return; }
    // Outside hitstun, DO NOT extrapolate far. A grounded opponent can stop or reverse on any
    // frame, and a long lead makes every slow move look like a guaranteed whiff — which quietly
    // turns heavyweights into characters that never press a button. Short horizon, heavy damping.
    const t = Math.min(Math.max(frames, 0), 8) * DT;
    const damp = v.grounded ? 0.4 : 0.75;
    this.predX = v.x + v.vx * t * damp;
    this.predY = v.grounded ? v.y : v.y + v.vy * t * 0.7;
  }

  faceTarget(dir) {
    // the sim turns us via stick direction inside the attack itself; nothing to do when already
    // facing, but a tiny nudge helps the ftilt/fair side checks
    if (dir !== this.f.facing) this.inp.x = dir * 0.5;
  }

  _airFight(v, dx, dy, dist) {
    const f = this.f;
    // Aim the drift at where the target will BE, not where they are. With air speed this high
    // the difference is a whole character width every few frames.
    let aimX = v.x;
    if (v.hitstun > 2) { this._predict(v, v.hitstun); aimX = this.predX; }
    else aimX = v.x + v.vx * 8 * DT * 0.6;
    let sx = clamp((aimX - f.x) * 0.9, -1, 1);

    // ...unless something is about to hit us, in which case use the air speed to leave. A
    // character with real mobility should be taking far fewer hits than a grounded bruiser.
    const inc = this._threatFrames(v);
    if (inc < 6 + this.P.reaction * 0.4 && rng() < this.P.evade * (0.35 + this.evasion * 0.65)) {
      sx = (f.x < v.x ? -1 : 1) * (0.7 + this.evasion * 0.3);
    }

    const outer = f.x < this.mainX1 + 0.3 ? 1 : f.x > this.mainX2 - 0.3 ? -1 : 0;
    if (outer !== 0 && sgn(sx) !== outer && f.y < this.ledgeY + 1.5) sx = outer * 0.8;
    this._stick(sx, 0);

    // offstage with no jump left: hoard resources, never throw out a move that costs us the stock
    const risky = (f.x < this.mainX1 + 0.2 || f.x > this.mainX2 - 0.2) && f.y < this.ledgeY + 1.2;
    const broke = f.jumpsUsed >= f.stats.jumps - 1;
    if (this.attackCool <= 0 && f.actionable && f.state !== S.HELPLESS && !(risky && broke)) {
      const id = this._chooseAir(v, dx, dy, dist);
      if (id && this._fire(id, dx, dy, false)) {
        // keep drifting through the aerial — but nair is stick-based, so do not tilt it into fair
        this.inp.x = id === 'nair' ? clamp(sx, -0.3, 0.3) : sx;
        this.attackCool = this.P.attackGap + ((rng() * 8) | 0);
        return;
      }
    }
    // fast-fall to the ground when nothing is happening and we are safely above the stage
    if (f.vy < -1 && f.y > this.ledgeY + 0.6 && f.x > this.mainX1 && f.x < this.mainX2
        && !f.fastFalling && rng() < this.P.optimal * 0.25) {
      if (this._flickReadyY()) this._stick(sx, -1);
    }
  }

  _edgeguard(v) {
    const f = this.f;
    const side = v.x < 0 ? -1 : 1;
    const ledgeX = side < 0 ? this.ledgeL : this.ledgeR;
    const standX = ledgeX - side * 1.1;
    const dx = standX - f.x;

    if (Math.abs(dx) > 0.5) { this._walk(sgn(dx), Math.abs(dx) > 2.5 ? 1 : 0.55); return true; }

    const rdx = v.x - f.x, rdy = v.y - f.y;
    // they are level with the ledge: hit them
    if (Math.abs(rdx) < 2.6 && rdy > -1.6 && rdy < 1.8 && this.attackCool <= 0) {
      const id = this._chooseGround(v, rdx, rdy, Math.hypot(rdx, rdy)) || 'dtilt';
      if (this._fire(id, rdx, rdy, false)) { this.attackCool = this.P.attackGap; return true; }
    }
    // deep offstage: only high levels go out, and only with jumps in the bank
    if (this.level >= 7 && rdy < -1.4 && Math.abs(rdx) < 4 && f.jumpsUsed === 0
        && f.damage < 110 && rng() < this.P.edge * 0.05) {
      this._press('jump'); this._stick(side * 0.5, 0);
      return true;
    }
    // otherwise sit at the ledge, charge a smash, and face out
    if (this.moveInfo.fsmash && this.attackCool <= 0 && rng() < 0.04 * this.P.optimal) {
      if (this._flickReadyX()) { this._stick(side, 0); this._press('attack'); this.chargeHold = 20 + ((rng() * 30) | 0); this.attackCool = 40; }
      return true;
    }
    this._walk(side, 0.28);
    return true;
  }

  /** Neutral movement: approach, retreat, dash-dance, never freeze. */
  _space(v, dx, dy, dist, punish) {
    const f = this.f;
    const adx = Math.abs(dx);
    const dir = sgn(dx) || f.facing;

    // hit-and-run: a mobile character that stands still after a swing is just a slower bruiser
    if (this.disengage > 0 && !punish && v.hitstun <= 3 && f.grounded) {
      const edge = f.x < this.mainX1 + 1.8 ? 1 : f.x > this.mainX2 - 1.8 ? -1 : 0;
      this._walk(edge !== 0 ? edge : -dir, 0.85);
      if (f.state !== S.JUMPSQUAT) this.wantFullHop = false;
      return;
    }

    if (this.t >= this.planUntil) {
      this.planUntil = this.t + this.P.planEvery + ((rng() * this.P.planEvery) | 0);
      // characters that can escape sit further out; a grappler has to be in your face
      const want = this.pokeRange + this.standoff * 0.55 + this.zoning * 1.5
        + this.P.fuzz * (rng() - 0.2);
      // a zoner that keeps walking into its own projectile range is not a zoner
      const aggro = (this.P.aggression + (punish ? 0.4 : 0) + (v.hitstun > 0 ? 0.35 * this.P.combo : 0))
        * (1 - this.zoning * 0.45);
      if (adx > want + 0.6 || dy > 1.6) this.plan = rng() < aggro ? 'approach' : 'wait';
      else if (adx < want - 0.7 && !punish) this.plan = rng() < aggro * 0.5 ? 'approach' : 'retreat';
      else this.plan = rng() < 0.35 ? 'dance' : 'wait';
      this.planDir = dir;
    }

    // ---- combo continuation ----
    // Do not run at where they ARE — hitstun is carrying them somewhere else. Solve for where
    // they will be standing when it ends and go stand there, so the follow-up starts in range
    // instead of swinging at empty air.
    if (v.hitstun > 3 && rng() < this.P.combo) {
      this._predict(v, v.hitstun);
      const pdx = this.predX - f.x;
      const rise = this.predY - f.y;
      const apdx = Math.abs(pdx);
      // stop short by our own poke range so we arrive at hitting distance, not on top of them
      const want = Math.max(0, apdx - this.pokeRange * 0.55);
      if (want > 0.35) this._dashToward(sgn(pdx), want > 2.2 ? 1 : 0.65);
      else this._walk(sgn(pdx) || dir, 0.25);
      // rise to meet them: the uair ladder only exists if we get under them in time
      if (f.grounded && rise > 1.0 && apdx < 3.0 && rng() < this.P.combo * (0.35 + this.airBias * 0.5)) {
        this._press('jump');
        this.wantFullHop = rise > 2.4;
      }
      this.idleFrames = 0;
      return;
    }

    switch (this.plan) {
      case 'approach': {
        this._dashToward(dir, adx > 3.5 ? 1 : 0.6);
        // short-hop aerial approach — the natural approach for a fast-jumpsquat, high-air-speed
        // character, and a bad idea for a slow one
        if (f.grounded && adx < 3.2 + this.airBias && adx > 0.9 && this.attackCool <= 0
            && rng() < (0.04 + this.P.aggression * 0.05) * (0.5 + this.airBias * 1.6)) {
          this._press('jump');
          this.wantFullHop = dy > 1.6;
        }
        break;
      }
      case 'retreat': {
        const back = -dir;
        // do not retreat off the stage
        const edge = f.x < this.mainX1 + 1.6 ? 1 : f.x > this.mainX2 - 1.6 ? -1 : 0;
        this._walk(edge !== 0 ? edge : back, 0.75);
        break;
      }
      case 'dance': {
        const d = ((this.t / 12) | 0) % 2 ? 1 : -1;
        const edge = f.x < this.mainX1 + 1.8 ? 1 : f.x > this.mainX2 - 1.8 ? -1 : 0;
        this._walk(edge !== 0 ? edge : d, 0.5);
        break;
      }
      default: {
        // "wait" still means small movement — never stand perfectly still
        this.idleFrames++;
        if (this.idleFrames > 26) { this.plan = 'approach'; this.idleFrames = 0; }
        const wob = Math.sin(this.t * 0.09) * 0.35;
        const edge = f.x < this.mainX1 + 1.5 ? 0.5 : f.x > this.mainX2 - 1.5 ? -0.5 : 0;
        this.inp.x = clamp(wob * dir + edge + (rng() - 0.5) * this.P.jitter, -1, 1);
        if (this.level <= 3 && this.tauntCool <= 0 && rng() < 0.004 && adx > 6) {
          this._press('taunt'); this.tauntCool = 600;
        }
        break;
      }
    }

    // hold jump through jumpsquat when a full hop was requested
    if (f.state === S.JUMPSQUAT && this.wantFullHop) this._press('jump');
    else if (f.state !== S.JUMPSQUAT) this.wantFullHop = false;
  }

  _dashToward(dir, strength) {
    const f = this.f;
    if (f.state === S.RUN || f.state === S.DASH) { this._walk(dir, 1); return; }
    if (strength > 0.85) {
      // to DASH rather than walk we need a genuine stick flick
      if (this._flickReadyX()) this._stick(dir, 0);
      else this._stick(0, 0);
      return;
    }
    this._walk(dir, strength);
  }

  _wander() {
    const f = this.f;
    const target = 0;
    const dx = target - f.x;
    if (Math.abs(dx) > 1.2) this._walk(sgn(dx), 0.5);
    else this.inp.x = Math.sin(this.t * 0.07) * 0.4;
  }
}

export default CPU;
