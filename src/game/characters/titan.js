// =================================================================================================
// TITAN — "The Unmoved"
//
// DESIGN INTENT
//   Archetype ...... Heavyweight / grappler. The slow, armoured, command-grab seat.
//   Gameplan ....... Titan does not chase you; he makes standing anywhere near him illegal. He
//                    walks forward behind super armour, eats a jab, and takes half your stock for
//                    it. Every button is a commitment and every commitment that lands is worth
//                    18-25%. He wants you cornered at the ledge, shielding, and afraid — because
//                    Ruin Grasp (side-B) eats shields outright and the back-throw ends the stock.
//   Strengths ...... Heaviest and tallest in the cast (weight 128, survives a generic fsmash to
//                    ~150%), armour on six moves, the earliest kill power in the game (fsmash
//                    kills near 90%), a command grab that beats shield, and throws that hurt.
//   Weakness ....... EVERY move is minus on shield — several by more than 20 frames. 6-frame
//                    jumpsquat, 6.4 run speed and 4.9 air speed mean he cannot approach or
//                    escape; the tallest hurtbox in the cast means he is combo food from 0%; and
//                    his recovery is a single short, telegraphed leap with almost no horizontal
//                    reach and helpless after it. Disciplined zoning beats him outright: he has
//                    no projectile that leaves the floor and no way to close space safely.
//   Kill confirms .. bthrow kills at ~140% within a body-length of the ledge (his stock-taker);
//                    utilt off a read/landing trap kills around 145% centre-stage; dthrow ->
//                    utilt is true at low-mid %; nspecial charged is a hard read that kills at 80%.
//                    The spike is dair — offstage, it simply ends the game.
//
// UNITS: 1 unit ~= 1 metre, all frame data at 60fps, hitbox x is facing-relative.
// This file is SIMULATION: no three.js, no DOM, no Math.random.
// =================================================================================================

import { Events } from '../../core/Events.js';
import { Projectile } from '../Projectile.js';

// -------------------------------------------------------------------------------------------------
// Tuning knobs — everything a balance pass wants to touch lives here.
// -------------------------------------------------------------------------------------------------
export const TITAN_TUNING = {
  // nspecial — Tectonic Stomp
  stompHoldFrame: 9,        // the frame the charge loop parks on
  stompSlamFrame: 22,       // slam + shockwave spawn
  stompMaxCharge: 48,       // frames of chargeable hold
  stompAutoCharge: 22,      // deterministic fallback when the engine passes no input
  // The charge loop parks moveFrame on stompHoldFrame, which sits INSIDE the move's armour
  // window — so without this the armour lasted exactly as long as the player held B (up to
  // stompMaxCharge extra frames of it). Armour that you can extend for free is the one thing a
  // heavyweight should not have. The armour now lapses after this many frames of hold: you can
  // charge behind it, or you can charge long, not both.
  stompArmorHold: 16,
  waveSpeed: [8.2, 12.8],   // [uncharged, fully charged] u/s
  waveLife: [34, 54],       // frames
  waveDamage: [7.5, 12.5],
  waveRadius: [0.44, 0.76],

  // sspecial — Ruin Grasp (command grab)
  graspLungeFrame: 6,
  graspLunge: 9.2,          // u/s forward on the lunge

  // dspecial — Bulwark Stance
  stanceArmor: [4, 34],     // armour window
  stanceQuakeFrame: 37,
  stanceRetaliationPerHit: 0.34,  // chargeGlow gained per armoured hit absorbed (capped at 1)
};

