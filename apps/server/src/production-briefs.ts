import { basename, dirname, resolve } from "node:path";
import type { createApplication } from "@videocut/application";
import type { SkillExecutionReport } from "@videocut/contracts";
import { readRuntimeConfig } from "@videocut/project-overview";
import { readCreativeCase } from "../../../references/motion-cases/skillry/tools/creative-library.mjs";
import { libraryOrigin } from "./library-origin.js";
import { wholeFilmProductionScenes } from "../../../packages/edit-application/src/production-coordination.js";
import { missingReviewRanges } from "../../../packages/quality-system/src/editorial-review.js";

export function productionSkillsRoot(distributionDirectory?: string) {
  if (!distributionDirectory) return resolve(process.cwd(), ".agents/skills");
  const parent = dirname(distributionDirectory);
  const runtimeRoot = basename(parent) === "candidates" ? dirname(parent) : parent;
  return resolve(runtimeRoot, "..", "skills");
}

type ProductionStatus = Awaited<ReturnType<ReturnType<typeof createApplication>["readProductionStatus"]>>;

/** 待办摘要不打开原片、展开稿件或加载全片参考对照；出票时仍读取完整协调视图。 */
export function productionCoordinationSummary(status: ProductionStatus, run: SkillExecutionReport,
  app: ReturnType<typeof createApplication>) {
  const project = app.readProject(status.projectId, status.revision).snapshot;
  const actions = (status.progress?.actionable ?? []).map(action => {
    const unit = status.unitHandoffs?.find(item => item.sceneId === action.sceneId && item.unitId === action.unitId);
    const scene = project.scenes.find(item => item.id === action.sceneId);
    const ids = unit?.draft?.assets.map(binding => binding.assetId) ?? scene?.assetIds ?? [];
    const assigned = run.assignments.find(assignment => assignment.assignmentId === action.assignmentId);
    return { ...action, assignmentId: assigned?.assignmentId, agentId: assigned?.agentId,
      recipient: { agentId: assigned?.agentId, assignmentId: assigned?.assignmentId,
        responsibility: action.responsibility ?? assigned?.responsibilities[0] },
      hasAvailableAssets: ids.some(id => project.assets.some(asset => asset.id === id)) };
  });
  const sceneHandoffs = wholeFilmProductionScenes(project).map(({ id: sceneId, startFrame, endFrame }) => {
    const units = (status.unitHandoffs ?? []).filter(unit => unit.sceneId === sceneId);
    const drafts = units.flatMap(unit => unit.draft && !["returned", "waiting_for_draft"].includes(unit.status) ? [unit.draft] : []);
    const accepted = units.flatMap(unit => unit.status === "accepted" && unit.draft ? [unit.draft] : [])
      .sort((a, b) => a.startFrame - b.startFrame);
    return { sceneId, startFrame, endFrame, units: units.map(unit => ({ sceneId: unit.sceneId, unitId: unit.unitId,
      status: unit.status, draftId: unit.draft?.id })), acceptanceOverlaps: accepted.some((unit, index) =>
      index > 0 && unit.startFrame < accepted[index - 1]!.endFrame), missingDraftRanges: missingReviewRanges(drafts, startFrame, endFrame),
      missingAcceptanceRanges: missingReviewRanges(accepted, startFrame, endFrame) };
  });
  return { sceneHandoffs, projectId: status.projectId, runId: run.id, revision: status.revision, auditVersion: run.auditVersion,
    state: status.progress?.state ?? "blocked", actions, waiting: status.progress?.waiting ?? [], blocked: status.progress?.blocked ?? [],
    exports: status.progress?.state === "completed" ? status.files.exports.filter(file => file.artifactId === run.deliveryArtifactId) : [] };
}

