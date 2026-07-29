// Stage collision data (pure sim — no three.js here). Visual dressing lives in src/world/StageArt.js
// and must match these numbers exactly.
import { CFG } from '../core/Config.js';

/**
 * platform: { x1, x2, y, pass:boolean, ledgeL:boolean, ledgeR:boolean }
 *   y is the TOP surface. pass=true => drop-through / jump-through.
 * wall:     { x, y1, y2, side:-1|1 }  side is the outward normal in x.
 */
export class Stage {
  constructor(def) {
    Object.assign(this, def);
  }
  /** Highest platform top at x that is <= fromY (for landing prediction / CPU). */
  groundAt(x, fromY) {
    let best = -Infinity;
    for (const p of this.platforms) {
      if (x < p.x1 || x > p.x2) continue;
      if (p.y <= fromY + 0.001 && p.y > best) best = p.y;
    }
    return best;
  }
  /** Ledge points as {x, y, side}. */
  ledges() {
    const out = [];
    for (const p of this.platforms) {
      if (p.ledgeL) out.push({ x: p.x1, y: p.y, side: -1 });
      if (p.ledgeR) out.push({ x: p.x2, y: p.y, side: 1 });
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// BATTLEFIELD-style layout: one main platform + 3 soft platforms. Proven, balanced.
export const SKYFORGE = new Stage({
  id: 'skyforge',
  name: 'Skyforge',
  platforms: [
    // Only the main platform has grabbable ledges — soft platforms must not be snaggable
    // or fighters catch them while simply falling past.
    { x1: -8.6, x2: 8.6, y: 0, pass: false, ledgeL: true, ledgeR: true },
    { x1: -5.3, x2: -2.1, y: 3.0, pass: true, ledgeL: false, ledgeR: false },
    { x1: 2.1, x2: 5.3, y: 3.0, pass: true, ledgeL: false, ledgeR: false },
    { x1: -1.65, x2: 1.65, y: 5.85, pass: true, ledgeL: false, ledgeR: false },
  ],
  // the main platform's solid body — walls you can hit / wall-jump off
  walls: [
    { x: -8.6, y1: -5.5, y2: 0, side: -1 },
    { x: 8.6, y1: -5.5, y2: 0, side: 1 },
  ],
  bodyBottom: -5.5,
  spawns: [
    { x: -5.2, y: 5.2 }, { x: -1.8, y: 5.2 }, { x: 1.8, y: 5.2 }, { x: 5.2, y: 5.2 },
  ],
  blast: CFG.blastZone,
  // camera framing hints
  // framing hints — must match what render/CameraRig.js actually ships
  camera: { center: { x: 0, y: 2.6 }, minZoom: 9.5, maxZoom: 20.5, pad: 1.95 },
});

export const STAGES = { skyforge: SKYFORGE };
export default SKYFORGE;
