// render/CharacterModel.js — assembles a rig + materials + animator into one drawable fighter.
//
// Owns everything between "the sim says this fighter is at x,y in state FALL" and "pixels":
//   * interpolated placement and smooth facing turns
//   * clip playback through anim/Animator.js (with a procedural fallback if it is unavailable)
//   * volume-preserving squash & stretch, lean, breath
//   * verlet secondary motion for hair / cape / scarf
//   * uFlash / uCharge / uGhost material drive
//   * an inverted-hull outline for readability against the stage
//
// Never mutates the fighter. Never allocates in syncFromFighter.

import * as THREE from 'three';
import { buildRig, SLOTS, FACING_YAW } from './Rig.js';
import { vrng } from '../core/Rand.js';

// The animation module is owned by another agent and may not exist yet in a partial checkout.
// A guarded top-level import keeps a half-built game booting instead of throwing at module load.
let Animator = null;
let sharedClips = {};
try {
  const m = await import('../anim/Animator.js');
  Animator = m.Animator || m.default || null;
} catch (e) { Animator = null; }
try {
  const m = await import('../anim/Clips.js');
  sharedClips = m.clips || m.default || {};
} catch (e) { sharedClips = {}; }

const DEG = Math.PI / 180;

/** Bones the procedural lean/breath overlays are allowed to touch. */
const OVERLAY_BONES = ['hips', 'spineLow', 'spineMid', 'chest', 'clavR', 'clavL', 'head'];
const OVERLAY_INDEX = {};
OVERLAY_BONES.forEach((n, i) => { OVERLAY_INDEX[n] = i; });

// ---- scratch (module-level so syncFromFighter never allocates) --------------------------------
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _v4 = new THREE.Vector3();
const _q1 = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _q3 = new THREE.Quaternion();
const _q4 = new THREE.Quaternion();

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

// ---------------------------------------------------------------------------------------------
// material instancing: every fighter needs its own uFlash/uCharge/uGhost, even when two players
// pick the same character. THREE.Material.copy() JSON-clones userData, which destroys uniform
// object references, so the clone is re-bound explicitly here.
// ---------------------------------------------------------------------------------------------

const FLASH_PARS = `
uniform float uFlash;
uniform float uCharge;
uniform float uGhost;
uniform float uTime;
uniform vec3  uFlashColor;
uniform vec3  uChargeColor;
`;

const FLASH_BODY = `
  #ifdef SMASH_FX
  {
    float pulse = 0.62 + 0.38 * sin(uTime * 26.0);
    vec3 chargeAdd = uChargeColor * (uCharge * uCharge) * (0.85 + 1.35 * pulse);
    gl_FragColor.rgb += chargeAdd;
    gl_FragColor.rgb = mix(gl_FragColor.rgb, uFlashColor, clamp(uFlash, 0.0, 1.0));
    gl_FragColor.a *= (1.0 - uGhost * 0.62);
  }
  #endif
`;

function instanceMaterial(src, palette) {
  const mat = src.clone();
  mat.vertexColors = true;
  const u = {
    uFlash: { value: 0 },
    uCharge: { value: 0 },
    uGhost: { value: 0 },
    uTime: { value: 0 },
    uFlashColor: { value: new THREE.Color(0xffffff) },
    uChargeColor: { value: new THREE.Color(palette && palette.emissive ? palette.emissive : '#ffd166') },
  };
  u.ownTime = true;
  mat.userData = mat.userData || {};
  mat.userData.uniforms = u;
  mat.userData.smashFX = true;

  const prev = src.onBeforeCompile;
  mat.onBeforeCompile = function (shader, renderer) {
    if (typeof prev === 'function') { try { prev.call(this, shader, renderer); } catch (e) { /* ignore */ } }
    if (shader.uniforms.uFlash) {
      // render/Materials.js already provides the FX uniforms. Claim only the three that MUST be
      // per-fighter and leave its tuning (uFlashBoost, uRimStrength, colours) shared.
      shader.uniforms.uFlash = u.uFlash;
      shader.uniforms.uCharge = u.uCharge;
      if (shader.uniforms.uGhost) shader.uniforms.uGhost = u.uGhost;
      if (shader.uniforms.uTime) u.ownTime = false;      // Materials.update(dt) drives it
      else shader.uniforms.uTime = u.uTime;
    } else {
      // plain material (Materials.js unavailable): inject the whole effect chain ourselves
      for (const k in u) if (u[k] && u[k].value !== undefined) shader.uniforms[k] = u[k];
      shader.fragmentShader = `#define SMASH_FX\n${FLASH_PARS}\n${shader.fragmentShader}`;
      const anchor = shader.fragmentShader.includes('#include <dithering_fragment>')
        ? '#include <dithering_fragment>'
        : '#include <opaque_fragment>';
      shader.fragmentShader = shader.fragmentShader.replace(anchor, `${anchor}\n${FLASH_BODY}`);
    }
  };
  // Programs are cached globally by this key, so it must distinguish different SOURCE shaders
  // (Materials.js may inject per-design chunks) while still letting two players on the same
  // character share one compiled program.
  const baseKey = typeof src.customProgramCacheKey === 'function' ? src.customProgramCacheKey.bind(src) : null;
  mat.customProgramCacheKey = () => `smashfx|${baseKey ? baseKey() : src.uuid}`;
  mat.needsUpdate = true;
  return mat;
}

