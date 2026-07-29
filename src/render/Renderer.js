// render/Renderer.js — WebGL2 renderer setup, quality tiers, auto-degrade, PostFX routing.
//
// Owns: the WebGLRenderer, the canvas, colour management, shadow config, DPR policy and the
// lazily-constructed post-processing chain (PostFX is built on the first render() call because
// that is the first time we are handed a scene + camera).
//
// Contract (ARCHITECTURE.md §6):
//   new Renderer(container) -> { three, size, postfx, resize(), setQuality(q), render(s,c,dt) }
//
// Extra surface the rest of the view layer may read (documented in the integration report):
//   .quality            'low'|'med'|'high'|'ultra'
//   .tier               the resolved tier descriptor (shadow res, aniso, feature flags)
//   .shadowMapSize      int — Lighting.js should size its shadow cameras from this
//   .maxAnisotropy      int — Textures.js should clamp anisotropy to this
//   .onQualityChange    optional callback (quality, tier) fired whenever the tier changes
//   .autoDegrade        bool, default true — set false for deterministic screenshots

import * as THREE from 'three';
import { PostFX } from './PostFX.js';

/** Quality tier table. `dpr` is a function of the device pixel ratio. */
export const TIERS = {
  low: {
    name: 'low',
    dpr: () => 0.75,
    shadow: 512,
    shadowEnabled: true,
    ao: false,
    bloomLevels: 3,
    smaa: false, // FXAA instead
    motionBlur: false,
    aniso: 2,
    aoScale: 0.5,
    aoSamples: 6,
  },
  med: {
    name: 'med',
    dpr: () => 1,
    shadow: 1024,
    shadowEnabled: true,
    ao: false,
    bloomLevels: 4,
    smaa: true,
    motionBlur: false,
    aniso: 4,
    aoScale: 0.6,
    aoSamples: 8,
  },
  high: {
    name: 'high',
    dpr: (d) => Math.min(d, 1.5),
    shadow: 2048,
    shadowEnabled: true,
    ao: true,
    bloomLevels: 5,
    smaa: true,
    motionBlur: true,
    aniso: 8,
    aoScale: 0.75,
    aoSamples: 8,
  },
  ultra: {
    name: 'ultra',
    dpr: (d) => Math.min(d, 2),
    shadow: 4096,
    shadowEnabled: true,
    ao: true,
    bloomLevels: 6,
    smaa: true,
    motionBlur: true,
    aniso: 16,
    aoScale: 1.0,
    aoSamples: 16,
  },
};

export const TIER_ORDER = ['low', 'med', 'high', 'ultra'];

const now = () =>
  (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());

/** Pick a sane starting tier from whatever hardware hints the browser gives us. */
function guessQuality() {
  if (typeof navigator === 'undefined') return 'high';
  const cores = navigator.hardwareConcurrency || 8;
  const mem = navigator.deviceMemory || 8;
  if (cores <= 2 || mem <= 2) return 'low';
  if (cores <= 4) return 'med';
  return 'high';
}

