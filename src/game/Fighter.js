// Fighter simulation: one deterministic 60Hz state machine per player.
// NO three.js, NO Math.random, NO DOM. View layers read the public fields listed under
// "VIEW CONTRACT" and never write to them.

import { CFG, DT } from '../core/Config.js';
import { Events } from '../core/Events.js';
import { rng } from '../core/Rand.js';
import { moveAndCollide, findLedge, applyFriction } from '../physics/Physics.js';
import {
  activeHitboxes, cacheHitboxes, clearHitboxCache, bodyHurtbox, overlaps, contactPoint, clanks,
} from '../physics/Hit.js';
import * as KB from './Knockback.js';

export const S = {
  IDLE: 'idle', WALK: 'walk', DASH: 'dash', RUN: 'run', BRAKE: 'brake', TURN: 'turn',
  CROUCH_START: 'crouchStart', CROUCH: 'crouch', CROUCH_END: 'crouchEnd',
  JUMPSQUAT: 'jumpsquat', JUMP: 'jump', FALL: 'fall', LAND: 'land', LAND_LAG: 'landLag',
  ATTACK: 'attack', SMASH_CHARGE: 'smashCharge', SPECIAL: 'special',
  SHIELD: 'shield', SHIELD_STUN: 'shieldStun', SHIELD_BREAK: 'shieldBreak', PARRY: 'parry',
  ROLL: 'roll', SPOTDODGE: 'spotdodge', AIRDODGE: 'airdodge', HELPLESS: 'helpless',
  HITSTUN: 'hitstun', TUMBLE: 'tumble', KNOCKDOWN: 'knockdown', GETUP: 'getup', TECH: 'tech',
  LEDGE_CATCH: 'ledgeCatch', LEDGE_HANG: 'ledgeHang', LEDGE_ACTION: 'ledgeAction',
  GRABBING: 'grabbing', GRAB_HOLD: 'grabHold', GRABBED: 'grabbed', THROW: 'throw', THROWN: 'thrown',
  DEAD: 'dead', RESPAWN: 'respawn', ENTRY: 'entry', TAUNT: 'taunt', VICTORY: 'victory',
};

const AIR_STATES = new Set([S.JUMP, S.FALL, S.AIRDODGE, S.HELPLESS, S.TUMBLE]);
// States whose per-frame logic lives in stepMove.
const MOVE_STATES = new Set([S.ATTACK, S.SMASH_CHARGE, S.SPECIAL, S.THROW]);
// Only these ground states run the locomotion/option switch; everything else is driven by its
// own step* handler and must not be clobbered.
const LOCO_STATES = new Set([
  S.IDLE, S.WALK, S.DASH, S.RUN, S.BRAKE, S.TURN, S.CROUCH_START, S.CROUCH, S.CROUCH_END,
]);
const AIR_CONTROL_STATES = new Set([S.JUMP, S.FALL, S.HELPLESS]);
const FOOT_MARKS = [0.25, 0.75];   // locomotion phases where a foot plants

let _uid = 0;

export class Fighter {
  constructor(char, { id = _uid++, port = 0, x = 0, y = 6, facing = 1, stocks = CFG.match.stocks } = {}) {
    this.char = char;
    this.charId = char.id;
    this.id = id;
    this.port = port;
    this.name = char.name;

    const st = { ...CFG.fighter, ...(char.stats || {}) };
    this.stats = st;
    this.w = st.width; this.h = st.height;
    this.weight = st.weight;

    // ---- kinematics ----
    this.x = x; this.y = y; this.vx = 0; this.vy = 0;
    this.facing = facing;
    this.grounded = false; this.plat = null;
    this.dropThrough = 0; this.ledgeCooldown = 0;

    // ---- state ----
    this.state = S.FALL; this.stateFrame = 0;
    this.damage = 0; this.stocks = stocks;
    this.jumpsUsed = 0; this.fastFalling = false;
    this.hitlag = 0; this.hitstun = 0; this.invuln = 0; this.intangible = 0;
    this.armorThreshold = 0;

    this.move = null; this.moveFrame = 0; this.moveId = null;
    this.hitList = new Set();          // victims already hit by the current hitbox group
    this.chargeFrames = 0; this.charging = false;
    this.staleQueue = [];

    this.shieldHealth = CFG.shield.maxHealth;
    this.shieldPress = 0;
    this.shieldX = 0; this.shieldY = 0;

    this.slowT = 0; this.slowMul = 1;   // status slow (set by hits, ticked in step)
    this.lastInput = null;
    this.launchX = 0; this.launchY = 0;
    this.diX = 0; this.diY = 0;
    this.lastHitBy = null;
    this.comboCount = 0;

    this.grabbing = null; this.grabbedBy = null; this.grabTimer = 0; this.mash = 0;
    this.ledge = null;

    this.projectiles = [];
    this.mem = {};                     // per-character scratch (deterministic)

    // ---- VIEW CONTRACT (read-only for renderers) ----
    this.pose = { clip: 'idle', frame: 0, norm: 0, speed: 1, loop: true };
    this.locoPhase = 0;
    this.squash = 1;                   // 1 = neutral, <1 squashed
    this.lean = 0;                     // -1..1 body lean for accel
    this.visible = true;
    this.flash = 0;                    // 0..1 white hit flash
    this.chargeGlow = 0;               // 0..1
    this.shieldScale = 1;
    this.shielding = false;
    this.prevX = x; this.prevY = y;    // for render interpolation
  }

  // ---------------------------------------------------------------- helpers
  get airborne() { return !this.grounded; }
  /** Movement multiplier from status effects (e.g. Frost's chill). */
  get speedMul() { return this.slowT > 0 ? (this.slowMul ?? 0.65) : 1; }
  get actionable() {
    return this.hitlag === 0 && this.hitstun === 0 &&
      ![S.SHIELD_BREAK, S.THROWN, S.GRABBED, S.DEAD, S.RESPAWN, S.KNOCKDOWN].includes(this.state);
  }
  get moveDef() { return this.move; }
  center() { return { x: this.x, y: this.y + this.h * 0.5 }; }

  setState(s, keepFrame = false) {
    if (this.state === s) return;
    Events.emit('stateChange', { fighter: this, from: this.state, to: s });
    this.state = s;
    if (!keepFrame) this.stateFrame = 0;
    if (![S.ATTACK, S.SMASH_CHARGE, S.SPECIAL, S.THROW].includes(s)) {
      this.move = null; this.moveId = null; this.moveFrame = 0;
      this.hitList.clear(); clearHitboxCache(this);
      this.armorThreshold = 0;
    }
  }

  setPose(clip, { frame = 0, norm = 0, speed = 1, loop = false } = {}) {
    this.pose.clip = clip; this.pose.frame = frame; this.pose.norm = norm;
    this.pose.speed = speed; this.pose.loop = loop;
  }

  faceTo(dir) { if (dir !== 0 && dir !== this.facing) { this.facing = dir; Events.emit('turn', { fighter: this, x: this.x, y: this.y, dir }); } }