// ---------------------------------------------------------------------------------------------
// procedural fallback poser — only used when anim/Animator.js is unavailable. Keeps a fighter
// readable (breathing, walking, airborne) instead of frozen in the bind pose.
// ---------------------------------------------------------------------------------------------

function fallbackPose(bones, clip, phase, t) {
  const set = (name, x, y, z) => {
    const b = bones[name];
    if (!b) return;
    const r = b.userData.restQuat;
    _q1.setFromEuler(_e.set(x * DEG, y * DEG, z * DEG));
    b.quaternion.copy(r).multiply(_q1);
  };
  // Axis reminder (matches Rig.js + Clips.js): limb bones hang along -Y, so
  //   z = swing forward/back,  x = splay out to the side,  y = twist.
  const s = Math.sin(phase * Math.PI * 2);
  const c = Math.cos(phase * Math.PI * 2);
  switch (clip) {
    case 'walk':
    case 'run':
    case 'dash': {
      const amp = clip === 'walk' ? 26 : 44;
      set('thighR', 0, 0, s * amp); set('shinR', 0, 0, -Math.max(0, -s) * amp * 1.2);
      set('thighL', 0, 0, -s * amp); set('shinL', 0, 0, -Math.max(0, s) * amp * 1.2);
      set('footR', 0, 0, Math.max(0, s) * 14); set('footL', 0, 0, Math.max(0, -s) * 14);
      set('upperArmR', 0, 0, -s * amp * 0.55); set('upperArmL', 0, 0, s * amp * 0.55);
      set('forearmR', 0, 0, 22 + Math.max(0, -s) * 20); set('forearmL', 0, 0, 22 + Math.max(0, s) * 20);
      set('spineMid', c * 2.5, 0, clip === 'walk' ? 4 : 12);
      break;
    }
    case 'jumpsquat':
      set('thighR', 0, 0, 34); set('shinR', 0, 0, -62); set('footR', 0, 0, 26);
      set('thighL', 0, 0, 34); set('shinL', 0, 0, -62); set('footL', 0, 0, 26);
      set('spineLow', 0, 0, 16); set('upperArmR', 0, 0, -28); set('upperArmL', 0, 0, -28);
      break;
    case 'jump': case 'doubleJump':
      set('thighR', 0, 0, 46); set('shinR', 0, 0, -74);
      set('thighL', 0, 0, 16); set('shinL', 0, 0, -34);
      set('upperArmR', -34, 0, -46); set('upperArmL', 34, 0, -46);
      set('forearmR', 0, 0, 26); set('forearmL', 0, 0, 26);
      break;
    case 'fall': case 'helpless':
      set('thighR', 0, 0, 18 + s * 6); set('shinR', 0, 0, -30);
      set('thighL', 0, 0, -14 - s * 6); set('shinL', 0, 0, -16);
      set('upperArmR', -30, 0, 26); set('upperArmL', 30, 0, 26);
      set('spineMid', 0, 0, -8);
      break;
    case 'land': case 'landLag':
      set('thighR', 0, 0, 40); set('shinR', 0, 0, -70); set('footR', 0, 0, 30);
      set('thighL', 0, 0, 40); set('shinL', 0, 0, -70); set('footL', 0, 0, 30);
      set('spineLow', 0, 0, 20);
      break;
    case 'crouch': case 'crouchStart':
      set('thighR', -8, 0, 64); set('shinR', 0, 0, -106); set('footR', 0, 0, 42);
      set('thighL', 8, 0, 64); set('shinL', 0, 0, -106); set('footL', 0, 0, 42);
      set('spineLow', 0, 0, 24); set('spineMid', 0, 0, 10);
      break;
    case 'shield': case 'shieldStun':
      set('upperArmR', -14, 0, 54); set('forearmR', 0, 0, 74);
      set('upperArmL', 14, 0, 54); set('forearmL', 0, 0, 74);
      set('thighR', 0, 0, 14); set('shinR', 0, 0, -24);
      set('thighL', 0, 0, 14); set('shinL', 0, 0, -24);
      break;
    case 'hitstun': case 'tumble':
      set('spineMid', s * 10, 0, -20); set('spineLow', 0, 0, -10);
      set('upperArmR', -40, 0, -34); set('upperArmL', 40, 0, -34);
      set('thighR', 0, 0, -22); set('thighL', 0, 0, 12);
      set('head', 0, 0, -16);
      break;
    default: {
      const b = Math.sin(t * 1.9);
      set('spineMid', 0, 0, b * 1.4);
      set('upperArmR', b * -2.0, 0, 0);
      set('upperArmL', b * 2.0, 0, 0);
      set('head', 0, Math.sin(t * 0.7) * 3, -b * 1.1);
      break;
    }
  }
}
const _e = new THREE.Euler();

// ---------------------------------------------------------------------------------------------