// -------------------------------------------------------------------------------------------------
// Cosmetic-only cue so vfx/audio can key Titan-specific flourishes off the sim without the sim
// ever depending on a listener existing. Payload is documented in the module report.
// -------------------------------------------------------------------------------------------------
function quake(f, kind, ox = 0, oy = 0.2, power = 1) {
  Events.emit('charFx', {
    fighter: f, char: 'titan', kind, power,
    x: f.x + ox * f.facing, y: f.y + oy,
    dir: f.facing, color: '#ff7a1a',
  });
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const mix = (a, b, t) => a + (b - a) * t;

// -------------------------------------------------------------------------------------------------
// nspecial shockwave — a crack in the floor that runs along the ground and dies at the ledge.
// It is deliberately floor-locked: it cannot be used as a projectile wall, only as floor control.
// -------------------------------------------------------------------------------------------------
function shockStep(p, world) {
  // grow + fade as it travels
  p.r = p.r0 * (1 + p.age * 0.006);
  const st = world?.stage;
  if (!st?.groundAt) return;
  const g = st.groundAt(p.x, p.groundY + 0.08);
  // ran off the edge of the surface it was born on -> the crack simply stops
  if (!(g > -1e8) || Math.abs(g - p.groundY) > 0.35) {
    p.life = p.age;
    Events.emit('charFx', {
      fighter: p.owner, char: 'titan', kind: 'waveDie', power: 0.6,
      x: p.x, y: p.groundY + 0.2, dir: Math.sign(p.vx) || 1, color: '#ff7a1a',
    });
  }
}

function makeShockwave(f, charge01) {
  const T = TITAN_TUNING;
  const t = clamp01(charge01);
  const dir = f.facing;
  const r = mix(T.waveRadius[0], T.waveRadius[1], t);
  return new Projectile({
    x: f.x + dir * 1.05,
    y: f.y + 0.30,
    vx: dir * mix(T.waveSpeed[0], T.waveSpeed[1], t),
    vy: 0,
    gravity: 0,
    life: Math.round(mix(T.waveLife[0], T.waveLife[1], t)),
    r,
    r0: r,
    groundY: f.y,
    owner: f,
    damage: mix(T.waveDamage[0], T.waveDamage[1], t),
    angle: 78,
    bkb: mix(28, 40, t),
    kbg: mix(52, 74, t),
    effect: 'fire',
    kind: 'stoneShockwave',
    charge: t,                 // read by vfx for scale/brightness
    reflectable: false,        // it is a crack in the floor, not an object
    destroyOnHit: true,
    hitsShield: true,
    groundStop: false,
    onStep: shockStep,
  });
}

// -------------------------------------------------------------------------------------------------
// Ruin Grasp plumbing.
//
// The engine turns a `grab:true` hitbox into a normal grab hold. Titan's side-B is a COMMAND grab:
// the moment it latches he goes straight into the slam without the player having to input a throw.
// We hook the sim's own 'grab' event (emitted synchronously at the end of Fighter.startGrab) and
// convert the hold into the follow-up throw. Guarded on a per-fighter flag so ordinary grabs, and
// every other character, are untouched. If `sspecialSlam` were ever missing, startThrowMove()
// returns false and the fighter is simply left holding the victim — degrades, never throws.
// -------------------------------------------------------------------------------------------------
Events.on('grab', (e) => {
  const a = e?.attacker;
  if (!a || a.charId !== 'titan') return;
  if (!a.mem?.titanCommandGrab) return;
  a.mem.titanCommandGrab = false;
  quake(a, 'graspCatch', 0.9, 1.0, 1.4);
  a.startThrowMove?.('sspecialSlam');
});

// Bulwark Stance retaliation: every hit the armour eats during the stance makes the release quake
// bigger. chargeGlow is the engine's charge multiplier channel (see Fighter.landHit) and is also
// what the view uses to draw a charge glow — so this reads AND looks like a counter.
Events.on('armorHit', (e) => {
  const v = e?.victim;
  if (!v || v.charId !== 'titan' || v.moveId !== 'dspecial') return;
  v.chargeGlow = clamp01((v.chargeGlow || 0) + TITAN_TUNING.stanceRetaliationPerHit);
  v.mem.titanStanceHits = (v.mem.titanStanceHits || 0) + 1;
  quake(v, 'stanceAbsorb', 0, 1.1, 0.8 + v.chargeGlow);
});

const titan = {
  id: 'titan',
  name: 'Titan',
  title: 'The Unmoved',
  archetype: 'grappler',

  // -----------------------------------------------------------------------------------------
  // BALANCE — the heaviest, tallest, slowest fighter in the cast. High gravity keeps him out of
  // the air (and makes him easy to juggle); short dash frames matter little at 6.4 run speed.
  // -----------------------------------------------------------------------------------------
  stats: {
    width: 0.86, height: 1.92, weight: 128,
    gravity: 51, maxFall: 18.5, fastFallMul: 1.5,
    walkSpeed: 3.5, dashSpeed: 7.4, runSpeed: 6.4, airSpeed: 4.9, airAccel: 26,
    airFriction: 1.05, groundFriction: 22,
    jumpVel: 15.2, shortHopMul: 0.66, doubleJumpVel: 13.6, jumps: 2,
    dashFrames: 14, jumpsquat: 6, landLag: 5,
  },

  // -----------------------------------------------------------------------------------------
  // ART DIRECTION — the silhouette is a wedge: enormous trapezoid of shoulder plate over short,
  // planted legs, a small sunken head between two forward-raked horns, and a two-handed stone
  // maul that reads as a second body mass. Nothing about him is symmetrical with the other three:
  // where Ember is a thin vertical line, Titan is a horizontal block.
  //
  // Value structure is a hard three-tier so he never goes muddy: near-black basalt plate (V~0.18),
  // mid bronze trim (V~0.55), and small screaming molten-orange cracks (V~0.95). The molten marks
  // run in a single diagonal across the chest and down the right arm to the maul head so the eye
  // is dragged along the swing arc.
  // -----------------------------------------------------------------------------------------
  design: {
    silhouette: 'bulk',
    palette: {
      primary: '#2b323d',      // basalt plate — near black, the mass of the read
      secondary: '#171b22',    // shadowed underplate / gorget, darker still
      accent: '#ff6a12',       // molten orange, used only in the cracks and eyes
      skin: '#6d6259',         // weathered stone hide
      emissive: '#ff8a2b',     // the cracks themselves
      metal: '#c08a3e',        // bronze pauldron rim, horn caps, maul bands
      hair: '#12151a',         // matted black mane over the gorget
      eye: '#ffb03a',
    },
    proportions: {
      headScale: 0.84,   // small sunken head -> everything else reads bigger
      armLen: 1.14,      // long, heavy arms hanging past the hips
      legLen: 0.88,      // short legs, low hips: planted and immovable
      shoulderW: 1.58,   // THE silhouette read — a wall of pauldron
      torsoDepth: 1.42,  // deep barrel chest, reads massive from the side too
    },
    features: {
      hair: 'mane',
      cape: true,            // short, tattered stone-weave half cape off the left pauldron
      scarf: false,
      armor: 'heavy',
      horns: true,
      glowMarks: true,
      // hints (rigs that don't implement them ignore them harmlessly)
      hornSpread: 1.35,      // forward-raked, wider than the head
      hornLength: 1.25,
      pauldronScale: 1.65,   // asymmetric: the right one carries the maul haft
      asymShoulder: 'R',
      backSpikes: 5,         // basalt shards along the spine, readable in silhouette
      hunch: 0.30,           // forward-leaning neck, head sunk between the shoulders
      neckPlate: true,
      crackSeed: 7,          // deterministic crack layout for the emissive marks
      footWidth: 1.35,       // slab feet — the base of the wedge
    },
    weapon: {
      kind: 'hammer', bone: 'handR',
      length: 1.90, headScale: 1.55, headWidth: 0.72,
      material: 'stone', banding: 'metal', emissiveSeams: true,
      restStow: 'backR',     // slung across the back when idle
    },
    trailColor: '#ff7a1a',
    voice: { pitch: 0.58, timbre: 'dark' },
  },

  // -----------------------------------------------------------------------------------------
  // MOVESET
  // Reading order: every ground normal is slower than the whole cast, hits ~40% harder, and is
  // deeply minus on shield. That is the entire character in one sentence.
  // -----------------------------------------------------------------------------------------
  moves: {

    // ---------------------------------------------------------------- jab string
    // Slowest jab in the cast (4f) but it rebounds into a genuine finisher instead of a rapid jab.
    jab1: {
      name: 'Basalt Knuckle', anim: 'jab1',
      total: 26, iasa: 20, grounded: true,
      arc: { from: -10, to: 24, radius: 0.95 },
      cancel: { into: 'jab2', from: 6, to: 26, requiresHit: false },
      frictionMul: 1.4,
      hitboxes: [{
        frames: [4, 6], x: 1.02, y: 1.28, r: 0.42,
        damage: 3.0, angle: 361, bkb: 16, kbg: 24,
        effect: 'blunt', shieldDmg: 1.0, sfx: 'mid', id: 'jab1',
      }],
    },

    jab2: {
      name: 'Anvil Backhand', anim: 'jab2',
      total: 28, iasa: 22, grounded: true,
      arc: { from: 30, to: -16, radius: 0.98 },
      cancel: { into: 'jab3', from: 7, to: 28, requiresHit: false },
      frictionMul: 1.4,
      hitboxes: [{
        frames: [5, 7], x: 1.06, y: 1.22, r: 0.42,
        damage: 3.0, angle: 361, bkb: 16, kbg: 22,
        effect: 'blunt', shieldDmg: 1.0, sfx: 'mid', id: 'jab2',
      }],
    },

    jab3: {
      name: 'Faultline', anim: 'jab3',
      total: 44, iasa: 38, grounded: true,
      arc: { from: -55, to: 40, radius: 1.20 },
      frictionMul: 1.0,
      momentum: [{ frame: 5, vx: 1.8, mode: 'set' }],
      onStart(f) { quake(f, 'jabFinishWind', 0.6, 1.2, 0.7); },
      onFrame(f, frame) { if (frame === 9) quake(f, 'jabFinish', 1.1, 0.3, 1.3); },
      hitboxes: [{
        frames: [9, 12], x: 1.16, y: 0.72, r: 0.60,
        damage: 8.5, angle: 55, bkb: 52, kbg: 58,
        effect: 'blunt', shieldDmg: 1.25, sfx: 'heavy', id: 'jab3',
      }],
    },

    // ---------------------------------------------------------------- tilts
    // ftilt is his wall. Two hitboxes on one id: the maul head is the reward, the haft is the
    // consolation prize. Huge reach for a heavyweight, 9f startup, -13 on shield.
    ftilt: {
      name: 'Ruinous Swipe', anim: 'ftilt',
      total: 42, iasa: 36, grounded: true,
      arc: { from: -30, to: 34, radius: 1.55 },
      frictionMul: 1.15,
      momentum: [{ frame: 7, vx: 1.5, mode: 'set' }],
      onFrame(f, frame) { if (frame === 9) quake(f, 'swipe', 1.4, 1.1, 1.0); },
      hitboxes: [
        { // maul head
          frames: [9, 12], x: 1.62, y: 1.10, r: 0.50,
          damage: 11.0, angle: 361, bkb: 26, kbg: 78,
          effect: 'blunt', shieldDmg: 1.2, sfx: 'heavy', id: 'ftilt',
        },
        { // haft — same group, weaker, only matters when he swings early
          frames: [9, 12], x: 1.02, y: 1.12, r: 0.42,
          damage: 8.5, angle: 361, bkb: 22, kbg: 62,
          effect: 'blunt', shieldDmg: 1.0, sfx: 'mid', id: 'ftilt',
        },
      ],
    },

    // The kill-confirm-off-a-read. Enormous vertical hitbox, kills around 145% centre stage.
    utilt: {
      name: 'Skyward Pillar', anim: 'utilt',
      total: 46, iasa: 39, grounded: true,
      arc: { from: -20, to: 170, radius: 1.25 },
      frictionMul: 1.3,
      onFrame(f, frame) { if (frame === 8) quake(f, 'pillar', 0.2, 2.0, 1.2); },
      hitboxes: [{
        frames: [8, 12], x: 0.24, y: 2.02, r: 0.74,
        damage: 11.0, angle: 92, bkb: 24, kbg: 104,
        effect: 'blunt', shieldDmg: 1.1, sfx: 'heavy', id: 'utilt',
      }],
    },

    // The designated poke: his ONLY low-commitment ground button. It never kills, and it is still
    // minus on shield — Titan simply does not get a safe option.
    dtilt: {
      name: 'Fissure Jab', anim: 'dtilt',
      total: 30, iasa: 19, grounded: true,
      arc: { from: -4, to: 16, radius: 1.15 },
      frictionMul: 1.1,
      hitboxes: [{
        frames: [7, 9], x: 1.28, y: 0.26, r: 0.40,
        damage: 9.0, angle: 22, bkb: 18, kbg: 44,
        effect: 'blunt', shieldDmg: 0.9, sfx: 'mid', id: 'dtilt',
      }],
    },

    // ---------------------------------------------------------------- dash attack
    // A rolling shoulder with light armour. It is how he converts a hard read into stage control.
    dashAttack: {
      name: 'Runaway Boulder', anim: 'dashAttack',
      total: 50, iasa: 44, grounded: true,
      arc: { from: -25, to: 25, radius: 1.10 },
      frictionMul: 0.5,
      armor: { frames: [6, 20], threshold: 8 },
      momentum: [
        { frame: 1, vx: 8.6, mode: 'set' },
        { frame: 18, vx: 1.6, mode: 'set' },
      ],
      onStart(f) { quake(f, 'boulderRoll', 0.2, 0.5, 1.0); },
      hitboxes: [
        {
          frames: [12, 15], x: 0.94, y: 0.94, r: 0.66,
          damage: 15.0, angle: 55, bkb: 46, kbg: 62,
          effect: 'blunt', shieldDmg: 1.2, sfx: 'heavy', id: 'dashAttack',
        },
        { // late, weak
          frames: [16, 21], x: 0.86, y: 0.88, r: 0.58,
          damage: 9.0, angle: 60, bkb: 36, kbg: 44,
          effect: 'blunt', shieldDmg: 1.0, sfx: 'mid', id: 'dashAttack',
        },
      ],
    },

    // ---------------------------------------------------------------- smashes
    // The earliest kill power in the cast, paid for in startup and in a 66-frame commitment.
    // Armour through the wind-up means trading with a jab still gets the maul off.
    fsmash: {
      name: 'Worldbreaker', anim: 'fsmash',
      total: 68, iasa: 62, grounded: true,
      charge: { maxFrames: 62, damageMul: 1.42 },
      arc: { from: -95, to: 25, radius: 1.60 },
      frictionMul: 1.0,
      armor: { frames: [8, 19], threshold: 10 },
      momentum: [{ frame: 18, vx: 2.2, mode: 'set' }],
      onStart(f) { quake(f, 'fsmashWind', 0.3, 1.9, 1.0); },
      onFrame(f, frame) { if (frame === 20) quake(f, 'fsmashImpact', 1.5, 0.15, 2.0); },
      hitboxes: [
        { // the head — the actual kill hitbox
          frames: [20, 23], x: 1.52, y: 0.60, r: 0.62,
          damage: 20.0, angle: 42, bkb: 24, kbg: 92,
          effect: 'blunt', shieldDmg: 1.5, sfx: 'heavy', id: 'fsmash',
        },
        { // shaft, same group
          frames: [20, 23], x: 0.92, y: 1.00, r: 0.46,
          damage: 15.0, angle: 45, bkb: 22, kbg: 78,
          effect: 'blunt', shieldDmg: 1.2, sfx: 'heavy', id: 'fsmash',
        },
      ],
    },

    usmash: {
      name: 'Mountain Rise', anim: 'usmash',
      total: 60, iasa: 54, grounded: true,
      charge: { maxFrames: 62, damageMul: 1.42 },
      arc: { from: -60, to: 155, radius: 1.35 },
      frictionMul: 1.3,
      armor: { frames: [6, 14], threshold: 9 },
      onFrame(f, frame) { if (frame === 15) quake(f, 'usmashPillar', 0.15, 1.7, 1.7); },
      hitboxes: [
        {
          frames: [15, 17], x: 0.26, y: 1.62, r: 0.66,
          damage: 18.0, angle: 88, bkb: 26, kbg: 88,
          effect: 'blunt', shieldDmg: 1.35, sfx: 'heavy', id: 'usmash',
        },
        { // the tail of the swing, above his head
          frames: [18, 21], x: 0.18, y: 2.22, r: 0.60,
          damage: 15.0, angle: 90, bkb: 24, kbg: 74,
          effect: 'blunt', shieldDmg: 1.15, sfx: 'heavy', id: 'usmash',
        },
      ],
    },

    // Both fists into the floor: a low, wide, shallow-angle launcher that covers both ledges.
    dsmash: {
      name: 'Tremor Split', anim: 'dsmash',
      total: 62, iasa: 56, grounded: true,
      charge: { maxFrames: 62, damageMul: 1.42 },
      arc: { from: 190, to: -25, radius: 1.20 },
      frictionMul: 1.25,
      onFrame(f, frame) {
        if (frame === 14) quake(f, 'tremor', 1.3, 0.15, 1.5);
        if (frame === 22) quake(f, 'tremor', -1.3, 0.15, 1.3);
      },
      hitboxes: [
        { // front
          frames: [14, 17], x: 1.34, y: 0.28, r: 0.56,
          damage: 17.0, angle: 28, bkb: 24, kbg: 92,
          effect: 'blunt', shieldDmg: 1.3, sfx: 'heavy', id: 'dsmash',
        },
        { // behind — same group, a victim only ever eats one side
          frames: [22, 25], x: -1.34, y: 0.28, r: 0.56,
          damage: 15.0, angle: 28, bkb: 24, kbg: 84,
          effect: 'blunt', shieldDmg: 1.2, sfx: 'heavy', id: 'dsmash',
        },
      ],
    },

    // ---------------------------------------------------------------- aerials
    // Few, enormous, and every one of them has landing lag that gets him killed if he whiffs.
    nair: {
      name: 'Basalt Roll', anim: 'nair',
      total: 46, iasa: 41, aerial: true,
      landingLag: 15, autoCancel: [5, 40],
      driftMul: 0.62,
      arc: { from: 0, to: 360, radius: 1.05 },
      hitboxes: [
        {
          frames: [8, 12], x: 0.20, y: 1.02, r: 0.92,
          damage: 12.0, angle: 361, bkb: 18, kbg: 68,
          effect: 'blunt', shieldDmg: 1.1, sfx: 'heavy', id: 'nair',
        },
        { // lingering shell
          frames: [13, 26], x: 0.16, y: 1.02, r: 0.80,
          damage: 7.5, angle: 361, bkb: 14, kbg: 44,
          effect: 'blunt', shieldDmg: 0.9, sfx: 'mid', id: 'nair',
        },
      ],
    },

    // The wall in the air. Slow, but it is the biggest single hitbox in the game and it kills.
    fair: {
      name: 'Skyfall Hammer', anim: 'fair',
      total: 54, iasa: 48, aerial: true,
      landingLag: 21, autoCancel: [6, 48],
      driftMul: 0.55,
      arc: { from: 100, to: -30, radius: 1.40 },
      onFrame(f, frame) { if (frame === 12) quake(f, 'fairSwing', 1.2, 1.1, 1.2); },
      hitboxes: [
        {
          frames: [12, 15], x: 1.34, y: 1.02, r: 0.62,
          damage: 15.0, angle: 40, bkb: 22, kbg: 80,
          effect: 'blunt', shieldDmg: 1.25, sfx: 'heavy', id: 'fair',
        },
        { // late
          frames: [16, 21], x: 1.20, y: 0.72, r: 0.52,
          damage: 9.5, angle: 45, bkb: 18, kbg: 52,
          effect: 'blunt', shieldDmg: 1.0, sfx: 'mid', id: 'fair',
        },
      ],
    },

    // Fastest of his aerials and his best edgeguard cover: a backwards pauldron check.
    bair: {
      name: 'Bulwark Shoulder', anim: 'bair',
      total: 48, iasa: 42, aerial: true,
      landingLag: 16, autoCancel: [5, 42],
      driftMul: 0.6,
      arc: { from: 205, to: 150, radius: 1.20 },
      hitboxes: [
        {
          frames: [10, 13], x: -1.20, y: 1.08, r: 0.58,
          damage: 14.0, angle: 42, bkb: 20, kbg: 78,
          effect: 'blunt', shieldDmg: 1.2, sfx: 'heavy', id: 'bair',
        },
        {
          frames: [14, 19], x: -1.10, y: 1.02, r: 0.50,
          damage: 9.0, angle: 45, bkb: 16, kbg: 50,
          effect: 'blunt', shieldDmg: 1.0, sfx: 'mid', id: 'bair',
        },
      ],
    },

    // Overhead maul toss. His only genuine anti-juggle button, and it is 9 frames.
    uair: {
      name: 'Anvil Toss', anim: 'uair',
      total: 42, iasa: 36, aerial: true,
      landingLag: 14, autoCancel: [5, 36],
      driftMul: 0.62,
      arc: { from: 30, to: 150, radius: 1.15 },
      onFrame(f, frame) { if (frame === 9) quake(f, 'uairToss', 0.15, 2.1, 1.0); },
      hitboxes: [{
        frames: [9, 13], x: 0.14, y: 2.06, r: 0.70,
        damage: 13.0, angle: 80, bkb: 20, kbg: 82,
        effect: 'blunt', shieldDmg: 1.15, sfx: 'heavy', id: 'uair',
      }],
    },

    // THE SPIKE — the only aerial in the cast at 270-290deg for Titan. A stall-then-fall
    // gravestone drop: he hangs for two frames, then comes down with the maul between his feet.
    // 24 frames of landing lag means whiffing it on stage is a free smash for the opponent.
    dair: {
      name: 'Gravestone', anim: 'dair',
      total: 56, iasa: 50, aerial: true,
      landingLag: 24, autoCancel: [6, 50],
      driftMul: 0.45, gravityMul: 1.35,
      arc: { from: 130, to: 255, radius: 1.10 },
      momentum: [
        { frame: 8, vy: 1.2, mode: 'set' },     // the hang
        { frame: 12, vy: -6.5, mode: 'set' },   // the drop
      ],
      onFrame(f, frame) { if (frame === 12) quake(f, 'gravestone', 0.2, 0.1, 1.6); },
      hitboxes: [
        { // the meteor
          frames: [12, 16], x: 0.24, y: 0.08, r: 0.62,
          damage: 15.0, angle: 278, bkb: 20, kbg: 70,
          effect: 'blunt', shieldDmg: 1.3, sfx: 'heavy', id: 'dair',
        },
        { // late sourspot, sends away instead of down
          frames: [17, 23], x: 0.22, y: 0.14, r: 0.50,
          damage: 8.0, angle: 45, bkb: 18, kbg: 46,
          effect: 'blunt', shieldDmg: 1.0, sfx: 'mid', id: 'dair',
        },
      ],
    },

    // ---------------------------------------------------------------- specials
    // NEUTRAL B — Tectonic Stomp. Grounded only. Hold B to charge behind super armour, then a
    // point-blank slam plus a crack in the floor that runs along the surface and dies at the
    // ledge. It is floor control, not a projectile: it cannot touch anyone in the air.
    nspecial: {
      name: 'Tectonic Stomp', anim: 'nspecial', special: true, grounded: true,
      total: 64, iasa: 58,
      charge: { maxFrames: TITAN_TUNING.stompMaxCharge, damageMul: 1.45 },
      frictionMul: 1.6,
      armor: { frames: [4, 26], threshold: 12 },
      arc: { from: -80, to: 10, radius: 1.45 },
      onStart(f) {
        f.mem.titanStompCharge = 0;
        f.chargeGlow = 0;
        quake(f, 'stompWind', 0.2, 1.6, 0.8);
      },
      onFrame(f, frame, world, input) {
        const T = TITAN_TUNING;

        // ---- charge loop: park on the hold frame while B is held ----
        if (frame === T.stompHoldFrame) {
          const c = f.mem.titanStompCharge || 0;
          // Bound the armour. stepMove writes armorThreshold from m.armor immediately BEFORE it
          // calls onFrame, so clearing it here is the supported way to end the window early.
          if (c >= T.stompArmorHold) f.armorThreshold = 0;
          // The engine currently calls onFrame(f, frame, world); `input` is optional, so fall
          // back to a deterministic auto-charge rather than depending on it.
          const held = input?.down ? !!input.down.special : c < T.stompAutoCharge;
          if (held && c < T.stompMaxCharge) {
            f.mem.titanStompCharge = c + 1;
            f.chargeGlow = clamp01(f.mem.titanStompCharge / T.stompMaxCharge);
            Events.emit('chargeTick', { fighter: f, move: 'nspecial', t: f.chargeGlow });
            f.moveFrame = T.stompHoldFrame - 1;    // stepMove increments straight back to hold
            f.vx *= 0.6;
            return;
          }
          f.chargeGlow = clamp01((f.mem.titanStompCharge || 0) / T.stompMaxCharge);
          Events.emit('chargeRelease', { fighter: f, move: 'nspecial', t: f.chargeGlow });
          quake(f, 'stompRelease', 0.2, 1.7, 0.9 + f.chargeGlow);
          return;
        }

        if (frame === T.stompSlamFrame) {
          quake(f, 'stompImpact', 0.6, 0.05, 1.5 + f.chargeGlow);
        }
        // clean up the charge channel if the slam whiffed entirely
        if (frame === T.stompSlamFrame + 6) f.chargeGlow = 0;
      },
      // the crack spawns on the slam frame and reads f.chargeGlow for its power
      projectiles: [{
        frame: TITAN_TUNING.stompSlamFrame,
        make(f) { return makeShockwave(f, f.chargeGlow || 0); },
      }],
      hitboxes: [{
        // point-blank slam. `charge` above makes the engine scale this by up to 1.45x.
        frames: [22, 25], x: 0.72, y: 0.30, r: 0.86,
        damage: 13.0, angle: 76, bkb: 34, kbg: 66,
        effect: 'fire', shieldDmg: 1.3, sfx: 'heavy', id: 'stomp',
      }],
    },

    // SIDE B — Ruin Grasp. THE character. An armoured lunge that grabs through shields and slams.
    // No iasa, 66 frames of commitment, and if it whiffs the opponent gets a free charged smash.
    //
    // The armour covers the WIND-UP AND THE LUNGE (4-10) and then ends on the frame the grab goes
    // active (11). Previously it ran to 18 and so blanketed the entire active window: a command
    // grab that beats shield AND cannot be contested by any poke under 14% has no counterplay at
    // all. Now the approach is still uncontestable — you cannot jab him out of the lunge — but
    // once the hands are out, a clean poke trades with him. Getting hit during 4-10 still loses.
    sspecial: {
      name: 'Ruin Grasp', anim: 'sspecial', special: true, grab: true,
      total: 66,
      frictionMul: 0.45, driftMul: 0.35, gravityMul: 1.15,
      armor: { frames: [4, 10], threshold: 14 },
      arc: { from: -20, to: 20, radius: 1.20 },
      onStart(f) {
        f.mem.titanCommandGrab = true;
        quake(f, 'graspWind', 0.4, 1.2, 0.9);
      },
      onFrame(f, frame) {
        if (frame === TITAN_TUNING.graspLungeFrame) quake(f, 'graspLunge', 0.5, 0.8, 1.2);
        // window closed without a catch — disarm the auto-slam hook
        if (frame >= 19) f.mem.titanCommandGrab = false;
      },
      momentum: [
        { frame: TITAN_TUNING.graspLungeFrame, vx: TITAN_TUNING.graspLunge, vy: 0.5, mode: 'set' },
        { frame: 20, vx: 0.6, mode: 'set' },
      ],
      hitboxes: [{
        frames: [11, 17], x: 1.10, y: 1.06, r: 0.62,
        damage: 0, angle: 0, bkb: 0, kbg: 0,
        effect: 'blunt', sfx: 'mid', id: 'grasp',
      }],
    },

    // The follow-up the 'grab' hook fires automatically. Never selectable by the player; it is
    // resolved by Fighter.resolveThrow like any other throw, so it connects by contract.
    // anim intentionally reuses the shared 'dthrow' clip so a missing clip is impossible.
    sspecialSlam: {
      name: 'Ruin Grasp — Slam', anim: 'dthrow',
      total: 48,
      onFrame(f, frame) { if (frame === 16) quake(f, 'graspSlam', 0.8, 0.1, 2.0); },
      hitboxes: [{
        frames: [16, 16], x: 0.80, y: 0.35, r: 0.50,
        damage: 17.0, angle: 78, bkb: 54, kbg: 62,
        effect: 'blunt', sfx: 'heavy', id: 'graspSlam',
      }],
    },

    // UP B — Colossus Leap. A short armoured hop with the whole body as the hitbox. Deliberately
    // the worst recovery in the cast: little horizontal reach, no drift while helpless, and the
    // rise is over by frame 34 so it is trivially covered offstage.
    uspecial: {
      name: 'Colossus Leap', anim: 'uspecial', special: true, helpless: true,
      total: 50,
      driftMul: 0.85, frictionMul: 0.7,
      gravityOff: [5, 14], gravityMul: 0.94,
      armor: { frames: [3, 20], threshold: 12 },
      arc: { from: -50, to: 120, radius: 1.20 },
      onStart(f) {
        f.jumpsUsed = f.stats.jumps;     // no double jump after up-B
        f.fastFalling = false;
        f.vy = Math.max(f.vy, 0);
        quake(f, 'leapCrouch', 0, 0.3, 0.9);
      },
      onFrame(f, frame) {
        if (frame === 5) quake(f, 'leapBurst', 0, 0.2, 1.6);
        if (frame === 34) quake(f, 'leapApex', 0, 1.4, 0.6);
      },
      momentum: [
        { frame: 4, vx: 0, vy: 0, mode: 'set', airborne: true },
        { frame: 5, vx: 6.4, vy: 16.2, mode: 'set', airborne: true },
        { frame: 36, vx: 2.4, mode: 'set' },
      ],
      hitboxes: [
        { // the launch — shoulder and horns, strongest on the way up
          frames: [5, 9], x: 0.16, y: 1.34, r: 0.86,
          damage: 12.0, angle: 88, bkb: 40, kbg: 62,
          effect: 'blunt', shieldDmg: 1.15, sfx: 'heavy', id: 'leap',
        },
        { // the body, riding up with him
          frames: [10, 20], x: 0.12, y: 1.20, r: 0.74,
          damage: 6.0, angle: 84, bkb: 28, kbg: 40,
          effect: 'blunt', shieldDmg: 0.85, sfx: 'mid', id: 'leapBody',
        },
      ],
    },

    // DOWN B — Bulwark Stance. 30 frames of heavy armour (absorbs anything under 17%), then a
    // release quake. Every hit the armour eats during the stance feeds chargeGlow, so the quake
    // scales with how hard you punished the read. Whiffing it is 62 frames of nothing.
    dspecial: {
      name: 'Bulwark Stance', anim: 'dspecial', special: true,
      total: 62, iasa: 56,
      frictionMul: 2.6, driftMul: 0.2, gravityMul: 0.8,
      charge: { maxFrames: 1, damageMul: 1.35 },  // the retaliation multiplier channel
      armor: { frames: TITAN_TUNING.stanceArmor, threshold: 17 },
      arc: { from: -10, to: 10, radius: 1.10 },
      onStart(f) {
        f.vx *= 0.25;
        f.chargeGlow = 0;
        f.mem.titanStanceHits = 0;
        quake(f, 'stanceSet', 0, 0.9, 1.0);
      },
      onFrame(f, frame) {
        if (frame === TITAN_TUNING.stanceQuakeFrame) {
          quake(f, 'stanceQuake', 0, 0.1, 1.4 + (f.chargeGlow || 0));
        }
        if (frame === TITAN_TUNING.stanceQuakeFrame + 8) f.chargeGlow = 0;
      },
      hitboxes: [{
        frames: [37, 41], x: 0.10, y: 0.55, r: 1.28,
        damage: 14.0, angle: 84, bkb: 44, kbg: 60,
        effect: 'fire', shieldDmg: 1.35, sfx: 'heavy', id: 'quake',
      }],
    },

    // ---------------------------------------------------------------- grab game
    // Slow grabs with enormous range. This is where the whole character cashes out.
    grab: {
      name: 'Ruin Grip', anim: 'grab', grounded: true, grab: true,
      total: 42, frictionMul: 1.7,
      hitboxes: [{
        frames: [8, 11], x: 1.16, y: 1.12, r: 0.50,
        damage: 0, angle: 0, bkb: 0, kbg: 0,
        effect: 'blunt', sfx: 'light', id: 'grab',
      }],
      onStart(f) { f.mem.titanCommandGrab = false; },
    },

    dashGrab: {
      name: 'Running Ruin Grip', anim: 'grab', grounded: true, grab: true,
      total: 54, frictionMul: 0.55,
      momentum: [{ frame: 1, vx: 7.2, mode: 'set' }, { frame: 14, vx: 1.4, mode: 'set' }],
      hitboxes: [{
        frames: [9, 13], x: 1.22, y: 1.10, r: 0.52,
        damage: 0, angle: 0, bkb: 0, kbg: 0,
        effect: 'blunt', sfx: 'light', id: 'grab',
      }],
      onStart(f) { f.mem.titanCommandGrab = false; },
    },

    // Hardest pummel in the game — mashing out of Titan costs you real damage.
    pummel: {
      name: 'Crushing Grip', anim: 'pummel',
      total: 19,
      hitboxes: [{
        frames: [6, 6], x: 1.00, y: 1.05, r: 0.34,
        damage: 3.0, angle: 90, bkb: 0, kbg: 0,
        effect: 'blunt', sfx: 'mid', id: 'pummel',
      }],
    },

    fthrow: {
      name: 'Boulder Pitch', anim: 'fthrow',
      total: 44,
      onFrame(f, frame) { if (frame === 15) quake(f, 'throwPitch', 0.9, 1.0, 1.2); },
      hitboxes: [{
        frames: [15, 15], x: 1.05, y: 1.05, r: 0.42,
        damage: 10.0, angle: 42, bkb: 62, kbg: 62,
        effect: 'blunt', sfx: 'heavy', id: 'fthrow',
      }],
    },

    // THE STOCK-TAKER. Kills at ~140% within a body-length of the ledge.
    bthrow: {
      name: 'Tombstone Throw', anim: 'bthrow',
      total: 50,
      onFrame(f, frame) { if (frame === 20) quake(f, 'throwTomb', -0.9, 1.0, 1.8); },
      hitboxes: [{
        frames: [20, 20], x: -1.00, y: 1.00, r: 0.42,
        damage: 11.0, angle: 40, bkb: 68, kbg: 71,
        effect: 'blunt', sfx: 'heavy', id: 'bthrow',
      }],
    },

    uthrow: {
      name: 'Sky Burial', anim: 'uthrow',
      total: 42,
      onFrame(f, frame) { if (frame === 14) quake(f, 'throwSky', 0.1, 1.8, 1.2); },
      hitboxes: [{
        frames: [14, 14], x: 0.18, y: 1.60, r: 0.42,
        damage: 9.0, angle: 88, bkb: 62, kbg: 60,
        effect: 'blunt', sfx: 'heavy', id: 'uthrow',
      }],
    },

    // The combo throw — low, flat and low-growth so utilt / uair actually reconnect at low %.
    dthrow: {
      name: 'Grave Slam', anim: 'dthrow',
      total: 46,
      onFrame(f, frame) { if (frame === 17) quake(f, 'throwGrave', 0.7, 0.15, 1.4); },
      hitboxes: [{
        frames: [17, 17], x: 0.72, y: 0.28, r: 0.42,
        damage: 8.0, angle: 70, bkb: 46, kbg: 44,
        effect: 'blunt', sfx: 'heavy', id: 'dthrow',
      }],
    },

    // ---------------------------------------------------------------- getups
    ledgeAttack: {
      name: 'Ledge Avalanche', anim: 'ledgeAttack', grounded: true,
      total: 62, invuln: [0, 21], frictionMul: 1.3,
      momentum: [{ frame: 20, vx: 2.6, mode: 'set' }],
      hitboxes: [{
        frames: [23, 26], x: 1.05, y: 0.66, r: 0.58,
        damage: 11.0, angle: 48, bkb: 40, kbg: 46,
        effect: 'blunt', shieldDmg: 1.1, sfx: 'heavy', id: 'ledgeAttack',
      }],
    },

    getupAttack: {
      name: 'Rising Rubble', anim: 'getupAttack', grounded: true,
      total: 56, invuln: [0, 23], frictionMul: 1.5,
      hitboxes: [
        {
          frames: [18, 21], x: 1.10, y: 0.50, r: 0.56,
          damage: 10.0, angle: 45, bkb: 40, kbg: 44,
          effect: 'blunt', shieldDmg: 1.05, sfx: 'heavy', id: 'getupAttack',
        },
        {
          frames: [22, 25], x: -1.10, y: 0.50, r: 0.56,
          damage: 10.0, angle: 45, bkb: 40, kbg: 44,
          effect: 'blunt', shieldDmg: 1.05, sfx: 'heavy', id: 'getupAttack',
        },
      ],
    },
  },
};

export default titan;
