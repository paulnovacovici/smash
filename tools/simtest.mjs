#!/usr/bin/env node
// Headless simulation tests — no three.js, no DOM. Validates physics, the fighter state
// machine, knockback maths and match rules.   run:  node tools/simtest.mjs
import { CFG, DT } from '../src/core/Config.js';
import { setSeed } from '../src/core/Rand.js';
import { SKYFORGE } from '../src/game/Stage.js';
import { Fighter, S } from '../src/game/Fighter.js';
import { Match, NEUTRAL } from '../src/game/Match.js';
import { buildCollision, outOfBounds, blastSide } from '../src/physics/Physics.js';
import { Events } from '../src/core/Events.js';
import * as KB from '../src/game/Knockback.js';

let pass = 0, fail = 0;
const failures = [];
function ok(name, cond, extra = '') {
  if (cond) { pass++; } else { fail++; failures.push(`${name} ${extra}`); }
}
function near(name, got, want, tol, extra = '') {
  ok(name, Math.abs(got - want) <= tol, `got ${(+got).toFixed(3)} want ${want}+/-${tol} ${extra}`);
}

// ---------------------------------------------------------------- test input
function mkInput(over = {}) {
  const i = {
    x: 0, y: 0, px: 0, py: 0, cx: 0, cy: 0, smashX: 0, smashY: 0,
    down: {}, prev: {}, buffer: {}, shieldAnalog: 0,
    get mag() { return Math.hypot(this.x, this.y); },
    get dirX() { return Math.abs(this.x) > 0.22 ? Math.sign(this.x) : 0; },
    get dirY() { return Math.abs(this.y) > 0.22 ? Math.sign(this.y) : 0; },
    get runX() { return Math.abs(this.x) > 0.62 ? Math.sign(this.x) : 0; },
    pressed(b) { return !!this.down[b] && !this.prev[b]; },
    released(b) { return !this.down[b] && !!this.prev[b]; },
    consume(b) { if (this.buffer[b] > 0) { this.buffer[b] = 0; return true; } return false; },
    peek(b) { return this.buffer[b] > 0; },
    cDir() { const m = Math.hypot(this.cx, this.cy); if (m < 0.6) return null; return Math.abs(this.cx) > Math.abs(this.cy) ? (this.cx > 0 ? 'right' : 'left') : (this.cy > 0 ? 'up' : 'down'); },
  };
  return Object.assign(i, over);
}
function press(i, b) { i.down[b] = true; i.buffer[b] = 8; }
function release(i, b) { i.down[b] = false; }

