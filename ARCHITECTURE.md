# SMASH — Architecture & Module Contracts

**Read this fully before writing code. Every interface here is a hard contract.**
A dozen agents build in parallel; the only thing keeping it coherent is this file.

---

## 0. Ground rules

- **Vanilla ES modules + `three@0.185`.** No React, no bundler magic, no CDN, no new npm deps
  without saying so in your report. `import * as THREE from 'three'`.
- **No network fetches. No external assets.** Every texture, mesh, sound and font is generated
  procedurally in code. This is deliberate: the game must run offline from a clean checkout.
- **Sim / view split is absolute.**
  - `src/core`, `src/physics`, `src/game` = SIMULATION. No `three`, no DOM, no `Math.random`
    (use `rng()` from `core/Rand.js`), no `performance.now()`.
  - `src/render`, `src/vfx`, `src/world`, `src/anim`, `src/ui`, `src/audio` = VIEW. Read sim
    state, never mutate it. Cosmetic randomness uses `vrng()`.
- **Fixed 60 Hz sim** (`DT = 1/60`), decoupled render with interpolation `alpha`.
  All move data is in 60fps frames.
- **Units:** 1 unit ≈ 1 metre. Fighter ≈ 1.68u tall. Main platform spans x ∈ [-8.6, 8.6], top at y = 0.
  Gameplay happens on the **z = 0 plane**; art may extend in ±z.
- **Coordinates:** +X right, +Y up, +Z toward camera. A fighter's origin is **between the feet**,
  so the body occupies `y .. y + h`.
- **Own only your files.** Never edit a file another agent owns (table in §9). If you need a
  change in someone else's file, say so in your report instead.
- **Performance target: locked 60 fps at 1920×1080 with 4 fighters + full VFX** on Apple Silicon
  integrated GPU. Budget ~9 ms CPU, ~9 ms GPU. Instancing over draw calls; no per-frame allocation
  in hot paths (pool everything).

---

## 1. Directory map

```
src/
  main.js              bootstrap + fixed-timestep loop + window.SMASH debug API   [INTEGRATION]
  core/
    Config.js          all tunables                                              [INTEGRATION]
    Rand.js            deterministic PRNG                                        [INTEGRATION]
    Events.js          sim -> view event bus (catalogue in the file)             [INTEGRATION]
    Input.js           gamepad + keyboard                                        [INTEGRATION]
  physics/
    Physics.js         fighter <-> stage collision                               [INTEGRATION]
    Hit.js             hitbox / hurtbox maths                                    [INTEGRATION]
  game/
    Fighter.js         the 60Hz fighter state machine                            [INTEGRATION]
    Knockback.js       knockback / hitstun / shield maths                        [INTEGRATION]
    Stage.js           stage collision data                                      [INTEGRATION]
    Match.js           stocks, KOs, results                                      [INTEGRATION]
    Projectile.js      projectile sim                                            [INTEGRATION]
    CPU.js             AI controller                                             [agent: cpu]
    characters/
      index.js         registry                                                  [INTEGRATION]
      ember.js  frost.js  bolt.js  titan.js                                      [agents: char-*]
  anim/
    Clips.js           the shared animation library                              [agent: anim]
    Animator.js        clip sampling + cross-fade                                [agent: anim]
  render/
    Renderer.js        WebGLRenderer setup + quality tiers                       [agent: renderer]
    PostFX.js          bloom / SSAO / DOF / grade / AA chain                     [agent: renderer]
    Lighting.js        key/fill/rim + procedural IBL                             [agent: lighting]
    Materials.js       procedural PBR material library                           [agent: materials]
    Textures.js        procedural texture generators                             [agent: materials]
    Rig.js             skeleton + auto-skinned mesh builder                      [agent: rig]
    CharacterModel.js  per-character mesh assembly                               [agent: rig]
    CameraRig.js       dynamic multi-target camera                               [agent: camera]
  world/
    StageArt.js        stage visuals, sky, parallax, set dressing                [agent: stage]
  vfx/
    Particles.js       pooled GPU particle system                                [agent: vfx]
    HitFX.js           hitsparks, shockwaves, KO burst, screen effects           [agent: vfx]
    Trails.js          swing trails / afterimages                                [agent: vfx]
  audio/
    Audio.js           procedural WebAudio SFX + adaptive music                   [agent: audio]
  ui/
    HUD.js             damage %, stocks, port tags                               [agent: ui]
    Menus.js           title / character select / results                        [agent: ui]
  view/
    View.js            facade wiring all view modules                            [INTEGRATION]
```

