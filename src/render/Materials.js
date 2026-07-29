// src/render/Materials.js — the shared procedural PBR material library.  [agent: materials]
//
// Contract (ARCHITECTURE.md §6):
//   await Materials.init(renderer)
//   Materials.character(design) -> { skin, cloth, accent, metal, hair, emissive, eye }
//   Materials.stage(name)       -> THREE.Material
//   Materials.fx(name)          -> THREE.Material
//   Materials.get(name)         -> THREE.Material | null
//   Materials.update(dt)        -> advances every animated uniform
//   Materials.dispose()
//
// Every CHARACTER material carries the same injected shader block, exposed through
// `material.userData.uniforms`:
//
//   uFlash  0..1  lerps the final colour toward white          (fighter.flash)
//   uCharge 0..1  emissive rim pulse while charging a smash    (fighter.chargeGlow)
//   uTime   sec   free-running clock, advanced by update(dt)
//   uGhost  0..1  intangibility fade. 0 = SOLID, 1 = maximum ghost (alpha *= 1 - uGhost*0.62).
//                 This polarity matches render/CharacterModel.js, and it means a material
//                 with nobody driving it renders solid rather than invisible.
//
// plus a fresnel rim term (uRimColor / uRimStrength / uRimPower) so a fighter always
// separates from the background — the single most important readability trick in the game.
//
// Textures are generated ONCE and shared across all four fighters; per-character identity
// comes from `material.color` / `material.emissive` tints, never from regenerating maps.

import * as THREE from 'three';
import { Textures as Tex } from './Textures.js';

// ---------------------------------------------------------------------------------------
// module state
// ---------------------------------------------------------------------------------------

let _renderer = null;
let _ready = false;
let _quality = 'high';           // 'low' | 'med' | 'high' | 'ultra'
let _time = 0;

const _clocks = [];              // uTime uniform objects — updated every frame, no alloc
const _animators = [];           // (dt) => void, for scrolling texture offsets
const _charSets = new Set();     // live character material sets
const _charTemplates = new WeakMap();   // design object -> its template set
const _charDesign = new WeakMap();      // template set -> design object (for release)
const _stageCache = new Map();
const _fxCache = new Map();
const _allMaterials = new Set();

const _yield = () => new Promise((r) => setTimeout(r, 0));

// ---------------------------------------------------------------------------------------
// colour helpers
// ---------------------------------------------------------------------------------------

const _c1 = new THREE.Color();
const _hsl = { h: 0, s: 0, l: 0 };
const SRGB = THREE.SRGBColorSpace;

function col(hex, fallback) {
  try { return new THREE.Color(hex ?? fallback); } catch { return new THREE.Color(fallback); }
}

/**
 * Lighten/darken PERCEPTUALLY (sRGB HSL), preserving hue and saturation.
 *
 * The old version lerped toward white in LINEAR space, which is why every character read as a
 * pale mannequin: `shade('#2b323d', 0.55)` — Titan's near-black basalt — came back as light
 * grey, and that grey went straight into `sheenColor`, painting the whole torso white. Moving
 * along the lightness axis instead keeps a dark colour dark and a saturated colour saturated.
 */
function shade(color, amt) {
  color.getHSL(_hsl, SRGB);
  const l = amt >= 0 ? _hsl.l + (1 - _hsl.l) * amt : _hsl.l * (1 + amt);
  // desaturating on the way up is what turns tints milky — hold saturation instead.
  const s = amt >= 0 ? Math.min(1, _hsl.s * (1 + amt * 0.25)) : _hsl.s;
  return new THREE.Color().setHSL(_hsl.h, s, Math.min(0.97, Math.max(0, l)), SRGB);
}

/**
 * A sheen colour that CANNOT be white.
 *
 * Round 1's bug was `shade(color, amt)` lerping toward white in linear space and the result
 * going straight into `sheenColor` at sheen 0.6 — which painted whole torsos white. `shade()`
 * was fixed to walk the sRGB lightness axis, but "not lerping to white" is a property of the
 * caller, not of the colour space. This makes it a property of the SINK instead: whatever comes
 * in, what comes out has lightness <= 0.70 and saturation >= 0.30 in the source hue. A white
 * sheen is now unrepresentable, so the failure cannot come back through a new palette or a new
 * call site.
 */
function sheenTint(color, maxL = 0.70) {
  color.getHSL(_hsl, SRGB);
  // ROUND 3: the floor used to be a CONSTANT 0.30 lightness. That is fine for a mid or pale
  // garment and catastrophic for a dark one — Titan's basalt (sRGB lightness 0.20, and 0.27
  // after the albedo floor) got a sheen colour at 0.41, i.e. brighter and more saturated than
  // the cloth itself, smeared across the whole garment by a broad 0.53 sheen lobe. He rendered
  // as one flat pale-grey plastic mass with no basalt in him anywhere.
  //
  // Sheen is retroreflection off the SAME fibre, so it belongs in the same value class as the
  // weave: a little lighter, never a different material. Tying the floor to the source keeps
  // that true for a near-black kit and a near-white one alike.
  const lo = Math.min(0.30, _hsl.l * 0.85 + 0.02);
  const l = Math.min(maxL, Math.max(lo, _hsl.l * 0.58 + 0.10));
  const s = Math.max(0.30, Math.min(1, _hsl.s * 0.9));
  return new THREE.Color().setHSL(_hsl.h, s, l, SRGB);
}

/** Blood-under-the-skin scatter colour: the skin hue driven deep and red. */
function subsurfaceTint(color) {
  color.getHSL(_hsl, SRGB);
  const h = _hsl.h > 0.5 ? (_hsl.h + 0.5) % 1 : _hsl.h;   // cool "skins" still scatter warm
  return new THREE.Color().setHSL(Math.min(h, 0.045), Math.max(0.55, _hsl.s), 0.30, SRGB);
}

/**
 * Linear luminance. `THREE.Color` holds LINEAR working-space components (colour management is
 * on), so this is the number the BRDF actually sees — not the sRGB byte the palette was authored
 * with. `#221715` looks like "a dark brown" but is 0.009 linear, and diffuse output is
 * `irradiance * N.L * albedo / PI`: at 0.009 no amount of rim light can lift that edge above the
 * sky. Every albedo clamp below is expressed in this space for that reason.
 */
const LUM = (c) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;

/**
 * ALBEDO FLOOR. The roster is authored as "saturated primary over near-black secondary", and
 * three of the four secondaries — plus Titan's basalt PRIMARY — land at 0.01..0.03 linear. A
 * surface that dark is physically incapable of catching an edge light, so Titan rendered as a
 * black cut-out and every fighter's legs vanished into the stage.
 *
 * Scaling by a scalar preserves hue and chroma RATIO exactly (it is a pure exposure move), so a
 * navy underlayer stays navy and a charcoal stays charcoal — it only stops being a light sink.
 * The boost is capped so a genuinely near-black palette entry cannot be flipped into a mid tone.
 */
