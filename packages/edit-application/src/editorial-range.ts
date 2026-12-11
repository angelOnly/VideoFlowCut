import type { EditorialReviewFinding, ProjectSnapshot } from "@videocut/contracts";
import { motionWorkForCue } from "@videocut/contracts";
import { motionSourceRange } from "../../contracts/src/frame-rate.js";
import { missingReviewRanges } from "../../quality-system/src/editorial-review.js";

const objects = (snapshot: ProjectSnapshot) => [...snapshot.effectCues, ...snapshot.cutaways, ...snapshot.scenes, ...snapshot.timeline.items, ...snapshot.timeline.captions];
type FrameRange = NonNullable<EditorialReviewFinding["frameRange"]>;

// 素材替换不改变项目坐标，源裁切和受管作品时钟需要单独比较。
function clock(entry: ReturnType<typeof objects>[number], snapshot: ProjectSnapshot) {
  if ("type" in entry && entry.type === "ManagedMotion") {
    const cue = entry as ProjectSnapshot["effectCues"][number];
    const work = motionWorkForCue(snapshot, cue);
    return [cue.type, cue.motion, work && motionSourceRange(cue, work, snapshot.timeline.fps), work?.fps, work?.frameCount];
  }
  if ("sourceStartFrame" in entry) return [entry.sourceStartFrame, entry.sourceEndFrame];
  return ["type" in entry ? entry.type : undefined];
}

function localWorkbenchRange(range: FrameRange, before: ProjectSnapshot, after: ProjectSnapshot, full: FrameRange): FrameRange {
  if (before.timeline.fps !== after.timeline.fps || range.endFrame > before.timeline.durationInFrames) return full;
  const overlaps = (entry: FrameRange) => entry.startFrame < range.endFrame && entry.endFrame > range.startFrame;
  const scenes = before.scenes.filter(scene => scene.type === "ExplainerScene" && overlaps(scene));
  const mapped = scenes.map(scene => after.scenes.find(next => next.id === scene.id && next.type === scene.type));
  if (!mapped.length || mapped.some(scene => !scene)) return full;
  const current = mapped.filter(scene => scene !== undefined);
  const startFrame = Math.min(...current.map(scene => scene.startFrame));
  const endFrame = Math.max(...current.map(scene => scene.endFrame));
  const boundaries = (snapshot: ProjectSnapshot) => [
    ...snapshot.scenes.filter(scene => scene.type === "ExplainerScene"),
    ...snapshot.cutaways, ...snapshot.timeline.items, ...snapshot.effectCues.filter(cue => cue.type === "ManagedMotion")
  ].filter(overlaps).map(entry => [
      entry.id, entry.startFrame, entry.endFrame, "trackId" in entry ? entry.trackId : null,
      "sceneId" in entry ? entry.sceneId : "hostSceneId" in entry ? entry.hostSceneId : null, clock(entry, snapshot)
    ]).sort((left, right) => String(left[0]).localeCompare(String(right[0])));
  // 原主场面须实际覆盖问题范围，空档不能靠总时长推断。
  if (missingReviewRanges(scenes, range.startFrame, range.endFrame).length) return full;
  if (range.endFrame <= full.endFrame && JSON.stringify(boundaries(before)) === JSON.stringify(boundaries(after))) return range;
  return startFrame < endFrame && startFrame >= 0 && endFrame <= full.endFrame ? { startFrame, endFrame } : full;
}

/** 复用旧坐标，复查证据由审片人从新版取得。 */
export function editorialResolutionRange(finding: Pick<EditorialReviewFinding, "objectId" | "frameRange" | "workbenchEvidenceId">, before: ProjectSnapshot, after: ProjectSnapshot) {
  const full = { startFrame: 0, endFrame: after.timeline.durationInFrames };
  const range = finding.frameRange;
  if (!finding.objectId) return range && finding.workbenchEvidenceId ? localWorkbenchRange(range, before, after, full) : full;
  const old = objects(before).find(entry => entry.id === finding.objectId);
  const current = objects(after).find(entry => entry.id === finding.objectId);
  if (!current) return full;
  if (!old || !range || before.timeline.fps !== after.timeline.fps || old.endFrame - old.startFrame !== current.endFrame - current.startFrame
    || range.startFrame < old.startFrame || range.endFrame > old.endFrame) return { startFrame: current.startFrame, endFrame: current.endFrame };
  if (JSON.stringify(clock(old, before)) !== JSON.stringify(clock(current, after))) return { startFrame: current.startFrame, endFrame: current.endFrame };
  const offset = current.startFrame - old.startFrame;
  // 保留两端一帧接点，以实际新版本连续证据检查问题及接管边界。
  return { startFrame: Math.max(0, range.startFrame + offset - 1), endFrame: Math.min(after.timeline.durationInFrames, range.endFrame + offset + 1) };
}