---

## 2. The fighter VIEW CONTRACT

`Fighter` instances expose these **read-only** fields for the view layer:

```
id, port, charId, char           identity
x, y                             sim position this frame (feet origin)
prevX, prevY                     previous sim frame — INTERPOLATE: px = prevX + (x-prevX)*alpha
vx, vy                           velocity, u/s
facing                           +1 right, -1 left
state                            one of game/Fighter.js `S` enum values
stateFrame                       frames in current state
grounded                         bool
damage                           0..999
stocks                           remaining
pose                             { clip, frame, norm, speed, loop }   <- drive the Animator
locoPhase                        0..1 locomotion phase (already advanced by the sim)
squash                           ~0.78 .. 1.18, springs back to 1  (scale y by this, x by 1/sqrt)
lean                             -1..1 body lean from acceleration
flash                            0..1 white hit flash, decays
chargeGlow                       0..1 smash charge
shielding, shieldScale           shield bubble
shieldX, shieldY                 shield tilt offset
hitlag, hitstun, invuln          frame counters
intangible                       >0 means render translucent/ghosted
visible                          false while dead/KO'd
comboCount                       for combo meter
```

`pose.clip` names come from §4. If a clip is missing, the Animator must fall back to `'idle'`
without throwing — a missing clip is a visual bug, never a crash.

---

## 3. Character definition schema

`src/game/characters/<id>.js` default-exports:

```js
export default {
  id: 'ember', name: 'Ember', title: 'The Kindled', archetype: 'rushdown',
  // ---- balance ----
  stats: {                  // any omitted key falls back to CFG.fighter
    width: 0.60, height: 1.66, weight: 92,
    gravity: 44, maxFall: 17.5, fastFallMul: 1.55,
    walkSpeed: 4.9, dashSpeed: 9.8, runSpeed: 8.9, airSpeed: 6.0, airAccel: 30,
    airFriction: 1.2, groundFriction: 26,
    jumpVel: 15.6, shortHopMul: 0.62, doubleJumpVel: 14.4, jumps: 2,
    dashFrames: 12, jumpsquat: 3, landLag: 3,
  },
  // ---- art direction (consumed by render/CharacterModel.js) ----
  design: {
    silhouette: 'lean',                 // 'lean' | 'bulk' | 'tall' | 'small'
    palette: { primary:'#ff5a2b', secondary:'#2b1a12', accent:'#ffd166', skin:'#c98d63',
               emissive:'#ff9b3d', metal:'#8d6a4a' },
    proportions: { headScale:1.0, armLen:1.0, legLen:1.0, shoulderW:1.0, torsoDepth:1.0 },
    features: { hair:'spiked', cape:false, scarf:true, armor:'light', horns:false, glowMarks:true },
    weapon: null | { kind:'gauntlet'|'blade'|'staff'|'hammer', bone:'handR', ... },
    trailColor: '#ff8a3d',
    voice: { pitch: 1.0, timbre: 'bright' },   // consumed by audio/Audio.js
  },
  // ---- moveset ----
  moves: { /* see §3.1 — jab1, ftilt, utilt, dtilt, fsmash, usmash, dsmash, dashAttack,
              nair, fair, bair, uair, dair, nspecial, sspecial, uspecial, dspecial,
              grab, dashGrab, fthrow, bthrow, uthrow, dthrow, ledgeAttack, getupAttack */ },
};
```

### 3.1 Move schema

