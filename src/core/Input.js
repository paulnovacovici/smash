// Input: Xbox/standard gamepads (plug & play) + two keyboard layouts, normalised into
// a per-player InputState with edge detection, buffering and smash-flick detection.
//
// Xbox mapping (standard gamepad):
//   A(0) attack   B(1) special   X(2) jump   Y(3) jump
//   LB(4)/RB(5) grab            LT(6)/RT(7) shield
//   Back(8) taunt   Start(9) pause   D-pad(12-15) taunt dirs
//   Left stick = move (C-stick = right stick = instant smash / aerial)

const DEADZONE = 0.22;
const RUN_THRESH = 0.62;
const SMASH_THRESH = 0.79;      // stick magnitude that can trigger a smash
const SMASH_WINDOW = 4;         // frames for the flick to count
const BUFFER_FRAMES = 8;        // input buffer for actions

export const BTN = ['attack', 'special', 'jump', 'shield', 'grab', 'taunt', 'start'];

// Each action accepts one code or a list of alternates, so laptops without a numpad still work.
export const KEYMAPS = [
  { // P1 — left hand on WASD, right hand on JKL
    label: 'Keyboard 1',
    left: 'KeyA', right: 'KeyD', up: 'KeyW', down: 'KeyS',
    attack: 'KeyJ', special: 'KeyK', jump: ['Space', 'KeyI'], shield: 'KeyL',
    grab: 'KeyU', taunt: 'KeyO', start: 'Enter',
  },
  { // P2 — arrows plus the punctuation cluster (numpad kept as an alternate for full keyboards)
    label: 'Keyboard 2',
    left: 'ArrowLeft', right: 'ArrowRight', up: 'ArrowUp', down: 'ArrowDown',
    attack: ['Comma', 'Numpad1'], special: ['Period', 'Numpad2'],
    jump: ['ShiftRight', 'Numpad0'], shield: ['Slash', 'Numpad3'],
    grab: ['Semicolon', 'Numpad4'], taunt: ['Quote', 'Numpad5'],
    start: ['Backslash', 'NumpadEnter'],
  },
];

/** Human-readable key list for an action, for on-screen legends. */
export function keyLabel(map, action) {
  const v = map[action];
  const pretty = (c) => String(c)
    .replace(/^Key/, '').replace(/^Digit/, '').replace(/^Arrow/, '')
    .replace('ShiftRight', 'R-Shift').replace('Comma', ',').replace('Period', '.')
    .replace('Slash', '/').replace('Semicolon', ';').replace('Quote', "'")
    .replace('Backslash', '\\');
  return (Array.isArray(v) ? v : [v]).map(pretty).join(' / ');
}

function dz(v, d = DEADZONE) {
  const a = Math.abs(v);
  if (a < d) return 0;
  return Math.sign(v) * ((a - d) / (1 - d));
}

export class InputState {
  constructor() {
    this.x = 0; this.y = 0;          // processed stick, -1..1
    this.rawX = 0; this.rawY = 0;
    this.cx = 0; this.cy = 0;        // c-stick
    this.px = 0; this.py = 0;        // previous stick
    this.down = {}; this.prev = {};
    this.buffer = {};                // name -> frames remaining
    this.smashX = 0; this.smashY = 0; // -1/0/1 on flick frame
    this._histX = new Array(SMASH_WINDOW).fill(0);
    this._histY = new Array(SMASH_WINDOW).fill(0);
    this.connected = false;
    this.padIndex = -1;
    this.kind = 'none';              // 'pad' | 'kb' | 'cpu' | 'none'
    for (const b of BTN) { this.down[b] = false; this.prev[b] = false; this.buffer[b] = 0; }
  }
  pressed(b) { return this.down[b] && !this.prev[b]; }
  released(b) { return !this.down[b] && this.prev[b]; }
  /** consume a buffered press within BUFFER_FRAMES */
  consume(b) { if (this.buffer[b] > 0) { this.buffer[b] = 0; return true; } return false; }
  peek(b) { return this.buffer[b] > 0; }
  get mag() { return Math.hypot(this.x, this.y); }
  get runX() { return Math.abs(this.x) > RUN_THRESH ? Math.sign(this.x) : 0; }
  get dirX() { return Math.abs(this.x) > DEADZONE ? Math.sign(this.x) : 0; }
  get dirY() { return Math.abs(this.y) > DEADZONE ? Math.sign(this.y) : 0; }
  /** cardinal of the c-stick this frame, or null */
  cDir() {
    const m = Math.hypot(this.cx, this.cy);
    if (m < 0.6) return null;
    return Math.abs(this.cx) > Math.abs(this.cy)
      ? (this.cx > 0 ? 'right' : 'left')
      : (this.cy > 0 ? 'up' : 'down');
  }
}

export class InputManager {
  constructor() {
    this.players = [new InputState(), new InputState(), new InputState(), new InputState()];
    this.keys = new Set();
    this.padToPlayer = new Map();   // gamepad index -> slot
    this.kbToPlayer = new Map();    // keymap index -> slot
    this.onJoin = null;             // (slot, kind) => void
    this.autoJoin = true;
    this._bind();
  }

