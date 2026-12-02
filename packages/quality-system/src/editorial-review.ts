import { motionWorkForCue } from "@videocut/contracts";
import type { ProductionCompletionScope, EditorialQualityReview, EditorialReviewEvidence, EditorialReviewFinding, EditorialReviewPass, ProjectSnapshot, QualityReport, SkillExecutionReport, ProductionAssignment, ExportArtifact, ReferenceReviewRef } from "@videocut/contracts";
import { avatarBindingMatches, compileVisualComposition, effectBeatRanges, rangesOverlap, resolveCompositionReachability } from "@videocut/domain";
import { motionRootSpanOnTimeline } from "../../contracts/src/frame-rate.js";

export const EDITORIAL_PASSES: EditorialReviewPass[] = ["audio_only", "mute_visual", "audiovisual", "first_viewer", "mode_specific"];

export function evidenceSupportsPass(evidence: Pick<EditorialReviewEvidence, "method" | "pass">): boolean {
  if (evidence.pass === "audio_only") return evidence.method === "audio";
  if (evidence.pass === "mute_visual") return evidence.method === "continuous_video";
  return evidence.method === "audiovisual";
}

/** 仅对声明最终审核的完整新片整片交付启用独立审片门槛。 */
export function requiresEditorialReview(report: SkillExecutionReport): boolean {
  return report.deliveryReviewRequired === true && report.intent === "full_creation" && report.completionScope.kind === "project";
}

/** 文件绑定来自审片任务，观察者必须与独立分派一致。 */
export function deliveryReviewAssignment(production: SkillExecutionReport, review: SkillExecutionReport,
  artifact: ExportArtifact, assignmentId: string | undefined, observer: string | undefined): ProductionAssignment | undefined {
  if (review.intent !== "review_only" || review.deliveryProductionRunId !== production.id
    || production.deliveryArtifactId !== artifact.id || review.deliveryArtifactId !== artifact.id
    || review.baseRevision !== artifact.revision || review.completionScope.kind !== "project" || review.status === "abandoned"
    || !review.loadedSkills.includes("quality-verification")) return undefined;
  const assignment = review.assignments.find(item => item.assignmentId === assignmentId && item.agentId === observer
    && item.scope.kind === "project" && item.inputRevision === artifact.revision && item.responsibilities.includes("review")
    && item.skillIds.includes("quality-verification"));
  if (!assignment || review.assignments.some(item => item.supersedesAssignmentId === assignmentId && item.responsibilities.includes("review"))
    || production.assignments.some(item => item.agentId === observer && item.responsibilities.includes("visual_design"))) return undefined;
  return assignment;
}

export function missingReviewRanges(ranges: Array<{ startFrame: number; endFrame: number }>, startFrame: number, endFrame: number) {
  const missing: Array<{ startFrame: number; endFrame: number }> = [];
  let cursor = startFrame;
  for (const range of [...ranges].sort((a, b) => a.startFrame - b.startFrame)) {
    if (range.endFrame <= cursor || range.startFrame >= endFrame) continue;
    if (range.startFrame > cursor) missing.push({ startFrame: cursor, endFrame: range.startFrame });
    cursor = Math.min(endFrame, Math.max(cursor, range.endFrame));
  }
  if (cursor < endFrame) missing.push({ startFrame: cursor, endFrame });
  return missing;
}

export type VisualReferenceTarget = { identity: ReferenceReviewRef; targetRange: { startFrame: number; endFrame: number } };

