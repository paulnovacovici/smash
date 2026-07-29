// render/Lighting.js — scene lighting + procedural image-based lighting.
//
// Owns:
//   * a runtime-generated environment (gradient sky, HDR sun disc, cloud bands, bright cloud
//     deck below) rendered into a cube render target and prefiltered with PMREMGenerator into
//     a proper roughness-mipped envMap assigned to `scene.environment`.
//   * a four-point-plus rig: warm KEY (the only shadow caster), saturated cool FILL, a hot
//     warm RIM that matches the visible sun, a cool RIM2 kicker on the opposite edge, and a
//     warm BOUNCE from below. See the block comment above PRESETS for the geometry contract.
//   * soft multiply contact-shadow discs under each fighter (the AO half of ground contact).
//   * a pool of PointLights that flash on hits, coloured per hit element.
//
// Light budget: 5 permanent directionals + 6 pooled point lights = 11 real-time lights.
// The pooled lights are *always* present in the scene (intensity 0 when idle) so the
// light-count hash never changes and three never recompiles a program mid-match.
//
// Everything here is VIEW-layer: it reads sim state, never writes it.

import * as THREE from 'three';

// ---------------------------------------------------------------------------
// Hit-element -> flash colour. `pulse()` accepts an effect name, a '#rrggbb'
// string, a hex number or a THREE.Color.
export const PULSE_COLORS = {
  blunt: '#ffe2b4',
  slash: '#ffffff',
  fire: '#ff7a28',
  ice: '#7fe6ff',
  electric: '#c8b6ff',
  wind: '#d8fff2',
  dark: '#a860ff',
  holy: '#fff3c4',
  heal: '#8effb4',
  explosive: '#ffb03a',
  shield: '#8fd0ff',
  parry: '#fff6d0',
  ko: '#ffffff',
  default: '#ffd8a0',
};

// Per-element flicker amount (0 = smooth flash, 1 = hard stutter).
const PULSE_FLICKER = { electric: 1.0, fire: 0.45, dark: 0.3, ice: 0.12 };

// Pre-converted to linear THREE.Colors so pulse() never parses a string at hit time.
const _PULSE_RGB = {};
for (const k in PULSE_COLORS) _PULSE_RGB[k] = new THREE.Color(PULSE_COLORS[k]);

// ---------------------------------------------------------------------------
// Mood presets. Every `*Dir` is the direction FROM the stage TO the light.
// Colours are sRGB hex (three converts them into the linear working space).
// `sunI` is HDR radiance for the sun disc in the env map — it is meant to blow out.
//
// RIG GEOMETRY (this is the readability contract — do not flatten it):
//   The camera sits on +Z looking down -Z, so "behind the fighters" is -Z.
//   * KEY   front-upper-LEFT, ~45 deg elevation. Warm, the only shadow caster. Its elevation
//           is deliberately high so the cast shadow lands close to the feet instead of
//           peter-panning a metre downstage.
//   * FILL  from the RIGHT, aimed 128-140 deg off the key so every surface the key misses
//           is filled with saturated sky blue rather than dying to black.
//   * RIM   the real sun. Low, BEHIND and screen-LEFT — it matches the sun disc that
//           world/StageArt.js draws at (-0.42, 0.075, -0.905), so the strongest edge light
//           in the frame agrees with the light source you can actually see.
//           y is a HAIR below the horizon (-0.04) and that is deliberate, not a typo: the
//           deck is a huge normal-mapped plane whose normals point +Y, and at these
//           intensities a rim even 2 degrees above the horizon dumps ~4 units of irradiance
//           into it and blows the whole platform to white. At -0.04 the deck receives
//           nothing (N.L < 0) while a fighter's vertical silhouette edge — whose normal is
//           horizontal — still gets the full 0.44 lateral term. Measured: moving the rims
//           from +0.03 to -0.04 dropped >240-luma coverage from 2.6% to 2.2% while median
//           rim contrast went UP.
//   * RIM2  the cool counter-kicker: low, BEHIND and screen-RIGHT, sky-blue. It is what stops
//           a fighter's downstage edge from terminating into the outline, and it is the main
//           source of hue 180-260 in the frame.
//   * BOUNCE warm, from below (the forge glow under the stage).
//
// Rim intensities look absurd next to the key. They are not: with |z| ~0.9 a rim only ever
// reaches normals turned >60 deg away from camera, so it lands on a narrow crescent of the
// silhouette and contributes nothing to the front-facing surfaces the key owns.
const PRESETS = {
  dawn: {
    t: 0.0, skyGain: 0.92,
    zenith: '#1a34c8', horizon: '#e89a80', ground: '#181428', deck: '#ffc9a8', counter: '#4a62ff',
    sun: '#ffd2a0', sunI: 40, cloud: 0.60, cloudSeed: 3.1,
    key: '#ffcdb4', keyI: 3.00, keyDir: [-0.62, 0.64, 0.46],
    fill: '#5f86ff', fillI: 3.70, fillDir: [0.80, 0.12, -0.58],
    rim: '#ffc9a4', rimI: 36.0, rimDir: [-0.437, -0.040, -0.899],
    rim2: '#7cc0ff', rim2I: 40.0, rim2Dir: [0.466, -0.045, -0.884],
    bounce: '#ff9e7a', bounceI: 0.46,
    envI: 1.55,
  },
  morning: {
    t: 0.30, skyGain: 1.0,
    zenith: '#1246d8', horizon: '#c6dcf4', ground: '#232a38', deck: '#eaf3ff', counter: '#3a68ff',
    sun: '#fffaf0', sunI: 62, cloud: 0.44, cloudSeed: 7.7,
    key: '#fff2dc', keyI: 4.00, keyDir: [-0.52, 0.76, 0.39],
    fill: '#6f92ff', fillI: 3.40, fillDir: [0.82, 0.12, -0.56],
    rim: '#fff4e0', rimI: 37.0, rimDir: [-0.437, -0.040, -0.899],
    rim2: '#8ec8ff', rim2I: 40.0, rim2Dir: [0.466, -0.045, -0.884],
    bounce: '#cfd8e8', bounceI: 0.40,
    envI: 1.60,
  },
  // ---- the default look: late golden hour, deep blue zenith, hot warm key ----
  golden: {
    t: 0.62, skyGain: 1.0,
    zenith: '#0f3ce8', horizon: '#e0a078', ground: '#211c34', deck: '#ffcf9e', counter: '#3a68ff',
    sun: '#ffe6bc', sunI: 64, cloud: 0.50, cloudSeed: 1.3,
    key: '#ffe4c0', keyI: 3.20, keyDir: [-0.58, 0.70, 0.42],
    fill: '#3f6cff', fillI: 3.60, fillDir: [0.82, 0.10, -0.56],
    rim: '#ffd2a0', rimI: 40.0, rimDir: [-0.437, -0.040, -0.899],
    rim2: '#5ab0ff', rim2I: 52.0, rim2Dir: [0.466, -0.045, -0.884],
    bounce: '#ff9e62', bounceI: 0.50,
    envI: 1.60,
  },
  dusk: {
    t: 0.85, skyGain: 0.95,
    zenith: '#2030c8', horizon: '#e06a52', ground: '#140f1e', deck: '#ff9d6a', counter: '#4a5cff',
    sun: '#ffa862', sunI: 46, cloud: 0.62, cloudSeed: 4.9,
    key: '#ffb086', keyI: 3.05, keyDir: [-0.66, 0.62, 0.42],
    fill: '#4a6bff', fillI: 3.80, fillDir: [0.80, 0.10, -0.59],
    rim: '#ffab7a', rimI: 41.0, rimDir: [-0.437, -0.040, -0.899],
    rim2: '#7e9cff', rim2I: 45.0, rim2Dir: [0.466, -0.045, -0.884],
    bounce: '#ff7a48', bounceI: 0.48,
    envI: 1.52,
  },
  night: {
    t: 1.0, skyGain: 0.62,
    zenith: '#080f30', horizon: '#1b2a52', ground: '#05060c', deck: '#26365e', counter: '#3a4ad0',
    sun: '#dce8ff', sunI: 26, cloud: 0.50, cloudSeed: 9.2,
    key: '#cfe0ff', keyI: 1.90, keyDir: [-0.54, 0.72, 0.44],
    fill: '#3050d8', fillI: 2.90, fillDir: [0.82, 0.10, -0.56],
    rim: '#cfe4ff', rimI: 31.0, rimDir: [-0.437, -0.040, -0.899],
    rim2: '#6fa8ff', rim2I: 35.0, rim2Dir: [0.466, -0.045, -0.884],
    bounce: '#8f7ad8', bounceI: 0.30,
    envI: 1.10,
  },
  // ---- off-cycle moods ----
  arena: {
    t: null, skyGain: 1.05,
    zenith: '#1040d0', horizon: '#e4d8c6', ground: '#1a1c24', deck: '#fff2e0', counter: '#3a68ff',
    sun: '#fffbf2', sunI: 60, cloud: 0.32, cloudSeed: 5.5,
    key: '#fff4e2', keyI: 4.05, keyDir: [-0.56, 0.72, 0.41],
    fill: '#7ba2ff', fillI: 3.50, fillDir: [0.82, 0.10, -0.56],
    rim: '#ffffff', rimI: 39.0, rimDir: [-0.437, -0.040, -0.899],
    rim2: '#86c6ff', rim2I: 43.0, rim2Dir: [0.466, -0.045, -0.884],
    bounce: '#e8d8c4', bounceI: 0.44,
    envI: 1.65,
  },
  volcanic: {
    t: null, skyGain: 0.95,
    zenith: '#2620c0', horizon: '#e05620', ground: '#2b0a06', deck: '#ff7a2a', counter: '#3a52ff',
    sun: '#ffb46a', sunI: 50, cloud: 0.70, cloudSeed: 2.2,
    key: '#ffc79a', keyI: 3.50, keyDir: [-0.60, 0.68, 0.42],
    fill: '#5a72ff', fillI: 3.70, fillDir: [0.82, 0.10, -0.56],
    rim: '#ff9a52', rimI: 41.0, rimDir: [-0.437, -0.040, -0.899],
    rim2: '#6fb4ff', rim2I: 45.0, rim2Dir: [0.466, -0.045, -0.884],
    bounce: '#ff5a1e', bounceI: 0.70,
    envI: 1.55,
  },
};

