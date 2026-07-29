// render/PostFX.js — the post-processing chain.
//
//   ScenePass   ->  GTAOPass (contact AO)  ->  BloomPass (custom, energy-preserving)
//               ->  GradePass (CA + impact radial blur + aerial perspective + ACES
//                              + filmic grade + split tone + magenta secondary + vignette
//                              + grain/dither + screen flash + bloom composite)
//               ->  SMAAPass (or FXAA on 'low')  ->  OutputPass (sRGB encode only)
//
// ScenePass is a RenderPass that owns its own colour+depth target and blits the colour into
// the composer's read buffer. The extra full-res blit (~0.2 ms at 1080p) buys the grade a
// *stable* scene depth texture: the composer ping-pongs its two buffers, so a depth texture
// attached to either of them would eventually be sampled while bound as the write buffer's
// depth attachment (a GL feedback loop). Depth is what drives the aerial-perspective pass —
// the single biggest lever for making fighters separate from the backdrop.
//
// Colour-space plan
// -----------------
// Everything up to and including the bloom is scene-referred linear HDR in HalfFloat targets.
// The grade pass performs the ACES filmic tone map itself (matching three's
// ACESFilmicToneMapping exactly, including the 1/0.6 pre-scale) so that:
//   * SMAA gets display-referred 0..1 input, which is what its fixed 0.1 edge threshold wants;
//   * lift/gamma/gain, split toning, vignette and grain are applied in display space where
//     they behave like a real colour grade.
// OutputPass is therefore forced to NoToneMapping for the duration of its own render — it only
// does the sRGB encode. `renderer.toneMapping` stays ACESFilmic (authoritative for the direct
// render fallback) and `renderer.toneMappingExposure` is read into the grade every frame.
//
// Cost at 1920x1080 (measured budget ~4ms on integrated graphics): bloom runs entirely at
// <=1/2 resolution with 13-tap downsamples and 9-tap tent upsamples; the grade is a single
// full-res pass that takes 3 texture fetches at rest (uniform branch skips the radial blur
// taps unless an impact is active); GTAO runs at 0.5-1.0x depending on tier.

import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { SMAAPass } from 'three/addons/postprocessing/SMAAPass.js';
import { FXAAPass } from 'three/addons/postprocessing/FXAAPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

const IMPACT_DECAY = 1 / 0.180; // 180 ms
const FLASH_DECAY = 1 / 0.260; // 260 ms

const RT_OPTS = {
  type: THREE.HalfFloatType,
  format: THREE.RGBAFormat,
  minFilter: THREE.LinearFilter,
  magFilter: THREE.LinearFilter,
  wrapS: THREE.ClampToEdgeWrapping,
  wrapT: THREE.ClampToEdgeWrapping,
  depthBuffer: false,
  stencilBuffer: false,
  generateMipmaps: false,
};

// ---------------------------------------------------------------------------
// Grade presets.
//
// Every preset is a full look: black/white point, lift/gamma/gain, an S-curve, split tone,
// a hue-targeted secondary, saturation, aerial perspective and vignette.
//
//   black / white   display-space black and white point. `black` is the one knob that turns
//                   milky lifted shadows into real blacks — it is subtracted AFTER the tone
//                   map and the result renormalised, exactly like a print black point.
//   sCurve          0..1 blend toward smoothstep(col): mid-contrast without crushing the ends.
//   shadowTint/highTint   split toning. Keep shadows on -R/-G/+B (blue) rather than -G/+B
//                   (cyan) or -G only (magenta) — magenta shadows are the #1 tell of a
//                   badly graded WebGL demo.
//   secondary       [hueCentre, halfWidth, satMul, hueShift] in 0..1 hue units. The house
//                   look parks it on magenta/purple (~0.80) and pulls the saturation down:
//                   procedural skies and IBL love to bleed purple into every mid-tone.
//   bgSat/bgDark/bgTint/bgAmount   depth-driven aerial perspective, applied in scene-linear
//                   BEFORE the tone map so it behaves like real atmosphere. Desaturates,
//                   darkens and cools everything past the fighting plane, which is what makes
//                   the characters read as foreground without an outline.
// ---------------------------------------------------------------------------

/** Fields every preset inherits unless it overrides them. */
const GRADE_DEFAULTS = {
  black: 0.020,
  white: 0.96,
  lift: [0, 0, 0],
  gamma: [1, 1, 1],
  gain: [1, 1, 1],
  sCurve: 0.22,
  shadowTint: [0, 0, 0],
  highTint: [0, 0, 0],
  secondary: [0.80, 0.12, 0.62, -0.035],
  saturation: 1.08,
  contrast: 1.08,
  vignette: 0.42,
  grain: 0.012,
  bgAmount: 1.0,
  bgSat: 0.66,
  bgDark: 0.70,
  bgTint: [0.93, 0.98, 1.10],
};

export const GRADES = {
  // The house look — golden hour: real blacks with a blue push, amber highlights, the
  // background pushed back and cooled so fighters sit in front of it.
  default: {
    // black/white are applied to LUMINANCE (see the grade shader) so a print black point
    // can be aggressive without destroying the hue of the shadows.
    black: 0.018,
    // white < 1 is what lets material speculars and emissives actually reach paper white;
    // with white > 1 the top of the range is compressed and *nothing* ever crosses the
    // bloom threshold, which is what made round 1 read as a flat mid-value wash.
    white: 0.93,
    // lift MUST stay at zero on the house look. Lift is added to black as well as to
    // everything else, so any non-zero channel here becomes the floor of the image: a
    // 0.004 blue lift turns every crushed silhouette into rgb(0,0,7) — a channel-clipped
    // blue-black, which is the same "no hue below luma 40" failure in a different costume.
    lift: [0.000, 0.000, 0.000],
    gamma: [1.00, 1.00, 1.01],
    // Keep the *global* balance neutral — the warm/cool separation is the split tone's job.
    // A warm global gain just sepia-tones the whole frame (the round-1 "pink milk-wash").
    gain: [1.012, 1.004, 0.998],
    sCurve: 0.18,
    shadowTint: [-0.105, -0.030, 0.160],
    highTint: [0.055, 0.018, -0.045],
    secondary: [0.85, 0.14, 0.46, -0.050],
    saturation: 1.12,
    contrast: 1.12,
    vignette: 0.36,
    grain: 0.011,
    bgSat: 0.44,
    bgDark: 0.46,
    bgTint: [0.84, 0.94, 1.18],
  },
  neutral: {
    black: 0.0, white: 1.0,
    lift: [0, 0, 0], gamma: [1, 1, 1], gain: [1, 1, 1],
    sCurve: 0, shadowTint: [0, 0, 0], highTint: [0, 0, 0],
    secondary: [0.80, 0.0, 1.0, 0.0],
    saturation: 1, contrast: 1, vignette: 0.18, grain: 0.006,
    bgAmount: 0,
  },
  // Title / character select: cooler, moodier, heavier vignette, background pushed hard.
  menu: {
    black: 0.030, white: 0.95,
    lift: [0.000, 0.000, 0.000],
    gamma: [1.00, 1.01, 1.03],
    gain: [0.995, 1.000, 1.022],
    sCurve: 0.34,
    shadowTint: [-0.110, -0.020, 0.155],
    highTint: [0.055, 0.030, 0.000],
    secondary: [0.80, 0.13, 0.55, -0.045],
    saturation: 1.05, contrast: 1.14, vignette: 0.62, grain: 0.016,
    bgSat: 0.46, bgDark: 0.52, bgTint: [0.90, 0.96, 1.14],
  },
  // KO / finish: hot, punchy, blown highlights.
  ko: {
    black: 0.024, white: 0.88,
    lift: [0.000, 0.000, 0.000],
    gamma: [0.98, 0.99, 1.01],
    gain: [1.060, 1.015, 0.955],
    sCurve: 0.34,
    shadowTint: [-0.070, -0.015, 0.105],
    highTint: [0.110, 0.040, -0.095],
    secondary: [0.80, 0.13, 0.52, -0.030],
    saturation: 1.22, contrast: 1.18, vignette: 0.54, grain: 0.014,
    bgSat: 0.50, bgDark: 0.56, bgTint: [0.94, 0.97, 1.08],
  },
  warm: {
    black: 0.024, white: 0.94,
    lift: [0.000, 0.000, 0.000],
    gain: [1.045, 1.006, 0.955],
    sCurve: 0.28,
    shadowTint: [-0.040, -0.010, 0.070],
    highTint: [0.095, 0.036, -0.085],
    saturation: 1.12, contrast: 1.10, vignette: 0.40, grain: 0.011,
  },
  cold: {
    black: 0.026, white: 0.94,
    lift: [0.000, 0.000, 0.000],
    gamma: [1.02, 1.01, 1.00],
    gain: [0.972, 0.998, 1.045],
    sCurve: 0.30,
    shadowTint: [-0.110, -0.025, 0.130],
    highTint: [-0.025, 0.008, 0.065],
    saturation: 1.04, contrast: 1.12, vignette: 0.46, grain: 0.012,
    bgSat: 0.50, bgDark: 0.60, bgTint: [0.90, 0.96, 1.14],
  },
  noir: {
    black: 0.038, white: 0.92,
    gain: [1.010, 1.010, 1.010],
    sCurve: 0.40,
    shadowTint: [-0.030, 0.000, 0.050],
    highTint: [0.020, 0.020, 0.020],
    secondary: [0.80, 0.0, 1.0, 0.0],
    saturation: 0.12, contrast: 1.30, vignette: 0.66, grain: 0.026,
    bgSat: 0.0, bgDark: 0.50, bgTint: [1, 1, 1],
  },
};

