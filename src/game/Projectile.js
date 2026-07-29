// Projectile simulation (deterministic). Visuals are spawned by vfx/ off the 'projectileSpawn' event.
import { DT } from '../core/Config.js';
import { Events } from '../core/Events.js';
import * as KB from './Knockback.js';
import { bodyHurtbox, overlaps } from '../physics/Hit.js';

let _pid = 0;

export class Projectile {
  constructor(def) {
    Object.assign(this, {
      x: 0, y: 0, vx: 0, vy: 0, gravity: 0, life: 120, r: 0.25,
      damage: 6, angle: 361, bkb: 18, kbg: 60, effect: 'blunt',
      kind: 'generic', reflectable: true, destroyOnHit: true, hitsShield: true,
      owner: null, dead: false, age: 0, hitList: new Set(), spin: 0, rot: 0,
    }, def);
    this.pid = _pid++;
    this.prevX = this.x; this.prevY = this.y;
    Events.emit('projectileSpawn', { p: this });
  }

  step(world) {
    this.prevX = this.x; this.prevY = this.y;
    this.age++;
    this.vy -= this.gravity * DT;
    this.x += this.vx * DT;
    this.y += this.vy * DT;
    this.rot += this.spin * DT;

    this.onStep?.(this, world);

    if (this.age >= this.life) return this.destroy('expire');

    const b = world.stage.blast;
    if (this.x < b.left || this.x > b.right || this.y > b.top || this.y < b.bottom) return this.destroy('oob');

    if (this.groundStop) {
      for (const pl of world.stage.platforms) {
        if (pl.pass) continue;
        if (this.x < pl.x1 || this.x > pl.x2) continue;
        if (this.prevY >= pl.y && this.y <= pl.y) {
          this.y = pl.y;
          if (this.bounce) { this.vy = Math.abs(this.vy) * this.bounce; }
          else return this.destroy('ground');
        }
      }
    }

    const hb = { x: this.x, y: this.y, px: this.prevX, py: this.prevY, r: this.r };
    for (const f of world.fighters) {
      if (f === this.owner || f.state === 'dead' || f.state === 'respawn') continue;
      if (f.intangible > 0 || f.invuln > 0) continue;
      if (this.hitList.has(f.id)) continue;
      if (!overlaps(hb, bodyHurtbox(f))) continue;

      if (f.shielding && f.grounded) {
        if (!this.hitsShield) continue;
        f.shieldHealth -= this.damage * 0.9;
        f.setState('shieldStun'); f.shieldStunFrames = KB.shieldstun(this.damage);
        f.hitlag = KB.hitlag(this.damage);
        Events.emit('shieldHit', { attacker: this.owner, victim: f, x: this.x, y: this.y, damage: this.damage });
        if (f.shieldHealth <= 0) f.breakShield();
        if (this.destroyOnHit) return this.destroy('shield');
        continue;
      }

      const dir = f.x >= this.x ? 1 : -1;
      const angle = KB.resolveAngle(this.angle, f.grounded, 0);
      const kb = KB.knockback(this.damage, f.damage, f.weight, this.bkb, this.kbg);
      f.damage += this.damage;
      const lag = KB.hitlag(this.damage, { electric: this.effect === 'electric' });
      f.hitlag = lag; f.flash = 1;
      f._pendingLaunch = { kb, angle, dir, attacker: this.owner, effect: this.effect, damage: this.damage, tumble: KB.isTumble(kb) };
      f.lastHitBy = this.owner;
      this.hitList.add(f.id);
      Events.emit('hit', {
        attacker: this.owner, victim: f, x: this.x, y: this.y, damage: this.damage,
        angle, kb, dir, effect: this.effect, hitlag: lag, move: this.kind, projectile: true,
      });
      if (this.destroyOnHit) return this.destroy('hit');
    }
    return true;
  }

  destroy(reason) {
    if (this.dead) return false;
    this.dead = true;
    Events.emit('projectileEnd', { p: this, reason });
    return false;
  }

  /** Flip ownership + direction (for reflectors). */
  reflect(byFighter) {
    if (!this.reflectable) return;
    this.vx *= -1.3; this.vy *= 1.1;
    this.owner = byFighter;
    this.damage *= 1.4;
    this.hitList.clear();
    Events.emit('reflect', { p: this, by: byFighter });
  }
}

export default Projectile;