```js
{
  name: 'Cinder Uppercut',
  anim: 'usmash',            // clip name (see §4); defaults to the move key
  total: 44,                 // total frames, INCLUDING recovery
  iasa: 38,                  // interruptible-as-soon-as frame (optional)
  aerial: true,              // aerial-only (cancels if grounded)
  grounded: true,            // ground-only
  special: true,             // routes to state SPECIAL
  helpless: true,            // enter helpless after an aerial recovery move
  landingLag: 12,            // aerials only
  autoCancel: [3, 40],       // frames <= a[0] or >= a[1] land with minimum lag
  charge: { maxFrames: 60, damageMul: 1.38 },       // smash attacks only
  cancel: { into:'jab2', from:6, to:22, requiresHit:false },
  momentum: [ {frame:6, vx:5.2, vy:0, mode:'set', airborne:false} ],   // vx is facing-relative
  gravityOff: [4, 22], gravityMul: 0.6,
  invuln: [4, 9],
  armor: { frames:[6,20], threshold: 8 },
  driftMul: 0.7, frictionMul: 1, slide: false,
  arc: { from: -30, to: 120, radius: 1.1 },          // hint for swing trails
  hitboxes: [{
    frames: [12, 15],        // inclusive, relative to move start (post-charge)
    x: 0.85, y: 1.05,        // offset from fighter origin; x is facing-relative
    r: 0.46,                 // radius
    damage: 14, angle: 88,   // angle in degrees, 361 = Sakurai angle
    bkb: 32, kbg: 96,        // base knockback, knockback growth
    effect: 'fire',          // 'blunt'|'slash'|'fire'|'ice'|'electric'|'wind'|'dark'|'holy'
    shieldDmg: 1.0,          // multiplier on shield damage
    autoDir: true,           // launch away from the attacker (false = always facing dir)
    sfx: 'heavy',            // 'light'|'mid'|'heavy'|'slash'|'burn'|'zap'|'freeze'
    id: 'main',              // group id — same id never hits the same victim twice
  }],
  projectiles: [{ frame: 18, make(f) { return { /* see §3.2 */ }; } }],
  onStart(f) {}, onFrame(f, frame, world) {},
}
```

### 3.2 Projectile schema

```js
{ x, y, vx, vy, gravity: 0, life: 90, r: 0.28, owner: fighter,
  damage: 7, angle: 361, bkb: 18, kbg: 62, effect: 'fire', kind: 'fireball',
  reflectable: true, destroyOnHit: true, hitsShield: true,
  onStep(p, world) {}, }
```
`kind` selects the visual in `vfx/` — coordinate names with the vfx agent via your report.

### 3.3 Balance envelope (all four characters must obey)

- Jab 1 startup **2–4 f**, damage 2–3.
- Tilts startup **5–9 f**, damage 6–11, kill at 140%+ near the ledge at the earliest.
- Smashes startup **10–20 f**, uncharged damage 14–20, kill **90–130 %** centre-stage uncharged.
- Aerials startup **3–12 f**, damage 7–15. Exactly one aerial per character may spike (`angle` 270–290).
- Specials: one projectile/zoning, one burst/approach, one recovery (`uspecial`, must recover from
  ≈4u below the ledge at 6u out), one defensive/utility.
- Grab startup **6–8 f**, throws 5–11 damage; one throw per character kills at ≥150 %.
- No move may be safe on shield **and** kill **and** start ≤6 f. Every character needs a losing matchup axis.
- Total frame advantage on shield must be negative for every non-projectile move except one designated
  poke per character (max −2).

---

## 4. Animation contract  [agent: anim owns Clips.js/Animator.js]

### 4.1 Bone names (exact strings, all rigs must provide all of them)

```
root  hips  spineLow  spineMid  chest  neck  head
clavL upperArmL forearmL handL
clavR upperArmR forearmR handR
thighL shinL footL
thighR shinR footR
```
Optional, may be absent: `propL propR hairA hairB capeA capeB scarfA scarfB tail`.
`root` is at the feet, `hips` at ≈0.52 × height. **Rest pose is a relaxed A-pose facing +X.**

**Facing convention (as shipped):** forward is +X and the model's yaw is `0` facing right,
`-PI` facing left — *not* ±90°. Anything positioning objects relative to a fighter's model
rotation must use `FACING_YAW(facing)` exported from `render/Rig.js` rather than assuming an
angle. Bone rest local rotations are identity, so bone local axes equal model axes.

### 4.2 Clip format

```js
export const clips = {
  idle: {
    frames: 96, loop: true,
    tracks: {
      hips:      { pos: [[0,0,0,0],[48,0,0.035,0],[96,0,0,0]], rot: [[0,0,0,0],[48,2,0,0],[96,0,0,0]] },
      upperArmR: { rot: [[0,0,0,-64],[48,0,0,-58],[96,0,0,-64]] },
    },
  },
};
```
- Keys are `[frame, x, y, z]`. `rot` is **Euler XYZ in degrees**, `pos` in **units, local to the parent**.
- Interpolation is smoothstep by default; a track may set `lerp:'linear'` or `lerp:'step'`.
- `loop:true` clips are sampled by `pose.norm` (0..1); `loop:false` clips by `pose.frame`.
- Missing bone track ⇒ that bone holds its rest pose (or the blended-out previous clip).