// ===========================================================================
// ScenePass — RenderPass that also publishes a stable scene depth texture.
// ===========================================================================

const COPY_FRAG = /* glsl */`
precision highp float;
varying vec2 vUv;
uniform sampler2D tDiffuse;
void main() { gl_FragColor = texture2D( tDiffuse, vUv ); }`;

/**
 * Renders the scene into a private colour+depth target, then blits the colour into the
 * composer's read buffer. `needsSwap = false` so the rest of the chain is untouched.
 * `.depthTexture` is valid for the whole frame and is never bound as an attachment of any
 * buffer a later pass writes to — which is the whole reason for the private target.
 */
class ScenePass extends Pass {
  constructor(scene, camera) {
    super();
    this.needsSwap = false;
    this.scene = scene;
    this.camera = camera;

    this.depthTexture = new THREE.DepthTexture(1, 1);
    this.depthTexture.format = THREE.DepthFormat;
    this.depthTexture.type = THREE.UnsignedIntType;
    this.depthTexture.minFilter = THREE.NearestFilter;
    this.depthTexture.magFilter = THREE.NearestFilter;
    this.depthTexture.name = 'PostFX.depth';

    this.target = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: true,
      stencilBuffer: false,
      generateMipmaps: false,
      depthTexture: this.depthTexture,
    });
    this.target.texture.name = 'PostFX.scene';

    this._copy = new THREE.ShaderMaterial({
      name: 'SceneBlit',
      uniforms: { tDiffuse: { value: null } },
      vertexShader: BLOOM_VERT,
      fragmentShader: COPY_FRAG,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
      toneMapped: false,
    });
    this._quad = new FullScreenQuad(this._copy);
  }

  setSize(width, height) {
    this.target.setSize(Math.max(1, Math.floor(width)), Math.max(1, Math.floor(height)));
  }

  render(renderer, writeBuffer, readBuffer /* , deltaTime, maskActive */) {
    const prevTarget = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;

    renderer.autoClear = true;
    renderer.setRenderTarget(this.target);
    renderer.clear(true, true, true);
    renderer.render(this.scene, this.camera);

    renderer.autoClear = false;
    this._copy.uniforms.tDiffuse.value = this.target.texture;
    this._quad.material = this._copy;
    renderer.setRenderTarget(this.renderToScreen ? null : readBuffer);
    this._quad.render(renderer);

    renderer.autoClear = prevAutoClear;
    renderer.setRenderTarget(prevTarget);
  }

  dispose() {
    this.target.dispose();
    this.depthTexture.dispose();
    this._copy.dispose();
    this._quad.dispose();
  }
}

// ===========================================================================
// Bloom — custom threshold / downsample / upsample chain (Jimenez / URP style).
// ===========================================================================

const BLOOM_VERT = /* glsl */`
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
}`;

// Threshold + 4-tap box downsample with a Karis average to kill single-pixel fireflies.
const BLOOM_PREFILTER_FRAG = /* glsl */`
precision highp float;
varying vec2 vUv;
uniform sampler2D tDiffuse;
uniform vec2  uTexel;      // 1 / source size
uniform float uThreshold;
uniform float uKnee;
uniform float uClamp;

vec3 fetch( vec2 uv ) {
  vec3 c = texture2D( tDiffuse, uv ).rgb;
  // NaN / negative guard: anything that fails c == c becomes black.
  c = mix( c, vec3( 0.0 ), vec3( notEqual( c, c ) ) );
  return clamp( c, vec3( 0.0 ), vec3( uClamp ) );
}
float karis( vec3 c ) { return 1.0 / ( 1.0 + max( c.r, max( c.g, c.b ) ) ); }

void main() {
  vec2 o = uTexel;
  vec3 a = fetch( vUv + vec2( -o.x, -o.y ) );
  vec3 b = fetch( vUv + vec2(  o.x, -o.y ) );
  vec3 c = fetch( vUv + vec2( -o.x,  o.y ) );
  vec3 d = fetch( vUv + vec2(  o.x,  o.y ) );
  float wa = karis( a ), wb = karis( b ), wc = karis( c ), wd = karis( d );
  vec3 col = ( a * wa + b * wb + c * wc + d * wd ) / max( 1e-4, wa + wb + wc + wd );

  float br = max( col.r, max( col.g, col.b ) );
  float knee = max( uKnee, 1e-4 );
  float soft = clamp( br - uThreshold + knee, 0.0, 2.0 * knee );
  soft = soft * soft * ( 0.25 / knee );
  float contrib = max( soft, br - uThreshold ) / max( br, 1e-4 );
  gl_FragColor = vec4( col * contrib, 1.0 );
}`;