// ---------------------------------------------------------------- dummy character
const DUMMY = {
  id: 'dummy', name: 'Dummy',
  stats: {},
  design: { palette: {} },
  moves: {
    jab1: { total: 16, hitboxes: [{ frames: [3, 5], x: 0.7, y: 1.0, r: 0.4, damage: 3, angle: 361, bkb: 12, kbg: 30, effect: 'blunt' }] },
    ftilt: { total: 28, hitboxes: [{ frames: [7, 9], x: 1.0, y: 1.0, r: 0.5, damage: 9, angle: 361, bkb: 24, kbg: 82, effect: 'blunt' }] },
    fsmash: {
      total: 46, charge: { maxFrames: 60, damageMul: 1.38 },
      hitboxes: [{ frames: [14, 17], x: 1.25, y: 1.05, r: 0.55, damage: 17, angle: 40, bkb: 28, kbg: 96, effect: 'blunt' }],
    },
    nair: { total: 34, aerial: true, landingLag: 8, autoCancel: [3, 30], hitboxes: [{ frames: [6, 12], x: 0.5, y: 0.95, r: 0.75, damage: 8, angle: 361, bkb: 12, kbg: 78 }] },
    uspecial: { total: 40, special: true, helpless: true, momentum: [{ frame: 4, vy: 16, mode: 'set', airborne: true }] },
    // two distinct hitbox `id` groups -> must connect twice (ARCHITECTURE.md 3.1)
    multi: {
      total: 44,
      hitboxes: [
        { frames: [5, 7], x: 0.7, y: 1.0, r: 0.5, damage: 3, angle: 90, bkb: 8, kbg: 18, id: 'a' },
        { frames: [16, 18], x: 0.7, y: 1.0, r: 0.5, damage: 4, angle: 45, bkb: 20, kbg: 60, id: 'b' },
      ],
    },
    // sweetspot / sourspot share one id -> must connect only once
    sweet: {
      total: 30,
      hitboxes: [
        { frames: [6, 9], x: 0.5, y: 1.3, r: 0.35, damage: 12, angle: 45, bkb: 25, kbg: 90, id: 'main' },
        { frames: [6, 9], x: 0.9, y: 0.9, r: 0.6, damage: 7, angle: 45, bkb: 20, kbg: 70, id: 'main' },
      ],
    },
    getupAttack: { total: 30, hitboxes: [{ frames: [8, 12], x: 0.8, y: 0.6, r: 0.75, damage: 7, angle: 361, bkb: 20, kbg: 70 }] },
    grab: { total: 30, hitboxes: [{ frames: [6, 8], x: 0.75, y: 1.0, r: 0.5, damage: 0, angle: 0, bkb: 0, kbg: 0 }] },
    pummel: { total: 14, hitboxes: [{ frames: [3, 3], x: 0, y: 1.0, r: 0.3, damage: 2, angle: 90, bkb: 0, kbg: 0 }] },
    fthrow: { total: 34, hitboxes: [{ frames: [12, 12], x: 0, y: 1.0, r: 0.3, damage: 9, angle: 45, bkb: 60, kbg: 72 }] },
    bthrow: { total: 36, hitboxes: [{ frames: [14, 14], x: 0, y: 1.0, r: 0.3, damage: 11, angle: 42, bkb: 62, kbg: 78 }] },
    uthrow: { total: 32, hitboxes: [{ frames: [11, 11], x: 0, y: 1.0, r: 0.3, damage: 8, angle: 88, bkb: 55, kbg: 70 }] },
    dthrow: { total: 34, hitboxes: [{ frames: [13, 13], x: 0, y: 1.0, r: 0.3, damage: 7, angle: 70, bkb: 45, kbg: 60 }] },
  },
};

const world = () => {
  const col = buildCollision(SKYFORGE);
  const fighters = [];
  return { col, stage: SKYFORGE, fighters, spawnProjectile() {} };
};
function spawn(w, x = 0, y = 3, facing = 1) {
  const f = new Fighter(DUMMY, { x, y, facing, port: w.fighters.length });
  w.fighters.push(f);
  return f;
}
function run(f, w, n, input = mkInput()) {
  for (let i = 0; i < n; i++) {
    for (const b of Object.keys(input.buffer)) if (input.buffer[b] > 0) input.buffer[b]--;
    for (const b of Object.keys(input.down)) input.prev[b] = input.down[b];
    f.step(input, w);
  }
}
function runAll(w, n, inputs) {
  for (let i = 0; i < n; i++) {
    w.fighters.forEach((f, k) => {
      const input = inputs[k] || mkInput();
      for (const b of Object.keys(input.buffer)) if (input.buffer[b] > 0) input.buffer[b]--;
      for (const b of Object.keys(input.down)) input.prev[b] = input.down[b];
      f.step(input, w);
    });
  }
}

setSeed(1234);

// ================================================================ 1. gravity + landing
{
  const w = world(); const f = spawn(w, 0, 4);
  run(f, w, 120);
  ok('falls and lands on main platform', f.grounded === true, `y=${f.y} state=${f.state}`);
  near('lands at y=0', f.y, 0, 0.01);
  ok('is idle after landing', [S.IDLE, S.LAND, S.LAND_LAG].includes(f.state), f.state);
}