// Older presets (or ones poked in from the console) may omit the second rim; synthesise a
// mirrored cool kicker so nothing ever reads a missing field.
for (const k in PRESETS) {
  const p = PRESETS[k];
  if (!p.rim2) {
    p.rim2 = '#9ed2ff';
    p.rim2I = p.rimI * 0.72;
    p.rim2Dir = [-p.rimDir[0], Math.abs(p.rimDir[1]) * 0.5, p.rimDir[2]];
  }
  // the env-map sun disc follows the RIM, because the rim is the light you can see
  if (!p.sunDir) p.sunDir = p.rimDir.slice();
}

// Ordered day cycle used by setTimeOfDay().
const CYCLE = ['dawn', 'morning', 'golden', 'dusk', 'night'];

const SHADOW_SIZES = { low: 1024, med: 1536, high: 2048, ultra: 3072 };

// ---------------------------------------------------------------------------
// Sky shader. Raw linear HDR out (no tonemapping / no colour-space conversion),
// rendered into a HalfFloat cube target and then prefiltered by PMREMGenerator.
const SKY_VERT = /* glsl */`
varying vec3 vPos;
void main() {
  vPos = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const SKY_FRAG = /* glsl */`
precision highp float;
varying vec3 vPos;

uniform vec3  uSunDir;
uniform vec3  uSunColor;
uniform float uSunI;
uniform vec3  uZenith;
uniform vec3  uHorizon;
uniform vec3  uGround;
uniform vec3  uDeck;
uniform vec3  uCounter;
uniform float uCloud;
uniform float uSeed;
uniform float uGain;

float hash13(vec3 p) {
  p = fract(p * 0.3183099 + vec3(0.71, 0.113, 0.419));
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}

float vnoise(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  float n000 = hash13(i + vec3(0.0, 0.0, 0.0));
  float n100 = hash13(i + vec3(1.0, 0.0, 0.0));
  float n010 = hash13(i + vec3(0.0, 1.0, 0.0));
  float n110 = hash13(i + vec3(1.0, 1.0, 0.0));
  float n001 = hash13(i + vec3(0.0, 0.0, 1.0));
  float n101 = hash13(i + vec3(1.0, 0.0, 1.0));
  float n011 = hash13(i + vec3(0.0, 1.0, 1.0));
  float n111 = hash13(i + vec3(1.0, 1.0, 1.0));
  return mix(
    mix(mix(n000, n100, f.x), mix(n010, n110, f.x), f.y),
    mix(mix(n001, n101, f.x), mix(n011, n111, f.x), f.y),
    f.z);
}

float fbm(vec3 p) {
  float a = 0.5;
  float s = 0.0;
  for (int i = 0; i < 5; i++) {
    s += a * vnoise(p);
    p = p * 2.03 + vec3(11.3, 7.1, 5.7);
    a *= 0.5;
  }
  return s;
}