export class CharacterModel {
  /**
   * @param {object} charDef  character definition (ARCHITECTURE §3)
   * @param {object} materials  the Materials facade (render/Materials.js) — optional
   * @param {object} [clipTable]  explicit clip table; defaults to anim/Clips.js merged with
   *                              charDef.design.clips
   */
  constructor(charDef, materials, clipTable) {
    this.char = charDef || {};
    this.id = this.char.id || 'char';

    // ---- materials -------------------------------------------------------------------------
    const design = (this.char.design) || {};
    let baseSet = null;
    try { baseSet = materials?.character?.(design) || null; } catch (e) { baseSet = null; }

    this.ownedMaterials = [];
    let matSet = null;
    if (baseSet) {
      matSet = {};
      for (const s of SLOTS) {
        const src = baseSet[s];
        if (src && src.isMaterial) {
          const m = instanceMaterial(src, design.palette);
          this.ownedMaterials.push(m);
          matSet[s] = m;
        }
      }
    }

    // ---- rig -------------------------------------------------------------------------------
    this.rig = buildRig(this.char, matSet);
    this.bones = this.rig.bones;
    this.object3D = new THREE.Group();
    this.object3D.name = `fighter_${this.id}`;
    this.object3D.add(this.rig.root);

    // Any slot Materials.js did not supply came back as a Rig-generated fallback; instance those
    // too so flash / charge / ghost drive every surface of every fighter independently.
    const owned = new Set(this.ownedMaterials);
    const remap = {};
    let remapped = false;
    for (const s of SLOTS) {
      const m = this.rig.materials[s];
      if (owned.has(m)) { remap[s] = m; continue; }
      const inst = instanceMaterial(m, design.palette);
      this.ownedMaterials.push(inst);
      // only free materials the Rig itself created — never one shared by render/Materials.js
      if (m.userData && m.userData.procedural) m.dispose();
      remap[s] = inst;
      remapped = true;
    }
    if (remapped) {
      const arr = SLOTS.map((s) => remap[s]);
      for (const mesh of this.rig.meshes) mesh.material = arr;
      const props = this.rig.props?.meshes || (this.rig.props?.mesh ? [this.rig.props.mesh] : []);
      for (const pm of props) pm.material = arr.slice();
    }
    this.rig.materials = remap;
    this.materials = remap;
    this.uniforms = this.ownedMaterials.map((m) => m.userData.uniforms).filter(Boolean);

    // ---- animator --------------------------------------------------------------------------
    const table = clipTable || { ...sharedClips, ...((this.char.design && this.char.design.clips) || {}) };
    this.clips = table;
    this.animator = null;
    if (Animator) {
      try {
        // secondary:0 — hair/cape/scarf are driven by this module's world-space verlet solver
        // below, which runs after the Animator and would overwrite its spring pass anyway.
        this.animator = new Animator(this.rig, table, { secondary: 0 });
      } catch (e) {
        console.warn('[CharacterModel] Animator failed to construct, using fallback poser:', e);
        this.animator = null;
      }
    }
    this._animBroken = false;
    // The Animator applies fighter.lean itself (ARCHITECTURE §4.4) when handed the fighter, so
    // the local lean overlay stands down unless it is absent or has lean disabled.
    this._animOwnsLean = !!(this.animator && this.animator.weights && this.animator.weights.lean > 0);

    // ---- outline ---------------------------------------------------------------------------
    // World units per metre of view depth. At the 32 deg vertical FOV the CameraRig ships,
    // 1080 px tall, this works out at width_px = k * 1080 / (2 * tan(16 deg)) = k * 1883,
    // i.e. 0.0015 -> ~2.8 px, and it stays 2.8 px in a showcase close-up and in a wide shot.
    // 0.0015 -> 0.00080 (~1.5 px at 1080p). Measured luma walking inward from a fighter's left
    // edge used to read 172, 69, 25, 41, 72: pixels 1-2 were pure ink against a 190-luma sky, so
    // the outline occupied EXACTLY the two-pixel band where the rim light should be separating
    // the fighter from the background, and the rim was landing underneath it. A 1.5 px line reads
    // as a drawn edge; a 3 px line reads as a hole.
    this.outlineWidth = 0.00080;
    // How far the hull is pushed AWAY from the camera, in metres of view depth. This is the fix
    // for the "disassembled mannequin" seams: the rig is a set of overlapping closed shells, so
    // an arm crossing the torso used to ink its own silhouette in black at the shoulder, elbow,
    // hip and knee. Anything with body geometry within 6 cm behind it is an INTERNAL edge, not a
    // silhouette, and pushing the hull back that far lets the depth buffer reject exactly those
    // while leaving every true edge (against sky, stage, another fighter) untouched.
    this.outlineDepthBias = 0.06;
    this.outlineMesh = null;
    this.propOutlines = null;
    this._outlineUniform = null;
    this._outlineOn = false;

    // ---- state -----------------------------------------------------------------------------
    this.yaw = FACING_YAW(1);                       // start facing +X
    this.targetYaw = this.yaw;
    this.turnTime = 5 / 60;                         // seconds for a full 180 turn
    this._turnFrom = this.yaw;
    this._turnDelta = 0;
    this._turnT = 1;
    this.time = 0;
    this.breathPhase = vrng() * Math.PI * 2;        // cosmetic desync between fighters
    const hv = (this.char.design && this.char.design.features) ? this.char.design.features.hover : 0;
    this.hover = clamp(typeof hv === 'number' && Number.isFinite(hv) ? hv : 0, 0, 0.25);
    this._hoverT = 1;
    this.ghost = 0;
    this.flash = 0;
    this.charge = 0;
    this._lastX = 0;
    this._lastY = 0;
    this._hasLast = false;
    this._ovBase = OVERLAY_BONES.map((n) => (this.bones[n]?.userData.restQuat.clone()) || new THREE.Quaternion());
    this._ovWritten = OVERLAY_BONES.map(() => new THREE.Quaternion(NaN, NaN, NaN, NaN));
    this._ov = new Float32Array(OVERLAY_BONES.length * 3);
    this._ovHipY = this.bones.hips ? this.bones.hips.position.y : 0;
    this._ovHipWritten = NaN;
    this._ovHipDY = 0;

    // ---- secondary motion --------------------------------------------------------------------
    this.chains = (this.rig.chains || []).map((c) => ({
      def: c,
      nodes: [
        { p: new THREE.Vector3(), prev: new THREE.Vector3(), rest: new THREE.Vector3() },
        { p: new THREE.Vector3(), prev: new THREE.Vector3(), rest: new THREE.Vector3() },
      ],
      init: false,
    }));
    this._accum = 0;

    this.object3D.updateMatrixWorld(true);
    // On by default: ARCHITECTURE §10 wants fighters to separate from the stage at a glance.
    // One extra draw call per fighter, sharing the body geometry and skeleton. View may disable.
    this.setOutline(true);
  }

