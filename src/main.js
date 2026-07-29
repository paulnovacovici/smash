// Bootstrap: fixed-timestep loop, screen flow, and the window.SMASH debug API.
import { CFG, DT } from './core/Config.js';
import { Events } from './core/Events.js';
import { setSeed } from './core/Rand.js';
import { InputManager, InputState } from './core/Input.js';
import { SKYFORGE } from './game/Stage.js';
import { Match, PHASE, NEUTRAL } from './game/Match.js';
import { CHARACTERS, getChar } from './game/characters/index.js';
import { CPU } from './game/CPU.js';
import { View } from './view/View.js';
import { HUD } from './ui/HUD.js';
import { Menus } from './ui/Menus.js';
import { AudioEngine } from './audio/Audio.js';
import { installScenarios } from './debug/Scenarios.js';

const container = document.getElementById('app');
const uiRoot = document.getElementById('ui-root');
const bootEl = document.getElementById('boot');

class Game {
  constructor() {
    this.input = new InputManager();
    this.view = new View(container);
    this.hud = new HUD(uiRoot);
    this.audio = new AudioEngine();
    this.menus = new Menus(uiRoot, {
      characters: CHARACTERS,
      input: this.input,
      audio: this.audio,
      onStart: (sel) => this.startMatch(sel),
      onQuit: () => this.toTitle(),
    });
    this.match = null;
    this.screen = 'title';
    this.timeScale = 1;
    this.paused = false;
    this.stepBudget = 0;
    this.acc = 0;
    this.last = 0;
    this.frames = 0; this.fpsT = 0; this.fps = 60;
    this.slowmo = 0;
  }

  async init() {
    await this.view.init(SKYFORGE);
    this.menus.show('title');
    // Slow-motion only on the KO that ends the match. Mid-match KOs must not interrupt the
    // players who are still fighting.
    Events.on('ko', () => {
      const alive = this.match?.fighters.filter((f) => f.stocks > 0) ?? [];
      if (alive.length <= 1) this.slowmo = CFG.juice.slowmoOnKOms / 1000;
    });
    Events.on('matchEnd', ({ standings }) => {
      setTimeout(() => { this.screen = 'results'; this.menus.show('results', { standings }); this.hud.unmount(); }, 1600);
    });
    // audio needs a gesture
    const unlock = () => {
      this.audio.init().catch(() => {});
      for (const ev of ['pointerdown', 'keydown', 'touchstart']) window.removeEventListener(ev, unlock);
    };
    for (const ev of ['pointerdown', 'keydown', 'touchstart']) window.addEventListener(ev, unlock);
    window.addEventListener('gamepadconnected', unlock, { once: true });
  }

  /** sel: [{ charId, slot|null, cpu:false|level }] */
  startMatch(sel, opts = {}) {
    setSeed(opts.seed ?? 0x51a5e1);
    this.view.clearFighters();
    const roster = sel.map((s, i) => ({
      char: getChar(s.charId),
      slot: s.slot ?? i,
      cpu: s.cpu ? { level: s.cpu === true ? 5 : s.cpu } : null,
    }));
    this.match = new Match({ stage: SKYFORGE, roster, stocks: opts.stocks ?? CFG.match.stocks });
    for (const f of this.match.fighters) {
      this.view.addFighter(f);
      if (f.cpu) f.brain = new CPU(f, this.match, f.cpu.level);
    }
    this.hud.mount(this.match.fighters);
    this.menus.hide();
    this.screen = 'match';
    this.view.renderer.postfx?.setGrade?.('default');
    this.audio.setMusic?.('battle');
  }

  /**
   * Straight into a match, no menus — the fastest path to actually playing on a laptop.
   * @param humans how many keyboard/pad slots are human (1 or 2)
   * @param level  CPU difficulty for the remaining slots
   * @param chars  optional explicit character ids, e.g. ['ember','titan',...]
   */
  quickPlay({ humans = 1, cpus = 1, level = null, chars = null, stocks } = {}) {
    if (level != null) this.cpuLevel = level;
    const lvl = this.cpuLevel ?? 4;
    const ids = chars && chars.length ? chars : ['ember', 'frost', 'bolt', 'titan'];
    const count = Math.max(2, Math.min(4, humans + cpus));
    const sel = ids.slice(0, count).map((charId, i) => ({
      charId, slot: i, cpu: i < humans ? false : lvl,
    }));
    // make sure the human slots exist even if nothing has been pressed yet
    for (let i = 0; i < humans; i++) {
      const p = this.input.players[i];
      if (!p.connected) { p.connected = true; p.kind = 'kb'; this.input.kbToPlayer.set(i, i); }
    }
    this.humans = humans; this.cpus = cpus;
    this.startMatch(sel, { stocks });
    // a 3-second countdown is a lot of friction when you are restarting to test something
    if (this.match) this.match.countdown = 72;
    this.audio.init?.().catch(() => {});
  }

