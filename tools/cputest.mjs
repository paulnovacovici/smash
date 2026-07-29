#!/usr/bin/env node
// Headless CPU match harness. Runs full AI-vs-AI matches and reports whether the AI actually
// plays: does it deal damage, take stocks, use its moveset, recover from offstage, and avoid
// suiciding?   run:  node tools/cputest.mjs [--level 7] [--matches 4] [--verbose]
import { CFG, DT } from '../src/core/Config.js';
import { setSeed } from '../src/core/Rand.js';
import { SKYFORGE } from '../src/game/Stage.js';
import { Match, PHASE } from '../src/game/Match.js';
import { CPU } from '../src/game/CPU.js';
import { Events } from '../src/core/Events.js';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i >= 0 ? process.argv[i + 1] : d; };
const LEVEL = parseInt(arg('level', '7'), 10);
const MATCHES = parseInt(arg('matches', '4'), 10);
const VERBOSE = process.argv.includes('--verbose');
const MAX_FRAMES = 60 * 60 * 4;   // 4 minutes of sim per match

const CHAR_DIR = join(dirname(fileURLToPath(import.meta.url)), '../src/game/characters');
const ALL = [];
for (const f of readdirSync(CHAR_DIR).sort()) {
  if (!f.endsWith('.js') || f === 'index.js') continue;
  const m = await import(pathToFileURL(join(CHAR_DIR, f)).href);
  if (m.default?.id) ALL.push(m.default);
}
// --roster titan,ember  restricts the match to a specific line-up (repeat ids allowed)
const ROSTER_ARG = arg('roster', null);
const CHARACTERS = ROSTER_ARG
  ? ROSTER_ARG.split(',').map((id) => ALL.find((c) => c.id === id.trim()) || ALL[0])
  : ALL;
const STOCKS = parseInt(arg('stocks', '2'), 10);
const QUIET = process.argv.includes('--quiet');

let pass = 0, fail = 0;
const failures = [];
const ok = (n, c, e = '') => { if (c) pass++; else { fail++; failures.push(`${n} ${e}`); } };

const totals = {
  frames: 0, kos: 0, selfDestructs: 0, damage: 0, hits: 0,
  movesUsed: new Set(), ledgeGrabs: 0, shields: 0, grabs: 0, matchesFinished: 0,
};
// per-character aggregates for the balance read
const agg = {};
for (const c of CHARACTERS) {
  if (!agg[c.id]) agg[c.id] = { wins: 0, placements: [], dealt: 0, taken: 0, kos: 0, deaths: 0, sd: 0 };
}

for (let m = 0; m < MATCHES; m++) {
  setSeed(0xC0FFEE + m * 7919);
  const roster = CHARACTERS.map((c, i) => ({ char: c, cpu: { level: LEVEL }, slot: i }));
  const match = new Match({ stage: SKYFORGE, roster, stocks: STOCKS });
  match.phase = PHASE.PLAYING;
  match.countdown = 0;

  const brains = match.fighters.map((f) => new CPU(f, match, LEVEL));
  const stats = match.fighters.map(() => ({ dmgDealt: 0, kos: 0, sd: 0, moves: new Set() }));
  const byFighter = new Map(match.fighters.map((f, i) => [f, i]));

  const offs = [
    Events.on('hit', (e) => {
      totals.hits++;
      totals.damage += e.damage;
      const ai = byFighter.get(e.attacker);
      if (ai !== undefined) { stats[ai].dmgDealt += e.damage; stats[ai].moves.add(e.move); totals.movesUsed.add(e.attacker.charId + '.' + e.move); }
    }),
    Events.on('ko', (e) => {
      totals.kos++;
      const vi = byFighter.get(e.fighter);
      if (!e.by || e.by === e.fighter) { totals.selfDestructs++; if (vi !== undefined) stats[vi].sd++; }
      else { const ai = byFighter.get(e.by); if (ai !== undefined) stats[ai].kos++; }
    }),
    Events.on('ledgeGrab', () => totals.ledgeGrabs++),
    Events.on('shieldHit', () => totals.shields++),
    Events.on('grab', () => totals.grabs++),
  ];

  let frames = 0;
  while (match.phase !== PHASE.OVER && frames < MAX_FRAMES) {
    const inputs = match.fighters.map((f, i) => brains[i].think(match));
    match.step(inputs);
    frames++;
    for (const f of match.fighters) {
      if (!Number.isFinite(f.x) || !Number.isFinite(f.y)) {
        ok('no NaN positions', false, `${f.charId} at frame ${frames}`);
        frames = MAX_FRAMES;
        break;
      }
    }
  }
  for (const off of offs) off();
  totals.frames += frames;
  if (match.phase === PHASE.OVER) totals.matchesFinished++;

  const standings = match.standings.length ? match.standings
    : [...match.fighters].sort((a, b) => (b.stocks - a.stocks) || (a.damage - b.damage));
  standings.forEach((f, place) => {
    const a = agg[f.charId];
    if (!a) return;
    a.placements.push(place + 1);
    if (place === 0) a.wins++;
    a.taken += f.damage;
    const i = byFighter.get(f);
    if (i !== undefined) { a.dealt += stats[i].dmgDealt; a.kos += stats[i].kos; a.sd += stats[i].sd; }
    a.deaths += Math.max(0, STOCKS - f.stocks);
  });

  if (VERBOSE) {
    console.log(`\nmatch ${m + 1}: ${frames} frames (${(frames / 60).toFixed(1)}s), ` +
      `${match.phase === PHASE.OVER ? 'finished, winner ' + match.winner?.charId : 'TIMED OUT'}`);
    match.fighters.forEach((f, i) => console.log(
      `   ${f.charId.padEnd(6)} stocks ${f.stocks}  dmg taken ${Math.round(f.damage)}%  ` +
      `dealt ${stats[i].dmgDealt.toFixed(0)}  kos ${stats[i].kos}  sd ${stats[i].sd}  ` +
      `distinct moves ${stats[i].moves.size}`));
  }
}