  // ---------------------------------------------------------------- main step
  /**
   * @param input InputState
   * @param world { col, stage, fighters, spawnProjectile(p) }
   */
  step(input, world) {
    this.prevX = this.x; this.prevY = this.y;
    this.flash *= 0.82;
    // moves need to read the stick (hold-to-charge specials, angled recoveries)
    this.lastInput = input;
    this._world = world;
    if (this.slowT > 0) this.slowT--;

    if (this.state === S.DEAD) { this.stepDead(world); return; }

    // hitlag freezes everything except SDI + charge holding
    if (this.hitlag > 0) {
      this.hitlag--;
      this.sdi(input);
      if (this.hitlag === 0 && this._pendingLaunch) this.applyLaunch(input);
      this.stateFrame++;
      return;
    }

    if (this.invuln > 0) this.invuln--;
    if (this.intangible > 0) this.intangible--;
    if (this.ledgeCooldown > 0) this.ledgeCooldown--;

    // shield regen when not shielding
    if (!this.shielding && this.shieldHealth < CFG.shield.maxHealth && this.state !== S.SHIELD_BREAK) {
      this.shieldHealth = Math.min(CFG.shield.maxHealth, this.shieldHealth + CFG.shield.regenPerFrame);
    }

    switch (this.state) {
      case S.HITSTUN: case S.TUMBLE: this.stepHitstun(input, world); break;
      case S.KNOCKDOWN: this.stepKnockdown(input); break;
      case S.LEDGE_HANG: this.stepLedgeHang(input, world); break;
      case S.LEDGE_CATCH: this.stepLedgeCatch(); break;
      case S.GRABBED: this.stepGrabbed(input, world); break;
      case S.SHIELD_BREAK: this.stepShieldBreak(input, world); break;
      case S.RESPAWN: this.stepRespawn(input, world); break;
      case S.SHIELD_STUN: this.stepShieldStun(input, world); break;
      default: this.stepActive(input, world); break;
    }

    this.stateFrame++;
    this.updatePoseCommon();
  }

  // ---------------------------------------------------------------- movement + actions
  stepActive(input, world) {
    const st = this.stats;
    let inMove = MOVE_STATES.has(this.state);

    // --- ground / air branch for movement control ---
    if (this.grounded) {
      this.jumpsUsed = 0; this.fastFalling = false;
      if (!inMove) this.groundControl(input, world);
      else this.moveMomentumGround(input);
    } else {
      if (!inMove) this.airControl(input, world);
      else this.moveMomentumAir(input);
      this.applyGravity();
    }

    // the control step may have started a move this frame — run it now, not next frame
    inMove = MOVE_STATES.has(this.state);

    if (inMove) this.stepMove(input, world);
    else if (this.state === S.SHIELD) this.stepShield(input, world);
    else if (this.state === S.ROLL) this.stepRoll();
    else if (this.state === S.SPOTDODGE) this.stepSpotdodge();
    else if (this.state === S.AIRDODGE) this.stepAirdodge(input);
    else if (this.state === S.LAND_LAG || this.state === S.LAND) this.stepLanding(input, world);
    else if (this.state === S.JUMPSQUAT) this.stepJumpsquat(input);
    else if (this.state === S.GRAB_HOLD) this.stepGrabHold(input, world);
    else if (this.state === S.PARRY) {
      if (this.stateFrame >= CFG.shield.parryFreeze) { this.shielding = false; this.setState(S.IDLE); }
    }
    else if (this.state === S.TAUNT) { if (this.stateFrame >= 60) this.setState(S.IDLE); }

    // ledge catch
    if (!this.grounded && ![S.LEDGE_HANG, S.LEDGE_CATCH].includes(this.state) && this.state !== S.AIRDODGE) {
      const holdingAway = false;
      const L = findLedge(this, world.col);
      if (L && !holdingAway && this.hitstun === 0) this.catchLedge(L);
    }

    this.integrate(world);
  }

  groundControl(input, world) {
    // Busy ground states (jumpsquat, landing lag, roll, shield...) own their own logic —
    // running the locomotion switch here would cancel them back to idle.
    if (!LOCO_STATES.has(this.state)) return;

    const st = this.stats;
    const dirX = input.dirX;

    // universal ground options
    if (this.tryDefensive(input, world)) return;
    if (this.tryGroundAttack(input, world)) return;
    if (this.tryJump(input)) return;

    // drop through soft platform
    if (input.y < -0.65 && input.smashY < 0 && this.plat?.pass) {
      this.dropThrough = 5; this.grounded = false; this.y -= 0.06;
      this.setState(S.FALL);
      return;
    }

    switch (this.state) {
      case S.DASH: {
        if (this.stateFrame >= st.dashFrames) { this.setState(S.RUN); break; }
        if (dirX !== 0 && dirX !== this.facing && this.stateFrame > 2) { this.faceTo(dirX); this.setState(S.DASH); Events.emit('dash', { fighter: this, x: this.x, y: this.y, dir: dirX }); }
        this.vx = this.facing * st.dashSpeed * this.speedMul;
        break;
      }
      case S.RUN: {
        if (dirX === 0) { this.setState(S.BRAKE); break; }
        if (dirX !== this.facing) { this.setState(S.TURN); break; }
        this.vx = this.facing * st.runSpeed * this.speedMul;
        break;
      }
      case S.BRAKE: {
        this.vx = applyFriction(this.vx, st.groundFriction * 1.5, DT);
        if (this.stateFrame >= 8 || Math.abs(this.vx) < 0.2) this.setState(S.IDLE);
        if (dirX !== 0) { this.faceTo(dirX); this.setState(S.DASH); }
        break;
      }
      case S.TURN: {
        this.vx = applyFriction(this.vx, st.groundFriction * 2.2, DT);
        if (this.stateFrame >= 5) { this.faceTo(-this.facing); this.setState(S.DASH); }
        break;
      }
      case S.CROUCH_START:
        if (this.stateFrame >= 3) this.setState(S.CROUCH);
        this.vx = applyFriction(this.vx, st.groundFriction, DT);
        break;
      case S.CROUCH:
        if (input.y > -0.4) this.setState(S.CROUCH_END);
        this.vx = applyFriction(this.vx, st.groundFriction, DT);
        break;
      case S.CROUCH_END:
        if (this.stateFrame >= 4) this.setState(S.IDLE);
        break;
      default: {
        // idle / walk
        if (input.y < -0.55) { this.setState(S.CROUCH_START); break; }
        if (input.smashX !== 0) { this.faceTo(input.smashX); this.setState(S.DASH); Events.emit('dash', { fighter: this, x: this.x, y: this.y, dir: input.smashX }); break; }
        if (dirX !== 0) {
          this.faceTo(dirX);
          this.setState(S.WALK, true);
          const speed = st.walkSpeed * this.speedMul * Math.min(1, Math.abs(input.x) / 0.85);
          this.vx += (speed * dirX - this.vx) * 0.35;
        } else {
          this.setState(S.IDLE, true);
          this.vx = applyFriction(this.vx, st.groundFriction, DT);
        }
      }
    }
  }