export class Renderer {
  /** @param {HTMLElement} container */
  constructor(container, opts = {}) {
    this.container = container || (typeof document !== 'undefined' ? document.body : null);

    const canvas = document.createElement('canvas');
    canvas.style.display = 'block';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    this.canvas = canvas;
    if (this.container) this.container.appendChild(canvas);

    // WebGL2 context. Antialiasing is done in post (SMAA/FXAA) so the default MSAA
    // buffer is off — an MSAA-resolved backbuffer would be thrown away by the composer.
    const ctxAttrs = {
      canvas,
      antialias: false,
      alpha: false,
      depth: true,
      stencil: false,
      powerPreference: 'high-performance',
      premultipliedAlpha: true,
      logarithmicDepthBuffer: false,
      // Headless Chrome (tools/shot.mjs) can capture a blank canvas without this.
      preserveDrawingBuffer: opts.preserveDrawingBuffer !== false,
      failIfMajorPerformanceCaveat: false,
    };

    /** @type {THREE.WebGLRenderer} */
    this.three = new THREE.WebGLRenderer(ctxAttrs);

    // ---- colour management -------------------------------------------------
    // Everything upstream of PostFX works in linear-sRGB. The final tone map +
    // encode happens in PostFX (grade pass tone maps, OutputPass encodes). These
    // renderer settings are still authoritative: PostFX reads `toneMappingExposure`
    // every frame, and a direct (post-less) render path uses them verbatim.
    this.three.outputColorSpace = THREE.SRGBColorSpace;
    this.three.toneMapping = THREE.ACESFilmicToneMapping;
    // Exposure sits BELOW 1 on purpose. The grade's white point is 0.93 — the top 7% of the
    // ACES range is remapped to paper white so speculars and emissives actually clip and cross
    // the bloom threshold. Feeding that the round-1 exposure of 1.06 on top of the current
    // scene-linear key intensities pushed the median of the frame to 147/255 and the image read
    // blown rather than bright. Measured at 0.88: median 102, 99th percentile 254, ~2.5% of
    // pixels above 240 in match_idle. Raise this only alongside a matching drop in the grade's
    // white point, or the highlights just clip wider instead of getting brighter.
    this.three.toneMappingExposure = opts.exposure ?? 0.88;
    this.three.setClearColor(0x05060a, 1);
    this.three.autoClear = true;

    // ---- shadows -----------------------------------------------------------
    this.three.shadowMap.enabled = true;
    // PCFSoftShadowMap is deprecated in r185 (it silently falls back to PCFShadowMap and
    // logs a warning every frame). Softness now comes from light.shadow.radius / blurSamples,
    // which Lighting.js owns.
    this.three.shadowMap.type = THREE.PCFShadowMap;
    this.three.shadowMap.autoUpdate = true;

    // draw-call stats accumulate over the whole composed frame instead of the last pass
    this.three.info.autoReset = false;

    this.maxAnisotropy = this.three.capabilities.getMaxAnisotropy?.() ?? 1;
    this.isWebGL2 = this.three.capabilities.isWebGL2 !== false;

    /** @type {{w:number,h:number,dpr:number}} */
    this.size = { w: 1, h: 1, dpr: 1 };

    /** @type {PostFX|null} */
    this.postfx = null;
    this.usePostFX = opts.postfx !== false;
    this._postfxFailed = false;

    this.quality = 'high';
    this.tier = TIERS.high;
    this.shadowMapSize = TIERS.high.shadow;
    this.onQualityChange = null;

    // ---- auto degrade ------------------------------------------------------
    // Off under automation (puppeteer / tools/shot.mjs): headless Chrome falls back to
    // SwiftShader, every frame busts the 20 ms budget, and the tier would collapse to
    // 'med' mid-capture — silently dropping AO and SMAA from every screenshot. Captures
    // must show the tier a real GPU renders.
    const automated = typeof navigator !== 'undefined' && navigator.webdriver === true;
    this.autoDegrade = opts.autoDegrade !== undefined ? opts.autoDegrade !== false : !automated;
    this.slowFrames = 0;
    this.frameMs = 16.7; // rolling average, exposed for debug HUDs
    this._lastFrameT = 0;
    this._degradeThresholdMs = 20;
    this._degradeFrames = 90;

    this._contextLost = false;
    this._onCtxLost = (e) => {
      e.preventDefault();
      this._contextLost = true;
      console.warn('[Renderer] WebGL context lost');
    };
    this._onCtxRestored = () => {
      this._contextLost = false;
      console.warn('[Renderer] WebGL context restored — rebuilding post chain');
      try { this.postfx?.dispose(); } catch (err) { /* context is gone; nothing to free */ }
      this.postfx = null;
      this._postfxFailed = false;
      this.resize();
    };
    canvas.addEventListener('webglcontextlost', this._onCtxLost, false);
    canvas.addEventListener('webglcontextrestored', this._onCtxRestored, false);

    this.setQuality(opts.quality || guessQuality());
    this.resize();
  }

  // -------------------------------------------------------------------------
  // sizing
  // -------------------------------------------------------------------------

  /** Read the container rect and re-size renderer + post chain. Safe on 0-size containers. */
  resize() {
    const r = this.container?.getBoundingClientRect?.();
    let w = Math.floor(r?.width || 0);
    let h = Math.floor(r?.height || 0);
    if (w <= 0 || h <= 0) {
      w = Math.floor(typeof window !== 'undefined' ? window.innerWidth : 0) || 1280;
      h = Math.floor(typeof window !== 'undefined' ? window.innerHeight : 0) || 720;
    }
    w = Math.max(1, w);
    h = Math.max(1, h);

    const devicePR = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const dpr = Math.max(0.5, Math.min(3, this.tier.dpr(devicePR)));

    if (this.size.w === w && this.size.h === h && this.size.dpr === dpr) return;

    this.size.w = w;
    this.size.h = h;
    this.size.dpr = dpr;

    this.three.setPixelRatio(dpr);
    this.three.setSize(w, h, false); // CSS already stretches the canvas to the container
    this.postfx?.resize(w, h, dpr);
  }

