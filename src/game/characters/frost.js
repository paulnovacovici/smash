// ---------------------------------------------------------------------------------------------
// FROST — "The Long Winter"
//
// ARCHETYPE   Zoner / space control. The patient one. Ice element.
//
// GAMEPLAN    Build a wall out of the stage. Glacial Shard (nspecial) forces a reaction from
//             three quarters of the stage away; Rimewave (sspecial) takes the floor away from
//             anyone who tries to walk in under it; ftilt / fsmash are long, disjointed lance
//             pokes that beat every approach that isn't airborne. Frost never wants to be the
//             one moving. She wins the neutral by making the opponent commit, then charges the
//             next shard while they walk back to centre stage.
//
// STRENGTHS   Best projectile game in the cast (chargeable, storable, and it FREEZES on hit).
//             Enormous disjoint on ftilt/fsmash/bair. Floaty with high air speed, so she lives
//             a long time horizontally and edgeguards better than anyone: dair spikes, bair
//             covers the whole ledge, Rimewave denies the low recovery, and the shard can be
//             thrown from a full screen away with no risk. Aegis of Rime eats zoning wars.
//
// WEAKNESS    Terrible up close. Every ground normal starts on frame 6+ except jab, her
//             out-of-shield game is dreadful (jumpsquat 5, usmash 13f), she is light (85) and
//             floaty, so she dies off the TOP absurdly early — a fresh usmash kills her around
//             90%. Her recovery is a fixed-length blink with a vulnerable startup AND a
//             vulnerable landing, so a patient edgeguarder can simply wait at the spot. Long
//             recoveries on every special mean one whiffed Rimewave is a free smash attack.
//             The matchup axis she loses: anyone who can get in and stay in (rushdown).
//
// KILL CONFIRMS
//   1. dthrow (5.5%, low angle-80 knockback, bkb 48 / kbg 38) -> fair. True from roughly
//      45%-95% depending on DI; fair is the kill move at the top of that window near a ledge.
//   2. Glacial Shard -> fsmash. The shard adds 6-12 frames of freeze on top of hitlag; at
//      point blank near the ledge that is enough for the 17f Shatterlance to connect. This is
//      the reason her fsmash is allowed to be that slow.
//   3. bthrow at 150%+ near the ledge, and uair off the top platform above 130%.
// ---------------------------------------------------------------------------------------------

import { Events } from '../../core/Events.js';
import { Projectile } from '../Projectile.js';
import { bodyHurtbox, overlaps } from '../../physics/Hit.js';

// ---------------------------------------------------------------------------------------------
// tuning knobs (exported so tools/balance and the CPU agent can read them)
// ---------------------------------------------------------------------------------------------
export const FROST_TUNING = {
  shardHoldFrame: 12,      // nspecial loops on this frame while special is held
  shardFireFrame: 13,      // the frame the shard actually leaves the hand
  shardMaxCharge: 54,      // frames of charge for a full-power shard
  shardAutoCharge: 20,     // charge used when no InputState is available (CPU / legacy onFrame)
  shardFreezeMin: 6,       // extra victim freeze frames at 0 charge
  shardFreezeMax: 12,      // ... and at full charge
  shardSlowMul: 0.58,      // documented victim speed debuff (see `needs` in the report)
  shardSlowFrames: 60,
  blinkFrame: 15,          // uspecial teleport frame
  blinkDistance: 7.6,      // units — clears 6u out / 4u below the ledge with room to spare
  reflectWindow: [8, 30],  // dspecial frames that reflect
  waveSpeed: 8.6,
};

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

// move lengths that the special logic needs to reference from inside onFrame
const NSPECIAL_TOTAL = 46;

// ---------------------------------------------------------------------------------------------
// pure helpers
// ---------------------------------------------------------------------------------------------

/** True when an axis-aligned fighter box at (x,y) would be inside solid stage geometry. */
function solidBlocked(col, x, y, hw, h) {
  const boxes = col?.boxes;
  if (!boxes) return false;
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i];
    if (x + hw <= b.x1 || x - hw >= b.x2) continue;
    if (y >= b.yTop || y + h <= b.yBot) continue;
    return true;
  }
  return false;
}

/**
 * March from the fighter's position toward (tx,ty) in fixed steps, stopping at the last
 * position that is not inside solid geometry. Deterministic, allocation-free.
 */
