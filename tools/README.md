# tools

Everything here is plain node — no build step, no test framework.

| tool | what it does |
|---|---|
| `simtest.mjs` | 74 headless simulation tests. No browser. **Must stay green.** |
| `balance.mjs` | Frame data + computed kill percents for every move; fails on envelope violations. |
| `cputest.mjs` | Headless AI-vs-AI matches. Win rates, KO/death, move variety. Also the balance instrument. |
| `shot.mjs` | Deterministic 1080p screenshots via `window.SMASH.scenario()`. |
| `lightmetrics.mjs` | PNG decode + luminance percentiles + hue histogram. |
| `rimcheck.mjs` | Measures rim-light separation on each fighter's silhouette. |
| `pngread.mjs` | Shared minimal PNG reader. |
| `export-transcript.mjs` | Renders a Claude Code session JSONL into readable text. |

```bash
node tools/simtest.mjs
node tools/balance.mjs
node tools/cputest.mjs --level 7 --matches 12
node tools/cputest.mjs --roster titan,ember --matches 500 --stocks 3   # isolate a matchup
node tools/shot.mjs --scenario match_action --out shots/x.png --w 1920 --h 1080
```

Balance results are noisy — this sim is deterministic and chaotic, so changing one constant
reshuffles every match. **Use 500+ matches per cell before believing an effect.** A 10-match
sample produced a completely wrong conclusion during development.

`scratch/` holds one-off analysis probes written by agents during the visual passes (crop, seam
detection, silhouette contour, sky-model fitting, and so on). They are kept for reference and are
not maintained — nothing in the project depends on them.
