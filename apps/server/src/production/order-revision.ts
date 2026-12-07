import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ProjectSnapshot, RevisionRecord, SkillExecutionReport } from "@videocut/contracts";
import { assignmentScopesOverlap } from "../../../../packages/edit-application/src/production-coordination.js";
import { readCreativeCase } from "../../../../references/motion-cases/skillry/tools/creative-library.mjs";
import { readLibraryMechanism } from "../../../../references/motion-cases/skillry/tools/library-store.mjs";
import { sha256File } from "../media-hash.js";
import type { DirectorOrder } from "./author-deliveries.js";
import { MaterialFingerprintMismatch, verifyManagedMediaFingerprint } from "./material-inspection.js";

export type OrderRevisionCheck = {
  status: "safe_to_continue" | "conflict" | "unknown";
  signedRevision: number;
  checkedRevision: number;
  details: string[];
};

type Snapshot = { snapshot: ProjectSnapshot; revision: { number: number } };

function draftInputs(snapshot: ProjectSnapshot, units: NonNullable<DirectorOrder["draftUnits"]>) {
  const ordered = snapshot.scenes.filter(scene => scene.type === "ExplainerScene").sort((a, b) => a.startFrame - b.startFrame);
  return units.map(unit => {
    const index = ordered.findIndex(scene => scene.id === unit.sceneId);
    if (index < 0) return;
    const scene = ordered[index]!;
    return { unit, scene,
      previous: index ? { id: ordered[index - 1]!.id, endFrame: ordered[index - 1]!.endFrame } : null,
      next: ordered[index + 1] ? { id: ordered[index + 1]!.id, startFrame: ordered[index + 1]!.startFrame } : null };
  });
}