// 13-tap "Call of Duty" downsample — stable under motion, no pumping.
const BLOOM_DOWN_FRAG = /* glsl */`
precision highp float;
varying vec2 vUv;
uniform sampler2D tDiffuse;
uniform vec2 uTexel;       // 1 / source size

vec3 T( vec2 uv ) { return max( texture2D( tDiffuse, uv ).rgb, vec3( 0.0 ) ); }

void main() {
  vec2 o = uTexel;
  vec3 a = T( vUv + o * vec2( -2.0,  2.0 ) );
  vec3 b = T( vUv + o * vec2(  0.0,  2.0 ) );
  vec3 c = T( vUv + o * vec2(  2.0,  2.0 ) );
  vec3 d = T( vUv + o * vec2( -2.0,  0.0 ) );
  vec3 e = T( vUv );
  vec3 f = T( vUv + o * vec2(  2.0,  0.0 ) );
  vec3 g = T( vUv + o * vec2( -2.0, -2.0 ) );
  vec3 h = T( vUv + o * vec2(  0.0, -2.0 ) );
  vec3 i = T( vUv + o * vec2(  2.0, -2.0 ) );
  vec3 j = T( vUv + o * vec2( -1.0,  1.0 ) );
  vec3 k = T( vUv + o * vec2(  1.0,  1.0 ) );
  vec3 l = T( vUv + o * vec2( -1.0, -1.0 ) );
  vec3 m = T( vUv + o * vec2(  1.0, -1.0 ) );
  vec3 col = e * 0.125
           + ( a + c + g + i ) * 0.03125
           + ( b + d + f + h ) * 0.0625
           + ( j + k + l + m ) * 0.125;
  gl_FragColor = vec4( col, 1.0 );
}`;

// 9-tap tent upsample, then lerp against the same-resolution mip (scatter).
const BLOOM_UP_FRAG = /* glsl */`
precision highp float;
varying vec2 vUv;
uniform sampler2D tLow;    // smaller mip being upsampled
uniform sampler2D tHigh;   // mip at this resolution
uniform vec2  uTexel;      // 1 / low-mip size
uniform float uRadius;
uniform float uScatter;

vec3 L( vec2 uv ) { return max( texture2D( tLow, uv ).rgb, vec3( 0.0 ) ); }

void main() {
  vec4 d = vec4( uTexel.x, uTexel.y, -uTexel.x, 0.0 ) * uRadius;
  vec3 s  = L( vUv - d.xy );
       s += L( vUv - d.wy ) * 2.0;
       s += L( vUv - d.zy );
       s += L( vUv + d.zw ) * 2.0;
       s += L( vUv        ) * 4.0;
       s += L( vUv + d.xw ) * 2.0;
       s += L( vUv + d.zy );
       s += L( vUv + d.wy ) * 2.0;
       s += L( vUv + d.xy );
  s *= 0.0625;
  vec3 high = max( texture2D( tHigh, vUv ).rgb, vec3( 0.0 ) );
  gl_FragColor = vec4( mix( high, s, uScatter ), 1.0 );
}`;

/**
 * A Pass that produces a bloom texture from the read buffer without consuming it.
 * `needsSwap = false` — the colour buffer flows through untouched; the GradePass
 * composites `bloomPass.texture` additively.
 */
class BloomPass extends Pass {
  constructor(levels = 5) {
    super();
    this.needsSwap = false;
    this.levels = Math.max(2, Math.min(8, levels));
    // Threshold is in scene-linear, pre-exposure. ACES parks scene-linear 1.0 at roughly
    // display 0.8, so a threshold *above* 1 means specular highlights on lit materials never
    // contribute anything and the frame reads as a flat mid-value wash (round-1 defect:
    // 99th-percentile luma 203, 0.01% of pixels above 240). 0.90 with a wide soft knee lets
    // real speculars and emissives bloom while lit diffuse (typically 0.15-0.45 linear)
    // still contributes nothing.
    this.threshold = 0.90;
    this.knee = 0.45;
    this.radius = 0.7;
    // Per-tap clamp on the bloom source. 24x let one blown emissive strip dump enough energy
    // into the mip chain to blow a halo the size of the object itself; 6x still gives a hot
    // core a strong, wide glow but keeps the halo from swallowing neighbouring geometry.
    this.clampMax = 6.0;

    this.width = 1;
    this.height = 1;

    this._prefilter = new THREE.ShaderMaterial({
      name: 'BloomPrefilter',
      uniforms: {
        tDiffuse: { value: null },
        uTexel: { value: new THREE.Vector2(1, 1) },
        uThreshold: { value: this.threshold },
        uKnee: { value: this.knee },
        uClamp: { value: this.clampMax },
      },
      vertexShader: BLOOM_VERT,
      fragmentShader: BLOOM_PREFILTER_FRAG,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
      toneMapped: false,
    });

    this._down = new THREE.ShaderMaterial({
      name: 'BloomDownsample',
      uniforms: {
        tDiffuse: { value: null },
        uTexel: { value: new THREE.Vector2(1, 1) },
      },
      vertexShader: BLOOM_VERT,
      fragmentShader: BLOOM_DOWN_FRAG,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
      toneMapped: false,
    });

    this._up = new THREE.ShaderMaterial({
      name: 'BloomUpsample',
      uniforms: {
        tLow: { value: null },
        tHigh: { value: null },
        uTexel: { value: new THREE.Vector2(1, 1) },
        uRadius: { value: 1.0 + this.radius },
        uScatter: { value: this.radius * 0.85 },
      },
      vertexShader: BLOOM_VERT,
      fragmentShader: BLOOM_UP_FRAG,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
      toneMapped: false,
    });

    this._quad = new FullScreenQuad(this._prefilter);

    /** @type {THREE.WebGLRenderTarget[]} */
    this.down = [];
    /** @type {THREE.WebGLRenderTarget[]} */
    this.up = [];
    this._activeLevels = this.levels;

    this._allocate();
  }

  /** The texture the grade pass samples. Object identity is stable across resizes. */
  get texture() {
    return this.up.length ? this.up[0].texture : (this.down[0] ? this.down[0].texture : null);
  }

  _allocate() {
    for (let i = 0; i < this.levels; i++) {
      if (!this.down[i]) {
        const rt = new THREE.WebGLRenderTarget(1, 1, RT_OPTS);
        rt.texture.name = `Bloom.down${i}`;
        this.down[i] = rt;
      }
      // up[levels-1] aliases down[levels-1]; only 0..levels-2 need their own target
      if (i < this.levels - 1 && !this.up[i]) {
        const rt = new THREE.WebGLRenderTarget(1, 1, RT_OPTS);
        rt.texture.name = `Bloom.up${i}`;
        this.up[i] = rt;
      }
    }
  }

  setLevels(n) {
    this.levels = Math.max(2, Math.min(8, n | 0));
    this._allocate();
    this.setSize(this.width, this.height);
  }

  setSize(width, height) {
    this.width = Math.max(1, Math.floor(width));
    this.height = Math.max(1, Math.floor(height));
    let w = Math.max(1, Math.floor(this.width / 2));
    let h = Math.max(1, Math.floor(this.height / 2));
    let active = 0;
    for (let i = 0; i < this.levels; i++) {
      // stop mipping once a level would be smaller than 4px on an axis
      if (i > 0 && (w < 4 || h < 4)) break;
      this.down[i].setSize(w, h);
      if (i < this.levels - 1 && this.up[i]) this.up[i].setSize(w, h);
      active = i + 1;
      w = Math.max(1, Math.floor(w / 2));
      h = Math.max(1, Math.floor(h / 2));
    }
    this._activeLevels = Math.max(2, active);
    // release levels the current tier / resolution no longer uses
    for (let i = this._activeLevels; i < this.down.length; i++) this.down[i]?.setSize(1, 1);
    for (let i = Math.max(0, this._activeLevels - 1); i < this.up.length; i++) this.up[i]?.setSize(1, 1);
  }