  airControl(input, world) {
    if (!AIR_CONTROL_STATES.has(this.state)) return;
    const st = this.stats;
    if (this.tryAirDefensive(input, world)) return;
    if (this.tryAirAttack(input, world)) return;
    if (this.tryJump(input)) return;

    if (this.state !== S.HELPLESS) {
      const target = input.x * st.airSpeed * this.speedMul;
      const accel = st.airAccel * (Math.sign(input.x) === Math.sign(this.vx) || this.vx === 0 ? 1 : 1.6);
      if (Math.abs(input.x) > 0.15) {
        this.vx += Math.sign(target - this.vx) * accel * DT;
        if (Math.abs(this.vx) > Math.max(st.airSpeed, Math.abs(this.vx))) this.vx = Math.sign(this.vx) * st.airSpeed;
        if ((target > 0 && this.vx > target && this.vx > 0) || (target < 0 && this.vx < target && this.vx < 0)) {
          // don't decelerate past target when it came from momentum
          if (Math.abs(this.vx) < st.airSpeed) this.vx = target;
        }
      } else {
        this.vx = applyFriction(this.vx, st.airFriction, DT);
      }
      // drift-facing (only when not attacking)
      if (Math.abs(input.x) > 0.6 && this.state === S.FALL && this.stateFrame > 6) this.faceTo(Math.sign(input.x));
    }

    // fast fall
    if (!this.fastFalling && this.vy < 0.5 && input.smashY < 0) {
      this.fastFalling = true;
      Events.emit('fastfall', { fighter: this, x: this.x, y: this.y });
    }
    if (this.vy > 0.1) this.fastFalling = false;

    if (this.state === S.JUMP && this.vy <= 0) this.setState(S.FALL);
  }

  applyGravity() {
    const st = this.stats;
    const g = st.gravity * (this.move?.gravityMul ?? 1);
    if (this.move?.gravityOff && this.moveFrame >= this.move.gravityOff[0] && this.moveFrame <= this.move.gravityOff[1]) return;
    this.vy -= g * DT;
    const cap = this.fastFalling ? -st.maxFall * st.fastFallMul : -st.maxFall;
    if (this.vy < cap) this.vy = cap;
  }

  integrate(world) {
    const r = moveAndCollide(this, world.col, DT);
    if (r.landed) this.onLand(r.landVy, world);
    if (r.hitWall) Events.emit('wallHit', { fighter: this, x: this.x, y: this.y, dir: r.hitWall });
    if (r.hitCeiling) Events.emit('ceilingHit', { fighter: this, x: this.x, y: this.y });
  }

  onLand(vy, world) {
    const heavy = vy < -12;
    Events.emit('land', { fighter: this, x: this.x, y: this.y, vy, heavy });
    this.squash = 0.78;
    this.fastFalling = false;
    this.jumpsUsed = 0;

    if (this.state === S.TUMBLE || this.state === S.HITSTUN) {
      if (this.hitstun > 4 && Math.abs(vy) > 6) { this.setState(S.KNOCKDOWN); this.hitstun = 0; this.vx *= 0.2; return; }
      this.hitstun = 0; this.setState(S.LAND); return;
    }
    if (this.state === S.ATTACK && this.move?.aerial) {
      const ac = this.move.autoCancel;
      const auto = ac && (this.moveFrame <= ac[0] || this.moveFrame >= ac[1]);
      const lag = auto ? CFG.fighter.landLag : (this.move.landingLag ?? 12);
      this.setState(S.LAND_LAG); this.landLagFrames = lag; this.move = null;
      return;
    }
    if (this.state === S.AIRDODGE) { this.setState(S.LAND_LAG); this.landLagFrames = CFG.shield.airdodgeLandingLag; return; }
    if (this.state === S.HELPLESS) { this.setState(S.LAND_LAG); this.landLagFrames = 14; return; }
    if (![S.ATTACK, S.SPECIAL, S.SMASH_CHARGE].includes(this.state)) { this.setState(S.LAND); this.landLagFrames = CFG.fighter.landLag; }
  }

  stepLanding(input, world) {
    const n = this.landLagFrames ?? CFG.fighter.landLag;
    this.vx = applyFriction(this.vx, this.stats.groundFriction * 0.8, DT);
    if (this.stateFrame >= n) { this.setState(S.IDLE); this.landLagFrames = 0; }
  }

  // ---------------------------------------------------------------- jumping
  tryJump(input) {
    if (!input.peek('jump')) return false;
    if (this.grounded) {
      input.consume('jump');
      this.setState(S.JUMPSQUAT);
      this.jumpHeld = true;
      return true;
    }
    if (this.jumpsUsed < this.stats.jumps - 1 && this.state !== S.HELPLESS) {
      input.consume('jump');
      this.jumpsUsed++;
      this.vy = this.stats.doubleJumpVel;
      if (Math.abs(input.x) > 0.3) this.vx = input.x * this.stats.airSpeed * 0.9;
      this.fastFalling = false;
      this.setState(S.JUMP);
      this.squash = 1.18;
      Events.emit('jump', { fighter: this, x: this.x, y: this.y, kind: 'air' });
      return true;
    }
    return false;
  }

  stepJumpsquat(input) {
    this.vx = applyFriction(this.vx, this.stats.groundFriction * 0.5, DT);
    if (this.stateFrame >= this.stats.jumpsquat) {
      const short = !input.down.jump;
      this.vy = this.stats.jumpVel * (short ? this.stats.shortHopMul : 1);
      if (Math.abs(input.x) > 0.2) this.vx = input.x * this.stats.airSpeed;
      this.grounded = false;
      this.y += 0.02;
      this.setState(S.JUMP);
      this.squash = 1.16;
      Events.emit('jump', { fighter: this, x: this.x, y: this.y, kind: short ? 'short' : 'ground' });
    }
  }

  // ---------------------------------------------------------------- defense
  tryDefensive(input, world) {
    if (input.down.shield) {
      if (this.state !== S.SHIELD) {
        this.shieldPress = 0;
        this.setState(S.SHIELD);
        this.shielding = true;
      }
      return true;
    }
    if (this.state === S.SHIELD) { this.shielding = false; this.setState(S.IDLE); }
    return false;
  }

  stepShield(input, world) {
    this.shielding = true;
    this.shieldPress++;
    this.vx = applyFriction(this.vx, this.stats.groundFriction * 2, DT);
    this.shieldHealth -= CFG.shield.decayPerFrame;
    this.shieldScale = 0.55 + 0.45 * (this.shieldHealth / CFG.shield.maxHealth);
    if (this.shieldHealth <= 0) { this.breakShield(); return; }

    if (!input.down.shield) {
      this.shielding = false;
      // grab out of shield
      if (input.peek('grab')) { input.consume('grab'); this.startMove('grab'); return; }
      this.setState(S.IDLE); return;
    }
    if (input.peek('jump')) { input.consume('jump'); this.shielding = false; this.setState(S.JUMPSQUAT); return; }
    if (input.peek('grab')) { input.consume('grab'); this.shielding = false; this.startMove('grab'); return; }
    if (Math.abs(input.x) > 0.72) {
      this.shielding = false;
      this.rollDir = Math.sign(input.x);
      this.setState(S.ROLL);
      Events.emit('roll', { fighter: this, x: this.x, y: this.y, dir: this.rollDir });
      return;
    }
    if (input.y < -0.6) { this.shielding = false; this.setState(S.SPOTDODGE); return; }
    if (input.y > 0.6) { this.shielding = false; this.startMove('usmash'); return; }
    // shield tilt
    this.shieldX = input.x * 0.24; this.shieldY = input.y * 0.24;
  }

