// audio/Audio.js — 100% procedural WebAudio: layered SFX, formant character voices and an
// adaptive, lookahead-scheduled battle score. No sample files, no network, no dependencies.
//
// VIEW layer: reads sim state, never mutates it. Cosmetic randomness uses vrng().
//
//   const audio = new AudioEngine();
//   await audio.init();              // from a user gesture; safe to call twice
//   audio.setMusic('battle');
//   audio.update(dt, game);          // every render frame
//   audio.muted = true;              // instant
//
// Everything degrades silently when WebAudio is unavailable.

import { Events } from '../core/Events.js';
import { vrng } from '../core/Rand.js';

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);
const TAU = Math.PI * 2;

// ---------------------------------------------------------------------------------------------
// Music theory tables
// ---------------------------------------------------------------------------------------------

// Chord = { r: semitone offset from the key root, t: [chord tone intervals] }
const CH = {
  i:   { r: 0,  t: [0, 3, 7, 10] },   // Am7
  VI:  { r: -4, t: [0, 4, 7, 11] },   // Fmaj7
  III: { r: 3,  t: [0, 4, 7, 11] },   // Cmaj7
  VII: { r: -2, t: [0, 4, 7, 10] },   // G7
  iv:  { r: 5,  t: [0, 3, 7, 10] },   // Dm7
  v:   { r: 7,  t: [0, 3, 7, 10] },   // Em7
  V:   { r: 7,  t: [0, 4, 7, 10] },   // E7  (harmonic-minor cadence)
  bII: { r: 1,  t: [0, 4, 7, 11] },   // Bbmaj7 (neapolitan colour)
  II:  { r: 2,  t: [0, 3, 6, 10] },   // Bm7b5
};

// Lead motifs: [sixteenth offset in the bar, chord-tone index (+7 = up an octave), length in 16ths]
const MOTIFS = [
  [[0, 0, 2], [2, 2, 2], [4, 4, 3], [8, 3, 2], [10, 2, 2], [12, 1, 4]],
  [[0, 4, 3], [3, 3, 1], [4, 2, 2], [6, 3, 2], [8, 0, 4], [14, 1, 2]],
  [[0, 2, 1], [1, 3, 1], [2, 4, 2], [6, 3, 2], [8, 5, 4], [13, 4, 3]],
  [[0, 7, 4], [4, 5, 2], [6, 4, 2], [8, 3, 3], [12, 2, 2], [14, 0, 2]],
  [[2, 0, 2], [4, 1, 2], [6, 2, 2], [8, 4, 2], [10, 5, 2], [12, 7, 4]],
];

// Bass patterns: [sixteenth, chord-tone index, length]
const BASSP = [
  [[0, 0, 2], [2, 0, 2], [4, 0, 2], [6, 0, 2], [8, 0, 2], [10, 0, 2], [12, 2, 2], [14, 1, 2]],
  [[0, 0, 3], [3, 0, 1], [4, 0, 2], [7, 3, 1], [8, 0, 2], [11, 0, 1], [12, 1, 2], [14, 2, 2]],
  [[0, 0, 4], [4, 2, 2], [6, 0, 2], [8, 0, 4], [12, 3, 2], [14, 2, 2]],
  [[0, 0, 1], [2, 0, 1], [3, 0, 1], [6, 0, 1], [8, 0, 1], [10, 2, 1], [11, 0, 1], [14, 1, 1]],
];

// Drum kits, 16 steps: k = kick, s = snare, h = closed hat, H = open hat
const DRUMS = {
  none:  { k: '', s: '', h: '' },
  soft:  { k: '1000000010000000', s: '0000000000000000', h: '0010001000100010' },
  light: { k: '1000001000100000', s: '0000100000001000', h: '1010101010101010' },
  drive: { k: '1001001000100100', s: '0000100000001000', h: '1111111111111111' },
  heavy: { k: '1001001010100100', s: '0000100100001010', h: '1211121112111211' },
};

// Arrangement: one chord per bar, 8 bars per section (4 for the intro).
const BATTLE_SECTIONS = [
  { id: 'intro', chords: ['i', 'i', 'VI', 'VII'], drums: 'soft', lead: -1, pad: 0.9, arp: true },
  { id: 'A1', chords: ['i', 'VI', 'III', 'VII', 'i', 'VI', 'iv', 'V'], drums: 'light', lead: 0, pad: 0.7, arp: true },
  { id: 'A2', chords: ['i', 'VI', 'III', 'VII', 'i', 'VI', 'iv', 'V'], drums: 'drive', lead: 1, pad: 0.55, arp: true },
  { id: 'B1', chords: ['iv', 'VI', 'i', 'v', 'iv', 'VI', 'V', 'V'], drums: 'drive', lead: 2, pad: 0.6, arp: false },
  { id: 'A3', chords: ['i', 'VII', 'VI', 'VII', 'i', 'VII', 'bII', 'V'], drums: 'heavy', lead: 3, pad: 0.5, arp: true },
  { id: 'C', chords: ['iv', 'iv', 'bII', 'bII', 'VI', 'III', 'II', 'V'], drums: 'light', lead: 4, pad: 1.0, arp: true },
  { id: 'D', chords: ['i', 'VII', 'VI', 'V', 'i', 'VII', 'iv', 'V'], drums: 'heavy', lead: 3, pad: 0.45, arp: false },
  { id: 'B2', chords: ['iv', 'VI', 'i', 'v', 'bII', 'VI', 'V', 'V'], drums: 'drive', lead: 2, pad: 0.6, arp: true },
];

const MENU_SECTIONS = [
  { id: 'm1', chords: ['i', 'VI', 'III', 'VII', 'i', 'VI', 'iv', 'V'], drums: 'soft', lead: 4, pad: 1.0, arp: true },
  { id: 'm2', chords: ['VI', 'III', 'iv', 'i', 'VI', 'bII', 'V', 'i'], drums: 'soft', lead: 0, pad: 1.0, arp: true },
  { id: 'm3', chords: ['i', 'v', 'VI', 'VII', 'i', 'v', 'iv', 'V'], drums: 'light', lead: 2, pad: 0.9, arp: true },
];

const TRACKS = {
  battle: { bpm: 152, key: 57, sections: BATTLE_SECTIONS, loopFrom: 1, gain: 1.0, adaptive: true },
  menu:   { bpm: 96,  key: 57, sections: MENU_SECTIONS,   loopFrom: 0, gain: 0.85, adaptive: false },
};

// Vowel formant pairs for the voice synth.
const VOWELS = {
  ah: [730, 1090, 2440],
  eh: [530, 1840, 2480],
  oh: [570, 840, 2410],
  ih: [400, 2000, 2550],
  uh: [640, 1190, 2390],
};

// design.voice.timbre -> synth character
const TIMBRE = {
  bright:   { fscale: 1.14, wave: 'sawtooth', q: 9,  air: 0.30, growl: 0.10, tilt: 2600 },
  dark:     { fscale: 0.84, wave: 'sawtooth', q: 6,  air: 0.12, growl: 0.28, tilt: 1500 },
  metallic: { fscale: 1.05, wave: 'square',   q: 13, air: 0.22, growl: 0.18, tilt: 3200 },
  soft:     { fscale: 0.96, wave: 'triangle', q: 5,  air: 0.16, growl: 0.05, tilt: 1900 },
  gravel:   { fscale: 0.78, wave: 'sawtooth', q: 5,  air: 0.10, growl: 0.42, tilt: 1200 },
};

// ---------------------------------------------------------------------------------------------