  /** Make every CPU stand still — a punching bag for practising moves and spacing. */
  trainingDummy() {
    if (!this.match) return;
    for (const f of this.match.fighters) {
      if (f.brain) f.brain = { think: () => NEUTRAL };
    }
  }

  toTitle() {
    this.match = null;
    this.view.clearFighters();
    this.hud.unmount();
    this.screen = 'title';
    this.menus.show('title');
    this.view.renderer.postfx?.setGrade?.('menu');
    this.audio.setMusic?.('menu');
  }

  simTick() {
    this.input.poll();
    // the results screen runs while `match` is still set, so drive menus whenever one is visible
    if (this.screen !== 'match') this.menus.update?.(DT, this.input);
    if (!this.match) return;
    const inputs = this.match.fighters.map((f) => {
      if (f.brain) return f.brain.think(this.match);
      const slot = f.slot;
      return this.input.players[slot] ?? NEUTRAL;
    });
    this.match.step(inputs);
  }

  frame(now) {
    if (!this.last) this.last = now;
    let raw = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;

    // KO slow-motion
    if (this.slowmo > 0) { this.slowmo -= raw; this.timeScale = CFG.juice.slowmoFactor; }
    else this.timeScale = 1;

    this.fpsT += raw; this.frames++;
    if (this.fpsT >= 0.5) { this.fps = this.frames / this.fpsT; this.frames = 0; this.fpsT = 0; }

    if (!this.paused) {
      this.acc += raw * this.timeScale;
      let n = 0;
      while (this.acc >= DT && n < 6) { this.simTick(); this.acc -= DT; n++; }
      if (this.acc > DT * 6) this.acc = 0;
    } else if (this.stepBudget > 0) {
      while (this.stepBudget > 0) { this.simTick(); this.stepBudget--; }
    }

    const alpha = this.paused ? 1 : Math.min(1, this.acc / DT);
    // freezeView pins every view-side animation so screenshots are reproducible.
    const vdt = this.freezeView ? 0 : raw;
    this.view.update(vdt, alpha, this.match, this.timeScale);
    if (this.match) this.hud.update(this.match.fighters, this.match, vdt);
    this.audio.update?.(vdt, this);
    this.view.render(vdt);

    requestAnimationFrame((t) => this.frame(t));
  }
}

const game = new Game();

let resolveReady;
const readyPromise = new Promise((r) => { resolveReady = r; });

const debugState = { hitboxes: false, collision: false, bones: false };

window.SMASH = {
  ready: readyPromise,
  game,
  get view() { return game.view; },
  quality(q) { game.view.setQuality(q); },
  debug: new Proxy(debugState, {
    set(t, k, v) {
      t[k] = v;
      if (k === 'collision') {
        const o = game.view.stageArt?.collisionDebug;
        if (o) o.visible = !!v;
      }
      return true;
    },
  }),
  pause() { game.paused = true; },
  play() { game.paused = false; },
  frame(n = 1) { game.stepBudget += n; },
  stats() {
    const info = game.view.renderer.three.info;
    return {
      fps: Math.round(game.fps),
      drawCalls: info.render.calls,
      triangles: info.render.triangles,
      programs: info.programs?.length ?? 0,
      screen: game.screen,
      fighters: game.match?.fighters.map((f) => ({ id: f.charId, state: f.state, dmg: Math.round(f.damage), stocks: f.stocks })) ?? [],
    };
  },
};

window.SMASH.quickPlay = (o) => game.quickPlay(o);

installScenarios(window.SMASH, game, { CHARACTERS, getChar, SKYFORGE });

