// View facade: owns the three.js side and syncs it from the simulation each render frame.
import * as THREE from 'three';
import { Renderer } from '../render/Renderer.js';
import { Lighting } from '../render/Lighting.js';
import { Materials } from '../render/Materials.js';
import { CameraRig } from '../render/CameraRig.js';
import { CharacterModel } from '../render/CharacterModel.js';
import { StageArt } from '../world/StageArt.js';
import { VFX } from '../vfx/HitFX.js';
import { Events } from '../core/Events.js';
import { CFG } from '../core/Config.js';

export class View {
  constructor(container) {
    this.container = container;
    this.renderer = new Renderer(container);
    this.scene = new THREE.Scene();
    this.rig = new CameraRig(this.aspect(), null);
    this.camera = this.rig.camera;
    this.models = new Map();          // fighter.id -> CharacterModel
    this.elapsed = 0;
    this.ready = false;
    this._onResize = () => this.resize();
    window.addEventListener('resize', this._onResize);
  }

  aspect() {
    const r = this.container.getBoundingClientRect();
    return Math.max(0.5, (r.width || window.innerWidth) / (r.height || window.innerHeight));
  }

  async init(stageDef) {
    await Materials.init(this.renderer.three);
    this.lighting = new Lighting(this.scene, this.renderer.three);
    await this.lighting.init();
    this.rig.stage = stageDef;
    this.stageArt = new StageArt(this.scene, stageDef, Materials, this.lighting);
    await this.stageArt.init();
    this.vfx = new VFX(this.scene, Materials, this.camera);
    this.bindJuice();
    this.resize();
    this.ready = true;
  }

  /** camera shake / zoom punch / post pulses driven off sim events */
  bindJuice() {
    Events.on('hit', (e) => {
      const s = Math.min(1, e.kb / 120);
      this.rig.shake(CFG.juice.shakeOnHit * (0.35 + s), e.x, e.y);
      this.rig.punch(CFG.juice.zoomPunch * (0.4 + s));
      this.renderer.postfx?.impact(0.25 + s * 0.75);
      this.lighting?.pulse?.(e.effect, 0.6 + s, e.x, e.y);
    });
    Events.on('ko', (e) => {
      // A KO in a 4-player match is NOT a cutscene — the fight is still going. Only take the
      // camera away for the KO that actually ends the match; otherwise stay on the live action.
      const alive = this._match?.fighters.filter((f) => f.stocks > 0) ?? [];
      const matchEnding = alive.length <= 1;
      this.rig.shake(CFG.juice.shakeOnKO * (matchEnding ? 1 : 0.45));
      this.renderer.postfx?.flash('#ffffff', matchEnding ? 0.85 : 0.5);
      this.lighting?.burst?.(matchEnding ? 1.4 : 0.8, 'ko');
      if (matchEnding) this.rig.koCam(e.fighter);
    });
    Events.on('shieldBreak', () => {
      this.renderer.postfx?.impact(1);
      this.lighting?.burst?.(0.7, 'shield');
    });
    Events.on('parry', (e) => {
      this.renderer.postfx?.flash('#dff3ff', 0.6);
      this.rig.shake(0.35, e.x, e.y);
    });
  }

  addFighter(f) {
    const m = new CharacterModel(f.char, Materials);
    this.scene.add(m.object3D);
    this.models.set(f.id, m);
    // VFX needs the model for afterimages/bone-driven trails, and the fighter for launch streaks
    // (Scenarios forces the match phase directly and never emits matchStart).
    this.vfx?.registerModel?.(f.id, m.object3D);
    this.vfx?.registerFighter?.(f);
    return m;
  }

  clearFighters() {
    for (const [id, m] of this.models) {
      this.vfx?.unregisterModel?.(id);
      this.scene.remove(m.object3D);
      m.dispose?.();
    }
    this.models.clear();
    // don't leak trauma, framing springs, live effects or hit flashes into the next match
    this.rig.reset?.();
    this.vfx?.reset?.();
    this.lighting?.reset?.();
  }

  setQuality(q) {
    this.renderer.setQuality?.(q);
    this.lighting?.setQuality?.(q);
    this.vfx?.setQuality?.(q);
  }

  /** @param alpha 0..1 interpolation between the previous and current sim frame */
  update(dt, alpha, match, timeScale = 1) {
    this._match = match;
    this.elapsed += dt;
    Materials.update?.(dt);
    this.renderer.postfx?.setTimeScale?.(timeScale);
    if (match) {
      for (const f of match.fighters) {
        const m = this.models.get(f.id);
        if (!m) continue;
        m.object3D.visible = f.visible;
        m.syncFromFighter(f, alpha, dt);
      }
      this.rig.update(dt, match.fighters, match.stage);
      this.stageArt.update(dt, this.elapsed, this.camera, match.fighters);
    } else {
      this.rig.update(dt, [], null);
      this.stageArt?.update(dt, this.elapsed, this.camera, []);
    }
    this.lighting.update(dt, this.rig.focusPoint(), match?.fighters || []);
    this.vfx.update(dt, this.elapsed);
  }

  render(dt) { this.renderer.render(this.scene, this.camera, dt); }

  resize() {
    this.renderer.resize();
    this.rig.resize(this.aspect());
  }

  dispose() { window.removeEventListener('resize', this._onResize); }
}

export default View;