/** 对已采用映射逐项核对同版连续观察；后来的存疑或问题会撤销对应范围的通过。 */
export function visualReferenceReviewCoverage(targets: VisualReferenceTarget[], review: EditorialQualityReview | undefined,
  revision: number, evidenceIds?: ReadonlySet<string>, requireCurrentRevision = true) {
  const same = (a: ReferenceReviewRef, b: ReferenceReviewRef) => a.productionRunId === b.productionRunId && a.decisionId === b.decisionId
    && a.sceneId === b.sceneId && a.referenceKind === b.referenceKind && a.referenceId === b.referenceId
    && a.sourceSha256 === b.sourceSha256 && a.targetRole === b.targetRole && a.startMs === b.startMs && a.endMs === b.endMs;
  return targets.map(target => {
    const events = (review?.evidenceRecords ?? []).flatMap(entry => {
      if ((requireCurrentRevision ? entry.revision !== revision : entry.revision > revision) || evidenceIds && !evidenceIds.has(entry.id)
        || !["preview", "workbench", "artifact"].includes(entry.source ?? "preview")
        || entry.method !== "continuous_video" && entry.method !== "audiovisual") return [];
      const reference = entry.referenceReviews?.find(item => same(item, target.identity));
      if (!reference || !reference.originalRelation?.trim() || !reference.actualImplementation?.trim() || !reference.difference?.trim()) return [];
      const parts = review?.applicableEvidence
        ? review.applicableEvidence.filter(part => part.evidenceId === entry.id && part.targetRevision === revision) : [entry];
      return parts.map(part => ({ ...part, outcome: reference.outcome, recordedAt: entry.recordedAt }));
    }).sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
    const confirmed = events.flatMap((event, index) => event.outcome === "confirmed"
      ? missingReviewRanges(events.slice(index + 1).filter(later => later.outcome !== "confirmed"), event.startFrame, event.endFrame) : []);
    return { ...target, missingRanges: missingReviewRanges(confirmed, target.targetRange.startFrame, target.targetRange.endFrame) };
  });
}

export function reviewCoverage(review: EditorialQualityReview | undefined, revision: number, duration: number): NonNullable<QualityReport["editorial"]["coverage"]> {
  return EDITORIAL_PASSES.map((pass) => {
    const evidence = (review?.evidenceRecords ?? []).filter((entry) => entry.pass === pass && evidenceSupportsPass(entry));
    const applicable = review?.applicableEvidence;
    const ranges: Array<{ startFrame: number; endFrame: number }> = evidence.flatMap(entry => {
      const parts: Array<{ startFrame: number; endFrame: number }> = applicable ? applicable.filter(part => part.evidenceId === entry.id && part.targetRevision === revision) : entry.revision === revision ? [entry] : [];
      // 首次观众轮要求同一条原观察及其有效范围覆盖完整视频。
      if (pass === "first_viewer" && (entry.startFrame !== 0 || entry.endFrame !== duration || missingReviewRanges(parts, 0, duration).length)) return [];
      return parts;
    });
    const missingRanges = missingReviewRanges(ranges, 0, duration);
    return { pass, complete: duration > 0 && missingRanges.length === 0, missingRanges };
  });
}

export function openEditorialFindings(review: EditorialQualityReview | undefined): EditorialReviewFinding[] {
  const resolved = new Set((review?.resolutions ?? []).filter((entry) => entry.revision <= review!.revision).map((entry) => entry.findingId));
  return (review?.findings ?? []).filter((finding) => !resolved.has(finding.id));
}

/** 合并全部 Run 的审计；历史问题保留，只有目标 Revision 的证据能补足本版覆盖。 */
export function mergeEditorialReviews(reviews: EditorialQualityReview[], revision: number): EditorialQualityReview | undefined {
  const eligible = reviews.filter((review) => review.revision <= revision).sort((a, b) => a.reviewedAt.localeCompare(b.reviewedAt));
  if (!eligible.length) return undefined;
  const current = eligible.filter((review) => review.revision === revision);
  const unique = <T>(values: T[], key: (value: T) => string): T[] => [...new Map(values.map((value) => [key(value), value])).values()];
  return {
    revision: current.length ? revision : eligible[eligible.length - 1]!.revision,
    passes: [...new Set(current.flatMap((review) => review.passes))],
    previewEvidence: [...new Set(current.flatMap((review) => review.previewEvidence))],
    findings: unique(eligible.flatMap((review) => review.findings.map((finding) => ({ ...finding, revision: finding.revision ?? review.revision }))), (finding) => finding.id),
    evidenceRecords: unique(eligible.flatMap((review) => review.evidenceRecords ?? []), (evidence) => evidence.id),
    resolutions: unique(eligible.flatMap((review) => review.resolutions ?? []), (resolution) => resolution.findingId),
    reviewedAt: eligible[eligible.length - 1]!.reviewedAt
  };
}

