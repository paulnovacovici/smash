#!/usr/bin/env node
// Balance instrument: reads every character and reports frame data, kill percents, shield
// safety and envelope violations.   run:  node tools/balance.mjs [--json]
import { CFG, DT } from '../src/core/Config.js';
import * as KB from '../src/game/Knockback.js';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Load characters straight from the directory so this tool still runs while the roster is
// incomplete (index.js would fail on the first missing import).
const CHAR_DIR = join(dirname(fileURLToPath(import.meta.url)), '../src/game/characters');
const CHARACTERS = [];
for (const file of readdirSync(CHAR_DIR).sort()) {
  if (!file.endsWith('.js') || file === 'index.js') continue;
  const mod = await import(pathToFileURL(join(CHAR_DIR, file)).href);
  if (mod.default?.id) CHARACTERS.push(mod.default);
}
if (!CHARACTERS.length) { console.error('no characters found'); process.exit(2); }

const JSON_OUT = process.argv.includes('--json');
const B = CFG.blastZone;
const H = CFG.fighter.height;

/** Kill % = crossing a blast zone while still in hitstun. Mirrors Fighter.stepHitstun. */
function killPercent(dmg, bkb, kbg, angle, { weight = 100, x0 = 0, y0 = 0, gravity = CFG.fighter.gravity } = {}) {
  for (let d = 0; d <= 320; d++) {
    const kb = KB.knockback(dmg, d, weight, bkb, kbg);
    const ang = KB.resolveAngle(angle, y0 <= 0.01, kb);
    const v = KB.launchVelocity(kb, ang, 1);
    let x = x0, y = y0, vx = v.x, vy = v.y;
    const stun = KB.hitstun(kb);
    for (let t = 0; t < stun; t++) {
      const s = Math.hypot(vx, vy);
      if (s > 0) { const ns = Math.max(0, s - CFG.kb.launchDecel * DT); vx *= ns / s; vy *= ns / s; }
      vy -= gravity * DT;
      if (vy < -CFG.fighter.maxFall * 1.35) vy = -CFG.fighter.maxFall * 1.35;
      x += vx * DT; y += vy * DT;
      if (y < 0 && x > -8.6 && x < 8.6) { y = 0; vy = 0; }
      if (x < B.left || x > B.right || y > B.top || y + H < B.bottom) return d;
    }
  }
  return null;
}

const firstActive = (m) => (m.hitboxes?.length ? Math.min(...m.hitboxes.map((h) => h.frames[0])) : null);
const lastActive = (m) => (m.hitboxes?.length ? Math.max(...m.hitboxes.map((h) => h.frames[1])) : null);
const totalDamage = (m) => {
  if (!m.hitboxes?.length) return 0;
  const byId = new Map();
  for (const h of m.hitboxes) {
    const k = h.id ?? 'main';
    byId.set(k, Math.max(byId.get(k) ?? 0, h.damage));
  }
  return [...byId.values()].reduce((a, b) => a + b, 0);
};
/** Frame advantage on shield: (defender free) - (attacker free). Negative = punishable. */
function shieldAdvantage(m) {
  const la = lastActive(m);
  if (la === null) return null;
  const dmg = Math.max(...m.hitboxes.map((h) => h.damage));
  const stun = KB.shieldstun(dmg);
  const attackerFree = (m.iasa ?? m.total ?? 40) + (m.aerial ? (m.landingLag ?? 10) : 0);
  const defenderFree = la + stun;
  return defenderFree - attackerFree;
}

const GROUND = ['jab1', 'jab2', 'jab3', 'ftilt', 'utilt', 'dtilt', 'dashAttack'];
const SMASH = ['fsmash', 'usmash', 'dsmash'];
const AIR = ['nair', 'fair', 'bair', 'uair', 'dair'];
const SPECIAL = ['nspecial', 'sspecial', 'uspecial', 'dspecial'];
const THROWS = ['fthrow', 'bthrow', 'uthrow', 'dthrow'];
const ALL = [...GROUND, ...SMASH, ...AIR, ...SPECIAL, 'grab', 'dashGrab', 'pummel', ...THROWS, 'ledgeAttack', 'getupAttack'];

const report = [];
const violations = [];