  render(renderer, writeBuffer, readBuffer /* , deltaTime, maskActive */) {
    const n = this._activeLevels;
    if (!readBuffer || n < 2) return;

    const prevTarget = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    renderer.autoClear = false;

    // ---- prefilter: full res -> mip 0 (half res) ----
    this._prefilter.uniforms.tDiffuse.value = readBuffer.texture;
    this._prefilter.uniforms.uTexel.value.set(1 / this.width, 1 / this.height);
    this._prefilter.uniforms.uThreshold.value = this.threshold;
    this._prefilter.uniforms.uKnee.value = this.knee;
    this._prefilter.uniforms.uClamp.value = this.clampMax;
    this._quad.material = this._prefilter;
    renderer.setRenderTarget(this.down[0]);
    this._quad.render(renderer);

    // ---- downsample chain ----
    this._quad.material = this._down;
    for (let i = 1; i < n; i++) {
      const src = this.down[i - 1];
      this._down.uniforms.tDiffuse.value = src.texture;
      this._down.uniforms.uTexel.value.set(1 / src.width, 1 / src.height);
      renderer.setRenderTarget(this.down[i]);
      this._quad.render(renderer);
    }

    // ---- upsample chain (tent + scatter lerp) ----
    this._quad.material = this._up;
    this._up.uniforms.uRadius.value = 1.0 + this.radius;
    this._up.uniforms.uScatter.value = Math.max(0, Math.min(1, this.radius * 0.85));
    let low = this.down[n - 1];
    for (let i = n - 2; i >= 0; i--) {
      const dst = this.up[i];
      this._up.uniforms.tLow.value = low.texture;
      this._up.uniforms.tHigh.value = this.down[i].texture;
      this._up.uniforms.uTexel.value.set(1 / low.width, 1 / low.height);
      renderer.setRenderTarget(dst);
      this._quad.render(renderer);
      low = dst;
    }

    // if the chain collapsed to a single usable level, up[0] still holds the last write
    renderer.autoClear = prevAutoClear;
    renderer.setRenderTarget(prevTarget);
  }

  dispose() {
    for (const rt of this.down) rt?.dispose();
    for (const rt of this.up) rt?.dispose();
    this.down.length = 0;
    this.up.length = 0;
    this._prefilter.dispose();
    this._down.dispose();
    this._up.dispose();
    this._quad.dispose();
  }
}

// ===========================================================================
// Grade — the single full-resolution "look" pass.
// ===========================================================================