export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.ready = false;
    this.available = typeof window !== 'undefined'
      && !!(window.AudioContext || window.webkitAudioContext);

    this._muted = false;
    this._initPromise = null;

    this.volumes = { master: 0.85, sfx: 0.95, music: 0.5, ui: 0.7, voice: 0.85 };

    // voice limiting
    this._voices = [];          // { id, end }
    this._pending = [];         // { nodes:[], end }  — deferred disconnects
    this.maxVoices = 32;
    this.maxPerId = 4;

    // music state
    this.music = null;          // TRACKS entry
    this.musicName = null;
    this._musicPlaying = false;
    this._musicVol = this.volumes.music;
    this._musicSeed = 0;
    this._preBars = 0;
    this._loopBars = 1;
    this._step = 0;             // absolute 16th index
    this._nextNoteTime = 0;
    this.intensity = 0;          // 0..1, drives the adaptive layer crossfade
    this._intensityTarget = 0;

    // per-fighter runtime
    this._charge = new Map();   // fighter.id -> { osc, sub, gain, filt, t }
    this._footPhase = new Map();// fighter.id -> last locoPhase
    this._lastVoice = new Map();// fighter.id -> ctx time
    this._elapsed = 0;

    this._unsubs = [];
    this._subscribe();
  }

  // -------------------------------------------------------------------------------- lifecycle

  get muted() { return this._muted; }
  set muted(v) {
    const m = !!v;
    this._muted = m;
    if (!this.ctx || !this.masterGain) return;
    const t = this.ctx.currentTime;
    const g = this.masterGain.gain;
    g.cancelScheduledValues(t);
    g.setValueAtTime(Math.max(0.0001, g.value), t);
    g.linearRampToValueAtTime(m ? 0.0001 : this.volumes.master, t + 0.06);
    if (m) this._stopAllCharges();
  }

  /** Must be called from a user gesture. Safe to call repeatedly. */
  async init() {
    if (!this.available) return;
    if (this._initPromise) {
      await this._initPromise;
      if (this.ctx && this.ctx.state === 'suspended') { try { await this.ctx.resume(); } catch (e) { /* ignore */ } }
      return;
    }
    this._initPromise = this._build();
    try {
      await this._initPromise;
    } catch (e) {
      this.ready = false;
      this.available = false;
      this._initPromise = null;
    }
  }

  async _build() {
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC({ latencyHint: 'interactive' });
    this.ctx = ctx;
    if (ctx.state === 'suspended') { try { await ctx.resume(); } catch (e) { /* gesture pending */ } }

    // ---- master chain: buses -> master -> compressor -> [dry + reverb send] -> destination
    const master = ctx.createGain();
    master.gain.value = this._muted ? 0.0001 : this.volumes.master;

    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -12;
    comp.ratio.value = 4;
    comp.knee.value = 6;
    comp.attack.value = 0.004;
    comp.release.value = 0.22;

    // A touch of gentle top-end shelf so the mix reads bright on laptop speakers.
    const air = ctx.createBiquadFilter();
    air.type = 'highshelf';
    air.frequency.value = 5200;
    air.gain.value = 2.5;

    const dry = ctx.createGain(); dry.gain.value = 1;
    const send = ctx.createGain(); send.gain.value = 0.12;
    const conv = ctx.createConvolver();
    conv.buffer = this._makeImpulse(1.4, 2.6);
    const wet = ctx.createGain(); wet.gain.value = 1;
    // keep the tail out of the way of the low end
    const wetHP = ctx.createBiquadFilter();
    wetHP.type = 'highpass'; wetHP.frequency.value = 260; wetHP.Q.value = 0.7;

    master.connect(comp);
    comp.connect(air);
    air.connect(dry);
    dry.connect(ctx.destination);
    air.connect(send);
    send.connect(conv);
    conv.connect(wetHP);
    wetHP.connect(wet);
    wet.connect(ctx.destination);

    this.masterGain = master;
    this.comp = comp;
    this.reverbSend = send;
    this.convolver = conv;

    // ---- buses
    this.sfxBus = ctx.createGain();   this.sfxBus.gain.value = this.volumes.sfx;
    this.musicBus = ctx.createGain(); this.musicBus.gain.value = this.volumes.music;
    this.uiBus = ctx.createGain();    this.uiBus.gain.value = this.volumes.ui;
    this.voiceBus = ctx.createGain(); this.voiceBus.gain.value = this.volumes.voice;
    this.sfxBus.connect(master);
    this.musicBus.connect(master);
    this.uiBus.connect(master);
    this.voiceBus.connect(master);

    // music layer crossfade: low-intensity bed vs high-intensity layer
    this.mCore = ctx.createGain(); this.mCore.gain.value = 1;
    this.mLow = ctx.createGain();  this.mLow.gain.value = 1;
    this.mHigh = ctx.createGain(); this.mHigh.gain.value = 0.0001;
    this.mCore.connect(this.musicBus);
    this.mLow.connect(this.musicBus);
    this.mHigh.connect(this.musicBus);

    // Music glue-compression so drums duck the pads a little.
    this.musicComp = ctx.createDynamicsCompressor();
    this.musicComp.threshold.value = -18;
    this.musicComp.ratio.value = 3;
    this.musicComp.knee.value = 10;
    this.musicComp.attack.value = 0.006;
    this.musicComp.release.value = 0.16;
    this.musicBus.disconnect();
    this.musicBus.connect(this.musicComp);
    this.musicComp.connect(master);

    // ---- shared noise buffers
    this.noiseBuf = this._makeNoise(2.0, 'white');
    this.pinkBuf = this._makeNoise(2.0, 'pink');
    this.metalBuf = this._makeNoise(1.0, 'metal');

    this._curves = new Map();
    this.ready = true;

    // If setMusic was requested before init finished, honour it; otherwise open on the menu theme.
    this._startMusic(this.musicName || (this.musicName = 'menu'));
  }

  /** Procedural impulse response: exponentially decaying, progressively darkened noise. */
  _makeImpulse(seconds = 1.4, decay = 2.6) {
    const ctx = this.ctx;
    const rate = ctx.sampleRate;
    const len = Math.max(1, Math.floor(rate * seconds));
    const buf = ctx.createBuffer(2, len, rate);
    for (let c = 0; c < 2; c++) {
      const d = buf.getChannelData(c);
      let lp = 0;
      // sparse early reflections give the tail a sense of a room instead of a wash
      const taps = [0.011, 0.019, 0.031, 0.043, 0.057, 0.079, 0.101];
      for (let i = 0; i < len; i++) {
        const t = i / len;
        const n = vrng() * 2 - 1;
        // cutoff falls as the tail decays -> darker over time
        const k = 0.55 - 0.42 * t;
        lp += k * (n - lp);
        const envv = Math.pow(1 - t, decay) * Math.exp(-3.1 * t);
        d[i] = lp * envv;
      }
      for (let ti = 0; ti < taps.length; ti++) {
        const idx = Math.floor((taps[ti] + (c ? 0.004 : 0)) * rate);
        if (idx < len) d[idx] += (ti % 2 ? -1 : 1) * (0.5 - ti * 0.055);
      }
      // gentle predelay fade-in so the reverb never smears transients
      const pre = Math.floor(rate * 0.012);
      for (let i = 0; i < pre && i < len; i++) d[i] *= i / pre;
    }
    return buf;
  }

  _makeNoise(seconds, kind) {
    const ctx = this.ctx;
    const len = Math.floor(ctx.sampleRate * seconds);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = buf.getChannelData(0);
    if (kind === 'pink') {
      let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
      for (let i = 0; i < len; i++) {
        const w = vrng() * 2 - 1;
        b0 = 0.99886 * b0 + w * 0.0555179;
        b1 = 0.99332 * b1 + w * 0.0750759;
        b2 = 0.96900 * b2 + w * 0.1538520;
        b3 = 0.86650 * b3 + w * 0.3104856;
        b4 = 0.55000 * b4 + w * 0.5329522;
        b5 = -0.7616 * b5 - w * 0.0168980;
        d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.15;
        b6 = w * 0.115926;
      }
    } else if (kind === 'metal') {
      // inharmonic partial soup — used for shield break / clank shimmer
      const parts = 26;
      const fr = [];
      for (let p = 0; p < parts; p++) fr.push(1400 + vrng() * 6200);
      for (let i = 0; i < len; i++) {
        const t = i / ctx.sampleRate;
        let s = 0;
        for (let p = 0; p < parts; p++) s += Math.sin(TAU * fr[p] * t) * Math.exp(-t * (1.5 + p * 0.42));
        d[i] = s / parts;
      }
    } else {
      for (let i = 0; i < len; i++) d[i] = vrng() * 2 - 1;
      return buf;
    }
    // pink/metal: strip DC and normalise so downstream gains mean what they say
    let mean = 0;
    for (let i = 0; i < len; i++) mean += d[i];
    mean /= len;
    let peak = 0;
    for (let i = 0; i < len; i++) { d[i] -= mean; const v = Math.abs(d[i]); if (v > peak) peak = v; }
    if (peak > 1e-6) { const k = 0.94 / peak; for (let i = 0; i < len; i++) d[i] *= k; }
    return buf;
  }

  dispose() {
    for (const u of this._unsubs) { try { u(); } catch (e) { /* ignore */ } }
    this._unsubs.length = 0;
    this._stopAllCharges();
    this.stopMusic();
    this._flushPending(true);
    if (this.ctx) { try { this.ctx.close(); } catch (e) { /* ignore */ } }
    this.ctx = null;
    this.ready = false;
  }

  // ---------------------------------------------------------------------------- node helpers

  _g(v = 1) { const g = this.ctx.createGain(); g.gain.value = v; return g; }

  _bq(type, freq, q = 1, gain = 0) {
    const f = this.ctx.createBiquadFilter();
    f.type = type; f.frequency.value = freq; f.Q.value = q;
    if (gain) f.gain.value = gain;
    return f;
  }

  _osc(type, freq, t0, dur, detune = 0) {
    const o = this.ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(Math.max(8, freq), t0);
    if (detune) o.detune.setValueAtTime(detune, t0);
    o.start(t0);
    o.stop(t0 + dur);
    return o;
  }

  /** @param off  explicit read offset; omit for a random one (keeps repeats from phase-locking) */
  _noise(t0, dur, rate = 1, buf = null, off = null) {
    const s = this.ctx.createBufferSource();
    s.buffer = buf || this.noiseBuf;
    s.loop = true;
    s.playbackRate.value = rate;
    const o = off != null ? off : vrng() * Math.max(0.001, s.buffer.duration - 0.05);
    s.start(t0, o);
    s.stop(t0 + dur);
    return s;
  }

  /** Attack/decay envelope, exponential release. */
  _env(param, t0, peak, atk, dec, floor = 0.0007) {
    param.setValueAtTime(floor, t0);
    param.linearRampToValueAtTime(Math.max(floor * 2, peak), t0 + Math.max(0.0005, atk));
    param.exponentialRampToValueAtTime(floor, t0 + Math.max(0.0015, atk + dec));
  }

  /** Attack / hold / release envelope. */
  _envAHR(param, t0, peak, atk, hold, rel, floor = 0.0007) {
    param.setValueAtTime(floor, t0);
    param.linearRampToValueAtTime(Math.max(floor * 2, peak), t0 + Math.max(0.0005, atk));
    param.setValueAtTime(Math.max(floor * 2, peak), t0 + atk + hold);
    param.exponentialRampToValueAtTime(floor, t0 + atk + hold + Math.max(0.002, rel));
  }

  _shaper(amount) {
    const key = Math.round(amount * 10);
    let c = this._curves.get(key);
    if (!c) {
      const n = 1024;
      c = new Float32Array(n);
      const k = amount * 60;
      for (let i = 0; i < n; i++) {
        const x = (i / (n - 1)) * 2 - 1;
        c[i] = ((1 + k) * x) / (1 + k * Math.abs(x));
      }
      this._curves.set(key, c);
    }
    const ws = this.ctx.createWaveShaper();
    ws.curve = c;
    ws.oversample = '2x';
    return ws;
  }

  // ------------------------------------------------------------------------- voice management

  _prune(now) {
    const v = this._voices;
    let w = 0;
    for (let i = 0; i < v.length; i++) if (v[i].end > now) v[w++] = v[i];
    v.length = w;
  }

  _claim(id, dur) {
    const now = this.ctx.currentTime;
    this._prune(now);
    if (this._voices.length >= this.maxVoices) return false;
    let same = 0;
    for (let i = 0; i < this._voices.length; i++) if (this._voices[i].id === id) same++;
    if (same >= this.maxPerId) return false;
    this._voices.push({ id, end: now + Math.min(4, dur) });
    return true;
  }

  _flushPending(force = false) {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const p = this._pending;
    let w = 0;
    for (let i = 0; i < p.length; i++) {
      if (force || p[i].end <= now) {
        const ns = p[i].nodes;
        for (let j = 0; j < ns.length; j++) { try { ns[j].disconnect(); } catch (e) { /* ignore */ } }
      } else p[w++] = p[i];
    }
    p.length = force ? 0 : w;
  }

  /**
   * Allocate a one-shot output chain. Returns the gain node to build into, or null when the
   * engine is muted / unavailable / voice-limited.
   */
  _alloc(id, dur, { level = 1, pan = 0, bus = null } = {}) {
    if (!this.ready || this._muted || !this.ctx) return null;
    if (!this._claim(id, dur)) return null;
    const out = this._g(level);
    const nodes = [out];
    const dest = bus || this.sfxBus;
    if (pan && this.ctx.createStereoPanner) {
      const p = this.ctx.createStereoPanner();
      p.pan.value = clamp(pan, -1, 1);
      out.connect(p); p.connect(dest);
      nodes.push(p);
    } else {
      out.connect(dest);
    }
    this._pending.push({ nodes, end: this.ctx.currentTime + dur + 0.35 });
    return out;
  }

  _rp() { return 1 + (vrng() - 0.5) * 0.12; }      // +/- 6% pitch
  _rl() { return 0.86 + vrng() * 0.22; }           // level jitter
  _pan(x) { return clamp((x || 0) / 15, -1, 1) * 0.7; }

  // ---------------------------------------------------------------------------------- SFX API

  /**
   * Fire a one-shot.
   * @param {string} id  see the SFX table below
   * @param {object} o   { x, level, pitch, amount }
   */
  play(id, o = {}) {
    if (!this.ready || this._muted || !this.ctx) return;
    const fn = SFX[id];
    if (!fn) return;
    const t0 = this.ctx.currentTime + 0.001;
    // Audio must never break the frame. Set globalThis.__AUDIO_STRICT to surface bugs in dev.
    try { fn(this, t0, o); } catch (e) { if (globalThis.__AUDIO_STRICT) throw e; }
  }

  // -------- hits ------------------------------------------------------------------------

  _hit(t0, o, weight) {
    const pan = this._pan(o.x);
    const p = (o.pitch || 1) * this._rp();
    const lvl = (o.level ?? 1) * this._rl();
    const dur = weight === 'heavy' ? 1.1 : weight === 'mid' ? 0.55 : 0.32;
    const out = this._alloc('hit_' + weight, dur, { level: lvl, pan });
    if (!out) return;
    const ctx = this.ctx;

    if (weight === 'light') {
      // bright click transient + tight noise burst + a small body
      const click = this._osc('square', 2050 * p, t0, 0.05);
      const cg = this._g(0);
      this._env(cg.gain, t0, 0.5, 0.0009, 0.034);
      const cf = this._bq('bandpass', 2300 * p, 2.2);
      click.connect(cf); cf.connect(cg); cg.connect(out);

      const n = this._noise(t0, 0.09, 1.5 + vrng() * 0.4);
      const nf = this._bq('bandpass', 3400 * p, 1.1);
      const ng = this._g(0);
      this._env(ng.gain, t0, 0.55, 0.001, 0.06);
      n.connect(nf); nf.connect(ng); ng.connect(out);

      const body = this._osc('sine', 250 * p, t0, 0.14);
      body.frequency.exponentialRampToValueAtTime(120 * p, t0 + 0.09);
      const bg = this._g(0);
      this._env(bg.gain, t0, 0.65, 0.0015, 0.12);
      body.connect(bg); bg.connect(out);
      return;
    }

    if (weight === 'mid') {
      const click = this._osc('square', 1500 * p, t0, 0.06);
      const cg = this._g(0);
      this._env(cg.gain, t0, 0.4, 0.001, 0.04);
      const cf = this._bq('bandpass', 1800 * p, 1.6);
      click.connect(cf); cf.connect(cg); cg.connect(out);

      const body = this._osc('sine', 190 * p, t0, 0.3);
      body.frequency.exponentialRampToValueAtTime(78 * p, t0 + 0.13);
      const bg = this._g(0);
      this._env(bg.gain, t0, 0.95, 0.002, 0.26);
      const sh = this._shaper(0.35);
      body.connect(sh); sh.connect(bg); bg.connect(out);

      const n = this._noise(t0, 0.2, 1.0 + vrng() * 0.3);
      const nf = this._bq('bandpass', 1500 * p, 0.8);
      const ng = this._g(0);
      this._env(ng.gain, t0, 0.5, 0.0015, 0.17);
      n.connect(nf); nf.connect(ng); ng.connect(out);

      const tail = this._osc('triangle', 620 * p, t0, 0.22);
      tail.frequency.exponentialRampToValueAtTime(300 * p, t0 + 0.2);
      const tg = this._g(0);
      this._env(tg.gain, t0, 0.22, 0.003, 0.2);
      tail.connect(tg); tg.connect(out);
      return;
    }

    // ---- heavy: 60-90 Hz thump with a fast pitch drop, distorted mid, bright crack
    const sub = this._osc('sine', 320 * p, t0, 0.7);
    sub.frequency.exponentialRampToValueAtTime(76 * p, t0 + 0.055);
    sub.frequency.exponentialRampToValueAtTime(52 * p, t0 + 0.45);
    const subg = this._g(0);
    this._envAHR(subg.gain, t0, 1.35, 0.003, 0.05, 0.5);
    sub.connect(subg); subg.connect(out);

    const mid = this._osc('sawtooth', 210 * p, t0, 0.34);
    mid.frequency.exponentialRampToValueAtTime(88 * p, t0 + 0.16);
    const midf = this._bq('lowpass', 1500, 1.4);
    midf.frequency.setValueAtTime(1500, t0);
    midf.frequency.exponentialRampToValueAtTime(320, t0 + 0.3);
    const midsh = this._shaper(0.85);
    const midg = this._g(0);
    this._env(midg.gain, t0, 0.5, 0.002, 0.3);
    mid.connect(midsh); midsh.connect(midf); midf.connect(midg); midg.connect(out);

    const crack = this._noise(t0, 0.16, 1.2 + vrng() * 0.5);
    const cf2 = this._bq('bandpass', 2900 * p, 0.9);
    cf2.frequency.setValueAtTime(2900 * p, t0);
    cf2.frequency.exponentialRampToValueAtTime(900, t0 + 0.15);
    const cg2 = this._g(0);
    this._env(cg2.gain, t0, 0.75, 0.0012, 0.14);
    crack.connect(cf2); cf2.connect(cg2); cg2.connect(out);

    // long body tail through the room
    const tail = this._noise(t0, 0.55, 0.45, this.pinkBuf);
    const tf = this._bq('lowpass', 700, 0.9);
    const tg2 = this._g(0);
    this._env(tg2.gain, t0, 0.3, 0.01, 0.5);
    tail.connect(tf); tf.connect(tg2); tg2.connect(out);
  }

  // -------- elemental variants ----------------------------------------------------------

  _burn(t0, o) {
    const out = this._alloc('burn', 0.95, { level: (o.level ?? 1) * this._rl(), pan: this._pan(o.x) });
    if (!out) return;
    const p = (o.pitch || 1) * this._rp();
    // filtered noise swell
    const n = this._noise(t0, 0.85, 0.8);
    const f = this._bq('bandpass', 380 * p, 0.7);
    f.frequency.setValueAtTime(300 * p, t0);
    f.frequency.exponentialRampToValueAtTime(1700 * p, t0 + 0.16);
    f.frequency.exponentialRampToValueAtTime(240 * p, t0 + 0.8);
    const g = this._g(0);
    this._envAHR(g.gain, t0, 0.85, 0.05, 0.06, 0.7);
    const sh = this._shaper(0.4);
    n.connect(f); f.connect(sh); sh.connect(g); g.connect(out);
    // low whump so fire has weight
    const s = this._osc('sine', 150 * p, t0, 0.4);
    s.frequency.exponentialRampToValueAtTime(58 * p, t0 + 0.3);
    const sg = this._g(0);
    this._env(sg.gain, t0, 0.7, 0.006, 0.36);
    s.connect(sg); sg.connect(out);
    // crackle: short bandpassed grains
    for (let i = 0; i < 7; i++) {
      const ct = t0 + 0.04 + vrng() * 0.6;
      const cn = this._noise(ct, 0.05, 1.4 + vrng());
      const cf = this._bq('bandpass', 1600 + vrng() * 3400, 6);
      const cg = this._g(0);
      this._env(cg.gain, ct, 0.28 + vrng() * 0.2, 0.001, 0.035);
      cn.connect(cf); cf.connect(cg); cg.connect(out);
    }
  }

  _zap(t0, o) {
    const out = this._alloc('zap', 0.55, { level: (o.level ?? 1) * this._rl(), pan: this._pan(o.x) });
    if (!out) return;
    const p = (o.pitch || 1) * this._rp();
    // FM ping: fast index decay
    const car = this._osc('sine', 900 * p, t0, 0.35);
    const mod = this._osc('sine', 900 * p * 2.71, t0, 0.35);
    const mg = this._g(0);
    this._env(mg.gain, t0, 2600 * p, 0.001, 0.11);
    mod.connect(mg); mg.connect(car.frequency);
    car.frequency.exponentialRampToValueAtTime(430 * p, t0 + 0.3);
    const cg = this._g(0);
    this._env(cg.gain, t0, 0.65, 0.001, 0.3);
    car.connect(cg); cg.connect(out);
    // crackling electric noise
    const n = this._noise(t0, 0.22, 2.0);
    const hp = this._bq('highpass', 2400, 0.8);
    const ng = this._g(0);
    this._env(ng.gain, t0, 0.5, 0.001, 0.2);
    const sh = this._shaper(0.9);
    n.connect(sh); sh.connect(hp); hp.connect(ng); ng.connect(out);
    // stuttering arcs
    for (let i = 0; i < 5; i++) {
      const at = t0 + 0.01 + vrng() * 0.2;
      const a = this._osc('square', 2400 + vrng() * 3600, at, 0.03);
      const ag = this._g(0);
      this._env(ag.gain, at, 0.16, 0.0006, 0.022);
      a.connect(ag); ag.connect(out);
    }
    // low thump under it
    const s = this._osc('sine', 190 * p, t0, 0.2);
    s.frequency.exponentialRampToValueAtTime(70, t0 + 0.16);
    const sg = this._g(0);
    this._env(sg.gain, t0, 0.55, 0.002, 0.18);
    s.connect(sg); sg.connect(out);
  }

  _freeze(t0, o) {
    const out = this._alloc('freeze', 1.5, { level: (o.level ?? 1) * this._rl(), pan: this._pan(o.x) });
    if (!out) return;
    const p = (o.pitch || 1) * this._rp();
    // bell-like FM cluster (inharmonic ratios)
    const ratios = [1, 1.483, 2.107, 2.98];
    for (let i = 0; i < ratios.length; i++) {
      const f = 740 * p * ratios[i];
      const car = this._osc('sine', f, t0, 1.25);
      const mod = this._osc('sine', f * 1.414, t0, 1.25);
      const mg = this._g(0);
      this._env(mg.gain, t0, f * 1.3, 0.002, 0.35);
      mod.connect(mg); mg.connect(car.frequency);
      const cg = this._g(0);
      this._env(cg.gain, t0, 0.34 / (1 + i * 0.75), 0.004, 1.1 - i * 0.16);
      car.connect(cg); cg.connect(out);
    }
    // shimmer: high noise through a slow-sweeping resonant band
    const n = this._noise(t0, 1.1, 1.6);
    const bp = this._bq('bandpass', 5200 * p, 3.5);
    bp.frequency.setValueAtTime(5200 * p, t0);
    bp.frequency.exponentialRampToValueAtTime(9200, t0 + 0.9);
    const ng = this._g(0);
    this._envAHR(ng.gain, t0, 0.24, 0.06, 0.1, 0.9);
    n.connect(bp); bp.connect(ng); ng.connect(out);
    // frost crunch
    const c = this._noise(t0, 0.12, 0.7);
    const cf = this._bq('lowpass', 900, 1.2);
    const cg2 = this._g(0);
    this._env(cg2.gain, t0, 0.5, 0.001, 0.1);
    c.connect(cf); cf.connect(cg2); cg2.connect(out);
  }

  _slash(t0, o) {
    const out = this._alloc('slash', 0.45, { level: (o.level ?? 1) * this._rl(), pan: this._pan(o.x) });
    if (!out) return;
    const p = (o.pitch || 1) * this._rp();
    const n = this._noise(t0, 0.34, 1.35);
    const bp = this._bq('bandpass', 900 * p, 3.6);
    bp.frequency.setValueAtTime(700 * p, t0);
    bp.frequency.exponentialRampToValueAtTime(5600 * p, t0 + 0.07);
    bp.frequency.exponentialRampToValueAtTime(1100 * p, t0 + 0.3);
    const g = this._g(0);
    this._env(g.gain, t0, 0.85, 0.006, 0.3);
    n.connect(bp); bp.connect(g); g.connect(out);
    // metallic ring
    const r = this._osc('triangle', 3100 * p, t0, 0.28);
    r.frequency.exponentialRampToValueAtTime(1700 * p, t0 + 0.25);
    const rg = this._g(0);
    this._env(rg.gain, t0, 0.2, 0.002, 0.26);
    r.connect(rg); rg.connect(out);
    // impact body
    const b = this._osc('sine', 200 * p, t0, 0.18);
    b.frequency.exponentialRampToValueAtTime(85, t0 + 0.14);
    const bg = this._g(0);
    this._env(bg.gain, t0, 0.5, 0.002, 0.16);
    b.connect(bg); bg.connect(out);
  }

  // -------- movement / defense ----------------------------------------------------------

  _whoosh(t0, o) {
    const size = clamp(o.amount ?? 0.5, 0, 1);
    const dur = 0.18 + size * 0.3;
    const out = this._alloc('whoosh', dur + 0.1, {
      level: (o.level ?? 1) * (0.32 + size * 0.6) * this._rl(), pan: this._pan(o.x),
    });
    if (!out) return;
    const p = (o.pitch || 1) * this._rp();
    const n = this._noise(t0, dur, 0.8 + size * 0.6, this.pinkBuf);
    const bp = this._bq('bandpass', 500, 1.5 + size * 1.5);
    const top = (1500 - size * 700) * p;
    bp.frequency.setValueAtTime(top * 0.45, t0);
    bp.frequency.exponentialRampToValueAtTime(top, t0 + dur * 0.4);
    bp.frequency.exponentialRampToValueAtTime(top * 0.28, t0 + dur);
    const g = this._g(0);
    this._env(g.gain, t0, 0.55 + size * 0.5, dur * 0.35, dur * 0.7);
    n.connect(bp); bp.connect(g); g.connect(out);
    if (size > 0.55) {
      const s = this._osc('sine', 160 * p, t0, dur);
      s.frequency.exponentialRampToValueAtTime(70, t0 + dur);
      const sg = this._g(0);
      this._env(sg.gain, t0, 0.3 * size, dur * 0.3, dur * 0.7);
      s.connect(sg); sg.connect(out);
    }
  }

  _shieldHit(t0, o) {
    const out = this._alloc('shieldHit', 0.6, { level: (o.level ?? 1) * this._rl(), pan: this._pan(o.x) });
    if (!out) return;
    const p = (o.pitch || 1) * this._rp();
    // rubbery boing: resonant lowpass on a fast pitch-dropping triangle
    const o1 = this._osc('triangle', 460 * p, t0, 0.5);
    o1.frequency.exponentialRampToValueAtTime(150 * p, t0 + 0.12);
    o1.frequency.exponentialRampToValueAtTime(210 * p, t0 + 0.34);
    const lp = this._bq('lowpass', 1400, 11);
    lp.frequency.setValueAtTime(1400, t0);
    lp.frequency.exponentialRampToValueAtTime(420, t0 + 0.4);
    const g = this._g(0);
    this._env(g.gain, t0, 0.8, 0.004, 0.45);
    o1.connect(lp); lp.connect(g); g.connect(out);
    // wobble partial
    const o2 = this._osc('sine', 690 * p, t0, 0.3, 12);
    const g2 = this._g(0);
    this._env(g2.gain, t0, 0.25, 0.005, 0.27);
    o2.connect(g2); g2.connect(out);
    // contact tick
    const n = this._noise(t0, 0.05, 1.2);
    const nf = this._bq('bandpass', 1900, 1.4);
    const ng = this._g(0);
    this._env(ng.gain, t0, 0.3, 0.001, 0.04);
    n.connect(nf); nf.connect(ng); ng.connect(out);
  }

  _shieldBreak(t0, o) {
    const out = this._alloc('shieldBreak', 1.6, { level: (o.level ?? 1) * 1.15, pan: this._pan(o.x) });
    if (!out) return;
    // glass shatter: a burst of detuned high partials + noise sizzle + a low crack
    const base = 1500 * this._rp();
    for (let i = 0; i < 16; i++) {
      const st = t0 + vrng() * 0.13;
      const f = base * (0.8 + vrng() * 3.6);
      const osc = this._osc('sine', f, st, 0.5 + vrng() * 0.6, (vrng() - 0.5) * 30);
      const g = this._g(0);
      this._env(g.gain, st, 0.16 + vrng() * 0.14, 0.0015, 0.28 + vrng() * 0.5);
      osc.connect(g); g.connect(out);
    }
    const m = this._noise(t0, 0.8, 1, this.metalBuf, 0);
    const mg = this._g(0);
    this._env(mg.gain, t0, 1.1, 0.002, 0.7);
    const hp = this._bq('highpass', 900, 0.7);
    m.connect(hp); hp.connect(mg); mg.connect(out);

    const n = this._noise(t0, 0.6, 1.7);
    const nf = this._bq('highpass', 3200, 0.8);
    const ng = this._g(0);
    this._env(ng.gain, t0, 0.45, 0.001, 0.55);
    n.connect(nf); nf.connect(ng); ng.connect(out);

    const s = this._osc('sine', 220, t0, 0.5);
    s.frequency.exponentialRampToValueAtTime(48, t0 + 0.3);
    const sg = this._g(0);
    this._env(sg.gain, t0, 1.0, 0.002, 0.45);
    s.connect(sg); sg.connect(out);
  }

  _parry(t0, o) {
    const out = this._alloc('parry', 1.0, { level: (o.level ?? 1) * 1.1, pan: this._pan(o.x) });
    if (!out) return;
    // bright ping...
    const f = 2350 * this._rp();
    const car = this._osc('sine', f, t0, 0.7);
    const mod = this._osc('sine', f * 3.03, t0, 0.7);
    const mg = this._g(0);
    this._env(mg.gain, t0, f * 1.5, 0.001, 0.07);
    mod.connect(mg); mg.connect(car.frequency);
    const cg = this._g(0);
    this._env(cg.gain, t0, 0.7, 0.001, 0.62);
    car.connect(cg); cg.connect(out);
    const h = this._osc('triangle', f * 1.5, t0, 0.35);
    const hg = this._g(0);
    this._env(hg.gain, t0, 0.28, 0.001, 0.32);
    h.connect(hg); hg.connect(out);
    const n = this._noise(t0, 0.06, 2.2);
    const nf = this._bq('highpass', 4000, 0.7);
    const ng = this._g(0);
    this._env(ng.gain, t0, 0.4, 0.0006, 0.05);
    n.connect(nf); nf.connect(ng); ng.connect(out);
    // ...and a moment of near-silence: duck everything for a beat
    this._duckBus(0.16, 0.34);
  }

  _jump(t0, o) {
    const out = this._alloc('jump', 0.3, { level: (o.level ?? 1) * 0.7 * this._rl(), pan: this._pan(o.x) });
    if (!out) return;
    const p = (o.pitch || 1) * this._rp();
    const n = this._noise(t0, 0.16, 1.1, this.pinkBuf);
    const bp = this._bq('bandpass', 700 * p, 1.2);
    bp.frequency.setValueAtTime(700 * p, t0);
    bp.frequency.exponentialRampToValueAtTime(2000 * p, t0 + 0.14);
    const g = this._g(0);
    this._env(g.gain, t0, 0.45, 0.004, 0.15);
    n.connect(bp); bp.connect(g); g.connect(out);
    const s = this._osc('sine', 180 * p, t0, 0.14);
    s.frequency.exponentialRampToValueAtTime(420 * p, t0 + 0.12);
    const sg = this._g(0);
    this._env(sg.gain, t0, 0.34, 0.003, 0.12);
    s.connect(sg); sg.connect(out);
  }

  _doubleJump(t0, o) {
    const out = this._alloc('doubleJump', 0.7, { level: (o.level ?? 1) * 0.8 * this._rl(), pan: this._pan(o.x) });
    if (!out) return;
    const p = (o.pitch || 1) * this._rp();
    const n = this._noise(t0, 0.22, 1.3, this.pinkBuf);
    const bp = this._bq('bandpass', 900 * p, 1.4);
    bp.frequency.setValueAtTime(900 * p, t0);
    bp.frequency.exponentialRampToValueAtTime(3000 * p, t0 + 0.18);
    const g = this._g(0);
    this._env(g.gain, t0, 0.5, 0.006, 0.2);
    n.connect(bp); bp.connect(g); g.connect(out);
    // chime: rising perfect fifth
    const notes = [1046.5, 1568.0];
    for (let i = 0; i < notes.length; i++) {
      const st = t0 + i * 0.055;
      const osc = this._osc('triangle', notes[i] * p, st, 0.5);
      const og = this._g(0);
      this._env(og.gain, st, 0.24 - i * 0.05, 0.003, 0.42);
      const bell = this._osc('sine', notes[i] * p * 2.4, st, 0.28);
      const bg = this._g(0);
      this._env(bg.gain, st, 0.08, 0.002, 0.24);
      osc.connect(og); og.connect(out);
      bell.connect(bg); bg.connect(out);
    }
  }

  _land(t0, o) {
    const v = clamp(o.amount ?? 0.4, 0, 1);
    const out = this._alloc('land', 0.5, { level: (o.level ?? 1) * (0.35 + v * 0.75) * this._rl(), pan: this._pan(o.x) });
    if (!out) return;
    const p = (o.pitch || 1) * this._rp();
    const s = this._osc('sine', (150 + v * 90) * p, t0, 0.36);
    s.frequency.exponentialRampToValueAtTime((48 + v * 22) * p, t0 + 0.11);
    const sg = this._g(0);
    this._env(sg.gain, t0, 0.6 + v * 0.7, 0.002, 0.3);
    s.connect(sg); sg.connect(out);

    const n = this._noise(t0, 0.18 + v * 0.12, 0.75);
    const lp = this._bq('lowpass', 900 + v * 2200, 1.1);
    lp.frequency.setValueAtTime(900 + v * 2200, t0);
    lp.frequency.exponentialRampToValueAtTime(300, t0 + 0.2);
    const ng = this._g(0);
    this._env(ng.gain, t0, 0.3 + v * 0.45, 0.0015, 0.2 + v * 0.14);
    n.connect(lp); lp.connect(ng); ng.connect(out);

    if (v > 0.6) {
      const c = this._noise(t0, 0.09, 1.8);
      const cf = this._bq('bandpass', 2600, 1.0);
      const cg = this._g(0);
      this._env(cg.gain, t0, 0.3 * v, 0.001, 0.08);
      c.connect(cf); cf.connect(cg); cg.connect(out);
    }
  }

  _footstep(t0, o) {
    const out = this._alloc('footstep', 0.16, { level: (o.level ?? 1) * 0.36 * this._rl(), pan: this._pan(o.x) });
    if (!out) return;
    const p = (o.pitch || 1) * this._rp();
    const n = this._noise(t0, 0.1, 1.1);
    const bp = this._bq('bandpass', 1400 * p, 1.1);
    bp.frequency.setValueAtTime(1400 * p, t0);
    bp.frequency.exponentialRampToValueAtTime(600 * p, t0 + 0.08);
    const g = this._g(0);
    this._env(g.gain, t0, 0.5, 0.001, 0.085);
    n.connect(bp); bp.connect(g); g.connect(out);
    const s = this._osc('sine', 140 * p, t0, 0.09);
    s.frequency.exponentialRampToValueAtTime(62, t0 + 0.07);
    const sg = this._g(0);
    this._env(sg.gain, t0, 0.4, 0.002, 0.075);
    s.connect(sg); sg.connect(out);
  }

  _scrape(t0, o, { dur = 0.28, top = 2600, level = 0.5, thump = 0.35 } = {}) {
    const out = this._alloc(o.id || 'scrape', dur + 0.1, {
      level: (o.level ?? 1) * level * this._rl(), pan: this._pan(o.x),
    });
    if (!out) return;
    const p = (o.pitch || 1) * this._rp();
    const n = this._noise(t0, dur, 1.0, this.pinkBuf);
    const bp = this._bq('bandpass', top * p, 1.3);
    bp.frequency.setValueAtTime(top * 0.5 * p, t0);
    bp.frequency.exponentialRampToValueAtTime(top * p, t0 + dur * 0.25);
    bp.frequency.exponentialRampToValueAtTime(top * 0.22 * p, t0 + dur);
    const g = this._g(0);
    this._env(g.gain, t0, 0.7, 0.008, dur);
    n.connect(bp); bp.connect(g); g.connect(out);
    if (thump > 0) {
      const s = this._osc('sine', 170 * p, t0, 0.16);
      s.frequency.exponentialRampToValueAtTime(66, t0 + 0.13);
      const sg = this._g(0);
      this._env(sg.gain, t0, thump, 0.002, 0.14);
      s.connect(sg); sg.connect(out);
    }
  }

  _grab(t0, o) {
    const out = this._alloc('grab', 0.3, { level: (o.level ?? 1) * 0.85 * this._rl(), pan: this._pan(o.x) });
    if (!out) return;
    const p = (o.pitch || 1) * this._rp();
    const n = this._noise(t0, 0.14, 0.6);
    const lp = this._bq('lowpass', 1600, 1.5);
    lp.frequency.setValueAtTime(1600, t0);
    lp.frequency.exponentialRampToValueAtTime(400, t0 + 0.12);
    const g = this._g(0);
    this._env(g.gain, t0, 0.7, 0.003, 0.12);
    n.connect(lp); lp.connect(g); g.connect(out);
    const s = this._osc('triangle', 300 * p, t0, 0.16);
    s.frequency.exponentialRampToValueAtTime(120 * p, t0 + 0.12);
    const sg = this._g(0);
    this._env(sg.gain, t0, 0.45, 0.002, 0.14);
    s.connect(sg); sg.connect(out);
  }

  _throw(t0, o) {
    const out = this._alloc('throw', 0.6, { level: (o.level ?? 1) * this._rl(), pan: this._pan(o.x) });
    if (!out) return;
    const p = (o.pitch || 1) * this._rp();
    const n = this._noise(t0, 0.34, 1.0, this.pinkBuf);
    const bp = this._bq('bandpass', 600 * p, 1.1);
    bp.frequency.setValueAtTime(600 * p, t0);
    bp.frequency.exponentialRampToValueAtTime(2600 * p, t0 + 0.16);
    bp.frequency.exponentialRampToValueAtTime(500 * p, t0 + 0.33);
    const g = this._g(0);
    this._env(g.gain, t0, 0.7, 0.02, 0.3);
    n.connect(bp); bp.connect(g); g.connect(out);
    const s = this._osc('sine', 260 * p, t0, 0.3);
    s.frequency.exponentialRampToValueAtTime(70 * p, t0 + 0.22);
    const sg = this._g(0);
    this._env(sg.gain, t0, 0.85, 0.004, 0.28);
    const sh = this._shaper(0.4);
    s.connect(sh); sh.connect(sg); sg.connect(out);
  }

  _ledgeGrab(t0, o) {
    const out = this._alloc('ledgeGrab', 0.35, { level: (o.level ?? 1) * 0.7 * this._rl(), pan: this._pan(o.x) });
    if (!out) return;
    const p = (o.pitch || 1) * this._rp();
    const n = this._noise(t0, 0.2, 0.9);
    const bp = this._bq('bandpass', 1200 * p, 1.6);
    bp.frequency.setValueAtTime(1200 * p, t0);
    bp.frequency.exponentialRampToValueAtTime(500, t0 + 0.18);
    const g = this._g(0);
    this._env(g.gain, t0, 0.55, 0.002, 0.18);
    n.connect(bp); bp.connect(g); g.connect(out);
    const c = this._osc('triangle', 900 * p, t0, 0.2);
    const cg = this._g(0);
    this._env(cg.gain, t0, 0.16, 0.002, 0.18);
    c.connect(cg); cg.connect(out);
  }

  _clank(t0, o) {
    const out = this._alloc('clank', 0.7, { level: (o.level ?? 1) * this._rl(), pan: this._pan(o.x) });
    if (!out) return;
    const p = (o.pitch || 1) * this._rp();
    const ratios = [1, 1.71, 2.43, 3.11, 4.02];
    for (let i = 0; i < ratios.length; i++) {
      const osc = this._osc('triangle', 1250 * p * ratios[i], t0, 0.55, (vrng() - 0.5) * 24);
      const g = this._g(0);
      this._env(g.gain, t0, 0.3 / (1 + i * 0.7), 0.0012, 0.5 - i * 0.07);
      osc.connect(g); g.connect(out);
    }
    const n = this._noise(t0, 0.1, 2.0);
    const hp = this._bq('highpass', 3000, 0.8);
    const ng = this._g(0);
    this._env(ng.gain, t0, 0.5, 0.0008, 0.09);
    n.connect(hp); hp.connect(ng); ng.connect(out);
    this._duckBus(0.08, 0.6);
  }

  _ko(t0, o) {
    const out = this._alloc('ko', 2.4, { level: (o.level ?? 1) * 1.25, pan: this._pan(o.x) * 0.5 });
    if (!out) return;
    // big filtered explosion
    const n = this._noise(t0, 1.6, 0.6, this.pinkBuf);
    const lp = this._bq('lowpass', 6000, 1.0);
    lp.frequency.setValueAtTime(6000, t0);
    lp.frequency.exponentialRampToValueAtTime(220, t0 + 1.3);
    const sh = this._shaper(0.6);
    const g = this._g(0);
    this._envAHR(g.gain, t0, 1.1, 0.006, 0.07, 1.4);
    n.connect(sh); sh.connect(lp); lp.connect(g); g.connect(out);
    // sub detonation
    const s = this._osc('sine', 210, t0, 1.1);
    s.frequency.exponentialRampToValueAtTime(38, t0 + 0.55);
    const sg = this._g(0);
    this._envAHR(sg.gain, t0, 1.5, 0.004, 0.1, 0.9);
    s.connect(sg); sg.connect(out);
    // long descending whistle
    const w = this._osc('sine', 2600, t0 + 0.04, 1.9);
    w.frequency.exponentialRampToValueAtTime(190, t0 + 1.7);
    const wg = this._g(0);
    this._envAHR(wg.gain, t0 + 0.04, 0.32, 0.05, 0.9, 0.85);
    const wbp = this._bq('bandpass', 2200, 1.2);
    w.connect(wbp); wbp.connect(wg); wg.connect(out);
    // debris
    for (let i = 0; i < 9; i++) {
      const dt2 = t0 + 0.1 + vrng() * 0.8;
      const d = this._noise(dt2, 0.08, 1.2 + vrng());
      const df = this._bq('bandpass', 700 + vrng() * 2600, 4);
      const dg = this._g(0);
      this._env(dg.gain, dt2, 0.16 + vrng() * 0.12, 0.001, 0.07);
      d.connect(df); df.connect(dg); dg.connect(out);
    }
    this._duckBus(0.9, 0.42);
  }

  _respawn(t0, o) {
    const out = this._alloc('respawn', 1.4, { level: (o.level ?? 1) * 0.9, pan: this._pan(o.x) });
    if (!out) return;
    // rising swell
    const n = this._noise(t0, 0.7, 1.2);
    const bp = this._bq('bandpass', 400, 2.0);
    bp.frequency.setValueAtTime(400, t0);
    bp.frequency.exponentialRampToValueAtTime(4800, t0 + 0.62);
    const g = this._g(0);
    this._envAHR(g.gain, t0, 0.4, 0.55, 0.02, 0.12);
    n.connect(bp); bp.connect(g); g.connect(out);
    // arrival triad
    const notes = [523.25, 659.25, 783.99, 1046.5];
    for (let i = 0; i < notes.length; i++) {
      const st = t0 + 0.6 + i * 0.045;
      const osc = this._osc('triangle', notes[i], st, 0.7);
      const og = this._g(0);
      this._env(og.gain, st, 0.22, 0.004, 0.6);
      const bell = this._osc('sine', notes[i] * 2, st, 0.45);
      const bg = this._g(0);
      this._env(bg.gain, st, 0.07, 0.003, 0.4);
      osc.connect(og); og.connect(out);
      bell.connect(bg); bg.connect(out);
    }
  }

  _countdown(t0, o) {
    const n = o.amount ?? 3;
    const final = n <= 0;
    const out = this._alloc('countdown', final ? 1.2 : 0.4, { level: 1.0, bus: this.uiBus });
    if (!out) return;
    if (!final) {
      const f = n >= 3 ? 620 : n === 2 ? 700 : 784;
      const osc = this._osc('square', f, t0, 0.22);
      const og = this._g(0);
      this._envAHR(og.gain, t0, 0.28, 0.003, 0.06, 0.14);
      const lp = this._bq('lowpass', 2600, 1.0);
      osc.connect(lp); lp.connect(og); og.connect(out);
      const s = this._osc('sine', f * 2, t0, 0.2);
      const sg = this._g(0);
      this._env(sg.gain, t0, 0.14, 0.002, 0.18);
      s.connect(sg); sg.connect(out);
      return;
    }
    // "GO" — a bright power chord stab
    const root = 523.25;
    const chord = [root, root * 1.5, root * 2, root * 3];
    for (let i = 0; i < chord.length; i++) {
      const osc = this._osc('sawtooth', chord[i], t0, 0.9, (vrng() - 0.5) * 14);
      const g = this._g(0);
      this._envAHR(g.gain, t0, 0.2 / (1 + i * 0.4), 0.004, 0.12, 0.7);
      const lp = this._bq('lowpass', 4200, 1.2);
      lp.frequency.setValueAtTime(4200, t0);
      lp.frequency.exponentialRampToValueAtTime(900, t0 + 0.8);
      osc.connect(lp); lp.connect(g); g.connect(out);
    }
    const sub = this._osc('sine', 130.8, t0, 0.6);
    const sg = this._g(0);
    this._env(sg.gain, t0, 0.8, 0.004, 0.55);
    sub.connect(sg); sg.connect(out);
    const n2 = this._noise(t0, 0.3, 1.5);
    const hp = this._bq('highpass', 2200, 0.8);
    const ng = this._g(0);
    this._env(ng.gain, t0, 0.35, 0.002, 0.28);
    n2.connect(hp); hp.connect(ng); ng.connect(out);
  }

  _menu(t0, o, kind) {
    const out = this._alloc('menu_' + kind, kind === 'move' ? 0.2 : 0.9, { level: 0.9, bus: this.uiBus });
    if (!out) return;
    if (kind === 'move') {
      const f = 1180 * this._rp();
      const osc = this._osc('square', f, t0, 0.09);
      const g = this._g(0);
      this._env(g.gain, t0, 0.2, 0.001, 0.08);
      const bp = this._bq('bandpass', f, 2.0);
      osc.connect(bp); bp.connect(g); g.connect(out);
      const n = this._noise(t0, 0.03, 2.2);
      const hp = this._bq('highpass', 5000, 0.7);
      const ng = this._g(0);
      this._env(ng.gain, t0, 0.16, 0.0006, 0.026);
      n.connect(hp); hp.connect(ng); ng.connect(out);
      return;
    }
    const rising = kind === 'confirm';
    const notes = rising ? [659.25, 987.77, 1318.5] : [587.33, 440, 329.63];
    for (let i = 0; i < notes.length; i++) {
      const st = t0 + i * 0.055;
      const osc = this._osc('triangle', notes[i], st, 0.5);
      const g = this._g(0);
      this._env(g.gain, st, 0.24 - i * 0.03, 0.003, rising ? 0.45 : 0.28);
      osc.connect(g); g.connect(out);
      if (rising) {
        const sh2 = this._osc('sine', notes[i] * 3, st, 0.3);
        const sg = this._g(0);
        this._env(sg.gain, st, 0.05, 0.002, 0.28);
        sh2.connect(sg); sg.connect(out);
      }
    }
    if (rising) {
      const n = this._noise(t0 + 0.05, 0.5, 1.6);
      const bp = this._bq('bandpass', 3000, 2.5);
      bp.frequency.setValueAtTime(3000, t0 + 0.05);
      bp.frequency.exponentialRampToValueAtTime(9000, t0 + 0.5);
      const ng = this._g(0);
      this._env(ng.gain, t0 + 0.05, 0.14, 0.05, 0.42);
      n.connect(bp); bp.connect(ng); ng.connect(out);
    }
  }

  _fanfare(t0, win = true) {
    const out = this._alloc('fanfare', 2.6, { level: 1.0, bus: this.uiBus });
    if (!out) return;
    // I - V - vi - I(oct) triumphant, or a minor fall on a loss
    const seq = win
      ? [[0, [523.25, 659.25, 783.99]], [0.22, [587.33, 739.99, 987.77]], [0.44, [659.25, 830.61, 1046.5]], [0.7, [783.99, 1046.5, 1318.5]]]
      : [[0, [523.25, 622.25, 783.99]], [0.28, [466.16, 587.33, 698.46]], [0.6, [415.3, 523.25, 622.25]]];
    for (let s = 0; s < seq.length; s++) {
      const st = t0 + seq[s][0];
      const ch = seq[s][1];
      const last = s === seq.length - 1;
      for (let i = 0; i < ch.length; i++) {
        const osc = this._osc('sawtooth', ch[i], st, last ? 1.6 : 0.4, (vrng() - 0.5) * 10);
        const lp = this._bq('lowpass', 3600, 1.1);
        lp.frequency.setValueAtTime(3600, st);
        lp.frequency.exponentialRampToValueAtTime(1100, st + (last ? 1.4 : 0.35));
        const g = this._g(0);
        this._envAHR(g.gain, st, 0.16, 0.01, last ? 0.5 : 0.1, last ? 1.0 : 0.28);
        osc.connect(lp); lp.connect(g); g.connect(out);
      }
      const sub = this._osc('sine', ch[0] / 4, st, last ? 1.4 : 0.36);
      const sg = this._g(0);
      this._envAHR(sg.gain, st, 0.5, 0.006, last ? 0.4 : 0.08, last ? 0.9 : 0.24);
      sub.connect(sg); sg.connect(out);
    }
  }

  // -------- charge loop -----------------------------------------------------------------

  startCharge(fighter) {
    if (!this.ready || this._muted || !this.ctx || !fighter) return;
    if (this._charge.has(fighter.id)) return;
    const ctx = this.ctx;
    const t0 = ctx.currentTime;
    const out = this._g(0);
    const pan = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
    if (pan) { pan.pan.value = this._pan(fighter.x); out.connect(pan); pan.connect(this.sfxBus); }
    else out.connect(this.sfxBus);

    const vp = fighter.char?.design?.voice?.pitch || 1;
    const base = 96 * vp;
    const o1 = ctx.createOscillator(); o1.type = 'sawtooth'; o1.frequency.value = base;
    const o2 = ctx.createOscillator(); o2.type = 'sawtooth'; o2.frequency.value = base * 1.005; o2.detune.value = 9;
    const sub = ctx.createOscillator(); sub.type = 'sine'; sub.frequency.value = base * 0.5;
    const lp = this._bq('lowpass', 400, 7);
    const sh = this._shaper(0.5);
    const og = this._g(0.5);
    o1.connect(sh); o2.connect(sh); sh.connect(lp); lp.connect(og); og.connect(out);
    const sg = this._g(0.5);
    sub.connect(sg); sg.connect(out);

    // shimmer layer that rises with charge
    const shim = ctx.createOscillator(); shim.type = 'triangle'; shim.frequency.value = base * 8;
    const shg = this._g(0.0001);
    shim.connect(shg); shg.connect(out);

    // tremolo so a held charge never sounds static
    const lfo = ctx.createOscillator(); lfo.type = 'sine'; lfo.frequency.value = 7;
    const lfoG = this._g(0.12);
    lfo.connect(lfoG); lfoG.connect(og.gain);

    o1.start(t0); o2.start(t0); sub.start(t0); shim.start(t0); lfo.start(t0);
    out.gain.setValueAtTime(0.0001, t0);
    out.gain.linearRampToValueAtTime(0.5, t0 + 0.06);

    this._charge.set(fighter.id, {
      out, pan, o1, o2, sub, shim, shg, lp, lfo, lfoG, base, t: 0,
      nodes: [out, pan, og, sg, shg, lp, sh, lfoG].filter(Boolean),
    });
  }

  tickCharge(fighter, t) {
    const c = this._charge.get(fighter?.id);
    if (!c || !this.ctx) return;
    const now = this.ctx.currentTime;
    c.t = clamp(t, 0, 1);
    const f = c.base * (1 + c.t * 0.85);
    c.o1.frequency.setTargetAtTime(f, now, 0.05);
    c.o2.frequency.setTargetAtTime(f * 1.006, now, 0.05);
    c.sub.frequency.setTargetAtTime(f * 0.5, now, 0.05);
    c.shim.frequency.setTargetAtTime(f * 8 * (1 + c.t * 0.4), now, 0.08);
    c.shg.gain.setTargetAtTime(0.02 + c.t * 0.09, now, 0.08);
    c.lp.frequency.setTargetAtTime(360 + c.t * 2600, now, 0.06);
    c.lfo.frequency.setTargetAtTime(6 + c.t * 12, now, 0.1);
    if (c.pan) c.pan.pan.setTargetAtTime(this._pan(fighter.x), now, 0.08);
  }

  stopCharge(fighter, released = false) {
    const id = fighter?.id;
    const c = this._charge.get(id);
    if (!c || !this.ctx) return;
    this._charge.delete(id);
    const t = this.ctx.currentTime;
    const rel = released ? 0.06 : 0.12;
    c.out.gain.cancelScheduledValues(t);
    c.out.gain.setValueAtTime(Math.max(0.0001, c.out.gain.value), t);
    c.out.gain.exponentialRampToValueAtTime(0.0001, t + rel);
    const stopAt = t + rel + 0.02;
    for (const o of [c.o1, c.o2, c.sub, c.shim, c.lfo]) { try { o.stop(stopAt); } catch (e) { /* ignore */ } }
    this._pending.push({ nodes: c.nodes, end: stopAt + 0.2 });
    if (released) {
      // resolve: a bright accent whose pitch reflects how long it was held
      const out = this._alloc('chargeRelease', 0.7, { level: 0.9, pan: this._pan(fighter.x) });
      if (!out) return;
      const f = 440 * (1 + c.t * 1.6);
      const osc = this._osc('triangle', f, t, 0.55);
      osc.frequency.exponentialRampToValueAtTime(f * 1.6, t + 0.09);
      const g = this._g(0);
      this._env(g.gain, t, 0.35 + c.t * 0.3, 0.002, 0.5);
      osc.connect(g); g.connect(out);
      const n = this._noise(t, 0.2, 1.6);
      const hp = this._bq('highpass', 2200, 0.8);
      const ng = this._g(0);
      this._env(ng.gain, t, 0.25 + c.t * 0.3, 0.001, 0.18);
      n.connect(hp); hp.connect(ng); ng.connect(out);
    }
  }

  _stopAllCharges() {
    for (const id of Array.from(this._charge.keys())) this.stopCharge({ id }, false);
  }

  // -------- voice -----------------------------------------------------------------------

  /**
   * Tiny formant-synth vocalisation.
   * @param {object} fighter  needs char.design.voice = { pitch, timbre }
   * @param {'grunt'|'shout'|'hurt'|'ko'|'taunt'|'jump'} kind
   */
  voice(fighter, kind = 'grunt', level = 1) {
    if (!this.ready || this._muted || !this.ctx || !fighter) return;
    const now = this.ctx.currentTime;
    const last = this._lastVoice.get(fighter.id) || -1;
    const gap = kind === 'ko' ? 0 : 0.22;
    if (now - last < gap) return;
    this._lastVoice.set(fighter.id, now);

    const vd = fighter.char?.design?.voice || {};
    const pitch = vd.pitch || 1;
    const tb = TIMBRE[vd.timbre] || TIMBRE.bright;

    const spec = {
      grunt: { vowel: 'uh', dur: 0.20, f0: 132, bend: -0.16, gain: 0.55 },
      shout: { vowel: 'ah', dur: 0.36, f0: 172, bend: 0.10, gain: 0.85 },
      hurt:  { vowel: 'eh', dur: 0.26, f0: 196, bend: -0.24, gain: 0.75 },
      ko:    { vowel: 'ah', dur: 0.85, f0: 210, bend: -0.55, gain: 0.95 },
      taunt: { vowel: 'ih', dur: 0.5,  f0: 158, bend: 0.16, gain: 0.7 },
      jump:  { vowel: 'oh', dur: 0.14, f0: 150, bend: 0.12, gain: 0.4 },
    }[kind] || { vowel: 'uh', dur: 0.2, f0: 140, bend: -0.1, gain: 0.5 };

    const dur = spec.dur;
    const out = this._alloc('voice_' + kind, dur + 0.3, {
      level: spec.gain * level * this._rl(), pan: this._pan(fighter.x), bus: this.voiceBus,
    });
    if (!out) return;

    const t0 = now + 0.001;
    const f0 = spec.f0 * pitch * this._rp();
    const src = this._osc(tb.wave, f0, t0, dur + 0.12);
    // pitch contour: quick scoop up then the bend
    src.frequency.setValueAtTime(f0 * 0.82, t0);
    src.frequency.linearRampToValueAtTime(f0 * 1.06, t0 + dur * 0.14);
    src.frequency.exponentialRampToValueAtTime(Math.max(40, f0 * (1 + spec.bend)), t0 + dur);

    // glottal roughness
    const sh = this._shaper(0.25 + tb.growl);
    const pre = this._g(1);
    src.connect(sh); sh.connect(pre);

    // vibrato for the longer shapes
    if (dur > 0.28) {
      const lfo = this._osc('sine', 5.5 + vrng(), t0, dur + 0.1);
      const lg = this._g(f0 * 0.022);
      lfo.connect(lg); lg.connect(src.frequency);
    }

    const F = VOWELS[spec.vowel];
    const amps = [1.0, 0.62, 0.26];
    const vg = this._g(0);
    for (let i = 0; i < 3; i++) {
      const f1 = F[i] * tb.fscale * (0.97 + vrng() * 0.06);
      const bp = this._bq('bandpass', f1, tb.q * (1 - i * 0.18));
      // formants move a little through the utterance — that's what sells "voice"
      bp.frequency.setValueAtTime(f1, t0);
      bp.frequency.linearRampToValueAtTime(F[i] * tb.fscale * (i === 0 ? 0.86 : 1.08), t0 + dur);
      const bg = this._g(amps[i]);
      pre.connect(bp); bp.connect(bg); bg.connect(vg);
    }
    // spectral tilt keeps it from sounding buzzy
    const tilt = this._bq('lowpass', tb.tilt, 0.8);
    vg.connect(tilt); tilt.connect(out);

    const atk = kind === 'ko' ? 0.02 : 0.012;
    this._envAHR(vg.gain, t0, 1.0, atk, dur * 0.45, dur * 0.6);

    // breath / air
    if (tb.air > 0) {
      const n = this._noise(t0, dur * 0.8, 1.2);
      const hp = this._bq('highpass', 2600, 0.7);
      const ng = this._g(0);
      this._env(ng.gain, t0, tb.air * 0.35, 0.02, dur * 0.7);
      n.connect(hp); hp.connect(ng); ng.connect(out);
    }
  }

  // -------- bus ducking -----------------------------------------------------------------

  /** Duck music + sfx briefly (impact emphasis / near-silence after a parry). */
  _duckBus(dur, depth) {
    if (!this.ctx || !this.musicBus) return;
    const t = this.ctx.currentTime;
    const mg = this.musicBus.gain;
    const full = this._musicVol ?? this.volumes.music;
    const target = full * (1 - depth);
    mg.cancelScheduledValues(t);
    mg.setValueAtTime(Math.max(0.0001, mg.value), t);
    mg.linearRampToValueAtTime(Math.max(0.0001, target), t + 0.02);
    mg.setValueAtTime(Math.max(0.0001, target), t + dur);
    mg.linearRampToValueAtTime(Math.max(0.0001, full), t + dur + 0.28);
  }

  // ---------------------------------------------------------------------------------- music

  setMusic(name) {
    if (name === this.musicName && this._musicPlaying) return;
    this.musicName = name || null;
    if (!this.ready) return;             // picked up when init() completes
    this._startMusic(this.musicName);
  }

  stopMusic() {
    this._musicPlaying = false;
    this.music = null;
    if (this.ctx && this.musicBus) {
      const t = this.ctx.currentTime;
      this.musicBus.gain.cancelScheduledValues(t);
      this.musicBus.gain.setValueAtTime(Math.max(0.0001, this.musicBus.gain.value), t);
      this.musicBus.gain.linearRampToValueAtTime(0.0001, t + 0.5);
    }
  }

  _startMusic(name) {
    const track = TRACKS[name];
    if (!track) { this.stopMusic(); return; }
    this.music = track;
    this._step = 0;
    this._musicPlaying = true;
    this._nextNoteTime = this.ctx.currentTime + 0.12;
    this._musicSeed = (vrng() * 1000) | 0;
    this._preBars = 0;
    this._loopBars = 0;
    for (let i = 0; i < track.sections.length; i++) {
      const n = track.sections[i].chords.length;
      if (i < track.loopFrom) this._preBars += n; else this._loopBars += n;
    }
    this._musicVol = this.volumes.music * track.gain;
    if (this.musicBus) {
      const t = this.ctx.currentTime;
      this.musicBus.gain.cancelScheduledValues(t);
      this.musicBus.gain.setValueAtTime(0.0001, t);
      this.musicBus.gain.linearRampToValueAtTime(this._musicVol, t + 0.8);
    }
    this.intensity = name === 'battle' ? 0.15 : 0;
  }

  /** Lookahead scheduler — never uses setInterval-per-note. */
  _scheduleMusic() {
    if (!this._musicPlaying || !this.music || this._muted) return;
    const ctx = this.ctx;
    const track = this.music;
    const stepDur = 60 / track.bpm / 4;      // sixteenth
    const horizon = ctx.currentTime + 0.22;
    let guard = 0;
    while (this._nextNoteTime < horizon && guard++ < 64) {
      this._musicStep(this._step, this._nextNoteTime, track, stepDur);
      this._step++;
      this._nextNoteTime += stepDur;
    }
    // if we fell far behind (tab was backgrounded) resync
    if (this._nextNoteTime < ctx.currentTime - 0.5) this._nextNoteTime = ctx.currentTime + 0.05;
  }

  _sectionAt(barAbs, track) {
    const secs = track.sections;
    // fold the absolute bar into [0, preBars + loopBars) so the walk is always short
    let bar = barAbs;
    const pre = this._preBars, loopLen = this._loopBars;
    if (loopLen > 0 && bar >= pre + loopLen) bar = pre + ((bar - pre) % loopLen);
    for (let idx = 0; idx < secs.length; idx++) {
      const s = secs[idx];
      if (bar < s.chords.length) return { sec: s, bar, index: idx };
      bar -= s.chords.length;
    }
    const li = track.loopFrom;
    return { sec: secs[li], bar: 0, index: li };
  }

  _musicStep(step, t, track, stepDur) {
    const barAbs = Math.floor(step / 16);
    const s16 = step % 16;
    const { sec, bar, index } = this._sectionAt(barAbs, track);
    const chordName = sec.chords[bar];
    const ch = CH[chordName] || CH.i;
    const root = track.key + ch.r;
    const inten = this.intensity;
    const hi = clamp((inten - 0.32) / 0.5, 0, 1);
    const lo = 1 - hi * 0.72;
    const lastBar = bar === sec.chords.length - 1;
    const fill = lastBar && s16 >= 12 && track.adaptive;

    // ---------------- drums
    const kitName = track.adaptive
      ? (hi > 0.6 ? 'heavy' : hi > 0.22 ? (sec.drums === 'soft' ? 'light' : 'drive') : sec.drums)
      : sec.drums;
    const kit = DRUMS[kitName] || DRUMS.soft;
    if (kit.k && kit.k[s16] === '1') this._kick(t, 0.95 * (0.7 + hi * 0.35));
    if (kit.s && kit.s[s16] === '1') this._snare(t, 0.72 * (0.75 + hi * 0.3), hi);
    if (kit.h) {
      const hc = kit.h[s16];
      if (hc === '1') this._hat(t, 0.2 + hi * 0.14, false);
      else if (hc === '2') this._hat(t, 0.24 + hi * 0.14, true);
      else if (hi > 0.55 && s16 % 2 === 1) this._hat(t, 0.1, false);
    }
    if (fill) {
      // tom/snare fill into the next section
      const f = 240 - (s16 - 12) * 38;
      this._tom(t, f, 0.55 + (s16 - 12) * 0.07);
      if (s16 === 15) this._crash(t + stepDur * 0.5, 0.5);
    }
    if (s16 === 0 && bar === 0) this._crash(t, 0.42 + hi * 0.25);

    // ---------------- bass
    const bpat = BASSP[(index + (hi > 0.5 ? 3 : 0)) % BASSP.length];
    for (let i = 0; i < bpat.length; i++) {
      const [bs, bt, bl] = bpat[i];
      if (bs !== s16) continue;
      const note = root - 24 + ch.t[bt % ch.t.length];
      this._bassNote(t, mtof(note), bl * stepDur * 0.95, 0.55 + hi * 0.25, hi);
    }

    // ---------------- pad / arp (the low-intensity bed)
    if (s16 === 0) {
      this._pad(t, ch.t.map((iv) => mtof(root + iv)), 16 * stepDur * 0.98, 0.16 * sec.pad * lo);
    }
    if (sec.arp && s16 % 2 === 0) {
      const order = [0, 1, 2, 3, 2, 1, 3, 2];
      const iv = ch.t[order[(s16 / 2) | 0] % ch.t.length];
      this._pluck(t, mtof(root + 12 + iv), stepDur * 2.2, 0.11 * lo + 0.04 * hi);
    }

    // ---------------- lead
    if (sec.lead >= 0) {
      const motif = MOTIFS[(sec.lead + (bar >= 4 ? 1 : 0)) % MOTIFS.length];
      for (let i = 0; i < motif.length; i++) {
        const [ms, md, ml] = motif[i];
        if (ms !== s16) continue;
        const oct = md >= 7 ? 12 : 0;
        // small deterministic-per-bar ornament (neighbouring chord tone) so repeats differ
        const orn = ((barAbs * 7 + i * 13 + this._musicSeed) % 11) === 0 ? 1 : 0;
        const iv = ch.t[((md % 7) + orn) % ch.t.length];
        const freq = mtof(root + 12 + oct + iv);
        const leadLevel = track.adaptive ? 0.05 + hi * 0.22 : 0.1;
        if (leadLevel > 0.055) this._leadNote(t, freq, ml * stepDur * 0.92, leadLevel, hi);
      }
    }
  }

  // -------- music instrument voices -----------------------------------------------------

  /** layer: 0 = always-on core, 1 = low-intensity bed, 2 = high-intensity layer */
  _mOut(level, layer = 0) {
    const g = this._g(level);
    g.connect(layer === 2 ? this.mHigh : layer === 1 ? this.mLow : this.mCore);
    this._pending.push({ nodes: [g], end: this.ctx.currentTime + 5 });
    return g;
  }

  _kick(t, v) {
    const out = this._mOut(v * 0.9);
    const o = this._osc('sine', 165, t, 0.42);
    o.frequency.exponentialRampToValueAtTime(45, t + 0.055);
    o.frequency.exponentialRampToValueAtTime(38, t + 0.3);
    const g = this._g(0);
    this._envAHR(g.gain, t, 1.0, 0.002, 0.03, 0.3);
    const sh = this._shaper(0.3);
    o.connect(sh); sh.connect(g); g.connect(out);
    const n = this._noise(t, 0.03, 1.4);
    const hp = this._bq('highpass', 1400, 0.8);
    const ng = this._g(0);
    this._env(ng.gain, t, 0.25, 0.0006, 0.025);
    n.connect(hp); hp.connect(ng); ng.connect(out);
  }

  _snare(t, v, hi) {
    const out = this._mOut(v * 0.75);
    const n = this._noise(t, 0.24, 1.0);
    const bp = this._bq('bandpass', 1800 + hi * 500, 0.7);
    const hp = this._bq('highpass', 400, 0.7);
    const ng = this._g(0);
    this._envAHR(ng.gain, t, 0.75, 0.0015, 0.02, 0.16 + hi * 0.06);
    n.connect(hp); hp.connect(bp); bp.connect(ng); ng.connect(out);
    const b1 = this._osc('triangle', 205, t, 0.14);
    const b2 = this._osc('triangle', 292, t, 0.12);
    const bg = this._g(0);
    this._env(bg.gain, t, 0.5, 0.0015, 0.12);
    b1.connect(bg); b2.connect(bg); bg.connect(out);
  }

  _hat(t, v, open) {
    const out = this._mOut(v);
    const dur = open ? 0.22 : 0.055;
    const n = this._noise(t, dur, 2.0);
    const hp = this._bq('highpass', 7200, 0.8);
    const bp = this._bq('bandpass', 10500, 0.9);
    const g = this._g(0);
    this._env(g.gain, t, 0.6, 0.0008, dur);
    n.connect(hp); hp.connect(bp); bp.connect(g); g.connect(out);
  }

  _tom(t, freq, v) {
    const out = this._mOut(v * 0.6);
    const o = this._osc('sine', freq, t, 0.22);
    o.frequency.exponentialRampToValueAtTime(freq * 0.55, t + 0.18);
    const g = this._g(0);
    this._env(g.gain, t, 0.9, 0.002, 0.2);
    o.connect(g); g.connect(out);
    const n = this._noise(t, 0.06, 1.0);
    const lp = this._bq('lowpass', 2200, 1.0);
    const ng = this._g(0);
    this._env(ng.gain, t, 0.28, 0.001, 0.055);
    n.connect(lp); lp.connect(ng); ng.connect(out);
  }

  _crash(t, v) {
    const out = this._mOut(v * 0.4);
    const n = this._noise(t, 1.3, 1.1, this.metalBuf, 0);
    const hp = this._bq('highpass', 3600, 0.7);
    const g = this._g(0);
    this._env(g.gain, t, 1.2, 0.003, 1.2);
    n.connect(hp); hp.connect(g); g.connect(out);
    const n2 = this._noise(t, 1.0, 1.8);
    const hp2 = this._bq('highpass', 6000, 0.6);
    const g2 = this._g(0);
    this._env(g2.gain, t, 0.35, 0.004, 0.95);
    n2.connect(hp2); hp2.connect(g2); g2.connect(out);
  }

  _bassNote(t, freq, dur, v, hi) {
    const out = this._mOut(v * 0.55);
    const o1 = this._osc('sawtooth', freq, t, dur + 0.08);
    const o2 = this._osc('square', freq * 0.5, t, dur + 0.08, 6);
    const lp = this._bq('lowpass', 260 + hi * 900, 5 + hi * 4);
    lp.frequency.setValueAtTime(260 + hi * 900, t);
    lp.frequency.exponentialRampToValueAtTime(160 + hi * 320, t + dur * 0.9);
    const sh = this._shaper(0.3 + hi * 0.5);
    const g = this._g(0);
    this._envAHR(g.gain, t, 0.85, 0.006, dur * 0.55, dur * 0.5);
    o1.connect(sh); o2.connect(sh); sh.connect(lp); lp.connect(g); g.connect(out);
    const sub = this._osc('sine', freq * 0.5, t, dur + 0.05);
    const sg = this._g(0);
    this._envAHR(sg.gain, t, 0.55, 0.008, dur * 0.5, dur * 0.5);
    sub.connect(sg); sg.connect(out);
  }

  _leadNote(t, freq, dur, v, hi) {
    const out = this._mOut(v, 2);
    const det = [-7, 0, 7];
    const g = this._g(0);
    const lp = this._bq('lowpass', 900 + hi * 2600, 4.5);
    lp.frequency.setValueAtTime(2600 + hi * 3600, t);
    lp.frequency.exponentialRampToValueAtTime(700 + hi * 900, t + dur);
    for (let i = 0; i < det.length; i++) {
      const o = this._osc(i === 1 ? 'square' : 'sawtooth', freq, t, dur + 0.1, det[i]);
      o.connect(lp);
    }
    this._envAHR(g.gain, t, 0.5, 0.008, dur * 0.5, dur * 0.55);
    lp.connect(g); g.connect(out);
    // an octave sparkle on top
    const sp = this._osc('triangle', freq * 2, t, dur * 0.7 + 0.05);
    const spg = this._g(0);
    this._envAHR(spg.gain, t, 0.14, 0.01, dur * 0.3, dur * 0.4);
    sp.connect(spg); spg.connect(out);
  }

  _pad(t, freqs, dur, v) {
    if (v <= 0.005) return;
    const out = this._mOut(v, 1);
    const lp = this._bq('lowpass', 1500, 0.9);
    const g = this._g(0);
    this._envAHR(g.gain, t, 0.6, dur * 0.22, dur * 0.4, dur * 0.42);
    for (let i = 0; i < freqs.length; i++) {
      const o1 = this._osc('sawtooth', freqs[i], t, dur + 0.2, -5);
      const o2 = this._osc('sawtooth', freqs[i], t, dur + 0.2, 6);
      const vg = this._g(0.3 / (1 + i * 0.25));
      o1.connect(vg); o2.connect(vg); vg.connect(lp);
    }
    lp.connect(g); g.connect(out);
  }

  _pluck(t, freq, dur, v) {
    if (v <= 0.005) return;
    const out = this._mOut(v, 1);
    const o = this._osc('triangle', freq, t, dur + 0.05);
    const bp = this._bq('bandpass', freq * 2.2, 2.2);
    const g = this._g(0);
    this._env(g.gain, t, 0.5, 0.003, dur);
    o.connect(bp); bp.connect(g); g.connect(out);
  }

  // ---------------------------------------------------------------------------------- frame

  /**
   * @param {number} dt render delta seconds
   * @param {object} gameState the Game instance (or anything with `.match`)
   */
  update(dt, gameState) {
    if (!this.ready || !this.ctx) return;
    this._elapsed += dt;
    this._flushPending();
    this._prune(this.ctx.currentTime);

    const match = gameState?.match || gameState?.game?.match || null;

    // ---- adaptive intensity
    let target = 0;
    if (match && this.musicName === 'battle') {
      const fighters = match.fighters || [];
      const blast = match.stage?.blast;
      let dmg = 0, alive = 0, danger = 0, last = 0;
      for (let i = 0; i < fighters.length; i++) {
        const f = fighters[i];
        if (f.stocks <= 0) continue;
        alive++;
        dmg += f.damage || 0;
        if (f.stocks <= 1) last = 1;
        if (blast && f.visible) {
          const dx = Math.min(f.x - blast.left, blast.right - f.x);
          const dy = Math.min(blast.top - f.y, f.y - blast.bottom);
          const near = 1 - clamp(Math.min(dx, dy) / 7, 0, 1);
          if (near > danger) danger = near;
        }
      }
      const avg = alive ? dmg / alive : 0;
      target = clamp(clamp(avg / 145, 0, 1) * 0.62 + danger * 0.34 + last * 0.22, 0, 1);
      if (match.phase === 'countdown') target = 0.08;
      if (match.phase === 'over') target *= 0.35;
    } else if (this.musicName === 'menu') {
      target = 0.12;
    }
    this._intensityTarget = target;
    const k = 1 - Math.exp(-dt * (target > this.intensity ? 2.2 : 0.55));
    this.intensity += (target - this.intensity) * k;

    // crossfade the layer buses
    if (this.mHigh && this.mLow) {
      const hi = clamp((this.intensity - 0.32) / 0.5, 0, 1);
      const now = this.ctx.currentTime;
      this.mHigh.gain.setTargetAtTime(Math.max(0.0001, hi), now, 0.25);
      this.mLow.gain.setTargetAtTime(Math.max(0.0001, 1 - hi * 0.55), now, 0.25);
    }

    // ---- derived footsteps (the sim has no footstep event yet)
    if (match) {
      const fighters = match.fighters || [];
      for (let i = 0; i < fighters.length; i++) {
        const f = fighters[i];
        if (!f.visible || !f.grounded) { this._footPhase.set(f.id, -1); continue; }
        const moving = f.state === 'walk' || f.state === 'run';
        if (!moving) { this._footPhase.set(f.id, -1); continue; }
        const ph = f.locoPhase ?? 0;
        const prev = this._footPhase.get(f.id);
        this._footPhase.set(f.id, ph);
        if (prev == null || prev < 0) continue;
        // a step on each half-cycle crossing
        const crossed = (prev < 0.5 && ph >= 0.5) || (ph < prev);
        if (crossed) {
          this.play('footstep', {
            x: f.x,
            level: f.state === 'run' ? 1.0 : 0.65,
            pitch: f.state === 'run' ? 1.0 : 1.12,
          });
        }
      }
    }

    this._scheduleMusic();
  }

  // ----------------------------------------------------------------------------- event glue

  _subscribe() {
    const on = (t, fn) => { this._unsubs.push(Events.on(t, fn)); };
    const safe = (fn) => (e) => {
      if (!this.ready || this._muted) return;
      try { fn(e); } catch (err) { if (globalThis.__AUDIO_STRICT) throw err; }
    };

    on('hit', safe((e) => {
      const dmg = e.damage || 0;
      const weight = dmg >= 13 || (e.kb || 0) > 95 ? 'heavy' : dmg >= 7 ? 'mid' : 'light';
      this.play(weight, { x: e.x, level: 0.85 + Math.min(0.4, dmg / 40) });
      const el = ELEMENT_SFX[e.effect];
      if (el) this.play(el, { x: e.x, level: 0.7 + Math.min(0.35, dmg / 45) });
      if (e.crit || (e.kb || 0) > 120) this._duckBus(0.16, 0.3);
      // attacker effort on the meatier hits
      if (weight !== 'light' && e.attacker && vrng() < 0.7) this.voice(e.attacker, dmg >= 13 ? 'shout' : 'grunt', 0.75);
      if (e.victim && dmg >= 8 && vrng() < 0.55) this.voice(e.victim, 'hurt', 0.6);
    }));

    on('shieldHit', safe((e) => this.play('shieldHit', { x: e.x, level: 0.7 + Math.min(0.4, (e.damage || 0) / 24) })));
    on('shieldBreak', safe((e) => { this.play('shieldBreak', { x: e.x }); this.voice(e.fighter, 'hurt', 1); }));
    on('clank', safe((e) => this.play('clank', { x: e.x })));
    on('armorHit', safe((e) => this.play('mid', { x: e.x, level: 0.55, pitch: 0.82 })));

    on('swing', safe((e) => {
      const arc = e.arc;
      const size = arc ? clamp(Math.abs((arc.to ?? 0) - (arc.from ?? 0)) / 200, 0.15, 1) : 0.45;
      this.play('whoosh', { x: e.x, amount: size });
      if (size > 0.7 && vrng() < 0.5) this.voice(e.fighter, 'shout', 0.6);
    }));
    on('whiff', safe((e) => this.play('whoosh', { x: e.x, amount: 0.3, level: 0.6 })));

    on('chargeStart', safe((e) => this.startCharge(e.fighter)));
    on('chargeTick', safe((e) => this.tickCharge(e.fighter, e.t)));
    on('chargeRelease', safe((e) => this.stopCharge(e.fighter, true)));

    on('jump', safe((e) => {
      if (e.kind === 'air') { this.play('doubleJump', { x: e.x }); this.voice(e.fighter, 'jump', 0.5); }
      else this.play('jump', { x: e.x, level: e.kind === 'short' ? 0.75 : 1 });
    }));
    on('land', safe((e) => {
      const v = clamp(Math.abs(e.vy || 0) / 17, 0, 1);
      this.play('land', { x: e.x, amount: e.heavy ? Math.max(0.65, v) : v * 0.7 });
    }));
    on('dash', safe((e) => this.play('dash', { x: e.x })));
    on('turn', safe((e) => this.play('footstep', { x: e.x, level: 0.5, pitch: 0.9 })));
    on('roll', safe((e) => this.play('roll', { x: e.x })));
    on('airdodge', safe((e) => this.play('airdodge', { x: e.x })));
    on('ledgeGrab', safe((e) => this.play('ledgeGrab', { x: e.x })));
    on('wallHit', safe((e) => this.play('mid', { x: e.x, level: 0.4, pitch: 0.75 })));
    on('ceilingHit', safe((e) => this.play('mid', { x: e.x, level: 0.35, pitch: 0.9 })));
    on('fastfall', safe((e) => this.play('whoosh', { x: e.x, amount: 0.35, level: 0.5, pitch: 0.85 })));

    on('grab', safe((e) => { this.play('grab', { x: e.x }); this.voice(e.attacker, 'grunt', 0.6); }));
    on('throw', safe((e) => { this.play('throw', { x: e.x }); this.voice(e.attacker, 'shout', 0.8); }));

    on('ko', safe((e) => {
      this.play('ko', { x: e.x });
      this.voice(e.fighter, 'ko', 1);
      this._stopCharge(e.fighter);
    }));
    on('respawn', safe((e) => this.play('respawn', { x: e.x })));

    on('projectileSpawn', safe((e) => {
      const p = e.p;
      const el = ELEMENT_SFX[p?.effect] || 'zap';
      this.play(el, { x: p?.x ?? 0, level: 0.5, pitch: 1.15 });
      this.play('whoosh', { x: p?.x ?? 0, amount: 0.3, level: 0.45 });
    }));
    on('reflect', safe((e) => this.play('parry', { x: e.p?.x ?? 0, level: 0.8 })));

    on('stateChange', safe((e) => {
      const to = e.to;
      if (to === 'parry') this.play('parry', { x: e.fighter?.x ?? 0 });
      else if (to === 'taunt') this.voice(e.fighter, 'taunt', 1);
      else if (to === 'spotdodge') this.play('airdodge', { x: e.fighter?.x ?? 0, level: 0.55, pitch: 1.2 });
      else if (to === 'knockdown') this.play('land', { x: e.fighter?.x ?? 0, amount: 0.8, pitch: 0.85 });
      else if (to === 'victory') this.voice(e.fighter, 'taunt', 1);
      // stop a charge loop if the state left the charge
      if (e.from === 'smashCharge' && to !== 'smashCharge') this._stopCharge(e.fighter);
    }));

    // UI may drive these either by calling audio.menuMove() etc. or by emitting on the bus.
    on('menuMove', safe(() => this.play('menuMove')));
    on('menuConfirm', safe(() => this.play('menuConfirm')));
    on('menuCancel', safe(() => this.play('menuCancel')));
    on('countdown', safe((e) => this.play('countdown', { amount: e.n })));
    on('matchStart', safe(() => this.play('countdown', { amount: 0 })));
    on('matchEnd', safe((e) => {
      this._stopAllCharges();
      this._duckBus(2.2, 0.75);
      this._fanfare(this.ctx.currentTime + 0.15, true);
      if (e.winner) this.voice(e.winner, 'taunt', 1);
    }));
  }

  _stopCharge(fighter) { if (fighter && this._charge.has(fighter.id)) this.stopCharge(fighter, false); }

  // ---------------------------------------------------------------- public convenience API

  menuMove()    { this.play('menuMove'); }
  menuConfirm() { this.play('menuConfirm'); }
  menuCancel()  { this.play('menuCancel'); }

  setVolume(bus, v) {
    if (!(bus in this.volumes)) return;
    this.volumes[bus] = clamp(v, 0, 1.5);
    if (bus === 'music') this._musicVol = this.volumes.music * (this.music?.gain ?? 1);
    if (!this.ready) return;
    const node = bus === 'master' ? this.masterGain
      : bus === 'sfx' ? this.sfxBus
        : bus === 'music' ? this.musicBus
          : bus === 'ui' ? this.uiBus : this.voiceBus;
    if (!node) return;
    const target = bus === 'music' ? this._musicVol
      : (this._muted && bus === 'master') ? 0.0001 : this.volumes[bus];
    node.gain.setTargetAtTime(Math.max(0.0001, target), this.ctx.currentTime, 0.05);
  }
}

