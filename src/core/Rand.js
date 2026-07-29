// Deterministic PRNG (mulberry32). The simulation must use `rng` only; view/VFX may use `vrng`.
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let simSeed = 0x1a2b3c4d;
let _sim = mulberry32(simSeed);
let _view = mulberry32(0xc0ffee);

/** Deterministic sim RNG in [0,1). */
export function rng() { return _sim(); }
/** Cosmetic RNG — safe for particles, does not affect gameplay. */
export function vrng() { return _view(); }

export function setSeed(s) { simSeed = s >>> 0; _sim = mulberry32(simSeed); }
export function getSeed() { return simSeed; }

export const rangeR = (a, b) => a + rng() * (b - a);
export const rangeV = (a, b) => a + vrng() * (b - a);
export const pickV = (arr) => arr[(vrng() * arr.length) | 0];