// ================================================================ 2. jump height
{
  const w = world(); const f = spawn(w, 0, 0.0);
  f.grounded = true; f.setState(S.IDLE);
  const i = mkInput(); press(i, 'jump');
  let peak = 0;
  for (let n = 0; n < 90; n++) {
    run(f, w, 1, i);
    if (n === 2) release(i, 'jump'); // hold released after jumpsquat -> still full since read at squat end
    peak = Math.max(peak, f.y);
  }
  ok('full/short hop leaves the ground', peak > 1.2, `peak=${peak.toFixed(2)}`);
  ok('returns to the ground', f.grounded, `y=${f.y.toFixed(2)}`);

  const w2 = world(); const f2 = spawn(w2, 0, 0); f2.grounded = true; f2.setState(S.IDLE);
  const i2 = mkInput(); press(i2, 'jump'); i2.down.jump = true;
  let peak2 = 0;
  for (let n = 0; n < 90; n++) { run(f2, w2, 1, i2); peak2 = Math.max(peak2, f2.y); }
  ok('full hop is higher than 2.2u', peak2 > 2.2, `peak=${peak2.toFixed(2)}`);
  ok('full hop is under 4.5u', peak2 < 4.5, `peak=${peak2.toFixed(2)}`);
  ok('full hop > short hop', peak2 > peak, `${peak2.toFixed(2)} vs ${peak.toFixed(2)}`);
}

// ================================================================ 3. double jump + air drift
{
  const w = world(); const f = spawn(w, 0, 5);
  const i = mkInput();
  run(f, w, 4, i);
  press(i, 'jump');
  run(f, w, 2, i);
  ok('double jump used in air', f.jumpsUsed === 1, `jumpsUsed=${f.jumpsUsed}`);
  ok('double jump gives upward velocity', f.vy > 8, `vy=${f.vy.toFixed(2)}`);
  const i2 = mkInput({ x: 1 });
  const x0 = f.x;
  run(f, w, 30, i2);
  ok('air drift moves right', f.x > x0 + 0.5, `dx=${(f.x - x0).toFixed(2)}`);
}

// ================================================================ 4. soft platform pass-through
{
  const w = world(); const f = spawn(w, 3.5, 6);
  run(f, w, 60);
  near('lands on right soft platform', f.y, 3.0, 0.01, `state=${f.state}`);
  // drop through
  const i = mkInput({ y: -1, smashY: -1 });
  run(f, w, 2, i);
  ok('drops through soft platform', f.y < 3.0, `y=${f.y.toFixed(2)}`);
  run(f, w, 90);
  near('then lands on the main platform', f.y, 0, 0.01);
}

// ================================================================ 5. jump-through from below
{
  const w = world(); const f = spawn(w, 3.5, 0.0);
  f.grounded = true; f.setState(S.IDLE);
  const i = mkInput(); press(i, 'jump'); i.down.jump = true;
  run(f, w, 60, i);
  ok('passes up through and lands on the soft platform', Math.abs(f.y - 3.0) < 0.01 || f.y > 2.9,
    `y=${f.y.toFixed(2)}`);
}

// ================================================================ 6. walls + ledge grab
{
  const w = world(); const f = spawn(w, 8.6 + 0.5, 1.5, -1);
  f.vy = -1;
  run(f, w, 40);
  ok('grabs the ledge when falling beside it', [S.LEDGE_HANG, S.LEDGE_CATCH].includes(f.state),
    `state=${f.state} x=${f.x.toFixed(2)} y=${f.y.toFixed(2)}`);
  if (f.ledge) {
    ok('faces the stage on the ledge', f.facing === -1, `facing=${f.facing}`);
    const i = mkInput({ y: 1 });
    run(f, w, 6, i);
    ok('ledge getup puts you on stage', f.grounded && Math.abs(f.x) < 8.6, `x=${f.x.toFixed(2)} y=${f.y.toFixed(2)}`);
  }
}

// ================================================================ 7. blast zone detection
{
  const w = world(); const f = spawn(w, 0, 3);
  ok('in bounds at the centre', !outOfBounds(f, SKYFORGE.blast));
  f.x = SKYFORGE.blast.right + 1;
  ok('out of bounds past the right blast zone', outOfBounds(f, SKYFORGE.blast));
  ok('reports the right side', blastSide(f, SKYFORGE.blast) === 'right');
  f.x = 0; f.y = SKYFORGE.blast.top + 1;
  ok('out of bounds above the top blast zone', outOfBounds(f, SKYFORGE.blast));
  f.y = SKYFORGE.blast.bottom - f.h - 1;
  ok('out of bounds below the bottom blast zone', outOfBounds(f, SKYFORGE.blast));
}