  breakShield() {
    this.shieldHealth = 0; this.shielding = false;
    this.setState(S.SHIELD_BREAK);
    this.vy = 8; this.grounded = false;
    Events.emit('shieldBreak', { fighter: this, x: this.x, y: this.y });
  }

  stepShieldBreak(input, world) {
    if (!this.grounded) this.applyGravity();
    this.vx = applyFriction(this.vx, this.stats.groundFriction, DT);
    this.integrate(world);
    if (this.stateFrame >= CFG.shield.breakStun) {
      this.shieldHealth = CFG.shield.maxHealth * 0.55;
      this.setState(S.IDLE);
    }
  }

  stepRoll() {
    const c = CFG.shield;
    const t = this.stateFrame / c.rollFrames;
    this.intangible = (this.stateFrame >= c.rollInvuln[0] && this.stateFrame <= c.rollInvuln[1]) ? 2 : this.intangible;
    this.vx = this.rollDir * c.rollDist / (c.rollFrames * DT) * Math.sin(Math.PI * Math.min(1, t)) * 0.8;
    if (this.stateFrame >= c.rollFrames) { this.faceTo(-this.facing); this.setState(S.IDLE); }
  }

  stepSpotdodge() {
    const c = CFG.shield;
    if (this.stateFrame >= c.spotdodgeInvuln[0] && this.stateFrame <= c.spotdodgeInvuln[1]) this.intangible = 2;
    this.vx = applyFriction(this.vx, this.stats.groundFriction * 2, DT);
    if (this.stateFrame >= c.spotdodgeFrames) this.setState(S.IDLE);
  }

  tryAirDefensive(input, world) {
    if (input.peek('shield') && this.state !== S.HELPLESS) {
      input.consume('shield');
      const c = CFG.shield;
      const m = Math.hypot(input.x, input.y);
      this.setState(S.AIRDODGE);
      if (m > 0.4) { this.vx = (input.x / m) * c.airdodgeSpeed; this.vy = (input.y / m) * c.airdodgeSpeed; }
      else { this.vx *= 0.4; this.vy = 0; }
      Events.emit('airdodge', { fighter: this, x: this.x, y: this.y, dx: input.x, dy: input.y });
      return true;
    }
    return false;
  }

  stepAirdodge(input) {
    const c = CFG.shield;
    if (this.stateFrame >= c.airdodgeInvuln[0] && this.stateFrame <= c.airdodgeInvuln[1]) this.intangible = 2;
    const t = this.stateFrame / c.airdodgeFrames;
    this.vx *= 0.90; this.vy *= 0.90;
    if (this.stateFrame >= c.airdodgeFrames) this.setState(S.HELPLESS);
  }

  // ---------------------------------------------------------------- attacks
  tryGroundAttack(input, world) {
    const cs = input.cDir();
    if (cs) {
      const map = { up: 'usmash', down: 'dsmash', left: 'fsmash', right: 'fsmash' };
      if (cs === 'left' || cs === 'right') this.faceTo(cs === 'right' ? 1 : -1);
      return this.startMove(map[cs]);
    }
    if (input.peek('grab')) { input.consume('grab'); return this.startMove(this.state === S.RUN || this.state === S.DASH ? 'dashGrab' : 'grab'); }
    if (input.peek('special')) {
      input.consume('special');
      if (input.dirY > 0 && Math.abs(input.y) > 0.5) return this.startMove('uspecial');
      if (input.dirY < 0 && Math.abs(input.y) > 0.5) return this.startMove('dspecial');
      if (Math.abs(input.x) > 0.5) { this.faceTo(input.dirX); return this.startMove('sspecial'); }
      return this.startMove('nspecial');
    }
    if (input.peek('attack')) {
      input.consume('attack');
      if (this.state === S.DASH || this.state === S.RUN) return this.startMove('dashAttack');
      // smash: stick flicked this frame or within 3 frames
      if (input.smashX !== 0) { this.faceTo(input.smashX); return this.startMove('fsmash', true); }
      if (input.smashY > 0) return this.startMove('usmash', true);
      if (input.smashY < 0) return this.startMove('dsmash', true);
      if (input.y > 0.5) return this.startMove('utilt');
      if (input.y < -0.5) return this.startMove('dtilt');
      if (Math.abs(input.x) > 0.4) { this.faceTo(input.dirX); return this.startMove('ftilt'); }
      return this.startMove('jab1');
    }
    return false;
  }

  tryAirAttack(input, world) {
    const cs = input.cDir();
    if (cs) {
      const m = cs === 'up' ? 'uair' : cs === 'down' ? 'dair'
        : (cs === 'right' ? 1 : -1) === this.facing ? 'fair' : 'bair';
      return this.startMove(m);
    }
    if (input.peek('special') && this.state !== S.HELPLESS) {
      input.consume('special');
      if (input.dirY > 0 && Math.abs(input.y) > 0.5) return this.startMove('uspecial');
      if (input.dirY < 0 && Math.abs(input.y) > 0.5) return this.startMove('dspecial');
      if (Math.abs(input.x) > 0.5) return this.startMove('sspecial');
      return this.startMove('nspecial');
    }
    if (input.peek('grab') && this.state !== S.HELPLESS) { input.consume('grab'); return this.startMove('zair') || this.startMove('nair'); }
    if (input.peek('attack') && this.state !== S.HELPLESS) {
      input.consume('attack');
      if (input.y > 0.55) return this.startMove('uair');
      if (input.y < -0.55) return this.startMove('dair');
      if (Math.abs(input.x) > 0.35) return this.startMove(Math.sign(input.x) === this.facing ? 'fair' : 'bair');
      return this.startMove('nair');
    }
    return false;
  }

  /** Begin a move by id. Returns true if it started. */
  startMove(id, chargeable = false) {
    const m = this.char.moves?.[id];
    if (!m) return false;
    if (m.grounded && !this.grounded) return false;
    if (m.aerial && this.grounded) return false;

    this.move = m; this.moveId = id; this.moveFrame = 0;
    this.hitList.clear(); clearHitboxCache(this);
    this.chargeFrames = 0;
    // Smashes charge when the stick was flicked; specials with a `charge` block always may.
    this.charging = !!(m.charge && (chargeable || m.special));
    this.chargeButton = m.special ? 'special' : 'attack';
    this.setState(m.special ? S.SPECIAL : (this.charging ? S.SMASH_CHARGE : S.ATTACK));
    this.setPose(m.anim || id, { frame: 0 });
    if (m.onStart) m.onStart(this, this._world, this.lastInput);
    Events.emit('swing', { fighter: this, move: id, x: this.x, y: this.y, arc: m.arc });
    if (this.charging) Events.emit('chargeStart', { fighter: this, move: id });
    return true;
  }