// ---------------------------------------------------------------------------------------------
// SFX dispatch table — `audio.play(id, opts)`
// opts: { x (world x -> pan), level, pitch, amount (0..1 size/velocity) }
// ---------------------------------------------------------------------------------------------

const SFX = {
  light:  (a, t, o) => a._hit(t, o, 'light'),
  mid:    (a, t, o) => a._hit(t, o, 'mid'),
  heavy:  (a, t, o) => a._hit(t, o, 'heavy'),
  hit:    (a, t, o) => a._hit(t, o, 'mid'),

  burn:   (a, t, o) => a._burn(t, o),
  zap:    (a, t, o) => a._zap(t, o),
  freeze: (a, t, o) => a._freeze(t, o),
  slash:  (a, t, o) => a._slash(t, o),

  whoosh: (a, t, o) => a._whoosh(t, o),
  shieldHit: (a, t, o) => a._shieldHit(t, o),
  shieldBreak: (a, t, o) => a._shieldBreak(t, o),
  parry:  (a, t, o) => a._parry(t, o),

  jump:   (a, t, o) => a._jump(t, o),
  doubleJump: (a, t, o) => a._doubleJump(t, o),
  land:   (a, t, o) => a._land(t, o),
  footstep: (a, t, o) => a._footstep(t, o),
  dash:   (a, t, o) => a._scrape(t, { ...o, id: 'dash' }, { dur: 0.26, top: 2800, level: 0.55, thump: 0.4 }),
  roll:   (a, t, o) => a._scrape(t, { ...o, id: 'roll' }, { dur: 0.34, top: 1700, level: 0.5, thump: 0.3 }),
  airdodge: (a, t, o) => a._scrape(t, { ...o, id: 'airdodge' }, { dur: 0.3, top: 4200, level: 0.45, thump: 0 }),

  grab:   (a, t, o) => a._grab(t, o),
  throw:  (a, t, o) => a._throw(t, o),
  ledgeGrab: (a, t, o) => a._ledgeGrab(t, o),
  clank:  (a, t, o) => a._clank(t, o),

  ko:     (a, t, o) => a._ko(t, o),
  respawn: (a, t, o) => a._respawn(t, o),
  countdown: (a, t, o) => a._countdown(t, o),

  menuMove:    (a, t, o) => a._menu(t, o, 'move'),
  menuConfirm: (a, t, o) => a._menu(t, o, 'confirm'),
  menuCancel:  (a, t, o) => a._menu(t, o, 'cancel'),
};

const ELEMENT_SFX = {
  fire: 'burn',
  ice: 'freeze',
  electric: 'zap',
  slash: 'slash',
  wind: 'whoosh',
  dark: 'freeze',
  holy: 'freeze',
};

export default AudioEngine;