// ================================================================ 8. knockback maths
{
  const w = CFG.fighter.weight;
  const kb0 = KB.knockback(17, 0, w, 28, 96);
  const kb100 = KB.knockback(17, 100, w, 28, 96);
  ok('knockback grows with damage', kb100 > kb0 * 2, `${kb0.toFixed(1)} -> ${kb100.toFixed(1)}`);
  const light = KB.knockback(17, 100, 75, 28, 96);
  const heavy = KB.knockback(17, 100, 130, 28, 96);
  ok('lighter fighters fly further', light > heavy, `${light.toFixed(1)} vs ${heavy.toFixed(1)}`);
  ok('hitstun scales with knockback', KB.hitstun(kb100) > KB.hitstun(kb0));
  ok('hitlag is sane', KB.hitlag(17) >= 12 && KB.hitlag(17) <= 24, `${KB.hitlag(17)}`);
  const v = KB.launchVelocity(kb100, 45, 1);
  ok('launch velocity is positive up+right at 45deg', v.x > 0 && v.y > 0, JSON.stringify(v));
  ok('stale queue reduces damage', KB.staleMul(['ftilt', 'ftilt', 'ftilt'], 'ftilt') < KB.staleMul([], 'ftilt'));
  const di = KB.applyDI(45, 1, 0, -1);
  ok('DI changes the angle', Math.abs(di - 45) > 1, `${di.toFixed(1)}`);
  ok('DI is bounded', Math.abs(di - 45) <= CFG.kb.diMaxDeg + 0.01, `${di.toFixed(1)}`);
}

// ================================================================ 9. attack connects + damage
{
  const w = world();
  const a = spawn(w, -0.6, 0, 1);
  const b = spawn(w, 0.3, 0, -1);
  a.grounded = b.grounded = true; a.setState(S.IDLE); b.setState(S.IDLE);
  runAll(w, 2, [mkInput(), mkInput()]);
  a.startMove('ftilt');
  runAll(w, 14, [mkInput(), mkInput()]);
  ok('ftilt damages the target', b.damage > 0, `dmg=${b.damage}`);
  ok('both fighters enter hitlag', a.hitlag > 0 || b.hitlag > 0 || b.hitstun > 0 || b.state === S.HITSTUN,
    `aLag=${a.hitlag} bLag=${b.hitlag} bStun=${b.hitstun}`);
  runAll(w, 40, [mkInput(), mkInput()]);
  ok('target is launched away from the attacker', b.x > 0.3, `bx=${b.x.toFixed(2)}`);
}

// ================================================================ 10. no double-hit from one hitbox
{
  const w = world();
  const a = spawn(w, -0.6, 0, 1);
  const b = spawn(w, 0.3, 0, -1);
  a.grounded = b.grounded = true; a.setState(S.IDLE); b.setState(S.IDLE);
  a.startMove('ftilt');
  runAll(w, 40, [mkInput(), mkInput()]);
  const d = b.damage;
  ok('a single-hitbox move hits exactly once', d > 8 && d < 12, `dmg=${d.toFixed(1)}`);
}

// ================================================================ 11. shield blocks damage
{
  const w = world();
  const a = spawn(w, -0.6, 0, 1);
  const b = spawn(w, 0.3, 0, -1);
  a.grounded = b.grounded = true; a.setState(S.IDLE); b.setState(S.IDLE);
  const shieldIn = mkInput(); shieldIn.down.shield = true;
  runAll(w, 4, [mkInput(), shieldIn]);
  ok('shield state entered', b.shielding === true, `state=${b.state}`);
  const hpBefore = b.shieldHealth;
  a.startMove('ftilt');
  runAll(w, 16, [mkInput(), shieldIn]);
  ok('shielded hit deals no damage', b.damage === 0, `dmg=${b.damage}`);
  ok('shield health drops', b.shieldHealth < hpBefore, `${hpBefore} -> ${b.shieldHealth}`);
}

