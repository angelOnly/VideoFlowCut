import { requireFramePageCoverage, type FramePageOwner } from "./frame-page-evidence.js";
import { fullReferenceDraftSections, fullReferenceObservationSections, legacyFullReferenceObservationSections } from "../../contracts/src/production-unit-handoff.js";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, stat, unlink, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { extname, join, resolve } from "node:path";
import type { ProductionAssignment, ProductionCoordinationIssue, ProductionUnitDraft, ProductionUnitHandoffEvent, ProjectSnapshot, SkillExecutionReport } from "@videocut/contracts";
import { DomainError } from "@videocut/domain";
import { referenceTemplateSchema, productionUnitHandoffSchema, parseStoredReferenceTemplate, isReferenceTemplateV2, referenceMappingMetadataSchema, normalizeTemplateForComparison, type DeviationApproval, type ProductionUnitHandoffInput, type ReferenceTemplateV2, type StoredReferenceTemplate } from "../../contracts/src/production-unit-handoff.js";
import { missingReviewRanges } from "../../quality-system/src/editorial-review.js";
import type { ReferenceManifest, ReferenceScene } from "./opendesign-reference-package.mjs";
import { performanceErrors, probe, templateReplicationIssues } from "./opendesign-reference-package.mjs";
import { visualScopeSceneIds } from "./visual-design-revisions.js";
import { requireReferencePlayback } from "./reference-playback.js";
import { resolveAssignmentOwnership } from "./production-coordination.js";

type Scene = ProjectSnapshot["scenes"][number];
type Responsibility = "creative_research" | "visual_design" | "motion_research";
const videoComparison = /^\.(?:mp4|m4v|mov|webm|ogv)$/iu;
const imageComparison = /^\.(?:jpeg|jpg|png|webp)$/iu;

export function requiresVisualReferenceUnits(report: SkillExecutionReport, snapshot: ProjectSnapshot): boolean {
  return report.intent === "full_creation" && snapshot.project.profile !== "vlog";
}

