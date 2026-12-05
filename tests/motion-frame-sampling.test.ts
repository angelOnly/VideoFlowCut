import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import type { Asset } from "@videocut/contracts";
import { MotionFrameCache } from "../packages/media-intelligence/src/motion-frames.js";
import { createMotionStreamEncoder } from "../apps/render-worker/src/motion-stream-encoder.js";
import { motionFixture } from "./fixtures/managed-motion.js";
import { hashMediaFile } from "../packages/edit-application/src/media-intelligence.js";
import { readOutputFrame } from "./fixtures/motion-output.js";
import { runProcess } from "@videocut/speech";
import { recordFramePage, requireFramePageCoverage, type FramePage } from "../packages/edit-application/src/frame-page-evidence.js";
import { sampleFramePage } from "../apps/server/src/frame-sampling.js";
import { inspectComposedFrames } from "../apps/server/src/preview-inspection.js";

test("不等时长画面按显示区间取样，半开终点、非零相位和小数帧率可复现", () => {
  const starts = [80, 120, 160, 210, 500, 555, 920];
  const time = (index: number) => starts[index]!;
  const first = sampleFramePage(starts.length, time, 95, 1095, { sampleFps: 4, limit: 2 });
  const second = sampleFramePage(starts.length, time, 95, 1095, { sampleFps: 4, offset: first.nextOffset! });
  assert.deepEqual([...first.indices, ...second.indices], [0, 3, 5]);
  assert.equal(second.nextOffset, null);
  assert.deepEqual(sampleFramePage(starts.length, time, 95, 1095, { sampleFps: 2.5 }).indices, [0, 3, 5]);
  assert.deepEqual(sampleFramePage(starts.length, time, 95, 1095, { sampleFps: 1000 }).indices, [0, 1, 2, 3, 4, 5, 6]);
});

test("带非零 PTS 的 24fps 合成片从靠后区间一次取图，与从头解码的真实帧一致", async () => {
  const root = await mkdtemp(join(tmpdir(), "vfc-composed-seek-"));
  try {
    const path = join(root, "pts.mkv");
    await runProcess("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=144x96:r=24:d=5",
      "-output_ts_offset", "2.375", "-g", "12", "-c:v", "libx264", path]);
    const actual = await inspectComposedFrames({ projectRoot: root, previewPath: path, revision: 1,
      fromFrame: 100, toFrame: 220, fps: 24, frames: [196, 213, 219] });
    await runProcess("ffmpeg", ["-v", "error", "-i", path, "-vf", "select='eq(n,96)+eq(n,113)+eq(n,119)',scale=w='min(960,iw)':h=-2",
      "-fps_mode", "passthrough", "-q:v", "3", join(root, "expected-%d.jpg")]);
    for (const [i, item] of actual.entries()) assert.deepEqual(await readFile(item.path), await readFile(join(root, `expected-${i + 1}.jpg`)));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("播放器原生帧服务在24fps非零起点与淘汰重读时不跳过毫秒PTS帧",async()=>{
  const root=await mkdtemp(join(tmpdir(),"vfc-native-frame-"));
  try {
    const path=join(root,"output.mkv"),encoder=createMotionStreamEncoder({...motionFixture,width:64,height:64,fps:24,compositing:"alpha"},path);
    for(let frame=0;frame<9;frame++){
      const image=new PNG({width:64,height:64});
      for(let i=0;i<image.data.length;i+=4){image.data[i]=frame%2?240:10;image.data[i+1]=frame*23;image.data[i+3]=255;}
      await encoder.write(image.data);
    }
    await encoder.finish();const hash=await hashMediaFile(path);
    const asset={id:"motion",sourceHash:hash,motion:{frameCount:9,fps:24,width:64,height:64,output:{path:"output.mkv",hash}}} as Asset;
    const cache=new MotionFrameCache(1);
    for(const frame of [2,5,8,1,7]) assert.deepEqual(PNG.sync.read(await cache.get(root,asset,hash,frame)).data,PNG.sync.read(await readOutputFrame(path,frame)).data,`原生帧${frame}必须与从头解码一致`);
  } finally {await rm(root,{recursive:true,force:true});}
});

test("正式帧页按票、作者、遍次与真实分页核验，局部加密页不阻塞已有完整粗查", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "vfc-frame-evidence-"));
  try {
    const owner = { ticket: "creative", projectId: "project", runId: "run", revision: 3,
      assignmentId: "assignment", agentId: "author", pass: "first" as const };
    const source = { sourceId: "130-c01", sourceVersion: "library", sourceHash: "file" };
    const range = { start: 0, end: 2000 };
    const first: FramePage = { owner, ...source, range, sampleFps: 1, offset: 0, total: 2, frames: [{ frame: 0, pts: 0 }] };
    const firstRef = await recordFramePage(workspace, first);
    assert.equal(await recordFramePage(workspace, first), firstRef);
    await assert.rejects(requireFramePageCoverage(workspace, [firstRef], owner, source, range), /续页/);
    await assert.rejects(requireFramePageCoverage(workspace, [firstRef], { ...owner, pass: "reverse" }, source), /遍次/);
    await assert.rejects(requireFramePageCoverage(workspace, [firstRef], { ...owner, agentId: "other" }, source), /作者/);
    const finalRef = await recordFramePage(workspace, { ...first, offset: 1, frames: [{ frame: 30, pts: 30000 }] });
    const closeup = await recordFramePage(workspace, { ...first, sampleFps: null,
      range: { start: 500, end: 700 }, total: 6, frames: [{ frame: 15, pts: 15000 }] });
    assert.equal(await requireFramePageCoverage(workspace, [firstRef, finalRef, closeup], owner, source, range), source.sourceHash);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
