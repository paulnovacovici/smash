// Match rules + the world container the sim steps against.
import { CFG, DT } from '../core/Config.js';
import { Events } from '../core/Events.js';
import { Fighter } from './Fighter.js';
import { buildCollision, outOfBounds, blastSide } from '../physics/Physics.js';

export const PHASE = { COUNTDOWN: 'countdown', PLAYING: 'playing', KO_FREEZE: 'koFreeze', OVER: 'over' };

export class Match {
  constructor({ stage, roster, stocks = CFG.match.stocks, timeLimit = 0 }) {
    this.stage = stage;
    this.col = buildCollision(stage);
    this.stocks = stocks;
    this.timeLimit = timeLimit;      // seconds, 0 = unlimited
    this.elapsed = 0;
    this.frame = 0;
    this.phase = PHASE.COUNTDOWN;
    this.countdown = 180;
    this.projectiles = [];
    this.standings = [];
    this.winner = null;
    this.koFreeze = 0;

    this.fighters = roster.map((entry, i) => {
      const sp = stage.spawns[i % stage.spawns.length];
      const f = new Fighter(entry.char, {
        port: i, x: sp.x, y: sp.y, facing: sp.x > 0 ? -1 : 1, stocks,
      });
      f.cpu = entry.cpu || null;
      f.slot = entry.slot ?? i;      // which input slot drives it
      return f;
    });

    this.world = {
      col: this.col,
      stage: this.stage,
      fighters: this.fighters,
      projectiles: this.projectiles,
      match: this,
      spawnProjectile: (p) => this.projectiles.push(p),
    };
  }

  get alive() { return this.fighters.filter((f) => f.stocks > 0); }

  /** One fixed 60Hz tick. `inputs` is an array of InputState indexed by fighter. */
  step(inputs) {
    this.frame++;
    this.elapsed += DT;

    if (this.phase === PHASE.COUNTDOWN) {
      this.countdown--;
      if (this.countdown % 60 === 0 && this.countdown > 0) Events.emit('countdown', { n: this.countdown / 60 });
      if (this.countdown <= 0) { this.phase = PHASE.PLAYING; Events.emit('matchStart', { fighters: this.fighters }); }
      // fighters still fall onto the stage during the countdown
    }

    if (this.koFreeze > 0) { this.koFreeze--; }

    for (let i = 0; i < this.fighters.length; i++) {
      const f = this.fighters[i];
      if (f.stocks <= 0 && f.state === 'dead') continue;
      const input = inputs[i];
      if (this.phase === PHASE.COUNTDOWN && f.grounded) {
        // idle lock-in during countdown
        f.step(NEUTRAL, this.world);
        continue;
      }
      f.step(input, this.world);
    }

    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const p = this.projectiles[i];
      p.step(this.world);
      if (p.dead) this.projectiles.splice(i, 1);
    }

    // blast zones
    for (const f of this.fighters) {
      if (f.state === 'dead' || f.state === 'respawn') continue;
      if (outOfBounds(f, this.stage.blast)) {
        f.kill(blastSide(f, this.stage.blast), this.world);
        this.koFreeze = CFG.match.koFreeze;
        this.checkEnd();
      }
    }

    if (this.timeLimit > 0 && this.elapsed >= this.timeLimit && this.phase === PHASE.PLAYING) this.end();
  }

  checkEnd() {
    const alive = this.alive;
    if (alive.length <= 1 && this.phase === PHASE.PLAYING) this.end();
  }

  end() {
    if (this.phase === PHASE.OVER) return;
    this.phase = PHASE.OVER;
    this.standings = [...this.fighters].sort((a, b) => (b.stocks - a.stocks) || (a.damage - b.damage));
    this.winner = this.standings[0];
    Events.emit('matchEnd', { winner: this.winner, standings: this.standings });
  }
}

// a permanently-neutral input for scripted moments
const NEUTRAL = {
  x: 0, y: 0, px: 0, py: 0, cx: 0, cy: 0, smashX: 0, smashY: 0, mag: 0, dirX: 0, dirY: 0, runX: 0,
  down: {}, prev: {}, buffer: {},
  pressed: () => false, released: () => false, consume: () => false, peek: () => false, cDir: () => null,
};
export { NEUTRAL };

export default Match;
