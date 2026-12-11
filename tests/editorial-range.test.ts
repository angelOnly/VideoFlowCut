import test from "node:test";
import assert from "node:assert/strict";
import { createProjectSnapshot, createEffectCue, createScene } from "@videocut/domain";
import { motionWorkFixture } from "./fixtures/motion-output.js";
import { editorialResolutionRange } from "../packages/edit-application/src/editorial-range.js";

test("长作品内局部问题仅平移局部和接点，源时钟变化退回对象范围", () => {
  const before = createProjectSnapshot({ projectId: "range", name: "范围验证", rootPath: "unused" });
  before.timeline.durationInFrames = 2000;
  before.timeline.items.push({ id: "item", startFrame: 100, endFrame: 1100, sourceStartFrame: 0, sourceEndFrame: 1000 } as never);
  const after = structuredClone(before);
  after.timeline.items[0]!.startFrame += 100; after.timeline.items[0]!.endFrame += 100;
  const finding = { objectId: "item", frameRange: { startFrame: 300, endFrame: 320 } };
  assert.deepEqual(editorialResolutionRange(finding, before, after), { startFrame: 399, endFrame: 421 });
  after.timeline.items[0]!.sourceStartFrame = 10;
  assert.deepEqual(editorialResolutionRange(finding, before, after), { startFrame: 200, endFrame: 1200 });
  assert.deepEqual(editorialResolutionRange({ ...finding, objectId: "unknown" }, before, after), { startFrame: 0, endFrame: 2000 });
  const source = structuredClone(before);
  source.motionWorks = [motionWorkFixture({ id: "work-a", width: source.timeline.width, height: source.timeline.height, fps: 30, frameCount: 600 })];
  source.effectCues.push(createEffectCue({ sceneId: "scene", type: "ManagedMotion", layer: "fullscreen", startFrame: 100, endFrame: 580, sourceStartFrame: 0, sourceEndFrame: 480, workId: "work-a" }));
  const target = structuredClone(source), cue = target.effectCues[0]!;
  cue.startFrame += 100; cue.endFrame += 100;
  const motionFinding = { ...finding, objectId: cue.id };
  assert.deepEqual(editorialResolutionRange(motionFinding, source, target), { startFrame: 399, endFrame: 421 });
  target.motionWorks = [motionWorkFixture({ id: "work-b", width: source.timeline.width, height: source.timeline.height, fps: 24, frameCount: 480 })]; cue.workId = "work-b";
  assert.deepEqual(editorialResolutionRange(motionFinding, source, target), { startFrame: 200, endFrame: 680 }, "作品时钟变化必须扩大复查，不能继续套用旧秒数");
});

test("跨接点工作台问题保留原位换片的坐标，接点移动后复查新版场面", () => {
  const before = createProjectSnapshot({ projectId: "unbound", name: "局部复查", rootPath: "unused" });
  before.timeline.durationInFrames = 768;
  before.scenes.push(createScene({ type: "ExplainerScene", title: "S02", purpose: "出口", startFrame: 220, endFrame: 316 }),
    createScene({ type: "ExplainerScene", title: "S03", purpose: "接入", startFrame: 316, endFrame: 480 }));
  before.timeline.items.push({ id: "shot", assetId: "before", startFrame: 280, endFrame: 316, sourceStartFrame: 0, sourceEndFrame: 36 } as never);
  const after = structuredClone(before);
  after.timeline.items[0]!.assetId = "repaired";
  const finding = { frameRange: { startFrame: 310, endFrame: 321 }, workbenchEvidenceId: "original" };
  assert.deepEqual(editorialResolutionRange(finding, before, after), finding.frameRange);
  after.scenes[0]!.endFrame = after.scenes[1]!.startFrame = 330;
  assert.deepEqual(editorialResolutionRange(finding, before, after), { startFrame: 220, endFrame: 480 });
});
