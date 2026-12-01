import fs from 'node:fs/promises';
import path from 'node:path';
const here=path.dirname(new URL(import.meta.url).pathname.replace(/^\/(?=[A-Za-z]:)/,'')); 
const works=await Promise.all([1,2,3,4,5].map(async n=>JSON.parse(await fs.readFile(path.join(here,'S0'+n+'-work.json'),'utf8'))));
// 用前一场仍在读的右侧位置接住第二场的第一块实拍。
works[1].source=works[1].source.replace("const k=ease(f,20,50),","const k=.85+.15*ease(f,0,36),")
 .replace("rect(at('code'),mix(980,934,c),mix(177,488,c),mix(810,440,c),mix(554,330,c));",
 "const enter=ease(f,0,34);rect(at('code'),mix(982,mix(980,934,c),enter),mix(298,mix(177,488,c),enter),mix(750,mix(810,440,c),enter),mix(185,mix(554,330,c),enter));");
// 接住政策场最后一帧的 1220px 线长，再作展开和收拢。
works[4].source=works[4].source.replace("M(1740,790,c)","M(M(1220,1740,E(f,0,25)),790,c)");
const esc=value=>value.replace(/[-/\\^$*+?.()|[\]{}]/g,'\\$&');
const ranges=[];const images={};const videos={};
const css=[];const parts=[];const scripts=[];let offset=0;
for(let i=0;i<works.length;i++){
 const w=works[i], key='shot'+(i+1), prefix=key+'_';
 const partsMatch=w.source.match(/<main[^>]*>([\s\S]*?)<\/main><script>([\s\S]+?)<\/script>/);
 const cssMatch=w.source.match(/<style>([\s\S]*?)<\/style>/);
 if(!partsMatch||!cssMatch)throw new Error('分场 HTML 结构错误：'+key);
 let [,html,script]=partsMatch;let [,sheet]=cssMatch;
 for(const [,name] of html.matchAll(/\bid="([^"]+)"/g)){
   sheet=sheet.replace(new RegExp('#'+esc(name)+'(?![\\w-])','g'),'#'+prefix+name);
 }
 html=html.replace(/\bid="([^"]+)"/g,(_,name)=>'id="'+prefix+name+'"');
 html=html.replace(/data-vfc-(image|video)-slot="([^"]+)"/g,(_,type,slot)=>'data-vfc-'+type+'-slot="'+prefix+slot+'"');
 sheet=sheet.replace(/(^|})body\{/g,'$1:scope{').replace(/(^|})main\{/g,'$1:scope{');
 css.push('@scope (#'+key+') {'+sheet+'}');
 parts.push('<section id="'+key+'" style="position:absolute;inset:0;display:none">'+html+'</section>');
 script=script.replace('const {config}=window.vfc;','const config={fps:24,durationInFrames:'+w.durationInFrames+'};')
   .replaceAll('document.getElementById(id)','document.getElementById("'+prefix+'"+id)')
   .replace('window.__timelines.main=tl;','return tl;');
 scripts.push('(()=>{'+script+'})()');
 for(const [slot,id] of Object.entries(w.imageBindings))images[prefix+slot]=id;
 for(const [slot,b] of Object.entries(w.videoBindings??{}))videos[prefix+slot]={...b,startFrame:b.startFrame+offset,endFrame:b.endFrame+offset};
 ranges.push({id:key,start:offset,end:offset+w.durationInFrames});offset+=w.durationInFrames;
}
const root='<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0}#vfcroot{position:relative;width:1920px;height:1080px;overflow:hidden}'+css.join('')+'</style></head><body><main id="vfcroot" data-composition-id="main" data-start="0" data-duration="'+offset/24+'" data-width="1920" data-height="1080">'+parts.join('')+'</main><script>const parts=['+scripts.join(',')+']; const ranges='+JSON.stringify(ranges)+'; const state={f:0};const tl=gsap.timeline({paused:true});function render(){const f=Math.min('+String(offset-1)+',Math.round(state.f));ranges.forEach((r,i)=>{const current=f>=r.start&&f<r.end;document.getElementById(r.id).style.display=current?"block":"none";if(current)parts[i].totalTime((f-r.start)/24,false);});}render();tl.to(state,{f:'+offset+',duration:'+offset/24+',ease:"none",onUpdate:render});window.__timelines.main=tl;</script></body></html>';
const work={name:'决定权留在谁手里｜整片视觉',source:root,compositing:'opaque',width:1920,height:1080,fps:24,durationInFrames:offset,imageBindings:images,videoBindings:videos,props:{},creativeBrief:'由同一视觉作者逐场制作。整片维护同一项目时钟，分场源码及本轮实料随制作票逐项登记。'};
await fs.writeFile(path.join(here,'whole-visual.html'),root,'utf8');
await fs.writeFile(path.join(here,'whole-work.json'),JSON.stringify(work,null,2),'utf8');
console.log(JSON.stringify({frames:offset,ranges}));