const GRADE_FRAG = /* glsl */`
precision highp float;

varying vec2 vUv;

uniform sampler2D tDiffuse;
uniform sampler2D tBloom;
uniform sampler2D tDepth;

uniform vec2  uResolution;
uniform float uAspect;
uniform float uTime;

uniform vec2  uNearFar;      // camera near / far
uniform float uOrtho;        // 1.0 when the camera is orthographic
uniform vec2  uDepthRamp;    // world distance where aerial perspective starts / saturates
uniform float uBgAmount;
uniform float uBgSat;
uniform float uBgDark;
uniform vec3  uBgTint;

uniform float uBloom;        // bloom strength
uniform float uCA;           // chromatic aberration, radial, screen units
uniform float uRadial;       // radial (impact / motion) blur strength, screen units
uniform vec2  uCenter;       // effect origin in uv space

uniform float uExposure;
uniform vec3  uFlashColor;
uniform float uFlash;        // 0..1

uniform vec3  uLift;
uniform vec3  uGamma;
uniform vec3  uGain;
uniform float uBlack;
uniform float uWhite;
uniform float uSCurve;
uniform vec3  uShadowTint;
uniform vec3  uHighTint;
uniform vec4  uSecondary;    // hue centre, half width, saturation multiplier, hue shift
uniform float uSaturation;
uniform float uContrast;
uniform float uVignette;
uniform float uGrain;

const vec3 LUMA = vec3( 0.2126, 0.7152, 0.0722 );
const int  TAPS = 5;

// three.js ACESFilmicToneMapping, verbatim (including the 1/0.6 pre-scale) so that
// enabling / disabling PostFX does not change the overall exposure of the image.
const mat3 ACES_IN = mat3(
  0.59719, 0.07600, 0.02840,
  0.35458, 0.90834, 0.13383,
  0.04823, 0.01566, 0.83777
);
const mat3 ACES_OUT = mat3(
   1.60475, -0.10208, -0.00327,
  -0.53108,  1.10813, -0.07276,
  -0.07367, -0.00605,  1.07602
);
vec3 rrtOdtFit( vec3 v ) {
  vec3 a = v * ( v + 0.0245786 ) - 0.000090537;
  vec3 b = v * ( 0.983729 * v + 0.4329510 ) + 0.238081;
  return a / b;
}
vec3 acesFilmic( vec3 color ) {
  color = ACES_IN * ( color / 0.6 );
  color = rrtOdtFit( color );
  color = ACES_OUT * color;
  return clamp( color, 0.0, 1.0 );
}

float hash21( vec2 p ) {
  p = fract( p * vec2( 123.34, 456.21 ) );
  p += dot( p, p + 45.32 );
  return fract( p.x * p.y );
}

vec3 rgb2hsv( vec3 c ) {
  vec4 K = vec4( 0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0 );
  vec4 p = mix( vec4( c.bg, K.wz ), vec4( c.gb, K.xy ), step( c.b, c.g ) );
  vec4 q = mix( vec4( p.xyw, c.r ), vec4( c.r, p.yzx ), step( p.x, c.r ) );
  float d = q.x - min( q.w, q.y );
  return vec3( abs( q.z + ( q.w - q.y ) / ( 6.0 * d + 1e-10 ) ), d / ( q.x + 1e-10 ), q.x );
}
vec3 hsv2rgb( vec3 c ) {
  vec3 p = abs( fract( c.xxx + vec3( 1.0, 2.0 / 3.0, 1.0 / 3.0 ) ) * 6.0 - 3.0 );
  return c.z * mix( vec3( 1.0 ), clamp( p - 1.0, 0.0, 1.0 ), c.y );
}

/** Window-space depth -> positive view-space distance. Returns 0 when there is no depth. */
float viewDistance( float d ) {
  if ( uOrtho > 0.5 ) return mix( uNearFar.x, uNearFar.y, d );
  float vz = ( uNearFar.x * uNearFar.y ) / ( ( uNearFar.y - uNearFar.x ) * d - uNearFar.y );
  return max( 0.0, -vz );
}

vec3 sanitize( vec3 c ) {
  c = mix( c, vec3( 0.0 ), vec3( notEqual( c, c ) ) );   // NaN -> 0
  return clamp( c, vec3( 0.0 ), vec3( 64.0 ) );          // +Inf / fireflies -> finite
}

// One chromatic-aberrated fetch. d is the absolute one-sided offset in uv units:
// red is displaced by +d, blue by -d, so the visible split is 2*length(d).
vec3 fetchCA( vec2 uv, vec2 d ) {
  vec3 c;
  c.r = texture2D( tDiffuse, clamp( uv + d, vec2( 0.0 ), vec2( 1.0 ) ) ).r;
  c.g = texture2D( tDiffuse, uv ).g;
  c.b = texture2D( tDiffuse, clamp( uv - d, vec2( 0.0 ), vec2( 1.0 ) ) ).b;
  return sanitize( c );
}

void main() {
  vec2 uv = vUv;
  vec2 dir = uv - uCenter;

  // ---- chromatic aberration offset -------------------------------------------------
  // uCA is the maximum ONE-SIDED offset in PIXELS, reached only at the frame corner, and
  // it ramps with r^3. A linear-in-radius CA (round 1) puts a full pixel of magenta/cyan
  // split on every high-contrast silhouette at 40% radius, which reads as a directional
  // ghost/comb smear rather than as a lens. r^3 keeps it far below one pixel across the
  // whole action area and only lets it show in the extreme corners.
  vec2 aspv = vec2( uAspect, 1.0 );
  float rN = length( dir * aspv ) / max( 1e-4, 0.5 * length( aspv ) );
  float caF = rN * rN * rN;
  float dl = length( dir );
  vec2 caOff = ( dl > 1e-5 ? dir / dl : vec2( 0.0 ) ) * ( uCA * caF ) / uResolution;

  // ---- scene fetch: plus a radial blur burst on impact -----------------------------
  // The uRadial test is uniform across the whole draw, so the extra taps cost nothing
  // when no impact is active.
  float doBlur = step( 0.0008, uRadial );
  vec3 sum = vec3( 0.0 );
  float wsum = 0.0;
  for ( int i = 0; i < TAPS; i++ ) {
    float t = float( i ) / float( TAPS - 1 );
    vec2 p = uv - dir * ( uRadial * t );
    float w = 1.0 - 0.55 * t;
    sum += fetchCA( clamp( p, vec2( 0.0 ), vec2( 1.0 ) ), caOff ) * w;
    wsum += w;
    if ( doBlur < 0.5 ) break;
  }
  vec3 col = sum / max( wsum, 1e-4 );

  // ---- aerial perspective (scene-linear, pre tone map) ----------------------------
  // Depth-driven desaturate + darken + cool. This is the readability pass: the backdrop
  // loses chroma and value, so the fighters (which sit inside uDepthRamp.x) stay the most
  // saturated, highest-contrast thing on screen without needing an outline.
  float bg = 0.0;
  if ( uBgAmount > 0.001 ) {
    float dist = viewDistance( texture2D( tDepth, uv ).x );
    bg = smoothstep( uDepthRamp.x, uDepthRamp.y, dist ) * uBgAmount;
    float lumB = dot( col, LUMA );
    vec3 pushed = mix( vec3( lumB ), col, uBgSat ) * uBgDark * uBgTint;
    col = mix( col, pushed, bg );
  }

  // ---- bloom composite (linear HDR) ----------------------------------------------
  vec3 bloom = sanitize( texture2D( tBloom, uv ).rgb );
  col += bloom * uBloom;

  // ---- exposure + screen flash (pre tone map so a flash genuinely blows out) -------
  col *= uExposure;
  float fl = uFlash * uFlash;
  col += uFlashColor * fl * 6.0;

  // ---- tone map -------------------------------------------------------------------
  col = acesFilmic( col );

  // ---- display-space grade --------------------------------------------------------
  // 1. black / white point, applied to LUMINANCE with the chroma carried along as a ratio.
  //    ACES leaves a soft toe that reads as milky grey once ambient and AO are in the mix;
  //    a print black point fixes that. Doing it per channel does NOT work: subtracting a
  //    constant from each channel clamps the two smaller channels of any dark, saturated
  //    pixel to exactly zero, so everything under roughly luma 40 collapsed to pure red /
  //    pure blue and lost all hue control (round-1 defect: a surface authored at 0x3a2b22
  //    rendered as rgb(52,0,11)). Scaling by the luminance ratio moves the value without
  //    ever touching the channel ratios, so darks keep their hue all the way to black.
  float l0 = max( dot( col, LUMA ), 1e-5 );
  float t = ( l0 - uBlack ) / max( 1e-3, uWhite - uBlack );
  //    A hard clip at the black point flattens every backlit silhouette into one dead
  //    value. This quadratic toe is C1-continuous at both ends (value and slope match at
  //    t = TOE, value and slope are 0 at t = -TOE), so shadows still separate on the way
  //    down and only genuine black reaches zero.
  const float TOE = 0.035;
  float l1 = t >= TOE ? t
           : ( t > -TOE ? ( t + TOE ) * ( t + TOE ) * ( 0.25 / TOE ) : 0.0 );
  l1 = min( l1, 1.0 );
  col = min( col * ( l1 / l0 ), vec3( 1.0 ) );

  // 2. lift / gamma / gain
  col = uGain * ( col + uLift * ( 1.0 - col ) );
  col = pow( max( col, vec3( 1e-5 ) ), 1.0 / max( uGamma, vec3( 1e-3 ) ) );

  // 3. mid contrast about a 0.46 pivot (film prints sit just below 0.5, so contrast darkens
  //    more than it brightens). This is a POWER about the pivot, not a linear stretch: the
  //    linear form maps everything below pivot*(1 - 1/contrast) — display 0.049 at contrast
  //    1.12, i.e. sRGB code 63 — to a hard zero per channel, which is the second half of the
  //    dark-chroma clipping bug. The power form is monotone, reaches zero only at zero and
  //    keeps channel ratios inside a power law, so shadows stay hued.
  col = clamp( 0.46 * pow( max( col, vec3( 1e-5 ) ) * ( 1.0 / 0.46 ), vec3( uContrast ) ), 0.0, 1.0 );
  //    S-curve adds bite in the mids while rolling both ends off gently (smoothstep(0)==0).
  col = mix( col, col * col * ( 3.0 - 2.0 * col ), uSCurve );

  // 4. split tone
  float l = dot( col, LUMA );
  vec3 sTint = uShadowTint * ( 1.0 - smoothstep( 0.0, 0.52, l ) );
  vec3 hTint = uHighTint * smoothstep( 0.34, 1.0, l );
  col = clamp( col * ( vec3( 1.0 ) + sTint + hTint ), 0.0, 1.0 );

  // 5. hue-targeted secondary — tame the magenta/purple band and roll it toward blue in
  //    the shadows. Costs one rgb<->hsv round trip; skipped entirely when width is 0.
  if ( uSecondary.y > 0.001 ) {
    vec3 hsv = rgb2hsv( col );
    float dh = abs( fract( hsv.x - uSecondary.x + 0.5 ) - 0.5 );
    float w = 1.0 - smoothstep( 0.0, uSecondary.y, dh );
    w *= smoothstep( 0.04, 0.20, hsv.y );          // leave near-neutrals alone
    // Weighted by depth: the backdrop gets the full correction, the fighting plane only a
    // fraction of it, so a legitimately violet character (Frost) keeps his colour while a
    // magenta-bleeding sky or mountain range does not.
    w *= mix( 0.35, 1.0, bg );
    hsv.y *= mix( 1.0, uSecondary.z, w );
    hsv.x = fract( hsv.x + uSecondary.w * w * ( 1.0 - smoothstep( 0.25, 0.85, hsv.z ) ) + 1.0 );
    col = hsv2rgb( hsv );
  }

  // 6. vibrance-weighted saturation: lift the dull areas more than the already-hot ones so
  //    boosting chroma never turns emissives into flat clipped blobs.
  float l2 = dot( col, LUMA );
  float cmin = min( col.r, min( col.g, col.b ) );
  float chroma = max( col.r, max( col.g, col.b ) ) - cmin;
  float satAmt = 1.0 + ( uSaturation - 1.0 ) * ( 1.0 - 0.55 * smoothstep( 0.15, 0.75, chroma ) );
  // Cap the boost at the point where the darkest channel would cross zero — otherwise a
  // saturated shadow gets its minor channels clamped away and, again, loses its hue.
  float satMax = l2 > cmin + 1e-5 ? l2 / ( l2 - cmin ) : 1e3;
  satAmt = min( satAmt, satMax * 0.985 );
  col = clamp( mix( vec3( l2 ), col, satAmt ), 0.0, 1.0 );

  // ---- vignette -------------------------------------------------------------------
  float vd = length( ( uv - 0.5 ) * vec2( uAspect, 1.0 ) );
  col *= 1.0 - uVignette * smoothstep( 0.42, 1.08, vd );

  // ---- animated film grain + perceptual dither ------------------------------------
  // This buffer is display-referred but still *linearly* encoded — OutputPass applies the
  // sRGB transfer afterwards. A fixed linear dither is therefore far too coarse in the
  // shadows and far too fine in the highlights, which is exactly where sky gradients band.
  // Scale it by d(linear)/d(sRGB) = c^0.5833 / 0.4396 so the perturbation is a constant
  // ~1 output LSB everywhere, and use a triangular PDF (two hashes) so it reads as film
  // grain rather than as static.
  //
  // The dither amplitude has to be a FULL +/-1 LSB TPDF to fully decorrelate the
  // quantiser: at 0.6 LSB the residual error is still correlated with the signal and a
  // slow gradient (the sky) keeps its contour lines. It is also computed per channel from
  // that channel's own value, not from the frame luma — a warm sky quantises on the blue
  // channel first, and a luma-derived step under-dithers exactly there.
  vec2 gseed = gl_FragCoord.xy + fract( uTime * 57.0 ) * vec2( 311.7, 197.3 );
  vec3 n = vec3(
    hash21( gseed ) - hash21( gseed + vec2( 17.3, 91.7 ) ),
    hash21( gseed + vec2( 53.1, 7.9 ) ) - hash21( gseed + vec2( 131.7, 41.3 ) ),
    hash21( gseed + vec2( 199.7, 313.1 ) ) - hash21( gseed + vec2( 71.3, 157.9 ) )
  );
  float lumG = dot( col, LUMA );
  // sRGB is a *piecewise* curve: below 0.0031 it is a straight 12.92x line, and there the
  // power-law derivative underestimates one LSB badly. Floor the step at 1/(12.92*255) so
  // near-black gradients (the title screen) get dithered as hard as the mid-tones do.
  vec3 lsb = max( 0.00892 * pow( max( col, vec3( 1e-5 ) ), vec3( 0.5833 ) ), vec3( 3.1e-4 ) );
  float grainW = smoothstep( 0.0, 0.16, lumG ) * ( 1.0 - 0.60 * smoothstep( 0.45, 1.0, lumG ) );
  // grain is monochrome (chromatic grain reads as sensor noise); dither is per channel.
  col += vec3( n.x * uGrain * grainW * 0.5 ) + n * lsb;

  // screen flash also lifts the final image so it reads even in crushed areas
  col += vec3( fl ) * uFlashColor * 0.25;

  col = mix( col, vec3( 0.0 ), vec3( notEqual( col, col ) ) );
  gl_FragColor = vec4( clamp( col, 0.0, 1.0 ), 1.0 );
}`;