// ---------------------------------------------------------------- assertions
const avgFrames = totals.frames / MATCHES;
ok('CPU matches reach a winner', totals.matchesFinished === MATCHES,
  `${totals.matchesFinished}/${MATCHES} finished`);
ok('CPUs deal damage to each other', totals.damage > 400 * MATCHES,
  `${totals.damage.toFixed(0)} total`);
ok('CPUs land plenty of hits', totals.hits > 80 * MATCHES, `${totals.hits} hits`);
ok('CPUs take stocks', totals.kos >= 3 * MATCHES, `${totals.kos} KOs`);
ok('CPUs rarely self-destruct', totals.selfDestructs <= totals.kos * 0.35,
  `${totals.selfDestructs}/${totals.kos} KOs were SDs`);
ok('CPUs use a varied moveset', totals.movesUsed.size >= 24,
  `${totals.movesUsed.size} distinct character+move combos`);
ok('CPUs grab the ledge when recovering', totals.ledgeGrabs >= MATCHES,
  `${totals.ledgeGrabs} ledge grabs`);
ok('CPUs shield', totals.shields >= MATCHES, `${totals.shields} shielded hits`);
ok('CPUs grab', totals.grabs >= MATCHES, `${totals.grabs} grabs`);
ok('matches are not instantaneous', avgFrames > 60 * 20, `${(avgFrames / 60).toFixed(1)}s average`);
ok('matches do not drag forever', avgFrames < MAX_FRAMES, `${(avgFrames / 60).toFixed(1)}s average`);

console.log(`\n  CPU level ${LEVEL}, ${MATCHES} matches, ${(totals.frames / 60).toFixed(0)}s of simulated play`);
console.log(`  ${totals.hits} hits, ${totals.damage.toFixed(0)}% damage, ${totals.kos} KOs ` +
  `(${totals.selfDestructs} SD), ${totals.ledgeGrabs} ledge grabs, ${totals.grabs} grabs, ` +
  `${totals.movesUsed.size} distinct moves used`);
// ---------------------------------------------------------------- balance read
console.log('\n  character   wins   winrate   avg place   dmg dealt   dmg taken   KOs   deaths');
const rows = Object.entries(agg).sort((a, b) => b[1].wins - a[1].wins);
for (const [id, a] of rows) {
  const n = a.placements.length || 1;
  const avgPlace = a.placements.reduce((x, y) => x + y, 0) / n;
  console.log(`  ${id.padEnd(10)}${String(a.wins).padStart(5)}` +
    `${(100 * a.wins / MATCHES).toFixed(0).padStart(9)}%` +
    `${avgPlace.toFixed(2).padStart(12)}` +
    `${(a.dealt / n).toFixed(0).padStart(12)}` +
    `${(a.taken / n).toFixed(0).padStart(12)}` +
    `${String(a.kos).padStart(6)}${String(a.deaths).padStart(9)}`);
}
const winCounts = rows.map(([, a]) => a.wins);
const spread = Math.max(...winCounts) - Math.min(...winCounts);
if (MATCHES >= 8) {
  ok('no character dominates the win table', spread <= Math.ceil(MATCHES * 0.5),
    `win spread ${spread} over ${MATCHES} matches (${rows.map(([i, a]) => i + ':' + a.wins).join(' ')})`);
}

console.log(`\n  ${pass} passed, ${fail} failed\n`);
if (failures.length) { console.log('  FAILURES:'); for (const f of failures) console.log('   x ' + f); console.log(''); }
process.exit(fail ? 1 : 0);