for (const c of CHARACTERS) {
  const st = { ...CFG.fighter, ...(c.stats || {}) };
  const row = { id: c.id, name: c.name, archetype: c.archetype, weight: st.weight, moves: {} };

  const missing = ALL.filter((m) => !c.moves?.[m]);
  if (missing.length) violations.push(`${c.id}: missing moves: ${missing.join(', ')}`);

  for (const key of ALL) {
    const m = c.moves?.[key];
    if (!m) continue;
    const s = firstActive(m);
    const dmg = totalDamage(m);
    const strongest = m.hitboxes?.length
      ? m.hitboxes.reduce((a, b) => (b.damage * (b.kbg ?? 100) > a.damage * (a.kbg ?? 100) ? b : a))
      : null;
    const kill = strongest
      ? killPercent(strongest.damage, strongest.bkb ?? 20, strongest.kbg ?? 100, strongest.angle ?? 361, { weight: 100 })
      : null;
    const killLedge = strongest
      ? killPercent(strongest.damage, strongest.bkb ?? 20, strongest.kbg ?? 100, strongest.angle ?? 361, { weight: 100, x0: 7 })
      : null;
    row.moves[key] = {
      startup: s, active: lastActive(m), total: m.total, iasa: m.iasa ?? null,
      damage: +dmg.toFixed(1), landingLag: m.landingLag ?? null,
      shieldAdv: shieldAdvantage(m), kill, killLedge,
      spike: strongest && strongest.angle >= 260 && strongest.angle <= 300,
    };

    // ---- envelope checks (ARCHITECTURE.md 3.3) ----
    if (key === 'jab1' && s !== null && (s < 2 || s > 4)) violations.push(`${c.id}.jab1 startup ${s}f (want 2-4)`);
    if (['ftilt', 'utilt', 'dtilt'].includes(key) && s !== null && (s < 4 || s > 10)) violations.push(`${c.id}.${key} startup ${s}f (want 5-9)`);
    if (SMASH.includes(key)) {
      if (s !== null && (s < 9 || s > 21)) violations.push(`${c.id}.${key} startup ${s}f (want 10-20)`);
      if (dmg < 13 || dmg > 21) violations.push(`${c.id}.${key} damage ${dmg} (want 14-20)`);
      if (kill !== null && (kill < 80 || kill > 145)) violations.push(`${c.id}.${key} kills at ${kill}% (want 90-130)`);
      if (kill === null) violations.push(`${c.id}.${key} never kills`);
    }
    if (AIR.includes(key) && s !== null && (s < 3 || s > 13)) violations.push(`${c.id}.${key} startup ${s}f (want 3-12)`);
    if (['grab', 'dashGrab'].includes(key) && s !== null && s > 9) violations.push(`${c.id}.${key} startup ${s}f (want 6-8)`);
    const adv = row.moves[key].shieldAdv;
    if (adv !== null && adv > -2 && !SPECIAL.includes(key) && s !== null && s <= 6 && kill !== null && kill < 150) {
      violations.push(`${c.id}.${key} is fast (${s}f), safe on shield (${adv}) AND kills (${kill}%)`);
    }
  }

  const spikes = Object.entries(row.moves).filter(([k, v]) => AIR.includes(k) && v.spike).map(([k]) => k);
  if (spikes.length !== 1) violations.push(`${c.id}: ${spikes.length} spiking aerials (${spikes.join(',') || 'none'}) — want exactly 1`);

  const killThrows = THROWS.filter((k) => row.moves[k]?.kill !== null && row.moves[k]?.kill <= 200);
  if (killThrows.length === 0) violations.push(`${c.id}: no throw kills before 200%`);

  row.survives = {
    fsmashFromCentre: killPercent(17, 28, 96, 40, { weight: st.weight }),
    usmashFromCentre: killPercent(16, 30, 100, 88, { weight: st.weight, gravity: st.gravity }),
  };
  report.push(row);
}

if (JSON_OUT) { console.log(JSON.stringify({ report, violations }, null, 2)); process.exit(violations.length ? 1 : 0); }

const pad = (s, n) => String(s ?? '-').padStart(n);
for (const r of report) {
  console.log(`\n=== ${r.name} (${r.id}) — ${r.archetype}, weight ${r.weight} ===`);
  console.log(`  survives a generic fsmash to ${r.survives.fsmashFromCentre}%, a generic usmash to ${r.survives.usmashFromCentre}%`);
  console.log('  move           start  act  tot  iasa  dmg  lag  shldAdv   kill  @ledge');
  for (const [k, m] of Object.entries(r.moves)) {
    console.log(`  ${k.padEnd(13)}${pad(m.startup, 5)}${pad(m.active, 5)}${pad(m.total, 5)}${pad(m.iasa, 6)}` +
      `${pad(m.damage, 5)}${pad(m.landingLag, 5)}${pad(m.shieldAdv, 9)}${pad(m.kill, 7)}${pad(m.killLedge, 8)}` +
      (m.spike ? '  SPIKE' : ''));
  }
}

console.log(`\n${'='.repeat(70)}`);
if (violations.length) {
  console.log(`${violations.length} BALANCE VIOLATIONS:`);
  for (const v of violations) console.log('  ! ' + v);
} else {
  console.log('No balance envelope violations.');
}
process.exit(violations.length ? 1 : 0);