const GRADE_VERT = /* glsl */`
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
}`;

class GradePass extends ShaderPass {
  constructor() {
    super({
      name: 'GradeShader',
      uniforms: {
        tDiffuse: { value: null },
        tBloom: { value: null },
        tDepth: { value: null },
        uResolution: { value: new THREE.Vector2(1, 1) },
        uAspect: { value: 16 / 9 },
        uTime: { value: 0 },
        uNearFar: { value: new THREE.Vector2(0.5, 400) },
        uOrtho: { value: 0 },
        uDepthRamp: { value: new THREE.Vector2(30, 140) },
        uBgAmount: { value: 1 },
        uBgSat: { value: 0.66 },
        uBgDark: { value: 0.70 },
        uBgTint: { value: new THREE.Vector3(0.93, 0.98, 1.10) },
        uBloom: { value: 0.55 },
        uCA: { value: 0.75 },   // max one-sided CA offset, in PIXELS, at the frame corner
        uRadial: { value: 0 },
        uCenter: { value: new THREE.Vector2(0.5, 0.5) },
        uExposure: { value: 1.0 },
        uFlashColor: { value: new THREE.Color(1, 1, 1) },
        uFlash: { value: 0 },
        uLift: { value: new THREE.Vector3(0, 0, 0) },
        uGamma: { value: new THREE.Vector3(1, 1, 1) },
        uGain: { value: new THREE.Vector3(1, 1, 1) },
        uBlack: { value: 0.020 },
        uWhite: { value: 0.96 },
        uSCurve: { value: 0.22 },
        uShadowTint: { value: new THREE.Vector3(0, 0, 0) },
        uHighTint: { value: new THREE.Vector3(0, 0, 0) },
        uSecondary: { value: new THREE.Vector4(0.80, 0.12, 0.62, -0.035) },
        uSaturation: { value: 1 },
        uContrast: { value: 1 },
        uVignette: { value: 0.42 },
        uGrain: { value: 0.014 },
      },
      vertexShader: GRADE_VERT,
      fragmentShader: GRADE_FRAG,
    });
    this.material.toneMapped = false;
    this.material.depthTest = false;
    this.material.depthWrite = false;
  }

  setSize(width, height) {
    this.uniforms.uResolution.value.set(width, height);
    this.uniforms.uAspect.value = height > 0 ? width / height : 1;
  }
}

/** OutputPass that only does the colour-space encode — the grade already tone mapped. */
class EncodePass extends OutputPass {
  constructor() {
    super();
    this.material.toneMapped = false;
  }

  render(renderer, writeBuffer, readBuffer, deltaTime, maskActive) {
    const prev = renderer.toneMapping;
    renderer.toneMapping = THREE.NoToneMapping;
    try {
      super.render(renderer, writeBuffer, readBuffer, deltaTime, maskActive);
    } finally {
      renderer.toneMapping = prev;
    }
  }
}

// ===========================================================================
// PostFX
// ===========================================================================

export class PostFX {
  /**
   * @param {THREE.WebGLRenderer} renderer
   * @param {THREE.Scene} scene
   * @param {THREE.Camera} camera
   */
  constructor(renderer, scene, camera) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.enabled = true;
    this.quality = 'high';

    this.width = 1;
    this.height = 1;
    this.dpr = 1;

