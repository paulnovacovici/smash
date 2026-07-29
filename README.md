# SMASH — local multiplayer brawler

A 4-player local-multiplayer platform fighter in the browser. Everything — every texture, mesh,
sound and animation — is generated procedurally in code. No assets, no network, no accounts.

## Play

```bash
npm install
npm run dev
```

Open <http://127.0.0.1:5173>.

**Just want to play on a laptop, no controllers?** Press **`1`** — a calm 1-on-1 against a single
CPU, which is also the best way to test anything. `2` and `3` add more CPUs, `4` puts two players
on one keyboard. Or open <http://127.0.0.1:5173/?quick> to skip the menus on load.

With controllers: plug in up to four Xbox pads and **press any button on each pad to join**. Pads
are detected automatically — there is no pairing screen to fight with.

### Controls

| Action | Xbox pad | Keyboard 1 | Keyboard 2 |
|---|---|---|---|
| Move / aim | Left stick, D-pad | `W` `A` `S` `D` | Arrow keys |
| Attack | `A` | `J` | `,` |
| Special | `B` | `K` | `.` |
| Jump | `X` / `Y` | `Space` or `I` | Right `Shift` |
| Shield / dodge | `LT` / `RT` | `L` | `/` |
| Grab | `LB` / `RB` | `U` | `;` |
| Smash attack | Right stick, or flick left stick + `A` | flick + `J` | flick + `,` |
| Taunt | `Back` | `O` | `'` |
| Start / pause | `Start` | `Enter` | `\` |

Keyboard 2 also accepts the numpad (`1` `2` `0` `3` `4` `5`) on full-size keyboards.

### Handy keys

| Key | |
|---|---|
| `1` | you vs 1 CPU — calm, best for testing |
| `2` / `3` | you vs 2 / 3 CPUs |
| `4` | 2 players on one keyboard vs 2 CPUs |
| `T` | training mode — CPUs stand still so you can practise moves and spacing |
| `[` `]` | lower / raise CPU level (1–9, default 4) |
| `R` | restart the current match |
| `H` | show/hide the on-screen control legend |

URL shortcuts: `?quick` (1v1), `?quick=2` (2 players), `?cpus=3` (how many CPUs),
`?char=titan` (pick your fighter), `?cpu=9` (CPU level 1–9).

The countdown before a quick match is shortened to ~1.2s so restarting to test something isn't
a chore. A KO only takes over the camera and triggers slow-motion when it *ends the match* —
mid-match KOs leave the camera on the players who are still fighting.

Tap jump for a short hop, hold for a full hop. Flick the stick down while airborne to fast-fall.
Shield + a direction rolls; shield + down spot-dodges; shield in the air is an air dodge.
Hold a smash attack to charge it. DI your knockback by holding a direction while being launched.

### Roster

| | Archetype | Weight | Plays like |
|---|---|---|---|
| **Ember** | Rushdown | Light-mid | Relentless close-range pressure, scary combos, linear recovery |
| **Frost** | Zoner | Light | Controls space with projectiles, weak up close, dies early |
| **Bolt** | Technical | Lightest | Fastest in the cast, three jumps, best recovery, works for kills |
| **Titan** | Grappler | Heaviest | Armour, command grabs, kills earliest, gets combo'd hard |

## Development

```bash
npm run dev        # dev server on :5173
npm run build      # production build
node tools/simtest.mjs     # headless simulation tests (physics, knockback, grabs, parry, match rules)
node tools/balance.mjs     # frame data + kill percent report, fails on envelope violations
node tools/cputest.mjs     # headless AI-vs-AI matches: win rates, KO/death, move variety
node tools/shot.mjs --scenario match_action --out shots/x.png   # deterministic screenshot
```

`cputest.mjs` doubles as the balance instrument — it plays real matches with no renderer:

```bash
node tools/cputest.mjs --level 7 --matches 16 --verbose        # 4-player free-for-all
node tools/cputest.mjs --roster titan,ember --matches 10 --stocks 3   # isolate a matchup
```

`ARCHITECTURE.md` is the contract between modules — read it before changing anything that
crosses a module boundary.

### Shape of the code

- `src/core`, `src/physics`, `src/game` — the simulation. Fixed 60 Hz, fully deterministic,
  no three.js, no DOM, no `Math.random`.
- `src/render`, `src/anim`, `src/vfx`, `src/world`, `src/ui`, `src/audio` — the view. Reads sim
  state, never writes it.
- `window.SMASH` — debug/capture API (`scenario()`, `pause()`, `frame()`, `stats()`, `debug`).