  // ------------------------------------------------------------------------------------------
  /**
   * @param {object} f      Fighter (read-only)
   * @param {number} alpha  0..1 interpolation between the previous and current sim frame
   * @param {number} dt     seconds since the last render frame
   */
  syncFromFighter(f, alpha, dt) {
    if (!f) return;
    const a = clamp(alpha === undefined ? 1 : alpha, 0, 1);
    const step = clamp(dt || 0, 0, 0.1);
    this.time += step;

    // ---- placement (interpolated sim position, gameplay plane is z = 0) ---------------------
    const px = (f.prevX !== undefined ? f.prevX + (f.x - f.prevX) * a : f.x);
    const py = (f.prevY !== undefined ? f.prevY + (f.y - f.prevY) * a : f.y);
    const teleported = this._hasLast &&
      (Math.abs(px - this._lastX) > 2.5 || Math.abs(py - this._lastY) > 2.5);
    // design.features.hover: a character who never quite touches the ground. Cosmetic only —
    // the simulation's feet stay on the floor, only the art floats, and only while grounded.
    let hover = 0;
    if (this.hover > 0) {
      const want = (f.grounded === false) ? 0 : 1;
      this._hoverT += (want - this._hoverT) * clamp(step * 8, 0, 1);
      hover = this.hover * this._hoverT * (0.78 + 0.22 * Math.sin(this.time * 1.7));
    }
    this.object3D.position.set(px, py + hover, 0);

    // ---- facing: eased turn over ~5 frames, never a snap -------------------------------------
    // The rig faces +X, so yaw 0 = facing right and -PI = facing left. Turning always sweeps
    // through -PI/2, i.e. the fighter pivots THROUGH the camera rather than away from it.
    const want = FACING_YAW(f.facing);
    if (want !== this.targetYaw) {
      this._turnFrom = this.yaw;
      this._turnDelta = want - this.yaw;
      this._turnT = 0;
      this.targetYaw = want;
    }
    if (this._turnT < 1) {
      this._turnT = Math.min(1, this._turnT + step / this.turnTime);
      const e = this._turnT * this._turnT * (3 - 2 * this._turnT);   // smoothstep
      this.yaw = this._turnFrom + this._turnDelta * e;
      if (this._turnT >= 1) this.yaw = this.targetYaw;
    }
    this.object3D.rotation.y = this.yaw;

    // ---- squash & stretch (volume preserving) ------------------------------------------------
    const sq = clamp(f.squash === undefined ? 1 : f.squash, 0.55, 1.6);
    const inv = 1 / Math.sqrt(sq);
    this.object3D.scale.set(inv, sq, inv);

    // ---- pose --------------------------------------------------------------------------------
    this._applyPose(f, step);
    this._snapshotOverlay();

    // ---- lean (only if the Animator does not claim it) ---------------------------------------
    if (!this._animOwnsLean || this._animBroken) this._applyLean((f.lean || 0) * (f.facing >= 0 ? 1 : -1));

    // ---- idle breath -------------------------------------------------------------------------
    this._applyBreath(f, step);
    this._flushOverlay();

    // ---- material drive ----------------------------------------------------------------------
    this.flash = f.flash || 0;
    this.charge = f.chargeGlow || 0;
    const wantGhost = (f.intangible > 0) ? clamp(0.30 + 0.35 * (0.5 + 0.5 * Math.sin(this.time * 22)), 0, 0.85) : 0;
    this.ghost += (wantGhost - this.ghost) * clamp(step * 18, 0, 1);
    if (this.ghost < 0.004) this.ghost = 0;
    this._pushUniforms();

    // ---- world matrices, then secondary motion on top ----------------------------------------
    this.object3D.updateMatrixWorld(true);
    this._solveChains(step, teleported || !this._hasLast);

    this._lastX = px; this._lastY = py; this._hasLast = true;
  }

