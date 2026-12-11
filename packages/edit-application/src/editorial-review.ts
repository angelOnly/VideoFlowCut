import type { EditorialFindingResolution, EditorialReviewCategory, EditorialReviewFinding, EditorialReviewObservation, EditorialReviewPass, EditorialReviewSeverity, Id, SkillExecutionReport } from "@videocut/contracts";
import { createId, DomainError, now } from "@videocut/domain";
import { EDITORIAL_PASSES, evidenceSupportsPass, missingReviewRanges, openEditorialFindings } from "../../quality-system/src/editorial-review.js";
import type { EditingApplication } from "./index.js";
import { isCaptionTextOnlyChange } from "./production-coordination.js";
import { responsibilityReviewFindings, validateResponsibilityReviews } from "./responsibility-review.js";
import { editorialResolutionRange } from "./editorial-range.js";
import { referenceReviewFindings, sameReferenceReview, validateReferenceReviewMappings, validateReferenceReviews } from "./reference-review.js";
import { validateEditorialObservations } from "./editorial-evidence.js";

export interface EditorialReviewInput {
  projectId: Id;
  runId: Id;
  revision: number;
  operationId: string;
  passes: EditorialReviewPass[];
  previewEvidence: string[];
  observations?: EditorialReviewObservation[];
  resolutions?: Array<{ findingId: Id; evidenceIds: Id[]; note: string; scope?: "caption_text" | "stage_visual" }>;
  findings: Array<{
    pass: EditorialReviewPass;
    severity: EditorialReviewSeverity;
    category: EditorialReviewCategory;
    summary: string;
    evidence: string;
    impact: string;
    suggestedFix?: string;
    verificationMethod?: string;
    objectId?: Id;
    frameRange?: { startFrame: number; endFrame: number };
  }>;
}