function blinkTo(f, tx, ty, col) {
  const hw = f.w * 0.5;
  const steps = 16;
  const x0 = f.x, y0 = f.y;
  let bx = x0, by = y0;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const nx = x0 + (tx - x0) * t;
    const ny = y0 + (ty - y0) * t;
    if (solidBlocked(col, nx, ny, hw, f.h)) break;
    bx = nx; by = ny;
  }
  f.x = bx; f.y = by;
}

// ---------------------------------------------------------------------------------------------
// nspecial — Glacial Shard
// ---------------------------------------------------------------------------------------------

/**
 * The shard's per-frame brain.
 *  - Shields: the engine's shield branch never records a hitList entry, so a projectile with
 *    destroyOnHit=false would re-hit a shield every frame. We flip destroyOnHit on the frame we
 *    are actually overlapping a shield, which makes the engine consume it correctly.
 *  - Victims: we need one frame of life AFTER contact so we can apply the freeze, so the shard
 *    survives the hit and then expires itself here on the following frame.
 */
function shardStep(p, world) {
  if (p.hitList.size > 0) {
    if (!p._frostDone) {
      p._frostDone = true;
      const fs = world?.fighters;
      if (fs) {
        for (let i = 0; i < fs.length; i++) {
          const f = fs[i];
          if (!p.hitList.has(f.id)) continue;
          // FREEZE: extend the victim's hitlag. The shard's owner takes no hitlag from a
          // projectile, so this is pure frame advantage — that is the whole point of the move.
          f.hitlag += p.freezeFrames;
          // Documented (optional) movement debuff — harmless if the engine ignores it.
          f.slowT = p.slowFrames;
          f.slowMul = p.slowMul;
          Events.emit('freeze', {
            victim: f, by: p.owner, x: f.x, y: f.y + 0.9,
            frames: p.freezeFrames, slowT: p.slowFrames, slowMul: p.slowMul,
          });
        }
      }
    }
    p.life = p.age;             // expire this frame, before any further hit test
    return;
  }

  const fs = world?.fighters;
  if (!fs) return;
  const hb = { x: p.x, y: p.y, px: p.prevX, py: p.prevY, r: p.r };
  for (let i = 0; i < fs.length; i++) {
    const f = fs[i];
    if (f === p.owner || !f.shielding || !f.grounded) continue;
    if (f.intangible > 0 || f.invuln > 0) continue;
    if (overlaps(hb, bodyHurtbox(f))) { p.destroyOnHit = true; return; }
  }
}

function makeShard(f, charge01) {
  const dir = f.facing;
  const t = clamp(charge01, 0, 1);
  const T = FROST_TUNING;
  return new Projectile({
    x: f.x + dir * 0.78,
    y: f.y + 1.06,
    vx: dir * (12.4 + t * 6.8),
    vy: 0,
    gravity: 0,
    life: Math.round(80 + t * 28),
    r: 0.23 + t * 0.13,
    owner: f,
    damage: 5.2 + t * 6.1,
    angle: 361,
    bkb: 14 + t * 8,
    kbg: 42 + t * 26,
    effect: 'ice',
    kind: 'iceShard',
    reflectable: true,
    destroyOnHit: false,          // flipped to true on shield contact by shardStep
    hitsShield: true,
    spin: dir * (4.5 + t * 4),
    groundStop: true,
    charge: t,                    // read by vfx for size/brightness
    freezeFrames: Math.round(T.shardFreezeMin + t * (T.shardFreezeMax - T.shardFreezeMin)),
    slowMul: T.shardSlowMul,
    slowFrames: T.shardSlowFrames,
    onStep: shardStep,
  });
}

// ---------------------------------------------------------------------------------------------
// sspecial — Rimewave
// ---------------------------------------------------------------------------------------------

/** Hugs the floor, dies at the edge. Cast in the air it falls first, then crawls. */
function waveStep(p, world) {
  const stage = world?.stage;
  if (!stage?.groundAt) return;

  if (p.phase === 'drop') {
    const g = stage.groundAt(p.x, p.y + 0.1);
    if (isFinite(g) && p.y - 0.30 <= g + 0.04) {
      p.y = g + 0.30;
      p.vy = 0;
      p.gravity = 0;
      p.baseY = g;
      p.phase = 'run';
      p.vx = Math.sign(p.vx || 1) * FROST_TUNING.waveSpeed;
      Events.emit('frostWaveLand', { p, x: p.x, y: g });
    }
    return;
  }

  const g = stage.groundAt(p.x, p.baseY + 0.5);
  if (!isFinite(g)) { p.life = p.age; return; }   // ran off the edge — the wave dies there
  p.baseY = g;
  p.y = g + 0.30;
}