  // ------------------------------------------------------------------------------------------
  _applyPose(f, step) {
    const pose = f.pose;
    if (this.animator && !this._animBroken) {
      try {
        // third arg is optional in the Animator contract and supplies lean / facing / velocity
        this.animator.update(pose, step, f);
        return;
      } catch (e) {
        console.warn('[CharacterModel] Animator.update threw, falling back:', e);
        this._animBroken = true;
      }
    }
    // rest pose + procedural fallback
    const bones = this.bones;
    for (const name in bones) {
      const b = bones[name];
      if (b.userData.restQuat) b.quaternion.copy(b.userData.restQuat);
    }
    fallbackPose(bones, pose ? pose.clip : 'idle', pose ? (pose.norm || 0) : 0, this.time);
  }

  /**
   * Capture the Animator's raw output for the bones the procedural overlays touch. Everything
   * additive is then applied as `animatorPose * delta` rather than by repeatedly multiplying the
   * live quaternion — so a bone the Animator never writes can't spin up over time.
   */
  _snapshotOverlay() {
    const base = this._ovBase, written = this._ovWritten;
    for (let i = 0; i < OVERLAY_BONES.length; i++) {
      const b = this.bones[OVERLAY_BONES[i]];
      this._ov[i * 3] = 0; this._ov[i * 3 + 1] = 0; this._ov[i * 3 + 2] = 0;
      if (!b) continue;
      const q = b.quaternion, w = written[i];
      // If the value is bit-identical to what we wrote last frame the Animator never touched
      // this bone, so keep the previous base — otherwise the overlay would compound each frame.
      if (q.x !== w.x || q.y !== w.y || q.z !== w.z || q.w !== w.w) base[i].copy(q);
    }
    const hips = this.bones.hips;
    if (hips && hips.position.y !== this._ovHipWritten) this._ovHipY = hips.position.y;
    this._ovHipDY = 0;
  }

  _flushOverlay() {
    const base = this._ovBase, written = this._ovWritten;
    for (let i = 0; i < OVERLAY_BONES.length; i++) {
      const b = this.bones[OVERLAY_BONES[i]];
      if (!b) continue;
      const x = this._ov[i * 3], y = this._ov[i * 3 + 1], z = this._ov[i * 3 + 2];
      if (x === 0 && y === 0 && z === 0) b.quaternion.copy(base[i]);
      else {
        _q2.setFromEuler(_e.set(x, y, z));
        b.quaternion.copy(base[i]).multiply(_q2);
      }
      written[i].copy(b.quaternion);
    }
    const hips = this.bones.hips;
    if (hips) {
      hips.position.y = this._ovHipY + this._ovHipDY;
      this._ovHipWritten = hips.position.y;
    }
  }

  _addLocal(name, x, y, z) {
    const i = OVERLAY_INDEX[name];
    if (i === undefined) return;
    this._ov[i * 3] += x; this._ov[i * 3 + 1] += y; this._ov[i * 3 + 2] += z;
  }

  _applyLean(lean) {
    const l = clamp(lean, -1, 1);
    // spread the lean over the spine so it reads as a body arc, not a hinge
    this._addLocal('hips', 0, 0, -l * 2.5 * DEG);
    this._addLocal('spineLow', 0, 0, -l * 3.5 * DEG);
    this._addLocal('spineMid', 0, 0, -l * 4.0 * DEG);
    this._addLocal('chest', 0, 0, -l * 3.0 * DEG);
    this._addLocal('head', 0, 0, l * 4.0 * DEG);
  }

  _applyBreath(f, step) {
    this.breathPhase += step * 1.55;
    const grounded = f.grounded !== false;
    const calm = grounded && (f.hitstun | 0) === 0 ? 1 : 0.35;
    const b = Math.sin(this.breathPhase) * calm;
    const b2 = Math.sin(this.breathPhase * 0.5 + 1.1) * calm;
    // z = pitch on the spine, y = twist; clavicles lift on x (mirrored, they point +/-Z)
    this._addLocal('spineMid', 0, 0, -b * 0.9 * DEG);
    this._addLocal('chest', 0, b2 * 0.7 * DEG, -b * 1.3 * DEG);
    this._addLocal('clavR', -b * 1.4 * DEG, 0, 0);
    this._addLocal('clavL', b * 1.4 * DEG, 0, 0);
    this._addLocal('head', 0, b2 * 1.2 * DEG, b * 0.6 * DEG);
    this._ovHipDY = b * this.rig.height * 0.0016 * calm;
  }