    // juice state
    this._impact = 0;
    this._flash = 0;
    this._flashColor = new THREE.Color(1, 1, 1);
    this._timeScale = 1;
    this._time = 0;

    // tuning knobs (safe to poke at runtime)
    this.bloomStrength = 0.42;
    this.aoIntensity = 0.85;
    // Aerial perspective. The ramp is derived from the camera distance each frame so it
    // works at every zoom level: it starts just behind the fighting plane and saturates
    // out where the parallax backdrop lives.
    this.depthSeparation = 1.0;
    // Tuned so mid-ground set dressing (hanging gears, pylons) keeps most of its own colour
    // and only the far parallax layers go fully atmospheric.
    this.depthRampNear = 1.70;   // × camera distance to the z=0 plane, + depthRampBias
    this.depthRampFar = 4.20;
    this.depthRampBias = 8.0;
    // CA is now measured in PIXELS of one-sided offset at the frame corner and ramps as
    // r^3 (see the grade shader). Visible split = 2 x offset, so caBase 0.75 gives 1.5 px
    // in the corners, 0.51 px at 70% radius and 0.10 px at 40% radius — a lens artifact
    // instead of the round-1 directional ghost on every silhouette.
    this.caBase = 0.75;        // px, one-sided, at the corner
    this.caImpact = 5.0;       // extra px at impact = 1
    this.radialImpact = 0.030; // radial blur reach at impact = 1
    this.motionBlur = true;

    const size = renderer.getSize(new THREE.Vector2());
    const pr = renderer.getPixelRatio();
    this.width = Math.max(1, Math.floor(size.x));
    this.height = Math.max(1, Math.floor(size.y));
    this.dpr = pr;

    const rt = new THREE.WebGLRenderTarget(
      Math.max(1, Math.floor(this.width * pr)),
      Math.max(1, Math.floor(this.height * pr)),
      {
        type: THREE.HalfFloatType,
        format: THREE.RGBAFormat,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        // ScenePass owns the only depth attachment in the chain; the composer's two
        // ping-pong buffers are pure colour, which saves two full-res depth surfaces.
        depthBuffer: false,
        stencilBuffer: false,
        generateMipmaps: false,
      },
    );
    rt.texture.name = 'PostFX.composer';

    // NOTE: EffectComposer seeds its internal _width/_height from the render target's
    // *pixel* size when one is supplied, and it already picked up the renderer's pixel
    // ratio. Re-stating the CSS size (and NOT touching setPixelRatio here) puts it back
    // on the css-size + pixelRatio footing every later resize() assumes.
    this.composer = new EffectComposer(renderer, rt);
    this.composer.setSize(this.width, this.height);

    // ---- passes ----
    this.renderPass = new ScenePass(scene, camera);
    this.composer.addPass(this.renderPass);

    this.aoScale = 0.75;
    this.gtaoPass = this._makeGTAO(scene, camera);
    if (this.gtaoPass) this.composer.addPass(this.gtaoPass);

    this.bloomPass = new BloomPass(5);
    this.composer.addPass(this.bloomPass);

    this.gradePass = new GradePass();
    this.gradePass.uniforms.tBloom.value = this.bloomPass.texture;
    this.gradePass.uniforms.tDepth.value = this.renderPass.depthTexture;
    this.composer.addPass(this.gradePass);

    // AA: SMAA works in linear-sRGB and must precede the encode; FXAA wants sRGB and
    // therefore follows it. Both are created up front and toggled by tier.
    this.smaaPass = new SMAAPass();
    this.composer.addPass(this.smaaPass);

    this.outputPass = new EncodePass();
    this.composer.addPass(this.outputPass);

    this.fxaaPass = new FXAAPass();
    this.fxaaPass.enabled = false;
    this.fxaaPass.material.toneMapped = false;
    this.composer.addPass(this.fxaaPass);