  stepMove(input, world) {
    const m = this.move;
    if (!m) { this.setState(this.grounded ? S.IDLE : S.FALL); return; }

    // ---- smash charging ----
    if (this.state === S.SMASH_CHARGE) {
      const max = m.charge.maxFrames ?? 60;
      this.chargeFrames = Math.min(max, this.chargeFrames + 1);
      this.chargeGlow = this.chargeFrames / max;
      Events.emit('chargeTick', { fighter: this, move: this.moveId, t: this.chargeGlow });
      const release = !input.down[this.chargeButton || 'attack'] || this.chargeFrames >= max;
      if (this.stateFrame < 2) return;               // minimum hold
      if (release) {
        Events.emit('chargeRelease', { fighter: this, move: this.moveId, t: this.chargeGlow });
        this.charging = false;
        this.setState(S.ATTACK);
        this.moveFrame = 0;
      } else return;
    }

    // ---- move-driven momentum ----
    if (m.momentum) {
      for (const k of m.momentum) {
        if (k.frame !== this.moveFrame) continue;
        const dir = this.facing;
        if (k.mode === 'set') { if (k.vx !== undefined) this.vx = k.vx * dir; if (k.vy !== undefined) this.vy = k.vy; }
        else { if (k.vx !== undefined) this.vx += k.vx * dir; if (k.vy !== undefined) this.vy += k.vy; }
        if (k.airborne) this.grounded = false;
      }
    }
    if (m.invuln && this.moveFrame >= m.invuln[0] && this.moveFrame <= m.invuln[1]) this.intangible = 2;
    if (m.armor && this.moveFrame >= m.armor.frames[0] && this.moveFrame <= m.armor.frames[1]) this.armorThreshold = m.armor.threshold;
    else this.armorThreshold = 0;

    if (m.onFrame) m.onFrame(this, this.moveFrame, world, input);
    if (m.projectiles) {
      for (const p of m.projectiles) if (p.frame === this.moveFrame) world.spawnProjectile?.(p.make(this));
    }

    this.setPose(m.anim || this.moveId, { frame: this.moveFrame });

    // ---- hit detection ----
    if (this.state === S.THROW) this.resolveThrow(world);
    else this.resolveHits(world);

    this.moveFrame++;

    // ---- whiff: the last active frame passed with no contact ----
    const la = Fighter.lastActiveFrame(m);
    if (la >= 0 && this.moveFrame === la + 1 && !this._connected) {
      Events.emit('whiff', { fighter: this, move: this.moveId, x: this.x, y: this.y + this.h * 0.55 });
    }

    // ---- cancels / iasa ----
    const total = m.total ?? 30;
    if (m.cancel && input.peek('attack') && this.moveFrame >= (m.cancel.from ?? 0) && this.moveFrame <= (m.cancel.to ?? total)) {
      if (m.cancel.requiresHit && !this._connected) { /* no */ }
      else { input.consume('attack'); this.startMove(m.cancel.into); return; }
    }
    if (m.iasa && this.moveFrame >= m.iasa) {
      if (this.checkInterrupt(input, world)) return;
    }
    if (this.moveFrame >= total) {
      this._connected = false;
      // a pummel returns you to holding the victim; a throw ends the grab
      if (this.moveId === 'pummel' && this.grabbing) { this.setState(S.GRAB_HOLD); return; }
      if (m.helpless && !this.grounded) { this.setState(S.HELPLESS); return; }
      if (!this.grounded) this.setState(S.FALL);
      else this.setState(S.IDLE);
    }
  }

  checkInterrupt(input, world) {
    if (this.grounded) {
      if (this.tryDefensive(input, world)) return true;
      if (this.tryGroundAttack(input, world)) return true;
      if (this.tryJump(input)) return true;
      if (Math.abs(input.x) > 0.3) { this.setState(S.IDLE); return true; }
    } else {
      if (this.tryAirDefensive(input, world)) return true;
      if (this.tryAirAttack(input, world)) return true;
      if (this.tryJump(input)) return true;
    }
    return false;
  }

  moveMomentumGround(input) {
    if (this.move?.slide) return;
    this.vx = applyFriction(this.vx, this.stats.groundFriction * (this.move?.frictionMul ?? 1), DT);
  }

  moveMomentumAir(input) {
    const st = this.stats;
    const drift = this.move?.driftMul ?? 0.7;
    if (Math.abs(input.x) > 0.15) {
      const target = input.x * st.airSpeed * drift;
      this.vx += Math.sign(target - this.vx) * st.airAccel * 0.7 * DT;
    }
  }

  // ---------------------------------------------------------------- hit resolution
  resolveHits(world) {
    const m = this.move;
    if (!m?.hitboxes) return;
    const boxes = activeHitboxes(this, m, this.moveFrame);
    if (!boxes.length) { cacheHitboxes(this, boxes); return; }
    const isGrab = m.grab || this.moveId === 'grab' || this.moveId === 'dashGrab';

    for (const other of world.fighters) {
      if (other === this || other.state === S.DEAD || other.state === S.RESPAWN) continue;
      if (other.intangible > 0 || other.invuln > 0) continue;
      const hu = bodyHurtbox(other);
      for (const hb of boxes) {
        // Key on the hitbox GROUP as well as the victim, so a multi-hit move whose hitboxes
        // carry distinct `id`s can connect once per group (ARCHITECTURE.md 3.1). Sweetspot /
        // sourspot pairs share an id and therefore still resolve to a single hit.
        const key = other.id + ':' + (hb.def.id ?? 'main');
        if (this.hitList.has(key)) continue;
        if (!overlaps(hb, hu)) continue;
        const cp = contactPoint(hb, hu);
        if (isGrab) this.startGrab(other, cp);
        else this.landHit(other, hb, cp, world);
        this.hitList.add(key);
        break;    // at most one hitbox group per victim per frame
      }
      if (isGrab && this.grabbing) break;
      // landHit can end our move (a clank trades both attacks) — stop resolving if so
      if (!this.move) break;
    }
    cacheHitboxes(this, boxes);
  }

  /** Last frame on which this move has any hitbox active (cached on the move). */
  static lastActiveFrame(m) {
    if (m._lastActive === undefined) {
      m._lastActive = m.hitboxes?.length ? Math.max(...m.hitboxes.map((h) => h.frames[1])) : -1;
    }
    return m._lastActive;
  }

  // ---------------------------------------------------------------- grab / throw
  /** A grab beats shields and ignores knockback; it locks the victim to the grabber. */
  startGrab(victim, cp) {
    if (victim.grabbedBy || this.grabbing) return;
    if (victim.state === S.GRABBED) return;
    this.grabbing = victim;
    victim.grabbedBy = this;
    victim.shielding = false;
    victim.hitstun = 0;
    victim.move = null;
    victim.mash = 0;
    victim.grabTimer = CFG.grab.holdFrames;
    victim.setState(S.GRABBED);
    this.grabHoldFrames = 0;
    this.setState(S.GRAB_HOLD);
    Events.emit('grab', { attacker: this, victim, x: cp?.x ?? this.x, y: cp?.y ?? this.y + 0.9 });
  }

  stepGrabHold(input, world) {
    const v = this.grabbing;
    if (!v || v.grabbedBy !== this || v.state === S.DEAD) { this.releaseGrab(); return; }
    this.vx = applyFriction(this.vx, this.stats.groundFriction * 3, DT);
    if (!this.grounded) this.applyGravity();
    this.integrate(world);
    this.grabHoldFrames = (this.grabHoldFrames || 0) + 1;

    if (input.peek('attack')) { input.consume('attack'); if (this.startThrowMove('pummel')) return; }
    if (input.y > 0.5) { if (this.startThrowMove('uthrow')) return; }
    if (input.y < -0.5) { if (this.startThrowMove('dthrow')) return; }
    if (Math.abs(input.x) > 0.5) {
      const id = Math.sign(input.x) === this.facing ? 'fthrow' : 'bthrow';
      if (this.startThrowMove(id)) return;
    }
    if (this.grabHoldFrames > CFG.grab.throwWindow) this.releaseGrab();
  }