  // ------------------------------------------------------------------------------------------
  // secondary motion: world-space verlet with distance constraints, a spring back to the
  // animated rest pose, and an angular clamp. Anchors move with the body, so lag comes for free.
  // ------------------------------------------------------------------------------------------
  _solveChains(dt, reset) {
    if (!this.chains.length) return;
    // fixed sub-steps keep the solver stable at any frame rate
    this._accum += clamp(dt, 0, 0.05);
    const h = 1 / 60;
    let steps = 0;
    while (this._accum >= h && steps < 4) { this._accum -= h; steps++; }
    if (reset) steps = 0;

    for (let ci = 0; ci < this.chains.length; ci++) {
      const ch = this.chains[ci];
      const def = ch.def;
      const boneA = def.bones[0], boneB = def.bones[1];
      if (!boneA || !boneB) continue;

      // restore the animated rest orientation so the solver always starts from the clip pose
      boneA.quaternion.copy(boneA.userData.restQuat);
      boneB.quaternion.copy(boneB.userData.restQuat);
      boneA.updateMatrixWorld(true);

      const parent = boneA.parent;
      parent.matrixWorld.decompose(_v3, _q1, _v4);      // _q1 = parent world rotation
      boneA.getWorldPosition(_v1);                      // chain origin, world
      const scale = _v4.length() / Math.sqrt(3) || 1;

      // rest targets (where the clip + body pose want the chain to hang)
      const len0 = def.lengths[0] * scale;
      const len1 = def.lengths[1] * scale;
      _q4.copy(_q1).multiply(boneA.userData.restQuat);  // bone A world rotation at rest
      _v2.copy(def.axes[0]).applyQuaternion(_q4).normalize();
      const rest0 = ch.nodes[0].rest.copy(_v1).addScaledVector(_v2, len0);
      _q2.copy(_q4).multiply(boneB.userData.restQuat);  // bone B world rotation at rest
      _v3.copy(def.axes[1]).applyQuaternion(_q2).normalize();
      const rest1 = ch.nodes[1].rest.copy(rest0).addScaledVector(_v3, len1);

      if (!ch.init || reset) {
        ch.nodes[0].p.copy(rest0); ch.nodes[0].prev.copy(rest0);
        ch.nodes[1].p.copy(rest1); ch.nodes[1].prev.copy(rest1);
        ch.init = true;
      }

      const damp = def.damp;
      const grav = def.gravity;
      const stiff = def.stiff;
      for (let s = 0; s < steps; s++) {
        for (let i = 0; i < 2; i++) {
          const n = ch.nodes[i];
          // verlet integrate
          _v2.subVectors(n.p, n.prev).multiplyScalar(damp);
          const vlim = 6 * scale * h * 60;
          if (_v2.lengthSq() > vlim * vlim) _v2.setLength(vlim);
          n.prev.copy(n.p);
          n.p.add(_v2);
          n.p.y += grav * h * h;
          // spring toward the animated rest position
          _v2.subVectors(i === 0 ? rest0 : rest1, n.p).multiplyScalar(stiff);
          n.p.add(_v2);
        }
        // distance constraints (anchor is immovable)
        _v2.subVectors(ch.nodes[0].p, _v1);
        const l0 = _v2.length() || 1e-6;
        ch.nodes[0].p.copy(_v1).addScaledVector(_v2, len0 / l0);
        _v2.subVectors(ch.nodes[1].p, ch.nodes[0].p);
        const l1 = _v2.length() || 1e-6;
        ch.nodes[1].p.copy(ch.nodes[0].p).addScaledVector(_v2, len1 / l1);
      }

      // angular clamp against the rest direction — the safety net against explosions
      this._clampNode(ch.nodes[0], _v1, rest0, len0, def.maxAngle);
      _v2.subVectors(rest1, rest0);
      _v3.copy(ch.nodes[0].p).add(_v2);      // rest1 carried onto the solved node 0
      this._clampNode(ch.nodes[1], ch.nodes[0].p, _v3, len1, def.maxAngle);

      // ---- convert node positions back to bone rotations ------------------------------------
      // bone A
      _v2.subVectors(ch.nodes[0].p, _v1);
      if (_v2.lengthSq() > 1e-10) {
        _v2.normalize();
        _v3.copy(def.axes[0]).applyQuaternion(_q4).normalize();    // rest world axis
        _q3.setFromUnitVectors(_v3, _v2);                          // world-space correction
        boneA.quaternion.copy(_q4).premultiply(_q3);               // = correction * restWorld
        _q2.copy(_q1).invert();
        boneA.quaternion.premultiply(_q2);                         // back into parent-local space
        boneA.updateMatrixWorld(true);
      }
      // bone B
      _v2.subVectors(ch.nodes[1].p, ch.nodes[0].p);
      if (_v2.lengthSq() > 1e-10) {
        _v2.normalize();
        boneA.matrixWorld.decompose(_v4, _q2, _v3);                // _q2 = bone A world rotation
        _q3.copy(_q2).multiply(boneB.userData.restQuat);
        _v3.copy(def.axes[1]).applyQuaternion(_q3).normalize();
        _q3.setFromUnitVectors(_v3, _v2);
        boneB.quaternion.copy(_q2).multiply(boneB.userData.restQuat).premultiply(_q3);
        _q1.copy(_q2).invert();
        boneB.quaternion.premultiply(_q1);
        boneB.updateMatrixWorld(true);
      }
    }
  }