function floorAlbedo(color, minLin = 0.070, maxBoost = 3.6) {
  const y = LUM(color);
  if (!(y > 0)) return new THREE.Color(minLin, minLin, minLin);
  if (y >= minLin) return color.clone();
  return color.clone().multiplyScalar(Math.min(maxBoost, minLin / y));
}

/**
 * ALBEDO CEILING — the other half of the same problem. Frost's robe is authored `#e8f6ff`, i.e.
 * 0.91 linear, which is brighter than fresh snow. Put that under a sheen lobe, an env term and a
 * fresnel rim and the garment saturates the framebuffer before any shading can happen: she
 * rendered as a self-illuminated white-violet lamp with no folds, no roughness break, no read.
 * Real cloth tops out near 0.55 linear; capping there is what lets the light do the talking.
 */
function capAlbedo(color, maxLin = 0.55) {
  const y = LUM(color);
  return y <= maxLin ? color.clone() : color.clone().multiplyScalar(maxLin / y);
}

/** Pull a colour toward its own saturated hue — keeps rims/emissives punchy, never grey. */
function vivid(color, amt = 0.35) {
  color.getHSL(_hsl, SRGB);
  return new THREE.Color().setHSL(
    _hsl.h, Math.min(1, _hsl.s + amt), Math.min(0.78, Math.max(0.32, _hsl.l + amt * 0.2)), SRGB,
  );
}

/**
 * Per-channel ratio `num / den`, used to build the two-tone garment tint. Multiplying the
 * already-textured albedo by this ratio re-tints it to `num` while PRESERVING every bit of
 * texture modulation the map contributed — much better than flatly overwriting the colour.
 */
function ratio(num, den, max = 8) {
  const f = (a, b) => Math.min(max, a / Math.max(b, 0.004));
  return new THREE.Color(f(num.r, den.r), f(num.g, den.g), f(num.b, den.b));
}

/**
 * Where the garment hem sits, in bind-pose metres above the feet.
 *
 * This mirrors render/Rig.js's leg layout (`ankleY + (thigh + shin) * H * legK`) so the hem
 * lands on the actual hip joint rather than a guess. Getting it wrong is very visible: Bolt has
 * `legLen: 0.80` on a `small` silhouette, so his hips sit at ~0.44 m — a flat 0.46 × height
 * split would have painted his entire yellow torso indigo.
 *
 * `height` is not part of `design`, so it is inferred from the silhouette keyword (these four
 * values are the real heights of the shipped roster) and can be overridden per palette.
 */
const SIL_HEIGHT = { small: 1.42, lean: 1.66, tall: 1.78, bulk: 1.92 };
const SIL_LEG = { small: 0.80, lean: 1.10, tall: 1.22, bulk: 0.88 };
const LEG = { hipJointY: 0.505, thigh: 0.244, shin: 0.234 };

function hipHeight(design) {
  const sil = design.silhouette || 'lean';
  const H = design.height || SIL_HEIGHT[sil] || 1.68;
  const legK = (SIL_LEG[sil] || 1) * ((design.proportions && design.proportions.legLen) || 1);
  const ankleY = (LEG.hipJointY - LEG.thigh - LEG.shin) * H;
  return { H, hip: ankleY + (LEG.thigh + LEG.shin) * H * legK };
}

/** Clone a texture so a material can own its own repeat/offset (GPU source is shared). */
function tclone(tex, repeat = 1, repeatY = repeat) {
  if (!tex) return null;
  const t = tex.clone();
  t.wrapS = tex.wrapS; t.wrapT = tex.wrapT;
  t.repeat.set(repeat, repeatY);
  t.anisotropy = tex.anisotropy;
  t.needsUpdate = true;
  return t;
}

/** Apply a generated surface (map/normal/orm/emissive) to a material with one repeat value. */
function applySurface(mat, surf, repeat, opts = {}) {
  if (!surf) return mat;
  const r = repeat;
  mat.map = tclone(surf.map, r);
  mat.normalMap = tclone(surf.normalMap, r);
  const orm = tclone(surf.ormMap, r);
  mat.roughnessMap = orm;
  if (opts.useMetalnessMap !== false) mat.metalnessMap = orm;
  if (opts.useAO !== false) { mat.aoMap = orm; mat.aoMapIntensity = opts.aoIntensity ?? 0.85; }
  if (surf.emissiveMap && opts.useEmissive) mat.emissiveMap = tclone(surf.emissiveMap, r);
  if (mat.normalScale) mat.normalScale.set(opts.normalScale ?? 1, opts.normalScale ?? 1);
  return mat;
}

function track(mat) { _allMaterials.add(mat); return mat; }

// ---------------------------------------------------------------------------------------
// the shared character shader injection
// ---------------------------------------------------------------------------------------

const CHAR_PARS = /* glsl */`
uniform float uFlash;
uniform float uCharge;
uniform float uTime;
uniform float uGhost;
uniform float uFlashBoost;
uniform float uRimStrength;
uniform float uRimPower;
uniform vec3  uRimColor;
uniform vec3  uChargeColor;
uniform vec3  uFlashColor;
uniform vec3  uToneTint;
uniform float uToneAmt;
uniform float uToneSplit;
uniform float uToneSoft;
uniform float uSubsurface;
uniform vec3  uSubColor;
varying float vToneY;
`;

// Vertex side of the two-tone ladder. `position` is the BIND pose, so the hem stays welded to
// the garment instead of sliding around when the fighter raises a leg.
const CHAR_VERT_PARS = /* glsl */`
varying float vToneY;
`;
const CHAR_VERT_BODY = /* glsl */`
	vToneY = position.y;
	#include <project_vertex>
`;

// The value ladder: below `uToneSplit` the albedo is re-tinted toward the palette's SECONDARY
// colour. Multiplying by a ratio (rather than mixing to a flat colour) keeps every bit of the
// weave/grain detail the map contributed. This is what gives each fighter the near-black
// underlayer that makes the saturated primary read at a glance.
const CHAR_TONE = /* glsl */`
	#include <color_fragment>
	if ( uToneAmt > 0.0 ) {
		float _tm = 1.0 - smoothstep( uToneSplit - uToneSoft, uToneSplit + uToneSoft, vToneY );
		diffuseColor.rgb = mix( diffuseColor.rgb, diffuseColor.rgb * uToneTint, _tm * uToneAmt );
	}
`;