/** 显式覆盖声明优先；锚点只作为未声明覆盖时的内容关联。 */
export function cueCoversBeat(snapshot: ProjectSnapshot, cue: ProjectSnapshot["effectCues"][number], beatId: string): boolean {
  const declared = cue.coveredNarrativeBeatIds !== undefined
    ? cue.coveredNarrativeBeatIds.includes(beatId)
    : cue.semanticAnchor.type === "narrative_beat" && cue.semanticAnchor.targetId === beatId;
  return declared && effectBeatRanges(snapshot, beatId, cue.sceneId).some(range => rangesOverlap(range, cue));
}

/** 按计划的实际实现方式对账，素材直放与受管作品共用同一判断。 */
export function hasVisualTreatmentImplementation(treatment: ProjectSnapshot["visualTreatments"][number], candidates: {
  cues: ProjectSnapshot["effectCues"]; cutaways: ProjectSnapshot["cutaways"];
  programs: ProjectSnapshot["explainerPrograms"]; videoItems: ProjectSnapshot["timeline"]["items"];
  snapshot: ProjectSnapshot; ranges: Array<{ startFrame: number; endFrame: number }>;
}): boolean {
  const cues = candidates.cues.filter(cue => (!treatment.sceneId || cue.sceneId === treatment.sceneId)
    && (!treatment.adoptedDecisionRef || cue.authoringInputs?.some(input => input.visualTreatmentId === treatment.id
      && input.adoptedDecisionRef.productionRunId === treatment.adoptedDecisionRef!.productionRunId
      && input.adoptedDecisionRef.decisionId === treatment.adoptedDecisionRef!.decisionId)));
  const programs = candidates.programs.filter(program => !treatment.sceneId || program.sceneId === treatment.sceneId);
  if (treatment.mode === "keep_presenter") {
    const { snapshot, ranges } = candidates;
    const actorItems = snapshot.timeline.items.filter(item => snapshot.assets.some(asset => asset.id === item.assetId && ["video", "actor_video"].includes(asset.kind))
      && (snapshot.timeline.tracks.some(track => track.id === item.trackId && track.name === "Actor / A-roll")
        || snapshot.actorPerformances.some(performance => performance.timelineItemId === item.id && performance.status === "ready")));
    if (candidates.videoItems.some(item => actorItems.some(actor => actor.id === item.id))) return true;
    const actorAssets = new Set(actorItems.map(item => item.assetId));
    return cues.some(cue => {
      const work = motionWorkForCue(snapshot, cue);
      return work?.videoSources.some(source => {
        const span = motionRootSpanOnTimeline(source.startFrame, source.endFrame, work, cue, snapshot.timeline.fps);
        return actorAssets.has(source.assetId) && span.startFrame < span.endFrame && ranges.some(range => rangesOverlap(range, span));
      }) ?? false;
    });
  }
  if (["light_overlay", "remotion"].includes(treatment.mode)) return cues.length > 0 || programs.length > 0;
  if (["b_roll", "cutaway", "evidence"].includes(treatment.mode)) {
    return candidates.cutaways.some(cutaway => cutaway.visualTreatmentId === treatment.id)
      || candidates.videoItems.some(item => (!treatment.sceneId || item.sceneId === treatment.sceneId)
        && treatment.adoptedMaterialAssetIds?.includes(item.assetId)) || cues.length > 0 || programs.length > 0;
  }
  return true;
}