  _clampNode(node, anchor, rest, len, maxAngle) {
    _v4.subVectors(node.p, anchor);
    const l = _v4.length();
    if (l < 1e-8) { node.p.copy(rest); node.prev.copy(rest); return; }
    _v4.multiplyScalar(1 / l);
    const rx = rest.x - anchor.x, ry = rest.y - anchor.y, rz = rest.z - anchor.z;
    const rl = Math.hypot(rx, ry, rz) || 1e-8;
    const dot = clamp((_v4.x * rx + _v4.y * ry + _v4.z * rz) / rl, -1, 1);
    const ang = Math.acos(dot);
    if (!Number.isFinite(ang)) { node.p.copy(rest); node.prev.copy(rest); return; }
    if (ang > maxAngle) {
      // slerp the direction back onto the cone
      _v3.set(rx / rl, ry / rl, rz / rl);
      const t = maxAngle / ang;
      _v4.lerp(_v3, 1 - t).normalize();
      node.p.copy(anchor).addScaledVector(_v4, len);
      node.prev.lerp(node.p, 0.5);
    }
    if (!Number.isFinite(node.p.x) || !Number.isFinite(node.p.y) || !Number.isFinite(node.p.z)) {
      node.p.copy(rest); node.prev.copy(rest);
    }
  }

  // ------------------------------------------------------------------------------------------
  _pushUniforms() {
    const u = this.uniforms;
    for (let i = 0; i < u.length; i++) {
      const x = u[i];
      if (x.uFlash) x.uFlash.value = this.flash;
      if (x.uCharge) x.uCharge.value = this.charge;
      if (x.uGhost) x.uGhost.value = this.ghost;
      if (x.uTime && x.ownTime) x.uTime.value = this.time;
    }
    const transparent = this.ghost > 0.001;
    for (let i = 0; i < this.ownedMaterials.length; i++) {
      const m = this.ownedMaterials[i];
      if (m.transparent !== transparent) {
        m.transparent = transparent;
        m.depthWrite = !transparent;
      }
    }
  }

  // ------------------------------------------------------------------------------------------
  /**
   * Inverted-hull outline.
   *
   * Three things round 1 got wrong, all fixed here:
   *
   *  1. WIDTH IS ANGULAR, NOT WORLD. A constant world-space offset is ~1.5 px at gameplay
   *     distance and ~6 px in a showcase close-up: too thin to read where it matters and a
   *     staircased slab where it doesn't. `uOutline` is now a width per metre of view depth, so
   *     the line holds the same pixel weight at every camera distance and SMAA gets a
   *     consistently thin edge to resolve.
   *  2. IT SEES ONE SHELL. Rig.js hands us an index buffer (`rig.outlineGeometry`) containing
   *     only closed full-size body shells — no bracers, belts, eyelids or chest plates, whose
   *     hulls used to erupt through the limb they wrap and ring every joint in black.
   *  3. PROPS GET IT TOO. A weapon crossing the same limb used to be the only unoutlined thing
   *     on screen; each prop mesh now carries its own hull.
   */
  setOutline(on) {
    const want = !!on;
    if (want === this._outlineOn) return;
    this._outlineOn = want;
    if (want) {
      if (!this.outlineMesh) {
        const body = this.rig.meshes[0];
        if (!body) return;
        const pal = (this.char.design && this.char.design.palette) || {};
        // INK COLOUR. A near-black line is a hole punched in the picture, and it sat in the
        // exact band the rim light needed. The ink is now a DARK version of the lit rim colour
        // (the character's own emissive hue), so the edge reads as the shadow side of the rim
        // instead of a cut-out — chromatic, still ~5x darker than any lit surface, and it lets
        // the rim on the pixel beside it carry the separation.
        const col = new THREE.Color(pal.secondary || '#12151d');
        col.lerp(new THREE.Color(pal.emissive || pal.accent || '#8fd2ff'), 0.45);
        const y = 0.2126 * col.r + 0.7152 * col.g + 0.0722 * col.b;
        col.multiplyScalar(0.040 / Math.max(y, 1e-4));   // fixed dark luminance, hue preserved
        const w = { value: this.outlineWidth };
        this._outlineUniform = w;
        const mat = this._makeOutlineMaterial(col, w);
        const om = new THREE.SkinnedMesh(this.rig.outlineGeometry || body.geometry, mat);
        om.name = `${this.id}_outline`;
        om.castShadow = false;
        om.receiveShadow = false;
        om.renderOrder = -1;
        om.frustumCulled = body.frustumCulled;
        this.object3D.add(om);
        om.bind(this.rig.skeleton, body.bindMatrix.clone());
        this.outlineMesh = om;
        this.outlineMaterial = mat;

        // props / weapons — same treatment so nothing on the fighter is left un-inked
        this.propOutlines = [];
        const props = this.rig.props?.meshes || (this.rig.props?.mesh ? [this.rig.props.mesh] : []);
        for (const pm of props) {
          if (!pm.geometry || !pm.parent) continue;
          const pmat = this._makeOutlineMaterial(col, w);
          const po = new THREE.Mesh(pm.geometry, pmat);
          po.name = `${pm.name || 'prop'}_outline`;
          po.castShadow = false; po.receiveShadow = false;
          po.renderOrder = -1;
          po.position.copy(pm.position);
          po.quaternion.copy(pm.quaternion);
          po.scale.copy(pm.scale);
          pm.parent.add(po);
          this.propOutlines.push({ mesh: po, mat: pmat });
        }
      }
      this.outlineMesh.visible = true;
      for (const p of (this.propOutlines || [])) p.mesh.visible = true;
    } else if (this.outlineMesh) {
      this.outlineMesh.visible = false;
      for (const p of (this.propOutlines || [])) p.mesh.visible = false;
    }
  }