// ================================================================ 12. kill percent envelope
// A "kill" is crossing a blast zone WHILE STILL IN HITSTUN — anything later is survivable
// with a recovery. Mirrors Fighter.stepHitstun exactly.
function killPercent(dmg, bkb, kbg, angle, { weight = CFG.fighter.weight, x0 = 0, y0 = 0 } = {}) {
  const B = CFG.blastZone, H = CFG.fighter.height, G = CFG.fighter.gravity;
  for (let d = 0; d <= 320; d++) {
    const kb = KB.knockback(dmg, d, weight, bkb, kbg);
    const ang = KB.resolveAngle(angle, true, kb);
    const v = KB.launchVelocity(kb, ang, 1);
    let x = x0, y = y0, vx = v.x, vy = v.y;
    const stun = KB.hitstun(kb);
    for (let t = 0; t < stun; t++) {
      const s = Math.hypot(vx, vy);
      if (s > 0) { const ns = Math.max(0, s - CFG.kb.launchDecel * DT); vx *= ns / s; vy *= ns / s; }
      vy -= G * DT;
      if (vy < -CFG.fighter.maxFall * 1.35) vy = -CFG.fighter.maxFall * 1.35;
      x += vx * DT; y += vy * DT;
      if (y < 0 && x > -8.6 && x < 8.6) { y = 0; vy = 0; }
      if (x < B.left || x > B.right || y > B.top || y + H < B.bottom) return d;
    }
  }
  return null;
}
{
  const fsmash = killPercent(17, 28, 96, 40);
  const usmash = killPercent(16, 30, 100, 88);
  const jab = killPercent(3, 12, 30, 361);
  const light = killPercent(17, 28, 96, 40, { weight: 75 });
  const heavy = killPercent(17, 28, 96, 40, { weight: 130 });
  ok('uncharged fsmash kills between 95% and 140%', fsmash >= 95 && fsmash <= 140, `${fsmash}%`);
  ok('usmash kills between 85% and 130%', usmash >= 85 && usmash <= 130, `${usmash}%`);
  ok('jab never kills before 250%', jab === null || jab > 250, `${jab}`);
  ok('lightweights die earlier than heavyweights', light < heavy, `${light}% vs ${heavy}%`);
  ok('the light/heavy spread is 25-50%', heavy - light >= 25 && heavy - light <= 50, `${heavy - light}`);
}

// ================================================================ 13. match rules
{
  const roster = [{ char: DUMMY }, { char: DUMMY }];
  const m = new Match({ stage: SKYFORGE, roster, stocks: 2 });
  m.phase = 'playing'; m.countdown = 0;
  const inputs = [mkInput(), mkInput()];
  for (let i = 0; i < 60; i++) m.step(inputs);
  ok('match fighters land on the stage', m.fighters.every((f) => f.grounded), m.fighters.map((f) => f.y.toFixed(2)).join(','));
  m.fighters[1].x = 100;
  m.step(inputs);
  ok('KO decrements a stock', m.fighters[1].stocks === 1, `stocks=${m.fighters[1].stocks}`);
  m.fighters[1].stocks = 0;
  m.fighters[1].x = 100;
  m.checkEnd();
  ok('match ends when one fighter is left', m.phase === 'over', m.phase);
  ok('winner is fighter 0', m.winner === m.fighters[0]);
}

// ================================================================ 14. determinism
{
  const sig = () => {
    setSeed(99);
    const w = world();
    const a = spawn(w, -1, 2, 1); const b = spawn(w, 1, 0, -1);
    const ia = mkInput({ x: 1 }); const ib = mkInput({ x: -1 });
    press(ia, 'attack');
    runAll(w, 200, [ia, ib]);
    return `${a.x.toFixed(6)},${a.y.toFixed(6)},${b.x.toFixed(6)},${b.damage.toFixed(4)}`;
  };
  ok('simulation is deterministic', sig() === sig());
}

// ================================================================ 15. aerial landing lag + autocancel
{
  const w = world(); const f = spawn(w, 0, 2.0);
  run(f, w, 2);
  f.startMove('nair');
  run(f, w, 90);
  ok('aerial resolves and the fighter is actionable again', f.grounded && [S.IDLE, S.LAND, S.LAND_LAG].includes(f.state), f.state);
}