export function productionReconciliation(snapshot: ProjectSnapshot): NonNullable<QualityReport["productionReconciliation"]> {
  const active = resolveCompositionReachability(snapshot);
  const composition = compileVisualComposition(snapshot, active);
  const primaryIds = new Set(composition.primaryCues.map(cue => cue.id));
  return [...snapshot.story.beats].sort((a, b) => a.order - b.order).map((beat) => {
    // 同属一个长 Scene 不代表某个 Cue 实现了这个 Scene 内的每一拍。
    const treatments = snapshot.visualTreatments.filter((entry) => entry.narrativeBeatId === beat.id || (!entry.narrativeBeatId && Boolean(entry.sceneId && beat.sceneIds.includes(entry.sceneId))));
    const cues = snapshot.effectCues.filter((cue) => active.effectCueIds.has(cue.id) && (!cue.visualComposition || primaryIds.has(cue.id)) && cueCoversBeat(snapshot, cue, beat.id));
    const cutaways = snapshot.cutaways.filter((entry) => entry.status === "ready" && treatments.some((treatment) => treatment.id === entry.visualTreatmentId) && active.videoItemIds.has(entry.timelineItemId));
    const programs = snapshot.explainerPrograms.filter((program) => active.explainerProgramIds.has(program.id) && snapshot.narrativeMap?.beats.some((entry) => entry.id === program.narrativeMapBeatId && entry.narrativeBeatId === beat.id));
    const scenes = snapshot.scenes.filter((scene) => beat.sceneIds.includes(scene.id));
    const frameRanges = scenes.flatMap(scene => effectBeatRanges(snapshot, beat.id, scene.id).map(range => ({
      sceneId: scene.id, startFrame: Math.max(scene.startFrame, range.startFrame), endFrame: Math.min(scene.endFrame, range.endFrame)
    })).filter(range => range.startFrame < range.endFrame));
    const inScene = (range: { startFrame: number; endFrame: number }) => scenes.some((scene) => range.startFrame < scene.endFrame && range.endFrame > scene.startFrame);
    const audio = snapshot.audioCues.filter((cue) => cue.status === "ready" && active.audioItemIds.has(cue.timelineItemId) && snapshot.timeline.items.some((item) => item.id === cue.timelineItemId && inScene(item)));
    const structuralGaps: NonNullable<QualityReport["productionReconciliation"]>[number]["structuralGaps"] = [];
    const observationNeeds: string[] = [];
    const gap = (code: typeof structuralGaps[number]["code"], objectIds: string[], message: string, assetIds: string[] = [], candidateEffectCueIds: string[] = []) => structuralGaps.push({
      code, objectIds, assetIds, message, ...(candidateEffectCueIds.length ? { candidateEffectCueIds } : {})
    });
    // Vlog 不被迫补解释计划；只核对该导演实际采用的处理。
    const expectsPlan = snapshot.project.profile === "presenter_motion" || snapshot.project.profile === "visual_explainer"
      || snapshot.project.profile === "hybrid" && scenes.some(scene => ["PresenterScene", "ExplainerScene"].includes(scene.type));
    if (!treatments.length && expectsPlan) gap("missing_treatment", [beat.id, ...beat.sceneIds], "没有明确关联本 Beat 的视觉计划；检查是否遗漏，不能把共用 Scene 当成逐拍计划。");
    const connected = new Set<string>();
    const overlapsBeat = (range: { startFrame: number; endFrame: number }, sceneId: string) => effectBeatRanges(snapshot, beat.id, sceneId).some(target => rangesOverlap(target, range));
    const videoItems = snapshot.timeline.items.filter(item => active.videoItemIds.has(item.id) && !!item.sceneId && beat.sceneIds.includes(item.sceneId)
      && (composition.nativeVisibleRanges.get(item.id) ?? []).some(range => overlapsBeat(range, item.sceneId!)));
    for (const item of videoItems) connected.add(item.assetId);
    for (const cutaway of cutaways) if (overlapsBeat(cutaway, cutaway.hostSceneId)) connected.add(cutaway.assetId);
    for (const program of programs) for (const id of program.assetIds) connected.add(id);
    for (const cue of cues) {
      if (!overlapsBeat(cue, cue.sceneId)) continue;
      const work = motionWorkForCue(snapshot, cue);
      if (work) {
        for (const image of work.imageSources) connected.add(image.assetId);
        for (const video of work.videoSources) {
          const range = motionRootSpanOnTimeline(video.startFrame, video.endFrame, work, cue, snapshot.timeline.fps);
          if (range.startFrame < range.endFrame && overlapsBeat(range, cue.sceneId)) connected.add(video.assetId);
        }
      }
      for (const binding of cue.assetBindings) {
        const asset = snapshot.assets.find(entry => entry.id === binding.assetId);
        if (asset) connected.add(binding.assetId);
      }
    }
    for (const treatment of treatments) {
      if (treatment.status === "stale") gap("stale_treatment", [treatment.id], `${treatment.id} 需要重新确认失效视觉计划。`);
      else {
        if (!hasVisualTreatmentImplementation(treatment, { cues, cutaways, programs, videoItems, snapshot, ranges: frameRanges })) {
          const candidates = snapshot.effectCues.filter(cue => (!treatment.sceneId || cue.sceneId === treatment.sceneId)
            && frameRanges.some(range => range.sceneId === cue.sceneId && rangesOverlap(range, cue)));
          gap("missing_implementation", [treatment.id], `${treatment.id} 未发现明确关联的有效视觉实现。`, [], candidates.map(cue => cue.id));
        }
        if (["quiet", "keep_presenter"].includes(treatment.mode) && !treatment.quietReason) observationNeeds.push(`${treatment.id} 需要说明人物保持或留白如何服务观看。`);
      }
      const missing = (treatment.adoptedMaterialAssetIds ?? []).filter(id => !connected.has(id));
      if (missing.length) gap("material_not_connected", [treatment.id], `${treatment.id} 已采用展示资料尚未连接：${missing.join("、")}。`, missing);
      if (treatment.adoptedMaterialAssetIds?.some(id => connected.has(id))) observationNeeds.push(`${treatment.id} 资料绑定已存在；仍需实际观察出现、可读性、遮挡及摘读准确性。`);
      // 只检查当前明确需要的人物范围；闲置生成源和空数组不制造全文人物缺项。
      for (const use of treatment.presenterUses ?? []) {
        const ranges: Array<{ startFrame: number; endFrame: number }> = [];
        for (const performance of snapshot.actorPerformances) {
          const item = snapshot.timeline.items.find(entry => entry.id === performance.timelineItemId);
          if (!item || performance.status !== "ready" || performance.sourceBinding?.presenterUseId !== use.id
            || !avatarBindingMatches(snapshot, performance, item)) continue;
          if (!item.disabled) ranges.push(...(composition.nativeVisibleRanges.get(item.id) ?? []));
          for (const cue of snapshot.effectCues.filter(entry => active.effectCueIds.has(entry.id))) {
            const motion = motionWorkForCue(snapshot, cue);
              for (const source of motion?.videoSources ?? []) {
                if (source.assetId !== item.assetId) continue;
                const { startFrame, endFrame } = motionRootSpanOnTimeline(source.startFrame, source.endFrame, motion!, cue, snapshot.timeline.fps);
                if (endFrame <= startFrame) continue;
                const sourceStartFrame = Math.round(source.sourceStartMs * snapshot.timeline.fps / 1000
                  + (cue.sourceStartFrame ?? 0) + startFrame - cue.startFrame - source.startFrame * snapshot.timeline.fps / motion!.fps);
                const sourceEndFrame = sourceStartFrame + endFrame - startFrame;
                if (sourceEndFrame <= Math.round(source.sourceEndMs * snapshot.timeline.fps / 1000)
                  && avatarBindingMatches(snapshot, performance, { ...item, startFrame, endFrame, sourceStartFrame, sourceEndFrame })) ranges.push({ startFrame, endFrame });
              }
          }
        }
        if (missingReviewRanges(ranges, use.startFrame, use.endFrame).length) {
          gap("missing_implementation", [treatment.id, use.id], `${use.id} 的当前出镜范围尚未由声画匹配的人物源完整实现。`);
        }
      }
    }
    const hasTimedBeat = snapshot.speechSegments.some(segment => segment.semanticUnitIds.some(id => beat.semanticUnitIds.includes(id)) && snapshot.speechAsset?.timing.segments.some(timing => timing.speechSegmentId === segment.id));
    if (!hasTimedBeat && treatments.length) observationNeeds.push("当前仅能按 Scene 粗范围关联，不能证明资料在正确语句出现。");
    const needs = [...structuralGaps.map(entry => entry.message), ...observationNeeds];
    return { beatId: beat.id, title: beat.title, frameRanges, treatmentIds: treatments.map((entry) => entry.id), staleTreatmentIds: treatments.filter((entry) => entry.status === "stale").map((entry) => entry.id), linkedEffectCueIds: cues.map((entry) => entry.id), linkedCutawayIds: cutaways.map((entry) => entry.id), linkedExplainerProgramIds: programs.map((entry) => entry.id), sceneAudioCueIds: audio.map((entry) => entry.id), sceneCaptionIds: snapshot.timeline.captions.filter(inScene).map((entry) => entry.id), sceneIds: beat.sceneIds, structuralGaps, connectedMaterialAssetIds: [...connected], observationNeeds, needs };
  });
}