  startThrowMove(id) {
    const m = this.char.moves?.[id];
    if (!m || !this.grabbing) return false;
    this.move = m; this.moveId = id; this.moveFrame = 0;
    this.hitList.clear(); clearHitboxCache(this);
    this._throwApplied = false;
    this.setState(S.THROW);
    this.setPose(m.anim || id, { frame: 0 });
    if (id !== 'pummel') {
      Events.emit('throw', { attacker: this, victim: this.grabbing, x: this.x, y: this.y, dir: this.facing });
    }
    return true;
  }

  /** Throws connect by contract, not by hitbox overlap — the victim is already held. */
  resolveThrow(world) {
    const v = this.grabbing;
    const m = this.move;
    if (!v || !m) { this.setState(this.grounded ? S.IDLE : S.FALL); return; }
    const hb = m.hitboxes?.length
      ? m.hitboxes.reduce((a, b) => (b.damage > a.damage ? b : a))
      : null;
    const applyFrame = hb ? hb.frames[0] : Math.max(1, Math.floor((m.total ?? 24) * 0.45));

    if (this.moveFrame < applyFrame) {
      v.x = this.x + this.facing * 0.85; v.y = this.y; v.vx = 0; v.vy = 0;
      return;
    }
    if (this._throwApplied) return;
    this._throwApplied = true;

    const damage = hb?.damage ?? 7;
    const stale = KB.staleMul(this.staleQueue, this.moveId);
    const dmg = damage * stale;

    if (this.moveId === 'pummel') {
      v.damage = Math.min(999, v.damage + dmg);
      v.flash = 1;
      const lag = KB.hitlag(dmg);
      v.hitlag = lag; this.hitlag = lag;
      Events.emit('hit', {
        attacker: this, victim: v, x: v.x, y: v.y + 0.9, damage: dmg, angle: 90, kb: 0,
        dir: this.facing, effect: hb?.effect || 'blunt', hitlag: lag, move: 'pummel',
      });
      return;
    }

    this.staleQueue.unshift(this.moveId);
    if (this.staleQueue.length > CFG.kb.staleQueue) this.staleQueue.pop();

    const angle = hb?.angle ?? 45;
    const kb = KB.knockback(dmg, v.damage, v.weight, hb?.bkb ?? 60, hb?.kbg ?? 70);
    v.damage = Math.min(999, v.damage + dmg);
    const dir = this.moveId === 'bthrow' ? -this.facing : this.facing;

    v.grabbedBy = null;
    this.grabbing = null;
    v._pendingLaunch = {
      kb, angle: KB.resolveAngle(angle, false, kb), dir, attacker: this,
      effect: hb?.effect, damage: dmg, tumble: KB.isTumble(kb),
    };
    v.lastHitBy = this;
    v.flash = 1;
    const lag = KB.hitlag(dmg);
    v.hitlag = lag; this.hitlag = Math.min(lag, 6);
    Events.emit('hit', {
      attacker: this, victim: v, x: v.x, y: v.y + 0.9, damage: dmg, angle, kb, dir,
      effect: hb?.effect || 'blunt', hitlag: lag, move: this.moveId, throw: true,
    });
  }

  releaseGrab() {
    const v = this.grabbing;
    if (v) { v.grabbedBy = null; v.mash = 0; v.intangible = 12; v.setState(S.IDLE); }
    this.grabbing = null;
    this.grabHoldFrames = 0;
    this.setState(this.grounded ? S.IDLE : S.FALL);
  }

  landHit(other, hb, cp, world) {
    const d = hb.def;
    const chargeMul = 1 + (this.chargeGlow || 0) * ((this.move?.charge?.damageMul ?? 1.38) - 1);
    const stale = KB.staleMul(this.staleQueue, this.moveId);
    let damage = d.damage * chargeMul * stale;

    this._connected = true;
    this.staleQueue.unshift(this.moveId);
    if (this.staleQueue.length > CFG.kb.staleQueue) this.staleQueue.pop();

    // ---- clank: two grounded attacks of similar strength trade and both stop ----
    if (!this.move?.aerial && this.grounded && other.grounded &&
        other.state === S.ATTACK && other.move && !other.move.aerial) {
      const theirs = activeHitboxes(other, other.move, other.moveFrame);
      if (theirs.length) {
        const theirDmg = Math.max(...theirs.map((h) => h.def.damage));
        if (clanks(damage, theirDmg)) {
          const lag = KB.hitlag(Math.max(damage, theirDmg));
          this.hitlag = lag; other.hitlag = lag;
          this.move = null; other.move = null;
          this.setState(S.IDLE); other.setState(S.IDLE);
          Events.emit('clank', { a: this, b: other, x: cp.x, y: cp.y });
          return;
        }
      }
    }

    // ---- parry: shield pressed within the parry window absorbs the hit entirely ----
    if (other.shielding && other.grounded && other.shieldPress <= CFG.shield.parryWindow &&
        other.shieldPress > 0 && this.isInFrontOf(other)) {
      this.hitlag = CFG.shield.parryFreeze;
      other.hitlag = Math.round(CFG.shield.parryFreeze * 0.35);
      other.intangible = 6;
      other.setState(S.PARRY);
      Events.emit('parry', { defender: other, attacker: this, x: cp.x, y: cp.y });
      return;
    }

    // ---- shield ----
    if (other.shielding && other.grounded && this.isInFrontOf(other)) {
      other.shieldHealth -= damage * (d.shieldDmg ?? 1);
      const stun = KB.shieldstun(damage);
      other.hitstun = 0;
      other.setState(S.SHIELD_STUN); other.shieldStunFrames = stun; other.shielding = true;
      other.vx += KB.shieldPush(damage, false) * this.facing * 60 * DT;
      this.vx -= KB.shieldPush(damage, true) * this.facing * 60 * DT;
      const lag = KB.hitlag(damage);
      this.hitlag = lag; other.hitlag = lag;
      Events.emit('shieldHit', { attacker: this, victim: other, x: cp.x, y: cp.y, damage });
      if (other.shieldHealth <= 0) other.breakShield();
      return;
    }

    // ---- armor ----
    if (other.armorThreshold > 0 && damage < other.armorThreshold) {
      other.damage += damage;
      other.hitlag = KB.hitlag(damage);
      this.hitlag = other.hitlag;
      other.flash = 1;
      Events.emit('armorHit', { attacker: this, victim: other, x: cp.x, y: cp.y, damage });
      return;
    }

    // ---- normal hit ----
    const angle = KB.resolveAngle(d.angle, other.grounded, 0);
    const kbUnits = KB.knockback(damage, other.damage, other.weight, d.bkb ?? 20, (d.kbg ?? 100) * chargeMul, {
      crouchCancel: other.state === S.CROUCH,
    });
    other.damage = Math.min(999, other.damage + damage);

    const lag = KB.hitlag(damage, { charge: this.chargeGlow, electric: d.effect === 'electric' });
    this.hitlag = lag;
    other.hitlag = lag;
    other.flash = 1;
    this.chargeGlow = 0;

    const dir = d.reverse ? -this.facing : (cp.x < other.x ? 1 : -1) * (d.autoDir === false ? this.facing : 1);
    const finalDir = d.autoDir === false ? this.facing : (other.x >= this.x ? 1 : -1);

    other._pendingLaunch = {
      kb: kbUnits, angle, dir: finalDir, attacker: this, effect: d.effect, damage,
      tumble: KB.isTumble(kbUnits),
    };
    other.lastHitBy = this;
    other.comboCount = (other.hitstun > 0 ? other.comboCount + 1 : 1);
    other.setState(other.state === S.GRABBED ? S.HITSTUN : other.state); // keep; launch applied after hitlag

    Events.emit('hit', {
      attacker: this, victim: other, x: cp.x, y: cp.y,
      damage, angle, kb: kbUnits, dir: finalDir, effect: d.effect || 'blunt',
      hitlag: lag, move: this.moveId, crit: kbUnits > 140,
    });
  }