// Injected in place of <opaque_fragment>.  Order matters: the rim + charge terms go into
// `outgoingLight` (so they tonemap and bloom like real light), the flash happens after the
// framebuffer value exists (so it can blow past white), the ghost scales alpha last.
const CHAR_BODY = /* glsl */`
	float _ndv = saturate( dot( normalize( vViewPosition ), normal ) );
	float _rim = pow( 1.0 - _ndv, uRimPower );
	outgoingLight += uRimColor * ( _rim * uRimStrength );
	// SKIN archetype: a wrap / subsurface term. Light that reached the surface bleeds back out
	// warm at grazing angles, scaled by how lit the surface actually is — so it darkens in
	// shadow instead of glowing like a second rim light. Every other archetype leaves
	// uSubsurface at 0, which is what finally makes skin, cloth and metal shade differently.
	if ( uSubsurface > 0.0 ) {
		float _sss = pow( 1.0 - _ndv, 1.7 );
		vec3 _lit = reflectedLight.directDiffuse + reflectedLight.indirectDiffuse * 0.55;
		outgoingLight += uSubColor * _lit * ( uSubsurface * _sss );
	}
	float _cg = uCharge * uCharge;
	if ( _cg > 0.0001 ) {
		float _pulse = 0.62 + 0.38 * sin( uTime * 17.0 - _rim * 4.0 );
		outgoingLight += uChargeColor * ( _cg * ( 0.45 + 0.85 * _pulse ) * ( 0.30 + _rim * 2.2 ) );
		outgoingLight += totalEmissiveRadiance * ( _cg * 2.5 );
	}
	#include <opaque_fragment>
	gl_FragColor.rgb = mix( gl_FragColor.rgb, uFlashColor * uFlashBoost, uFlash );
	gl_FragColor.a *= ( 1.0 - uGhost * 0.62 );
`;

/**
 * Give a material the shared character uniforms + shader block.
 * Exposes `material.userData.uniforms = { uFlash, uCharge, uTime, uGhost, ... }`.
 */
function injectCharacter(mat, {
  rimColor, rimStrength = 0.55, rimPower = 3.2, chargeColor,
  toneTint, toneAmt = 0, toneSplit = 0.7, toneSoft = 0.1,
  subsurface = 0, subColor = null,
}) {
  const u = {
    uFlash: { value: 0 },
    uCharge: { value: 0 },
    uTime: { value: _time },
    uGhost: { value: 0 },          // 0 = solid (see the header note on polarity)
    uFlashBoost: { value: 2.8 },
    uRimStrength: { value: rimStrength },
    uRimPower: { value: rimPower },
    uRimColor: { value: rimColor.clone() },
    uChargeColor: { value: chargeColor.clone() },
    uFlashColor: { value: new THREE.Color(1, 1, 1) },
    // two-tone garment ladder — present on EVERY slot (identical shader source = one program);
    // slots that do not want it simply keep uToneAmt at 0.
    uToneTint: { value: (toneTint || new THREE.Color(1, 1, 1)).clone() },
    uToneAmt: { value: toneAmt },
    uToneSplit: { value: toneSplit },
    uToneSoft: { value: toneSoft },
    // subsurface wrap — present on every slot so the program stays shared; only skin turns it on
    uSubsurface: { value: subsurface },
    uSubColor: { value: (subColor || new THREE.Color(0.55, 0.16, 0.10)).clone() },
  };
  mat.userData.uniforms = u;
  mat.userData.isCharacterMaterial = true;
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, u);
    shader.vertexShader = CHAR_VERT_PARS + shader.vertexShader;
    shader.vertexShader = shader.vertexShader.replace('#include <project_vertex>', CHAR_VERT_BODY);
    shader.fragmentShader = CHAR_PARS + shader.fragmentShader;
    shader.fragmentShader = shader.fragmentShader.replace('#include <color_fragment>', CHAR_TONE);
    shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>', CHAR_BODY);
  };
  // identical injection for every character material -> they can all share one program key
  mat.customProgramCacheKey = () => 'smashChar';
  _clocks.push(u.uTime);
  return mat;
}

// ---------------------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------------------

const CHAR_SURFACES = ['skin', 'fabric', 'leather', 'brushedMetal', 'hammeredMetal',
  'scaleArmor', 'circuit', 'iris'];
const STAGE_SURFACES = ['stone', 'lava', 'ice', 'hexPanel', 'wood', 'noiseTexture'];

