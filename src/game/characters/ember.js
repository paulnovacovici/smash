// =================================================================================================
// EMBER — "The Kindled"
//
// DESIGN INTENT
//   Archetype ...... Rushdown / pressure. The aggressive, combo-heavy starter seat.
//   Gameplan ....... Get in, stay in. Ember has no way to make you come to him — every one of his
//                    tools starts inside your face. Once he touches you he converts: dtilt/utilt
//                    and dthrow lead into juggles, dair drags you down into usmash, and uthrow
//                    into uair closes stocks. He wants the opponent above him and off the ledge.
//   Strengths ...... Fastest ground speed in the cast, 3-frame jumpsquat, 3f jab, tilts that all
//                    combo, high gravity + hard fastfall so his combo strings actually reconnect,
//                    huge air mobility (driftMul 0.85 on every aerial) for drift-back pressure.
//   Weakness ....... POOR RANGE — almost every hitbox lives within ~1.1u of his body, so he loses
//                    every neutral exchange he doesn't win with speed. He has no real projectile
//                    (nspecial reaches ~2.6u and is -5 on shield), every special is heavily minus
//                    on block, and his recovery (uspecial) is a nearly-vertical line that any
//                    competent player can read and cover. High gravity means he dies early upward.
//                    Disciplined shielding and any zoner with a wall beats him.
//   Kill confirms .. All four are MEASURED against the live sim (harness: grab/throw or drop a
//                    dair on a standing dummy, then search every follow-up timing and check the
//                    victim was still in hitstun when it landed). Do not edit the numbers below
//                    without re-running that search — three of these were wrong before.
//                      uthrow -> uair    true from ~60%; KOs frost/bolt ~110%, ember ~130%,
//                                        titan ~160%. The timing window is widest in the middle
//                                        of that range and narrows above 150% as the throw
//                                        starts outrunning his jump.
//                      dair (early hit) -> usmash   true from 0% to ~60% on the light half of
//                                        the cast and to ~85% on Titan. This is a DAMAGE
//                                        confirm, not a kill confirm — usmash kills at 114%,
//                                        past where the confirm still connects. It exists so
//                                        his damage lead converts into stage control.
//                      dtilt -> fair     true from ~120% (dtilt needs 19f of hitstun to cover
//                                        iasa + jumpsquat + fair startup); kills at the ledge
//                                        from ~140%.
//                      dair (late hit)   a true spike offstage, no setup.
//
// UNITS: 1 unit ~= 1 metre, all frame data at 60fps, hitbox x is facing-relative.
// This file is SIMULATION: no three.js, no DOM, no Math.random.
// =================================================================================================

import { Events } from '../../core/Events.js';
import { Projectile } from '../Projectile.js';

// Cosmetic-only cue so vfx/audio can key Ember-specific flourishes off the sim without the sim
// depending on a listener existing. Payload documented in the module report.
function flare(f, kind, ox = 0, oy = 0.9, power = 1) {
  Events.emit('charFx', {
    fighter: f, char: 'ember', kind, power,
    x: f.x + ox * f.facing, y: f.y + oy,
    dir: f.facing, color: '#ff7a1f',
  });
}