  isInFrontOf(other) {
    return Math.sign(this.x - other.x) === other.facing || Math.abs(this.x - other.x) < 0.2;
  }

  /** SDI during hitlag. */
  sdi(input) {
    if (!this._pendingLaunch) return;
    const m = Math.hypot(input.x, input.y);
    if (m > 0.7 && (Math.abs(input.x - input.px) > 0.5 || Math.abs(input.y - input.py) > 0.5)) {
      this.x += (input.x / m) * CFG.kb.sdiPerInput;
      this.y += (input.y / m) * CFG.kb.sdiPerInput;
    }
    this.diX = input.x; this.diY = input.y;
  }

  applyLaunch(input) {
    const p = this._pendingLaunch;
    this._pendingLaunch = null;
    if (!p) return;
    const ang = KB.applyDI(p.angle, p.dir, this.diX, this.diY);
    const v = KB.launchVelocity(p.kb, ang, p.dir);
    this.vx = v.x; this.vy = v.y;
    this.hitstun = KB.hitstun(p.kb);
    this.grounded = false;
    this.fastFalling = false;
    this.shielding = false;
    this.move = null;
    if (this.grabbedBy) { this.grabbedBy.grabbing = null; this.grabbedBy = null; }
    this.setState(p.tumble ? S.TUMBLE : S.HITSTUN);
    this.launchAngle = ang;
  }

  stepHitstun(input, world) {
    this.hitstun--;
    // knockback decays LINEARLY as a vector, then gravity is added on top (Smash-style)
    const s = Math.hypot(this.vx, this.vy);
    if (s > 0) {
      const ns = Math.max(0, s - CFG.kb.launchDecel * DT);
      this.vx *= ns / s; this.vy *= ns / s;
    }
    this.vy -= this.stats.gravity * CFG.kb.launchGravityMul * DT;
    if (this.vy < -this.stats.maxFall * 1.3) this.vy = -this.stats.maxFall * 1.3;
    this.integrate(world);
    if (this.hitstun <= 0) {
      this.comboCount = 0;
      if (this.grounded) this.setState(S.IDLE);
      else this.setState(this.state === S.TUMBLE ? S.TUMBLE : S.FALL);
      if (!this.grounded && this.state === S.TUMBLE) {
        // tumble is escapable with any input
        if (Math.abs(input.x) > 0.4 || input.peek('jump') || input.peek('attack')) this.setState(S.FALL);
      }
    }
  }

  stepKnockdown(input) {
    this.vx = applyFriction(this.vx, this.stats.groundFriction * 1.5, DT);
    if (this.stateFrame > 12) {
      if (input.peek('attack')) {
        input.consume('attack');
        this.intangible = 14;
        if (this.startMove('getupAttack')) return;
        this.setState(S.GETUP);
        return;
      }
      if (input.peek('jump') || Math.abs(input.x) > 0.6) {
        this.intangible = 12;
        this.setState(S.GETUP);
      }
    }
    if (this.stateFrame >= 46) this.setState(S.IDLE);
  }

  // ---------------------------------------------------------------- ledge
  catchLedge(L) {
    this.ledge = L;
    this.x = L.x + L.side * (this.w * 0.5 + 0.06);
    this.y = L.y - this.h * 0.86;
    this.vx = 0; this.vy = 0;
    this.jumpsUsed = 0; this.fastFalling = false;
    this.facing = -L.side;
    this.intangible = CFG.shield.ledgeInvuln;
    this.setState(S.LEDGE_CATCH);
    Events.emit('ledgeGrab', { fighter: this, x: L.x, y: L.y, side: L.side });
  }

  stepLedgeCatch() {
    this.vx = 0; this.vy = 0;
    if (this.stateFrame >= 6) this.setState(S.LEDGE_HANG);
  }

  stepLedgeHang(input, world) {
    this.vx = 0; this.vy = 0;
    const L = this.ledge;
    const away = -L.side;
    if (this.stateFrame < 2) return;
    if (input.peek('jump')) {
      input.consume('jump');
      this.releaseLedge(); this.vy = this.stats.jumpVel * 0.96; this.vx = -L.side * 2.2;
      this.setState(S.JUMP); Events.emit('jump', { fighter: this, x: this.x, y: this.y, kind: 'ledge' });
      return;
    }
    if (input.y > 0.6 || (Math.sign(input.x) === -L.side && Math.abs(input.x) > 0.6)) {
      this.releaseLedge();
      this.x = L.x - L.side * (this.w * 0.5 + 0.3); this.y = L.y;
      this.grounded = true; this.intangible = 14;
      this.setState(S.LAND); this.landLagFrames = 10;
      return;
    }
    if (input.peek('attack')) { input.consume('attack'); this.releaseLedge(); this.x = L.x - L.side * 0.6; this.y = L.y; this.grounded = true; this.startMove('ledgeAttack') || this.setState(S.IDLE); return; }
    if (input.peek('shield')) { input.consume('shield'); this.releaseLedge(); this.x = L.x - L.side * 1.4; this.y = L.y; this.grounded = true; this.intangible = 18; this.setState(S.ROLL); this.rollDir = -L.side; return; }
    if (input.y < -0.6 || (Math.sign(input.x) === L.side && Math.abs(input.x) > 0.6)) {
      this.releaseLedge(); this.setState(S.FALL); this.vy = -1;
      return;
    }
  }

  releaseLedge() { this.ledge = null; this.ledgeCooldown = 20; this.grounded = false; }

  // ---------------------------------------------------------------- grab
  stepGrabbed(input, world) {
    const g = this.grabbedBy;
    if (!g || g.state === S.DEAD) { this.grabbedBy = null; this.setState(S.IDLE); return; }
    this.x = g.x + g.facing * 0.85;
    this.y = g.y;
    this.vx = 0; this.vy = 0;
    this.grounded = g.grounded;
    // mash out
    if (input.pressed('attack') || input.pressed('jump') || input.pressed('special')) this.mash += CFG.grab.mashPerInput;
    this.grabTimer--;
    if (this.grabTimer <= 0 || this.mash > 40 + this.damage * 0.4) {
      g.grabbing = null; g.setState(S.IDLE);
      this.grabbedBy = null; this.mash = 0;
      this.setState(S.IDLE); this.intangible = 10;
    }
  }

