// Central tunables. Sim units: 1 unit ~= 1 meter. Time in seconds; move data in 60fps frames.
// NOTHING in the sim may read Math.random — use core/Rand.js.

export const DT = 1 / 60;
export const FPS = 60;

export const CFG = {
  // ---- world ----
  // Calibrated with tools/balance.mjs: an uncharged 17% fsmash (bkb 28, kbg 96, 40deg) kills a
  // weight-100 fighter at ~119% centre-stage, a 16% usmash at ~103%, and a 3% jab never kills.
  blastZone: { left: -23, right: 23, top: 17, bottom: -13 },
  respawnHeight: 11,

  // ---- default fighter physics (characters override via stats) ----
  fighter: {
    width: 0.62,          // ECB half-width * 2
    height: 1.68,
    weight: 100,          // 60 (feather) .. 130 (heavy)
    gravity: 42,          // u/s^2
    maxFall: 17,
    fastFallMul: 1.55,
    walkSpeed: 4.6,
    dashSpeed: 9.2,
    runSpeed: 8.4,
    airSpeed: 5.6,
    airAccel: 28,
    airFriction: 1.2,
    groundFriction: 26,
    jumpVel: 15.4,        // ~2.8u full hop
    shortHopMul: 0.68,    // ~1.3u hop, ~30 frames of airtime — enough to land an aerial
    doubleJumpVel: 14.2,
    jumps: 2,
    dashFrames: 12,
    jumpsquat: 4,         // frames
    landLag: 3,
  },

  // ---- knockback / hitstun ----
  kb: {
    // Ultimate-style: ((((p/10 + p*d/20) * (200/(w+100)) * 1.4) + 18) * s/100) + b
    scale: 0.36,          // KB units -> u/s launch speed
    hitstunPerKB: 0.40,   // frames of hitstun per KB unit
    tumbleKB: 80,
    launchDecel: 70,      // u/s^2 LINEAR knockback decay during hitstun (Smash-style, not drag)
    launchGravityMul: 1.0,
    diMaxDeg: 18,
    sdiPerInput: 0.12,    // units of position nudge per SDI input during hitlag
    hitlagBase: 6,
    hitlagPerDamage: 0.65,
    hitlagCrouchMul: 0.67,
    smashChargeHitlagMul: 1.15,
    staleQueue: 9,        // stale-move queue length
    staleMinMul: 0.69,
  },

  // ---- shield / defense ----
  shield: {
    maxHealth: 50,
    regenPerFrame: 0.13,
    decayPerFrame: 0.28,
    damageMul: 0.7,
    shieldstunBase: 2,
    shieldstunPerDamage: 0.32,
    breakStun: 180,
    parryWindow: 4,       // frames from shield press
    parryFreeze: 22,
    powershieldReflect: true,
    airdodgeFrames: 32,
    airdodgeInvuln: [3, 20],
    airdodgeSpeed: 11,
    airdodgeLandingLag: 10,
    rollFrames: 30,
    rollInvuln: [4, 18],
    rollDist: 3.4,
    spotdodgeFrames: 22,
    spotdodgeInvuln: [3, 15],
    ledgeInvuln: 40,
  },

  // ---- grab / throw ----
  grab: { startup: 6, active: 3, recovery: 22, holdFrames: 90, mashPerInput: 6, throwWindow: 60 },

  // ---- match ----
  match: { stocks: 3, respawnInvuln: 120, respawnPlatformFrames: 180, koFreeze: 34 },

  // ---- feel / juice (view layer reads these; sim is unaffected) ----
  juice: {
    hitstopScaleMax: 1.9,
    shakeOnHit: 0.55,
    shakeOnKO: 1.6,
    zoomPunch: 0.12,
    koFlashMs: 260,
    slowmoOnKOms: 620,
    slowmoFactor: 0.28,
  },
};

export default CFG;