export function missingMarkdownSections(body: string, headings: readonly string[]): string[] {
  const sections = new Map<string, string>();
  const markers = [...body.matchAll(/^#{1,6}[ \t]+(.+?)[ \t]*\r?$/gmu)];
  for (const [index, marker] of markers.entries()) {
    sections.set(marker[1]!, body.slice(marker.index + marker[0].length, markers[index + 1]?.index).trim());
  }
  return headings.filter(heading => !sections.get(heading));
}

function unitModeAllowed(report: SkillExecutionReport, snapshot: ProjectSnapshot, mode: unknown): boolean {
  return requiresVisualReferenceUnits(report, snapshot) ? mode === "full_reference"
    : report.intent === "local_edit" && mode === "local_mechanism";
}

function invalid(message: string): never {
  throw new DomainError(message, "PRODUCTION_UNIT_HANDOFF_INVALID");
}

function assignmentCoversUnit(assignment: ProductionAssignment, snapshot: ProjectSnapshot, scene: Scene,
  range: { startFrame: number; endFrame: number }): boolean {
  const scope = assignment.scope;
  if (scope.kind === "project") return true;
  if (scope.kind === "frames") return range.startFrame >= scope.startFrame && range.endFrame <= scope.endFrame;
  if (scope.kind === "beats") return scope.beatIds.some(id => scene.narrativeBeatIds.includes(id));
  return visualScopeSceneIds(snapshot, scope.objectIds).includes(scene.id);
}

export function unitHandoffOwners(report: SkillExecutionReport, snapshot: ProjectSnapshot, scene: Scene,
  range: { startFrame: number; endFrame: number }, role: Responsibility) {
  const owner = resolveAssignmentOwnership(snapshot, report.assignments, role, { kind: "frames", ...range });
  return owner.status === "resolved" && assignmentCoversUnit(owner.assignment, snapshot, scene, range) ? [owner.assignment] : [];
}

export function unitDraftMatchesSnapshot(draft: ProductionUnitDraft, snapshot: ProjectSnapshot): boolean {
  const scene = snapshot.scenes.find(item => item.id === draft.sceneId);
  return !!scene && draft.startFrame >= scene.startFrame && draft.endFrame <= scene.endFrame
    && draft.assets.every(source => snapshot.assets.some(asset => asset.id === source.assetId
      && asset.status === "ready" && asset.sourceHash === source.sourceHash));
}

export function readUnitHandoffs(report: SkillExecutionReport, snapshot: ProjectSnapshot, scenes: readonly Scene[]) {
  return scenes.flatMap((scene): ReturnType<typeof readUnitHandoff>[] => {
    const drafts = new Map<string, ProductionUnitDraft>();
    for (const event of report.unitHandoffs ?? []) {
      if (event.action === "submit_draft" && event.draft.sceneId === scene.id) drafts.set(event.draft.unitId, event.draft);
    }
    if (!drafts.size) return [readUnitHandoff(report, snapshot, scene)];
    return [...drafts.values()].map(draft => readUnitHandoff(report, snapshot, scene, draft.unitId));
  });
}

// 差异绑定同一场面、原片、作者和半开帧段，防止旧批准用于新的改编。
function deviationMatches(report: SkillExecutionReport, draft: Pick<ProductionUnitDraft,
  "sceneId" | "unitId" | "reference" | "assignmentId" | "startFrame" | "endFrame">,
  deviation: NonNullable<NonNullable<ProductionUnitDraft["template"]>["deviations"]>[number], receipt: DeviationApproval) {
  const { researchDecisionId, ...reference } = draft.reference;
  const { startFrame, endFrame } = deviation.targetRange ?? {};
  return deviation.confirmed && receipt.projectId === report.projectId && receipt.runId === report.id
    && receipt.creativeAssignmentId === draft.assignmentId && receipt.decision.outcome === "approved"
    && report.assignments.some(owner => owner.assignmentId === receipt.directorAssignmentId
      && owner.agentId === receipt.directorAgentId && owner.responsibilities.includes("director"))
    && receipt.decision.progressId === deviation.approvalProgressId
    && startFrame !== undefined && endFrame !== undefined
    && startFrame >= draft.startFrame && startFrame < endFrame && endFrame <= draft.endFrame
    && isDeepStrictEqual(receipt.request, { sceneId: draft.sceneId, unitId: draft.unitId, reference,
      elementId: deviation.elementId, original: deviation.original, replacement: deviation.replacement,
      targetRange: deviation.targetRange });
}

function draftTemplateIssues(template: StoredReferenceTemplate, draft: Pick<ProductionUnitDraft, "reference" | "startFrame" | "endFrame" | "assets" | "materialTrial">,
  snapshot: ProjectSnapshot) {
  const errors: string[] = [];
  if (isReferenceTemplateV2(template)) {
    const { trialEvidence } = template.migrationReview;
    if (template.research.referenceId !== draft.reference.id || template.research.sourceSha256 !== draft.reference.sourceSha256)
      errors.push("A 的原片 ID 或指纹与正式研究不符");
    if (!trialEvidence || !draft.materialTrial || trialEvidence.path !== draft.materialTrial.path
      || trialEvidence.sha256 !== draft.materialTrial.sha256)
      errors.push("E 与固定实料试用不一致");
  }
  return errors.concat(templateReplicationIssues({ ...template, startMs: draft.reference.startMs, endMs: draft.reference.endMs, targetRange: draft },
    draft.assets.map(binding => ({ ...binding, kind: snapshot.assets.find(asset => asset.id === binding.assetId)?.kind,
      sourceRanges: binding.sourceRange ? [binding.sourceRange] : [] }))));
}

type ReviewEvent = Extract<ProductionUnitHandoffEvent, { action: "review_comparison" }>;
type ComparisonEvent = Extract<ProductionUnitHandoffEvent, { action: "submit_comparison" }>;

export function validateReferenceReviewCoverage({ draft, review, comparison }: {
  draft: ProductionUnitDraft; review: ReviewEvent; comparison: ComparisonEvent;
}): string[] {
  const { id: _id, draftId, operationId: _operationId, ...input } = review;
  if (!productionUnitHandoffSchema.safeParse(input).success) return ["冻结复核记录的字段不合法"];
  const invalidLink = comparison.draftId !== draft.id || draftId !== draft.id
    || review.comparisonId !== comparison.id || review.assignmentId !== draft.assignmentId
    || review.inputRevision < Math.max(draft.inputRevision, comparison.inputRevision);
  if (invalidLink) return ["复核与当前原稿、对照、作者或版本不符"];
  const first = comparison.timeMapping[0];
  const last = comparison.timeMapping.at(-1);
  const { startMs, endMs } = review.observedRange;
  const full = !!first && !!last && startMs <= first.fileMs && endMs === last.fileMs;
  const v2 = draft.template && isReferenceTemplateV2(draft.template) ? draft.template : undefined;
  const finding = review.finding;
  const validFinding = finding && finding.sourceMs >= draft.reference.startMs && finding.sourceMs < draft.reference.endMs
    && finding.projectFrame >= draft.startFrame && finding.projectFrame < draft.endFrame;
  if (!first || !last || startMs < comparison.stillRange.startMs || endMs > last.fileMs || startMs > endMs
    || startMs === endMs && review.outcome !== "inconclusive"
    || review.outcome === "confirmed" && (!full || !v2 && startMs !== first.fileMs || (v2 || draft.materialTrial) && finding)
    || review.outcome === "issue" && !validFinding || v2 && finding && !validFinding) {
    return ["确认须完整观察连续对照，问题须定位原片和本片"];
  }
  if (!v2) return [];
  const { elementReviews, relationReviews } = review;
  if (!elementReviews?.length || !relationReviews) return ["V2 复核须提交逐元素及逐关系记录"];
  const required = new Set(v2.templateElements.filter(item => item.required).map(item => item.elementId));
  for (const relation of v2.relations) for (const id of relation.elementIds) required.add(id);
  const errors: string[] = [];
  const seenElements = new Set<string>();
  const seenRelations = new Set<string>();
  for (const item of elementReviews) {
    const id = item.elementId;
    const element = v2.templateElements.find(entry => entry.elementId === id);
    const target = v2.substitutions.find(entry => entry.elementId === id)
      ?? v2.deviations?.find(entry => entry.elementId === id && entry.confirmed);
    if (seenElements.has(id) || !element || !target || !reviewRangeFits(item, element.sourceRange, target.targetRange))
      errors.push(`复核元素 ${id} 重复、未采用或超出范围`);
    seenElements.add(id);
  }
  for (const id of required) if (!seenElements.has(id)) errors.push(`缺少元素 ${id} 的复核`);
  for (const item of relationReviews) {
    const id = item.relationId;
    const relation = v2.relations.find(entry => entry.relationId === id);
    if (seenRelations.has(id) || !relation || !reviewRangeFits(item, relation.sourceRange, relation.targetRange)
      || item.outcome === "confirmed" && (!isDeepStrictEqual(item.sourceRange, relation.sourceRange)
        || !isDeepStrictEqual(item.targetRange, relation.targetRange))) errors.push(`复核关系 ${id} 重复或范围不符`);
    seenRelations.add(id);
  }
  for (const relation of v2.relations) if (!seenRelations.has(relation.relationId))
    errors.push(`缺少关系 ${relation.relationId} 的复核`);
  const items = [...elementReviews, ...relationReviews];
  const hasIssue = items.some(item => item.outcome === "weakened" || item.outcome === "missing");
  if (items.some(item => (item.outcome === "weakened" || item.outcome === "missing") && (!item.impact || !item.correction))
    || hasIssue && review.outcome !== "issue"
    || review.outcome === "confirmed" && items.some(item => item.outcome !== "confirmed")
    || review.outcome === "inconclusive" && full && !items.some(item => item.outcome === "inconclusive"))
    errors.push("逐项结论、观看影响、修正要求或整体结论不一致");
  return errors;
}

function reviewRangeFits({ sourceRange, targetRange }: NonNullable<ReviewEvent["elementReviews"]>[number]
  | NonNullable<ReviewEvent["relationReviews"]>[number], source: ReviewEvent["observedRange"],
  target: { startFrame: number; endFrame: number }) {
  return sourceRange.startMs >= source.startMs && sourceRange.startMs < sourceRange.endMs && sourceRange.endMs <= source.endMs
    && targetRange.startFrame >= target.startFrame && targetRange.startFrame < targetRange.endFrame && targetRange.endFrame <= target.endFrame;
}

export function readUnitHandoff(report: SkillExecutionReport, snapshot: ProjectSnapshot, scene: Scene, unitId?: string) {
  const events = [...(report.unitHandoffs ?? [])].reverse();
  const submission = events.find(item => item.action === "submit_draft"
    && item.draft.sceneId === scene.id && item.draft.unitId === unitId);
  const draft = submission?.action === "submit_draft" ? submission.draft : undefined;
  const creative = unitHandoffOwners(report, snapshot, scene, draft ?? scene, "creative_research");
  const visual = unitHandoffOwners(report, snapshot, scene, draft ?? scene, "visual_design");
  const response = draft && events.find(item => (item.action === "accept_draft" || item.action === "return_draft") && item.draftId === draft.id);
  const latestComparison = events.find(item => item.action === "submit_comparison" && item.draftId === draft?.id);
  const comparison = latestComparison?.action === "submit_comparison" && visual.some(owner => owner.assignmentId === latestComparison.assignmentId)
    ? latestComparison : undefined;
  const recordedReview = comparison?.action === "submit_comparison" ? events.find(item => item.action === "review_comparison"
    && item.comparisonId === comparison.id && item.assignmentId === draft?.assignmentId) : undefined;

  let review = recordedReview?.action === "review_comparison" ? recordedReview : undefined;
  const base = { sceneId: scene.id, unitId, draft, comparison, review };
  if (!draft) return { ...base, status: "waiting_for_draft" as const, assignmentId: creative[0]?.assignmentId, gap: undefined,
    nextAction: "续接创意作者提交本单元的本片正文与素材绑定" };
  if (!unitModeAllowed(report, snapshot, draft.mode) || !draft.reference || !unitDraftMatchesSnapshot(draft, snapshot)
    || !creative.some(owner => owner.assignmentId === draft.assignmentId)) {
    return { ...base, status: "waiting_for_draft" as const, assignmentId: creative[0]?.assignmentId,
      gap: "原稿的采用方式、参考、范围、素材或作者与当前任务不符",
      nextAction: "按当前输入重新提交该单元" };
  }
  if (draft.mode === "full_reference") {
    const issues: string[] = [];
    try {
      const template = parseStoredReferenceTemplate(draft.template);
      issues.push(...draftTemplateIssues(template, draft, snapshot));
      for (const deviation of template.deviations ?? []) {
        if (!draft.deviationApprovals?.some(receipt => deviationMatches(report, draft, deviation, receipt)))
          issues.push(`元素 ${deviation.elementId} 缺少有效的改编批准回执`);
      }
    } catch {
      issues.push("冻结稿缺少有效的版本化结构模板");
    }
    if (issues.length) return { ...base, status: "waiting_for_draft" as const, assignmentId: creative[0]?.assignmentId,
      gap: `场面 ${scene.id} 单元 ${draft.unitId}：${issues.join("；")}`,
      nextAction: "续接原创意作者按当前输入重新提交该单元" };
  }
  if (response?.action === "return_draft") return { ...base, status: "returned" as const,
    assignmentId: draft.assignmentId, gap: response.gap, sourceMs: response.sourceMs, projectFrame: response.projectFrame, impact: response.impact,
    nextAction: "续接创意作者补稿，需要时补材或重选原段，补完后重新交视觉试摆" };
  if (draft.mode === "full_reference") {
    const reviewIssues = comparison && review ? validateReferenceReviewCoverage({ draft, comparison, review }) : [];
    if (reviewIssues.length) {
      review = undefined;
      base.review = undefined;
    }
    const mappedDuration = comparison ? comparison.timeMapping.at(-1)!.fileMs - comparison.timeMapping[0]!.fileMs : 0;
    const expectedDuration = (draft.endFrame - draft.startFrame) * 1000 / snapshot.timeline.fps;
    const revision = events.find(event => event.action === "revise_comparison"
      && event.draftId === draft.id && event.comparisonId === comparison?.id
      && review?.action === "review_comparison" && event.reviewId === review.id);
    if (!comparison || Math.abs(mappedDuration - expectedDuration) > 1 || revision || review?.action === "review_comparison" && review.outcome === "issue") {
      const finding = revision?.action === "revise_comparison"
        ? { sourceMs: revision.sourceMs, projectFrame: revision.projectFrame, gap: revision.gap, impact: revision.impact }
        : review?.action === "review_comparison" ? review.finding : undefined;
      return { ...base, status: "waiting_for_comparison" as const, assignmentId: comparison?.assignmentId ?? visual[0]?.assignmentId,
        ...finding, gap: finding ? `${finding.gap}。影响：${finding.impact}` : undefined,
        nextAction: "由视觉作者交回完整动态对照，原稿理解有误时退回创意作者" };
    }
    if (review?.action !== "review_comparison" || review.outcome !== "confirmed") {
      return { ...base, status: "waiting_for_creative_review" as const, assignmentId: draft.assignmentId,
        gap: reviewIssues.join("；") || review?.observation,
        nextAction: "由原创意作者连续查看当前对照并登记复核" };
    }
  }
  if (response?.action === "accept_draft" && response.sourceMs >= draft.reference.startMs && response.sourceMs < draft.reference.endMs
    && visual.some(owner => owner.assignmentId === response.assignmentId)
    && (draft.mode !== "full_reference" || comparison?.action === "submit_comparison" && review?.action === "review_comparison"
      && response.comparisonId === comparison.id && response.reviewId === review.id
      && response.assignmentId === comparison.assignmentId && response.comparisonSha256 === comparison.comparisonSha256
      && response.comparisonPath === comparison.comparisonPath)) {
    return { ...base, status: "accepted" as const, assignmentId: response.assignmentId, receipt: response,
      nextAction: "沿同版原稿完成正式视觉编排，将回执和试摆依据纳入本场制作包" };
  }
  return { ...base, status: "waiting_for_visual" as const, gap: undefined, assignmentId: comparison?.assignmentId ?? visual[0]?.assignmentId,
    nextAction: draft.mode === "full_reference" ? "由视觉作者查看同版对照并正式接件" : "由视觉作者试摆并接件" };
}

type DraftSubmission = Extract<ProductionUnitHandoffInput, { action: "submit_draft" }>;

function observedReferenceGap(report: SkillExecutionReport, current: ProjectSnapshot, scene: Scene,
  target: { startFrame: number; endFrame: number }, source: DraftSubmission["reference"], submitting = false): string | undefined {
  const phase = source.kind === "creative" ? "creative_research" : "motion_research";
  const research = report.creativeDecisions.find(item => item.id === source.researchDecisionId && item.phase === phase);
  // 已冻结的观察保留原作者。提交新稿须由当前负责人承接，正式采用另核对接替链。
  const owners = submitting ? unitHandoffOwners(report, current, scene, target, phase)
    : report.assignments.filter(assignment => assignment.responsibilities.includes(phase) && assignmentCoversUnit(assignment, current, scene, target));
  if (!research || research.researchOutcome !== "researched"
    || !visualScopeSceneIds(current, research.objectIds).includes(scene.id)
    || !owners.some(owner => owner.assignmentId === research.assignmentId)) {
    return `参考 ${source.id} 缺少覆盖本片 ${target.startFrame}–${target.endFrame} 帧的实际研究决定`;
  }
  const ranges = (research.researchReferences ?? []).flatMap(item => item.kind === source.kind && item.id === source.id
    && item.sourceSha256 === source.sourceSha256 && item.observedRelation?.trim() && item.startMs !== undefined && item.endMs !== undefined
    ? [{ startFrame: item.startMs, endFrame: item.endMs }] : []);
  const missing = missingReviewRanges(ranges, source.startMs, source.endMs);
  if (missing.length) {
    return `参考 ${source.id} 缺少实际原片观察：${missing.map(range => `${range.startFrame}–${range.endFrame} ms`).join("、")}`;
  }
}

export async function verifyReferenceObservation(workspaceRoot: string, watchEvidence: ReferenceTemplateV2["research"]["watchEvidence"],
  reference: Parameters<typeof requireReferencePlayback>[1],
  referenceTicket?: { requirement: "visual" | "original_speed"; owner: Omit<FramePageOwner, "pass"> },
  previousDraft?: ProductionUnitDraft, previousAuthorId?: string) {
  const reverseRefs = watchEvidence.reverseAudit?.evidenceRefs;
  const passes = [
    { pass: "first" as const, evidence: watchEvidence, refs: watchEvidence.evidenceRefs.filter(id => !reverseRefs?.includes(id)) },
    ...(watchEvidence.reverseAudit ? [{ pass: "reverse" as const, evidence: watchEvidence.reverseAudit, refs: reverseRefs! }] : [])
  ];
  const prior = previousDraft?.reference;
  const priorWatch = previousDraft?.template && "research" in previousDraft.template
    && previousAuthorId === referenceTicket?.owner.agentId
    && prior?.id === reference.referenceId && prior.sourceSha256 === reference.sourceSha256
    && prior.startMs === reference.range.startMs && prior.endMs === reference.range.endMs
    ? previousDraft.template.research.watchEvidence : undefined;
  let sourceHash: string | undefined;
  for (const { pass, evidence, refs } of passes) {
    if (referenceTicket?.requirement === "visual") {
      if (evidence.mode !== "sampled_frames") invalid("纯视觉票须按实际帧页提交首遍及反查");
      sourceHash = await requireFramePageCoverage(workspaceRoot, refs, { ...referenceTicket.owner, pass },
        { sourceId: reference.referenceId, sourceVersion: reference.sourceSha256, sourceHash },
        { start: reference.range.startMs, end: reference.range.endMs },
        priorWatch ? {
          // 原分派可以变化，但帧页仍须属于同一项目、Run 和实际作者。
          owner: { projectId: referenceTicket.owner.projectId, runId: referenceTicket.owner.runId,
            agentId: referenceTicket.owner.agentId, assignmentId: previousDraft!.assignmentId, pass },
          refs: pass === "reverse" ? priorWatch.reverseAudit?.evidenceRefs ?? []
            : priorWatch.evidenceRefs.filter(ref => !priorWatch.reverseAudit?.evidenceRefs.includes(ref))
        } : undefined);
    } else {
      if (evidence.mode === "sampled_frames") invalid("抽帧稿须引用正式纯视觉票");
      await requireReferencePlayback(workspaceRoot, reference, refs);
    }
    for (const excerpt of evidence.playbackExcerpts ?? []) {
      if (!refs.includes(excerpt.evidenceRef)) invalid("短段播放须引用本遍实际回执");
      await requireReferencePlayback(workspaceRoot, { ...reference, range: excerpt.range }, [excerpt.evidenceRef], true);
    }
  }
}

export async function buildUnitHandoffEvent(report: SkillExecutionReport, inputSnapshot: ProjectSnapshot,
  current: ProjectSnapshot, input: ProductionUnitHandoffInput, directory: string,
  hashFile: (path: string) => Promise<string>, workspaceRoot: string, approvals: readonly DeviationApproval[] = [],
  referenceTicket?: { requirement: "visual" | "original_speed"; owner: Omit<FramePageOwner, "pass"> }): Promise<ProductionUnitHandoffEvent> {
  const reviewedComparison = input.action === "review_comparison"
    ? report.unitHandoffs?.find(event => event.action === "submit_comparison" && event.id === input.comparisonId)
    : undefined;
  const draftId = input.action === "review_comparison"
    ? reviewedComparison?.action === "submit_comparison" ? reviewedComparison.draftId : undefined
    : input.action === "submit_draft" ? undefined : input.draftId;
  const previous = report.unitHandoffs?.find(event => event.action === "submit_draft" && event.draft.id === draftId);
  const submitted = previous?.action === "submit_draft" ? previous.draft : undefined;
  const sceneId = input.action === "submit_draft" ? input.sceneId : submitted?.sceneId;
  const scene = current.scenes.find(item => item.id === sceneId);
  const inputScene = inputSnapshot.scenes.find(item => item.id === sceneId);
  const range = input.action === "submit_draft" ? input : submitted;
  if (!scene || !inputScene || !range || range.startFrame < scene.startFrame || range.endFrame > scene.endFrame
    || inputScene.startFrame !== scene.startFrame || inputScene.endFrame !== scene.endFrame || range.startFrame >= range.endFrame) {
    invalid("找不到该交件对应的当前场面与有效单元帧段");
  }
  const role = input.action === "submit_draft" || input.action === "review_comparison" ? "creative_research" : "visual_design";
  const assignment = unitHandoffOwners(report, current, scene, range, role).find(item => item.assignmentId === input.assignmentId);
  if (!assignment || input.inputRevision < (assignment.inputRevision ?? report.baseRevision)) invalid("本次交件与当前作者分派或输入版本不符");

  if (input.action === "submit_draft") {
    if (!unitModeAllowed(report, current, input.mode)) invalid("完整解说新片的主要单元须使用完整参考迁移，局部机制单元用于独立局部任务");
    const materialTrial = input.materialTrial;
    if (materialTrial) {
      const previous = readUnitHandoff(report, current, scene, input.unitId).draft;
      if (input.mode !== "full_reference" || input.expectedBaseDraftId !== (previous?.id ?? null)) invalid("原稿路径或前稿版本不符，请重新派工");
      const file = resolve(materialTrial.path);
      const scope = createHash("sha256").update(JSON.stringify([input.assignmentId, input.sceneId, input.unitId])).digest("hex");
      if (file !== join(directory, "material-trials", scope, materialTrial.sha256 + extname(file))
        || await hashFile(file).catch(() => "") !== materialTrial.sha256) invalid("换料试用缺少同一制作任务的固定文件");
      const media = await probe(file).catch(() => null);
      if (media?.localDecode !== "verified" || media.durationMs !== materialTrial.durationMs) invalid("换料试用不可读取或时长已变化");
    }
    const creative = report.creativeDecisions.find(item => item.id === input.creativeDecisionId && item.phase === "creative_research");
    const keepsDesign = input.mode === "local_mechanism" && creative?.researchOutcome === "not_applicable"
      && creative.evidence.some(entry => entry.trim());
    if (!creative || creative.assignmentId !== assignment.assignmentId || creative.researchOutcome !== "researched" && !keepsDesign
      || !visualScopeSceneIds(current, creative.objectIds).includes(scene.id)) {
      invalid("本片创意原稿缺少本单元原作者的研究记录");
    }
    if (!input.body.trim()) invalid("请提交原创意作者实际写出的本片正文");
    if (input.adoptedRelation && !input.body.includes(input.adoptedRelation)) invalid("本片采用要求须引用冻结原稿原话");
    if (input.mode === "full_reference") {
      const missing = missingMarkdownSections(input.body, fullReferenceDraftSections);
      if (missing.length) invalid(`完整参考原稿缺少 Markdown 小节或正文：${missing.join("、")}`);
    }
    const source = input.reference;
    if (source.endMs <= source.startMs || input.mode === "local_mechanism" && source.kind !== "motion"
      || source.kind === "creative" && source.researchDecisionId !== creative.id) invalid("采用模式、研究决定与原片区间不符");
    const gap = observedReferenceGap(report, current, scene, input, source, true);
    if (gap) invalid(gap);
    if (input.mode === "full_reference" && !input.assets.length) invalid("完整迁移须绑定本单元使用的真实素材");

    const assets: ProductionUnitDraft["assets"] = [];
    const verifiedAssets = new Set<string>();
    const videoDurations = new Map<string, number>();
    for (const { assetId, sourceRange, role, mediaUse } of input.assets) {
      const asset = inputSnapshot.assets.find(item => item.id === assetId);
      const live = current.assets.find(item => item.id === assetId);
      if (!asset || !live || live.status !== "ready" || asset.status !== "ready" || !asset.sourceHash || live.sourceHash !== asset.sourceHash
        || !["image", "video", "actor_video"].includes(asset.kind)
        || !(await stat(resolve(current.project.rootPath, live.managedPath)).catch(() => undefined))?.isFile()) {
        invalid(`素材 ${assetId} 未取得或已变化`);
      }
      let durationMs = live.metadata?.durationMs ?? asset.metadata?.durationMs;
      if (input.mode === "full_reference" && asset.kind !== "image" && durationMs === undefined) {
        durationMs = videoDurations.get(assetId) ?? (await probe(resolve(current.project.rootPath, live.managedPath)).catch(() => undefined))?.durationMs;
        if (durationMs === undefined) invalid(`素材 ${assetId} 缺少可核验的视频时长`);
        videoDurations.set(assetId, durationMs);
      }
      if (asset.kind !== "image" && (!sourceRange || sourceRange.endMs <= sourceRange.startMs
        || durationMs !== undefined && sourceRange.endMs > durationMs)
        || asset.kind === "image" && sourceRange) invalid(`素材 ${assetId} 源段不成立`);
      if (materialTrial && (!role || !mediaUse || (mediaUse === "still") !== (asset.kind === "image")))
        invalid(`素材 ${assetId} 的画面角色或媒体用途不符`);
      if (input.mode === "full_reference" && !verifiedAssets.has(assetId)) {
        if (await hashFile(resolve(current.project.rootPath, live.managedPath)).catch(() => "") !== asset.sourceHash)
          invalid(`素材 ${assetId} 的实际文件指纹与登记不符`);
        verifiedAssets.add(assetId);
      }
      assets.push({ assetId, sourceRange, role, mediaUse, sourceHash: asset.sourceHash });
    }
    const deviationApprovals: DeviationApproval[] = [];
    let template: ReferenceTemplateV2 | undefined;
    if (input.mode === "full_reference") {
      const parsed = referenceTemplateSchema.safeParse(input.template);
      if (!parsed.success || !materialTrial) invalid("完整参考单元必须提交 V2 模板与固定实料试用");
      template = parsed.data;
      if (report.intent === "full_creation" && current.project.profile === "visual_explainer" && !template.research.watchEvidence.reverseAudit)
        invalid("新完整参考稿须提交创意作者的独立反向查漏记录");
      const coverage = template.migrationReview.trialEvidence?.coveredRange;
      if (!coverage || materialTrial.durationMs + 1 < (coverage.endFrame - coverage.startFrame) * 1000 / inputSnapshot.timeline.fps)
        invalid("实料试用时长不足以覆盖 E 的帧段");
      for (const deviation of template.deviations ?? []) {
        const approval = approvals.find(receipt => deviationMatches(report, input, deviation, receipt));
        if (!approval) invalid(`模板元素 ${deviation.elementId} 缺少与表现及范围一致的导演批准`);
        deviationApprovals.push(approval);
      }
      const issues = draftTemplateIssues(template, { ...input, assets }, current);
      if (issues.length) invalid(issues.join("；"));
      if (source.kind === "creative") {
        const previous = report.unitHandoffs?.flatMap(event => event.action === "submit_draft"
          && event.draft.id === input.expectedBaseDraftId ? [event.draft] : [])[0];
        await verifyReferenceObservation(workspaceRoot, template.research.watchEvidence,
          { referenceId: source.id, sourceSha256: source.sourceSha256, range: { startMs: source.startMs, endMs: source.endMs } }, referenceTicket,
          previous, report.assignments.find(owner => owner.assignmentId === previous?.assignmentId)?.agentId);
      }
    }
    // 研究记录保存原片证据，固定稿原样保存作者在本片作出的演出决定。
    if (input.mode === "local_mechanism" && input.template) invalid("局部机制不提交完整参考模板");
    const body = input.body;
    const id = `unit_draft_${randomUUID()}`;
    const path = join(directory, `${id}.md`);
    await mkdir(directory, { recursive: true });
    await writeFile(path, body, { encoding: "utf8", flag: "wx" });
    return { action: input.action, draft: { id, sceneId: scene.id, unitId: input.unitId, startFrame: input.startFrame, endFrame: input.endFrame,
      assignmentId: assignment.assignmentId, inputRevision: input.inputRevision, creativeDecisionId: creative.id,
      mode: input.mode, template, deviationApprovals, materialTrial, adoptedRelation: input.adoptedRelation,
      reference: source, referenceRequirement: referenceTicket?.requirement, assets, path, sha256: createHash("sha256").update(body).digest("hex") } };
  }

  if (!submitted) invalid("视觉接件须引用已登记的本片原稿");
  const state = readUnitHandoff(report, current, scene, submitted.unitId);
  const creativeOwner = report.assignments.find(item => item.assignmentId === submitted.assignmentId);
  if (state.draft?.id !== submitted.id || state.status === "waiting_for_draft" || state.status === "returned"
    || (role === "creative_research" ? assignment.assignmentId !== submitted.assignmentId : assignment.agentId === creativeOwner?.agentId)
    || input.inputRevision < submitted.inputRevision) invalid("本片原稿已退回、已被替换或与当前作者分派不符");
  const source = submitted.reference;
  const positionInUnit = (sourceMs: number, projectFrame: number) => sourceMs >= source.startMs && sourceMs < source.endMs
    && projectFrame >= submitted.startFrame && projectFrame < submitted.endFrame;
  if (await hashFile(submitted.path).catch(() => "") !== submitted.sha256) invalid("固定的本片原稿不可读取或内容已变");

  if (input.action === "submit_comparison") {
    if (submitted.mode !== "full_reference" || !videoComparison.test(extname(input.comparisonPath))) invalid("完整参考须提供视频对照");
    const { stillRange, timeMapping } = input;
    const first = timeMapping[0]!;
    const last = timeMapping.at(-1)!;
    const msPerFrame = 1000 / current.timeline.fps;
    // 文件时钟按本片帧率连续播放，原片变速由逐段锚点明确申报。
    if (stillRange.endMs <= stillRange.startMs || stillRange.endMs > first.fileMs
      || first.sourceMs !== source.startMs || last.sourceMs !== source.endMs
      || first.projectFrame !== submitted.startFrame || last.projectFrame !== submitted.endFrame
      || timeMapping.slice(1).some((point, index) => {
        const previous = timeMapping[index]!;
        return point.fileMs <= previous.fileMs || point.sourceMs <= previous.sourceMs || point.projectFrame <= previous.projectFrame
          || Math.abs(point.fileMs - first.fileMs - (point.projectFrame - first.projectFrame) * msPerFrame) > 1;
      })) invalid("连续对照的时间映射须按本片帧率覆盖两侧完整采用范围");
    const frameAt = (sourceMs: number) => {
      const index = timeMapping.findIndex(point => point.sourceMs >= sourceMs);
      const right = timeMapping[index]!;
      const left = timeMapping[Math.max(0, index - 1)]!;
      if (left === right) return right.projectFrame;
      return left.projectFrame + (right.projectFrame - left.projectFrame)
        * (sourceMs - left.sourceMs) / (right.sourceMs - left.sourceMs);
    };
    for (const element of submitted.template?.templateElements ?? []) {
      const replacement = submitted.template?.substitutions.find(item => item.elementId === element.elementId);
      if (replacement && !submitted.template?.deviations?.some(item => item.elementId === element.elementId && item.confirmed)
        && (Math.abs(frameAt(element.sourceRange.startMs) - replacement.targetRange.startFrame) >= 1
          || Math.abs(frameAt(element.sourceRange.endMs) - replacement.targetRange.endFrame) >= 1)) {
        invalid(`模板元素 ${element.elementId} 的替换帧段与连续对照时间映射不一致`);
      }
    }
    const id = `unit_comparison_${randomUUID()}`;
    const comparisonPath = join(directory, id + extname(input.comparisonPath));
    await mkdir(directory, { recursive: true });
    await copyFile(resolve(input.comparisonPath), comparisonPath).catch(() => invalid("无法冻结对照视频"));
    try {
      const media = await probe(comparisonPath).catch(() => invalid("对照视频无法完整解码"));
      if (media.durationMs === undefined || last.fileMs > media.durationMs + 1) invalid("连续对照区间超出视频时长");
      return { ...input, id, comparisonPath, comparisonSha256: await hashFile(comparisonPath) };
    } catch (error) {
      await unlink(comparisonPath).catch(() => undefined);
      throw error;
    }
  }
  if (input.action === "review_comparison") {
    const comparison = state.comparison;
    if (comparison?.action !== "submit_comparison" || comparison.id !== input.comparisonId
      || state.status === "waiting_for_comparison") invalid("请复核当前固定对照与版本");
    const review = { ...input, id: `unit_review_${randomUUID()}`, draftId: submitted.id };
    const issues = validateReferenceReviewCoverage({ draft: submitted, review, comparison });
    if (issues.length) invalid(issues.join("；"));
    if (await hashFile(comparison.comparisonPath).catch(() => "") !== comparison.comparisonSha256) invalid("固定对照文件已变化");
    return review;
  }
  if (!positionInUnit(input.sourceMs, input.projectFrame)) invalid("对照位置须落在原片与本片单元范围内");
  if (input.action === "revise_comparison") {
    if (state.status !== "waiting_for_visual" || state.comparison?.id !== input.comparisonId
      || state.review?.action !== "review_comparison" || state.review.id !== input.reviewId
      || state.comparison.assignmentId !== input.assignmentId) {
      invalid("重剪须引用当前待接件的同版对照与创意确认");
    }
    return { ...input, id: `unit_revision_${randomUUID()}` };
  }
  if (input.action === "return_draft") return input;
  const id = `unit_receipt_${randomUUID()}`;
  if (submitted.mode === "full_reference") {
    const comparison = state.comparison;
    const review = state.review;
    if (comparison?.action !== "submit_comparison" || review?.action !== "review_comparison" || review.outcome !== "confirmed"
      || input.comparisonId !== comparison.id || input.reviewId !== review.id || input.comparisonPath !== undefined
      || state.status === "waiting_for_comparison" || input.assignmentId !== comparison.assignmentId || input.inputRevision < review.inputRevision) invalid("正式接件须引用当前对照与原创意作者确认");
    const issues = validateReferenceReviewCoverage({ draft: submitted, review, comparison });
    if (issues.length) invalid(issues.join("；"));
    const missing = missingMarkdownSections(input.observation, submitted.template && isReferenceTemplateV2(submitted.template)
      ? fullReferenceObservationSections : legacyFullReferenceObservationSections);
    if (missing.length) invalid(`完整参考接件缺少 Markdown 小节或观察：${missing.join("、")}`);
    if (await hashFile(comparison.comparisonPath).catch(() => "") !== comparison.comparisonSha256) invalid("固定对照文件已变化");
    return { ...input, id, comparisonPath: comparison.comparisonPath, comparisonSha256: comparison.comparisonSha256 };
  }
  if (!input.comparisonPath || input.comparisonId || input.reviewId) invalid("局部机制接件须提交图片或视频对照");
  const comparisonPath = resolve(input.comparisonPath);
  const extension = extname(comparisonPath);
  if (!videoComparison.test(extension) && !imageComparison.test(extension)) invalid("局部机制接件需要图片或视频对照");
  const comparisonSha256 = await hashFile(comparisonPath).catch(() => invalid("无法打开视觉试摆对照"));
  return { ...input, id, comparisonPath, comparisonSha256 };
}

/** 同一单元正文和复摆证据随交付冻结，后续采用及启动沿同一回执检查。 */
export function unitHandoffDeliveryIssues(report: SkillExecutionReport, snapshot: ProjectSnapshot,
  manifest: ReferenceManifest, scene: Scene, delivered: ReferenceScene, designAssignmentIds?: readonly string[],
  inputDecisionIds?: readonly string[]): ProductionCoordinationIssue[] {
  const plan = delivered.visualPlan;
  const units = plan?.units ?? [];
  const fullCreation = requiresVisualReferenceUnits(report, snapshot);
  const pending = (message: string): ProductionCoordinationIssue => ({
    code: "VISUAL_UNIT_HANDOFF_REQUIRED", scope: { kind: "objects", objectIds: [scene.id] }, state: "missing",
    assignmentId: unitHandoffOwners(report, snapshot, scene, scene, "visual_design")[0]?.assignmentId,
    relatedDecisionIds: [], relatedObjectIds: [scene.id], message: `「${scene.title}」${message}`,
    nextAction: "交回本场所有主要单元的当前本片正文和视觉接件"
  });
  if (!units.length || new Set(units.map(unit => unit.id)).size !== units.length
    || units.some((unit, index) => unit.startFrame < (units[index - 1]?.endFrame ?? scene.startFrame)
      || unit.endFrame <= unit.startFrame || unit.endFrame > scene.endFrame)
    || fullCreation && (units.some((unit, index) => unit.startFrame !== (units[index - 1]?.endFrame ?? scene.startFrame))
      || units.at(-1)?.endFrame !== scene.endFrame)) return [pending(fullCreation ? "缺少连续覆盖本场的主要单元" : "缺少不重叠的有效局部单元")];
  const referenceMappings = plan?.referenceMappings ?? [];
  if (referenceMappings.some(mapping => !units.some(unit => unit.id === mapping.unitId))) {
    return [pending("采用参考映射未关联本场主要单元")];
  }

  return units.flatMap(unit => {
    const state = readUnitHandoff(report, snapshot, scene, unit.id);
    const issue = (code: string, message: string, nextAction: string, assignmentId = state.assignmentId): ProductionCoordinationIssue[] =>
      [{ code, scope: { kind: "frames", startFrame: unit.startFrame, endFrame: unit.endFrame }, state: "pending", assignmentId,
        relatedDecisionIds: state.draft ? [state.draft.creativeDecisionId] : [],
        relatedObjectIds: [scene.id], message: `「${scene.title} / ${unit.title}」${message}`, nextAction }];
    const performanceIssues = performanceErrors(unit, delivered.visualRoles ?? []);
    if (performanceIssues.length) return issue("VISUAL_UNIT_PERFORMANCE_PENDING", performanceIssues.join("；"), "交视觉作者补齐本单元动态演出");
    const handoffTo = unit.performance?.handoffTo;
    if (handoffTo) {
      const next = (manifest.scenes ?? []).flatMap(item => item.visualPlan?.units ?? [])
        .find(item => item.id === handoffTo.unitId && item.startFrame === unit.endFrame && item !== unit);
      if (!next?.performance || ![next.performance.primaryRole, ...(next.performance.retainedRoles ?? []),
        ...(next.performance.respondingRoles ?? []), ...(next.performance.stages ?? []).flatMap(stage => stage.visibleRoles)].includes(handoffTo.role)) {
        return issue("VISUAL_UNIT_HANDOFF_TARGET_PENDING", `接管对象 ${unit.performance?.handoffRole} 在相邻单元缺少接收角色 ${handoffTo.role}`, "补齐相邻单元的同版接续设计");
      }
    }
    if (state.status === "waiting_for_draft") return issue("VISUAL_UNIT_HANDOFF_DRAFT_REQUIRED",
      state.gap ?? "尚未收到正式本片正文", "续接该场创意作者提交实际本片正文");
    if (state.status === "returned") return issue("VISUAL_UNIT_HANDOFF_RETURNED",
      `本片 F${state.projectFrame}${state.sourceMs === undefined ? "" : `，原片 ${state.sourceMs} ms`}：${state.gap}。影响：${state.impact}`,
      "由原作者核对对应素材和画面后重新交件");
    if (state.status !== "accepted") return issue("VISUAL_UNIT_HANDOFF_REVIEW_REQUIRED",
      state.gap ?? "本版完整参考交接待办", state.nextAction);
    const { draft, receipt } = state;
    if (!draft) return [pending("缺少回执对应的本片原稿")];
    const mappings = referenceMappings.filter(item => item.unitId === unit.id);
    const primaries = mappings.filter(item => item.use === "primary");
    const source = draft.reference;
    const reference = delivered.references?.find(item => item.id === source.id && item.kind === source.kind
      && item.sourceSha256 === source.sourceSha256 && item.startMs === source.startMs && item.endMs === source.endMs);
    const mapping = reference && mappings.find(item => item.referenceId === reference.id && item.referenceKind === reference.kind
      && item.startMs === reference.startMs && item.endMs === reference.endMs
      && item.researchDecisionId === source.researchDecisionId && item.preserveRelation?.trim() && item.treatment?.trim()
      && item.targetRange && item.targetRange.startFrame >= unit.startFrame && item.targetRange.endFrame <= unit.endFrame
      && item.targetRange.startFrame <= receipt.projectFrame && receipt.projectFrame < item.targetRange.endFrame
      && (draft.mode === "full_reference"
        ? item.use === "primary" && item.targetRange.startFrame === unit.startFrame && item.targetRange.endFrame === unit.endFrame
        : item.use === "support"));
    const referenceMatches = !!mapping && primaries.length === (draft.mode === "full_reference" ? 1 : 0);
    const hasFile = (id: string | undefined, hash: string, comparison = false) => id && delivered.resourceIds?.includes(id)
      && manifest.files.some(file => file.uses.some(use => use.kind === "reference" && use.id === id)
        && file.localReadable && file.requiredForRun !== false && file.sha256 === hash
        && (!comparison || file.localDecode === "verified" && (draft.mode === "full_reference"
          ? /^video\//u.test(file.mimeType ?? "") : /^(image|video)\//u.test(file.mimeType ?? ""))));
    const sequence = plan?.sequence?.filter(step => step.unitId === unit.id) ?? [];
    const roleNames = new Set([...sequence.flatMap(step => step.subjects ?? []), unit.performance?.primaryRole,
      ...(unit.performance?.retainedRoles ?? []), ...(unit.performance?.respondingRoles ?? []), unit.performance?.handoffRole,
      ...(unit.performance?.stages ?? []).flatMap(stage => stage.visibleRoles)].filter((role): role is string => !!role));
    const usedRoles = delivered.visualRoles?.filter(role => roleNames.has(role.role)) ?? [];
    const sources = usedRoles.flatMap(role => role.assets);
    const assetsMatch = (draft.mode !== "full_reference"
      || usedRoles.some(role => role.role === unit.performance?.primaryRole && plan?.primaryRoles?.includes(role.role)
        && role.assets.some(asset => draft.assets.some(source => source.assetId === asset.assetId))))
      && draft.assets.every(asset => (asset.role ? usedRoles.find(role => role.role === asset.role)?.assets ?? [] : sources)
        .some(source => source.assetId === asset.assetId
        && source.sourceHash === asset.sourceHash
        && (!asset.sourceRange || source.sourceRanges.some(range =>
          range.startMs <= asset.sourceRange!.startMs && range.endMs >= asset.sourceRange!.endMs))));
    const requiredSources = new Set(draft.assets.map(asset => asset.assetId));
    if (unit.mode !== draft.mode || draft.mode === "full_reference" && unit.creativeDraftId !== draft.id || unit.handoffReceiptId !== receipt.id || unit.creativeDecisionId !== draft.creativeDecisionId
      || unit.startFrame !== draft.startFrame || unit.endFrame !== draft.endFrame
      || !hasFile(unit.creativeDraftId, draft.sha256)
      || !sequence.some(step => step.action?.trim() && step.transition?.trim()) || !assetsMatch || sources.some(source => !requiredSources.has(source.assetId))
      || designAssignmentIds && !designAssignmentIds.includes(receipt.assignmentId)) {
      return issue("VISUAL_UNIT_HANDOFF_MISMATCH", "正式交付与已接收的本片正文、采用方式、帧段或素材不一致",
        "核对本场交件及素材角色，演出变动后以新稿重新接件");
    }
    if (!referenceMatches) {
      return issue(draft.mode === "full_reference" ? "VISUAL_UNIT_PRIMARY_REFERENCE_MISSING" : "VISUAL_UNIT_REFERENCE_MAPPING_MISMATCH",
        `参考 ${source.id} 的来源、用途或本片 ${unit.startFrame}–${unit.endFrame} 帧覆盖与接件不一致`, "核对接件采用方式和原片、本片区间");
    }
    if (draft.mode === "full_reference" && mapping) {
      const errors: string[] = [];
      let sameTemplate = false;
      try {
        const supplied = parseStoredReferenceTemplate(Object.fromEntries(Object.entries(mapping)
          .filter(([key]) => !Object.hasOwn(referenceMappingMetadataSchema.shape, key))));
        // 每个交付素材已由上面的角色检查定位。C 仍须分别引用该素材自身的冻结绑定。
        const frozenBindings = draft.assets.map(asset => ({
          ...asset, kind: snapshot.assets.find(item => item.id === asset.assetId && item.status === "ready")?.kind,
          sourceRanges: asset.sourceRange ? [asset.sourceRange] : []
        }));
        errors.push(...templateReplicationIssues({ ...supplied, startMs: mapping.startMs, endMs: mapping.endMs,
          targetRange: mapping.targetRange }, frozenBindings));
        sameTemplate = isDeepStrictEqual(normalizeTemplateForComparison(supplied), normalizeTemplateForComparison(draft.template));
      } catch {
        errors.push("正式主映射的模板版本或字段不合法");
      }
      if (errors.length || !sameTemplate) {
        return issue("VISUAL_UNIT_TEMPLATE_MISMATCH", errors.join("；") || "正式制作的模板替换与已复核原稿不一致",
          "核对完整模板、替换源段和差异，发生变更时重新交接");
      }
    }
    if (draft.mode === "full_reference" && (unit.manuscriptSha256 !== draft.sha256
      || unit.comparisonId !== receipt.comparisonId || unit.reviewId !== receipt.reviewId
      || draft.materialTrial && !hasFile(unit.creativeDraftId, draft.materialTrial.sha256, true))) {
      return issue("VISUAL_UNIT_MANUSCRIPT_MISMATCH", "冻结原稿或实料试用与已接件版本不一致", "按当前视觉接件重新组包");
    }
    if (inputDecisionIds && !inputDecisionIds.includes(draft.creativeDecisionId)) {
      return issue("REFERENCE_RESEARCH_UNLINKED", "本单元原稿的创意研究未关联到同版视觉设计", "在视觉设计中关联实际采用的研究决定");
    }
    for (const adopted of mappings) {
      const range = adopted.targetRange;
      const ref = delivered.references?.find(item => item.id === adopted.referenceId && item.kind === adopted.referenceKind
        && item.startMs === adopted.startMs && item.endMs === adopted.endMs);
      if (!range || range.startFrame < unit.startFrame || range.endFrame > unit.endFrame || range.startFrame >= range.endFrame
        || !ref || !adopted.researchDecisionId || !adopted.preserveRelation?.trim() || !adopted.treatment?.trim()
        || adopted.use !== "primary" && adopted.use !== "support"
        || !manifest.files.some(file => file.deliveredPath === ref.video && file.localReadable && file.requiredForRun !== false
          && file.localDecode === "verified" && file.uses.some(use => use.kind === ref.kind && use.id === ref.id
            && use.usage === "adopted" && use.librarySourceSha256 === ref.sourceSha256))) {
        return issue("VISUAL_UNIT_REFERENCE_MAPPING_MISMATCH", `参考 ${adopted.referenceId} 缺少本单元内的有效映射或已交付原片`,
          "核对原片、目标帧范围和本片实现说明");
      }
      const gap = observedReferenceGap(report, snapshot, scene, range, { ...ref, researchDecisionId: adopted.researchDecisionId });
      if (gap) return issue("REFERENCE_RESEARCH_UNLINKED", gap, "补看缺失原段或更正引用的研究决定");
      if (inputDecisionIds && !inputDecisionIds.includes(adopted.researchDecisionId)) {
        return issue("REFERENCE_RESEARCH_UNLINKED", `参考 ${ref.id} 的研究决定未关联到同版视觉设计`,
          "在视觉设计中关联实际采用的研究决定");
      }
    }
    if (state.comparison?.trialSource) {
      const trial = state.comparison.trialSource;
      const { resourceId, ...source } = unit.trialSource ?? {} as NonNullable<typeof unit.trialSource>;
      const files = manifest.files.filter(file => file.uses.some(use => use.kind === "reference" && use.id === resourceId)
        && file.localReadable && file.requiredForRun !== false);
      if (resourceId !== state.comparison.id || !isDeepStrictEqual(source, trial)
        || !files.some(file => file.deliveredPath.endsWith("/source.json") && file.sha256 === trial.definitionHash)
        || !files.some(file => file.deliveredPath.endsWith("/proof.mp4")
          && file.localDecode === "verified" && file.sha256 === trial.previewHash)) {
        return issue("VISUAL_UNIT_TRIAL_SOURCE_MISSING", "组包缺少本单元同版的可编辑源或范围校样",
          "从正式接件重取本单元源码和范围校样");
      }
    }
    if (!unit.restage || unit.restage.sourceMs !== receipt.sourceMs || unit.restage.projectFrame !== receipt.projectFrame
      || !hasFile(unit.restage.resourceId, receipt.comparisonSha256, true)) {
      return issue("VISUAL_UNIT_RESTAGE_MISSING", "缺少与接收回执一致的可解码实料试摆",
        draft.mode === "full_reference" ? "交回同版同状态及连续过程视频对照和试摆帧位" : "交回同版图片或视频对照及试摆帧位");
    }
    return [];
  });
}