function makeWave(f) {
  const dir = f.facing;
  const airborne = !f.grounded;
  return new Projectile({
    x: f.x + dir * 0.7,
    y: f.y + 0.32,
    vx: dir * (airborne ? FROST_TUNING.waveSpeed * 0.55 : FROST_TUNING.waveSpeed),
    vy: airborne ? -2.5 : 0,
    gravity: airborne ? 30 : 0,
    life: 84,
    r: 0.44,
    owner: f,
    damage: 8.5,
    angle: 72,
    bkb: 26,
    kbg: 54,
    effect: 'ice',
    kind: 'frostWave',
    reflectable: true,
    destroyOnHit: true,
    hitsShield: true,
    phase: airborne ? 'drop' : 'run',
    baseY: f.y,
    onStep: waveStep,
  });
}

// ---------------------------------------------------------------------------------------------
// the character
// ---------------------------------------------------------------------------------------------
const frost = {
  id: 'frost',
  name: 'Frost',
  title: 'The Long Winter',
  archetype: 'zoner',

  // ---------------------------------------------------------------------- balance
  stats: {
    width: 0.56, height: 1.78, weight: 85,
    gravity: 37, maxFall: 14.4, fastFallMul: 1.62,
    walkSpeed: 4.05, dashSpeed: 8.4, runSpeed: 7.2, airSpeed: 6.3, airAccel: 31,
    airFriction: 1.0, groundFriction: 22,
    jumpVel: 15.0, shortHopMul: 0.66, doubleJumpVel: 14.6, jumps: 2,
    dashFrames: 12, jumpsquat: 5, landLag: 4,
  },

  // ---------------------------------------------------------------------- art direction
  design: {
    silhouette: 'tall',
    // Value ladder is deliberate: near-white robe (V .96) over a near-black navy underlayer
    // (V .16) with a mid violet accent (V .60). Readable as a 30px black shape because the
    // cape flares wide and low while the body stays narrow and vertical.
    palette: {
      primary: '#e8f6ff',     // glacier white-cyan — robe + cape lining
      secondary: '#111a3d',   // deep navy — underrobe, boots, cape outer
      accent: '#a463f2',      // violet — sigils, cape trim, shard cores
      skin: '#c4d4e8',        // pale frostbitten porcelain
      emissive: '#7fe8ff',    // mask slit, eyes, shoulder shards, staff head
      metal: '#6d80b8',       // frosted blued steel
    },
    proportions: {
      headScale: 0.92, armLen: 1.10, legLen: 1.14, shoulderW: 0.88, torsoDepth: 0.84,
    },
    features: {
      hair: 'long',           // waist-length, drifts with velocity
      cape: true,             // THE readable feature: long, wide, split tail
      scarf: false,
      armor: 'light',         // shoulder guards only — she is cloth, not plate
      horns: false,
      glowMarks: true,
      mask: true,             // faceplate with a single glowing horizontal slit
      hood: true,
      shards: {               // floating crystal shards orbiting the shoulders
        count: 6, radius: 0.34, offsetY: 1.42, spin: 0.55, size: 0.11,
      },
      hover: 0.04,            // feet float ~4cm above the ground in idle
      frostAura: true,        // slow falling motes; vfx may read this
    },
    weapon: {
      kind: 'staff', bone: 'handR', length: 1.52, float: true,
      head: 'shard', headSize: 0.26, emissive: '#7fe8ff', shaft: '#6d80b8',
    },
    trailColor: '#9fe8ff',
    voice: { pitch: 1.14, timbre: 'airy' },
  },

  // ---------------------------------------------------------------------- moveset
  moves: {

    // ============================ jabs ============================
    jab1: {
      name: 'Frost Jab', total: 20, iasa: 15, grounded: true,
      arc: { from: 10, to: -25, radius: 0.8 },
      cancel: { into: 'jab2', from: 4, to: 18 },
      hitboxes: [{
        frames: [3, 4], x: 0.74, y: 1.04, r: 0.34,
        damage: 2.4, angle: 361, bkb: 14, kbg: 20,
        effect: 'ice', sfx: 'light', shieldDmg: 0.9, id: 'jab1',
      }],
    },

    jab2: {
      name: 'Frost Jab 2', total: 20, iasa: 15, grounded: true,
      arc: { from: -20, to: 15, radius: 0.82 },
      cancel: { into: 'jab3', from: 4, to: 18 },
      hitboxes: [{
        frames: [3, 4], x: 0.80, y: 1.08, r: 0.34,
        damage: 2.4, angle: 361, bkb: 14, kbg: 20,
        effect: 'ice', sfx: 'light', shieldDmg: 0.9, id: 'jab2',
      }],
    },

    jab3: {
      name: 'Hoarfrost Burst', total: 30, iasa: 25, grounded: true,
      arc: { from: -35, to: 45, radius: 0.95 },
      momentum: [{ frame: 5, vx: 1.1, mode: 'add' }],
      hitboxes: [{
        frames: [6, 8], x: 1.02, y: 1.00, r: 0.48,
        damage: 5.0, angle: 55, bkb: 42, kbg: 44,
        effect: 'ice', sfx: 'freeze', shieldDmg: 1.0, id: 'jab3',
      }],
    },

    // ============================ tilts ============================
    ftilt: {
      // Her bread-and-butter poke: enormous reach, slow enough to be reactable, does not kill
      // before ~150% even at the ledge.
      name: 'Rime Lance', total: 36, iasa: 30, grounded: true,
      arc: { from: 20, to: -8, radius: 1.6 },
      momentum: [{ frame: 7, vx: 0.9, mode: 'add' }],
      hitboxes: [
        {
          frames: [8, 11], x: 1.66, y: 1.02, r: 0.44,
          damage: 10, angle: 361, bkb: 20, kbg: 80,
          effect: 'ice', sfx: 'slash', shieldDmg: 1.0, id: 'ftilt',
        },
        { // shaft hit — same group, weaker, only matters when the tip missed
          frames: [8, 11], x: 0.95, y: 1.02, r: 0.36,
          damage: 7, angle: 361, bkb: 16, kbg: 62,
          effect: 'ice', sfx: 'mid', shieldDmg: 1.0, id: 'ftilt',
        },
      ],
    },

    utilt: {
      name: 'Aurora Sweep', total: 34, iasa: 28, grounded: true,
      arc: { from: -50, to: 150, radius: 1.1 },
      hitboxes: [{
        frames: [7, 10], x: 0.22, y: 1.88, r: 0.64,
        damage: 8, angle: 95, bkb: 24, kbg: 76,
        effect: 'ice', sfx: 'slash', shieldDmg: 0.95, id: 'utilt',
      }],
    },

    dtilt: {
      // The designated poke — her only genuinely low-commitment ground button.
      name: 'Glacier Sweep', total: 28, iasa: 22, grounded: true,
      arc: { from: 0, to: -30, radius: 1.3 },
      hitboxes: [{
        frames: [6, 8], x: 1.38, y: 0.28, r: 0.36,
        damage: 6.5, angle: 18, bkb: 16, kbg: 52,
        effect: 'ice', sfx: 'light', shieldDmg: 0.85, id: 'dtilt',
      }],
    },

    dashAttack: {
      name: 'Whiteout', total: 40, iasa: 34, grounded: true, slide: true,
      arc: { from: 60, to: -20, radius: 1.0 },
      momentum: [
        { frame: 1, vx: 9.4, mode: 'set' },
        { frame: 14, vx: 2.0, mode: 'set' },
      ],
      hitboxes: [
        {
          frames: [10, 12], x: 1.05, y: 0.90, r: 0.58,
          damage: 11, angle: 60, bkb: 40, kbg: 60,
          effect: 'ice', sfx: 'mid', shieldDmg: 1.0, id: 'dashAttack',
        },
        { // late, weak
          frames: [13, 16], x: 0.95, y: 0.85, r: 0.52,
          damage: 7, angle: 55, bkb: 34, kbg: 44,
          effect: 'ice', sfx: 'light', shieldDmg: 1.0, id: 'dashAttack',
        },
      ],
    },

    // ============================ smashes ============================
    fsmash: {
      // Shatterlance. 17f startup with absurd reach. This is the shard-trap punish.
      name: 'Shatterlance', total: 60, iasa: 54, grounded: true,
      charge: { maxFrames: 60, damageMul: 1.42 },
      arc: { from: 25, to: -5, radius: 2.0 },
      momentum: [{ frame: 16, vx: 1.7, mode: 'add' }],
      hitboxes: [
        {
          frames: [17, 19], x: 1.98, y: 1.06, r: 0.54,
          damage: 17, angle: 40, bkb: 26, kbg: 96,
          effect: 'ice', sfx: 'heavy', shieldDmg: 1.15, id: 'fsmash',
        },
        { // inner shaft — same group, sourspot
          frames: [17, 19], x: 1.12, y: 1.06, r: 0.42,
          damage: 12, angle: 45, bkb: 22, kbg: 76,
          effect: 'ice', sfx: 'mid', shieldDmg: 1.0, id: 'fsmash',
        },
      ],
    },

    usmash: {
      name: 'Cryo Pillar', total: 52, iasa: 46, grounded: true,
      charge: { maxFrames: 60, damageMul: 1.38 },
      arc: { from: -20, to: 190, radius: 1.2 },
      hitboxes: [
        {
          frames: [13, 16], x: 0.10, y: 1.98, r: 0.72,
          damage: 16, angle: 88, bkb: 30, kbg: 100,
          effect: 'ice', sfx: 'heavy', shieldDmg: 1.1, id: 'usmash',
        },
        { // the pillar's tip lingers a moment longer — same group, weaker
          frames: [17, 19], x: 0.10, y: 2.42, r: 0.58,
          damage: 11, angle: 90, bkb: 26, kbg: 84,
          effect: 'ice', sfx: 'mid', shieldDmg: 1.0, id: 'usmash',
        },
      ],
    },

    dsmash: {
      // Low angle both sides — the zoner's "get off me, and now you are offstage" button.
      name: 'Permafrost', total: 54, iasa: 47, grounded: true,
      charge: { maxFrames: 55, damageMul: 1.36 },
      arc: { from: -10, to: 200, radius: 1.5 },
      hitboxes: [
        {
          frames: [12, 14], x: 1.52, y: 0.30, r: 0.50,
          damage: 15, angle: 28, bkb: 24, kbg: 94,
          effect: 'ice', sfx: 'heavy', shieldDmg: 1.1, id: 'dsmash',
        },
        {
          frames: [18, 20], x: -1.52, y: 0.30, r: 0.50,
          damage: 13, angle: 28, bkb: 24, kbg: 90,
          effect: 'ice', sfx: 'heavy', shieldDmg: 1.05, id: 'dsmash',
        },
      ],
    },

    // ============================ aerials ============================
    nair: {
      // Her only true multi-hit: an expanding ring of frost, then the collapse.
      name: 'Frost Nova', total: 44, iasa: 38, aerial: true,
      landingLag: 9, autoCancel: [4, 36], driftMul: 0.9,
      arc: { from: 0, to: 360, radius: 0.9 },
      hitboxes: [
        {
          frames: [6, 8], x: 0, y: 1.02, r: 0.88,
          damage: 7, angle: 361, bkb: 12, kbg: 48,
          effect: 'ice', sfx: 'freeze', shieldDmg: 0.9, id: 'nairRing',
        },
        {
          frames: [16, 19], x: 0, y: 1.02, r: 1.02,
          damage: 4, angle: 45, bkb: 32, kbg: 46,
          effect: 'ice', sfx: 'light', shieldDmg: 0.9, id: 'nairCollapse',
        },
      ],
    },

    fair: {
      // The dthrow confirm and her mid-percent air kill.
      name: 'Icicle Cross', total: 46, iasa: 40, aerial: true,
      landingLag: 14, autoCancel: [5, 40], driftMul: 0.85,
      arc: { from: 60, to: -40, radius: 1.3 },
      hitboxes: [
        {
          frames: [9, 12], x: 1.28, y: 1.16, r: 0.50,
          damage: 12, angle: 42, bkb: 22, kbg: 104,
          effect: 'ice', sfx: 'slash', shieldDmg: 1.0, id: 'fair',
        },
        { // late
          frames: [13, 16], x: 1.10, y: 0.95, r: 0.44,
          damage: 7, angle: 45, bkb: 18, kbg: 62,
          effect: 'ice', sfx: 'mid', shieldDmg: 1.0, id: 'fair',
        },
      ],
    },

    bair: {
      // Cape sweep. Biggest single disjoint she owns; the ledge-trap kill.
      name: 'Cape of Winter', total: 42, iasa: 36, aerial: true,
      landingLag: 12, autoCancel: [4, 34], driftMul: 0.9,
      arc: { from: -160, to: -20, radius: 1.4 },
      hitboxes: [{
        frames: [8, 11], x: -1.38, y: 1.10, r: 0.50,
        damage: 13, angle: 361, bkb: 24, kbg: 90,
        effect: 'ice', sfx: 'slash', shieldDmg: 1.0, id: 'bair',
      }],
    },

    uair: {
      name: 'Halo of Sleet', total: 40, iasa: 34, aerial: true,
      landingLag: 10, autoCancel: [4, 32], driftMul: 1.0,
      arc: { from: 20, to: 160, radius: 1.1 },
      hitboxes: [{
        frames: [7, 10], x: 0.16, y: 2.02, r: 0.66,
        damage: 10, angle: 88, bkb: 18, kbg: 106,
        effect: 'ice', sfx: 'slash', shieldDmg: 0.95, id: 'uair',
      }],
    },

    dair: {
      // THE spike. Only aerial in 270-290. Sweet frames 12-14, then a weak pop-up.
      name: 'Stalactite', total: 50, iasa: 44, aerial: true,
      landingLag: 18, autoCancel: [5, 44], driftMul: 0.7, gravityMul: 1.15,
      arc: { from: 100, to: 260, radius: 1.0 },
      hitboxes: [
        {
          frames: [12, 14], x: 0.28, y: -0.04, r: 0.44,
          damage: 13, angle: 280, bkb: 16, kbg: 76,
          effect: 'ice', sfx: 'heavy', shieldDmg: 1.1, id: 'dair',
        },
        { // late — sends them up instead, no spike
          frames: [15, 19], x: 0.30, y: 0.06, r: 0.50,
          damage: 7, angle: 50, bkb: 30, kbg: 50,
          effect: 'ice', sfx: 'mid', shieldDmg: 1.0, id: 'dair',
        },
      ],
    },

    // ============================ specials ============================
    nspecial: {
      // Chargeable + storable ice shard. Holds on frame 12 while `special` is down; shield
      // cancels and BANKS the charge for the next one. On hit it freezes the victim for
      // 6-12 extra frames on top of hitlag — that is the shard->fsmash trap.
      name: 'Glacial Shard', total: NSPECIAL_TOTAL, iasa: 40, special: true,
      driftMul: 0.75, gravityMul: 0.9,
      arc: { from: -20, to: 20, radius: 0.9 },
      onStart(f) {
        const m = f.mem;
        m.frostCharge = m.frostStored || 0;
        m.frostStored = 0;
        m.frostFired = false;
        f.chargeGlow = m.frostCharge / FROST_TUNING.shardMaxCharge;
        if (m.frostCharge > 0) Events.emit('chargeStart', { fighter: f, move: 'nspecial' });
      },
      onFrame(f, frame, world, input) {
        const T = FROST_TUNING;
        const m = f.mem;
        if (frame === 0) {
          if (m.frostCharge === undefined) m.frostCharge = 0;
          m.frostFired = false;
        }

        if (frame === T.shardHoldFrame && !m.frostFired) {
          const charge = m.frostCharge || 0;
          // Shield cancels the charge and stores it.
          if (input?.down?.shield && charge > 0) {
            m.frostStored = charge;
            m.frostCharge = 0;
            f.chargeGlow = 0;
            Events.emit('chargeRelease', { fighter: f, move: 'nspecial', t: 0, stored: true });
            f.moveFrame = NSPECIAL_TOTAL - 1;                 // bail out of the move this frame
            return;
          }
          const held = input?.down
            ? !!input.down.special
            : charge < T.shardAutoCharge;                     // deterministic fallback
          if (held && charge < T.shardMaxCharge) {
            m.frostCharge = charge + 1;
            f.chargeGlow = m.frostCharge / T.shardMaxCharge;
            Events.emit('chargeTick', { fighter: f, move: 'nspecial', t: f.chargeGlow });
            f.moveFrame = T.shardHoldFrame - 1;               // loop on the hold frame
            if (!f.grounded) f.vy *= 0.86;                    // she hangs while charging
            return;
          }
        }

        if (frame === T.shardFireFrame && !m.frostFired) {
          m.frostFired = true;
          const t = clamp((m.frostCharge || 0) / T.shardMaxCharge, 0, 1);
          m.frostCharge = 0;
          Events.emit('chargeRelease', { fighter: f, move: 'nspecial', t });
          world?.spawnProjectile?.(makeShard(f, t));
          f.chargeGlow = 0;
          if (!f.grounded) { f.vx -= f.facing * (0.9 + t * 1.6); f.vy += 0.5 + t * 0.8; }
        }
      },
    },

    sspecial: {
      // A wave of ice that crawls along the floor and dies at the ledge. Pure floor control:
      // it cannot be jumped over and hit at the same time, and it punishes ledge get-ups.
      name: 'Rimewave', total: 46, iasa: 40, special: true,
      driftMul: 0.55, gravityMul: 0.75,
      arc: { from: 40, to: -70, radius: 1.1 },
      momentum: [{ frame: 16, vx: -1.4, mode: 'add' }],
      onFrame(f, frame) {
        // Aerial cast stalls her briefly — a real (small) recovery mixup, not a free stall:
        // the move's 46 frames mean she cannot use it twice on the way back.
        if (!f.grounded && frame >= 8 && frame <= 18) f.vy *= 0.62;
      },
      projectiles: [{ frame: 16, make: (f) => makeWave(f) }],
      hitboxes: [{ // the staff slam itself, point blank only
        frames: [15, 17], x: 0.85, y: 0.30, r: 0.40,
        damage: 6, angle: 76, bkb: 26, kbg: 44,
        effect: 'ice', sfx: 'freeze', shieldDmg: 0.9, id: 'sspecialSlam',
      }],
    },

    uspecial: {
      // Blink. 15 frames of vulnerable wind-up, 3 frames intangible during the warp, then a
      // long vulnerable materialise + helpless. Distance is fixed, so it is readable.
      name: 'Blink of the Long Winter', total: 40, special: true, helpless: true,
      invuln: [15, 17], gravityOff: [10, 26], driftMul: 0.4,
      arc: { from: 0, to: 0, radius: 0.6 },
      onStart(f) { f.mem.frostBlinked = false; },
      onFrame(f, frame, world, input) {
        const T = FROST_TUNING;
        if (frame < T.blinkFrame) {
          f.vx *= 0.80; f.vy *= 0.80;                     // gather
          return;
        }
        if (frame === T.blinkFrame && !f.mem.frostBlinked) {
          f.mem.frostBlinked = true;
          let dx, dy;
          if (input && (Math.abs(input.x) > 0.3 || Math.abs(input.y) > 0.3)) {
            dx = input.x; dy = input.y;
          } else {
            dx = f.x > 0 ? -1 : 1; dy = 0.9;              // auto: up and back toward the stage
          }
          const mag = Math.hypot(dx, dy) || 1;
          dx /= mag; dy /= mag;
          if (Math.abs(dx) > 0.3) f.facing = Math.sign(dx);
          blinkTo(f, f.x + dx * T.blinkDistance, f.y + dy * T.blinkDistance, world?.col);
          f.vx = dx * 2.2;
          f.vy = clamp(dy * 2.0, -3, 2.0);                // <= 2.2 so the ledge still snaps
          f.grounded = false;
          f.fastFalling = false;
          Events.emit('blink', { fighter: f, x: f.x, y: f.y, dx, dy });
          return;
        }
        if (frame > T.blinkFrame && frame < 26) { f.vx *= 0.90; f.vy *= 0.90; }
      },
    },

    dspecial: {
      // Aegis of Rime. A wall of ice: reflects projectiles for 23 frames and pops opponents
      // up at point blank. Terrible on shield, no armour — it loses to anyone who just grabs.
      name: 'Aegis of Rime', total: 46, iasa: 40, special: true,
      driftMul: 0.5, gravityMul: 0.55,
      arc: { from: -10, to: 10, radius: 1.0 },
      onFrame(f, frame, world) {
        const W = FROST_TUNING.reflectWindow;
        if (frame < W[0] || frame > W[1]) return;
        const list = world?.projectiles;
        if (!list) return;
        const cx = f.x + f.facing * 0.80;
        const cy = f.y + 1.00;
        for (let i = 0; i < list.length; i++) {
          const p = list[i];
          if (!p || p.dead || p.owner === f || p.reflectable === false) continue;
          if (Math.abs(p.x - cx) > 1.05 || Math.abs(p.y - cy) > 1.20) continue;
          if ((p.x - f.x) * f.facing < -0.25) continue;    // must be on the wall's side
          p.reflect?.(f);                                  // Projectile.reflect emits 'reflect'
        }
      },
      hitboxes: [{
        frames: [9, 12], x: 0.88, y: 0.98, r: 0.72,
        damage: 7, angle: 95, bkb: 46, kbg: 40,
        effect: 'ice', sfx: 'freeze', shieldDmg: 0.8, id: 'dspecial',
      }],
    },

    // ============================ grabs & throws ============================
    grab: {
      name: 'Rime Grasp', total: 34, grounded: true, grab: true,
      hitboxes: [{
        frames: [7, 9], x: 0.98, y: 1.00, r: 0.42,
        damage: 0, angle: 0, bkb: 0, kbg: 0, effect: 'ice', sfx: 'light', id: 'grab',
      }],
    },

    dashGrab: {
      name: 'Rime Grasp (dash)', total: 42, grounded: true, grab: true, slide: true,
      momentum: [
        { frame: 1, vx: 8.0, mode: 'set' },
        { frame: 12, vx: 0, mode: 'set' },
      ],
      hitboxes: [{
        frames: [9, 11], x: 1.16, y: 1.00, r: 0.46,
        damage: 0, angle: 0, bkb: 0, kbg: 0, effect: 'ice', sfx: 'light', id: 'dashGrab',
      }],
    },

    pummel: {
      name: 'Frostbite', total: 16,
      hitboxes: [{
        frames: [5, 5], x: 0.85, y: 1.00, r: 0.30,
        damage: 1.8, angle: 90, bkb: 0, kbg: 0,
        effect: 'ice', sfx: 'freeze', id: 'pummel',
      }],
    },

    fthrow: {
      name: 'Glacier Shove', total: 30,
      hitboxes: [{
        frames: [12, 12], x: 0.9, y: 1.0, r: 0.4,
        damage: 8, angle: 45, bkb: 60, kbg: 52,
        effect: 'ice', sfx: 'mid', id: 'fthrow',
      }],
    },

    bthrow: {
      // The kill throw — 150%+ near the ledge.
      name: 'Winter Cast', total: 36,
      hitboxes: [{
        frames: [15, 15], x: -0.9, y: 1.0, r: 0.4,
        damage: 10, angle: 44, bkb: 64, kbg: 88,
        effect: 'ice', sfx: 'heavy', id: 'bthrow',
      }],
    },

    uthrow: {
      name: 'Updraft', total: 32,
      hitboxes: [{
        frames: [13, 13], x: 0.2, y: 1.4, r: 0.4,
        damage: 7, angle: 88, bkb: 58, kbg: 64,
        effect: 'ice', sfx: 'mid', id: 'uthrow',
      }],
    },

    dthrow: {
      // Deliberately low knockback: this is the fair confirm at 45-95%.
      name: 'Permafrost Slam', total: 30,
      hitboxes: [{
        frames: [12, 12], x: 0.6, y: 0.3, r: 0.4,
        damage: 5.5, angle: 80, bkb: 48, kbg: 38,
        effect: 'ice', sfx: 'mid', id: 'dthrow',
      }],
    },

    // ============================ misc ============================
    ledgeAttack: {
      name: 'Ledge Frost', total: 46, invuln: [0, 18],
      arc: { from: 30, to: -30, radius: 1.0 },
      momentum: [{ frame: 17, vx: 2.2, mode: 'set' }],
      hitboxes: [{
        frames: [19, 22], x: 1.02, y: 0.56, r: 0.54,
        damage: 8, angle: 48, bkb: 62, kbg: 38,
        effect: 'ice', sfx: 'mid', id: 'ledgeAttack',
      }],
    },

    getupAttack: {
      name: 'Rising Rime', total: 42, invuln: [0, 17],
      arc: { from: -40, to: 220, radius: 1.1 },
      hitboxes: [
        {
          frames: [18, 20], x: 1.16, y: 0.50, r: 0.54,
          damage: 7, angle: 60, bkb: 58, kbg: 40,
          effect: 'ice', sfx: 'mid', id: 'getupAttack',
        },
        {
          frames: [21, 23], x: -1.16, y: 0.50, r: 0.54,
          damage: 7, angle: 60, bkb: 58, kbg: 40,
          effect: 'ice', sfx: 'mid', id: 'getupAttack',
        },
      ],
    },
  },
};

export default frost;