### 4.3 Required clips

`idle walk run dash brake turn crouch jumpsquat jump doubleJump fall land shield shieldBreak
roll spotdodge airdodge helpless hitstun tumble knockdown getup ledgeHang grabbed grabHold
taunt victory` — plus one per move id in §3 (`jab1 jab2 jab3 ftilt utilt dtilt fsmash usmash
dsmash dashAttack nair fair bair uair dair nspecial sspecial uspecial dspecial grab fthrow
bthrow uthrow dthrow ledgeAttack`) and a `<smash>Charge` variant for the three smashes.

Characters may override or add clips via `design.clips` — the Animator merges
`{...sharedClips, ...charClips}`.

### 4.4 Animator API

```js
import { Animator } from '../anim/Animator.js';
const anim = new Animator(rig, clipTable);   // rig from Rig.js (§5)
anim.update(fighter.pose, dtSeconds);        // handles cross-fade (default 4 frames)
```
Also required: `anim.additive('flinch', weight)` for hit reactions, and procedural
overlays — the Animator must apply `fighter.lean` (spine yaw/roll) and `fighter.squash`
after clip sampling so every animation inherits the juice.

---

## 5. Rig / model contract  [agent: rig]

```js
import { buildRig } from './Rig.js';
const rig = buildRig(charDef);
// -> { root: THREE.Group, bones: Record<string, THREE.Bone>, skeleton, meshes: THREE.SkinnedMesh[] }
```
- Real `THREE.SkinnedMesh` with **auto-generated skin weights** (bone-capsule distance falloff,
  max 4 influences, normalised). No parented-primitive puppets — deformation must be smooth.
- Geometry is generated procedurally from `design.silhouette` + `proportions` + `features`
  (lofted limbs/torso, subdivided, smooth normals, proper UVs for the material library).
- **Silhouette is the top priority**: each of the four must be identifiable as a 30 px black
  shape. Distinct heights, shoulder widths, head shapes, and one strong readable feature each.

```js
import { CharacterModel } from './CharacterModel.js';
const model = new CharacterModel(charDef, materials, clipTable);
model.object3D                     // THREE.Group, add to scene
model.syncFromFighter(fighter, alpha, dtSeconds)   // position/facing/pose/squash/flash/charge
model.setOutline(bool) / model.setGhost(0..1)      // intangible + respawn shimmer
model.dispose()
```
`syncFromFighter` must apply: interpolated position, facing (yaw ±90° from +X, smoothly turned),
`squash`, `lean`, `flash` (material uniform), `chargeGlow` (emissive pulse), `intangible` (opacity).

---

## 6. View facade  [INTEGRATION owns view/View.js]

Your module is constructed and driven like this — match these signatures exactly:

```js
// render/Renderer.js
export class Renderer {
  constructor(container: HTMLElement)
  readonly three: THREE.WebGLRenderer
  readonly size: {w:number,h:number,dpr:number}
  resize()
  setQuality(q: 'low'|'med'|'high'|'ultra')
  render(scene: THREE.Scene, camera: THREE.Camera, dt: number)   // routes through PostFX
  readonly postfx: PostFX
}
// render/PostFX.js
export class PostFX {
  constructor(renderer: THREE.WebGLRenderer, scene, camera)
  resize(w, h, dpr)
  render(dt)
  setQuality(q)
  // juice hooks driven by the game:
  impact(amount01)          // chromatic aberration + radial blur pulse
  flash(color, amount01)
  setTimeScale(s)           // affects motion blur strength only
  setVignette(a) / setGrade(name)
}

// render/Lighting.js
export class Lighting {
  constructor(scene: THREE.Scene, renderer: THREE.WebGLRenderer)
  async init()
  update(dt, focus: {x,y,z}, fighters)
  readonly envMap: THREE.Texture
  pulse(color, intensity, x, y)     // rim flash on big hits
}

// render/Materials.js
export const Materials = {
  async init(renderer),
  character(design): { skin, cloth, accent, metal, hair, emissive, eye },
  stage(name): THREE.Material,
  fx(name): THREE.Material,
  get(name): THREE.Material,
  update(dt),                 // animated uniforms
};

// render/CameraRig.js
export class CameraRig {
  constructor(aspect: number, stageDef)
  readonly camera: THREE.PerspectiveCamera
  update(dt, fighters, stage)      // frames all live fighters, smooth zoom + follow
  resize(aspect)
  shake(amount, x?, y?)            // 0..2
  punch(zoom01, durationMs?)       // hit zoom-in
  koCam(fighter)                   // dramatic KO push-in
  focusPoint(): {x,y,z}
}

// world/StageArt.js
export class StageArt {
  constructor(scene, stageDef, materials, lighting)
  async init()
  update(dt, elapsed, camera, fighters)
  readonly collisionDebug: THREE.Object3D   // toggled by window.SMASH.debug
}

// vfx/HitFX.js  (subscribes to core/Events itself)
export class VFX {
  constructor(scene, materials, camera)
  update(dt, elapsed)
  reset()
}

// audio/Audio.js (subscribes to core/Events itself)
export class AudioEngine {
  constructor()
  async init()             // must be called from a user gesture; safe to call twice
  update(dt, gameState)    // adaptive music intensity from state
  setMusic(name)
  muted: boolean
}

// ui/HUD.js
export class HUD {
  constructor(root: HTMLElement)   // root is #ui-root, pointer-events:none
  mount(fighters)
  update(fighters, match, dt)
  unmount()
}
// ui/Menus.js
export class Menus {
  constructor(root, { characters, input, onStart(selection), onQuit })
  show(screen: 'title'|'select'|'results', data?)
  hide()
  update(dt, input)                // drives selection with gamepads
}
```