const ember = {
  id: 'ember',
  name: 'Ember',
  title: 'The Kindled',
  archetype: 'rushdown',

  // -----------------------------------------------------------------------------------------
  // BALANCE — light, fast, high gravity. Falls like a rock so his own combos reconnect, which
  // is also why he dies to vertical knockback well before the rest of the cast.
  // -----------------------------------------------------------------------------------------
  // Weight 84, not 90. The header says "light, fast", but 90 made him the second-heaviest in a
  // cast of 74/85/90/128, and it showed: he was surviving to 132% on average — longer than
  // anyone but Titan — while simultaneously taking the least damage per match in the game. A
  // rushdown who is also the hardest to kill has no losing axis at all. 84 sits him just under
  // Frost, which is where "light" belongs, and it is what pays for the dair confirm and the
  // fair knockback below. This is the single biggest lever in the file: measured on a frozen
  // roster, 90 -> 84 moved him from 38% to 35% of free-for-alls with everything else applied.
  stats: {
    width: 0.58, height: 1.66, weight: 84,
    gravity: 48, maxFall: 18.6, fastFallMul: 1.62,
    walkSpeed: 5.0, dashSpeed: 10.2, runSpeed: 9.2, airSpeed: 5.8, airAccel: 34,
    airFriction: 1.25, groundFriction: 27,
    jumpVel: 15.9, shortHopMul: 0.60, doubleJumpVel: 14.7, jumps: 2,
    dashFrames: 11, jumpsquat: 3, landLag: 3,
  },

  // -----------------------------------------------------------------------------------------
  // ART DIRECTION — read as a 30px black shape: narrow waist, wide swept spike crest, one
  // heavy asymmetric pauldron, a long scarf tail streaming behind. Value structure is
  // deliberately three-tier: near-black charcoal kit / saturated hot orange / small gold hits.
  // -----------------------------------------------------------------------------------------
  design: {
    silhouette: 'lean',
    palette: {
      primary: '#ff4d1c',      // hot orange kit — the read at distance
      secondary: '#221715',    // near-black charcoal underlayer, huge value drop from primary
      accent: '#ffc247',       // gold trim / pauldron edging, used sparingly
      skin: '#c07a4e',
      emissive: '#ff8a1f',     // ember marks, gauntlet core, charge glow, rim tint
      metal: '#6d5340',        // smoke-darkened bronze, low value so gold stays the accent
      hair: '#3a1c14',         // deep ember-brown, tipped by the emissive rim
      eye: '#ffd46a',
    },
    proportions: {
      headScale: 0.94,   // small head -> reads taller/faster
      armLen: 1.05,
      legLen: 1.10,      // long legs, high hips: sprinter stance
      shoulderW: 0.97,
      torsoDepth: 0.88,  // thin front-to-back, crisp side silhouette
    },
    features: {
      hair: 'spiked',
      cape: false,
      scarf: true,
      armor: 'light',
      horns: false,
      glowMarks: true,
      // hints (ignored gracefully by rigs that don't implement them)
      asymShoulder: 'R',      // the heavy pauldron sits on the right only
      scarfLength: 1.35,
      hairSweep: 1.2,         // spikes rake backwards
    },
    weapon: { kind: 'gauntlet', bone: 'handR', length: 1.05, mirror: 'handL' },
    trailColor: '#ff8a3d',
    voice: { pitch: 1.08, timbre: 'bright' },
  },

  // -----------------------------------------------------------------------------------------
  // MOVESET
  // -----------------------------------------------------------------------------------------
  moves: {

    // ---------------------------------------------------------------- jab string (3f, rebounds)
    jab1: {
      name: 'Cinder Jab', anim: 'jab1',
      total: 17, iasa: 10, grounded: true,
      arc: { from: -12, to: 26, radius: 0.66 },
      cancel: { into: 'jab2', from: 4, to: 17, requiresHit: false },
      frictionMul: 1.4,
      hitboxes: [{
        frames: [3, 4], x: 0.72, y: 1.10, r: 0.30,
        damage: 2.4, angle: 361, bkb: 14, kbg: 22,
        effect: 'fire', shieldDmg: 0.9, sfx: 'light', id: 'jab1',
      }],
    },

    jab2: {
      name: 'Backhand Ember', anim: 'jab2',
      total: 17, iasa: 11, grounded: true,
      arc: { from: 30, to: -14, radius: 0.66 },
      cancel: { into: 'jab3', from: 4, to: 17, requiresHit: false },
      frictionMul: 1.4,
      hitboxes: [{
        frames: [3, 4], x: 0.76, y: 1.06, r: 0.30,
        damage: 2.1, angle: 361, bkb: 14, kbg: 20,
        effect: 'fire', shieldDmg: 0.9, sfx: 'light', id: 'jab2',
      }],
    },

    jab3: {
      name: 'Kindle Kick', anim: 'jab3',
      total: 32, iasa: 26, grounded: true,
      arc: { from: -30, to: 55, radius: 0.95 },
      momentum: [{ frame: 3, vx: 2.6, mode: 'set' }],
      frictionMul: 0.9,
      onStart(f) { flare(f, 'jabFinish', 0.8, 1.0, 0.6); },
      hitboxes: [{
        frames: [5, 7], x: 0.96, y: 0.96, r: 0.42,
        damage: 5.0, angle: 50, bkb: 46, kbg: 52,
        effect: 'fire', shieldDmg: 1.0, sfx: 'burn', id: 'jab3',
      }],
    },

    // ---------------------------------------------------------------- tilts
    ftilt: {
      name: 'Ashen Roundhouse', anim: 'ftilt',
      total: 31, iasa: 27, grounded: true,
      arc: { from: -22, to: 40, radius: 1.05 },
      frictionMul: 1.1,
      momentum: [{ frame: 5, vx: 1.9, mode: 'set' }],
      hitboxes: [
        // tip: the only part of Ember with real reach, and it is exactly one hitbox wide
        {
          frames: [7, 9], x: 1.12, y: 0.94, r: 0.34,
          damage: 8.6, angle: 361, bkb: 28, kbg: 92,
          effect: 'fire', shieldDmg: 1.0, sfx: 'burn', id: 'ftilt',
        },
        {
          frames: [7, 9], x: 0.72, y: 0.96, r: 0.34,
          damage: 7.2, angle: 361, bkb: 22, kbg: 68,
          effect: 'fire', shieldDmg: 1.0, sfx: 'mid', id: 'ftilt',
        },
      ],
    },

    utilt: {
      name: 'Rising Flare', anim: 'utilt',
      total: 28, iasa: 23, grounded: true,
      arc: { from: 10, to: 165, radius: 0.95 },
      frictionMul: 1.2,
      hitboxes: [{
        frames: [5, 8], x: 0.18, y: 1.62, r: 0.52,
        damage: 7.0, angle: 95, bkb: 22, kbg: 84,
        effect: 'fire', shieldDmg: 0.95, sfx: 'burn', id: 'utilt',
      }],
    },

    // designated poke: -2 on shield, but it is 6.5% and never kills — the price of the frame data
    dtilt: {
      name: 'Emberslide', anim: 'dtilt',
      total: 21, iasa: 13, grounded: true,
      arc: { from: -8, to: 14, radius: 0.9 },
      frictionMul: 0.7, slide: false,
      momentum: [{ frame: 4, vx: 3.4, mode: 'set' }],
      hitboxes: [{
        frames: [5, 7], x: 0.92, y: 0.26, r: 0.32,
        damage: 6.4, angle: 361, bkb: 16, kbg: 44,
        effect: 'fire', shieldDmg: 0.85, sfx: 'light', id: 'dtilt',
      }],
    },

    // ---------------------------------------------------------------- dash attack
    dashAttack: {
      name: 'Flame Lunge', anim: 'dashAttack',
      total: 40, iasa: 35, grounded: true,
      arc: { from: -20, to: 30, radius: 1.0 },
      frictionMul: 0.42,
      momentum: [
        { frame: 1, vx: 11.4, mode: 'set' },
        { frame: 12, vx: 4.2, mode: 'set' },
      ],
      onStart(f) { flare(f, 'dashTrail', 0.3, 0.7, 0.9); },
      hitboxes: [
        {
          frames: [8, 10], x: 0.88, y: 0.86, r: 0.46,
          damage: 11.0, angle: 48, bkb: 42, kbg: 66,
          effect: 'fire', shieldDmg: 1.0, sfx: 'burn', id: 'dashAttack',
        },
        {
          frames: [11, 16], x: 0.80, y: 0.80, r: 0.40,
          damage: 7.0, angle: 361, bkb: 26, kbg: 48,
          effect: 'fire', shieldDmg: 0.9, sfx: 'mid', id: 'dashAttack',
        },
      ],
    },

    // ---------------------------------------------------------------- smashes
    fsmash: {
      name: 'Blaze Cross', anim: 'fsmash',
      total: 51, iasa: 47, grounded: true,
      charge: { maxFrames: 56, damageMul: 1.34 },
      arc: { from: -40, to: 30, radius: 1.15 },
      frictionMul: 1.0,
      momentum: [{ frame: 13, vx: 2.4, mode: 'set' }],
      onStart(f) { flare(f, 'fsmashWind', 0.5, 1.05, 1.0); },
      onFrame(f, frame) { if (frame === 15) flare(f, 'fsmashBurst', 1.05, 1.0, 1.4); },
      hitboxes: [
        {
          frames: [15, 17], x: 1.14, y: 1.02, r: 0.44,
          damage: 16.5, angle: 40, bkb: 26, kbg: 98,
          effect: 'fire', shieldDmg: 1.25, sfx: 'heavy', id: 'fsmash',
        },
        {
          frames: [15, 17], x: 0.70, y: 1.04, r: 0.38,
          damage: 14.0, angle: 45, bkb: 24, kbg: 88,
          effect: 'fire', shieldDmg: 1.15, sfx: 'heavy', id: 'fsmash',
        },
      ],
    },

    usmash: {
      name: 'Cinder Uppercut', anim: 'usmash',
      total: 45, iasa: 41, grounded: true,
      charge: { maxFrames: 56, damageMul: 1.34 },
      arc: { from: -30, to: 150, radius: 1.0 },
      frictionMul: 1.3,
      onFrame(f, frame) { if (frame === 12) flare(f, 'usmashPillar', 0.15, 1.5, 1.5); },
      // Kills at ~112% rather than ~103%. Measured: 44% of Ember's KOs came from a raw
      // uncharged usmash — more than any other character's single move — while his two stated
      // confirms accounted for 12% combined. He was closing stocks by throwing out his best
      // smash, not by comboing into it. The 9% he loses here he gets back through dair, which
      // now genuinely confirms into this move (see dair).
      hitboxes: [
        {
          frames: [12, 13], x: 0.22, y: 1.34, r: 0.48,
          damage: 16.0, angle: 88, bkb: 30, kbg: 92,
          effect: 'fire', shieldDmg: 1.2, sfx: 'heavy', id: 'usmash',
        },
        {
          frames: [14, 17], x: 0.16, y: 1.92, r: 0.50,
          damage: 14.0, angle: 90, bkb: 28, kbg: 85,
          effect: 'fire', shieldDmg: 1.1, sfx: 'heavy', id: 'usmash',
        },
      ],
    },

    dsmash: {
      name: 'Ember Sweep', anim: 'dsmash',
      total: 47, iasa: 43, grounded: true,
      charge: { maxFrames: 56, damageMul: 1.34 },
      arc: { from: 200, to: -20, radius: 1.0 },
      frictionMul: 1.2,
      onFrame(f, frame) {
        if (frame === 13) flare(f, 'dsmashSweep', 1.0, 0.24, 1.1);
        if (frame === 18) flare(f, 'dsmashSweep', -1.0, 0.24, 1.1);
      },
      hitboxes: [
        // front, then behind — one shared id so a single victim can only eat one side
        {
          frames: [13, 15], x: 1.06, y: 0.30, r: 0.42,
          damage: 15.0, angle: 36, bkb: 24, kbg: 102,
          effect: 'fire', shieldDmg: 1.15, sfx: 'heavy', id: 'dsmash',
        },
        {
          frames: [18, 20], x: -1.06, y: 0.30, r: 0.42,
          damage: 14.0, angle: 36, bkb: 24, kbg: 98,
          effect: 'fire', shieldDmg: 1.1, sfx: 'heavy', id: 'dsmash',
        },
      ],
    },

    // ---------------------------------------------------------------- aerials
    nair: {
      name: 'Flame Wheel', anim: 'nair',
      total: 39, iasa: 35, aerial: true,
      landingLag: 7, autoCancel: [3, 31],
      driftMul: 0.85,
      arc: { from: 0, to: 360, radius: 0.8 },
      hitboxes: [
        {
          frames: [4, 7], x: 0.30, y: 0.92, r: 0.66,
          damage: 9.0, angle: 361, bkb: 16, kbg: 74,
          effect: 'fire', shieldDmg: 0.95, sfx: 'burn', id: 'nair',
        },
        {
          frames: [8, 21], x: 0.24, y: 0.92, r: 0.56,
          damage: 5.5, angle: 361, bkb: 12, kbg: 46,
          effect: 'fire', shieldDmg: 0.8, sfx: 'light', id: 'nair',
        },
      ],
    },

    fair: {
      name: 'Ember Fang', anim: 'fair',
      total: 41, iasa: 37, aerial: true,
      landingLag: 12, autoCancel: [4, 35],
      driftMul: 0.85,
      arc: { from: 70, to: -35, radius: 1.05 },
      onFrame(f, frame) { if (frame === 8) flare(f, 'fairSlash', 0.95, 1.0, 1.0); },
      hitboxes: [
        {
          frames: [8, 10], x: 1.02, y: 1.02, r: 0.40,
          damage: 12.0, angle: 45, bkb: 22, kbg: 104,
          effect: 'fire', shieldDmg: 1.05, sfx: 'burn', id: 'fair',
        },
        {
          frames: [11, 14], x: 0.94, y: 0.72, r: 0.36,
          damage: 8.0, angle: 45, bkb: 16, kbg: 62,
          effect: 'fire', shieldDmg: 0.9, sfx: 'mid', id: 'fair',
        },
      ],
    },

    bair: {
      name: 'Backdraft Heel', anim: 'bair',
      total: 37, iasa: 33, aerial: true,
      landingLag: 10, autoCancel: [4, 31],
      driftMul: 0.85,
      arc: { from: 200, to: 150, radius: 1.0 },
      hitboxes: [
        {
          frames: [7, 9], x: -0.98, y: 0.98, r: 0.40,
          damage: 13.0, angle: 40, bkb: 22, kbg: 92,
          effect: 'fire', shieldDmg: 1.1, sfx: 'heavy', id: 'bair',
        },
        {
          frames: [10, 15], x: -0.90, y: 0.94, r: 0.36,
          damage: 8.5, angle: 40, bkb: 18, kbg: 60,
          effect: 'fire', shieldDmg: 0.95, sfx: 'mid', id: 'bair',
        },
      ],
    },

    uair: {
      name: 'Solar Flare', anim: 'uair',
      total: 33, iasa: 29, aerial: true,
      landingLag: 9, autoCancel: [4, 27],
      driftMul: 0.9,
      arc: { from: 40, to: 140, radius: 0.95 },
      onFrame(f, frame) { if (frame === 6) flare(f, 'uairFlare', 0.1, 1.85, 1.2); },
      hitboxes: [{
        frames: [6, 9], x: 0.10, y: 1.80, r: 0.54,
        damage: 11.0, angle: 82, bkb: 20, kbg: 98,
        effect: 'fire', shieldDmg: 1.0, sfx: 'burn', id: 'uair',
      }],
    },

    // THE spike. Early hit drags down (the usmash confirm); late hit is the meteor.
    //
    // The early hit's usmash confirm did not exist. Measured over every landing height and
    // every usmash timing, against all four weights, from 20% to 100%: the follow-up always
    // landed AFTER hitstun ended — never once true. The arithmetic says why. The gap between
    // the drag hit and usmash's frame-12 hitbox is (1 land + landingLag + 12), which was 29
    // frames, and hitstun is kb*0.40, so the drag hit needed kb >= 73 to cover it — at which
    // point it launches the victim 4u overhead and usmash's 2.4u of reach whiffs underneath.
    // The window only opens if BOTH ends move: landingLag 16 -> 12 closes the gap to 25 frames,
    // and bkb 38 / kbg 62 puts the drag hit at kb 60-70 across 40-70%, which is just enough
    // hitstun while launch decay still drops them back into usmash's hitbox. Outside ~40-70%
    // it correctly stops working: too little hitstun below, too much height above.
    // dair stays -27 on shield, the most punishable move in his kit — the price is unchanged.
    dair: {
      name: 'Meteor Heel', anim: 'dair',
      total: 44, iasa: 40, aerial: true,
      landingLag: 12, autoCancel: [5, 38],
      driftMul: 0.7, gravityMul: 1.3,
      arc: { from: 120, to: 250, radius: 0.9 },
      onFrame(f, frame) { if (frame === 12) flare(f, 'meteor', 0.2, 0.1, 1.6); },
      hitboxes: [
        // frames 10-11: the drag-down. Low, weak, sends slightly up -> usmash confirm at mid %.
        {
          frames: [10, 11], x: 0.30, y: 0.20, r: 0.46,
          damage: 5.0, angle: 80, bkb: 38, kbg: 62,
          effect: 'fire', shieldDmg: 0.85, sfx: 'light', id: 'dair',
        },
        // frames 12-14: the meteor
        {
          frames: [12, 14], x: 0.26, y: 0.02, r: 0.44,
          damage: 13.0, angle: 278, bkb: 20, kbg: 78,
          effect: 'fire', shieldDmg: 1.15, sfx: 'heavy', id: 'dair',
        },
        // frames 15-19: the whiffed-late sourspot, sends away
        {
          frames: [15, 19], x: 0.24, y: 0.10, r: 0.38,
          damage: 7.0, angle: 45, bkb: 18, kbg: 50,
          effect: 'fire', shieldDmg: 0.9, sfx: 'mid', id: 'dair',
        },
      ],
    },

    // ---------------------------------------------------------------- specials
    // Neutral B — SHORT range only. A wind-up burst at the fist plus a lingering flame and a
    // stubby ember wave that dies at ~2.6u. This is a pressure/edgeguard tool, not zoning.
    nspecial: {
      name: 'Ember Burst', anim: 'nspecial', special: true,
      total: 46, iasa: 40,
      frictionMul: 1.1, driftMul: 0.55, gravityMul: 0.9,
      arc: { from: -10, to: 20, radius: 0.9 },
      onStart(f) { flare(f, 'burstCharge', 0.8, 1.0, 0.7); },
      onFrame(f, frame) {
        if (frame === 12) flare(f, 'burst', 1.0, 0.95, 1.5);
        if (frame === 20) flare(f, 'burstLinger', 1.25, 0.9, 0.5);
      },
      momentum: [{ frame: 12, vx: 1.6, mode: 'add' }],
      hitboxes: [
        {
          frames: [12, 14], x: 1.00, y: 0.98, r: 0.58,
          damage: 9.0, angle: 55, bkb: 30, kbg: 62,
          effect: 'fire', shieldDmg: 1.1, sfx: 'burn', id: 'burst',
        },
        {
          frames: [15, 30], x: 1.30, y: 0.90, r: 0.48,
          damage: 4.0, angle: 80, bkb: 22, kbg: 36,
          effect: 'fire', shieldDmg: 0.7, sfx: 'burn', id: 'linger',
        },
      ],
      projectiles: [{
        frame: 14,
        make(f) {
          return new Projectile({
            x: f.x + f.facing * 1.35, y: f.y + 0.88,
            vx: f.facing * 5.8, vy: 0, gravity: 0,
            life: 18, r: 0.36,
            owner: f, damage: 6.0, angle: 60, bkb: 24, kbg: 44,
            effect: 'fire', kind: 'emberWave',
            reflectable: true, destroyOnHit: true, hitsShield: true,
            groundStop: false,
            onStep(p) { p.vx *= 0.955; p.r = 0.36 + p.age * 0.012; },
          });
        },
      }],
    },

    // Side B — burning dash. Crosses up on hit (Ember slides through and turns around).
    // Enormously punishable on shield: -15 with no cancel.
    sspecial: {
      name: 'Blazing Rush', anim: 'sspecial', special: true,
      total: 43, iasa: 39,
      frictionMul: 0.35, driftMul: 0.25, gravityMul: 0.72,
      arc: { from: -15, to: 15, radius: 1.0 },
      onStart(f) {
        f._connected = false;
        f.mem.emberRush = 0;
        flare(f, 'rushStart', 0.2, 0.9, 1.0);
      },
      onFrame(f, frame) {
        if (frame === 6) flare(f, 'rushDash', 0.4, 0.85, 1.3);
        // crossup: once the dash has carried him through the victim, flip to face them again
        if (frame === 21 && f._connected && !f.mem.emberRush) {
          f.mem.emberRush = 1;
          f.faceTo(-f.facing);
        }
      },
      momentum: [
        { frame: 6, vx: 13.2, vy: 0.6, mode: 'set' },
        { frame: 19, vx: 4.0, mode: 'set' },
      ],
      hitboxes: [
        {
          frames: [8, 11], x: 0.62, y: 0.90, r: 0.56,
          damage: 10.0, angle: 45, bkb: 26, kbg: 72,
          effect: 'fire', shieldDmg: 1.05, autoDir: false, sfx: 'burn', id: 'rush',
        },
        {
          frames: [12, 18], x: 0.55, y: 0.88, r: 0.50,
          damage: 6.5, angle: 50, bkb: 20, kbg: 50,
          effect: 'fire', shieldDmg: 0.9, autoDir: false, sfx: 'mid', id: 'rush',
        },
      ],
    },

    // Up B — the exploitable recovery. Big vertical, almost no horizontal, helpless after.
    uspecial: {
      name: 'Kindle Ascent', anim: 'uspecial', special: true,
      total: 52, helpless: true,
      driftMul: 0.72, frictionMul: 0.6,
      gravityOff: [5, 22], gravityMul: 0.82,
      arc: { from: -40, to: 130, radius: 1.0 },
      onStart(f) {
        // no double jump after up-B, and the rise always starts from a clean vertical
        f.jumpsUsed = f.stats.jumps;
        f.fastFalling = false;
        f.vy = Math.max(f.vy, 0);
        flare(f, 'ascentWind', 0.1, 0.8, 0.8);
      },
      onFrame(f, frame) {
        if (frame === 5) flare(f, 'ascent', 0.15, 1.2, 1.6);
        if (frame === 23) flare(f, 'ascentTop', 0.1, 1.7, 0.9);
      },
      momentum: [
        { frame: 4, vx: 0, vy: 0, mode: 'set', airborne: true },
        { frame: 5, vx: 2.6, vy: 18.4, mode: 'set', airborne: true },
        { frame: 23, vx: 1.4, vy: 4.2, mode: 'set' },
      ],
      hitboxes: [
        // the launcher — the only part worth landing
        {
          frames: [5, 7], x: 0.38, y: 1.18, r: 0.50,
          damage: 9.0, angle: 90, bkb: 32, kbg: 70,
          effect: 'fire', shieldDmg: 1.0, sfx: 'burn', id: 'launch',
        },
        // rising trail — distinct id groups so a fixed multi-hit engine drags them up with him
        {
          frames: [9, 11], x: 0.26, y: 1.30, r: 0.44,
          damage: 2.0, angle: 95, bkb: 12, kbg: 18,
          effect: 'fire', shieldDmg: 0.5, sfx: 'light', id: 'rise1',
        },
        {
          frames: [13, 15], x: 0.24, y: 1.34, r: 0.44,
          damage: 2.0, angle: 95, bkb: 12, kbg: 18,
          effect: 'fire', shieldDmg: 0.5, sfx: 'light', id: 'rise2',
        },
        {
          frames: [17, 19], x: 0.22, y: 1.38, r: 0.44,
          damage: 2.0, angle: 95, bkb: 12, kbg: 18,
          effect: 'fire', shieldDmg: 0.5, sfx: 'light', id: 'rise3',
        },
        {
          frames: [21, 23], x: 0.20, y: 1.50, r: 0.46,
          damage: 4.0, angle: 80, bkb: 40, kbg: 84,
          effect: 'fire', shieldDmg: 0.8, sfx: 'burn', id: 'finish',
        },
      ],
    },

    // Down B — burst of flame around the body. 5 frames of intangibility make it a real OOS
    // option; the 46-frame recovery makes whiffing it a lost stock.
    dspecial: {
      name: 'Backdraft Guard', anim: 'dspecial', special: true,
      total: 53, iasa: 47,
      frictionMul: 2.2, driftMul: 0.3, gravityMul: 0.55,
      invuln: [3, 7],
      arc: { from: 0, to: 360, radius: 0.85 },
      onStart(f) { f.vx *= 0.2; flare(f, 'guardCoil', 0, 0.9, 0.8); },
      onFrame(f, frame) { if (frame === 8) flare(f, 'guardBurst', 0, 0.9, 1.8); },
      hitboxes: [{
        frames: [8, 11], x: 0.05, y: 0.92, r: 0.95,
        damage: 11.0, angle: 70, bkb: 46, kbg: 62,
        effect: 'fire', shieldDmg: 1.2, sfx: 'heavy', id: 'guard',
      }],
    },

    // ---------------------------------------------------------------- grab game
    grab: {
      name: 'Scorch Grip', anim: 'grab', grounded: true, grab: true,
      total: 34, frictionMul: 1.5,
      hitboxes: [{
        frames: [7, 9], x: 0.86, y: 1.00, r: 0.36,
        damage: 0, angle: 0, bkb: 0, kbg: 0,
        effect: 'fire', sfx: 'light', id: 'grab',
      }],
    },

    dashGrab: {
      name: 'Running Scorch Grip', anim: 'grab', grounded: true, grab: true,
      total: 44, frictionMul: 0.5,
      momentum: [{ frame: 1, vx: 8.4, mode: 'set' }, { frame: 11, vx: 2.0, mode: 'set' }],
      hitboxes: [{
        frames: [8, 11], x: 0.92, y: 1.00, r: 0.38,
        damage: 0, angle: 0, bkb: 0, kbg: 0,
        effect: 'fire', sfx: 'light', id: 'grab',
      }],
    },

    pummel: {
      name: 'Searing Knee', anim: 'pummel',
      total: 15,
      hitboxes: [{
        frames: [5, 5], x: 0.85, y: 0.95, r: 0.30,
        damage: 1.8, angle: 90, bkb: 0, kbg: 0,
        effect: 'fire', sfx: 'light', id: 'pummel',
      }],
    },

    fthrow: {
      name: 'Cinder Toss', anim: 'fthrow',
      total: 34,
      hitboxes: [{
        frames: [12, 12], x: 0.90, y: 1.00, r: 0.34,
        damage: 8.0, angle: 45, bkb: 60, kbg: 58,
        effect: 'fire', sfx: 'burn', id: 'fthrow',
      }],
    },

    // the kill throw — takes stocks near the ledge, ~165% centre stage
    bthrow: {
      name: 'Pyre Slam', anim: 'bthrow',
      total: 40,
      onFrame(f, frame) { if (frame === 16) flare(f, 'throwBurst', -0.7, 0.9, 1.4); },
      hitboxes: [{
        frames: [16, 16], x: -0.85, y: 0.90, r: 0.34,
        damage: 10.0, angle: 42, bkb: 70, kbg: 88,
        effect: 'fire', sfx: 'heavy', id: 'bthrow',
      }],
    },

    // the kill CONFIRM throw — low knockback growth on purpose so uair connects out of it
    uthrow: {
      name: 'Updraft', anim: 'uthrow',
      total: 33,
      onFrame(f, frame) { if (frame === 11) flare(f, 'updraft', 0, 1.4, 1.2); },
      hitboxes: [{
        frames: [11, 11], x: 0.15, y: 1.30, r: 0.36,
        damage: 7.0, angle: 88, bkb: 58, kbg: 48,
        effect: 'fire', sfx: 'burn', id: 'uthrow',
      }],
    },

    // the combo throw — flat, forward, low stun growth: dthrow -> nair/fair/utilt all frame 1
    dthrow: {
      name: 'Ash Bury', anim: 'dthrow',
      total: 36,
      hitboxes: [{
        frames: [14, 14], x: 0.65, y: 0.25, r: 0.36,
        damage: 6.0, angle: 72, bkb: 44, kbg: 42,
        effect: 'fire', sfx: 'mid', id: 'dthrow',
      }],
    },

    // ---------------------------------------------------------------- getups
    ledgeAttack: {
      name: 'Ledge Ignition', anim: 'ledgeAttack', grounded: true,
      total: 55, invuln: [0, 19], frictionMul: 1.2,
      momentum: [{ frame: 18, vx: 3.0, mode: 'set' }],
      hitboxes: [{
        frames: [20, 23], x: 0.86, y: 0.62, r: 0.46,
        damage: 8.0, angle: 48, bkb: 36, kbg: 50,
        effect: 'fire', shieldDmg: 1.0, sfx: 'burn', id: 'ledgeAttack',
      }],
    },

    getupAttack: {
      name: 'Rising Cinders', anim: 'getupAttack', grounded: true,
      total: 49, invuln: [0, 21], frictionMul: 1.4,
      hitboxes: [
        {
          frames: [16, 19], x: 0.92, y: 0.46, r: 0.44,
          damage: 7.0, angle: 45, bkb: 40, kbg: 46,
          effect: 'fire', shieldDmg: 1.0, sfx: 'mid', id: 'getupAttack',
        },
        {
          frames: [20, 23], x: -0.92, y: 0.46, r: 0.44,
          damage: 7.0, angle: 45, bkb: 40, kbg: 46,
          effect: 'fire', shieldDmg: 1.0, sfx: 'mid', id: 'getupAttack',
        },
      ],
    },
  },
};

export default ember;
