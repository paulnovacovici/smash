// Hitbox / hurtbox resolution. Swept circle vs capsule so fast moves never tunnel.

/** Distance from point p to segment ab. */
function distPointSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const cx = ax + dx * t, cy = ay + dy * t;
  return Math.hypot(px - cx, py - cy);
}

/** Closest distance between segments (capsule cores) — iterative but cheap and stable. */
function distSegSeg(a1x, a1y, a2x, a2y, b1x, b1y, b2x, b2y) {
  let best = Math.min(
    distPointSeg(a1x, a1y, b1x, b1y, b2x, b2y),
    distPointSeg(a2x, a2y, b1x, b1y, b2x, b2y),
    distPointSeg(b1x, b1y, a1x, a1y, a2x, a2y),
    distPointSeg(b2x, b2y, a1x, a1y, a2x, a2y),
  );
  return best;
}

/**
 * @param hb {x,y,px,py,r}  current + previous centre, radius (swept capsule)
 * @param hu {x1,y1,x2,y2,r} hurtbox capsule
 */
export function overlaps(hb, hu) {
  const d = distSegSeg(hb.px, hb.py, hb.x, hb.y, hu.x1, hu.y1, hu.x2, hu.y2);
  return d <= hb.r + hu.r;
}

/** Approximate contact point — used for spark placement. */
export function contactPoint(hb, hu) {
  const mx = (hb.x + (hu.x1 + hu.x2) * 0.5) * 0.5;
  const my = (hb.y + (hu.y1 + hu.y2) * 0.5) * 0.5;
  return { x: mx, y: my };
}

/** Default body hurtbox for a fighter, in world space. */
export function bodyHurtbox(f) {
  const crouch = f.state === 'crouch' || f.state === 'crouchStart' ? 0.42 : 0;
  const r = f.w * 0.5;
  return {
    x1: f.x, y1: f.y + r + 0.02,
    x2: f.x, y2: f.y + f.h - r - crouch,
    r,
  };
}

/**
 * Build world-space hitboxes for a fighter's active move on this frame.
 * @param f fighter (needs x,y,facing,move,moveFrame,prevHitPos)
 * @param move move definition
 * @param frame current active frame (0-based from move start)
 */
export function activeHitboxes(f, move, frame) {
  const out = [];
  if (!move?.hitboxes) return out;
  for (let i = 0; i < move.hitboxes.length; i++) {
    const h = move.hitboxes[i];
    const [s, e] = h.frames;
    if (frame < s || frame > e) continue;
    const ox = (h.x ?? 0) * f.facing;
    const oy = h.y ?? 0;
    const x = f.x + ox, y = f.y + oy;
    // previous position for the sweep
    const prev = f._hbPrev?.[i];
    out.push({
      idx: i, def: h,
      x, y, r: h.r ?? 0.4,
      px: prev ? prev.x : x, py: prev ? prev.y : y,
    });
  }
  return out;
}

/** Store this frame's hitbox centres so next frame can sweep from them. */
export function cacheHitboxes(f, boxes) {
  if (!f._hbPrev) f._hbPrev = [];
  for (const b of boxes) f._hbPrev[b.idx] = { x: b.x, y: b.y };
}
export function clearHitboxCache(f) { f._hbPrev = []; }

/** Clank: opposing hitboxes trade when damage is within 2%. */
export function clanks(dA, dB) { return Math.abs(dA - dB) <= 2; }