// ---------------------------------------------------------------------------
// Laptop-friendly conveniences: a keyboard-only fast path plus an at-a-glance legend.
// Deliberately self-contained (own element, own listeners) so it never collides with ui/.
function installQuickPlay(game) {
  const el = document.createElement('div');
  el.id = 'quick-help';
  el.style.cssText = `position:fixed;left:14px;bottom:14px;z-index:50;pointer-events:none;
    font:12px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;color:#cbd5e1;
    background:rgba(8,10,16,.82);border:1px solid rgba(255,255,255,.14);border-radius:10px;
    padding:10px 13px;max-width:330px;backdrop-filter:blur(6px);
    box-shadow:0 6px 26px rgba(0,0,0,.5);transition:opacity .35s ease;`;
  const row = (k, v) => `<div><b style="color:#ffd166">${k}</b> &nbsp;${v}</div>`;
  const render = () => {
    el.innerHTML =
      `<div style="color:#fff;font-weight:700;letter-spacing:.06em;margin-bottom:6px">KEYBOARD</div>` +
      row('W A S D', 'move &nbsp;·&nbsp; S = crouch, ↓↓ = fast-fall') +
      row('Space', 'jump (tap = short hop)') +
      row('J', 'attack &nbsp;·&nbsp; flick a direction = smash') +
      row('K', 'special') +
      row('L', 'shield &nbsp;·&nbsp; +dir = roll, +down = spot-dodge') +
      row('U', 'grab') +
      `<div style="margin-top:7px;color:#94a3b8">` +
      row('1', 'you vs 1 CPU &nbsp;<span style="opacity:.7">(calm — best for testing)</span>') +
      row('2 / 3', 'vs 2 / 3 CPUs') +
      row('4', '2 players, one keyboard, vs 2 CPUs') +
      row('[ ]', `CPU level <b style="color:#fff">${game.cpuLevel ?? 4}</b> &nbsp;·&nbsp; <b style="color:#ffd166">T</b> training (no CPU)`) +
      row('R', 'restart &nbsp;·&nbsp; <b style="color:#ffd166">H</b> hide this') +
      `</div>`;
  };
  render();
  document.body.appendChild(el);

  let visible = true;
  const setVisible = (v) => { visible = v; el.style.opacity = v ? '1' : '0'; };
  const flash = () => { render(); setVisible(true); clearTimeout(el._t); el._t = setTimeout(() => setVisible(false), 4000); };
  setTimeout(() => { if (visible && game.screen === 'match') setVisible(false); }, 14000);

  window.addEventListener('keydown', (e) => {
    if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
    switch (e.code) {
      case 'Digit1': case 'KeyP': game.quickPlay({ humans: 1, cpus: 1 }); setVisible(false); break;
      case 'Digit2': game.quickPlay({ humans: 1, cpus: 2 }); setVisible(false); break;
      case 'Digit3': case 'KeyO': game.quickPlay({ humans: 1, cpus: 3 }); setVisible(false); break;
      case 'Digit4': game.quickPlay({ humans: 2, cpus: 2 }); setVisible(false); break;
      // training: a lone CPU that never acts, so you can practise moves and spacing in peace
      case 'KeyT': game.quickPlay({ humans: 1, cpus: 1, level: 1 }); game.trainingDummy(); setVisible(false); break;
      case 'BracketLeft': game.cpuLevel = Math.max(1, (game.cpuLevel ?? 4) - 1); flash(); break;
      case 'BracketRight': game.cpuLevel = Math.min(9, (game.cpuLevel ?? 4) + 1); flash(); break;
      case 'KeyR': if (game.match) game.quickPlay({ humans: game.humans ?? 1, cpus: game.cpus ?? 1 }); break;
      case 'KeyH': setVisible(!visible); break;
      default: break;
    }
  });

  // ?quick / ?quick=2 / ?char=titan  -> boot straight into a match
  const q = new URLSearchParams(location.search);
  if (q.has('quick')) {
    const humans = Math.max(1, Math.min(2, parseInt(q.get('quick') || '1', 10) || 1));
    const pick = q.get('char');
    const ids = pick
      ? [pick, ...CHARACTERS.map((c) => c.id).filter((id) => id !== pick)]
      : null;
    game.quickPlay({
      humans, chars: ids,
      cpus: Math.max(1, Math.min(3, parseInt(q.get('cpus') || '1', 10) || 1)),
      level: parseInt(q.get('cpu') || '4', 10),
    });
    setVisible(true);
  }
}

game.init()
  .then(() => {
    bootEl.classList.add('hidden');
    setTimeout(() => bootEl.remove(), 600);
    installQuickPlay(game);
    requestAnimationFrame((t) => game.frame(t));
    resolveReady();
  })
  .catch((err) => {
    console.error(err);
    bootEl.innerHTML = `<pre style="color:#f87171;max-width:80vw;white-space:pre-wrap;font:12px ui-monospace,monospace">BOOT FAILED\n${err?.stack || err}</pre>`;
    resolveReady();
  });