export const Materials = {
  /** @param {THREE.WebGLRenderer} renderer */
  async init(renderer) {
    if (_ready) return this;
    _renderer = renderer || null;
    Tex.init(renderer);
    // Build every shared surface up-front so nothing stalls mid-match. Yield between
    // generators so a loading screen can keep animating.
    for (const name of CHAR_SURFACES) { Tex[name]({}); await _yield(); }
    for (const name of STAGE_SURFACES) { Tex[name]({}); await _yield(); }
    for (const s of Tex.spriteNames()) Tex.sprite(s);
    _ready = true;
    return this;
  },

  get ready() { return _ready; },
  get renderer() { return _renderer; },
  get textures() { return Tex; },
  get quality() { return _quality; },

  /**
   * Trim the expensive physical features on weak GPUs. Safe to call at any time.
   * @param {'low'|'med'|'high'|'ultra'} q
   */
  setQuality(q) {
    _quality = q;
    const cheap = q === 'low';
    const med = q === 'low' || q === 'med';
    for (const m of _allMaterials) {
      if (!m.isMeshPhysicalMaterial) continue;
      const d = m.userData.physical;
      if (!d) continue;
      m.sheen = cheap ? 0 : d.sheen;
      m.clearcoat = med ? 0 : d.clearcoat;
      m.anisotropy = cheap ? 0 : d.anisotropy;
      m.iridescence = med ? 0 : d.iridescence;
      m.needsUpdate = true;
    }
    return this;
  },

  // -------------------------------------------------------------------------------------
  // CHARACTERS
  // -------------------------------------------------------------------------------------

  /**
   * Material set for one character. Textures are shared across all four fighters; only the
   * tints differ, so the whole roster costs one set of maps.
   *
   * The set returned is a TEMPLATE cached per `design` object. render/CharacterModel.js
   * clones each slot per fighter and rebinds its own `userData.uniforms`, so per-fighter
   * `uFlash` / `uCharge` independence lives there and calling this repeatedly for the same
   * character does not leak materials.
   *
   * If you drive `userData.uniforms` directly and need a set nobody else can touch, pass
   * `{ fresh: true }` — then you own it and should call `Materials.releaseCharacter(set)`.
   *
   * @param {object} design  charDef.design (palette / features / proportions)
   * @param {{fresh?:boolean}} [opts]
   * @returns {{skin:THREE.Material, cloth:THREE.Material, accent:THREE.Material,
   *            metal:THREE.Material, hair:THREE.Material, emissive:THREE.Material,
   *            eye:THREE.Material}}
   */
  character(design = {}, opts = {}) {
    if (!opts.fresh) {
      const cachedSet = _charTemplates.get(design);
      if (cachedSet && _charSets.has(cachedSet)) return cachedSet;
    }
    const p = design.palette || {};
    const f = design.features || {};

    const cEmissive = col(p.emissive, p.accent || '#ff9b3d');
    const cEye = col(p.eye, p.emissive || '#8fd2ff');
    // Every DIFFUSE albedo goes through the floor/ceiling pair above. Emissive and eye colours
    // deliberately do not — they are light sources, not surfaces.
    const cPrimary = capAlbedo(floorAlbedo(col(p.primary, '#c8503a')));
    const cSecondary = floorAlbedo(col(p.secondary, '#2b2320'));
    const cAccent = floorAlbedo(col(p.accent, '#ffd166'), 0.045);
    // SKIN CEILING 0.42 -> 0.34. Frost's `#c4d4e8` porcelain is 0.71 linear — brighter than
    // paper. At 0.42, plus a 0.42 subsurface wrap, plus a fresnel rim, plus a 0.7 env term, her
    // bare arms and skull came out as the brightest thing on screen with no shading gradient at
    // all: a lamp, not a lit surface. Real caucasian skin peaks around 0.35 linear and pale
    // porcelain is not brighter than that — it is *cooler*, which the hue already carries.
    const cSkin = capAlbedo(floorAlbedo(col(p.skin, '#c98d63'), 0.08), 0.34);
    // 0 = a very dark hide, 1 = the palest skin the ceiling allows. Drives every ADDITIVE skin
    // term below, because the failure is not "skin is bright", it is "bright skin gets the same
    // pile of additive light as dark skin and saturates".
    const skinLum = Math.min(1, LUM(cSkin) / 0.34);
    const cMetal = floorAlbedo(col(p.metal, '#9aa2ad'), 0.045);
    const cHair = floorAlbedo(col(p.hair, p.secondary || '#2a2320'), 0.038);

    // How bright the garment ended up, 0..1 across the legal albedo range. A pale kit needs LESS
    // of everything additive (sheen fuzz, env, fresnel rim) or it blows out; a near-black kit
    // needs all of it to find an edge at all. One number drives all three so the roster shades
    // consistently instead of each character needing a hand-tuned exception.
    const clothLum = Math.min(1, LUM(cPrimary) / 0.45);

    // Rim light: a vivid version of the character's own signature colour, only barely cooled.
    // Lerping it 40% toward pale blue (as this used to) is a white wash on every silhouette
    // pixel — the rim has to stay the character's hue or it flattens the roster together.
    const rimColor = vivid(cEmissive, 0.25).lerp(_c1.setRGB(0.70, 0.85, 1.0), 0.14);
    const chargeColor = vivid(cEmissive, 0.45);

    // ---- the value ladder -----------------------------------------------------------------
    // Every palette in game/characters/*.js is authored as "saturated primary over near-black
    // secondary". The rig only gives us one `cloth` slot for torso AND legs, so we split it
    // ourselves at hip height: kit above, underlayer below. That internal value contrast is
    // the single thing that makes a Smash character readable at thumbnail size.
    const geom = hipHeight(design);
    // Hem at the hip joint, but never above 46% of total height. Long-legged builds (Frost's
    // `tall` silhouette puts her hips at 61% of her height) would otherwise end up more
    // underlayer than kit, which inverts the intended value read.
    const toneSplit = p.toneSplit != null
      ? geom.H * p.toneSplit
      : Math.min(geom.hip * 1.02, geom.H * 0.46);
    const toneSoft = geom.H * 0.045;
    const toneTint = ratio(cSecondary, cPrimary);

    const inj = {
      rimColor, chargeColor, rimStrength: 0.46, rimPower: 4.0,
      toneTint, toneAmt: 0, toneSplit, toneSoft,
    };
    // Additive terms, scaled with garment brightness (see clothLum).
    //
    // SHEEN used to run 0.58 -> 0.21 as the kit got paler, i.e. the DARKEST garment on the roster
    // got the STRONGEST veil. Combined with a sheen colour floored at 0.30 lightness that is
    // exactly how Titan's basalt turned into grey plastic. The range is now shallow (0.40..0.26)
    // and the colour tracks the weave, so sheen reads as fabric grazing highlight on everybody
    // instead of as a value shift on the dark ones.
    const clothSheen = 0.40 * (1 - 0.35 * clothLum);
    const clothEnv = 0.46 * (1 - 0.46 * clothLum);
    const clothRim = 0.50 * (1 - 0.52 * clothLum);
    // Skin's additive terms, likewise. A dark hide (Titan, 0.13 linear) still needs the wrap and
    // the rim to find an edge; Frost's porcelain needs about half of each or it self-illuminates.
    const skinSub = 0.46 - 0.26 * skinLum;
    const skinRim = 0.34 - 0.16 * skinLum;
    const skinEnv = 0.62 - 0.26 * skinLum;

    const heavy = f.armor === 'heavy';
    const sSkin = Tex.skin({});
    // 24 threads over a 0.20 m tile = an ~8 mm knit. Finer than that (3 mm was tried) and the
    // weave lands under 1.5 px on a showcase-sized fighter and moires into vertical banding.
    const sCloth = Tex.fabric({ weave: heavy ? 'plain' : 'twill', threads: 34, wrinkle: 0.62 });
    const sMetal = Tex.brushedMetal({});
    const sHammer = Tex.hammeredMetal({});
    const sScale = Tex.scaleArmor({});
    const sCircuit = Tex.circuit({});
    // Neutral-grey iris in the albedo: the character's eye colour comes from the EMISSIVE map,
    // tinted by material.emissive, so all four fighters share one iris texture and still have
    // their own eye colour instead of everyone getting the generator's default blue.
    const sIris = Tex.iris({ iris: 0xb9bdc4 });

    // =====================================================================================
    // THREE AUTHORED ARCHETYPES.
    //
    // Round 1's entire roster — gold pauldrons, quilted cloth, bare skin, basalt plate — shared
    // one soft plastic diffuse ramp with the same broad low-gloss lobe, and three critics said
    // so independently. The three surfaces below are now separated on the two axes that
    // actually read: ROUGHNESS RANGE and which lobe carries the highlight.
    //
    //   skin   rough 0.26..0.53   tight clearcoat micro-spec + subsurface wrap, no sheen
    //   cloth  rough 0.70..0.87   broad sheen lobe in the garment's own hue, no clearcoat
    //   metal  rough 0.14..0.47   metalness 1, coloured specular, env-driven
    //
    // Textures are tiled in METRES (Rig.js emits world-scale UVs), so `repeat` below is
    // 1 / tile-size-in-metres and the same map holds the same density on a head, a torso and a
    // forearm. That is the other half of the pox/quilting fix.
    // =====================================================================================
    const M = (metres) => 1 / metres;

    // ---- SKIN ---------------------------------------------------------------------------
    // No sheen: a sheen lobe on skin is what made every fighter look like a felt doll. The
    // highlight comes from a thin, tight clearcoat instead, and the warmth in the shadow
    // terminator comes from the uSubsurface wrap term in CHAR_BODY.
    const skin = track(new THREE.MeshPhysicalMaterial({
      color: cSkin,
      roughness: 0.85, metalness: 0.0,
      sheen: 0.0,
      // clearcoat is a MIRROR lobe: on a pale skin under a bright sky it is a second env term,
      // and pale skin is precisely where the lamp failure lives. Fade it with skin brightness.
      clearcoat: 0.24 - 0.11 * skinLum, clearcoatRoughness: 0.32,
      specularIntensity: 0.5,
      envMapIntensity: skinEnv,
      dithering: true,
    }));
    applySurface(skin, sSkin, M(0.30), { normalScale: 0.26, aoIntensity: 0.6, useMetalnessMap: false });
    skin.userData.physical = { sheen: 0, clearcoat: skin.clearcoat, anisotropy: 0, iridescence: 0 };

    // ---- CLOTH --------------------------------------------------------------------------
    // The character's PRIMARY and the largest surface on the model. A real sheen lobe (the
    // retroreflective fuzz that says "fabric") over a ~3.5 mm weave normal.
    //
    // sheenColor is the ONLY dangerous knob here: round 1 fed it a colour lerped toward white
    // in LINEAR space and painted whole torsos white at sheen 0.6. `shade()` now walks the sRGB
    // lightness axis and holds saturation, and `sheenTint` below additionally caps lightness at
    // 0.70 and floors saturation at 0.30 — a sheen colour can no longer be white by
    // construction, whatever palette a character file supplies.
    const cloth = track(new THREE.MeshPhysicalMaterial({
      color: cPrimary,
      roughness: 0.95, metalness: 0.0,
      sheen: clothSheen, sheenRoughness: 0.62, sheenColor: sheenTint(cPrimary, 0.52),
      clearcoat: 0.0,
      specularIntensity: 0.22,
      envMapIntensity: clothEnv,
      dithering: true,
    }));
    // The weave has to survive as a shading break on a big flat panel (a cape, a robe front)
    // WITHOUT reading as corduroy in a showcase close-up. At 0.24 m / 30 threads the twill is an
    // 8 mm rib, and on Frost's hood at showcase framing that came out as a ~20 px basketweave
    // maze across her skull. 0.20 m / 34 threads = a 5.9 mm weave, and normalScale drops 0.72 ->
    // 0.50 so it is a texture rather than a relief carving.
    applySurface(cloth, sCloth, M(0.20), { normalScale: 0.50, aoIntensity: 0.9, useMetalnessMap: false });
    cloth.userData.physical = { sheen: clothSheen, clearcoat: 0, anisotropy: 0, iridescence: 0 };

    // ---- ACCENT: gold / bronze trim, pauldron edging, light-armour plate ------------------
    // This is METAL, not painted leather. Gold only reads as gold when it has a coloured
    // specular tail and a low roughness floor, which is precisely what round 1's
    // metalness 0.45 over a rough leather ORM could not give it.
    // envMapIntensity 1.45 -> 1.05 and roughness 0.62 -> 0.52. A metal at env 1.6 under a bright
    // grey sky is a MIRROR OF THE SKY: Titan's bronze pauldron rims and Ember's gold trim both
    // came back as the same pale neutral chrome, because the env term swamped the coloured
    // specular tail that makes bronze bronze. Tighter lobe, less sky, more of the metal's own hue.
    const accent = track(new THREE.MeshStandardMaterial({
      color: cAccent,
      roughness: 0.52, metalness: 1.0,
      envMapIntensity: 1.05,
      dithering: true,
    }));
    applySurface(accent, sMetal, M(0.22), { normalScale: 0.45, aoIntensity: 0.9 });
    accent.metalness = 1.0;

    // ---- METAL: the hardest, brightest surface in the set --------------------------------
    const metal = track(new THREE.MeshStandardMaterial({
      color: cMetal,
      roughness: heavy ? 0.66 : 0.48, metalness: 1.0,
      envMapIntensity: 1.12,
      dithering: true,
    }));
    applySurface(metal, heavy ? sScale : sHammer, heavy ? M(0.55) : M(0.34),
      { normalScale: heavy ? 0.9 : 0.55, aoIntensity: 0.9 });
    metal.metalness = 1.0;

    // ---- HAIR: anisotropic strands -------------------------------------------------------
    const hair = track(new THREE.MeshPhysicalMaterial({
      color: cHair,
      roughness: 1.35, metalness: 0.0,
      anisotropy: 0.8, anisotropyRotation: Math.PI * 0.5,
      sheen: 0.3, sheenRoughness: 0.45, sheenColor: sheenTint(cHair, 0.55),
      clearcoat: 0.3, clearcoatRoughness: 0.28,
      specularIntensity: 0.6,
      envMapIntensity: 0.6,
      dithering: true,
    }));
    hair.map = tclone(sMetal.map, M(0.10));
    hair.normalMap = tclone(sMetal.normalMap, M(0.10));
    hair.roughnessMap = tclone(sMetal.ormMap, M(0.10));
    hair.normalScale.set(0.8, 0.8);
    hair.userData.physical = { sheen: 0.3, clearcoat: 0.3, anisotropy: 0.8, iridescence: 0 };

    // ---- EMISSIVE: glow marks / energy inlays. Dark housing, hot traces. ------------------
    const emissive = track(new THREE.MeshStandardMaterial({
      color: shade(cSecondary, -0.6),
      emissive: vivid(cEmissive, 0.2),
      // 3.4 -> 2.5: at 3.4 an inlay clipped to pure white before bloom even saw it, so every
      // glow mark on the roster was the same white hole regardless of the character's colour.
      // At 2.5 the hue survives the tonemap and the bloom does the "hot" part.
      emissiveIntensity: f.glowMarks === false ? 1.4 : 2.5,
      roughness: 0.8, metalness: 1.0,
      envMapIntensity: 0.7,
      dithering: true,
    }));
    applySurface(emissive, sCircuit, M(0.26), { normalScale: 0.7, useEmissive: true, aoIntensity: 0.7 });

    // ---- EYE: wet, clearcoated, self-lit iris. The one atlas-mapped slot in the rig --------
    const eye = track(new THREE.MeshPhysicalMaterial({
      color: 0xf2f4f8,
      emissive: cEye,
      emissiveIntensity: 2.4,
      roughness: 1.0, metalness: 0.0,
      clearcoat: 1.0, clearcoatRoughness: 0.03,
      specularIntensity: 1.0,
      envMapIntensity: 1.2,
    }));
    applySurface(eye, sIris, 1.0, { normalScale: 0.5, useEmissive: true, useMetalnessMap: false, useAO: false });
    eye.userData.physical = { sheen: 0, clearcoat: 1.0, anisotropy: 0, iridescence: 0 };

    const set = { skin, cloth, accent, metal, hair, emissive, eye };
    for (const k in set) injectCharacter(set[k], inj);
    // subsurface is a SKIN-only trait — it is what stops skin shading like painted plastic.
    // The scatter colour is the skin tone driven deep red, i.e. the blood under it.
    const su = set.skin.userData.uniforms;
    su.uSubsurface.value = skinSub;
    su.uSubColor.value.copy(subsurfaceTint(cSkin));
    // Only the garment carries the value ladder: torso = primary, legs = near-black secondary.
    set.cloth.userData.uniforms.uToneAmt.value = 1.0;
    // the eye should not be washed out by the body rim
    set.eye.userData.uniforms.uRimStrength.value = 0.12;
    set.emissive.userData.uniforms.uRimStrength.value = 0.22;
    set.skin.userData.uniforms.uRimStrength.value = skinRim;
    set.cloth.userData.uniforms.uRimStrength.value = clothRim;

    _charSets.add(set);
    if (!opts.fresh) { _charTemplates.set(design, set); _charDesign.set(set, design); }
    if (_quality !== 'high') this.setQuality(_quality);
    return set;
  },

  /** Set one shared uniform across a whole character set. */
  setCharacterUniform(set, name, value) {
    if (!set) return;
    for (const k in set) {
      const u = set[k]?.userData?.uniforms?.[name];
      if (!u) continue;
      if (u.value && u.value.isColor) u.value.set(value);
      else u.value = value;
    }
  },

  /**
   * Intangibility / respawn shimmer. Materials stay OPAQUE until they actually need to
   * fade, so we never pay for transparent sorting during normal play.
   * @param {object} set
   * @param {number} amount 0 = solid, 1 = maximum ghost. Same polarity as CharacterModel.
   */
  setGhost(set, amount) {
    if (!set) return;
    const ghost = amount > 0.001;
    for (const k in set) {
      const m = set[k];
      const u = m?.userData?.uniforms?.uGhost;
      if (!u) continue;
      u.value = amount;
      if (m.transparent !== ghost) {
        m.transparent = ghost;
        m.depthWrite = !ghost;
        m.needsUpdate = true;
      }
    }
  },

  /** Retint a live character set (character-select previews, palette swaps). */
  retint(set, palette = {}) {
    if (!set) return;
    if (palette.primary) {
      // same floor/ceiling as character() — a select-screen palette swap must not be able to
      // reintroduce the light-sink / lamp failures the clamps exist to prevent.
      set.cloth.color.copy(capAlbedo(floorAlbedo(col(palette.primary, '#c8503a'))));
      set.cloth.sheenColor.copy(sheenTint(set.cloth.color, 0.52));
      const lum = Math.min(1, LUM(set.cloth.color) / 0.45);
      set.cloth.sheen = 0.40 * (1 - 0.35 * lum);
      set.cloth.envMapIntensity = 0.46 * (1 - 0.46 * lum);
      set.cloth.userData.envBase = set.cloth.envMapIntensity;
      set.cloth.userData.physical = { sheen: set.cloth.sheen, clearcoat: 0, anisotropy: 0, iridescence: 0 };
      const ru = set.cloth.userData.uniforms?.uRimStrength;
      if (ru) ru.value = 0.50 * (1 - 0.52 * lum);
    }
    if (palette.skin) {
      const sk = capAlbedo(floorAlbedo(col(palette.skin, '#c98d63'), 0.08), 0.34);
      const sl = Math.min(1, LUM(sk) / 0.34);
      set.skin.userData.uniforms?.uSubColor.value.copy(subsurfaceTint(sk));
      const ss = set.skin.userData.uniforms?.uSubsurface;
      if (ss) ss.value = 0.46 - 0.26 * sl;
      const sr = set.skin.userData.uniforms?.uRimStrength;
      if (sr) sr.value = 0.34 - 0.16 * sl;
      set.skin.envMapIntensity = 0.62 - 0.26 * sl;
      set.skin.userData.envBase = set.skin.envMapIntensity;
      set.skin.clearcoat = 0.24 - 0.11 * sl;
      set.skin.userData.physical = { sheen: 0, clearcoat: set.skin.clearcoat, anisotropy: 0, iridescence: 0 };
    }
    if (palette.secondary) set.emissive.color.copy(shade(col(palette.secondary, '#222'), -0.6));
    if (palette.primary || palette.secondary) {
      const prim = capAlbedo(floorAlbedo(col(palette.primary, '#c8503a')));
      const sec = floorAlbedo(col(palette.secondary, '#2b2320'));
      set.cloth.userData.uniforms?.uToneTint.value.copy(ratio(sec, prim));
    }
    if (palette.accent) set.accent.color.copy(floorAlbedo(col(palette.accent, '#ffd166'), 0.045));
    if (palette.skin) set.skin.color.copy(capAlbedo(floorAlbedo(col(palette.skin, '#c98d63'), 0.08), 0.34));
    if (palette.metal) set.metal.color.copy(floorAlbedo(col(palette.metal, '#9aa2ad'), 0.045));
    if (palette.hair) set.hair.color.copy(floorAlbedo(col(palette.hair, '#2a2320'), 0.038));
    if (palette.emissive) {
      set.emissive.emissive.copy(vivid(col(palette.emissive, '#fff'), 0.2));
      const rim = vivid(col(palette.emissive, '#fff'), 0.25).lerp(_c1.setRGB(0.70, 0.85, 1.0), 0.14);
      const chg = vivid(col(palette.emissive, '#fff'), 0.45);
      for (const k in set) {
        set[k].userData.uniforms?.uRimColor.value.copy(rim);
        set[k].userData.uniforms?.uChargeColor.value.copy(chg);
      }
    }
  },

  /**
   * Move the two-tone garment hem. `y` is a height in metres in the BIND pose (feet at 0);
   * `soft` is the half-width of the blend. `amount` 0 disables the ladder entirely.
   * The rig agent can call this if a silhouette's real hip height differs from the estimate.
   */
  setToneSplit(set, y, soft = 0.09, amount = 1) {
    const u = set?.cloth?.userData?.uniforms;
    if (!u) return;
    u.uToneSplit.value = y;
    u.uToneSoft.value = Math.max(0.005, soft);
    u.uToneAmt.value = amount;
  },

  /** Adjust the fresnel rim of a whole set (the camera/lighting agents may want this). */
  setRim(set, color, strength = 0.6, power = 3.0) {
    if (!set) return;
    for (const k in set) {
      const u = set[k]?.userData?.uniforms;
      if (!u) continue;
      if (color) u.uRimColor.value.set(color);
      u.uRimStrength.value = k === 'eye' ? strength * 0.3 : strength;
      u.uRimPower.value = power;
    }
  },

  /** Change how far a whole set's detail maps tile. */
  setDetailScale(set, scale = 1) {
    if (!set) return;
    for (const k in set) {
      const m = set[k];
      for (const slot of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap']) {
        const t = m[slot];
        if (t) { t.repeat.multiplyScalar(scale); t.needsUpdate = true; }
      }
    }
  },

  /**
   * Free a set created by `character(design, { fresh: true })`. Templates are pooled and
   * normally live until `dispose()`; releasing one just drops it from the pool.
   */
  releaseCharacter(set) {
    if (!set || !_charSets.has(set)) return;
    const d = _charDesign.get(set);
    if (d && _charTemplates.get(d) === set) _charTemplates.delete(d);
    _charDesign.delete(set);
    for (const k in set) {
      const m = set[k];
      const u = m.userData?.uniforms?.uTime;
      if (u) { const i = _clocks.indexOf(u); if (i >= 0) _clocks.splice(i, 1); }
      for (const slot of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap']) {
        m[slot]?.dispose?.();          // clone only — the shared Source stays alive
      }
      m.dispose();
      _allMaterials.delete(m);
    }
    _charSets.delete(set);
  },

  // -------------------------------------------------------------------------------------
  // STAGE
  // -------------------------------------------------------------------------------------

  /**
   * Stage surfaces. Names are STABLE — StageArt.js depends on them:
   *   'stone' 'metalTrim' 'emberVein' 'crystal' 'wood' 'banner' 'glass' 'waterfall' 'moss'
   * These are shared singletons; clone the material if you need a per-object tint.
   * @returns {THREE.Material}
   */
  stage(name) {
    let m = _stageCache.get(name);
    if (m) return m;
    m = buildStage(name);
    _stageCache.set(name, m);
    return m;
  },
  stageNames() { return STAGE_NAMES.slice(); },

  // -------------------------------------------------------------------------------------
  // VFX
  // -------------------------------------------------------------------------------------

  /**
   * VFX materials: 'spark' 'smoke' 'shockwave' 'trail' 'glow' 'ember' 'shard'.
   *
   * `vertexColors` is OFF by default — an InstancedMesh's `instanceColor` already tints
   * per instance without it, and turning it on with no `color` attribute bound would make
   * every particle read black. Pass `{ vertexColors: true }` when you really do supply a
   * per-vertex colour attribute (values above 1 are allowed and will bloom).
   *
   * @param {string} name
   * @param {{points?:boolean, vertexColors?:boolean, size?:number}} [opts]
   *        points:true returns a THREE.PointsMaterial instead of a MeshBasicMaterial.
   */
  fx(name, opts = {}) {
    const key = `${name}|${opts.points ? 'p' : 'm'}|${opts.vertexColors ? 'v' : ''}`;
    let m = _fxCache.get(key);
    if (m) return m;
    m = buildFx(name, opts);
    _fxCache.set(key, m);
    return m;
  },
  fxNames() { return FX_NAMES.slice(); },

  /** Raw VFX sprite texture, for agents that build their own ShaderMaterial. */
  sprite(name) { return Tex.sprite(name); },
  spriteNames() { return Tex.spriteNames(); },

  /**
   * Scale envMapIntensity across every material at once — the lighting agent can use this
   * to balance the procedural IBL without touching individual materials.
   */
  setEnvIntensity(scale = 1) {
    for (const m of _allMaterials) {
      if (m.envMapIntensity === undefined) continue;
      const base = m.userData.envBase ?? (m.userData.envBase = m.envMapIntensity);
      m.envMapIntensity = base * scale;
    }
    return this;
  },

  // -------------------------------------------------------------------------------------

  /** Fetch any cached stage or fx material by name. */
  get(name) {
    if (_stageCache.has(name)) return _stageCache.get(name);
    if (STAGE_NAMES.includes(name)) return this.stage(name);
    const fxKey = `${name}|m`;
    if (_fxCache.has(fxKey)) return _fxCache.get(fxKey);
    if (FX_NAMES.includes(name)) return this.fx(name);
    return null;
  },

  /**
   * Advance every animated uniform. Called once per render frame from View.update().
   * Zero allocation — this runs 60 times a second forever.
   */
  update(dt) {
    _time = (_time + dt) % 3600;     // bounded so sin(uTime * k) never loses precision
    for (let i = 0; i < _clocks.length; i++) _clocks[i].value = _time;
    for (let i = 0; i < _animators.length; i++) _animators[i](dt);
  },

  get elapsed() { return _time; },

  stats() {
    return {
      characterSets: _charSets.size,
      stageMaterials: _stageCache.size,
      fxMaterials: _fxCache.size,
      materials: _allMaterials.size,
      textures: Tex.stats(),
    };
  },

  dispose() {
    for (const set of Array.from(_charSets)) this.releaseCharacter(set);
    for (const m of _stageCache.values()) m.dispose();
    for (const m of _fxCache.values()) m.dispose();
    for (const m of _allMaterials) m.dispose();
    _stageCache.clear(); _fxCache.clear(); _allMaterials.clear(); _charSets.clear();
    _clocks.length = 0; _animators.length = 0;
    Tex.dispose();
    _ready = false;
    _time = 0;
  },
};

