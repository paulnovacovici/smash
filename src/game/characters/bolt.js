// =================================================================================================
// BOLT — "Ten Thousand Volts"
//
// DESIGN INTENT
//   Archetype ...... Technical / mobility glass-cannon. The tiny, twitchy, movement-defined seat.
//   Gameplan ....... Never be where the hitbox is. Bolt wins neutral by simply being faster than
//                    the answer: 3-frame jumpsquat, three jumps, the highest air speed and air
//                    acceleration in the cast, and a spark projectile that forces a reaction so he
//                    can close in behind it. Every touch is a conversion — nair/dthrow/uthrow all
//                    flow into the uair ladder, and the ladder is how he takes stocks. Offstage he
//                    is the best character in the game: his recovery covers ~9 units, so he can
//                    chase you to the blast zone and still come home.
//   Strengths ...... Best neutral movement, best recovery, best combo game, hardest to hit
//                    (hurtbox 1.42 tall / 0.52 wide — the smallest silhouette in the cast).
//                    Frame-2 jab, frame-3 nair, frame-4 uair: he is never out of options.
//   Weakness ....... He is made of glass and he hits like it. 79 weight is still far and away the
//                    lightest in the cast (ember 90 / frost 85 / titan 128) — a stray fsmash ends
//                    him at ~105% where it takes titan to ~137% — and NOTHING he throws out kills
//                    early. His damage per hit is the lowest in the cast on every fast button he
//                    owns (2% jab, 7% nair, 7% uair, 6-7% tilts), and his kill options are precise
//                    and situational: an offstage bair snipe or the uair ladder off a grab. Every
//                    raw hitbox he owns is short (nothing reaches past ~1.05u), so a disciplined
//                    opponent with a bigger button and a shield beats his approach and then only
//                    has to touch him twice.
//   Kill confirms .. THE kill route is grab -> dthrow -> uair (verified a true combo at every
//                    percent, so it closes the stock the moment uair's kill percent is reached:
//                    ~128% on bolt, ~146% ember, ~142% frost, ~176% titan). uthrow -> uair is the
//                    same confirm with a tighter window (true up to ~140% on ember, ~120% on
//                    another bolt) and more height, for use under a platform. uair also reconnects
//                    into itself at low percent — the low bkb is deliberate — but the ladder
//                    fizzles once launch speed outruns his jump, so the grab is the reliable route.
//                    Offstage, bair snipes at ~97% at the ledge and dair is a true spike, but he
//                    has to commit offstage to land either.
//
//   TUNING NOTE .... The committal half of his kit (dair 11%, fair 10.4%, the three combo throws)
//                    was raised toward the cast band in the balance pass: those are the moves that
//                    cost him real frames and real stage position, and they were paying 25-40%
//                    under everyone else's equivalents. Every fast poke — jab, nair, uair, bair,
//                    all three tilts, all three smashes, all four specials — is untouched, so the
//                    "lowest damage per hit" identity still holds on everything he throws out in
//                    neutral. Do not raise those.
//
// UNITS: 1 unit ~= 1 metre, all frame data at 60fps, hitbox x is facing-relative.
// This file is SIMULATION: no three.js, no DOM, no Math.random.
// =================================================================================================

import { Events } from '../../core/Events.js';
import { Projectile } from '../Projectile.js';

// Cosmetic-only sim -> view cue. The sim never depends on a listener existing.
// Payload: { fighter, char:'bolt', kind, power, x, y, dir, color }
function spark(f, kind, ox = 0, oy = 0.8, power = 1, color = '#ffe14d') {
  Events.emit('charFx', {
    fighter: f, char: 'bolt', kind, power,
    x: f.x + ox * f.facing, y: f.y + oy,
    dir: f.facing, color,
  });
}

// Normalise a 2D vector with a safe fallback. Pure, allocation-free (writes into `out`).
function norm2(x, y, out, fbx = 0, fby = 1) {
  const m = Math.hypot(x, y);
  if (m < 1e-4) { out.x = fbx; out.y = fby; return out; }
  out.x = x / m; out.y = y / m;
  return out;
}
// Module-scope scratch — the sim is single-threaded and these are consumed immediately,
// so this costs zero per-frame allocation.
const _v = { x: 0, y: 1 };

