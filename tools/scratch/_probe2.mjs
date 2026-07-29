import puppeteer from 'puppeteer-core';
const b = await puppeteer.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--no-sandbox','--enable-unsafe-swiftshader','--use-angle=default']});
const p = await b.newPage();
p.on('pageerror',e=>console.log('PAGEERROR',e.message));
await p.goto('http://127.0.0.1:5173',{waitUntil:'networkidle2'});
await p.waitForFunction('!!window.SMASH');
await p.evaluate(()=>window.SMASH.ready);
const out = await p.evaluate(async ()=>{
  await window.SMASH.scenario('showcase_frost');
  let model=null;
  window.SMASH.game.view.scene.traverse(x=>{if(x.isSkinnedMesh && x.name.startsWith('body_')) model=model||x;});
  const g=model.geometry, pos=g.getAttribute('position'), idx=g.getIndex();
  const slots=['skin','cloth','accent','metal','hair','emissive','eye'];
  const res={};
  for(const gr of g.groups){
    const name=slots[gr.materialIndex];
    // only vertices on the FRONT half (x>0.02) and in the head band (y>1.50)
    let ylo=1e9,yhi=-1e9,cnt=0,xhi=-1e9;
    for(let i=gr.start;i<gr.start+gr.count;i++){const vi=idx.getX(i);
      const y=pos.getY(vi), x=pos.getX(vi);
      if(y<1.50||x<0.02) continue; cnt++;
      if(y<ylo)ylo=y; if(y>yhi)yhi=y; if(x>xhi)xhi=x; }
    if(cnt) res[name]={n:cnt, y:[+ylo.toFixed(3),+yhi.toFixed(3)], maxX:+xhi.toFixed(3)};
  }
  return res;
});
console.log(JSON.stringify(out));
await b.close();
