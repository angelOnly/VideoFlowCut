import '../../../plugins/videoflowcut/scripts/background-processes.mjs';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {renderManagedMotion} from '../../../apps/render-worker/src/motion-renderer.ts';
import {prepareMotionVideos,hashMotionFile} from '../../../apps/render-worker/src/motion-video.ts';
const dir=fileURLToPath(new URL('./',import.meta.url));
const data=JSON.parse(await readFile(join(dir,'inputs.json'),'utf8'));
const work=JSON.parse(await readFile(join(dir,'bindings.json'),'utf8'));
const source=await readFile(join(dir,'decision.html'),'utf8');
work.source=source;
data.projectRoot=join(dir,data.projectRoot);
const assets=new Map(data.assets.map(a=>[a.id,a]));
const imageData={};
for(const [slot,id] of Object.entries(work.imageBindings)){
  imageData[slot]='data:image/png;base64,'+(await readFile(join(data.projectRoot,assets.get(id).managedPath))).toString('base64');
}
const bindings=[];
for(const [slot,entry] of Object.entries(work.videoBindings)){
  const asset=assets.get(entry.assetId);
  const hash=await hashMotionFile(join(data.projectRoot,asset.managedPath));
  bindings.push({...entry,slot,hash,managedPath:asset.managedPath});
}
const provider=await prepareMotionVideos(data.projectRoot,dir,work,bindings,undefined,undefined,join(data.projectRoot,".cache","visual-author-independent-fhd"));
const output=await renderManagedMotion(work,dir,imageData,provider,undefined,[],undefined,undefined,undefined,{concurrency:2});

console.log(output.previewPath);