void main() {
  vec3 d = normalize(vPos);
  float up = d.y;

  // ---- base gradient -----------------------------------------------------
  // 0.42 (was 0.55) pulls the zenith blue much further down the dome: this cube is the IBL
  // for the whole scene, and a sky that is warm all the way up is why nothing was cool.
  vec3 sky = mix(uHorizon, uZenith, pow(clamp(up, 0.0, 1.0), 0.42));
  // slight top darkening for drama
  sky *= 1.0 - 0.18 * pow(clamp(up, 0.0, 1.0), 3.0);

  vec3 grd = mix(uHorizon * 0.55, uGround, pow(clamp(-up, 0.0, 1.0), 0.45));
  // bright cloud deck below the floating stage -> this is the warm bounce
  float deckMask = smoothstep(0.02, 0.42, -up) * (1.0 - smoothstep(0.55, 0.95, -up) * 0.55);
  vec3 deckP = vec3(d.x, d.z, uSeed) / max(-up, 0.10);
  float deckN = fbm(deckP * 0.35 + vec3(uSeed, uSeed * 0.7, 0.0));
  grd = mix(grd, uDeck * (0.55 + 0.75 * deckN), deckMask * 0.85);

  vec3 col = mix(grd, sky, smoothstep(-0.035, 0.035, up));

  // ---- horizon haze ------------------------------------------------------
  // tighter + weaker than it was: the old wide warm band is what made every ambient
  // sample in the frame land in the same 90-degree hue wedge.
  col += uHorizon * exp(-abs(up) * 11.0) * 0.20;

  // ---- clouds ------------------------------------------------------------
  float above = smoothstep(0.005, 0.30, up);
  if (above > 0.001) {
    vec3 cp = vec3(d.x, d.z, 0.0) / max(up, 0.05);
    vec3 warp = vec3(fbm(cp * 0.22 + uSeed), fbm(cp * 0.22 + uSeed + 4.7), 0.0);
    float n = fbm(cp * 0.55 + warp * 1.4 + vec3(uSeed * 3.0, uSeed, 0.5));
    float cov = smoothstep(0.56 - uCloud * 0.30, 0.80, n);
    cov *= above * (1.0 - smoothstep(0.55, 0.95, up) * 0.45);

    float sd = dot(d, uSunDir);
    vec3 lit = mix(uHorizon * 0.9 + uSunColor * 0.55, uSunColor * 1.35, clamp(sd * 0.5 + 0.5, 0.0, 1.0));
    vec3 shade = mix(uZenith * 1.6, uHorizon * 0.75, 0.45);
    vec3 cloud = mix(shade, lit, pow(clamp(sd * 0.5 + 0.5, 0.0, 1.0), 2.2));
    // silver lining right around the sun
    cloud += uSunColor * pow(max(sd, 0.0), 18.0) * 1.6;
    col = mix(col, cloud, clamp(cov, 0.0, 1.0) * 0.92);
  }

  // ---- sun ---------------------------------------------------------------
  float sd = max(dot(d, uSunDir), 0.0);
  float disc = smoothstep(0.99926, 0.99968, sd);
  float glow = pow(sd, 900.0) * 0.75 + pow(sd, 26.0) * 0.20 + pow(sd, 4.0) * 0.055;
  col += uSunColor * (disc * uSunI + glow * uSunI * 0.16);

  // ---- counter glow opposite the sun (cheap colour interest) -------------
  // This is the cool half of the IBL. It sits opposite the sun, which is exactly where the
  // fill and the cool kicker come from, so it reinforces them instead of fighting them.
  col += uCounter * (pow(max(dot(d, -uSunDir), 0.0), 3.0) * 0.34 + 0.05);

  col *= uGain;
  gl_FragColor = vec4(max(col, vec3(0.0)), 1.0);
}
`;

// ---------------------------------------------------------------------------

const _v3a = new THREE.Vector3();
const _v3b = new THREE.Vector3();
const _axX = new THREE.Vector3();
const _axY = new THREE.Vector3();
const _axZ = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _altUp = new THREE.Vector3(0, 0, 1);

function lerp(a, b, t) { return a + (b - a) * t; }
function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

// Scratch colour used by _applyPreset so mood blends never allocate.
const _tmpColor = new THREE.Color();
function _c(hex) { return _tmpColor.set(hex); }

export class Lighting {
  /**
   * @param {THREE.Scene} scene
   * @param {THREE.WebGLRenderer} renderer
   */
  constructor(scene, renderer) {
    this.scene = scene;
    this.renderer = renderer;

    /** @type {THREE.Texture|null} PMREM-prefiltered environment map */
    this.envMap = null;
    /** @type {THREE.CubeTexture|null} raw (unfiltered) procedural sky cube */
    this.skyTexture = null;

    // Tuning knobs — safe to poke from the console / other view modules.
    this.params = {
      envIntensity: 1.0,      // multiplies scene.environmentIntensity
      keyIntensity: 1.0,      // global multipliers on top of the preset
      fillIntensity: 1.0,
      rimIntensity: 1.0,
      bounceIntensity: 1.0,
      breathe: 1.0,           // 0 disables the subtle intensity breathing
      pulseGain: 42,          // candela per unit of `intensity` passed to pulse()
      pulseDistance: 9.0,
      pulseZ: 0.85,           // pulses sit slightly in front of the z=0 play plane
      pulseAttack: 0.018,     // seconds to peak
      pulseTau: 0.052,        // exponential decay constant (~180ms to silence)
      // ---- shadows ---------------------------------------------------------
      // The frustum is deliberately tight: 2*7.5 = 15 m across a 2048 map is 7.3 mm/texel,
      // which is what lets normalBias drop to 0.008 without acne. The old 14 m half-extent
      // gave 13.7 mm texels and forced a 32 mm normalBias — that bias alone is what pushed
      // every contact point off its feet.
      shadowHalfX: 11.0,      // shadow ortho half-extent, worst case (fighters spread wide)
      shadowHalfY: 8.5,
      shadowMinHalfX: 6.0,    // adaptive tightening floor
      shadowPad: 2.6,         // metres of slack around the fighter cluster
      adaptiveShadow: true,
      shadowRadiusNear: 1.15, // PCF radius when somebody is planted on the deck
      shadowRadiusFar: 3.2,   // ...and when everyone is airborne (set by setQuality)
      contactHeight: 1.6,     // metres of airtime over which the blur opens back up
      focusRate: 3.2,         // how fast the shadow frustum chases the camera focus
      focusClampX: 6.0,
      focusClampY: [1.2, 6.0],
      // ---- contact shadows -------------------------------------------------
      contactShadows: true,
      contactColor: '#231b2e',
      contactStrength: 0.80,
      contactRadius: 0.62,    // metres, scaled by the fighter's width
      cubeSize: 256,
      pmremSize: 256,
      background: true,       // install the sky as scene.background if nothing else did
    };

    this._quality = 'high';
    this._shadowSize = SHADOW_SIZES.high;
    this._time = 0;
    this._skyDirty = true;
    this._rebuildCooldown = 0;
    this._burst = 0;
    this._burstColor = new THREE.Color(1, 1, 1);
    this._disposed = false;
    this._ownsBackground = false;

    // live (interpolated) preset state
    this._p = {
      skyGain: 1, sunI: 64, cloud: 0.50, cloudSeed: 1.3, envI: 1.60,
      zenith: new THREE.Color(), horizon: new THREE.Color(), ground: new THREE.Color(),
      deck: new THREE.Color(), counter: new THREE.Color(), sun: new THREE.Color(),
      sunDir: new THREE.Vector3(),
      key: new THREE.Color(), keyI: 3.2, keyDir: new THREE.Vector3(),
      fill: new THREE.Color(), fillI: 3.6, fillDir: new THREE.Vector3(),
      rim: new THREE.Color(), rimI: 40, rimDir: new THREE.Vector3(),
      rim2: new THREE.Color(), rim2I: 52, rim2Dir: new THREE.Vector3(),
      bounce: new THREE.Color(), bounceI: 0.5,
    };

    /** unit vector from the stage toward the sun (StageArt / PostFX god rays) */
    this.sunDirection = new THREE.Vector3(-0.437, -0.04, -0.899).normalize();
    /** a far-away world position on the sun axis, handy for lens flares */
    this.sunWorldPosition = new THREE.Vector3();

    this.group = new THREE.Group();
    this.group.name = 'Lighting';

    this._focus = new THREE.Vector3(0, 2.6, 0);
    this._focusTarget = new THREE.Vector3(0, 2.6, 0);
    this._halfX = this.params.shadowHalfX;
    this._halfY = this.params.shadowHalfY;

    this._buildLights();
    this.setMood('golden', true);
  }

  // -------------------------------------------------------------------------
  _buildLights() {
    const g = this.group;

    // ---- KEY: warm, upper-front-left, the only shadow caster --------------
    const key = new THREE.DirectionalLight(0xffe4c0, 3.2);
    key.name = 'keyLight';
    key.castShadow = true;
    key.shadow.mapSize.set(this._shadowSize, this._shadowSize);
    key.shadow.radius = 3.2;
    key.shadow.blurSamples = 12;
    // 7.3 mm texels (see params.shadowHalfX) let the normal bias drop by 4x. A 32 mm normal
    // bias is roughly a fifth of a boot — it is exactly what detaches a cast shadow from the
    // foot that is making it.
    key.shadow.bias = -0.00018;
    key.shadow.normalBias = 0.008;
    const sc = key.shadow.camera;
    sc.left = -this._halfX; sc.right = this._halfX;
    sc.top = this._halfY; sc.bottom = -this._halfY;
    sc.near = 1.0; sc.far = 72;
    sc.updateProjectionMatrix();
    key.target.position.set(0, 2.6, 0);
    g.add(key, key.target);
    this.key = key;

    // ---- FILL: saturated sky-blue, ~130 deg off the key ------------------
    const fill = new THREE.DirectionalLight(0x3f6cff, 3.6);
    fill.name = 'fillLight';
    fill.castShadow = false;
    fill.target.position.set(0, 2.6, 0);
    g.add(fill, fill.target);
    this.fill = fill;

    // ---- RIM: the sun. Low + behind + screen-left. Readability lives here -
    const rim = new THREE.DirectionalLight(0xffd2a0, 40);
    rim.name = 'rimLight';
    rim.castShadow = false;
    rim.target.position.set(0, 2.6, 0);
    g.add(rim, rim.target);
    this.rim = rim;

    // ---- RIM2: cool counter-kicker, low + behind + screen-right ----------
    const rim2 = new THREE.DirectionalLight(0x5ab0ff, 52);
    rim2.name = 'rimLight2';
    rim2.castShadow = false;
    rim2.target.position.set(0, 2.6, 0);
    g.add(rim2, rim2.target);
    this.rim2 = rim2;

    // ---- BOUNCE: warm, from below, keeps undersides alive ----------------
    const bounce = new THREE.DirectionalLight(0xff9e62, 0.50);
    bounce.name = 'bounceLight';
    bounce.castShadow = false;
    bounce.position.set(0.15, -1.0, 0.55);
    bounce.target.position.set(0, 2.6, 0);
    g.add(bounce, bounce.target);
    this.bounce = bounce;

    // ---- hit-flash pool ---------------------------------------------------
    // Always visible with intensity 0 when idle: the number of lights in the
    // scene must never change or three recompiles every program mid-match.
    this.pulses = [];
    for (let i = 0; i < 6; i++) {
      const l = new THREE.PointLight(0xffffff, 0, this.params.pulseDistance, 2);
      l.name = 'pulse' + i;
      l.castShadow = false;
      l.position.set(0, 3 + i * 0.01, this.params.pulseZ);
      g.add(l);
      this.pulses.push({ light: l, age: 1e9, peak: 0, active: false, flicker: 0, seq: 0 });
    }
    this._pulseSeq = 0;

    this._buildContactShadows();

    this.scene.add(g);

    if (this.renderer) {
      this.renderer.shadowMap.enabled = true;
      this.renderer.shadowMap.autoUpdate = true;
    }
  }

  // -------------------------------------------------------------------------
  // Contact shadows.
  //
  // A shadow map alone cannot sell contact: the key is a 45-degree sun, so the cast shadow
  // legitimately lands ~1.3 m downstage of the feet, and with nothing under the boot the
  // fighter reads as pasted on. These are the ambient-occlusion half of the picture — a soft
  // multiply disc pinned under each fighter that tightens and darkens as the feet approach
  // the deck, and fades out with airtime.
  _buildContactShadows() {
    const geo = new THREE.PlaneGeometry(1, 1);
    geo.rotateX(-Math.PI / 2);
    this._contactGeo = geo;

    this._contactShadows = [];
    this._contactGround = new Map();
    const grp = new THREE.Group();
    grp.name = 'contactShadows';
    grp.renderOrder = 4;
    this._contactGroup = grp;

    for (let i = 0; i < 8; i++) {
      const mat = new THREE.ShaderMaterial({
        uniforms: {
          uColor: { value: new THREE.Color(this.params.contactColor) },
          uOpacity: { value: 0 },
          uSoft: { value: 0.55 },
        },
        vertexShader: /* glsl */`
          varying vec2 vUv;
          void main() {
            vUv = uv;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }`,
        fragmentShader: /* glsl */`
          precision mediump float;
          varying vec2 vUv;
          uniform vec3 uColor;
          uniform float uOpacity;
          uniform float uSoft;
          void main() {
            float d = length(vUv - 0.5) * 2.0;
            float a = 1.0 - smoothstep(1.0 - uSoft, 1.0, d);
            a = pow(clamp(a, 0.0, 1.0), 1.5) * uOpacity;
            gl_FragColor = vec4(mix(vec3(1.0), uColor, a), 1.0);
          }`,
        transparent: true,
        blending: THREE.MultiplyBlending,
        premultipliedAlpha: true,   // three warns every frame otherwise
        depthWrite: false,
        depthTest: true,
        toneMapped: false,
        fog: false,
      });
      const m = new THREE.Mesh(geo, mat);
      m.name = 'contactShadow' + i;
      m.frustumCulled = false;
      m.renderOrder = 4;
      m.visible = false;
      m.castShadow = false;
      m.receiveShadow = false;
      grp.add(m);
      this._contactShadows.push(m);
    }
    this.scene.add(grp);
  }

  /**
   * @returns {number} the smallest height-above-ground across the live fighters, in metres
   *                   (Infinity when nobody is on screen) — drives the adaptive PCF radius.
   */
  _updateContactShadows(fighters) {
    const list = this._contactShadows;
    if (!list) return Infinity;
    const on = this.params.contactShadows !== false;
    this._contactGroup.visible = on;

    let minH = Infinity;
    let n = 0;
    if (fighters) {
      for (let i = 0; i < fighters.length && n < list.length; i++) {
        const f = fighters[i];
        if (!f || f.visible === false) continue;

        // remember the last deck this fighter stood on so an airborne shadow still has a floor
        let gy = this._contactGround.get(f.id);
        if (f.grounded) { gy = f.y; this._contactGround.set(f.id, gy); }
        if (gy === undefined) { gy = 0; this._contactGround.set(f.id, gy); }

        const hRaw = f.y - gy;
        // a fighter that jumped up through a platform should not drag a disc along under it
        if (hRaw < -0.6 || hRaw > 6.0) continue;
        const height = Math.max(0, hRaw);
        if (height < minH) minH = height;

        const t = clamp(height / 2.6, 0, 1);
        const w = (f.char?.stats?.width || 0.6);
        const r = this.params.contactRadius * (0.85 + w) * (1 + t * 1.35);
        const m = list[n++];
        m.visible = on;
        m.position.set(f.x, gy + 0.018 + n * 0.0016, 0);
        m.scale.set(r * 2.1, 1, r * 1.55);
        const u = m.material.uniforms;
        u.uOpacity.value = this.params.contactStrength * (1 - t) * (1 - t) * (f.intangible ? 0.4 : 1);
        u.uSoft.value = 0.34 + t * 0.55;
        u.uColor.value.set(this.params.contactColor);
      }
    }
    for (let i = n; i < list.length; i++) list[i].visible = false;
    return minH;
  }

  // -------------------------------------------------------------------------
  /** Build the procedural sky + PMREM. Safe to call once; cheap to re-run. */
  async init() {
    if (!this.renderer) return this;      // headless / partially-built game: lights still work
    this._makeSkyScene();
    this._rebuildSky();
    return this;
  }

  _makeSkyScene() {
    if (this._skyScene) return;
    const uniforms = {
      uSunDir: { value: new THREE.Vector3(-0.62, 0.60, 0.50).normalize() },
      uSunColor: { value: new THREE.Color(1, 1, 1) },
      uSunI: { value: 46 },
      uZenith: { value: new THREE.Color() },
      uHorizon: { value: new THREE.Color() },
      uGround: { value: new THREE.Color() },
      uDeck: { value: new THREE.Color() },
      uCounter: { value: new THREE.Color() },
      uCloud: { value: 0.55 },
      uSeed: { value: 1.3 },
      uGain: { value: 1.0 },
    };
    this._skyUniforms = uniforms;
    this._skyMat = new THREE.ShaderMaterial({
      uniforms,
      vertexShader: SKY_VERT,
      fragmentShader: SKY_FRAG,
      side: THREE.BackSide,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      fog: false,
    });
    this._skyGeo = new THREE.BoxGeometry(2, 2, 2);
    this._skyMesh = new THREE.Mesh(this._skyGeo, this._skyMat);
    this._skyMesh.frustumCulled = false;
    this._skyScene = new THREE.Scene();
    this._skyScene.add(this._skyMesh);

    const n = this.params.cubeSize;
    this._cubeRT = new THREE.WebGLCubeRenderTarget(n, {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      generateMipmaps: false,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
    });
    this._cubeCam = new THREE.CubeCamera(0.1, 10, this._cubeRT);
    this.skyTexture = this._cubeRT.texture;

    this._pmrem = new THREE.PMREMGenerator(this.renderer);
    try { this._pmrem.compileCubemapShader(); } catch (e) { /* non-fatal */ }
  }

  /** Re-render the sky cube and re-run PMREM. ~2-4 ms; never per-frame. */
  _rebuildSky() {
    if (this._disposed || !this.renderer || !this._skyScene) return;
    this._syncSkyUniforms();

    const r = this.renderer;
    const prevTone = r.toneMapping;
    const prevCS = r.outputColorSpace;
    const prevTarget = r.getRenderTarget();
    const prevAutoClear = r.autoClear;
    r.toneMapping = THREE.NoToneMapping;
    r.outputColorSpace = THREE.LinearSRGBColorSpace;
    r.autoClear = true;

    this._cubeCam.update(r, this._skyScene);

    r.setRenderTarget(prevTarget);
    r.toneMapping = prevTone;
    r.outputColorSpace = prevCS;
    r.autoClear = prevAutoClear;

    // Reusing the same PMREM render target keeps the texture identity stable,
    // so materials never see a new envMap uuid and never recompile.
    this._pmremRT = this._pmrem.fromCubemap(this._cubeRT.texture, this._pmremRT || null);
    this.envMap = this._pmremRT.texture;

    this.scene.environment = this.envMap;
    if ('environmentIntensity' in this.scene) {
      this.scene.environmentIntensity = this._p.envI * this.params.envIntensity;
    }
    // Only install/refresh our sky if nobody else (StageArt) has claimed the background.
    if (this.params.background &&
        (this.scene.background === null || this.scene.background === this.skyTexture)) {
      this.scene.background = this.skyTexture;
      this.scene.backgroundBlurriness = 0.0;
      this.scene.backgroundIntensity = 0.85;
      this._ownsBackground = true;
    }
    this._skyDirty = false;
    this._rebuildCooldown = 0.2;
  }

  _syncSkyUniforms() {
    const u = this._skyUniforms;
    const p = this._p;
    if (!u) return;
    u.uSunDir.value.copy(p.sunDir.lengthSq() > 0.1 ? p.sunDir : this.sunDirection);
    u.uSunColor.value.copy(p.sun);
    u.uSunI.value = p.sunI;
    u.uZenith.value.copy(p.zenith).multiplyScalar(0.9);
    u.uHorizon.value.copy(p.horizon);
    u.uGround.value.copy(p.ground).multiplyScalar(0.5);
    u.uDeck.value.copy(p.deck).multiplyScalar(0.75);
    u.uCounter.value.copy(p.counter);
    u.uCloud.value = p.cloud;
    u.uSeed.value = p.cloudSeed;
    u.uGain.value = p.skyGain;
  }

  // -------------------------------------------------------------------------
  /** Snap a named mood into place. `instant` skips the sky-rebuild throttle. */
  setMood(name, instant = false) {
    const src = PRESETS[name] || PRESETS.golden;
    this._applyPreset(src, src, 0);
    this._mood = name in PRESETS ? name : 'golden';
    this._tod = undefined;
    this._skyDirty = true;
    if (instant) {
      this._rebuildCooldown = 0;
      if (this._skyScene) this._rebuildSky();
    }
    return this;
  }

  /** t in 0..1 across dawn -> morning -> golden -> dusk -> night. */
  setTimeOfDay(t) {
    t = clamp(t, 0, 1);
    if (this._tod !== undefined && Math.abs(this._tod - t) < 0.0005) return this;
    this._tod = t;
    let a = PRESETS[CYCLE[0]];
    let b = PRESETS[CYCLE[CYCLE.length - 1]];
    let f = 0;
    for (let i = 0; i < CYCLE.length - 1; i++) {
      const p0 = PRESETS[CYCLE[i]];
      const p1 = PRESETS[CYCLE[i + 1]];
      if (t >= p0.t && t <= p1.t) {
        a = p0; b = p1;
        f = (t - p0.t) / Math.max(1e-5, p1.t - p0.t);
        break;
      }
    }
    // smoothstep the blend so a scripted day cycle never looks linear
    f = f * f * (3 - 2 * f);
    this._applyPreset(a, b, f);
    this._mood = 'cycle';
    this._skyDirty = true;
    return this;
  }

  _applyPreset(a, b, f) {
    const p = this._p;
    p.zenith.set(a.zenith).lerp(_c(b.zenith), f);
    p.horizon.set(a.horizon).lerp(_c(b.horizon), f);
    p.ground.set(a.ground).lerp(_c(b.ground), f);
    p.deck.set(a.deck).lerp(_c(b.deck), f);
    p.counter.set(a.counter).lerp(_c(b.counter), f);
    p.sun.set(a.sun).lerp(_c(b.sun), f);
    p.key.set(a.key).lerp(_c(b.key), f);
    p.fill.set(a.fill).lerp(_c(b.fill), f);
    p.rim.set(a.rim).lerp(_c(b.rim), f);
    p.rim2.set(a.rim2).lerp(_c(b.rim2), f);
    p.bounce.set(a.bounce).lerp(_c(b.bounce), f);
    p.skyGain = lerp(a.skyGain, b.skyGain, f);
    p.sunI = lerp(a.sunI, b.sunI, f);
    p.cloud = lerp(a.cloud, b.cloud, f);
    p.cloudSeed = lerp(a.cloudSeed, b.cloudSeed, f);
    p.envI = lerp(a.envI, b.envI, f);
    p.keyI = lerp(a.keyI, b.keyI, f);
    p.fillI = lerp(a.fillI, b.fillI, f);
    p.rimI = lerp(a.rimI, b.rimI, f);
    p.rim2I = lerp(a.rim2I, b.rim2I, f);
    p.bounceI = lerp(a.bounceI, b.bounceI, f);
    p.sunDir.set(
      lerp(a.sunDir[0], b.sunDir[0], f),
      lerp(a.sunDir[1], b.sunDir[1], f),
      lerp(a.sunDir[2], b.sunDir[2], f)).normalize();
    p.rim2Dir.set(
      lerp(a.rim2Dir[0], b.rim2Dir[0], f),
      lerp(a.rim2Dir[1], b.rim2Dir[1], f),
      lerp(a.rim2Dir[2], b.rim2Dir[2], f)).normalize();
    p.keyDir.set(
      lerp(a.keyDir[0], b.keyDir[0], f),
      lerp(a.keyDir[1], b.keyDir[1], f),
      lerp(a.keyDir[2], b.keyDir[2], f)).normalize();
    p.fillDir.set(
      lerp(a.fillDir[0], b.fillDir[0], f),
      lerp(a.fillDir[1], b.fillDir[1], f),
      lerp(a.fillDir[2], b.fillDir[2], f)).normalize();
    p.rimDir.set(
      lerp(a.rimDir[0], b.rimDir[0], f),
      lerp(a.rimDir[1], b.rimDir[1], f),
      lerp(a.rimDir[2], b.rimDir[2], f)).normalize();

    // The visible sun (StageArt draws a disc there) is the RIM, not the key — the key is a
    // stylised practical that exists so faces are readable.
    this.sunDirection.copy(p.sunDir);
    this.sunWorldPosition.copy(p.sunDir).multiplyScalar(400);

    this.key.color.copy(p.key);
    this.fill.color.copy(p.fill);
    this.rim.color.copy(p.rim);
    this.rim2.color.copy(p.rim2);
    this.bounce.color.copy(p.bounce);

    // static placements; the key gets re-placed every frame around the focus
    this.fill.position.copy(p.fillDir).multiplyScalar(26).add(this._focus);
    this.rim.position.copy(p.rimDir).multiplyScalar(24).add(this._focus);
    this.rim2.position.copy(p.rim2Dir).multiplyScalar(24).add(this._focus);
    this.bounce.position.set(this._focus.x + 0.4, this._focus.y - 9.5, this._focus.z + 5.5);

    if ('environmentIntensity' in this.scene) {
      this.scene.environmentIntensity = p.envI * this.params.envIntensity;
    }
  }

  // -------------------------------------------------------------------------
  /** 'low' | 'med' | 'high' | 'ultra' — shadow resolution + softness. */
  setQuality(q) {
    const size = SHADOW_SIZES[q] || SHADOW_SIZES.high;
    this._quality = q;
    if (size !== this._shadowSize) {
      this._shadowSize = size;
      this.key.shadow.mapSize.set(size, size);
      if (this.key.shadow.map) { this.key.shadow.map.dispose(); this.key.shadow.map = null; }
    }
    this.key.castShadow = true;        // shadows are always on; only resolution/softness change
    this.params.shadowRadiusFar = q === 'ultra' ? 4.0 : q === 'high' ? 3.2 : q === 'med' ? 2.4 : 1.6;
    this.params.shadowRadiusNear = Math.min(1.15, this.params.shadowRadiusFar * 0.55);
    this.key.shadow.radius = this.params.shadowRadiusFar;
    this.key.shadow.blurSamples = q === 'ultra' ? 16 : q === 'high' ? 12 : 8;
    this.params.adaptiveShadow = q !== 'low';
    return this;
  }

  // -------------------------------------------------------------------------
  /**
   * @param {number} dt seconds
   * @param {{x:number,y:number,z:number}|null} focus camera focus point
   * @param {Array} fighters live fighters (read-only)
   */
  update(dt, focus, fighters) {
    if (this._disposed) return;
    dt = clamp(dt || 0, 0, 0.1);
    this._time += dt;

    // ---- where should the shadow frustum sit? ----------------------------
    let fx = 0, fy = 2.6;
    if (focus) { fx = focus.x || 0; fy = focus.y || 0; }
    else if (fighters && fighters.length) {
      let n = 0, sx = 0, sy = 0;
      for (let i = 0; i < fighters.length; i++) {
        const f = fighters[i];
        if (!f || f.visible === false) continue;
        sx += f.x; sy += f.y + 0.85; n++;
      }
      if (n) { fx = sx / n; fy = sy / n; }
    }
    const cx = this.params.focusClampX;
    const cy = this.params.focusClampY;
    this._focusTarget.set(clamp(fx, -cx, cx), clamp(fy, cy[0], cy[1]), 0);

    const k = 1 - Math.exp(-this.params.focusRate * dt);
    this._focus.lerp(this._focusTarget, k);

    // ---- adaptive frustum: tighten when the fighters are clustered -------
    if (this.params.adaptiveShadow && fighters && fighters.length > 1) {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, n = 0;
      for (let i = 0; i < fighters.length; i++) {
        const f = fighters[i];
        if (!f || f.visible === false) continue;
        if (f.x < minX) minX = f.x;
        if (f.x > maxX) maxX = f.x;
        if (f.y < minY) minY = f.y;
        if (f.y > maxY) maxY = f.y;
        n++;
      }
      if (n > 0) {
        const spread = Math.max(maxX - minX, (maxY - minY) * 1.1) * 0.5 + this.params.shadowPad;
        // quantise so the projection only changes in discrete, invisible steps
        const want = clamp(Math.ceil(spread), this.params.shadowMinHalfX, this.params.shadowHalfX);
        if (want !== this._halfX) {
          this._halfX = want;
          this._halfY = clamp(want * (this.params.shadowHalfY / this.params.shadowHalfX),
            this.params.shadowMinHalfX * 0.8, this.params.shadowHalfY);
          const sc = this.key.shadow.camera;
          sc.left = -this._halfX; sc.right = this._halfX;
          sc.top = this._halfY; sc.bottom = -this._halfY;
          sc.updateProjectionMatrix();
        }
      }
    }

    // ---- place the key light, snapped to shadow texels (kills shimmer) ---
    const p = this._p;
    _axZ.copy(p.keyDir);
    _axX.crossVectors(Math.abs(_axZ.y) > 0.99 ? _altUp : _up, _axZ).normalize();
    _axY.crossVectors(_axZ, _axX).normalize();

    const texX = (this._halfX * 2) / this._shadowSize;
    const texY = (this._halfY * 2) / this._shadowSize;
    const px = Math.round(this._focus.dot(_axX) / texX) * texX;
    const py = Math.round(this._focus.dot(_axY) / texY) * texY;
    const pz = this._focus.dot(_axZ);
    _v3a.copy(_axX).multiplyScalar(px)
      .addScaledVector(_axY, py)
      .addScaledVector(_axZ, pz);

    this.key.target.position.copy(_v3a);
    this.key.position.copy(_v3a).addScaledVector(_axZ, 32);
    this.key.target.updateMatrixWorld();

    // keep the non-shadowing lights loosely centred too (cheap, no snapping)
    _v3b.copy(this._focus);
    this.fill.position.copy(p.fillDir).multiplyScalar(26).add(_v3b);
    this.fill.target.position.copy(_v3b);
    this.fill.target.updateMatrixWorld();
    this.rim.position.copy(p.rimDir).multiplyScalar(24).add(_v3b);
    this.rim.target.position.copy(_v3b);
    this.rim.target.updateMatrixWorld();
    this.rim2.position.copy(p.rim2Dir).multiplyScalar(24).add(_v3b);
    this.rim2.target.position.copy(_v3b);
    this.rim2.target.updateMatrixWorld();
    this.bounce.position.set(_v3b.x + 0.4, _v3b.y - 9.5, _v3b.z + 5.5);
    this.bounce.target.position.copy(_v3b);
    this.bounce.target.updateMatrixWorld();

    // ---- contact shadows + contact-driven shadow softness ----------------
    const minH = this._updateContactShadows(fighters);
    const cH = clamp((minH === Infinity ? 1e3 : minH) / this.params.contactHeight, 0, 1);
    this.key.shadow.radius = lerp(this.params.shadowRadiusNear, this.params.shadowRadiusFar, cH);

    // ---- very subtle intensity breathing ---------------------------------
    const t = this._time;
    const br = this.params.breathe;
    const breatheK = 1 + br * (Math.sin(t * 0.61) * 0.018 + Math.sin(t * 1.73 + 1.1) * 0.010);
    const breatheR = 1 + br * (Math.sin(t * 0.47 + 2.2) * 0.030 + Math.sin(t * 1.19) * 0.014);

    // a whisper of extra rim while somebody is charging a smash
    let charge = 0;
    if (fighters) {
      for (let i = 0; i < fighters.length; i++) {
        const f = fighters[i];
        if (f && f.chargeGlow > charge) charge = f.chargeGlow;
      }
    }

    // ---- global burst (KO / shield break) --------------------------------
    if (this._burst > 0.0001) {
      this._burst *= Math.exp(-dt / 0.09);
      if (this._burst < 0.0001) this._burst = 0;
    }
    const burst = this._burst;

    this.key.intensity = p.keyI * this.params.keyIntensity * breatheK * (1 + burst * 1.6);
    this.fill.intensity = p.fillI * this.params.fillIntensity * (1 + burst * 0.8);
    // the rims already run 20-26; a x3 burst on top of that would fry the frame
    const rimK = this.params.rimIntensity * breatheR * (1 + charge * 0.16 + burst * 0.55);
    this.rim.intensity = p.rimI * rimK;
    this.rim2.intensity = p.rim2I * rimK;
    this.bounce.intensity = p.bounceI * this.params.bounceIntensity * (1 + burst * 1.2);
    if (burst > 0) {
      this.key.color.copy(p.key).lerp(this._burstColor, Math.min(0.6, burst * 0.6));
      this.rim.color.copy(p.rim).lerp(this._burstColor, Math.min(0.75, burst * 0.75));
      this.rim2.color.copy(p.rim2).lerp(this._burstColor, Math.min(0.75, burst * 0.75));
    } else if (this._burstWasOn) {
      this.key.color.copy(p.key);
      this.rim.color.copy(p.rim);
      this.rim2.color.copy(p.rim2);
    }
    this._burstWasOn = burst > 0;

    if ('environmentIntensity' in this.scene) {
      this.scene.environmentIntensity =
        p.envI * this.params.envIntensity * (1 + burst * 0.9);
    }

    // ---- hit-flash pool ---------------------------------------------------
    const atk = this.params.pulseAttack;
    const tau = this.params.pulseTau;
    for (let i = 0; i < this.pulses.length; i++) {
      const s = this.pulses[i];
      if (!s.active) continue;
      s.age += dt;
      let env;
      if (s.age < atk) env = s.age / atk;
      else env = Math.exp(-(s.age - atk) / tau);
      if (env < 0.012 || s.age > 0.45) {
        s.active = false;
        s.light.intensity = 0;
        continue;
      }
      if (s.flicker > 0) {
        const f = Math.sin(s.age * 190 + i * 2.1) * 0.5 + 0.5;
        env *= 1 - s.flicker * 0.45 * (1 - f);
      }
      s.light.intensity = s.peak * env;
    }

    // ---- sky regeneration (throttled) ------------------------------------
    if (this._rebuildCooldown > 0) this._rebuildCooldown -= dt;
    if (this._skyDirty && this._rebuildCooldown <= 0) this._rebuildSky();
  }

  // -------------------------------------------------------------------------
  /**
   * Flash a coloured point light at a world position. Called on every hit.
   * @param {string|number|THREE.Color} effect element name ('fire'|'ice'|...),
   *        a '#rrggbb' string, a hex number, or a THREE.Color
   * @param {number} intensity roughly 0..3
   * @param {number} x world x
   * @param {number} y world y
   */
  pulse(effect, intensity = 1, x = 0, y = 3, z) {
    if (this._disposed || !this.pulses) return null;
    const amt = clamp(intensity || 0, 0, 3.5);
    if (amt <= 0.001) return null;

    // pick a free light, else steal the oldest
    let slot = null;
    let oldest = null;
    for (let i = 0; i < this.pulses.length; i++) {
      const s = this.pulses[i];
      if (!s.active) { slot = s; break; }
      if (!oldest || s.seq < oldest.seq) oldest = s;
    }
    if (!slot) slot = oldest;
    if (!slot) return null;

    const c = slot.light.color;
    let flicker = 0;
    if (effect instanceof THREE.Color) {
      c.copy(effect);
    } else if (typeof effect === 'number') {
      c.setHex(effect, THREE.SRGBColorSpace);
    } else if (typeof effect === 'string' && effect.charAt(0) === '#') {
      c.set(effect);
    } else {
      const key = typeof effect === 'string' ? effect : 'default';
      c.copy(_PULSE_RGB[key] || _PULSE_RGB.default);
      flicker = PULSE_FLICKER[key] || 0;
    }

    slot.light.position.set(x, y, z === undefined ? this.params.pulseZ : z);
    slot.light.distance = this.params.pulseDistance * (0.75 + amt * 0.35);
    slot.peak = this.params.pulseGain * amt;
    slot.light.intensity = 0;
    slot.age = 0;
    slot.active = true;
    slot.flicker = flicker;
    slot.seq = ++this._pulseSeq;
    return slot.light;
  }

  /**
   * Big global lighting kick — KO, shield break, Final-Smash style moments.
   * Decays over ~250ms. Stacks with pulse().
   */
  burst(intensity = 1, color) {
    this._burst = Math.min(2.5, this._burst + clamp(intensity, 0, 2.5));
    if (color !== undefined) {
      if (color instanceof THREE.Color) this._burstColor.copy(color);
      else if (typeof color === 'number') this._burstColor.setHex(color, THREE.SRGBColorSpace);
      else if (typeof color === 'string') {
        this._burstColor.set(PULSE_COLORS[color] || color);
      }
    } else {
      this._burstColor.set(0xffffff);
    }
    return this;
  }

  /** Kill every active flash (match reset / scene change). */
  reset() {
    for (let i = 0; i < this.pulses.length; i++) {
      this.pulses[i].active = false;
      this.pulses[i].light.intensity = 0;
    }
    this._burst = 0;
    this._focus.copy(this._focusTarget);
    const p = this._p;
    this.key.color.copy(p.key);
    this.rim.color.copy(p.rim);
    this.rim2.color.copy(p.rim2);
    this._contactGround?.clear();
    if (this._contactShadows) for (const m of this._contactShadows) m.visible = false;
    return this;
  }

  /** Let another module (StageArt) take over scene.background cleanly. */
  releaseBackground() {
    if (this._ownsBackground) {
      this._ownsBackground = false;
      this.params.background = false;
    }
    return this;
  }

  // -------------------------------------------------------------------------
  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    if (this.key?.shadow?.map) { this.key.shadow.map.dispose(); this.key.shadow.map = null; }
    if (this._contactGroup) {
      this.scene.remove(this._contactGroup);
      for (const m of this._contactShadows) m.material.dispose();
      this._contactGeo.dispose();
      this._contactShadows = null;
      this._contactGroup = null;
      this._contactGeo = null;
    }
    this.scene.remove(this.group);
    if (this._ownsBackground && this.scene.background === this.skyTexture) {
      this.scene.background = null;
    }
    if (this.scene.environment === this.envMap) this.scene.environment = null;
    this._pmremRT?.dispose();
    this._pmrem?.dispose();
    this._cubeRT?.dispose();
    this._skyGeo?.dispose();
    this._skyMat?.dispose();
    this._skyScene = null;
    this._pmremRT = null;
    this.envMap = null;
    this.skyTexture = null;
  }
}

export default Lighting;