  // -------------------------------------------------------------------------
  // quality
  // -------------------------------------------------------------------------

  /** @param {'low'|'med'|'high'|'ultra'} q */
  setQuality(q) {
    const tier = TIERS[q];
    if (!tier) return;
    const changed = this.quality !== q;
    this.quality = q;
    this.tier = tier;
    this.shadowMapSize = tier.shadow;
    this.maxAnisotropy = Math.min(
      tier.aniso,
      this.three.capabilities.getMaxAnisotropy?.() ?? tier.aniso,
    );

    this.three.shadowMap.enabled = tier.shadowEnabled;
    // force every shadow map to re-render at its new resolution next frame
    this.three.shadowMap.needsUpdate = true;

    // DPR may change with the tier — force a re-size by invalidating the cache
    this.size.dpr = -1;
    this.resize();

    this.postfx?.setQuality(q);
    this.slowFrames = 0;

    if (changed) {
      try { this.onQualityChange?.(q, tier); } catch (e) { console.warn('[Renderer] onQualityChange threw', e); }
    }
  }

  /** Step down one tier. Returns true if it actually moved. Never steps up. */
  degrade() {
    const i = TIER_ORDER.indexOf(this.quality);
    if (i <= 0) return false;
    const next = TIER_ORDER[i - 1];
    console.warn(
      `[Renderer] auto-degrade: ${this.quality} -> ${next} ` +
      `(${this.frameMs.toFixed(1)}ms avg over ${this._degradeFrames} frames)`,
    );
    this.setQuality(next);
    return true;
  }

  _trackFrame() {
    const t = now();
    if (this._lastFrameT) {
      const ft = t - this._lastFrameT;
      // ignore hitches (tab switch, GC of a whole asset build, first frames)
      if (ft > 0 && ft < 200) {
        this.frameMs += (ft - this.frameMs) * 0.1;
        if (ft > this._degradeThresholdMs) this.slowFrames++;
        else this.slowFrames = 0;
        if (this.autoDegrade && this.slowFrames >= this._degradeFrames) {
          this.slowFrames = 0;
          this.degrade();
        }
      } else if (ft >= 200) {
        this.slowFrames = 0;
      }
    }
    this._lastFrameT = t;
  }

  // -------------------------------------------------------------------------
  // render
  // -------------------------------------------------------------------------

  /**
   * @param {THREE.Scene} scene
   * @param {THREE.Camera} camera
   * @param {number} dt seconds since the last render frame
   */
  render(scene, camera, dt = 0.0166) {
    if (this._contextLost || !scene || !camera) return;

    this._trackFrame();
    this.three.info.reset();

    if (this.usePostFX && !this.postfx && !this._postfxFailed) {
      try {
        this.postfx = new PostFX(this.three, scene, camera);
        this.postfx.setQuality(this.quality);
        this.postfx.resize(this.size.w, this.size.h, this.size.dpr);
      } catch (err) {
        console.error('[Renderer] PostFX init failed — falling back to direct render', err);
        this.postfx = null;
        this._postfxFailed = true;
      }
    }

    if (this.postfx && this.postfx.enabled) {
      this.postfx.setSceneCamera(scene, camera);
      try {
        this.postfx.render(dt);
        return;
      } catch (err) {
        console.error('[Renderer] PostFX render failed — falling back to direct render', err);
        this._postfxFailed = true;
        try { this.postfx.dispose(); } catch (e) { /* best effort */ }
        this.postfx = null;
      }
    }

    this.three.setRenderTarget(null);
    this.three.render(scene, camera);
  }

  dispose() {
    this.canvas.removeEventListener('webglcontextlost', this._onCtxLost);
    this.canvas.removeEventListener('webglcontextrestored', this._onCtxRestored);
    try { this.postfx?.dispose(); } catch (e) { /* best effort */ }
    this.postfx = null;
    this.three.dispose();
    if (this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
  }
}

export default Renderer;