  _bind() {
    if (typeof window === 'undefined') return;
    window.addEventListener('keydown', (e) => {
      this.keys.add(e.code);
      if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Tab'].includes(e.code)) e.preventDefault();
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    window.addEventListener('blur', () => this.keys.clear());
    window.addEventListener('gamepadconnected', (e) => this._assignPad(e.gamepad.index));
    window.addEventListener('gamepaddisconnected', (e) => {
      const slot = this.padToPlayer.get(e.gamepad.index);
      if (slot !== undefined) {
        this.players[slot].connected = false;
        this.players[slot].kind = 'none';
        this.padToPlayer.delete(e.gamepad.index);
      }
    });
  }

  _freeSlot() {
    for (let i = 0; i < 4; i++) if (!this.players[i].connected) return i;
    return -1;
  }

  _assignPad(index) {
    if (this.padToPlayer.has(index)) return this.padToPlayer.get(index);
    const slot = this._freeSlot();
    if (slot < 0) return -1;
    this.padToPlayer.set(index, slot);
    const p = this.players[slot];
    p.connected = true; p.padIndex = index; p.kind = 'pad';
    this.onJoin?.(slot, 'pad');
    return slot;
  }

  _assignKb(kmIndex) {
    if (this.kbToPlayer.has(kmIndex)) return this.kbToPlayer.get(kmIndex);
    const slot = this._freeSlot();
    if (slot < 0) return -1;
    this.kbToPlayer.set(kmIndex, slot);
    const p = this.players[slot];
    p.connected = true; p.kind = 'kb';
    this.onJoin?.(slot, 'kb');
    return slot;
  }

  /** number of human-controlled slots */
  get activeCount() { return this.players.filter((p) => p.connected).length; }

  /** Call once per SIM frame, before fighters read input. */
  poll() {
    const pads = (typeof navigator !== 'undefined' && navigator.getGamepads) ? navigator.getGamepads() : [];

    // Auto-join: any pad pressing anything claims a slot.
    if (this.autoJoin) {
      for (let i = 0; i < pads.length; i++) {
        const gp = pads[i];
        if (!gp || !gp.connected) continue;
        if (!this.padToPlayer.has(i)) {
          const any = gp.buttons.some((b) => b.pressed) || gp.axes.some((a) => Math.abs(a) > 0.6);
          if (any) this._assignPad(i);
        }
      }
      for (let k = 0; k < KEYMAPS.length; k++) {
        if (this.kbToPlayer.has(k)) continue;
        const m = KEYMAPS[k];
        const hit = Object.entries(m).some(([action, code]) => action !== 'label' &&
          (Array.isArray(code) ? code.some((c) => this.keys.has(c)) : this.keys.has(code)));
        if (hit) this._assignKb(k);
      }
    }

    for (const p of this.players) { p.px = p.x; p.py = p.y; for (const b of BTN) p.prev[b] = p.down[b]; }

    // gamepads
    for (const [padIdx, slot] of this.padToPlayer) {
      const gp = pads[padIdx];
      const p = this.players[slot];
      if (!gp) { p.connected = false; continue; }
      const b = gp.buttons;
      const held = (i) => !!(b[i] && (b[i].pressed || b[i].value > 0.5));
      p.rawX = gp.axes[0] || 0; p.rawY = -(gp.axes[1] || 0);
      p.x = dz(p.rawX); p.y = dz(p.rawY);
      // d-pad as digital movement fallback
      if (held(14)) p.x = -1; if (held(15)) p.x = 1;
      if (held(12)) p.y = 1; if (held(13)) p.y = -1;
      p.cx = dz(gp.axes[2] || 0, 0.3); p.cy = dz(-(gp.axes[3] || 0), 0.3);
      p.down.attack = held(0);
      p.down.special = held(1);
      p.down.jump = held(2) || held(3);
      p.down.grab = held(4) || held(5);
      p.down.shield = held(6) || held(7) || (b[6]?.value > 0.25) || (b[7]?.value > 0.25);
      p.down.taunt = held(8);
      p.down.start = held(9);
      p.shieldAnalog = Math.max(b[6]?.value || 0, b[7]?.value || 0);
    }

    // keyboards
    for (const [kmIdx, slot] of this.kbToPlayer) {
      const m = KEYMAPS[kmIdx];
      const p = this.players[slot];
      const k = (c) => (Array.isArray(c) ? c.some((x) => this.keys.has(x)) : this.keys.has(c));
      p.x = (k(m.right) ? 1 : 0) - (k(m.left) ? 1 : 0);
      p.y = (k(m.up) ? 1 : 0) - (k(m.down) ? 1 : 0);
      p.rawX = p.x; p.rawY = p.y;
      p.cx = 0; p.cy = 0;
      p.down.attack = k(m.attack);
      p.down.special = k(m.special);
      p.down.jump = k(m.jump);
      p.down.shield = k(m.shield);
      p.down.grab = k(m.grab);
      p.down.taunt = k(m.taunt);
      p.down.start = k(m.start);
      p.shieldAnalog = p.down.shield ? 1 : 0;
    }

    // derived: buffers + smash flicks
    for (const p of this.players) {
      for (const b of BTN) {
        if (p.down[b] && !p.prev[b]) p.buffer[b] = BUFFER_FRAMES;
        else if (p.buffer[b] > 0) p.buffer[b]--;
      }
      p._histX.shift(); p._histX.push(p.x);
      p._histY.shift(); p._histY.push(p.y);
      p.smashX = 0; p.smashY = 0;
      if (Math.abs(p.x) >= SMASH_THRESH) {
        const old = p._histX[0];
        if (Math.abs(old) < 0.35 && Math.sign(p.x) !== -Math.sign(old)) p.smashX = Math.sign(p.x);
      }
      if (Math.abs(p.y) >= SMASH_THRESH) {
        const old = p._histY[0];
        if (Math.abs(old) < 0.35) p.smashY = Math.sign(p.y);
      }
    }
  }
}

export default InputManager;