/** 收口只消费结构缺项；字幕等对象不会反向承担整段旧视觉计划。 */
export function completionReconciliationBlockers(snapshot: ProjectSnapshot, scope: ProductionCompletionScope): string[] {
  const selected = new Set(scope.kind === "objects" ? scope.objectIds : []);
  // 失效对象也保留真实引用；不能只用当前有效对象集合而漏掉本次待修的作品。
  const affectedCues = snapshot.effectCues.filter(cue => {
    const work = motionWorkForCue(snapshot, cue);
    return selected.has(cue.id) || !!cue.workId && selected.has(cue.workId) || cue.visualComposition?.replacesActorItemIds.some(id => selected.has(id))
      || cue.assetBindings.some(binding => selected.has(binding.assetId))
      || [...(work?.imageSources ?? []), ...(work?.videoSources ?? [])].some(source => selected.has(source.assetId));
  });
  return productionReconciliation(snapshot).flatMap(entry => {
    if (scope.kind === "beats" && !scope.beatIds.includes(entry.beatId)) return [];
    if (scope.kind === "frames" && !entry.sceneIds.some(sceneId => effectBeatRanges(snapshot, entry.beatId, sceneId).some(range => rangesOverlap(range, scope)))) return [];
    const selectedImplementation = affectedCues.some(cue => cueCoversBeat(snapshot, cue, entry.beatId))
      || snapshot.cutaways.some(cutaway => (selected.has(cutaway.id) || selected.has(cutaway.timelineItemId) || selected.has(cutaway.assetId)) && Boolean(cutaway.visualTreatmentId && entry.treatmentIds.includes(cutaway.visualTreatmentId)))
      || snapshot.explainerPrograms.some(program => selected.has(program.id) && snapshot.narrativeMap?.beats.some(beat => beat.id === program.narrativeMapBeatId && beat.narrativeBeatId === entry.beatId));
    return entry.structuralGaps.filter(gap => scope.kind !== "objects" || entry.sceneIds.some(id => selected.has(id))
      || gap.objectIds.some(id => selected.has(id)) || gap.assetIds.some(id => selected.has(id)) || selectedImplementation).map(gap => `${gap.code}：${gap.message}`);
  });
}