  // ---------------------------------------------------------------- life cycle
  stepDead(world) {
    if (this.stocks <= 0) return;
    if (this.stateFrame++ > CFG.match.koFreeze) this.respawn(world);
  }

  kill(side, world) {
    this.stocks--;
    Events.emit('ko', {
      fighter: this, by: this.lastHitBy, x: this.x, y: this.y, side,
      speed: Math.hypot(this.vx, this.vy),
    });
    this.setState(S.DEAD);
    this.visible = false;
    this.stateFrame = 0;
    this.vx = 0; this.vy = 0;
    if (this.grabbing) { this.grabbing.grabbedBy = null; this.grabbing.setState(S.IDLE); this.grabbing = null; }
    if (this.grabbedBy) { this.grabbedBy.grabbing = null; this.grabbedBy = null; }
  }

  respawn(world) {
    const sp = world.stage.spawns[this.port % world.stage.spawns.length];
    this.x = sp.x; this.y = CFG.respawnHeight;
    this.vx = 0; this.vy = 0;
    this.damage = 0;
    this.hitstun = 0; this.hitlag = 0;
    this.jumpsUsed = 0;
    this.shieldHealth = CFG.shield.maxHealth;
    this.staleQueue.length = 0;
    this.visible = true;
    this.invuln = CFG.match.respawnInvuln;
    this.intangible = CFG.match.respawnInvuln;
    this.setState(S.RESPAWN);
    Events.emit('respawn', { fighter: this, x: this.x, y: this.y });
  }

  stepRespawn(input, world) {
    this.vy = 0; this.vx = 0;
    const t = this.stateFrame;
    if (t > 24 && (input.mag > 0.4 || input.peek('jump') || input.peek('attack'))) { this.dropIn(); return; }
    if (t >= CFG.match.respawnPlatformFrames) this.dropIn();
  }

  dropIn() { this.setState(S.FALL); this.invuln = 40; this.intangible = 40; }

  /** Advance the locomotion phase and fire a footstep as each foot plants. */
  stepLoco(delta) {
    const prev = this.locoPhase;
    this.locoPhase = (prev + delta) % 1;
    for (const mark of FOOT_MARKS) {
      const crossed = prev <= this.locoPhase
        ? (prev < mark && this.locoPhase >= mark)
        : (prev < mark || this.locoPhase >= mark);      // wrapped past 1.0
      if (crossed) { Events.emit('footstep', { fighter: this, x: this.x, y: this.y }); break; }
    }
  }

  // ---------------------------------------------------------------- pose plumbing
  updatePoseCommon() {
    this.squash += (1 - this.squash) * 0.16;
    const spd = Math.abs(this.vx);
    this.lean += ((this.grounded ? Math.max(-1, Math.min(1, this.vx / this.stats.runSpeed)) : this.vx / this.stats.airSpeed * 0.5) - this.lean) * 0.18;

    switch (this.state) {
      case S.IDLE: this.locoPhase = (this.locoPhase + DT * 0.45) % 1; this.setPose('idle', { norm: this.locoPhase, loop: true }); break;
      case S.WALK:
        this.stepLoco(DT * (0.55 + spd * 0.20));
        this.setPose('walk', { norm: this.locoPhase, loop: true }); break;
      case S.RUN:
        this.stepLoco(DT * (0.9 + spd * 0.13));
        this.setPose('run', { norm: this.locoPhase, loop: true }); break;
      case S.DASH: this.setPose('dash', { frame: this.stateFrame }); break;
      case S.BRAKE: this.setPose('brake', { frame: this.stateFrame }); break;
      case S.TURN: this.setPose('turn', { frame: this.stateFrame }); break;
      case S.CROUCH: case S.CROUCH_START: case S.CROUCH_END: this.setPose('crouch', { frame: this.stateFrame }); break;
      case S.JUMPSQUAT: this.setPose('jumpsquat', { frame: this.stateFrame }); break;
      case S.JUMP: this.setPose(this.jumpsUsed > 0 ? 'doubleJump' : 'jump', { frame: this.stateFrame, norm: this.stateFrame / 24 }); break;
      case S.FALL: this.setPose('fall', { norm: (this.locoPhase = (this.locoPhase + DT * 0.5) % 1), loop: true }); break;
      case S.LAND: case S.LAND_LAG: this.setPose('land', { frame: this.stateFrame }); break;
      case S.SHIELD: case S.SHIELD_STUN: this.setPose('shield', { frame: this.stateFrame }); break;
      case S.SHIELD_BREAK: this.setPose('shieldBreak', { frame: this.stateFrame }); break;
      case S.ROLL: this.setPose('roll', { frame: this.stateFrame, norm: this.stateFrame / CFG.shield.rollFrames }); break;
      case S.SPOTDODGE: this.setPose('spotdodge', { frame: this.stateFrame }); break;
      case S.AIRDODGE: this.setPose('airdodge', { frame: this.stateFrame }); break;
      case S.HELPLESS: this.setPose('helpless', { norm: (this.locoPhase = (this.locoPhase + DT * 0.7) % 1), loop: true }); break;
      case S.HITSTUN: this.setPose('hitstun', { frame: this.stateFrame }); break;
      case S.TUMBLE: this.setPose('tumble', { norm: (this.locoPhase = (this.locoPhase + DT * 1.1) % 1), loop: true }); break;
      case S.KNOCKDOWN: this.setPose('knockdown', { frame: this.stateFrame }); break;
      case S.GETUP: this.setPose('getup', { frame: this.stateFrame }); break;
      case S.LEDGE_HANG: case S.LEDGE_CATCH: this.setPose('ledgeHang', { frame: this.stateFrame }); break;
      case S.GRABBED: this.setPose('grabbed', { frame: this.stateFrame }); break;
      case S.GRABBING: case S.GRAB_HOLD: this.setPose('grabHold', { frame: this.stateFrame }); break;
      case S.RESPAWN: this.setPose('idle', { norm: (this.locoPhase = (this.locoPhase + DT * 0.4) % 1), loop: true }); break;
      case S.TAUNT: this.setPose('taunt', { frame: this.stateFrame }); break;
      case S.VICTORY: this.setPose('victory', { frame: this.stateFrame, loop: true, norm: (this.locoPhase = (this.locoPhase + DT * 0.4) % 1) }); break;
      default: break; // ATTACK/SPECIAL/SMASH_CHARGE set their own pose
    }
    if (this.state === S.SMASH_CHARGE) this.setPose((this.move?.anim || this.moveId) + 'Charge', { frame: this.stateFrame, norm: this.chargeGlow });
  }

  /** Shield stun tick. */
  stepShieldStun(input, world) {
    this.shielding = true;
    this.vx = applyFriction(this.vx, this.stats.groundFriction * 3, DT);
    this.integrate(world);
    if (this.stateFrame >= (this.shieldStunFrames ?? 4)) this.setState(input.down.shield ? S.SHIELD : S.IDLE);
  }
}

export default Fighter;