const bolt = {
  id: 'bolt',
  name: 'Bolt',
  title: 'Ten Thousand Volts',
  archetype: 'technical',

  // -----------------------------------------------------------------------------------------
  // BALANCE — the lightest, smallest, twitchiest body in the cast. Low-ish gravity plus enormous
  // air acceleration means he can reverse a commitment mid-air that nobody else can; the 79
  // weight means one clean read still ends him (generic fsmash at ~105%, usmash at ~89%).
  // 79 not 74: at 74 he lost the free-for-all outright — most deaths in the cast and dead last on
  // average placement over 600 measured matches. 79 is still 6 lighter than the next-lightest.
  // -----------------------------------------------------------------------------------------
  stats: {
    width: 0.52, height: 1.42, weight: 79,
    gravity: 39, maxFall: 16.2, fastFallMul: 1.72,
    walkSpeed: 5.1, dashSpeed: 10.0, runSpeed: 8.9, airSpeed: 6.7, airAccel: 46,
    airFriction: 1.05, groundFriction: 24,
    jumpVel: 14.6, shortHopMul: 0.56, doubleJumpVel: 13.4, jumps: 3,
    dashFrames: 10, jumpsquat: 3, landLag: 3,
  },

  // -----------------------------------------------------------------------------------------
  // ART DIRECTION — reads at 30px as: a tiny wedge-shaped body under an oversized head, two long
  // swept-back ear blades, and a hard-angled LIGHTNING TAIL kicked up behind him at 40 degrees.
  // The tail is the read; nothing else in the cast has a straight-edged zigzag in its silhouette.
  // Value structure is four-tier on purpose: near-white belly / hot yellow shell / mid magenta
  // accent / near-black indigo underlayer. Circuit marks glow cyan-white so the electric hits
  // read as a different hue from the body and never wash out against it.
  // -----------------------------------------------------------------------------------------
  design: {
    silhouette: 'small',
    palette: {
      primary: '#ffd21e',      // electric yellow shell — the read at distance
      secondary: '#191243',    // deep indigo underlayer / limbs, huge value drop from primary
      accent: '#ff2fa0',       // magenta ear tips, tail edge, circuit nodes
      skin: '#f8f3e0',         // near-white chest & muzzle fur, the brightest value
      emissive: '#a8f2ff',     // cyan-white arc glow on the circuit marks
      metal: '#5b4fb0',        // indigo-steel collar ring, low chroma so magenta stays the accent
      hair: '#241a55',         // dark crest between the ears
      eye: '#22e7ff',
    },
    proportions: {
      headScale: 1.30,   // oversized head over a tiny body — instantly reads as the small one
      armLen: 0.86,
      legLen: 0.80,      // stubby legs, low hips: crouched, coiled, ready-to-bolt stance
      shoulderW: 0.80,
      torsoDepth: 0.78,  // thin, whippy body so the tail dominates the shape
    },
    features: {
      hair: 'crest',
      cape: false,
      scarf: false,
      armor: 'none',
      horns: false,
      glowMarks: true,
      // hints — rigs that don't implement them must ignore them gracefully
      ears: 'blade',         // two long swept ear blades, magenta-tipped
      earLength: 1.65,
      earSweep: -28,         // degrees, raked backwards
      tail: 'lightning',     // hard zigzag, the readable feature
      tailLength: 1.55,
      tailAngle: 42,         // kicked up behind him
      tailSegments: 4,
      whiskers: true,
      circuitPattern: 'trace',
      antennae: 2,
    },
    weapon: null,
    trailColor: '#ffe14d',
    voice: { pitch: 1.42, timbre: 'bright' },
  },

  // -----------------------------------------------------------------------------------------
  // MOVESET
  // -----------------------------------------------------------------------------------------
  moves: {

    // ---------------------------------------------------------------- jab string (2f — fastest)
    jab1: {
      name: 'Static Prick', anim: 'jab1',
      total: 14, iasa: 9, grounded: true,
      arc: { from: -8, to: 20, radius: 0.52 },
      cancel: { into: 'jab2', from: 3, to: 14, requiresHit: false },
      frictionMul: 1.5,
      hitboxes: [{
        frames: [2, 3], x: 0.60, y: 0.92, r: 0.26,
        damage: 2.0, angle: 361, bkb: 12, kbg: 20,
        effect: 'electric', shieldDmg: 0.85, sfx: 'zap', id: 'jab1',
      }],
    },

    jab2: {
      name: 'Arc Flick', anim: 'jab2',
      total: 14, iasa: 10, grounded: true,
      arc: { from: 24, to: -10, radius: 0.52 },
      cancel: { into: 'jab3', from: 3, to: 14, requiresHit: false },
      frictionMul: 1.5,
      hitboxes: [{
        frames: [2, 3], x: 0.62, y: 0.88, r: 0.26,
        damage: 1.8, angle: 361, bkb: 12, kbg: 18,
        effect: 'electric', shieldDmg: 0.85, sfx: 'zap', id: 'jab2',
      }],
    },

    jab3: {
      name: 'Thunder Snap', anim: 'jab3',
      total: 27, iasa: 22, grounded: true,
      arc: { from: -24, to: 46, radius: 0.80 },
      frictionMul: 1.0,
      momentum: [{ frame: 2, vx: 2.2, mode: 'set' }],
      onStart(f) { spark(f, 'jabFinish', 0.7, 0.9, 0.6); },
      hitboxes: [{
        frames: [4, 6], x: 0.80, y: 0.84, r: 0.36,
        damage: 4.0, angle: 48, bkb: 40, kbg: 46,
        effect: 'electric', shieldDmg: 0.95, sfx: 'zap', id: 'jab3',
      }],
    },

    // ---------------------------------------------------------------- tilts
    // Tail whip: his one move with real reach, and it is exactly one tail-tip wide.
    ftilt: {
      name: 'Tail Lash', anim: 'ftilt',
      total: 26, iasa: 22, grounded: true,
      arc: { from: -18, to: 34, radius: 0.98 },
      frictionMul: 1.15,
      momentum: [{ frame: 4, vx: 1.4, mode: 'set' }],
      hitboxes: [
        {
          frames: [5, 7], x: 1.02, y: 0.80, r: 0.30,
          damage: 7.0, angle: 361, bkb: 22, kbg: 80,
          effect: 'electric', shieldDmg: 1.0, sfx: 'zap', id: 'ftilt',
        },
        {
          frames: [5, 7], x: 0.66, y: 0.82, r: 0.28,
          damage: 5.5, angle: 361, bkb: 18, kbg: 60,
          effect: 'electric', shieldDmg: 0.9, sfx: 'light', id: 'ftilt',
        },
      ],
    },

    // The juggle starter. Deliberately low kbg so it re-catches into itself and into uair.
    utilt: {
      name: 'Coil Flick', anim: 'utilt',
      total: 24, iasa: 19, grounded: true,
      arc: { from: 20, to: 160, radius: 0.80 },
      frictionMul: 1.25,
      hitboxes: [{
        frames: [5, 7], x: 0.12, y: 1.36, r: 0.44,
        damage: 6.0, angle: 100, bkb: 16, kbg: 62,
        effect: 'electric', shieldDmg: 0.9, sfx: 'zap', id: 'utilt',
      }],
    },

    // DESIGNATED POKE — exactly -2 on shield. 5% and it never, ever kills: that is the price.
    dtilt: {
      name: 'Spark Sweep', anim: 'dtilt',
      total: 20, iasa: 13, grounded: true,
      arc: { from: -6, to: 12, radius: 0.78 },
      frictionMul: 0.85,
      momentum: [{ frame: 3, vx: 2.6, mode: 'set' }],
      hitboxes: [{
        frames: [5, 7], x: 0.80, y: 0.20, r: 0.28,
        damage: 6.0, angle: 361, bkb: 12, kbg: 30,
        effect: 'electric', shieldDmg: 0.8, sfx: 'light', id: 'dtilt',
      }],
    },

    // ---------------------------------------------------------------- dash attack
    dashAttack: {
      name: 'Voltage Slide', anim: 'dashAttack',
      total: 34, iasa: 30, grounded: true,
      arc: { from: -18, to: 24, radius: 0.86 },
      frictionMul: 0.38,
      momentum: [
        { frame: 1, vx: 12.6, mode: 'set' },
        { frame: 10, vx: 4.6, mode: 'set' },
      ],
      onStart(f) { spark(f, 'slide', 0.2, 0.28, 0.9); },
      hitboxes: [
        {
          frames: [7, 9], x: 0.72, y: 0.56, r: 0.40,
          damage: 8.0, angle: 50, bkb: 38, kbg: 58,
          effect: 'electric', shieldDmg: 1.0, sfx: 'zap', id: 'dashAttack',
        },
        {
          frames: [10, 16], x: 0.66, y: 0.50, r: 0.34,
          damage: 5.0, angle: 361, bkb: 22, kbg: 40,
          effect: 'electric', shieldDmg: 0.85, sfx: 'light', id: 'dashAttack',
        },
      ],
    },

    // ---------------------------------------------------------------- smashes
    // Bolt's smashes are the latest-killing in the cast and the shortest-ranged. They exist so he
    // CAN close a stock off a hard read — not so he can fish.
    fsmash: {
      name: 'Thunderclap Palm', anim: 'fsmash',
      total: 46, iasa: 42, grounded: true,
      charge: { maxFrames: 52, damageMul: 1.32 },
      arc: { from: -30, to: 22, radius: 0.95 },
      frictionMul: 1.0,
      momentum: [{ frame: 11, vx: 2.0, mode: 'set' }],
      onStart(f) { spark(f, 'smashWind', 0.4, 0.9, 0.8, '#a8f2ff'); },
      onFrame(f, frame) { if (frame === 13) spark(f, 'thunderclap', 0.95, 0.86, 1.5); },
      hitboxes: [
        {
          frames: [13, 15], x: 0.94, y: 0.86, r: 0.40,
          damage: 15.0, angle: 38, bkb: 26, kbg: 104,
          effect: 'electric', shieldDmg: 1.2, sfx: 'heavy', id: 'fsmash',
        },
        {
          frames: [13, 15], x: 0.58, y: 0.88, r: 0.34,
          damage: 12.5, angle: 42, bkb: 24, kbg: 92,
          effect: 'electric', shieldDmg: 1.1, sfx: 'zap', id: 'fsmash',
        },
      ],
    },

    usmash: {
      name: 'Tesla Column', anim: 'usmash',
      total: 42, iasa: 38, grounded: true,
      charge: { maxFrames: 52, damageMul: 1.32 },
      arc: { from: -20, to: 155, radius: 0.85 },
      frictionMul: 1.35,
      onFrame(f, frame) { if (frame === 11) spark(f, 'column', 0.1, 1.5, 1.5, '#a8f2ff'); },
      hitboxes: [
        {
          frames: [11, 12], x: 0.16, y: 1.20, r: 0.42,
          damage: 15.5, angle: 88, bkb: 26, kbg: 102,
          effect: 'electric', shieldDmg: 1.15, sfx: 'heavy', id: 'usmash',
        },
        {
          frames: [13, 16], x: 0.12, y: 1.76, r: 0.44,
          damage: 12.0, angle: 90, bkb: 24, kbg: 92,
          effect: 'electric', shieldDmg: 1.05, sfx: 'zap', id: 'usmash',
        },
      ],
    },

    dsmash: {
      name: 'Ground Fault', anim: 'dsmash',
      total: 44, iasa: 40, grounded: true,
      charge: { maxFrames: 52, damageMul: 1.32 },
      arc: { from: 195, to: -15, radius: 0.9 },
      frictionMul: 1.25,
      onFrame(f, frame) {
        if (frame === 12) spark(f, 'fault', 0.9, 0.18, 1.1);
        if (frame === 16) spark(f, 'fault', -0.9, 0.18, 1.1);
      },
      hitboxes: [
        // front, then behind — one shared id so a single victim can only eat one side
        {
          frames: [12, 14], x: 0.92, y: 0.22, r: 0.38,
          damage: 14.0, angle: 30, bkb: 22, kbg: 104,
          effect: 'electric', shieldDmg: 1.1, sfx: 'heavy', id: 'dsmash',
        },
        {
          frames: [16, 18], x: -0.92, y: 0.22, r: 0.38,
          damage: 13.0, angle: 30, bkb: 22, kbg: 100,
          effect: 'electric', shieldDmg: 1.05, sfx: 'heavy', id: 'dsmash',
        },
      ],
    },

    // ---------------------------------------------------------------- aerials
    // Frame 3, huge active window, tiny landing lag: the glue of every Bolt combo.
    nair: {
      name: 'Spark Spin', anim: 'nair',
      total: 34, iasa: 30, aerial: true,
      landingLag: 6, autoCancel: [2, 27],
      driftMul: 0.95,
      arc: { from: 0, to: 360, radius: 0.7 },
      hitboxes: [
        {
          frames: [3, 5], x: 0.10, y: 0.78, r: 0.58,
          damage: 7.0, angle: 361, bkb: 12, kbg: 62,
          effect: 'electric', shieldDmg: 0.9, sfx: 'zap', id: 'nair',
        },
        {
          frames: [6, 18], x: 0.08, y: 0.78, r: 0.48,
          damage: 3.5, angle: 361, bkb: 10, kbg: 40,
          effect: 'electric', shieldDmg: 0.7, sfx: 'light', id: 'nair',
        },
      ],
    },

    // Multi-hit drill. Four distinct id groups so the engine lets every hit land on one victim.
    fair: {
      name: 'Drill Arc', anim: 'fair',
      total: 38, iasa: 34, aerial: true,
      landingLag: 9, autoCancel: [3, 31],
      driftMul: 0.95,
      arc: { from: 40, to: -20, radius: 0.9 },
      onFrame(f, frame) { if (frame === 14) spark(f, 'drillFinish', 0.85, 0.86, 1.1); },
      hitboxes: [
        {
          frames: [5, 6], x: 0.76, y: 0.86, r: 0.34,
          damage: 1.8, angle: 100, bkb: 10, kbg: 14,
          effect: 'electric', shieldDmg: 0.5, sfx: 'light', id: 'drill1',
        },
        {
          frames: [8, 9], x: 0.78, y: 0.86, r: 0.34,
          damage: 1.8, angle: 100, bkb: 10, kbg: 14,
          effect: 'electric', shieldDmg: 0.5, sfx: 'light', id: 'drill2',
        },
        {
          frames: [11, 12], x: 0.80, y: 0.86, r: 0.34,
          damage: 1.8, angle: 100, bkb: 10, kbg: 14,
          effect: 'electric', shieldDmg: 0.5, sfx: 'light', id: 'drill3',
        },
        {
          frames: [14, 16], x: 0.86, y: 0.84, r: 0.36,
          damage: 5.0, angle: 45, bkb: 22, kbg: 84,
          effect: 'electric', shieldDmg: 0.8, sfx: 'zap', id: 'drillFinish',
        },
      ],
    },

    // THE kill move. A tiny, precisely-spaced heel that only kills if he meets you offstage.
    bair: {
      name: 'Voltheel', anim: 'bair',
      total: 34, iasa: 30, aerial: true,
      landingLag: 10, autoCancel: [3, 29],
      driftMul: 0.9,
      arc: { from: 195, to: 148, radius: 0.9 },
      onFrame(f, frame) { if (frame === 6) spark(f, 'voltheel', -0.85, 0.86, 1.3); },
      hitboxes: [
        {
          frames: [6, 8], x: -0.86, y: 0.86, r: 0.34,
          damage: 11.5, angle: 40, bkb: 22, kbg: 136,
          effect: 'electric', shieldDmg: 1.05, sfx: 'heavy', id: 'bair',
        },
        {
          frames: [9, 14], x: -0.80, y: 0.84, r: 0.30,
          damage: 6.0, angle: 40, bkb: 14, kbg: 55,
          effect: 'electric', shieldDmg: 0.85, sfx: 'zap', id: 'bair',
        },
      ],
    },

    // The ladder. Low bkb on purpose: it reconnects into itself all the way up to kill percent.
    uair: {
      name: 'Static Loop', anim: 'uair',
      total: 28, iasa: 24, aerial: true,
      landingLag: 7, autoCancel: [3, 23],
      driftMul: 1.0,
      arc: { from: 35, to: 145, radius: 0.8 },
      onFrame(f, frame) { if (frame === 4) spark(f, 'loop', 0.05, 1.55, 1.0, '#a8f2ff'); },
      hitboxes: [{
        frames: [4, 7], x: 0.05, y: 1.52, r: 0.46,
        damage: 7.0, angle: 85, bkb: 16, kbg: 165,
        effect: 'electric', shieldDmg: 0.95, sfx: 'zap', id: 'uair',
      }],
    },

    // THE spike — Bolt's only one. He has to go offstage for it, and offstage is where he lives.
    dair: {
      name: 'Dive Bolt', anim: 'dair',
      total: 38, iasa: 34, aerial: true,
      landingLag: 12, autoCancel: [4, 33],
      driftMul: 0.72, gravityMul: 1.25,
      arc: { from: 110, to: 255, radius: 0.8 },
      onFrame(f, frame) { if (frame === 8) spark(f, 'diveBolt', 0.15, 0.2, 1.4); },
      hitboxes: [
        {
          frames: [8, 10], x: 0.14, y: 0.24, r: 0.40,
          damage: 11.0, angle: 280, bkb: 20, kbg: 84,
          effect: 'electric', shieldDmg: 1.1, sfx: 'heavy', id: 'dair',
        },
        {
          frames: [11, 16], x: 0.16, y: 0.32, r: 0.32,
          damage: 5.0, angle: 361, bkb: 14, kbg: 46,
          effect: 'electric', shieldDmg: 0.85, sfx: 'zap', id: 'dair',
        },
      ],
    },

    // ---------------------------------------------------------------- specials
    // Neutral B — Spark Shot. Small, fast, cheap. It does almost nothing on its own; its job is
    // to buy the frame of reaction Bolt needs to be standing next to you.
    nspecial: {
      name: 'Spark Shot', anim: 'nspecial', special: true,
      total: 32, iasa: 26,
      frictionMul: 1.2, driftMul: 0.85, gravityMul: 0.85,
      arc: { from: -6, to: 12, radius: 0.7 },
      onStart(f) { spark(f, 'shotCharge', 0.5, 0.9, 0.5, '#a8f2ff'); },
      onFrame(f, frame) { if (frame === 6) spark(f, 'shotMuzzle', 0.7, 0.9, 1.0); },
      momentum: [{ frame: 6, vx: -0.9, mode: 'add' }],
      projectiles: [{
        frame: 6,
        make(f) {
          return new Projectile({
            x: f.x + f.facing * 0.66, y: f.y + 0.90,
            vx: f.facing * 15.2, vy: 0, gravity: 0,
            life: 36, r: 0.20,
            owner: f, damage: 3.5, angle: 361, bkb: 10, kbg: 30,
            effect: 'electric', kind: 'sparkBolt',
            reflectable: true, destroyOnHit: true, hitsShield: true,
            groundStop: false,
            // deterministic crackle: the spark jitters along its axis and thins as it burns out
            onStep(p) {
              p.vy = Math.sin(p.age * 0.9) * 1.6;
              p.r = 0.20 - (p.age / p.life) * 0.06;
            },
          });
        },
      }],
    },

    // Side B — Arc Dash. A short electric dash whose ANGLE is inherited from Bolt's momentum at
    // the instant of input (rising -> up-forward, fast-falling -> down-forward, otherwise level).
    // Safe-ish on shield on the ground (-6). If the airborne version whiffs into the floor it
    // eats a stumble: the move rewinds its own recovery, costing ~7 extra frames.
    sspecial: {
      name: 'Arc Dash', anim: 'sspecial', special: true,
      total: 36, iasa: 27,
      frictionMul: 0.4, driftMul: 0.3, gravityMul: 0.72,
      gravityOff: [8, 17],
      arc: { from: -12, to: 12, radius: 0.85 },
      onStart(f) {
        f._connected = false;
        f.mem.boltArcAir = f.grounded ? 0 : 1;
        f.mem.boltArcTilt = f.grounded ? 0 : (f.vy > 2.5 ? 1 : (f.vy < -6 ? -1 : 0));
        f.mem.boltArcLag = 0;
        spark(f, 'arcWind', 0.1, 0.8, 0.7, '#a8f2ff');
      },
      onFrame(f, frame) {
        if (frame === 8) {
          // the momentum key already set the level burst; re-aim it from the captured tilt
          const t = f.mem.boltArcTilt;
          if (t > 0) { f.vx = f.facing * 10.4; f.vy = 11.6; }
          else if (t < 0) { f.vx = f.facing * 11.4; f.vy = -9.4; }
          spark(f, 'arcDash', 0.3, 0.8, 1.4);
        }
        // whiffed the airborne version into the ground -> stumble (rewind into extra recovery)
        if (f.mem.boltArcAir && !f.mem.boltArcLag && f.grounded && frame > 10) {
          f.mem.boltArcLag = 1;
          f.vx *= 0.25;
          if (f.moveFrame > 20) f.moveFrame = 20;   // hitboxes end on 16, so nothing re-fires
          spark(f, 'arcStumble', 0.1, 0.2, 0.8);
        }
      },
      momentum: [
        { frame: 7, vx: 0, vy: 0, mode: 'set' },
        { frame: 8, vx: 13.4, vy: 0, mode: 'set' },
        { frame: 17, vx: 3.2, mode: 'set' },
      ],
      hitboxes: [
        {
          frames: [10, 12], x: 0.34, y: 0.80, r: 0.46,
          damage: 8.0, angle: 45, bkb: 24, kbg: 64,
          effect: 'electric', shieldDmg: 1.0, autoDir: false, sfx: 'zap', id: 'arc',
        },
        {
          frames: [13, 16], x: 0.30, y: 0.78, r: 0.40,
          damage: 5.0, angle: 50, bkb: 18, kbg: 46,
          effect: 'electric', shieldDmg: 0.85, autoDir: false, sfx: 'light', id: 'arc',
        },
      ],
    },

    // Up B — Zip Strike. TWO legs. Leg 1 flies along the direction Bolt was already travelling
    // (falling straight down still launches him upward — the vertical component is clamped so the
    // move is never useless); leg 2 is a second, steeper burst whose direction is fixed at the
    // move's start. Combined travel is ~8.8u, comfortably the best recovery in the cast.
    uspecial: {
      name: 'Zip Strike', anim: 'uspecial', special: true,
      total: 46, helpless: true,
      driftMul: 0.55, frictionMul: 0.5,
      gravityOff: [4, 31], gravityMul: 0.7,
      arc: { from: -30, to: 140, radius: 0.9 },
      onStart(f) {
        f.jumpsUsed = f.stats.jumps;
        f.fastFalling = false;
        // ---- leg 1: inherit current travel direction, clamped so it always gains height ----
        // The nudge toward Bolt's facing scales with how fast he was already travelling, so a
        // standing up-B is nearly vertical while a recovery from a real fall carries horizontally.
        const bias = 0.32 * Math.min(1, Math.hypot(f.vx, f.vy) / 6);
        norm2(f.vx, f.vy, _v, 0, 1);
        // never let leg 1 point below 0.52 up: falling straight down must still zip upward
        norm2(_v.x + f.facing * bias, Math.max(_v.y, 0.52), _v, 0, 1);
        const ax = _v.x, ay = _v.y;
        f.mem.boltZip1x = ax; f.mem.boltZip1y = ay;
        // ---- leg 2: fixed second burst, steeper and biased toward Bolt's facing ----
        norm2(ax * 0.45 + f.facing * 0.85, ay * 0.30 + 0.85, _v, 0, 1);
        f.mem.boltZip2x = _v.x; f.mem.boltZip2y = _v.y;
        spark(f, 'zipCharge', 0, 0.7, 0.8, '#a8f2ff');
      },
      onFrame(f, frame) {
        if (frame === 5) {
          const s = 24.0;
          f.vx = f.mem.boltZip1x * s; f.vy = f.mem.boltZip1y * s;
          f.grounded = false;
          spark(f, 'zip1', 0, 0.7, 1.6, '#a8f2ff');
        }
        if (frame === 18) { f.vx *= 0.18; f.vy *= 0.18; spark(f, 'zipTurn', 0, 0.7, 0.7); }
        if (frame === 20) {
          const s = 20.5;
          f.vx = f.mem.boltZip2x * s; f.vy = f.mem.boltZip2y * s;
          spark(f, 'zip2', 0, 0.7, 1.5, '#a8f2ff');
        }
        if (frame === 31) { f.vx *= 0.35; f.vy = Math.min(f.vy, 2.0); }
      },
      momentum: [{ frame: 4, vx: 0, vy: 0, mode: 'set', airborne: true }],
      hitboxes: [
        // the pop at ignition — the only part of the move worth landing on purpose
        {
          frames: [4, 6], x: 0.10, y: 0.96, r: 0.44,
          damage: 4.0, angle: 90, bkb: 26, kbg: 44,
          effect: 'electric', shieldDmg: 0.9, sfx: 'zap', id: 'zipPop',
        },
        // travelling body — distinct id groups so a fixed multi-hit engine drags the victim along
        {
          frames: [7, 10], x: 0.05, y: 0.72, r: 0.38,
          damage: 1.6, angle: 95, bkb: 10, kbg: 16,
          effect: 'electric', shieldDmg: 0.4, sfx: 'light', id: 'zipA',
        },
        {
          frames: [12, 16], x: 0.05, y: 0.72, r: 0.38,
          damage: 1.6, angle: 95, bkb: 10, kbg: 16,
          effect: 'electric', shieldDmg: 0.4, sfx: 'light', id: 'zipB',
        },
        {
          frames: [20, 23], x: 0.05, y: 0.74, r: 0.40,
          damage: 3.5, angle: 78, bkb: 42, kbg: 66,
          effect: 'electric', shieldDmg: 0.7, sfx: 'zap', id: 'zipC',
        },
      ],
    },

    // Down B — Ground Pulse. Both sides at once, 6-frame startup, tiny commitment. This is how
    // Bolt escapes being cornered; it does not kill and it does not lead anywhere.
    dspecial: {
      name: 'Ground Pulse', anim: 'dspecial', special: true,
      total: 32, iasa: 27,
      frictionMul: 2.4, driftMul: 0.25, gravityMul: 0.45,
      arc: { from: 0, to: 360, radius: 1.0 },
      onStart(f) { f.vx *= 0.25; spark(f, 'pulseCoil', 0, 0.5, 0.7, '#a8f2ff'); },
      onFrame(f, frame) {
        // a small airborne stall only — on the ground the pulse must never pop him off the floor
        if (frame === 1 && !f.grounded && f.vy < 1.2) f.vy = 1.2;
        if (frame === 6) spark(f, 'pulse', 0, 0.14, 1.6);
      },
      hitboxes: [
        {
          frames: [6, 9], x: 0.86, y: 0.24, r: 0.62,
          damage: 6.0, angle: 55, bkb: 34, kbg: 52,
          effect: 'electric', shieldDmg: 1.15, autoDir: false, sfx: 'zap', id: 'pulse',
        },
        {
          frames: [6, 9], x: -0.86, y: 0.24, r: 0.62,
          damage: 6.0, angle: 55, bkb: 34, kbg: 52,
          effect: 'electric', shieldDmg: 1.15, autoDir: false, sfx: 'zap', id: 'pulse',
        },
      ],
    },

    // ---------------------------------------------------------------- grab game
    grab: {
      name: 'Static Cling', anim: 'grab', grounded: true, grab: true,
      total: 32, frictionMul: 1.6,
      hitboxes: [{
        frames: [6, 8], x: 0.70, y: 0.84, r: 0.30,
        damage: 0, angle: 0, bkb: 0, kbg: 0,
        effect: 'electric', sfx: 'light', id: 'grab',
      }],
    },

    dashGrab: {
      name: 'Running Cling', anim: 'grab', grounded: true, grab: true,
      total: 42, frictionMul: 0.45,
      momentum: [{ frame: 1, vx: 9.0, mode: 'set' }, { frame: 10, vx: 2.0, mode: 'set' }],
      hitboxes: [{
        frames: [8, 11], x: 0.76, y: 0.84, r: 0.32,
        damage: 0, angle: 0, bkb: 0, kbg: 0,
        effect: 'electric', sfx: 'light', id: 'grab',
      }],
    },

    pummel: {
      name: 'Shock Grip', anim: 'pummel',
      total: 12,
      hitboxes: [{
        frames: [4, 4], x: 0.70, y: 0.80, r: 0.26,
        damage: 1.4, angle: 90, bkb: 0, kbg: 0,
        effect: 'electric', sfx: 'zap', id: 'pummel',
      }],
    },

    fthrow: {
      name: 'Static Toss', anim: 'fthrow',
      total: 30,
      hitboxes: [{
        frames: [11, 11], x: 0.74, y: 0.84, r: 0.30,
        damage: 7.0, angle: 45, bkb: 54, kbg: 52,
        effect: 'electric', sfx: 'zap', id: 'fthrow',
      }],
    },

    // the kill throw — near the ledge it closes stocks; centre stage it is a ~175% panic button
    bthrow: {
      name: 'Slingshot Arc', anim: 'bthrow',
      total: 36,
      onFrame(f, frame) { if (frame === 14) spark(f, 'slingshot', -0.6, 0.8, 1.3); },
      hitboxes: [{
        frames: [14, 14], x: -0.74, y: 0.80, r: 0.30,
        damage: 9.0, angle: 42, bkb: 76, kbg: 100,
        effect: 'electric', sfx: 'heavy', id: 'bthrow',
      }],
    },

    // the confirm throw — flat growth so uair connects out of it well past 100%
    uthrow: {
      name: 'Updrive', anim: 'uthrow',
      total: 29,
      onFrame(f, frame) { if (frame === 10) spark(f, 'updrive', 0, 1.2, 1.1, '#a8f2ff'); },
      hitboxes: [{
        frames: [10, 10], x: 0.10, y: 1.14, r: 0.32,
        damage: 6.5, angle: 88, bkb: 52, kbg: 44,
        effect: 'electric', sfx: 'zap', id: 'uthrow',
      }],
    },

    // the combo throw — low, forward, almost no stun growth: nair/fair/utilt all connect
    dthrow: {
      name: 'Circuit Slam', anim: 'dthrow',
      total: 32,
      hitboxes: [{
        frames: [12, 12], x: 0.55, y: 0.22, r: 0.32,
        damage: 6.0, angle: 78, bkb: 40, kbg: 38,
        effect: 'electric', sfx: 'mid', id: 'dthrow',
      }],
    },

    // ---------------------------------------------------------------- getups
    ledgeAttack: {
      name: 'Ledge Arc', anim: 'ledgeAttack', grounded: true,
      total: 52, invuln: [0, 18], frictionMul: 1.2,
      momentum: [{ frame: 17, vx: 3.2, mode: 'set' }],
      hitboxes: [{
        frames: [19, 22], x: 0.76, y: 0.52, r: 0.42,
        damage: 7.0, angle: 48, bkb: 34, kbg: 48,
        effect: 'electric', shieldDmg: 1.0, sfx: 'zap', id: 'ledgeAttack',
      }],
    },

    getupAttack: {
      name: 'Static Discharge', anim: 'getupAttack', grounded: true,
      total: 46, invuln: [0, 20], frictionMul: 1.4,
      hitboxes: [
        {
          frames: [15, 18], x: 0.80, y: 0.40, r: 0.42,
          damage: 6.0, angle: 45, bkb: 38, kbg: 44,
          effect: 'electric', shieldDmg: 1.0, sfx: 'zap', id: 'getupAttack',
        },
        {
          frames: [19, 22], x: -0.80, y: 0.40, r: 0.42,
          damage: 6.0, angle: 45, bkb: 38, kbg: 44,
          effect: 'electric', shieldDmg: 1.0, sfx: 'zap', id: 'getupAttack',
        },
      ],
    },
  },
};

export default bolt;