// ================================================================ 16. grab -> throw
{
  const w = world();
  const a = spawn(w, -0.5, 0, 1);
  const b = spawn(w, 0.35, 0, -1);
  a.grounded = b.grounded = true; a.setState(S.IDLE); b.setState(S.IDLE);
  runAll(w, 2, [mkInput(), mkInput()]);
  a.startMove('grab');
  runAll(w, 10, [mkInput(), mkInput()]);
  ok('grab connects', a.grabbing === b && b.grabbedBy === a, `aState=${a.state} bState=${b.state}`);
  ok('victim enters the grabbed state', b.state === S.GRABBED, b.state);
  ok('a grab deals no damage by itself', b.damage === 0, `dmg=${b.damage}`);

  // pummel
  const atk = mkInput(); press(atk, 'attack');
  runAll(w, 6, [atk, mkInput()]);
  ok('pummel damages the victim', b.damage > 0, `dmg=${b.damage}`);
  runAll(w, 14, [mkInput(), mkInput()]);
  ok('pummel returns to holding', a.grabbing === b, `aState=${a.state}`);

  // forward throw
  const fwd = mkInput({ x: 1 });
  runAll(w, 30, [fwd, mkInput()]);
  ok('throw releases the victim', a.grabbing === null && b.grabbedBy === null, `aState=${a.state} bState=${b.state}`);
  ok('throw damages the victim', b.damage > 5, `dmg=${b.damage}`);
  runAll(w, 20, [mkInput(), mkInput()]);
  ok('thrown victim is launched forward', b.x > 0.5, `bx=${b.x.toFixed(2)}`);
  ok('grabber recovers to a normal state', ![S.THROW, S.GRAB_HOLD].includes(a.state), a.state);
}

// ================================================================ 17. grab escape by mashing
{
  const w = world();
  const a = spawn(w, -0.5, 0, 1);
  const b = spawn(w, 0.35, 0, -1);
  a.grounded = b.grounded = true; a.setState(S.IDLE); b.setState(S.IDLE);
  runAll(w, 2, [mkInput(), mkInput()]);
  a.startMove('grab');
  runAll(w, 10, [mkInput(), mkInput()]);
  ok('grabbed before mashing', b.state === S.GRABBED, b.state);
  // step manually so prev is snapshotted BEFORE the new button state, exactly as
  // InputManager.poll() does — otherwise pressed() can never fire.
  const mash = mkInput();
  const idle = mkInput();
  for (let i = 0; i < 40; i++) {
    mash.prev.attack = mash.down.attack;
    mash.down.attack = i % 2 === 0;
    if (mash.down.attack && !mash.prev.attack) mash.buffer.attack = 8;
    else if (mash.buffer.attack > 0) mash.buffer.attack--;
    a.step(idle, w);
    b.step(mash, w);
  }
  ok('mashing escapes the grab', b.grabbedBy === null && a.grabbing === null, `bState=${b.state}`);
}

// ================================================================ 18. multi-hit id groups
{
  const w = world();
  const a = spawn(w, -0.55, 0, 1);
  const b = spawn(w, 0.3, 0, -1);
  a.grounded = b.grounded = true; a.setState(S.IDLE); b.setState(S.IDLE);
  runAll(w, 2, [mkInput(), mkInput()]);
  a.startMove('multi');
  runAll(w, 70, [mkInput(), mkInput()]);
  ok('both hitbox id groups connect', b.damage > 6.5, `dmg=${b.damage.toFixed(1)} (want ~7)`);
  ok('neither group double-hits', b.damage < 8.5, `dmg=${b.damage.toFixed(1)}`);
}

// ================================================================ 19. sweet/sourspot hit once
{
  const w = world();
  const a = spawn(w, -0.55, 0, 1);
  const b = spawn(w, 0.3, 0, -1);
  a.grounded = b.grounded = true; a.setState(S.IDLE); b.setState(S.IDLE);
  runAll(w, 2, [mkInput(), mkInput()]);
  a.startMove('sweet');
  runAll(w, 50, [mkInput(), mkInput()]);
  // one hit only: the 12-damage sweetspot (x1.05 freshness), not 12+7 stacked
  ok('shared-id hitboxes resolve to a single hit', b.damage > 0 && b.damage < 14, `dmg=${b.damage.toFixed(2)}`);
}