/** 协调视图只投影项目事实与可读取原件。 */
export async function productionCoordinationView(status: ProductionStatus, run: SkillExecutionReport, _skillsRoot: string,
  app: ReturnType<typeof createApplication>, draftId?: string) {
  const progress = status.progress;
  const actionable = (progress?.actionable ?? []).filter(action => !draftId || action.draftId === draftId);
  const project = app.readProject(status.projectId, status.revision).snapshot;
  const projectRoot = app.getProjectRoot(status.projectId);
  const webOrigin = readRuntimeConfig().http.webOrigin;
  const needsReferences = (code: string) => ["COLLECT_WHOLE_FILM_WORK", "FINDING_PENDING", "OBSERVATION_PENDING", "DELIVERY_REVIEW_PENDING",
    "VISUAL_AUTHOR_REVIEW_PENDING", "VISUAL_AUTHOR_REVISION_REQUIRED", "REFERENCE_REVIEW_PENDING"].includes(code);
  const editorial = actionable.some(action => action.code === "FINDING_PENDING")
    ? await app.readEditorialQualityReview({ projectId: status.projectId, revision: status.revision }) : undefined;
  const references = project.timeline.durationInFrames && actionable.some(action => needsReferences(action.code))
    ? await app.readRevisionReferenceComparisons(status.projectId, status.revision,
      { startFrame: 0, endFrame: project.timeline.durationInFrames }) : [];
  const deliveryAction = actionable.find(action => action.code === "DELIVERY_REVIEW_PENDING");
  const deliveryReferences = deliveryAction?.artifactId ? (await app.readProductionStatus(status.projectId,
    { referenceArtifactId: deliveryAction.artifactId })).referenceComparisons : undefined;
  const actions = actionable.map(action => {
    const unit = status.unitHandoffs?.find(item => item.sceneId === action.sceneId && item.unitId === action.unitId);
    const draft = unit?.draft;
    const reference = draft?.reference;
    const study = reference && run.creativeDecisions.find(item => item.id === reference.researchDecisionId);
    const trial = unit?.comparison?.trialSource;
    let proof;
    if (trial) {
      try {
        const job = app.trackJob(trial.proofJobId);
        if (job.status === "succeeded" && job.projectId === status.projectId && job.result?.previewHash === trial.previewHash
          && typeof job.result.previewPath === "string") {
          proof = { path: resolve(projectRoot, job.result.previewPath), projectRange: trial.projectRange, previewHash: trial.previewHash };
        }
      } catch {
        // 历史校样未能读回时，保留当前对照与已固定的其他原件。
      }
    }
    // 完整创意主参考来自仓库案例库。指纹变化须回原作者核对。
    let original;
    let inputError: string | undefined;
    if (reference?.kind === "creative" && ["UNIT_WAITING_FOR_COMPARISON", "UNIT_WAITING_FOR_CREATIVE_REVIEW",
      "UNIT_WAITING_FOR_VISUAL"].includes(action.code)) {
      try {
        const result = readCreativeCase(resolve(process.cwd(), "references/motion-cases/skillry"), {
          id: reference.id, source_sha256: reference.sourceSha256,
          range: { startMs: reference.startMs, endMs: reference.endMs }, include_storyboard: false,
          preview_origin: libraryOrigin()
        });
        const video = (result.result.resources as { video?: { available: boolean; absolute_path?: string } }).video;
        if (!video?.available || !video.absolute_path) throw new Error("参考原片不可读取，请续接原创意作者");
        original = { previewUrl: result.result.preview_url, path: video.absolute_path };
      } catch (error) {
        inputError = error instanceof Error ? error.message : String(error);
      }
    }
    const assigned = run.assignments.find(assignment => assignment.assignmentId === action.assignmentId);
    const scene = project.scenes.find(scene => scene.id === action.sceneId);
    const assets = (draft?.assets ?? scene?.assetIds.map(assetId => ({ assetId })))?.map(binding => {
      const asset = project.assets.find(item => item.id === binding.assetId);
      return { ...binding, path: asset && resolve(projectRoot, asset.managedPath) };
    });
    const applicableReferences = action.code === "DELIVERY_REVIEW_PENDING" ? deliveryReferences ?? [] : references;
    const activeReviewReferences = needsReferences(action.code) ? applicableReferences.filter(item =>
      (action.scope.kind !== "frames" || (item.targetRange.startFrame < action.scope.endFrame && item.targetRange.endFrame > action.scope.startFrame))
      && (!action.sceneId || item.identity.sceneId === action.sceneId)
      && (!action.referenceReview || item.identity.sceneId === action.referenceReview.sceneId
        && item.identity.referenceId === action.referenceReview.referenceId
        && item.identity.sourceSha256 === action.referenceReview.sourceSha256
        && item.identity.targetRole === action.referenceReview.targetRole
        && item.identity.startMs === action.referenceReview.startMs && item.identity.endMs === action.referenceReview.endMs)) : undefined;
    const referenceUnits = activeReviewReferences?.map(entry => {
      const accepted = status.unitHandoffs?.find(unit => unit.status === "accepted" && unit.sceneId === entry.identity.sceneId
        && unit.unitId === entry.unitId && unit.draft?.reference.id === entry.identity.referenceId
        && unit.draft.reference.sourceSha256 === entry.identity.sourceSha256
        && unit.draft.reference.startMs === entry.identity.startMs && unit.draft.reference.endMs === entry.identity.endMs);
      return { reference: entry, original: { path: entry.mediaPath, previewUrl: entry.mediaUrl && new URL(entry.mediaUrl, libraryOrigin()).href },
        draft: accepted?.draft, comparison: accepted?.comparison,
        assets: accepted?.draft?.assets.map(binding => {
          const asset = project.assets.find(item => item.id === binding.assetId);
          return { ...binding, path: asset && resolve(projectRoot, asset.managedPath) };
        }) };
    });
    const playback = new URL(webOrigin);
    playback.searchParams.set("projectId", status.projectId);
    playback.searchParams.set("productionRunId", run.id);
    playback.searchParams.set("revision", String(status.revision));
    if (action.scope.kind === "frames") {
      playback.searchParams.set("fromFrame", String(action.scope.startFrame));
      playback.searchParams.set("toFrame", String(action.scope.endFrame));
    }
    const beats = action.scope.kind === "beats" ? new Set(action.scope.beatIds) : undefined;
    const sceneInputs = action.code === "STORY_BEAT_SCENE_MISSING" ? {
      beats: project.story.beats.filter(beat => beats?.has(beat.id)),
      speechTiming: project.speechAsset?.timing,
      speechSegments: project.speechSegments.map(({ id, text, semanticUnitIds }) => ({ id, text, semanticUnitIds })),
      mainScenes: project.scenes.filter(item => item.type === "ExplainerScene"),
      fps: project.timeline.fps,
      availableAssets: project.assets.filter(asset => asset.status === "ready" && ["video", "image"].includes(asset.kind))
        .map(asset => ({ id: asset.id, path: resolve(projectRoot, asset.managedPath), metadata: asset.metadata }))
    } : undefined;
    const exportFile = action.artifactId && status.files.exports.find(file => file.artifactId === action.artifactId);
    return {
      ...action,
      assignmentId: assigned?.assignmentId, agentId: assigned?.agentId,
      recipient: { agentId: assigned?.agentId, assignmentId: assigned?.assignmentId,
        responsibility: action.responsibility ?? assigned?.responsibilities[0] },
      inputError,
      inputs: { draft, reference, original, assets, scene, ...sceneInputs, comparison: unit?.comparison, review: unit?.review, proof,
        ...(study && reference ? { selection: {
          decision: study.decision, rationale: study.rationale,
          observations: study.researchReferences?.filter(item => item.id === reference.id && item.kind === reference.kind
            && item.sourceSha256 === reference.sourceSha256 && item.startMs !== undefined && item.endMs !== undefined
            && item.startMs < reference.endMs && reference.startMs < item.endMs)
        } } : {}),
        ...(inputError ? { referenceProblem: inputError } : {}),
        ...(["VISUAL_DESIGN_PENDING", "ADOPTION_PENDING"].includes(action.code) ? {
          acceptedUnits: status.unitHandoffs?.filter(item => item.status === "accepted" && (!scene || item.sceneId === scene.id))
        } : {}),
        ...(action.code === "COLLECT_WHOLE_FILM_WORK" ? { delivery: status.preparation?.directWholeFilm?.delivery,
          creativeDrafts: status.unitHandoffs?.flatMap(item => item.status === "accepted" && item.draft ? [item.draft] : []),
          trials: status.unitHandoffs?.flatMap(item => {
            const source = item.status === "accepted" ? item.comparison?.trialSource : undefined;
            const work = source && project.motionWorks?.flatMap(work => [work, ...(work.previousVersions ?? [])])
              .find(work => work.definitionHash === source.definitionHash);
            return source ? [{ ...source, definitionPath: work && resolve(projectRoot, work.definitionPath) }] : [];
          }) } : {}),
        ...(needsReferences(action.code) ? { adoptedWork: status.work.adopted,
          referenceUnits,
          playback: { url: playback.href, revision: status.revision, scope: action.scope },
          findings: editorial?.findings.filter(finding => action.relatedRefs?.includes(finding.id)),
          artifact: exportFile ? { ...exportFile, path: resolve(projectRoot, exportFile.path) } : undefined,
          references: activeReviewReferences, confirmedComparisons: status.unitHandoffs?.filter(item => item.status === "accepted"
            && (!action.sceneId || item.sceneId === action.sceneId))
            .map(item => ({ draft: item.draft, comparison: item.comparison })) } : {}) }
    };
  });
  const draftSceneId = draftId ? status.unitHandoffs?.find(unit => unit.draft?.id === draftId)?.sceneId : undefined;
  const scenes = wholeFilmProductionScenes(project).filter(scene => !draftId || scene.id === draftSceneId);
  const sceneHandoffs = scenes.map(({ id: sceneId, startFrame, endFrame }) => {
    const units = (status.unitHandoffs ?? []).filter(unit => unit.sceneId === sceneId);
    const drafts = units.flatMap(unit => unit.draft && !["returned", "waiting_for_draft"].includes(unit.status) ? [unit.draft] : []);
    const accepted = units.flatMap(unit => unit.status === "accepted" && unit.draft ? [unit.draft] : [])
      .sort((a, b) => a.startFrame - b.startFrame);
    return { sceneId, startFrame, endFrame, units: draftId ? units.filter(unit => unit.draft?.id === draftId) : units,
      acceptanceOverlaps: accepted.some((unit, index) =>
      index > 0 && unit.startFrame < accepted[index - 1]!.endFrame), missingDraftRanges: missingReviewRanges(drafts, startFrame, endFrame),
      missingAcceptanceRanges: missingReviewRanges(accepted, startFrame, endFrame) };
  });
  return { sceneHandoffs, projectId: status.projectId, runId: run.id, revision: status.revision, auditVersion: run.auditVersion,
    state: progress?.state ?? "blocked", actions, waiting: progress?.waiting ?? [], blocked: progress?.blocked ?? [],
    exports: progress?.state === "completed" ? status.files.exports.filter(file => file.artifactId === run.deliveryArtifactId) : [] };
}
