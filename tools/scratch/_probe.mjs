import puppeteer from 'puppeteer-core';
const b = await puppeteer.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--no-sandbox','--enable-unsafe-swiftshader','--use-angle=default']});
const p = await b.newPage();
p.on('pageerror',e=>console.log('PAGEERROR',e.message));
await p.goto('http://127.0.0.1:5173',{waitUntil:'networkidle2'});
await p.waitForFunction('!!window.SMASH');
await p.evaluate(()=>window.SMASH.ready);

const out = await p.evaluate(async ()=>{
  await window.SMASH.scenario('showcase_frost');
  const v = window.SMASH.game.view;
  let model=null;
  (v.scene).traverse(x=>{if(x.isSkinnedMesh && x.name.startsWith('body_')) model=model||x;});
  if(!model) return 'no model';
  const g=model.geometry, pos=g.getAttribute('position'), idx=g.getIndex();
  const slots=['skin','cloth','accent','metal','hair','emissive','eye'];
  // head band: top 20% of the model
  let ymax=-1e9; for(let i=0;i<pos.count;i++) ymax=Math.max(ymax,pos.getY(i));
  const lo = ymax-0.28;
  const res={ymax:+ymax.toFixed(3), band:[+lo.toFixed(3),+ymax.toFixed(3)], slots:{}};
  for(const gr of g.groups){
    const name=slots[gr.materialIndex];
    let mx=-1e9, cnt=0, zAt=0;
    for(let i=gr.start;i<gr.start+gr.count;i++){const vi=idx.getX(i);
      const y=pos.getY(vi); if(y<lo) continue; cnt++;
      const x=pos.getX(vi); if(x>mx){mx=x; zAt=pos.getZ(vi);} }
    if(cnt) res.slots[name]={verts:cnt, maxX:+mx.toFixed(4), zAtMax:+zAt.toFixed(4)};
  }
  return res;
});
console.log(JSON.stringify(out,null,1));
await b.close();