// ---------------------------------------------------------------------------------------
// stage material factory
// ---------------------------------------------------------------------------------------

const STAGE_NAMES = ['stone', 'metalTrim', 'emberVein', 'crystal', 'wood', 'banner',
  'glass', 'waterfall', 'moss'];

function buildStage(name) {
  switch (name) {
    // -----------------------------------------------------------------------------------
    case 'stone': {
      const m = track(new THREE.MeshStandardMaterial({
        color: 0x8d95a1, roughness: 1.0, metalness: 0.0,
        envMapIntensity: 0.75, dithering: true,
      }));
      // repeat 1.4 (was 2.5): a platform 30 px tall on screen cannot resolve 2.5 tiles of
      // granite without turning into shimmer.
      applySurface(m, Tex.stone({}), 1.4, { normalScale: 0.85, aoIntensity: 1.0, useMetalnessMap: false });
      return m;
    }

    // -----------------------------------------------------------------------------------
    case 'metalTrim': {
      const m = track(new THREE.MeshStandardMaterial({
        color: 0xd6a961, roughness: 1.0, metalness: 1.0,
        envMapIntensity: 1.15, dithering: true,
      }));
      applySurface(m, Tex.hammeredMetal({}), 1.0, { normalScale: 0.5, aoIntensity: 0.85 });
      return m;
    }

    // -----------------------------------------------------------------------------------
    case 'emberVein': {
      const m = track(new THREE.MeshStandardMaterial({
        color: 0x241a16,
        emissive: 0xff4d10, emissiveIntensity: 3.4,
        roughness: 1.0, metalness: 0.0,
        envMapIntensity: 0.5, dithering: true,
      }));
      applySurface(m, Tex.lava({}), 1.2, { normalScale: 1.0, useEmissive: true, aoIntensity: 1.0, useMetalnessMap: false });
      // slow heat shimmer: creep the emissive map so the veins breathe
      const em = m.emissiveMap;
      if (em) {
        let t = 0;
        _animators.push((dt) => {
          t = (t + dt) % 600;                 // bounded: keeps UV/float precision honest
          em.offset.set(Math.sin(t * 0.11) * 0.012, (t * 0.008) % 1);
          m.emissiveIntensity = 3.4 + Math.sin(t * 1.7) * 0.45 + Math.sin(t * 0.63) * 0.25;
        });
      }
      return m;
    }

    // -----------------------------------------------------------------------------------
    case 'crystal': {
      const m = track(new THREE.MeshPhysicalMaterial({
        color: 0x9fd4ff,
        emissive: 0x2f7fd0, emissiveIntensity: 0.9,
        roughness: 1.0, metalness: 0.0,
        iridescence: 0.55, iridescenceIOR: 1.6, iridescenceThicknessRange: [120, 520],
        ior: 1.72, specularIntensity: 1.0,
        transparent: true, opacity: 0.78, depthWrite: true,
        envMapIntensity: 2.2, dithering: true,
      }));
      applySurface(m, Tex.ice({}), 1.0, { normalScale: 0.85, useEmissive: true, useMetalnessMap: false, aoIntensity: 0.5 });
      m.userData.physical = { sheen: 0, clearcoat: 0, anisotropy: 0, iridescence: 0.55 };
      return m;
    }

    // -----------------------------------------------------------------------------------
    case 'wood': {
      const m = track(new THREE.MeshStandardMaterial({
        color: 0xa9855c, roughness: 1.0, metalness: 0.0,
        envMapIntensity: 0.8, dithering: true,
      }));
      applySurface(m, Tex.wood({}), 1.6, { normalScale: 1.1, aoIntensity: 1.0, useMetalnessMap: false });
      return m;
    }

    // -----------------------------------------------------------------------------------
    case 'banner': {
      const m = track(new THREE.MeshPhysicalMaterial({
        color: 0xa8232c, roughness: 1.0, metalness: 0.0,
        // via sheenTint so a strong sheen can never bleach the banner white (see sheenTint)
        sheen: 0.8, sheenRoughness: 0.65, sheenColor: sheenTint(new THREE.Color(0xffb4a0)),
        side: THREE.DoubleSide,
        envMapIntensity: 0.75, dithering: true,
      }));
      applySurface(m, Tex.fabric({ weave: 'twill' }), 4.0, { normalScale: 1.2, aoIntensity: 1.0, useMetalnessMap: false });
      m.userData.physical = { sheen: 0.8, clearcoat: 0, anisotropy: 0, iridescence: 0 };
      return m;
    }

    // -----------------------------------------------------------------------------------
    case 'glass': {
      const m = track(new THREE.MeshPhysicalMaterial({
        color: 0xcfe6f5, roughness: 0.04, metalness: 0.0,
        ior: 1.5, specularIntensity: 1.0,
        transparent: true, opacity: 0.24, depthWrite: false,
        side: THREE.DoubleSide,
        envMapIntensity: 2.4, dithering: true,
      }));
      m.userData.physical = { sheen: 0, clearcoat: 0, anisotropy: 0, iridescence: 0 };
      return m;
    }

    // -----------------------------------------------------------------------------------
    case 'waterfall': {
      const m = track(new THREE.MeshPhysicalMaterial({
        color: 0x8fc6e8,
        emissive: 0x1d4d70, emissiveIntensity: 0.55,
        roughness: 0.12, metalness: 0.0,
        transparent: true, opacity: 0.7, depthWrite: false,
        side: THREE.DoubleSide,
        ior: 1.33, specularIntensity: 1.0,
        envMapIntensity: 1.8, dithering: true,
      }));
      const ice = Tex.ice({});
      m.map = tclone(ice.map, 1, 2.4);
      m.normalMap = tclone(ice.normalMap, 1.6, 3.2);
      m.normalScale.set(1.3, 1.3);
      // two layers scrolling at different speeds = convincing falling water
      const a = m.map, b = m.normalMap;
      _animators.push((dt) => {
        a.offset.y = (a.offset.y - dt * 0.62) % 1;    // wrapped so the offset never drifts
        b.offset.y = (b.offset.y - dt * 1.05) % 1;    // into float-precision trouble
        b.offset.x = Math.sin(_time * 0.7) * 0.01;
      });
      m.userData.physical = { sheen: 0, clearcoat: 0, anisotropy: 0, iridescence: 0 };
      return m;
    }

    // -----------------------------------------------------------------------------------
    case 'moss': {
      const m = track(new THREE.MeshPhysicalMaterial({
        color: 0x4f7a35, roughness: 1.0, metalness: 0.0,
        sheen: 0.9, sheenRoughness: 0.9, sheenColor: sheenTint(new THREE.Color(0x9dd66a)),
        envMapIntensity: 0.6, dithering: true,
      }));
      applySurface(m, Tex.leather({}), 6.0, { normalScale: 1.5, aoIntensity: 1.0, useMetalnessMap: false });
      m.userData.physical = { sheen: 0.9, clearcoat: 0, anisotropy: 0, iridescence: 0 };
      return m;
    }

    // -----------------------------------------------------------------------------------
    default: {
      // Unknown name: return a neutral, correctly-lit surface rather than throwing.
      const m = track(new THREE.MeshStandardMaterial({
        color: 0x7d838c, roughness: 0.8, metalness: 0.0, dithering: true,
      }));
      applySurface(m, Tex.stone({}), 2.0, { normalScale: 1.0, useMetalnessMap: false });
      return m;
    }
  }
}