// ================================================================ 20. parry
{
  const w = world();
  const a = spawn(w, -0.6, 0, 1);
  const b = spawn(w, 0.3, 0, -1);
  a.grounded = b.grounded = true; a.setState(S.IDLE); b.setState(S.IDLE);
  runAll(w, 2, [mkInput(), mkInput()]);
  a.startMove('ftilt');                       // hitbox is active on frames 7-9
  const idle = mkInput(); const guard = mkInput(); guard.down.shield = true;
  runAll(w, 5, [idle, idle]);                 // let the move wind up
  runAll(w, 4, [idle, guard]);                // shield goes up just before the hit
  ok('parry absorbs the hit entirely', b.damage === 0, `dmg=${b.damage}`);
  ok('parry does not drain the shield', b.shieldHealth >= CFG.shield.maxHealth - 1.5, `hp=${b.shieldHealth.toFixed(1)}`);
  ok('defender enters the parry state', b.state === S.PARRY, b.state);
  ok('attacker is frozen longer than the defender', a.hitlag > b.hitlag, `a=${a.hitlag} b=${b.hitlag}`);
}

// ================================================================ 21. late shield = normal block
{
  const w = world();
  const a = spawn(w, -0.6, 0, 1);
  const b = spawn(w, 0.3, 0, -1);
  a.grounded = b.grounded = true; a.setState(S.IDLE); b.setState(S.IDLE);
  const guard = mkInput(); guard.down.shield = true;
  runAll(w, 12, [mkInput(), guard]);          // shield held well in advance
  a.startMove('ftilt');
  const hp = b.shieldHealth;
  runAll(w, 14, [mkInput(), guard]);
  ok('a held shield blocks without parrying', b.damage === 0 && b.state !== S.PARRY, `state=${b.state}`);
  ok('a held shield takes chip damage', b.shieldHealth < hp - 1, `${hp.toFixed(1)} -> ${b.shieldHealth.toFixed(1)}`);
}

// ================================================================ 22. getup attack
{
  const w = world();
  const a = spawn(w, 0, 0, 1);
  a.grounded = true; a.setState(S.KNOCKDOWN);
  const atk = mkInput();
  runAll(w, 14, [mkInput()]);
  press(atk, 'attack');
  runAll(w, 3, [atk]);
  ok('getup attack starts from knockdown', a.moveId === 'getupAttack', `state=${a.state} move=${a.moveId}`);
}

// ================================================================ 23. sim events fire
{
  const seen = {};
  const off = Events.on('*', (type) => { seen[type] = (seen[type] || 0) + 1; });
  const w = world();
  const a = spawn(w, -4, 0, 1);
  a.grounded = true; a.setState(S.IDLE);
  const walk = mkInput({ x: 1 });
  runAll(w, 90, [walk]);
  ok('footstep events fire while walking', (seen.footstep || 0) >= 2, `count=${seen.footstep || 0}`);

  a.setState(S.IDLE); a.vx = 0;
  a.startMove('ftilt');                        // nothing in range -> must whiff
  runAll(w, 30, [mkInput()]);
  ok('whiff event fires on a missed move', (seen.whiff || 0) >= 1, `count=${seen.whiff || 0}`);
  off();
}

// ================================================================ 24. clank
{
  const w = world();
  const a = spawn(w, -0.55, 0, 1);
  const b = spawn(w, 0.55, 0, -1);
  a.grounded = b.grounded = true; a.setState(S.IDLE); b.setState(S.IDLE);
  let clanked = 0;
  const off = Events.on('clank', () => clanked++);
  runAll(w, 2, [mkInput(), mkInput()]);
  a.startMove('ftilt'); b.startMove('ftilt');  // identical damage -> must trade
  runAll(w, 12, [mkInput(), mkInput()]);
  off();
  ok('equal-strength grounded attacks clank', clanked === 1, `clanks=${clanked}`);
  ok('a clank deals no damage', a.damage === 0 && b.damage === 0, `${a.damage}/${b.damage}`);
}

// ---------------------------------------------------------------- report
console.log(`\n  ${pass} passed, ${fail} failed\n`);
if (failures.length) {
  console.log('  FAILURES:');
  for (const f of failures) console.log('   x ' + f);
  console.log('');
}
process.exit(fail ? 1 : 0);
