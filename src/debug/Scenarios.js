// Reproducible capture scenarios driven by tools/shot.mjs via window.SMASH.scenario(name, opts).
// Owned by INTEGRATION. Add scenarios freely; never change the existing names' meaning.
import { PHASE } from '../game/Match.js';
import { S } from '../game/Fighter.js';
import { setSeed } from '../core/Rand.js';
import { Events } from '../core/Events.js';

const raf = () => new Promise((r) => requestAnimationFrame(() => r()));
const rafs = async (n) => { for (let i = 0; i < n; i++) await raf(); };

export function installScenarios(SMASH, game, ctx) {
  const { CHARACTERS, getChar } = ctx;

  /** advance the sim n frames, letting the renderer breathe every 4 */
  async function sim(n, { render = true } = {}) {
    for (let i = 0; i < n; i++) {
      game.simTick();
      if (render && i % 4 === 3) await raf();
    }
    if (render) await raf();
  }

  function quickMatch(ids = ['ember', 'frost', 'bolt', 'titan'], { cpu = false, stocks = 3 } = {}) {
    setSeed(0x51a5e1);
    game.freezeView = false;
    game.paused = false;
    game.startMatch(ids.map((id, i) => ({ charId: id, slot: i, cpu: cpu ? 6 : false })), { stocks });
    const m = game.match;
    m.phase = PHASE.PLAYING;
    m.countdown = 0;
    return m;
  }

  function place(f, x, y, facing = 1) {
    f.x = x; f.y = y; f.prevX = x; f.prevY = y;
    f.vx = 0; f.vy = 0; f.facing = facing;
    f.grounded = y <= 0.001;
    f.setState(f.grounded ? S.IDLE : S.FALL);
    f.invuln = 0; f.intangible = 0;
  }

  /** settle the camera + view without letting VFX drift, then freeze for capture */
  async function settleAndFreeze(frames = 26) {
    for (let i = 0; i < frames; i++) {
      game.view.update(1 / 60, 1, game.match);
      if (i === 0) game.view.rig?.snap?.();   // converge the camera instantly, frame-exact
      await raf();
    }
    game.paused = true;
    game.freezeView = true;
    await rafs(2);
  }

  SMASH.scenario = async function scenario(name, opts = {}) {
    game.freezeView = false;
    game.paused = false;
    // showcase framing is sticky by design — clear it so a later capture isn't stuck in portrait
    game.view.rig?.endShowcase?.();
    // captures must be deterministic: never let the tier auto-degrade on a slow headless GPU
    if (game.view.renderer) game.view.renderer.autoDegrade = false;

    if (name.startsWith('showcase_')) return showcase(name.slice(9), opts);
    if (name.startsWith('vfx_')) return vfx(name.slice(4), opts);

    switch (name) {
      case 'title': {
        game.toTitle();
        await rafs(30);
        game.freezeView = true;
        return;
      }
      case 'select': {
        game.match = null;
        game.menus.show('select');
        await rafs(40);
        game.freezeView = true;
        return;
      }
      case 'results': {
        const m = quickMatch();
        m.fighters[1].stocks = 0; m.fighters[2].stocks = 1; m.fighters[3].stocks = 0;
        m.fighters[0].damage = 64; m.fighters[1].damage = 132;
        m.end();
        game.menus.show('results', { standings: m.standings });
        await rafs(50);
        game.freezeView = true;
        return;
      }
      case 'stage_wide': {
        const m = quickMatch();
        for (const f of m.fighters) { f.visible = false; }
        await sim(20);
        await settleAndFreeze(40);
        return;
      }
      case 'match_idle': {
        const m = quickMatch(opts.ids);
        place(m.fighters[0], -4.2, 0, 1);
        place(m.fighters[1], -1.2, 0, -1);
        place(m.fighters[2], 2.6, 3.0, -1);
        place(m.fighters[3], 5.6, 0, -1);
        await sim(50);
        await settleAndFreeze();
        return;
      }
      case 'match_action': {
        const m = quickMatch(opts.ids);
        const [a, b, c, d] = m.fighters;
        place(a, -2.4, 0, 1);
        place(b, -1.1, 0, -1);
        place(c, 3.4, 3.0, -1);
        place(d, 6.0, 0, -1);
        await sim(30);
        // camera converges before the hit so the freeze frame is stable
        for (let i = 0; i < 20; i++) { game.view.update(1 / 60, 1, m); await raf(); }
        c.startMove('nair'); c.grounded = false; c.vy = 3;
        a.startMove(opts.move || 'fsmash', true);
        a.chargeFrames = 34; a.chargeGlow = 0.55;
        // run until the hit connects (hitlag) or we give up
        for (let i = 0; i < 90; i++) {
          game.simTick();
          if (i % 3 === 2) await raf();
          if (b.hitlag > 0) break;
        }
        await sim(2);
        await settleAndFreeze(10);
        return;
      }
      case 'match_clash': {
        const m = quickMatch(opts.ids);
        const [a, b, c, d] = m.fighters;
        place(a, -3.6, 0, 1);
        place(b, -2.0, 1.4, -1); b.grounded = false; b.vy = 2.4;
        place(c, 1.4, 3.0, -1);
        place(d, 4.4, 0, -1);
        await sim(24);
        for (let i = 0; i < 18; i++) { game.view.update(1 / 60, 1, m); await raf(); }
        b.startMove('dair');
        c.startMove('fair'); c.grounded = false; c.vy = 1.5;
        d.shielding = true; d.setState(S.SHIELD);
        a.startMove('usmash', true); a.chargeGlow = 0.8; a.chargeFrames = 48;
        b.damage = 74; c.damage = 121; d.damage = 38; a.damage = 12;
        for (let i = 0; i < 60; i++) { game.simTick(); if (i % 3 === 2) await raf(); if (b.hitlag > 0 || a.hitlag > 0) break; }
        await settleAndFreeze(8);
        return;
      }
      case 'ko': {
        const m = quickMatch(opts.ids);
        const [a, b] = m.fighters;
        place(a, 3.0, 0, 1);
        place(b, 6.5, 2.0, -1);
        m.fighters[2].visible = false; m.fighters[3].visible = false;
        b.damage = 148;
        await sim(20);
        for (let i = 0; i < 18; i++) { game.view.update(1 / 60, 1, m); await raf(); }
        // launch b toward the right blast zone
        b.grounded = false;
        b.vx = 34; b.vy = 9; b.hitstun = 60; b.setState(S.TUMBLE);
        b.lastHitBy = a;
        Events.emit('hit', { attacker: a, victim: b, x: b.x, y: b.y + 0.9, damage: 22, angle: 42, kb: 190, dir: 1, effect: 'fire', hitlag: 14, move: 'fsmash', crit: true });
        a.startMove('fsmash'); a.moveFrame = 18;
        await sim(14);
        await settleAndFreeze(6);
        return;
      }
      default: {
        // unknown -> behave like match_action so a critic never gets a blank frame
        return scenario('match_action', opts);
      }
    }
  };

  async function showcase(id, opts) {
    const char = getChar(id);
    const m = quickMatch([char.id, char.id, char.id, char.id]);
    const [a] = m.fighters;
    for (let i = 1; i < m.fighters.length; i++) m.fighters[i].visible = false;
    place(a, 0, 0, 1);
    if (opts.move) { a.startMove(opts.move, !!opts.charge); }
    await sim(opts.frames ?? 30);
    if (game.view.rig.showcase) game.view.rig.showcase(a, opts);
    await settleAndFreeze(40);
  }

  async function vfx(effect, opts) {
    const m = quickMatch(opts.ids);
    const [a, b] = m.fighters;
    place(a, -1.2, 0, 1); place(b, 0.4, 0, -1);
    m.fighters[2].visible = false; m.fighters[3].visible = false;
    await sim(24);
    for (let i = 0; i < 18; i++) { game.view.update(1 / 60, 1, m); await raf(); }
    Events.emit('hit', {
      attacker: a, victim: b, x: -0.35, y: 1.0, damage: 18, angle: 45, kb: 130, dir: 1,
      effect, hitlag: 12, move: 'fsmash', crit: true,
    });
    b.hitlag = 12; b.flash = 1;
    await rafs(6);
    await settleAndFreeze(4);
  }
}