/** 核对同版观察、问题和关闭依据，再更新本次制作记录。事务与发布由应用入口负责。 */
export async function applyEditorialReview(application: EditingApplication, report: SkillExecutionReport, input: EditorialReviewInput) {
  const target = application.repository.getRevision(input.projectId, input.revision);
  const passes = [...new Set(input.passes)];
  if (!passes.length || passes.some((pass) => !EDITORIAL_PASSES.includes(pass))) {
    throw new DomainError("审片至少记录一个真实执行的轮次", "EDITORIAL_REVIEW_INCOMPLETE");
  }
  if ((input.observations ?? []).some((entry) => !passes.includes(entry.pass))) throw new DomainError("证据引用了未执行的轮次", "EDITORIAL_REVIEW_PASS_MISSING");
  const previous = await application.readEditorialQualityReview({ projectId: input.projectId, revision: input.revision });
  validateReferenceReviews((input.observations ?? []).flatMap(entry => entry.referenceReviews ?? []), openEditorialFindings(previous));
  const captionTextOnly = isCaptionTextOnlyChange(application.repository.getRevision(input.projectId, report.baseRevision).snapshot, target.snapshot, report.completionScope);
  for (const observation of input.observations ?? []) validateResponsibilityReviews({ report, snapshot: target.snapshot,
    reviews: observation.responsibilityReviews, startFrame: observation.startFrame, endFrame: observation.endFrame,
    method: observation.method, findings: openEditorialFindings(previous), captionTextOnly, stageVisual: !!observation.workbenchCapture?.stageVisual });
  for (const reference of (input.observations ?? []).flatMap(entry => entry.adoptionRefs ?? [])) {
    const source = await application.readSkillExecutionReport({ projectId: input.projectId, runId: reference.productionRunId });
    if (!source.creativeDecisions.some(decision => decision.id === reference.decisionId && decision.phase === "adoption")) {
      throw new DomainError("对照观察需要引用本项目的导演采用决定", "EDITORIAL_ADOPTION_INVALID");
    }
  }
  const evidenceRecords = await validateEditorialObservations(target.snapshot, input.revision, application.repository.listJobs(input.projectId), input.observations ?? []);
  for (const evidence of evidenceRecords) await validateReferenceReviewMappings(application, target.snapshot, evidence, "workbench");
  for (const evidence of evidenceRecords) evidence.operationId = input.operationId;
  const previewEvidence = [...new Set(input.previewEvidence.map((evidence) => evidence.trim()).filter(Boolean))];
  if (previewEvidence.length === 0 && evidenceRecords.length === 0 && !input.resolutions?.length) throw new DomainError("审片必须附至少一条真实预览证据", "PREVIEW_EVIDENCE_REQUIRED");
  const workbenchObservation = evidenceRecords.find(entry => entry.workbenchCapture);
  const findings: EditorialReviewFinding[] = input.findings.map((finding) => {
    if (!passes.includes(finding.pass)) throw new DomainError("审片问题引用了未执行的审片轮次", "EDITORIAL_REVIEW_PASS_MISSING");
    const summary = finding.summary.trim();
    const evidence = finding.evidence.trim();
    const impact = finding.impact.trim();
    if (!summary || !evidence || !impact) throw new DomainError("审片问题必须说明现象、证据和影响", "INVALID_EDITORIAL_FINDING");
    if (finding.frameRange && (!Number.isInteger(finding.frameRange.startFrame) || !Number.isInteger(finding.frameRange.endFrame) || finding.frameRange.startFrame < 0 || finding.frameRange.endFrame <= finding.frameRange.startFrame || finding.frameRange.endFrame > target.snapshot.timeline.durationInFrames)) {
      throw new DomainError("审片问题的帧范围无效", "INVALID_EDITORIAL_FRAME_RANGE");
    }
    return {
      id: createId("editorial_finding"),
      revision: input.revision,
      recordedAt: now(),
      pass: finding.pass,
      severity: finding.severity,
      category: finding.category,
      summary,
      evidence,
      impact,
      suggestedFix: finding.suggestedFix?.trim() || undefined,
      verificationMethod: finding.verificationMethod?.trim() || undefined,
      objectId: finding.objectId,
      frameRange: finding.frameRange,
      workbenchEvidenceId: workbenchObservation?.id
    };
  });
  for (const entry of evidenceRecords) findings.push(...referenceReviewFindings({ references: entry.referenceReviews,
    evidenceId: entry.id, revision: input.revision, pass: entry.pass, startFrame: entry.startFrame, endFrame: entry.endFrame,
    observation: entry.observation, recordedAt: entry.recordedAt }).map(finding => entry.workbenchCapture ? { ...finding, workbenchEvidenceId: entry.id } : finding));
  for (const entry of evidenceRecords) findings.push(...responsibilityReviewFindings({ reviews: entry.responsibilityReviews,
    evidenceId: entry.id, revision: input.revision, pass: entry.pass, startFrame: entry.startFrame, endFrame: entry.endFrame,
    recordedAt: entry.recordedAt, captionTextOnly, objectId: report.completionScope.kind === "objects" && report.completionScope.objectIds.length === 1 ? report.completionScope.objectIds[0] : undefined })
    .map(finding => entry.workbenchCapture ? { ...finding, workbenchEvidenceId: entry.id } : finding));
  const availableEvidence = [...(previous?.evidenceRecords ?? []), ...evidenceRecords];
  const applicableRanges = [...(previous?.applicableEvidence ?? []), ...evidenceRecords.map(entry => ({ evidenceId: entry.id, targetRevision: input.revision, startFrame: entry.startFrame, endFrame: entry.endFrame }))];
  const resolutions: EditorialFindingResolution[] = (input.resolutions ?? []).map((resolution) => {
    const finding = openEditorialFindings(previous).find((entry) => entry.id === resolution.findingId);
    if (!finding || !resolution.note.trim()) throw new DomainError("复核必须引用仍待修的问题并说明结果", "EDITORIAL_RESOLUTION_INVALID");
    const range = finding.revision === input.revision
      ? finding.frameRange ?? { startFrame: 0, endFrame: target.snapshot.timeline.durationInFrames }
      : finding.revision === undefined ? { startFrame: 0, endFrame: target.snapshot.timeline.durationInFrames }
      : editorialResolutionRange(finding, application.repository.getRevision(input.projectId, finding.revision).snapshot, target.snapshot);
    const evidence = resolution.evidenceIds.map((id) => availableEvidence.find((entry) => entry.id === id));
    const validRanges = applicableRanges.filter(entry => resolution.evidenceIds.includes(entry.evidenceId));
    const originalEvidenceId = finding.workbenchEvidenceId ?? finding.referenceEvidenceId ?? finding.responsibilityEvidenceId;
    const originalObservation = availableEvidence.find(entry => entry.id === originalEvidenceId);
    const originalWorkbench = finding.workbenchEvidenceId || availableEvidence.some(entry => entry.id === originalEvidenceId && entry.workbenchCapture);
    if (originalWorkbench && evidence.some(entry => !entry?.workbenchCapture)) {
      throw new DomainError("请在本版工作台复查原问题并保存观察", "WORKBENCH_RECHECK_REQUIRED");
    }
    if (originalObservation?.workbenchCapture && evidence.some(entry => entry?.observer !== originalObservation.observer)) {
      throw new DomainError("请由原审片人在本版保存本人复查结论", "WORKBENCH_RECHECK_AUTHOR_MISMATCH");
    }
    if (finding.referenceReview && evidence.some(entry => !entry?.referenceReviews?.some(reference =>
      reference.outcome === "confirmed" && reference.findingId === finding.id && sameReferenceReview(finding.referenceReview!, reference)))) {
      throw new DomainError("关闭参考问题需要引用同一参考的已实现复查", "REFERENCE_REVIEW_RESOLUTION_REQUIRED");
    }
    if (finding.responsibilityReview && evidence.some(entry => !entry?.responsibilityReviews?.some(item =>
      item.outcome === "confirmed" && item.findingId === finding.id && item.responsibility === finding.responsibilityReview!.responsibility))) {
      throw new DomainError("关闭职责问题需要引用同一职责的已确认复查", "RESPONSIBILITY_REVIEW_RESOLUTION_REQUIRED");
    }
    if (resolution.scope === "stage_visual") {
      if (!originalWorkbench || finding.pass !== "mute_visual" || finding.category === "audio" || !evidence.length || evidence.some(entry =>
        !entry || entry.revision !== input.revision || entry.pass !== finding.pass || entry.workbenchCapture?.stageVisual?.outcome !== "confirmed"
        || entry.workbenchCapture.stageVisual.findingId && entry.workbenchCapture.stageVisual.findingId !== finding.id
        || finding.recordedAt && entry.recordedAt < finding.recordedAt))
        throw new DomainError("阶段复查需要本版帧页及原审片人的明确确认", "EDITORIAL_RESOLUTION_EVIDENCE_REQUIRED");
      const gaps = missingReviewRanges(validRanges, range.startFrame, range.endFrame);
      if (gaps.length) {
        const format = (part: typeof range) => `[${part.startFrame},${part.endFrame})`;
        throw new DomainError(`需复查 ${format(range)}。已保存观察 ${validRanges.map(format).join("、") || "无覆盖"}。缺少 ${gaps.map(format).join("、")}`,
          "EDITORIAL_RESOLUTION_RANGE_INCOMPLETE");
      }
      return { findingId: finding.id, revision: input.revision, evidenceIds: [...new Set(resolution.evidenceIds)],
        note: resolution.note.trim(), resolvedAt: now(), scope: "stage_visual", frameRange: range };
    }
    if (resolution.scope === "caption_text") {
      const caption = target.snapshot.timeline.captions.find((entry) => entry.id === finding.objectId);
      // 只允许有实际字幕对象的文字问题；单帧不因此取得声音或整轮连续覆盖资格。
      if (!caption || finding.pass !== "mute_visual" || !["semantic", "typography"].includes(finding.category)
        || !evidence.length || evidence.some((entry) => !entry || entry.revision !== input.revision || entry.pass !== "mute_visual" || entry.method !== "frames"
          || entry.endFrame !== entry.startFrame + 1 || entry.startFrame < caption.startFrame || entry.endFrame > caption.endFrame
          || (finding.recordedAt && entry.recordedAt < finding.recordedAt) || missingReviewRanges(validRanges, entry.startFrame, entry.endFrame).length)) throw new DomainError("文字复核仅接受当前字幕卡内、发现问题后登记的单帧静音证据；不能关闭声音或运动问题", "EDITORIAL_RESOLUTION_EVIDENCE_REQUIRED");
      return { findingId: finding.id, revision: input.revision, evidenceIds: [...new Set(resolution.evidenceIds)], note: resolution.note.trim(), resolvedAt: now(), scope: "caption_text", frameRange: { startFrame: caption.startFrame, endFrame: caption.endFrame } };
    }
    if (!evidence.length || evidence.some((entry) => !entry || entry.revision !== input.revision || entry.pass !== finding.pass || !evidenceSupportsPass(entry) || (finding.recordedAt && entry.recordedAt < finding.recordedAt)) || missingReviewRanges(validRanges, range.startFrame, range.endFrame).length) throw new DomainError("问题关闭需要发现问题之后登记的当前 Revision、对应轮次与完整复核范围的连续证据", "EDITORIAL_RESOLUTION_EVIDENCE_REQUIRED");
    return { findingId: finding.id, revision: input.revision, evidenceIds: [...new Set(resolution.evidenceIds)], note: resolution.note.trim(), resolvedAt: now(), frameRange: { startFrame: range.startFrame, endFrame: range.endFrame } };
  });
  if (report.editorialReview && report.editorialReview.revision !== input.revision) {
    (report.editorialReviewHistory ??= []).push(report.editorialReview);
    report.editorialReview = undefined;
  }
  const ownPrevious = report.editorialReview;
  report.editorialReview = {
    revision: input.revision,
    passes: [...new Set([...(ownPrevious?.passes ?? []), ...passes])],
    previewEvidence: [...new Set([...(ownPrevious?.previewEvidence ?? []), ...previewEvidence, ...evidenceRecords.flatMap((entry) => entry.relativePath ? [entry.relativePath] : [])])],
    findings: [...(ownPrevious?.findings ?? []), ...findings.map(finding => ({ ...finding, operationId: input.operationId }))],
    evidenceRecords: [...(ownPrevious?.evidenceRecords ?? []), ...evidenceRecords],
    resolutions: [...(ownPrevious?.resolutions ?? []), ...resolutions],
    reviewedAt: now()
  };
  report.previewEvidence = [...new Set([...report.previewEvidence, ...previewEvidence])];
  report.qualityReview.push(`R${input.revision} 追加 ${passes.join("、")} 审片记录；全片覆盖以结构化证据为准。`);
  report.mcpCommands.push({ name: "record_editorial_quality_review", revision: input.revision, createdAt: now() });
}
