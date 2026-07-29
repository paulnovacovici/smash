// ui/Menus.js — title / character select / results.
//
// All three screens live in the DOM at once (position:absolute, visibility toggled) so
// geometry is always measurable and transitions never thrash layout. Every animation is a
// CSS keyframe or a transform written from update(); nothing here reflows per frame.
//
// Driven by core/Input.js: each connected pad or keyboard owns one of four slots and one
// cursor. Edge detection and key-repeat are implemented locally so the screens keep working
// no matter how often update() is called (and a private rAF fallback keeps them alive on
// screens where main.js does not pump update(), e.g. results while a match object exists).
import { Events } from '../core/Events.js';
import { emblemURL, PORT_COLORS } from './HUD.js';

/* ------------------------------------------------------------------ helpers */

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const clamp01 = (v) => clamp(v, 0, 1);
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

function hex2rgb(h) {
  if (typeof h !== 'string') return [255, 255, 255];
  let s = h.trim().replace('#', '');
  if (s.length === 3) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
  const n = parseInt(s, 16);
  if (!Number.isFinite(n)) return [255, 255, 255];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const rgba = (hex, a) => { const c = hex2rgb(hex); return `rgba(${c[0]},${c[1]},${c[2]},${a})`; };

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Mirrors the KEYMAPS table in src/core/Input.js (not exported there — see report `needs`).
const KEY_HELP = [
  {
    label: 'KEYBOARD 1',
    rows: [['MOVE', ['W', 'A', 'S', 'D']], ['ATTACK', ['J']], ['SPECIAL', ['K']], ['JUMP', ['SPACE']],
      ['SHIELD', ['L']], ['GRAB', ['U']], ['TAUNT', ['O']], ['START', ['ENTER']]],
  },
  {
    label: 'KEYBOARD 2',
    rows: [['MOVE', ['↑', '←', '↓', '→']], ['ATTACK', ['NUM 1']], ['SPECIAL', ['NUM 2']], ['JUMP', ['NUM 0']],
      ['SHIELD', ['NUM 3']], ['GRAB', ['NUM 4']], ['TAUNT', ['NUM 5']], ['START', ['NUM ↵']]],
  },
];

const PAD_HELP = [
  ['MOVE', ['L STICK']], ['ATTACK', ['A']], ['SPECIAL', ['B']], ['JUMP', ['X', 'Y']],
  ['SHIELD', ['LT', 'RT']], ['GRAB', ['LB', 'RB']], ['TAUNT', ['BACK']], ['START', ['START']],
];

/* --------------------------------------------------------- stat extraction */

function statsOf(c) {
  const s = c?.stats || {};
  const weight = clamp01(((s.weight ?? 100) - 62) / 72);
  const run = s.runSpeed ?? 8.4, dash = s.dashSpeed ?? 9.2, air = s.airSpeed ?? 5.6;
  const speed = clamp01((run / 11) * 0.5 + (dash / 12) * 0.28 + (air / 7.2) * 0.22);
  // power: strongest hitbox of the smashes, else the strongest hitbox overall
  let best = 0;
  const mv = c?.moves || {};
  for (const k of ['fsmash', 'usmash', 'dsmash']) {
    const hb = mv[k]?.hitboxes;
    if (!hb) continue;
    for (const h of hb) if ((h?.damage || 0) > best) best = h.damage;
  }
  if (!best) {
    for (const k in mv) {
      const hb = mv[k]?.hitboxes; if (!hb) continue;
      for (const h of hb) if ((h?.damage || 0) > best) best = h.damage;
    }
  }
  const power = best ? clamp01((best - 9) / 13) : clamp01(weight * 0.7 + 0.2);
  return { weight, speed, power };
}

/* --------------------------------------------------------------------- CSS */

const CSS_ID = 'smash-menus-css';
const CSS = `
.sm-root{
  position:absolute; inset:0; pointer-events:none; overflow:hidden;
  --ui:"Helvetica Neue",Inter,system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;
  --blk:"Arial Black","Helvetica Neue",Impact,system-ui,sans-serif;
  font-family:var(--ui); color:#e8edf6;
  -webkit-font-smoothing:antialiased;
  contain:layout style;
}
.sm-screen{
  position:absolute; inset:0; opacity:0; visibility:hidden;
  transition:opacity .40s cubic-bezier(.4,0,.2,1), visibility 0s linear .40s;
}
.sm-screen.on{ opacity:1; visibility:visible; transition:opacity .45s cubic-bezier(.4,0,.2,1), visibility 0s; }
.sm-screen.leaving{ opacity:0; transform:scale(1.03); transition:opacity .3s ease, transform .3s ease; }

/* ------------------------------------------------------------- backdrops */
.sm-bg{ position:absolute; inset:0; overflow:hidden; }
.sm-bg-grad{
  position:absolute; inset:0;
  background:
    radial-gradient(120% 90% at 50% 8%, rgba(255,140,50,.20) 0%, rgba(0,0,0,0) 55%),
    radial-gradient(90% 70% at 12% 96%, rgba(70,120,255,.20) 0%, rgba(0,0,0,0) 60%),
    linear-gradient(180deg, rgba(4,5,10,.92) 0%, rgba(6,7,14,.80) 40%, rgba(3,4,8,.96) 100%);
}
.sm-bg-conic{
  position:absolute; left:50%; top:44%; width:180vmax; height:180vmax; margin:-90vmax 0 0 -90vmax;
  background:conic-gradient(from 0deg, rgba(255,110,40,.13), rgba(0,0,0,0) 14%, rgba(90,150,255,.11) 30%,
    rgba(0,0,0,0) 46%, rgba(255,180,60,.10) 62%, rgba(0,0,0,0) 78%, rgba(255,110,40,.13));
  animation:smSpin 46s linear infinite;
  will-change:transform; opacity:.9;
}
@keyframes smSpin{ to{ transform:rotate(360deg);} }
.sm-bg-bars{
  position:absolute; inset:-20%;
  background:repeating-linear-gradient(112deg, rgba(255,255,255,.030) 0 2px, rgba(255,255,255,0) 2px 26px);
  animation:smBars 9s linear infinite; will-change:transform;
}
@keyframes smBars{ to{ transform:translate3d(-70px,28px,0);} }
.sm-bg-vig{
  position:absolute; inset:0;
  background:radial-gradient(78% 78% at 50% 46%, rgba(0,0,0,0) 40%, rgba(0,0,0,.72) 100%);
}
.sm-bg-scan{
  position:absolute; inset:0; opacity:.35; mix-blend-mode:overlay;
  background:repeating-linear-gradient(0deg, rgba(0,0,0,.30) 0 1px, rgba(0,0,0,0) 1px 3px);
}
.sm-ember{
  position:absolute; bottom:-6vh; width:4px; height:4px; border-radius:50%;
  background:#ffb257; box-shadow:0 0 10px 3px rgba(255,150,50,.55);
  animation:smRise linear infinite; will-change:transform,opacity; opacity:0;
}
@keyframes smRise{
  0%{ transform:translate3d(0,0,0) scale(.6); opacity:0; }
  12%{ opacity:.9; }
  70%{ opacity:.7; }
  100%{ transform:translate3d(var(--dx,30px),-112vh,0) scale(1.25); opacity:0; }
}

/* ------------------------------------------------------------------ title */
.sm-title-wrap{
  position:absolute; inset:0; display:flex; flex-direction:column;
  align-items:center; justify-content:center; gap:6px;
}
.sm-kicker{
  font:900 15px/1 var(--ui); letter-spacing:.62em; text-indent:.62em;
  color:rgba(255,225,190,.72); text-shadow:0 2px 10px rgba(0,0,0,.9);
  animation:smFadeDown .9s cubic-bezier(.2,.9,.3,1) both .1s;
}
@keyframes smFadeDown{ from{opacity:0; transform:translate3d(0,-18px,0);} to{opacity:1;transform:none;} }
.sm-mark{ width:min(78vw,1120px); height:auto; display:block; margin:-6px 0 -14px;
  animation:smMarkIn 1.05s cubic-bezier(.16,1.05,.3,1) both .05s; }
@keyframes smMarkIn{
  0%{ opacity:0; transform:scale(1.32) translate3d(0,26px,0); filter:blur(16px); }
  60%{ opacity:1; filter:blur(0); }
  100%{ opacity:1; transform:none; filter:blur(0); }
}
.sm-sheen{ animation:smSheenMove 5.2s cubic-bezier(.5,0,.3,1) infinite 1.1s; }
@keyframes smSheenMove{ 0%,58%{ transform:translateX(-360px);} 82%,100%{ transform:translateX(1560px);} }
.sm-sub{
  font:900 13px/1 var(--ui); letter-spacing:.44em; text-indent:.44em;
  color:rgba(190,210,240,.62); margin-top:2px;
  animation:smFadeDown .9s cubic-bezier(.2,.9,.3,1) both .28s;
}
.sm-start{
  margin-top:34px; font:900 26px/1 var(--blk); letter-spacing:.20em; color:#fff;
  text-shadow:0 3px 0 rgba(0,0,0,.65), 0 0 30px rgba(255,170,70,.65);
  animation:smPulse 1.5s ease-in-out infinite, smFadeDown .8s cubic-bezier(.2,.9,.3,1) both .5s;
}
@keyframes smPulse{ 0%,100%{ opacity:1; transform:scale(1);} 50%{ opacity:.55; transform:scale(.985);} }

.sm-join{
  position:absolute; left:50%; bottom:30px; transform:translateX(-50%);
  display:flex; gap:18px; align-items:stretch;
  animation:smFadeUp .9s cubic-bezier(.2,.9,.3,1) both .62s;
}
@keyframes smFadeUp{ from{opacity:0; transform:translate(-50%,26px);} to{opacity:1;} }
.sm-card{
  min-width:220px; padding:12px 16px 13px;
  background:linear-gradient(170deg, rgba(24,28,40,.86), rgba(8,10,16,.88));
  border:1px solid rgba(255,255,255,.10);
  border-top:2px solid rgba(255,255,255,.20);
  clip-path:polygon(12px 0,100% 0,calc(100% - 12px) 100%,0 100%);
  box-shadow:0 18px 40px rgba(0,0,0,.6);
}
.sm-card.hero{ border-top-color:#ffb45a; box-shadow:0 18px 46px rgba(0,0,0,.6), inset 0 0 40px -18px rgba(255,150,60,.9); }
.sm-card h4{
  margin:0 0 9px; font:900 11px/1 var(--ui); letter-spacing:.24em; color:rgba(255,255,255,.55);
}
.sm-card.hero h4{ color:#ffc785; }
.sm-krow{ display:flex; align-items:center; gap:8px; margin:4px 0; }
.sm-klab{ flex:1; font:800 10px/1 var(--ui); letter-spacing:.16em; color:rgba(255,255,255,.42); }
.sm-key{
  display:inline-block; min-width:16px; padding:3px 6px 4px; text-align:center;
  font:900 10px/1 var(--ui); letter-spacing:.04em; color:#0b0d13;
  background:linear-gradient(180deg,#eef2f8,#b6bdcb);
  border-radius:4px; box-shadow:0 2px 0 rgba(0,0,0,.55), inset 0 1px 0 rgba(255,255,255,.8);
}
.sm-key.pad{ background:linear-gradient(180deg,#fff0d6,#f0a94a); }
.sm-join-hero{
  font:900 15px/1.35 var(--ui); letter-spacing:.06em; color:#fff; margin:0 0 8px;
  text-shadow:0 2px 8px rgba(0,0,0,.8);
}
.sm-join-hero em{ font-style:normal; color:#ffc061; }

/* --------------------------------------------------------------- select */
.sm-head{
  position:absolute; top:26px; left:0; right:0; text-align:center;
}
.sm-head h2{
  margin:0; font:900 34px/1 var(--blk); letter-spacing:.16em;
  background:linear-gradient(180deg,#ffffff,#cfd9ea 46%,#7f8ca5);
  -webkit-background-clip:text; background-clip:text; color:transparent;
  filter:drop-shadow(0 3px 0 rgba(0,0,0,.6));
}
.sm-head p{ margin:8px 0 0; font:800 11px/1 var(--ui); letter-spacing:.26em; color:rgba(255,255,255,.40); }

.sm-grid{
  position:absolute; left:50%; top:50%; transform:translate(-50%,-54%);
  display:flex; gap:20px;
}
.sm-ch{
  position:relative; width:224px; height:322px;
  clip-path:polygon(18px 0,100% 0,calc(100% - 18px) 100%,0 100%);
  background:linear-gradient(168deg, rgba(26,30,44,.90), rgba(7,9,15,.94));
  box-shadow:0 22px 50px rgba(0,0,0,.62);
  overflow:hidden;
  transition:transform .28s cubic-bezier(.2,.9,.3,1), filter .28s ease;
  animation:smCardIn .6s cubic-bezier(.16,1.05,.3,1) both;
  animation-delay:var(--d,0s);
  filter:saturate(.72) brightness(.78);
  will-change:transform;
}
@keyframes smCardIn{ from{ opacity:0; transform:translate3d(0,44px,0) scale(.9);} to{opacity:1; transform:none;} }
.sm-ch.hot{ filter:none; transform:translate3d(0,-10px,0) scale(1.035); }
.sm-ch-art{
  position:absolute; left:0; right:0; top:0; height:196px;
  background:#06070c center/cover no-repeat;
}
.sm-ch-art::after{
  content:''; position:absolute; inset:0;
  background:linear-gradient(180deg, rgba(0,0,0,0) 42%, rgba(7,9,15,.96) 100%);
}
.sm-ch-glow{
  position:absolute; inset:0; opacity:0; transition:opacity .28s ease;
  background:radial-gradient(78% 52% at 50% 30%, var(--cg,rgba(255,150,60,.5)) 0%, rgba(0,0,0,0) 70%);
  mix-blend-mode:screen;
}
.sm-ch.hot .sm-ch-glow{ opacity:1; }
.sm-ch-body{ position:absolute; left:0; right:0; bottom:0; padding:0 16px 14px; }
.sm-ch-name{
  font:900 27px/1 var(--blk); letter-spacing:-.02em; color:#fff;
  text-shadow:0 3px 0 rgba(0,0,0,.7), 0 0 26px var(--cg,rgba(255,150,60,.6));
}
.sm-ch-title{ margin-top:3px; font:800 10px/1.2 var(--ui); letter-spacing:.20em; color:rgba(255,255,255,.52); text-transform:uppercase; }
.sm-ch-arch{
  display:inline-block; margin-top:8px; padding:3px 9px 4px;
  font:900 9px/1 var(--ui); letter-spacing:.20em; text-transform:uppercase; color:#0b0d13;
  background:linear-gradient(180deg, var(--ca,#ffd166), var(--cp,#ff7a2b));
  clip-path:polygon(5px 0,100% 0,calc(100% - 5px) 100%,0 100%);
}
.sm-stat{ display:flex; align-items:center; gap:7px; margin-top:6px; }
.sm-stat span{ width:52px; font:800 8.5px/1 var(--ui); letter-spacing:.16em; color:rgba(255,255,255,.42); }
.sm-track{ position:relative; flex:1; height:5px; background:rgba(255,255,255,.09); overflow:hidden;
  clip-path:polygon(2px 0,100% 0,calc(100% - 2px) 100%,0 100%); }
.sm-fill{
  position:absolute; inset:0; transform-origin:0 50%; transform:scaleX(0);
  background:linear-gradient(90deg, var(--cp,#ff7a2b), var(--ca,#ffd166));
  box-shadow:0 0 10px var(--cg,rgba(255,150,60,.5));
  animation:smFill .7s cubic-bezier(.2,.9,.3,1) both; animation-delay:var(--fd,.2s);
}
@keyframes smFill{ from{ transform:scaleX(0);} to{ transform:scaleX(var(--v,.5)); } }

/* cursors */
.sm-cursors{ position:absolute; left:0; top:0; width:0; height:0; }
.sm-cur{
  position:absolute; left:0; top:0; width:224px; height:322px;
  opacity:0; transition:opacity .18s ease;
  transform:translate3d(0,0,0);
  will-change:transform;
}
.sm-cur.on{ opacity:1; transition:opacity .18s ease, transform .17s cubic-bezier(.2,1.1,.35,1); }
.sm-cur i{
  position:absolute; width:30px; height:30px; border:4px solid var(--pc);
  filter:drop-shadow(0 0 8px var(--pc1));
}
.sm-cur i:nth-child(1){ left:-6px; top:-6px; border-right:0; border-bottom:0; }
.sm-cur i:nth-child(2){ right:-6px; top:-6px; border-left:0; border-bottom:0; }
.sm-cur i:nth-child(3){ left:-6px; bottom:-6px; border-right:0; border-top:0; }
.sm-cur i:nth-child(4){ right:-6px; bottom:-6px; border-left:0; border-top:0; }
.sm-cur b{
  position:absolute; left:-8px; top:-32px; padding:3px 10px 4px;
  font:900 13px/1 var(--ui); letter-spacing:.12em; color:#fff;
  background:linear-gradient(180deg,var(--pchi),var(--pc));
  clip-path:polygon(5px 0,100% 0,calc(100% - 5px) 100%,0 100%);
  text-shadow:0 1px 0 rgba(0,0,0,.5);
}
.sm-cur u{
  position:absolute; right:-8px; top:-30px; padding:3px 9px 4px; text-decoration:none;
  font:900 11px/1 var(--ui); letter-spacing:.16em; color:#0b0d13;
  background:linear-gradient(180deg,#fff,#ffd166);
  clip-path:polygon(5px 0,100% 0,calc(100% - 5px) 100%,0 100%);
  opacity:0; transform:scale(.5); transition:opacity .2s ease, transform .24s cubic-bezier(.14,1.6,.4,1);
}
.sm-cur.ready u{ opacity:1; transform:scale(1); }
.sm-cur.ready i{ animation:smReadyPulse .8s ease-in-out infinite; }
@keyframes smReadyPulse{ 0%,100%{ filter:drop-shadow(0 0 6px var(--pc1)); } 50%{ filter:drop-shadow(0 0 20px var(--pc)); } }

/* slot panels */
.sm-slots{
  position:absolute; left:50%; bottom:22px; transform:translateX(-50%);
  display:flex; gap:14px;
}
.sm-slot{
  position:relative; width:214px; height:76px;
  clip-path:polygon(14px 0,100% 0,calc(100% - 14px) 100%,0 100%);
  background:linear-gradient(168deg, rgba(20,24,34,.86), rgba(6,8,13,.90));
  box-shadow:0 14px 30px rgba(0,0,0,.55);
  overflow:hidden;
  transition:box-shadow .25s ease;
}
.sm-slot::before{
  content:''; position:absolute; left:0; right:0; bottom:0; height:3px;
  background:linear-gradient(90deg,var(--pcd),var(--pc),var(--pchi));
  opacity:.35; transition:opacity .25s ease;
}
.sm-slot.live::before{ opacity:1; }
.sm-slot.live{ box-shadow:0 14px 34px rgba(0,0,0,.6), inset 0 0 46px -22px var(--pc); }
.sm-slot-tag{
  position:absolute; left:0; top:0; padding:3px 9px 4px;
  font:900 12px/1 var(--ui); letter-spacing:.12em; color:#fff;
  background:linear-gradient(180deg,var(--pchi),var(--pc));
  clip-path:polygon(0 0,100% 0,calc(100% - 6px) 100%,0 100%);
  opacity:.55; transition:opacity .25s ease;
}
.sm-slot.live .sm-slot-tag{ opacity:1; }
.sm-slot-emb{
  position:absolute; left:11px; top:24px; width:42px; height:42px;
  clip-path:polygon(50% 0,93% 25%,93% 75%,50% 100%,7% 75%,7% 25%);
  background:#0a0c12 center/cover no-repeat; opacity:0; transition:opacity .25s ease;
  box-shadow:inset 0 0 0 2px rgba(255,255,255,.14);
}
.sm-slot.live .sm-slot-emb{ opacity:1; }
.sm-slot-name{
  position:absolute; left:62px; top:28px; right:10px;
  font:900 17px/1 var(--blk); letter-spacing:-.01em; color:#fff; white-space:nowrap;
  overflow:hidden; text-overflow:ellipsis;
}
.sm-slot-state{
  position:absolute; left:62px; top:50px; right:10px;
  font:800 10px/1 var(--ui); letter-spacing:.18em; color:rgba(255,255,255,.5);
}
.sm-slot.ready .sm-slot-state{ color:var(--pchi); }
.sm-slot.empty .sm-slot-name{ left:12px; font:900 13px/1 var(--ui); letter-spacing:.16em; color:rgba(255,255,255,.34); }
.sm-slot.empty .sm-slot-state{ left:12px; }

.sm-legend{
  position:absolute; right:24px; top:30px; text-align:right;
  display:flex; flex-direction:column; gap:6px;
}
.sm-lrow{ font:800 10px/1 var(--ui); letter-spacing:.14em; color:rgba(255,255,255,.42); }
.sm-lrow .sm-key{ margin-left:6px; }
.sm-go{
  position:absolute; left:50%; bottom:112px; transform:translateX(-50%);
  font:900 20px/1 var(--blk); letter-spacing:.2em; color:#fff;
  text-shadow:0 2px 0 rgba(0,0,0,.6), 0 0 26px rgba(255,180,70,.8);
  opacity:0; transition:opacity .3s ease;
}
.sm-go.on{ opacity:1; animation:smPulse 1.15s ease-in-out infinite; }

.sm-flash{
  position:absolute; inset:0; background:#fff; opacity:0; pointer-events:none;
}
.sm-flash.go{ animation:smFlash .5s ease-out both; }
@keyframes smFlash{ 0%{opacity:0;} 12%{opacity:.92;} 100%{opacity:0;} }

/* --------------------------------------------------------------- results */
.sm-res-head{
  position:absolute; top:34px; left:0; right:0; text-align:center;
  font:900 66px/1 var(--blk); letter-spacing:.06em;
  background:linear-gradient(180deg,#fffdf6 0%,#ffe6a8 32%,#ffab26 54%,#a8500b 61%,#ffc760 80%,#fff3d0 100%);
  -webkit-background-clip:text; background-clip:text; color:transparent;
  filter:drop-shadow(0 5px 0 rgba(0,0,0,.6)) drop-shadow(0 0 36px rgba(255,170,50,.6));
  animation:smResHead .8s cubic-bezier(.16,1.05,.3,1) both;
}
@keyframes smResHead{ from{opacity:0; transform:scale(.6) translate3d(0,-20px,0); filter:blur(10px);} to{opacity:1; transform:none;} }
.sm-podium{
  position:absolute; left:50%; top:52%; transform:translate(-50%,-50%);
  display:flex; flex-direction:column; gap:12px; width:min(78vw,860px);
}
.sm-res{
  position:relative; height:88px;
  clip-path:polygon(16px 0,100% 0,calc(100% - 16px) 100%,0 100%);
  background:linear-gradient(100deg, rgba(24,28,40,.90), rgba(7,9,15,.92));
  box-shadow:0 16px 36px rgba(0,0,0,.6), inset 0 0 60px -26px var(--pc);
  animation:smResIn .62s cubic-bezier(.16,1.05,.3,1) both; animation-delay:var(--d,0s);
  overflow:hidden;
}
@keyframes smResIn{ from{opacity:0; transform:translate3d(-70px,0,0) skewX(-6deg);} to{opacity:1; transform:none;} }
.sm-res::before{
  content:''; position:absolute; left:0; top:0; bottom:0; width:8px;
  background:linear-gradient(180deg,var(--pchi),var(--pc),var(--pcd));
}
.sm-res.win{ height:104px; box-shadow:0 20px 44px rgba(0,0,0,.65), inset 0 0 70px -22px rgba(255,190,70,.9); }
.sm-res-rank{
  position:absolute; left:26px; top:50%; transform:translateY(-50%);
  font:900 46px/1 var(--blk); letter-spacing:-.04em; color:rgba(255,255,255,.22);
}
.sm-res.win .sm-res-rank{
  color:transparent; font-size:56px;
  background:linear-gradient(180deg,#fff6de,#ffd77a 40%,#f0a020);
  -webkit-background-clip:text; background-clip:text;
  filter:drop-shadow(0 2px 0 rgba(0,0,0,.5));
}
.sm-res-emb{
  position:absolute; left:92px; top:50%; margin-top:-31px; width:62px; height:62px;
  clip-path:polygon(50% 0,93% 25%,93% 75%,50% 100%,7% 75%,7% 25%);
  background:#0a0c12 center/cover no-repeat;
  box-shadow:inset 0 0 0 2px rgba(255,255,255,.14);
}
.sm-res-name{
  position:absolute; left:172px; top:50%; margin-top:-24px;
  font:900 30px/1 var(--blk); letter-spacing:-.015em; color:#fff;
  text-shadow:0 3px 0 rgba(0,0,0,.6);
}
.sm-res-sub{ position:absolute; left:172px; top:50%; margin-top:8px;
  font:800 10px/1 var(--ui); letter-spacing:.2em; color:var(--pchi); }
.sm-res-stats{ position:absolute; right:26px; top:50%; transform:translateY(-50%); text-align:right; }
.sm-res-dmg{ font:900 34px/1 var(--blk); letter-spacing:-.03em; color:#fff; font-variant-numeric:tabular-nums; }
.sm-res-dmg small{ font-size:.5em; opacity:.7; }
.sm-res-lab{ margin-top:4px; font:800 9px/1 var(--ui); letter-spacing:.2em; color:rgba(255,255,255,.42); }
.sm-res-stocks{ position:absolute; right:26px; top:14px; display:flex; gap:5px; }
.sm-res-stock{ width:10px; height:10px; clip-path:polygon(50% 0,100% 50%,50% 100%,0 50%);
  background:linear-gradient(160deg,#fff,var(--pchi) 40%,var(--pc)); box-shadow:0 0 8px var(--pc1); }
.sm-res-stock.gone{ background:rgba(255,255,255,.13); box-shadow:none; }
.sm-win-chip{
  position:absolute; left:172px; top:12px; padding:2px 8px 3px;
  font:900 9px/1 var(--ui); letter-spacing:.24em; color:#241000;
  background:linear-gradient(180deg,#fff0c2,#ffb32e);
  clip-path:polygon(4px 0,100% 0,calc(100% - 4px) 100%,0 100%);
}
.sm-opts{
  position:absolute; left:50%; bottom:44px; transform:translateX(-50%);
  display:flex; gap:20px;
  animation:smFadeUp .7s cubic-bezier(.2,.9,.3,1) both .6s;
}
.sm-opt{
  padding:13px 34px 14px;
  clip-path:polygon(14px 0,100% 0,calc(100% - 14px) 100%,0 100%);
  background:linear-gradient(170deg, rgba(24,28,40,.9), rgba(8,10,16,.92));
  font:900 16px/1 var(--ui); letter-spacing:.2em; color:rgba(255,255,255,.55);
  box-shadow:0 12px 28px rgba(0,0,0,.55);
  transition:transform .2s cubic-bezier(.2,1.1,.3,1), color .2s ease, box-shadow .2s ease;
}
.sm-opt.sel{
  color:#0b0d13; background:linear-gradient(170deg,#fff6e2,#ffb84a);
  transform:translate3d(0,-4px,0) scale(1.05);
  box-shadow:0 16px 34px rgba(0,0,0,.6), 0 0 38px rgba(255,170,60,.55);
}
`;

function injectCSS() {
  if (typeof document === 'undefined') return;
  if (document.getElementById(CSS_ID)) return;
  const s = document.createElement('style');
  s.id = CSS_ID;
  s.textContent = CSS;
  document.head.appendChild(s);
}

/* --------------------------------------------------------------- wordmark */

function wordmarkSVG(text = 'SMASH') {
  const t = esc(text);
  const face = 'font-family:\'Arial Black\',\'Helvetica Neue\',Impact,system-ui,sans-serif;font-weight:900;font-size:262px;letter-spacing:-2px;';
  const common = `x="700" y="278" text-anchor="middle" style="${face}"`;
  return `
<svg class="sm-mark" viewBox="0 0 1400 360" xmlns="http://www.w3.org/2000/svg" aria-label="${t}">
  <defs>
    <linearGradient id="smMetal" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#fffdf7"/>
      <stop offset="0.13" stop-color="#ffe9c0"/>
      <stop offset="0.31" stop-color="#f4ab52"/>
      <stop offset="0.455" stop-color="#c1521a"/>
      <stop offset="0.50" stop-color="#6f1a05"/>
      <stop offset="0.56" stop-color="#d4571a"/>
      <stop offset="0.74" stop-color="#ffb247"/>
      <stop offset="0.90" stop-color="#ffe3ac"/>
      <stop offset="1" stop-color="#fff8ea"/>
    </linearGradient>
    <linearGradient id="smBevel" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffd79a"/>
      <stop offset="0.5" stop-color="#8d2f0b"/>
      <stop offset="1" stop-color="#390d02"/>
    </linearGradient>
    <linearGradient id="smSheenG" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#fff" stop-opacity="0"/>
      <stop offset="0.45" stop-color="#fff" stop-opacity="0.85"/>
      <stop offset="0.55" stop-color="#fff" stop-opacity="0.85"/>
      <stop offset="1" stop-color="#fff" stop-opacity="0"/>
    </linearGradient>
    <filter id="smEmber" x="-25%" y="-45%" width="150%" height="200%">
      <feGaussianBlur stdDeviation="17" result="b"/>
      <feFlood flood-color="#ff6a14" flood-opacity="0.95" result="c"/>
      <feComposite in="c" in2="b" operator="in" result="g"/>
      <feMerge><feMergeNode in="g"/><feMergeNode in="g"/></feMerge>
    </filter>
    <mask id="smMarkMask">
      <text ${common} fill="#ffffff">${t}</text>
    </mask>
  </defs>
  <g>
    <text ${common} fill="none" stroke="#ff7a1e" stroke-width="20" stroke-linejoin="round" filter="url(#smEmber)">${t}</text>
    <text ${common} transform="translate(0,13)" fill="#1a0703" stroke="#1a0703" stroke-width="30" stroke-linejoin="round" paint-order="stroke">${t}</text>
    <text ${common} fill="url(#smBevel)" stroke="#08030a" stroke-width="26" stroke-linejoin="round" paint-order="stroke">${t}</text>
    <text ${common} transform="translate(0,-7)" fill="url(#smMetal)" stroke="#2a0c02" stroke-width="7" stroke-linejoin="round" paint-order="stroke">${t}</text>
    <g mask="url(#smMarkMask)">
      <rect class="sm-sheen" x="-360" y="-40" width="190" height="440" fill="url(#smSheenG)" transform="skewX(-16)"/>
    </g>
  </g>
</svg>`;
}

/* ------------------------------------------------------------------ Menus */

const REPEAT_DELAY = 0.30;
const REPEAT_RATE = 0.115;
const BTNS = ['attack', 'special', 'jump', 'shield', 'grab', 'taunt', 'start'];

export class Menus {
  constructor(root, opts = {}) {
    injectCSS();
    this.root = root;
    this.chars = (opts.characters && opts.characters.length ? opts.characters : []);
    this.input = opts.input || null;
    this.onStart = opts.onStart || null;
    this.onQuit = opts.onQuit || null;

    this.screen = null;
    this._t = 0;
    this._extAt = -1e9;
    this._lt = 0;
    this._starting = false;
    this._lastSel = null;
    this._resSel = 0;

    // per-slot input bookkeeping (pre-allocated, never re-created)
    this.pads = [];
    for (let i = 0; i < 4; i++) {
      const prev = {};
      for (const b of BTNS) prev[b] = false;
      this.pads.push({
        prev, ed: {}, dirX: 0, dirY: 0, tX: 0, tY: 0, pX: 0, pY: 0,
      });
      for (const b of BTNS) this.pads[i].ed[b] = false;
    }

    // slot model
    this.slots = [];
    for (let i = 0; i < 4; i++) {
      this.slots.push({ i, kind: 'empty', declined: false, cursor: i, ready: false, level: 5, owner: -1 });
    }

    this._build();
    this._onResize = () => this._layoutCursors();
    window.addEventListener('resize', this._onResize);

    this._raf = (t) => {
      this._rafId = requestAnimationFrame(this._raf);
      const s = t / 1000;
      const dt = this._lt ? Math.min(0.05, s - this._lt) : 0;
      this._lt = s;
      if (!this.screen) return;
      if (now() - this._extAt < 240) return;      // an external driver is pumping update()
      this._tick(dt, this.input);
    };
    this._rafId = (typeof requestAnimationFrame !== 'undefined') ? requestAnimationFrame(this._raf) : 0;
  }

  /* ----------------------------------------------------------------- DOM */

  _build() {
    this.el = document.createElement('div');
    this.el.className = 'sm-root';
    this.el.innerHTML = `
      <div class="sm-screen sm-title">${this._bgHTML(true)}${this._titleHTML()}</div>
      <div class="sm-screen sm-select">${this._bgHTML(false)}${this._selectHTML()}<div class="sm-flash"></div></div>
      <div class="sm-screen sm-results">${this._bgHTML(false)}${this._resultsHTML()}</div>`;
    this.root?.appendChild(this.el);

    this.elTitle = this.el.querySelector('.sm-title');
    this.elSelect = this.el.querySelector('.sm-select');
    this.elResults = this.el.querySelector('.sm-results');
    this.flashEl = this.el.querySelector('.sm-flash');

    // select refs
    this.gridEl = this.elSelect.querySelector('.sm-grid');
    this.cardEls = Array.from(this.elSelect.querySelectorAll('.sm-ch'));
    this.curEls = Array.from(this.elSelect.querySelectorAll('.sm-cur'));
    this.slotEls = Array.from(this.elSelect.querySelectorAll('.sm-slot')).map((el) => ({
      el,
      emb: el.querySelector('.sm-slot-emb'),
      name: el.querySelector('.sm-slot-name'),
      state: el.querySelector('.sm-slot-state'),
      lastName: '', lastState: '', lastEmb: '',
    }));
    this.goEl = this.elSelect.querySelector('.sm-go');

    // results refs
    this.podiumEl = this.elResults.querySelector('.sm-podium');
    this.optEls = Array.from(this.elResults.querySelectorAll('.sm-opt'));

    this._layoutCursors();
  }

  _bgHTML(embers) {
    let e = '';
    if (embers) {
      for (let i = 0; i < 26; i++) {
        const left = ((i * 37.7) % 100).toFixed(2);
        const dur = (7 + (i % 7) * 1.6).toFixed(2);
        const del = ((i * 0.61) % 9).toFixed(2);
        const dx = (((i * 13) % 11) - 5) * 14;
        const sc = (0.5 + ((i * 7) % 10) / 10).toFixed(2);
        e += `<i class="sm-ember" style="left:${left}%;animation-duration:${dur}s;animation-delay:-${del}s;--dx:${dx}px;transform:scale(${sc})"></i>`;
      }
    }
    return `<div class="sm-bg">
      <div class="sm-bg-grad"></div>
      <div class="sm-bg-conic"></div>
      <div class="sm-bg-bars"></div>
      ${e}
      <div class="sm-bg-scan"></div>
      <div class="sm-bg-vig"></div>
    </div>`;
  }

  _keyRowsHTML(rows, pad) {
    let h = '';
    for (const [lab, keys] of rows) {
      h += `<div class="sm-krow"><span class="sm-klab">${esc(lab)}</span>`;
      for (const k of keys) h += `<span class="sm-key${pad ? ' pad' : ''}">${esc(k)}</span>`;
      h += '</div>';
    }
    return h;
  }

  _titleHTML() {
    return `
      <div class="sm-title-wrap">
        <div class="sm-kicker">LOCAL MULTIPLAYER BRAWLER</div>
        ${wordmarkSVG('SMASH')}
        <div class="sm-sub">FOUR FIGHTERS · ONE PLATFORM · NO MERCY</div>
        <div class="sm-start">PRESS START</div>
      </div>
      <div class="sm-join">
        <div class="sm-card hero">
          <div class="sm-join-hero">Connect an <em>Xbox controller</em><br>and press <em>A</em> to join</div>
          <h4>GAMEPAD</h4>
          ${this._keyRowsHTML(PAD_HELP, true)}
        </div>
        <div class="sm-card">
          <h4>${esc(KEY_HELP[0].label)}</h4>
          ${this._keyRowsHTML(KEY_HELP[0].rows, false)}
        </div>
        <div class="sm-card">
          <h4>${esc(KEY_HELP[1].label)}</h4>
          ${this._keyRowsHTML(KEY_HELP[1].rows, false)}
        </div>
      </div>`;
  }

  _selectHTML() {
    const chars = this.chars;
    let cards = '';
    for (let i = 0; i < Math.max(1, chars.length); i++) {
      const c = chars[i];
      const pal = c?.design?.palette || {};
      const cp = pal.primary || '#ff7a2b';
      const ca = pal.accent || '#ffd166';
      const st = statsOf(c);
      const url = c ? emblemURL(c, 256) : '';
      cards += `
        <div class="sm-ch" style="--d:${(i * 0.08).toFixed(2)}s;--cp:${cp};--ca:${ca};--cg:${rgba(cp, 0.55)}">
          <div class="sm-ch-art" style="${url ? `background-image:url(${url})` : ''}"></div>
          <div class="sm-ch-glow"></div>
          <div class="sm-ch-body">
            <div class="sm-ch-name">${esc(c?.name || 'FIGHTER')}</div>
            <div class="sm-ch-title">${esc(c?.title || '')}</div>
            <div class="sm-ch-arch">${esc(c?.archetype || 'all-round')}</div>
            <div class="sm-stat"><span>WEIGHT</span><div class="sm-track"><div class="sm-fill" style="--v:${st.weight.toFixed(3)};--fd:${(0.3 + i * 0.08).toFixed(2)}s"></div></div></div>
            <div class="sm-stat"><span>SPEED</span><div class="sm-track"><div class="sm-fill" style="--v:${st.speed.toFixed(3)};--fd:${(0.38 + i * 0.08).toFixed(2)}s"></div></div></div>
            <div class="sm-stat"><span>POWER</span><div class="sm-track"><div class="sm-fill" style="--v:${st.power.toFixed(3)};--fd:${(0.46 + i * 0.08).toFixed(2)}s"></div></div></div>
          </div>
        </div>`;
    }

    let cursors = '';
    let slots = '';
    for (let i = 0; i < 4; i++) {
      const pc = PORT_COLORS[i];
      const vars = `--pc:${pc.base};--pchi:${pc.hi};--pcd:${pc.deep};--pc1:${rgba(pc.base, 0.6)}`;
      cursors += `<div class="sm-cur" style="${vars}"><i></i><i></i><i></i><i></i><b>${pc.tag}</b><u>READY</u></div>`;
      slots += `<div class="sm-slot empty" style="${vars}">
          <div class="sm-slot-tag">${pc.tag}</div>
          <div class="sm-slot-emb"></div>
          <div class="sm-slot-name">PRESS A TO JOIN</div>
          <div class="sm-slot-state">WAITING</div>
        </div>`;
    }

    return `
      <div class="sm-head">
        <h2>CHOOSE YOUR FIGHTER</h2>
        <p>MOVE · SELECT · READY UP</p>
      </div>
      <div class="sm-legend">
        <div class="sm-lrow">CONFIRM<span class="sm-key pad">A</span></div>
        <div class="sm-lrow">BACK<span class="sm-key pad">B</span></div>
        <div class="sm-lrow">MY SLOT → CPU<span class="sm-key pad">X</span></div>
        <div class="sm-lrow">ADD / REMOVE CPU<span class="sm-key pad">LB</span></div>
        <div class="sm-lrow">CPU LEVEL (WHEN READY)<span class="sm-key pad">↑↓</span></div>
        <div class="sm-lrow">FIGHT<span class="sm-key pad">START</span></div>
      </div>
      <div class="sm-grid">${cards}<div class="sm-cursors">${cursors}</div></div>
      <div class="sm-go">PRESS START TO FIGHT</div>
      <div class="sm-slots">${slots}</div>`;
  }

  _resultsHTML() {
    return `
      <div class="sm-res-head">RESULTS</div>
      <div class="sm-podium"></div>
      <div class="sm-opts">
        <div class="sm-opt sel" data-k="rematch">REMATCH</div>
        <div class="sm-opt" data-k="select">CHARACTER SELECT</div>
      </div>`;
  }

  /* ------------------------------------------------------------- lifecycle */

  show(screen, data) {
    this._starting = false;
    const target = screen === 'select' ? this.elSelect : screen === 'results' ? this.elResults : this.elTitle;
    for (const el of [this.elTitle, this.elSelect, this.elResults]) el.classList.toggle('on', el === target);
    this.screen = screen === 'select' ? 'select' : screen === 'results' ? 'results' : 'title';
    this._t = 0;

    if (this.screen === 'select') {
      this._resetSlots();
      this.flashEl?.classList.remove('go');
      this._restartAnims(this.elSelect, '.sm-ch, .sm-fill');
      this._layoutCursors();
      this._syncSelectUI(true);
    }
    if (this.screen === 'results') {
      this._resSel = 0;
      this._buildResults(data?.standings || data?.fighters || []);
    }
    if (this.screen === 'title') {
      this._restartAnims(this.elTitle, '.sm-mark, .sm-kicker, .sm-sub, .sm-start, .sm-join');
    }
    // clear stale button edges so a press that opened this screen doesn't leak into it
    this._readEdges(this.input, 0, true);
  }

  hide() {
    this.screen = null;
    for (const el of [this.elTitle, this.elSelect, this.elResults]) el.classList.remove('on');
  }

  dispose() {
    if (this._rafId) cancelAnimationFrame(this._rafId);
    window.removeEventListener('resize', this._onResize);
    this.el?.remove();
  }

  _restartAnims(scope, sel) {
    const list = scope.querySelectorAll(sel);
    for (const n of list) {
      const a = n.style.animation;
      n.style.animation = 'none';
      void n.offsetWidth;
      n.style.animation = a || '';
    }
  }

  _resetSlots() {
    for (let i = 0; i < 4; i++) {
      const s = this.slots[i];
      s.kind = 'empty'; s.declined = false; s.ready = false; s.owner = -1; s.level = 5;
      s.cursor = this.chars.length ? Math.min(i, this.chars.length - 1) : 0;
    }
  }

  _layoutCursors() {
    if (!this.cardEls?.length) return;
    const c0 = this.cardEls[0];
    const w = c0.offsetWidth || 224, h = c0.offsetHeight || 322;
    for (const cur of this.curEls) { cur.style.width = `${w}px`; cur.style.height = `${h}px`; }
    this._cardX = this.cardEls.map((e) => e.offsetLeft);
    this._cardY = this.cardEls.map((e) => e.offsetTop);
  }

  /* ------------------------------------------------------------- input */

  /** Local edge + repeat detection so cadence of update() never matters. */
  _readEdges(input, dt, silent) {
    for (let i = 0; i < 4; i++) {
      const p = input?.players?.[i];
      const st = this.pads[i];
      const down = p?.down;
      for (const b of BTNS) {
        const d = !!(down ? down[b] : false);
        st.ed[b] = silent ? false : (d && !st.prev[b]);
        st.prev[b] = d;
      }
      const dx = p ? (p.dirX | 0) : 0;
      const dy = p ? (p.dirY | 0) : 0;
      st.dirX = 0; st.dirY = 0;
      if (silent) { st.pX = dx; st.pY = dy; st.tX = 0; st.tY = 0; continue; }
      if (dx !== 0) {
        if (dx !== st.pX) { st.tX = REPEAT_DELAY; st.dirX = dx; }
        else { st.tX -= dt; if (st.tX <= 0) { st.tX = REPEAT_RATE; st.dirX = dx; } }
      } else st.tX = 0;
      if (dy !== 0) {
        if (dy !== st.pY) { st.tY = REPEAT_DELAY; st.dirY = dy; }
        else { st.tY -= dt; if (st.tY <= 0) { st.tY = REPEAT_RATE; st.dirY = dy; } }
      } else st.tY = 0;
      st.pX = dx; st.pY = dy;
    }
    return this.pads;
  }

  /** Public entry point, called from main.js each sim tick. */
  update(dt, input) {
    this._extAt = now();
    this._tick(dt, input || this.input);
  }

  _tick(dt, input) {
    if (!this.screen) return;
    const d = Math.min(0.05, Math.max(0, dt || 0));
    this._t += d;
    const pads = this._readEdges(input, d, false);
    if (this.screen === 'title') this._tickTitle(pads, input);
    else if (this.screen === 'select') this._tickSelect(pads, input, d);
    else if (this.screen === 'results') this._tickResults(pads, input);
  }

  _anyPressed(pads, b) {
    for (let i = 0; i < 4; i++) if (pads[i].ed[b]) return i;
    return -1;
  }

  /* --------------------------------------------------------------- title */

  _tickTitle(pads, input) {
    if (this._starting) return;
    for (let i = 0; i < 4; i++) {
      if (pads[i].ed.start || pads[i].ed.attack) {
        Events.emit('ui:confirm', { slot: i, screen: 'title' });
        this.show('select');
        return;
      }
    }
  }

  /* -------------------------------------------------------------- select */

  _participants() {
    let n = 0, humans = 0, unready = 0;
    for (const s of this.slots) {
      if (s.kind === 'cpu') n++;
      else if (s.kind === 'human') { n++; humans++; if (!s.ready) unready++; }
    }
    return { n, humans, unready };
  }

  _freeCharFor(slot) {
    if (!this.chars.length) return 0;
    const taken = new Set();
    for (const s of this.slots) if (s !== slot && s.kind !== 'empty') taken.add(s.cursor);
    for (let i = 0; i < this.chars.length; i++) if (!taken.has(i)) return i;
    return slot.i % this.chars.length;
  }

  _tickSelect(pads, input, dt) {
    if (this._starting) return;
    const nChars = Math.max(1, this.chars.length);

    // auto-claim slots for freshly connected controllers
    for (let i = 0; i < 4; i++) {
      const p = input?.players?.[i];
      const s = this.slots[i];
      if (p?.connected && s.kind === 'empty' && !s.declined) {
        s.kind = 'human'; s.ready = false; s.cursor = this._freeCharFor(s);
        Events.emit('ui:move', { slot: i, screen: 'select' });
      }
      if (!p?.connected && s.kind === 'human') { s.kind = 'empty'; s.ready = false; s.declined = false; }
    }

    for (let i = 0; i < 4; i++) {
      const st = pads[i];
      const p = input?.players?.[i];
      const s = this.slots[i];
      const connected = !!p?.connected;
      if (!connected) continue;

      // rejoin after backing out
      if (s.kind === 'empty') {
        if (st.ed.attack) {
          s.kind = 'human'; s.declined = false; s.ready = false; s.cursor = this._freeCharFor(s);
          Events.emit('ui:confirm', { slot: i, screen: 'select' });
        }
      } else if (!s.ready) {
        if (st.dirX) {
          s.cursor = (s.cursor + st.dirX + nChars) % nChars;
          Events.emit('ui:move', { slot: i, screen: 'select' });
        }
        if (st.ed.attack) { s.ready = true; Events.emit('ui:confirm', { slot: i, screen: 'select' }); }
        if (st.ed.special) {
          s.kind = 'empty'; s.declined = true; s.ready = false; s.owner = -1;
          Events.emit('ui:cancel', { slot: i, screen: 'select' });
        }
        if (st.ed.jump) {
          s.kind = s.kind === 'cpu' ? 'human' : 'cpu';
          s.ready = s.kind === 'cpu';
          Events.emit('ui:confirm', { slot: i, screen: 'select' });
        }
      } else {
        if (st.ed.special) { s.ready = false; Events.emit('ui:cancel', { slot: i, screen: 'select' }); }
        if (st.ed.jump) {
          s.kind = s.kind === 'cpu' ? 'human' : 'cpu';
          s.ready = true;
          Events.emit('ui:confirm', { slot: i, screen: 'select' });
        }
        // a ready player tunes the level of every CPU they own
        if (st.dirY) {
          let changed = false;
          for (const o of this.slots) {
            if (o.kind === 'cpu' && (o.owner === i || o === s)) {
              o.level = clamp(o.level + st.dirY, 1, 9);
              changed = true;
            }
          }
          if (changed) Events.emit('ui:move', { slot: i, screen: 'select' });
        }
      }

      // LB/RB — add a headless CPU, or remove the last one
      if (st.ed.grab) {
        let target = null;
        for (let k = 3; k >= 0; k--) {
          const o = this.slots[k];
          if (o.kind === 'cpu' && o.owner >= 0 && !input?.players?.[k]?.connected) { target = o; break; }
        }
        if (target) {
          target.kind = 'empty'; target.ready = false; target.owner = -1;
          Events.emit('ui:cancel', { slot: i, screen: 'select' });
        } else {
          for (let k = 0; k < 4; k++) {
            const o = this.slots[k];
            if (o.kind === 'empty' && !input?.players?.[k]?.connected) {
              o.kind = 'cpu'; o.ready = true; o.owner = i; o.level = 5; o.cursor = this._freeCharFor(o);
              Events.emit('ui:confirm', { slot: i, screen: 'select' });
              break;
            }
          }
        }
      }
    }

    // start
    const { n, humans, unready } = this._participants();
    const canStart = n >= 2 && humans >= 1 && unready === 0;
    if (this.goEl && this.goEl.classList.contains('on') !== canStart) this.goEl.classList.toggle('on', canStart);

    if (canStart && this._anyPressed(pads, 'start') >= 0) { this._begin(); return; }

    // back to title when nobody is in
    if (n === 0) {
      const b = this._anyPressed(pads, 'special');
      if (b >= 0) {
        Events.emit('ui:cancel', { slot: b, screen: 'select' });
        if (this.onQuit) this.onQuit(); else this.show('title');
        return;
      }
    }

    this._syncSelectUI(false);
  }

  _syncSelectUI(force) {
    if (!this.cardEls || !this.curEls || !this.slotEls) return;
    const nChars = Math.max(1, this.chars.length);
    // which cards are hovered
    for (let c = 0; c < this.cardEls.length; c++) {
      let hot = false;
      for (const s of this.slots) if (s.kind !== 'empty' && s.cursor === c) { hot = true; break; }
      if (this.cardEls[c].classList.contains('hot') !== hot) this.cardEls[c].classList.toggle('hot', hot);
    }

    // cursors
    const seen = [0, 0, 0, 0, 0, 0, 0, 0];
    for (let i = 0; i < 4; i++) {
      const s = this.slots[i];
      const cur = this.curEls[i];
      if (!cur) continue;
      const live = s.kind !== 'empty';
      if (cur.classList.contains('on') !== live) cur.classList.toggle('on', live);
      if (!live) continue;
      const idx = clamp(s.cursor, 0, nChars - 1);
      const off = (seen[idx] || 0); seen[idx] = off + 1;
      const x = (this._cardX?.[idx] ?? idx * 244) + off * 9;
      const y = (this._cardY?.[idx] ?? 0) + off * 9;
      cur.style.transform = `translate3d(${x}px,${y}px,0)`;
      if (cur.classList.contains('ready') !== s.ready) cur.classList.toggle('ready', s.ready);
    }

    // slot panels
    for (let i = 0; i < 4; i++) {
      const s = this.slots[i];
      const ui = this.slotEls[i];
      if (!ui || !ui.name || !ui.state) continue;
      const live = s.kind !== 'empty';
      ui.el.classList.toggle('live', live);
      ui.el.classList.toggle('empty', !live);
      ui.el.classList.toggle('ready', !!s.ready);
      const ch = this.chars[clamp(s.cursor, 0, nChars - 1)];
      const name = live ? (ch?.name || 'FIGHTER') : 'PRESS A TO JOIN';
      const state = !live
        ? (s.declined ? 'PRESS A TO REJOIN' : 'LB ADDS A CPU')
        : (s.kind === 'cpu' ? `CPU · LEVEL ${s.level}` : (s.ready ? 'READY' : 'CHOOSING…'));
      if (name !== ui.lastName) { ui.name.textContent = name; ui.lastName = name; }
      if (state !== ui.lastState) { ui.state.textContent = state; ui.lastState = state; }
      const url = live && ch ? emblemURL(ch, 160) : '';
      if (url !== ui.lastEmb) { ui.lastEmb = url; ui.emb.style.backgroundImage = url ? `url(${url})` : ''; }
    }
  }

  _begin() {
    if (this._starting) return;
    this._starting = true;
    const nChars = Math.max(1, this.chars.length);
    const sel = [];
    for (const s of this.slots) {
      if (s.kind === 'empty') continue;
      const ch = this.chars[clamp(s.cursor, 0, nChars - 1)];
      sel.push({ charId: ch?.id ?? 'ember', slot: s.i, cpu: s.kind === 'cpu' ? s.level : false });
    }
    this._lastSel = sel.map((e) => ({ charId: e.charId, slot: e.slot, cpu: e.cpu }));
    Events.emit('ui:confirm', { screen: 'select', start: true });
    if (this.flashEl) {
      this.flashEl.classList.remove('go');
      void this.flashEl.offsetWidth;
      this.flashEl.classList.add('go');
    }
    this.elSelect.classList.add('leaving');
    setTimeout(() => {
      this.elSelect.classList.remove('leaving');
      this._starting = false;
      this.onStart?.(sel);
    }, 380);
  }

  /* ------------------------------------------------------------- results */

  _buildResults(standings) {
    const list = Array.isArray(standings) ? standings : [];
    let h = '';
    for (let i = 0; i < list.length; i++) {
      const f = list[i];
      const pc = PORT_COLORS[((f?.port | 0) % 4 + 4) % 4];
      const ch = f?.char || { id: f?.charId };
      const url = emblemURL(ch, 160);
      const maxStocks = Math.max(f?.stocks | 0, 3);
      let stocks = '';
      for (let k = 0; k < maxStocks; k++) stocks += `<i class="sm-res-stock${k < (f?.stocks | 0) ? '' : ' gone'}"></i>`;
      const dmg = (f?.damage || 0).toFixed(1);
      h += `<div class="sm-res${i === 0 ? ' win' : ''}" style="--d:${(0.18 + i * 0.11).toFixed(2)}s;--pc:${pc.base};--pchi:${pc.hi};--pcd:${pc.deep};--pc1:${rgba(pc.base, 0.55)}">
        <div class="sm-res-rank">${i + 1}</div>
        <div class="sm-res-emb" style="${url ? `background-image:url(${url})` : ''}"></div>
        ${i === 0 ? '<div class="sm-win-chip">WINNER</div>' : ''}
        <div class="sm-res-name">${esc(f?.name || ch?.id || 'FIGHTER')}</div>
        <div class="sm-res-sub">${pc.tag}${f?.cpu ? ` · CPU ${f.cpu.level ?? ''}` : ''}</div>
        <div class="sm-res-stocks">${stocks}</div>
        <div class="sm-res-stats">
          <div class="sm-res-dmg">${dmg}<small>%</small></div>
          <div class="sm-res-lab">DAMAGE TAKEN</div>
        </div>
      </div>`;
    }
    if (!h) h = '<div class="sm-res" style="--d:.2s"><div class="sm-res-name">NO RESULTS</div></div>';
    this.podiumEl.innerHTML = h;
    this._syncOpts();
  }

  _syncOpts() {
    for (let i = 0; i < this.optEls.length; i++) this.optEls[i].classList.toggle('sel', i === this._resSel);
  }

  _tickResults(pads, input) {
    if (this._starting) return;
    let moved = 0;
    for (let i = 0; i < 4; i++) if (pads[i].dirX) { moved = pads[i].dirX; break; }
    if (moved) {
      const n = this.optEls.length || 1;
      this._resSel = (this._resSel + moved + n) % n;
      this._syncOpts();
      Events.emit('ui:move', { screen: 'results' });
    }
    const a = this._anyPressed(pads, 'attack');
    const st = this._anyPressed(pads, 'start');
    if (a >= 0 || st >= 0) {
      Events.emit('ui:confirm', { screen: 'results' });
      const k = this.optEls[this._resSel]?.dataset?.k || 'select';
      if (k === 'rematch' && this._lastSel && this._lastSel.length >= 2 && this.onStart) {
        this._starting = true;
        const sel = this._lastSel.map((e) => ({ charId: e.charId, slot: e.slot, cpu: e.cpu }));
        this.elResults.classList.add('leaving');
        setTimeout(() => { this.elResults.classList.remove('leaving'); this._starting = false; this.onStart?.(sel); }, 320);
      } else {
        this.show('select');
      }
      return;
    }
    if (this._anyPressed(pads, 'special') >= 0) {
      Events.emit('ui:cancel', { screen: 'results' });
      this.show('select');
    }
  }
}

export default Menus;
