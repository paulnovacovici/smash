// Tiny synchronous event bus. The SIM emits; VIEW layers (vfx/audio/ui/camera) subscribe.
// Sim behaviour must never depend on whether a listener exists.
class Bus {
  constructor() { this.map = new Map(); }
  on(type, fn) {
    if (!this.map.has(type)) this.map.set(type, new Set());
    this.map.get(type).add(fn);
    return () => this.off(type, fn);
  }
  off(type, fn) { this.map.get(type)?.delete(fn); }
  emit(type, data) {
    const s = this.map.get(type);
    if (s) for (const fn of s) fn(data);
    const a = this.map.get('*');
    if (a) for (const fn of a) fn(type, data);
  }
  clear() { this.map.clear(); }
}

export const Events = new Bus();
export default Events;

/**
 * Canonical event catalogue (payloads).  Add new types here so every consumer agrees.
 *
 *  hit          {attacker, victim, x, y, damage, angle, kb, dir, effect, hitlag, move, crit}
 *  shieldHit    {attacker, victim, x, y, damage, poke}
 *  parry        {defender, attacker, x, y}
 *  clank        {a, b, x, y}
 *  whiff        {fighter, move, x, y}
 *  swing        {fighter, move, x, y, arc}          — for trails/whoosh, on move startup->active
 *  chargeStart  {fighter, move}
 *  chargeTick   {fighter, move, t}                   — t in 0..1
 *  chargeRelease{fighter, move, t}
 *  jump         {fighter, x, y, kind:'ground'|'air'|'wall'}
 *  land         {fighter, x, y, vy, heavy:boolean}
 *  dash         {fighter, x, y, dir}
 *  turn         {fighter, x, y, dir}
 *  footstep     {fighter, x, y}
 *  airdodge     {fighter, x, y, dx, dy}
 *  roll         {fighter, x, y, dir}
 *  shieldBreak  {fighter, x, y}
 *  grab         {attacker, victim, x, y}
 *  throw        {attacker, victim, x, y, dir}
 *  ledgeGrab    {fighter, x, y, side}
 *  ko           {fighter, by, x, y, side:'left'|'right'|'top'|'bottom', speed}
 *  respawn      {fighter, x, y}
 *  stateChange  {fighter, from, to}
 *  matchStart   {fighters}
 *  matchEnd     {winner, standings}
 *  countdown    {n}
 *
 *  --- emitted by Projectile.js / Fighter.js, subscribed by vfx + audio ---
 *  projectileSpawn {p}
 *  projectileEnd   {p, reason:'expire'|'oob'|'ground'|'hit'|'shield'}
 *  reflect      {p, by}
 *  armorHit     {attacker, victim, x, y, damage}
 *  wallHit      {fighter, x, y, dir}
 *  ceilingHit   {fighter, x, y}
 *  fastfall     {fighter, x, y}
 *
 *  --- character-authored flourishes (payload is character-defined) ---
 *  charFx       {char, kind, fighter, ...}
 *  freeze       {victim, frames}
 *  blink        {fighter, fromX, fromY, toX, toY}
 */
