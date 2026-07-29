// Fighter <-> stage collision. Pure sim, deterministic, no three.js.
import { CFG } from '../core/Config.js';

/** Build the static collision cache for a stage (call once). */
export function buildCollision(stage) {
  const boxes = [];   // solid AABBs
  const oneWay = [];  // jump-through tops
  for (const p of stage.platforms) {
    if (p.pass) oneWay.push(p);
    else boxes.push({ x1: p.x1, x2: p.x2, yTop: p.y, yBot: stage.bodyBottom ?? p.y - 6, plat: p });
  }
  return { boxes, oneWay, ledges: stage.ledges(), stage };
}

const EPS = 1e-4;
const GROUND_SNAP = 0.05;   // how far below the feet still counts as standing on a surface

/**
 * Integrate + resolve. Mutates `f`.
 * Fighter contract: { x, y, vx, vy, w, h, grounded, plat, dropThrough, ignorePlats }
 * Returns { landed:boolean, landVy:number, hitWall:0|-1|1, hitCeiling:boolean }
 */
export function moveAndCollide(f, col, dt) {
  const res = { landed: false, landVy: 0, hitWall: 0, hitCeiling: false };
  const px = f.x, py = f.y;
  const hw = f.w * 0.5;

  f.x += f.vx * dt;
  f.y += f.vy * dt;

  const wasGrounded = f.grounded;
  f.grounded = false;
  f.plat = null;

  // ---- solid boxes: full AABB resolution ----
  for (const b of col.boxes) {
    if (f.x + hw <= b.x1 + EPS || f.x - hw >= b.x2 - EPS) continue;
    if (f.y >= b.yTop - EPS || f.y + f.h <= b.yBot + EPS) continue;

    // choose the axis of least penetration, biased to landing
    const fromAbove = py >= b.yTop - EPS && f.vy <= 0;
    const fromBelow = py + f.h <= b.yTop + EPS && f.vy > 0 && f.y + f.h > b.yBot;
    const prevRight = px - hw >= b.x2 - EPS;
    const prevLeft = px + hw <= b.x1 + EPS;

    if (fromAbove) {
      f.y = b.yTop;
      res.landed = !wasGrounded;
      res.landVy = f.vy;
      f.vy = 0;
      f.grounded = true;
      f.plat = b.plat;
    } else if (prevRight) {
      f.x = b.x2 + hw; if (f.vx < 0) f.vx = 0; res.hitWall = -1;
    } else if (prevLeft) {
      f.x = b.x1 - hw; if (f.vx > 0) f.vx = 0; res.hitWall = 1;
    } else if (fromBelow) {
      f.y = b.yBot - f.h; if (f.vy > 0) f.vy = 0; res.hitCeiling = true;
    }
  }

  // ---- one-way platforms ----
  if (!f.grounded && f.vy <= 0 && f.dropThrough <= 0) {
    for (const p of col.oneWay) {
      if (f.x + hw <= p.x1 + EPS || f.x - hw >= p.x2 - EPS) continue;
      if (py >= p.y - EPS && f.y < p.y - EPS) {
        f.y = p.y;
        res.landed = !wasGrounded;
        res.landVy = f.vy;
        f.vy = 0;
        f.grounded = true;
        f.plat = p;
        break;
      }
    }
  }
  // ---- ground probe ----
  // AABB tests only fire on penetration, so a fighter resting exactly on a surface would
  // flicker between grounded and airborne every frame. Probe a small skin below the feet.
  if (!f.grounded && f.vy <= 0) {
    const probe = (top, plat, pass) => {
      if (f.y < top - GROUND_SNAP || f.y > top + GROUND_SNAP) return false;
      if (pass && f.dropThrough > 0) return false;
      if (!res.landed && !wasGrounded) { res.landed = true; res.landVy = f.vy; }
      f.y = top; f.vy = 0; f.grounded = true; f.plat = plat;
      return true;
    };
    for (const b of col.boxes) {
      if (f.x + hw <= b.x1 || f.x - hw >= b.x2) continue;
      if (probe(b.yTop, b.plat, false)) break;
    }
    if (!f.grounded) {
      for (const p of col.oneWay) {
        if (f.x + hw <= p.x1 || f.x - hw >= p.x2) continue;
        if (probe(p.y, p, true)) break;
      }
    }
  }

  if (f.dropThrough > 0) f.dropThrough--;

  return res;
}

/** Ledge the fighter can snap to right now, or null. */
export function findLedge(f, col, { requireAirborne = true } = {}) {
  if (requireAirborne && f.grounded) return null;
  if (f.ledgeCooldown > 0) return null;
  if (f.vy > 2.2) return null;
  for (const L of col.ledges) {
    // must be on the outer side of the ledge
    const dx = (f.x - L.x) * L.side;
    if (dx < -0.35 || dx > 1.25) continue;
    const dy = f.y + f.h * 0.82 - L.y;   // hands height vs ledge
    if (dy < -1.35 || dy > 0.28) continue;
    return L;
  }
  return null;
}

/** True when the fighter is completely outside the blast zone. */
export function outOfBounds(f, blast) {
  return f.x < blast.left || f.x > blast.right || f.y > blast.top || f.y + f.h < blast.bottom;
}

export function blastSide(f, blast) {
  if (f.x < blast.left) return 'left';
  if (f.x > blast.right) return 'right';
  if (f.y > blast.top) return 'top';
  return 'bottom';
}

/** Simple horizontal friction step. */
export function applyFriction(v, amount, dt) {
  const d = amount * dt;
  if (Math.abs(v) <= d) return 0;
  return v - Math.sign(v) * d;
}
