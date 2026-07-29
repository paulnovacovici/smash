import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
const id = process.argv[2] || 'frost';
const b = await puppeteer.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,
  args:['--no-sandbox','--enable-unsafe-swiftshader','--use-angle=default','--hide-scrollbars'],
  defaultViewport:{width:900,height:900,deviceScaleFactor:1}});
const p = await b.newPage();
p.on('pageerror',e=>console.log('PAGEERROR',e.message));
await p.goto('http://127.0.0.1:5173',{waitUntil:'networkidle2'});
await p.waitForFunction('!!window.SMASH');
await p.evaluate(()=>window.SMASH.ready);
await p.evaluate((sc)=>window.SMASH.scenario(sc,{azimuth:96,orbit:0,elevation:2,distMul:0.34,headFrac:0.4}), 'showcase_'+id);
await p.evaluate(()=>{
  // hide weapons/props so the face is not behind a staff shaft
  window.SMASH.game.view.scene.traverse(o=>{
    if (o.isMesh && /prop|weapon|_outline/.test(o.name||'')) o.visible=false;
    if (o.parent && /grip/i.test(o.parent.name||'')) o.visible=false;
  });
  const v=window.SMASH.game.view;
  for (const m of (v.models||v.fighters||[])) {}
});
await new Promise(r=>setTimeout(r,700));
const buf = await p.screenshot({type:'png'});
fs.writeFileSync(`shots/r2_face2_${id}.png`, buf);
console.log('ok');
await b.close();
