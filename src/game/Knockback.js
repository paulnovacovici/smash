// Knockback / hitstun / shield maths. Pure functions — trivially unit-testable.
import { CFG } from '../core/Config.js';

const K = CFG.kb;

/**
 * Ultimate-style knockback.
 * @param damageDealt  damage of the hit (after stale/charge multipliers)
 * @param victimDamage victim's damage % BEFORE the hit is applied
 * @param weight       victim weight
 * @param base         move base knockback (BKB)
 * @param growth       move knockback growth (KBG), 100 = default
 * @param mods         { crouchCancel, chargeMul, staleMul }
 * @returns knockback units
 */
export function knockback(damageDealt, victimDamage, weight, base, growth, mods = {}) {
  const d = victimDamage + damageDealt * 0.5; // half the fresh damage counts (as in Smash)
  const p = damageDealt;
  let kb = (((p / 10 + (p * d) / 20) * (200 / (weight + 100)) * 1.4 + 18) * (growth / 100)) + base;
  if (mods.crouchCancel) kb *= 0.85;
  return Math.max(0, kb);
}

/** Frames the victim is stuck in hitstun. */
export function hitstun(kb) {
  return Math.floor(kb * K.hitstunPerKB);
}

/** Frames both fighters freeze on contact. */
export function hitlag(damage, { crouch = false, charge = 0, electric = false } = {}) {
  let f = K.hitlagBase + damage * K.hitlagPerDamage;
  if (electric) f *= 1.5;
  if (charge > 0) f *= 1 + charge * (K.smashChargeHitlagMul - 1);
  if (crouch) f *= K.hitlagCrouchMul;
  return Math.max(1, Math.round(f));
}

/** Launch velocity in units/sec from knockback + angle (deg) + facing dir. */
export function launchVelocity(kb, angleDeg, dir) {
  const speed = kb * K.scale;
  const a = (angleDeg * Math.PI) / 180;
  return { x: Math.cos(a) * speed * dir, y: Math.sin(a) * speed };
}

/**
 * Directional Influence — rotate the launch angle by up to diMaxDeg based on the
 * component of the stick perpendicular to the launch trajectory.
 */
export function applyDI(angleDeg, dir, stickX, stickY) {
  const mag = Math.hypot(stickX, stickY);
  if (mag < 0.25) return angleDeg;
  const a = (angleDeg * Math.PI) / 180;
  // launch vector in world space
  const lx = Math.cos(a) * dir, ly = Math.sin(a);
  const sx = stickX / mag, sy = stickY / mag;
  const cross = lx * sy - ly * sx;          // perpendicular component, signed
  const perp = Math.min(1, Math.abs(cross));
  const delta = Math.sign(cross) * perp * perp * K.diMaxDeg;
  // rotating world-space CCW; convert back into "facing" space
  return angleDeg + delta * dir;
}

/** Angle after Sakurai-angle (361) resolution: shallow when grounded, 44deg airborne. */
export function resolveAngle(angleDeg, victimGrounded, kb) {
  if (angleDeg !== 361) return angleDeg;
  if (!victimGrounded) return 44;
  return kb < 60 ? 0 : 44;
}

/** Shieldstun frames for a hit of `damage` on shield. */
export function shieldstun(damage) {
  return Math.max(1, Math.round(CFG.shield.shieldstunBase + damage * CFG.shield.shieldstunPerDamage));
}

/** Shield pushback (units) applied to attacker/defender. */
export function shieldPush(damage, isAttacker) {
  return (isAttacker ? 0.035 : 0.06) * damage;
}

/** Stale-move multiplier from a queue of the last N move ids. */
export function staleMul(queue, moveId) {
  let count = 0;
  for (let i = 0; i < queue.length; i++) if (queue[i] === moveId) count++;
  if (count === 0) return 1.05;                 // freshness bonus
  const step = (1 - CFG.kb.staleMinMul) / CFG.kb.staleQueue;
  return Math.max(CFG.kb.staleMinMul, 1 - count * step * 1.6);
}

/** Is this KB enough to send the victim into tumble (no fast getup)? */
export const isTumble = (kb) => kb >= CFG.kb.tumbleKB;