    this.gradeName = 'default';
    this.setGrade('default');
    this.setQuality(this.quality);
  }

  _makeGTAO(scene, camera) {
    try {
      // Start tiny: setQuality() grows the AO targets only if the tier actually uses them.
      const pass = new GTAOPass(scene, camera, 8, 8);
      pass.enabled = false;
      pass.output = GTAOPass.OUTPUT.Default;
      pass.blendIntensity = this.aoIntensity;
      // Radius is in world units: 0.35 is barely a centimetre of contact on a 1.68 m
      // fighter, which is why they read as floating. 0.75 wraps the feet, the shoulders
      // and the platform seams without turning into a grey halo.
      pass.updateGtaoMaterial({
        radius: 0.75,
        distanceExponent: 1.0,
        thickness: 0.6,
        distanceFallOff: 1.0,
        scale: 1.15,
        samples: 12,
        screenSpaceRadius: false,
      });
      // A wide poisson denoise (radius 6 at 0.75x = 8 full-res px) smears the AO of a thin
      // silhouette out past its own edge and reads as a directional halo. Tighter radius +
      // more samples costs ~0.2 ms and keeps the occlusion attached to the geometry.
      pass.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 3.5, samples: 16 });
      // The composer resizes every pass to the full framebuffer; keep AO at aoScale, and
      // do not pay for AO-sized render targets at all while the tier has AO switched off.
      const superSetSize = GTAOPass.prototype.setSize;
      const self = this;
      pass._rawSetSize = superSetSize;
      pass.setSize = function (w2, h2) {
        if (this.enabled === false) return;
        superSetSize.call(
          this,
          Math.max(8, Math.floor(w2 * self.aoScale)),
          Math.max(8, Math.floor(h2 * self.aoScale)),
        );
      };
      return pass;
    } catch (err) {
      console.warn('[PostFX] GTAO unavailable', err);
      return null;
    }
  }

  /** Called by Renderer every frame; cheap no-op unless the scene or camera changed. */
  setSceneCamera(scene, camera) {
    if (scene && scene !== this.scene) {
      this.scene = scene;
      this.renderPass.scene = scene;
      if (this.gtaoPass) this.gtaoPass.scene = scene;
    }
    if (camera && camera !== this.camera) {
      this.camera = camera;
      this.renderPass.camera = camera;
      if (this.gtaoPass) this.gtaoPass.camera = camera;
    }
  }

  // -------------------------------------------------------------------------
  // sizing / quality
  // -------------------------------------------------------------------------

  /** @param {number} w CSS px @param {number} h CSS px @param {number} dpr */
  resize(w, h, dpr) {
    this.width = Math.max(1, Math.floor(w || 1));
    this.height = Math.max(1, Math.floor(h || 1));
    const nextDpr = Math.max(0.1, dpr || 1);
    // setPixelRatio() internally re-runs setSize() with the *previous* css dims, so only
    // pay for that extra reallocation when the ratio genuinely changed.
    if (nextDpr !== this.dpr) {
      this.dpr = nextDpr;
      this.composer.setPixelRatio(nextDpr);
    }
    this.composer.setSize(this.width, this.height);
    // composer.setSize already forwarded the effective pixel size to every pass
    this.gradePass.uniforms.tBloom.value = this.bloomPass.texture;
  }

  /** @param {'low'|'med'|'high'|'ultra'} q */
  setQuality(q) {
    this.quality = q;
    const low = q === 'low';
    const med = q === 'med';
    const high = q === 'high';
    const ultra = q === 'ultra';

    // --- AO ---
    const wantAO = high || ultra;
    if (this.gtaoPass) {
      this.gtaoPass.enabled = wantAO;
      this.aoScale = ultra ? 1.0 : 0.75;
      this.gtaoPass.blendIntensity = this.aoIntensity;
      this.gtaoPass.updateGtaoMaterial({ samples: ultra ? 18 : 12 });
    }

    // --- bloom mip count ---
    const levels = low ? 3 : med ? 4 : high ? 5 : 6;
    this.bloomPass.setLevels(levels);
    this.bloomPass.radius = low ? 0.55 : 0.7;
    this.gradePass.uniforms.tBloom.value = this.bloomPass.texture;

    // --- motion / impact blur ---
    this.motionBlur = high || ultra;

    // --- AA ---
    this.smaaPass.enabled = !low;
    this.fxaaPass.enabled = low;

    // re-apply the effective size to any pass whose internal scale just changed
    const ew = Math.max(1, Math.floor(this.width * this.dpr));
    const eh = Math.max(1, Math.floor(this.height * this.dpr));
    this.bloomPass.setSize(ew, eh);
    if (this.gtaoPass) {
      if (wantAO) this.gtaoPass.setSize(ew, eh);
      else this.gtaoPass._rawSetSize.call(this.gtaoPass, 8, 8); // release AO targets
    }
    this.gradePass.uniforms.tBloom.value = this.bloomPass.texture;
  }

  // -------------------------------------------------------------------------
  // juice hooks
  // -------------------------------------------------------------------------

  /**
   * Chromatic aberration + radial blur pulse. Ramps instantly, decays over ~180ms.
   * @param {number} amount01
   * @param {number} [cx] impact origin in uv space (0..1), defaults to screen centre
   * @param {number} [cy]
   */
  impact(amount01, cx, cy) {
    const a = Math.max(0, Math.min(1, amount01 || 0));
    if (a > this._impact) this._impact = a;
    if (typeof cx === 'number' && typeof cy === 'number') {
      this.gradePass.uniforms.uCenter.value.set(
        Math.max(0, Math.min(1, cx)),
        Math.max(0, Math.min(1, cy)),
      );
    }
  }

  /**
   * Full-screen flash. Decays over ~260ms.
   * @param {string|number|THREE.Color} color
   * @param {number} amount01
   */
  flash(color, amount01) {
    const a = Math.max(0, Math.min(1, amount01 == null ? 1 : amount01));
    if (a >= this._flash) {
      this._flash = a;
      // THREE.Color.set() already converts sRGB input into the linear working space
      // when ColorManagement is enabled (the default), which is what the grade wants.
      try { this._flashColor.set(color ?? 0xffffff); } catch (e) { this._flashColor.setRGB(1, 1, 1); }
    }
  }

  /** Sim time scale. Only affects motion/impact blur strength. */
  setTimeScale(s) {
    this._timeScale = Math.max(0, Math.min(4, Number.isFinite(s) ? s : 1));
  }

  /** @param {number} a 0..1 */
  setVignette(a) {
    this.gradePass.uniforms.uVignette.value = Math.max(0, Math.min(1.5, a || 0));
  }

  /** @param {keyof typeof GRADES} name */
  setGrade(name) {
    const g = { ...GRADE_DEFAULTS, ...(GRADES[name] || GRADES.default) };
    this.gradeName = GRADES[name] ? name : 'default';
    const u = this.gradePass.uniforms;
    u.uLift.value.fromArray(g.lift);
    u.uGamma.value.fromArray(g.gamma);
    u.uGain.value.fromArray(g.gain);
    u.uBlack.value = g.black;
    u.uWhite.value = g.white;
    u.uSCurve.value = g.sCurve;
    u.uShadowTint.value.fromArray(g.shadowTint);
    u.uHighTint.value.fromArray(g.highTint);
    u.uSecondary.value.fromArray(g.secondary);
    u.uSaturation.value = g.saturation;
    u.uContrast.value = g.contrast;
    u.uVignette.value = g.vignette;
    u.uGrain.value = g.grain;
    u.uBgAmount.value = g.bgAmount * this.depthSeparation;
    u.uBgSat.value = g.bgSat;
    u.uBgDark.value = g.bgDark;
    u.uBgTint.value.fromArray(g.bgTint);
  }

  /**
   * Global multiplier on the depth-driven aerial perspective (0 disables it).
   * @param {number} a 0..1.5
   */
  setDepthSeparation(a) {
    this.depthSeparation = Math.max(0, Math.min(1.5, Number.isFinite(a) ? a : 1));
    this.setGrade(this.gradeName);
  }

  /** Bloom strength knob (0..2). */
  setBloom(strength) {
    this.bloomStrength = Math.max(0, Math.min(2, strength || 0));
  }

  /** AO darkening knob (0..1). */
  setAO(intensity) {
    this.aoIntensity = Math.max(0, Math.min(1, intensity || 0));
    if (this.gtaoPass) this.gtaoPass.blendIntensity = this.aoIntensity;
  }

  // -------------------------------------------------------------------------
  // render
  // -------------------------------------------------------------------------

  render(dt) {
    const d = Number.isFinite(dt) ? Math.max(0, Math.min(0.1, dt)) : 0.0166;
    this._time += d;
    if (this._time > 3600) this._time -= 3600;

    // decay
    if (this._impact > 0) this._impact = Math.max(0, this._impact - d * IMPACT_DECAY);
    if (this._flash > 0) this._flash = Math.max(0, this._flash - d * FLASH_DECAY);

    const u = this.gradePass.uniforms;
    // ease the impact so the pulse snaps in and tails off
    const imp = this._impact * this._impact * (3 - 2 * this._impact);
    const motion = this.motionBlur ? 0.25 + 0.75 * Math.min(1, this._timeScale) : 0;

    u.uTime.value = this._time;
    u.uBloom.value = this.bloomStrength;
    u.uCA.value = this.caBase + this.caImpact * imp;
    u.uRadial.value = this.radialImpact * imp * motion;
    u.uFlash.value = this._flash;
    u.uFlashColor.value.copy(this._flashColor);
    u.uExposure.value = this.renderer.toneMappingExposure;
    u.tBloom.value = this.bloomPass.texture;
    u.tDepth.value = this.renderPass.depthTexture;

    // depth ramp follows the camera so the separation reads the same at every zoom
    const cam = this.camera;
    const persp = cam?.isPerspectiveCamera !== false;
    u.uNearFar.value.set(cam?.near ?? 0.5, cam?.far ?? 400);
    u.uOrtho.value = persp ? 0 : 1;
    const camDist = Math.max(6, Math.abs(cam?.position?.z ?? 20));
    u.uDepthRamp.value.set(
      camDist * this.depthRampNear + this.depthRampBias,
      camDist * this.depthRampFar + this.depthRampBias * 6,
    );

    this.composer.render(d);
  }

  dispose() {
    for (const pass of this.composer.passes) {
      try { pass.dispose?.(); } catch (e) { /* best effort */ }
    }
    this.composer.passes.length = 0;
    this.composer.renderTarget1?.dispose();
    this.composer.renderTarget2?.dispose();
    this.composer.copyPass?.dispose?.();
  }
}

export default PostFX;