export async function classifyOrderRevisionCompatibility(order: DirectorOrder, signed: Snapshot, latest: Snapshot,
  history: Array<Pick<RevisionRecord, "number" | "impact">>, report: SkillExecutionReport): Promise<OrderRevisionCheck> {
  const base = { signedRevision: order.inputRevision, checkedRevision: latest.revision.number };
  const results = (status: OrderRevisionCheck["status"], details: string[]): OrderRevisionCheck => ({ ...base, status, details });
  const before = signed.snapshot, after = latest.snapshot;
  const units = order.draftUnits;
  if (signed.revision.number !== order.inputRevision || base.checkedRevision <= base.signedRevision || !units?.length
    || !order.assignmentId || !order.referenceRequirement || before.project.id !== after.project.id || before.project.rootPath !== after.project.rootPath)
    return results("unknown", ["签发快照、分派或照排依赖无法核对"]);

  const changes = history.filter(entry => entry.number > base.signedRevision && entry.number <= base.checkedRevision).sort((a, b) => a.number - b.number);
  if (changes.length !== base.checkedRevision - base.signedRevision
    || changes.some((entry, index) => !entry.impact || entry.number !== base.signedRevision + index + 1))
    return results("unknown", ["Revision 历史不连续或影响记录缺失"]);

  const conflicts: string[] = [];
  const missing: string[] = [];
  const oldUnits = draftInputs(before, units), newUnits = draftInputs(after, units);
  if (oldUnits.some(unit => !unit)) missing.push("签发版目标场面");
  if (!isDeepStrictEqual(oldUnits, newUnits)) conflicts.push("目标场面、单元范围或相邻接点");
  if (!isDeepStrictEqual(before.speechAsset, after.speechAsset) || !isDeepStrictEqual(before.speechSegments, after.speechSegments)
    || !isDeepStrictEqual(before.speechAlignment, after.speechAlignment)) conflicts.push("旁白声音或时间映射");
  if (!isDeepStrictEqual(before.story, after.story)) conflicts.push("叙事输入");
  if (before.timeline.fps !== after.timeline.fps || before.timeline.width !== after.timeline.width || before.timeline.height !== after.timeline.height)
    conflicts.push("画布或帧率");

  const assetIds = new Set(units.flatMap(unit => unit.assetIds));
  if (before.speechAsset) for (const id of [before.speechAsset.assetId, ...before.speechAsset.segmentAssetIds]) assetIds.add(id);
  const refs = order.inputRefs ?? [];
  const references = [];
  for (const id of refs) {
    if (before.assets.some(asset => asset.id === id)) { assetIds.add(id); continue; }
    if (oldUnits.some(unit => unit?.scene.id === id)) continue;
    const research = report.creativeDecisions.find(decision => decision.id === id && decision.inputRevision != null
      && decision.inputRevision <= base.signedRevision && decision.researchReferences?.length);
    if (research) references.push(...research.researchReferences!);
    else missing.push(`输入引用 ${id}`);
  }

  const affects = (scope: DirectorOrder["scope"]) => assignmentScopesOverlap(before, order.scope, scope)
    || assignmentScopesOverlap(after, order.scope, scope);
  const dependencies = new Set([...assetIds, ...refs]);
  for (const { number, impact } of changes) {
    const objects = [...new Set([...impact.changed, ...impact.moved, ...impact.stale])].filter(id => dependencies.has(id)
      || affects({ kind: "objects", objectIds: [id] }));
    const frames = impact.dirtyRanges.filter(range => affects({ kind: "frames", ...range }));
    if (objects.length || frames.length) conflicts.push(`R${number} ${[...objects, ...frames.map(range => `[${range.startFrame},${range.endFrame})`)].join("、")}`);
    else if (impact.conflicts.length) missing.push(`R${number} 存在未解析的冲突`);
  }
  const files = [];
  for (const id of assetIds) {
    const old = before.assets.find(asset => asset.id === id), current = after.assets.find(asset => asset.id === id);
    if (!old?.sourceHash || !/^[0-9a-f]{64}$/iu.test(old.sourceHash)) { missing.push(`签发版素材 ${id} 的源指纹`); continue; }
    if (!current || old.sourceHash !== current.sourceHash || old.managedPath !== current.managedPath
      || old.status !== current.status || !isDeepStrictEqual(old.metadata, current.metadata)) conflicts.push(`素材 ${id} 的文件身份或元数据`);
    else files.push({ id, path: current.managedPath, hash: current.sourceHash!.toLowerCase() });
  }
  if (conflicts.length) return results("conflict", conflicts);
  if (missing.length) return results("unknown", missing);

  // 确认当前受管字节与签发快照登记的源身份一致。
  for (const file of files) {
    try { await verifyManagedMediaFingerprint(after.project.rootPath, file.path, file.hash); }
    catch (error) {
      if (error instanceof MaterialFingerprintMismatch) conflicts.push(`素材 ${file.id} 的实际源指纹`);
      else missing.push(`素材 ${file.id} 的实际文件`);
    }
  }
  const libraryRoot = resolve(process.cwd(), "references/motion-cases/skillry");
  const catalogue = references.length ? JSON.parse(await readFile(join(libraryRoot, "case-catalogue.json"), "utf8")) as {
    cases: Array<{ case_number: number; media_sha256?: string }>;
  } : undefined;
  for (const reference of references) {
    if (reference.startMs === undefined || reference.endMs === undefined || reference.startMs >= reference.endMs) {
      missing.push(`原片 ${reference.id} 的区间或身份`); continue;
    }
    try {
      const read = reference.kind === "creative" ? readCreativeCase : readLibraryMechanism;
      const { result } = read(libraryRoot, {
        id: reference.id, source_sha256: reference.sourceSha256,
        range: { startMs: reference.startMs, endMs: reference.endMs }, include_storyboard: false
      });
      const video = (result.resources as { video?: { available: boolean; absolute_path?: string } }).video;
      // 案例库版本指纹与媒体字节哈希分别由读卡入口和原片目录固定。
      const expected = catalogue?.cases.find(item => item.case_number === Number(reference.id.split("-")[0]))?.media_sha256;
      if (!video?.available || !video.absolute_path || !expected) missing.push(`原片 ${reference.id} 的实际文件或媒体指纹`);
      else if (await sha256File(video.absolute_path) !== expected) conflicts.push(`原片 ${reference.id} 的实际源指纹`);
    } catch (error) {
      if (error instanceof Error && ["CREATIVE_LIBRARY_STALE", "MOTION_LIBRARY_STALE"].includes(Reflect.get(error, "code")))
        conflicts.push(`原片 ${reference.id} 的资料库版本`);
      else missing.push(`原片 ${reference.id} 的源指纹或采用区间`);
    }
  }
  if (conflicts.length) return results("conflict", conflicts);
  if (missing.length) return results("unknown", missing);
  return results("safe_to_continue", ["目标单元及相邻接点、旁白、画布、素材和签发输入一致，各 Revision 影响均未相交"]);
}