---

## 7. Events

`core/Events.js` documents the full catalogue in its trailer comment. VFX/audio/camera/UI
subscribe there. **The sim never depends on a listener existing.**

---

## 8. `window.SMASH` — the debug/screenshot API  [INTEGRATION owns it]

`tools/shot.mjs` drives this. Do not break it; add to it if you need a capture your work requires.

```js
window.SMASH = {
  ready: Promise<void>,
  scenario(name, opts) -> Promise<void>,
  frame(n), pause(), play(),
  stats() -> { fps, drawCalls, triangles, programs, ms },
  debug: { hitboxes:false, collision:false, bones:false },
  game, view,                        // escape hatches
};
```
Scenarios: `title`, `select`, `match_idle`, `match_action`, `match_clash`, `ko`, `results`,
`showcase_<charId>`, `stage_wide`, `stage_closeup`, `vfx_<effect>`.

Take a shot with:
```
npm run dev &                 # or reuse the running server
node tools/shot.mjs --scenario match_action --out shots/x.png --w 1920 --h 1080
```

---

## 9. File ownership

Never write to a file you don't own. Report cross-cutting needs instead.

| agent | owns |
|---|---|
| renderer | `src/render/Renderer.js`, `src/render/PostFX.js` |
| lighting | `src/render/Lighting.js` |
| materials | `src/render/Materials.js`, `src/render/Textures.js` |
| rig | `src/render/Rig.js`, `src/render/CharacterModel.js` |
| anim | `src/anim/Clips.js`, `src/anim/Animator.js` |
| camera | `src/render/CameraRig.js` |
| stage | `src/world/StageArt.js` |
| vfx | `src/vfx/*` |
| audio | `src/audio/Audio.js` |
| ui | `src/ui/HUD.js`, `src/ui/Menus.js` |
| cpu | `src/game/CPU.js` |
| char-ember / frost / bolt / titan | `src/game/characters/<id>.js` |
| INTEGRATION | everything else |

---

## 10. The quality bar

The target is **Super Smash Bros. Ultimate**, side by side, on a 1080p screenshot. A harsh critic
will compare blind. Concretely that means:

- **Readability first.** Fighters must pop off the background at a glance: rim light, outline,
  value separation, background desaturated and darker than the characters.
- **Lighting sells everything.** ACES filmic tonemapping, physically-plausible PBR, soft shadows,
  a strong warm key + cool fill + hot rim, and real bounce. Never flat ambient.
- **Silhouette, contrast, motion.** Squash/stretch on every action, anticipation frames, smears
  on fast swings, impact frames that hold.
- **Impact.** Every hit: hitstop, a spark burst matched to the damage element, a radial shockwave,
  screen shake scaled to knockback, a camera zoom punch, and a distinct sound.
- **No programmer art.** No untextured lambert, no default cubes, no `0x00ff00`, no visible
  z-fighting, no aliased edges, no banding in gradients.