// ---------------------------------------------------------------------------------------
// vfx material factory
// ---------------------------------------------------------------------------------------

const FX_NAMES = ['spark', 'smoke', 'shockwave', 'trail', 'glow', 'ember', 'shard'];

const FX_DEF = {
  spark:     { sprite: 'spark', blending: THREE.AdditiveBlending, color: 0xffffff, opacity: 1.0, side: THREE.DoubleSide },
  glow:      { sprite: 'glow', blending: THREE.AdditiveBlending, color: 0xffffff, opacity: 1.0, side: THREE.DoubleSide },
  ember:     { sprite: 'ember', blending: THREE.AdditiveBlending, color: 0xffffff, opacity: 1.0, side: THREE.DoubleSide },
  shockwave: { sprite: 'ring', blending: THREE.AdditiveBlending, color: 0xffffff, opacity: 1.0, side: THREE.DoubleSide },
  trail:     { sprite: 'trail', blending: THREE.AdditiveBlending, color: 0xffffff, opacity: 1.0, side: THREE.DoubleSide },
  smoke:     { sprite: 'smoke', blending: THREE.NormalBlending, color: 0x2b3038, opacity: 0.9, side: THREE.DoubleSide },
  shard:     { sprite: 'shard', blending: THREE.NormalBlending, color: 0xffffff, opacity: 1.0, side: THREE.DoubleSide, alphaTest: 0.42, depthWrite: true },
};

function buildFx(name, opts = {}) {
  const d = FX_DEF[name] || FX_DEF.glow;
  const map = Tex.sprite(d.sprite);
  const common = {
    map,
    color: d.color,
    opacity: d.opacity,
    transparent: true,
    blending: d.blending,
    depthTest: true,
    depthWrite: d.depthWrite ?? false,
    vertexColors: !!opts.vertexColors,
    toneMapped: true,
  };
  if (d.alphaTest) common.alphaTest = d.alphaTest;

  if (opts.points) {
    const m = track(new THREE.PointsMaterial({
      ...common, size: opts.size ?? 0.35, sizeAttenuation: true,
    }));
    return m;
  }
  const m = track(new THREE.MeshBasicMaterial({ ...common, side: d.side }));
  return m;
}

export default Materials;