  _makeOutlineMaterial(col, w) {
    const mat = new THREE.MeshBasicMaterial({
      color: col, side: THREE.BackSide, fog: false,
      depthWrite: true, depthTest: true, toneMapped: false,
    });
    const bias = this._outlineBiasUniform || (this._outlineBiasUniform = { value: this.outlineDepthBias });
    mat.userData.uniforms = { uOutline: w, uOutlineBias: bias };
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uOutline = w;
      shader.uniforms.uOutlineBias = bias;
      // Push the hull away from the camera in VIEW space, after skinning and after the standard
      // chunk has run. A true silhouette has nothing behind it for metres, so it survives; an
      // internal seam has the next body shell a few centimetres back, so the depth test kills it.
      shader.vertexShader = shader.vertexShader.replace(
        '#include <project_vertex>',
        [
          '#include <project_vertex>',
          '{',
          '  vec4 _obv = modelViewMatrix * vec4( transformed, 1.0 );',
          '  _obv.z -= uOutlineBias;',
          '  gl_Position = projectionMatrix * _obv;',
          '}',
        ].join('\n'),
      );
      shader.vertexShader = `uniform float uOutline;\nuniform float uOutlineBias;\n${shader.vertexShader}`.replace(
        '#include <begin_vertex>',
        // depth-proportional offset: the pre-skinned bind position is within a few centimetres
        // of the final one, which is far inside the tolerance of a 3 px line.
        // NB: `normal` (the BIND normal), not `objectNormal` — by this point skinnormal_vertex
        // has already skinned objectNormal, and adding a skinned vector to an unskinned position
        // that is about to be skinned again rotates the offset twice. On a bent elbow that is
        // what made the outline wander off the limb and stop halfway down it.
        [
          'float _odepth = max( 0.35, -( modelViewMatrix * vec4( position, 1.0 ) ).z );',
          'vec3 transformed = vec3( position + normal * ( uOutline * _odepth ) );',
        ].join('\n'),
      );
    };
    mat.customProgramCacheKey = () => 'smashoutline';
    return mat;
  }

  /** Outline thickness, expressed as world units per metre of view depth (≈ radians). */
  setOutlineWidth(w) {
    this.outlineWidth = w;
    if (this._outlineUniform) this._outlineUniform.value = w;
  }

  /**
   * How far (metres) the outline hull is pushed away from the camera before the depth test.
   * 0 restores the round-1 behaviour where every internal shell overlap inks a black seam.
   */
  setOutlineDepthBias(m) {
    this.outlineDepthBias = m;
    if (this._outlineBiasUniform) this._outlineBiasUniform.value = m;
  }

  /** 0 = solid, 1 = fully ghosted. Also driven automatically from fighter.intangible. */
  setGhost(a) {
    this.ghost = clamp(a || 0, 0, 1);
    this._pushUniforms();
  }

  /** Snap the secondary motion to rest — call on respawn/teleport if you drive it manually. */
  resetSecondary() {
    for (const ch of this.chains) ch.init = false;
  }

  get visible() { return this.object3D.visible; }
  set visible(v) { this.object3D.visible = v; }

  // ------------------------------------------------------------------------------------------
  dispose() {
    if (this.animator && typeof this.animator.dispose === 'function') {
      try { this.animator.dispose(); } catch (e) { /* ignore */ }
    }
    for (const mesh of this.rig.meshes) {
      mesh.geometry?.dispose();
      mesh.removeFromParent();
    }
    if (this.outlineMesh) {
      this.outlineMesh.removeFromParent();
      this.outlineMaterial?.dispose();
      this.outlineMesh = null;
    }
    for (const p of (this.propOutlines || [])) {
      p.mesh.removeFromParent();
      p.mat.dispose();
    }
    this.propOutlines = null;
    const propMeshes = this.rig.props?.meshes || (this.rig.props?.mesh ? [this.rig.props.mesh] : []);
    for (const pm of propMeshes) {
      // several props may share one geometry (a mirrored pair), so free the geometries once
      pm.parent?.removeFromParent();
      pm.removeFromParent();
    }
    for (const g of (this.rig.props?.geometries || [])) g.dispose();
    for (const m of this.ownedMaterials) m.dispose();
    this.ownedMaterials.length = 0;
    this.uniforms.length = 0;
    this.rig.skeleton?.dispose?.();
    this.object3D.removeFromParent();
    this.object3D.clear();
    this.chains.length = 0;
  }
}

export default CharacterModel;
