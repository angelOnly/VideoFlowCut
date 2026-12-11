import { join } from "node:path";
import { HostDispatchLog } from "./production/host-dispatch.js";
import type { DirectorOrder } from "./production/author-deliveries.js";
import { recordFramePage, requireFramePageCoverage } from "../../../packages/edit-application/src/frame-page-evidence.js";
import { createHash } from "node:crypto";
import { relative } from "node:path";
import type { FastifyInstance } from "fastify";
import type { EditingApplication } from "@videocut/application";
import { DomainError } from "@videocut/domain";
import { z } from "zod";
import { referenceReviewInputSchema, responsibilityReviewInputSchema } from "../../../packages/contracts/src/editorial-inputs.js";
import { inspectRenderedPage } from "./preview-inspection.js";
import { readWorkbenchUnitProof, unitProofSchema } from "./workbench-unit-proof.js";
import { renderedAnalysisSource } from "../../../packages/edit-application/src/media-intelligence.js";

const idSchema = z.string().min(1);
const productionOperationIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/u);
const previewSelection = z.object({ revision: z.number().int().positive(), startFrame: z.number().int().nonnegative(),
  endFrame: z.number().int().positive(), previewJobId: idSchema.optional() }).strict();

function coveringPreview(application: EditingApplication, projectId: string, selection: z.infer<typeof previewSelection>) {
  const { revision, startFrame, endFrame, previewJobId } = selection;
  const covers = (job: ReturnType<EditingApplication["trackJob"]>) => job.projectId === projectId && job.kind === "preview"
    && job.payload.revision === revision && Number(job.payload.fromFrame) <= startFrame && Number(job.payload.toFrame) >= endFrame;
  if (previewJobId) {
    const job = application.trackJob(previewJobId);
    if (!covers(job)) throw new DomainError("预览任务与当前项目、版本或范围不符", "PREVIEW_REVISION_MISMATCH");
    return job;
  }
  const candidates = application.listJobs(projectId).filter(covers);
  return candidates.find(job => job.status === "succeeded") ?? candidates.find(job => job.status === "queued" || job.status === "running")
    ?? application.submitPreview({ projectId, revision, fromFrame: startFrame, toFrame: endFrame });
}

export function stageFrameOwner(workspace: string, projectId: string, revision: number, start: number, end: number,
  capture: { ticket: string; agentId: string }, findingId?: string) {
  const log = new HostDispatchLog(join(workspace, "production-dispatch"), true);
  try {
    const item = log.read(capture.ticket);
    const order = item?.context as DirectorOrder | undefined;
    if (!item?.assignmentId || item.sentTo !== capture.agentId || item.revision !== revision || item.replacedByReviewTicketId
      || item.unavailableReason || item.responsibility !== "review" || order?.stageReview?.purpose !== "visual_only"
      || item.scope.kind !== "frames" || start < item.scope.startFrame || end > item.scope.endFrame
      || findingId && !order.stageReview.findingIds?.includes(findingId)
      || log.keyFor(item.ticket) !== JSON.stringify([projectId, item.runId]))
      throw new DomainError("阶段取帧须使用本版原审片票、作者及范围", "STAGE_FRAME_TICKET_INVALID");
    return { ...capture, projectId, revision, runId: item.runId, assignmentId: item.assignmentId, pass: "stage" as const };
  } finally { log.close(); }
}

export const stageCaptureSchema = z.object({ ticket: idSchema, agentId: idSchema }).strict();

export function registerWorkbenchReviewRoutes(app: FastifyInstance, application: EditingApplication, workspaceRoot: string) {
  app.post("/api/projects/:projectId/workbench-playback", async (request, reply) => {
    const { projectId } = z.object({ projectId: idSchema }).parse(request.params);
    const input = previewSelection.parse(request.body);
    const { revision, startFrame, endFrame } = input;
    if (startFrame >= endFrame || endFrame > application.readProject(projectId, revision).snapshot.timeline.durationInFrames)
      throw new DomainError("审片范围超出固定版本", "INVALID_PREVIEW_RANGE");
    const playbackFile = async (previewJobId: string) => {
      const source = await renderedAnalysisSource(application, projectId, { previewJobId });
      return { status: "ready", revision, previewJobId, sourceHash: source.hash,
        fromFrame: source.composition.fromFrame, toFrame: source.composition.toFrame,
        relativePath: relative(application.getProjectRoot(projectId), source.path).replaceAll("\\", "/") };
    };
    let job = coveringPreview(application, projectId, input);
    if (job.status === "succeeded") {
      try {
        return await playbackFile(job.id);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code !== "ENOENT" && code !== "MEDIA_REVIEW_SOURCE_CHANGED") throw error;
        // 旧任务的文件已缺失或被替换。同一批并发请求只重建一次，不向播放器交付旧文件。
        job = application.submitPreview({ projectId, revision, fromFrame: startFrame, toFrame: endFrame,
          idempotencyKey: `workbench-rebuild:${job.id}:${startFrame}:${endFrame}` });
        if (job.status === "succeeded") return playbackFile(job.id);
      }
    }
    return reply.status(202).send({ status: job.status, previewJobId: job.id, error: job.error });
  });
  app.post("/api/projects/:projectId/workbench-frames", async (request, reply) => {
    const { projectId } = z.object({ projectId: idSchema }).parse(request.params);
    const input = z.object({ revision: z.number().int().positive(), startFrame: z.number().int().nonnegative(),
      endFrame: z.number().int().positive(), sampleFps: z.number().finite().positive().optional(), offset: z.number().int().nonnegative().optional(),
      stageCapture: stageCaptureSchema.optional(), previewJobId: idSchema.optional(), exportArtifactId: idSchema.optional(), unitProof: unitProofSchema.optional() }).strict().parse(request.body);
    const state = application.readProject(projectId, input.revision);
    const { startFrame, endFrame } = input;
    if (endFrame <= startFrame || endFrame > state.snapshot.timeline.durationInFrames)
      throw new DomainError("抽帧范围超出所选版本", "PREVIEW_FRAME_OUT_OF_RANGE");
    const owner = input.stageCapture && stageFrameOwner(workspaceRoot, projectId, input.revision, startFrame, endFrame, input.stageCapture);
    let previewJobId = input.previewJobId;
    if (!input.exportArtifactId && !input.unitProof) {
      const job = coveringPreview(application, projectId, input);
      if (job.status !== "succeeded") return reply.status(202).send({ status: job.status, previewJobId: job.id, error: job.error });
      previewJobId = job.id;
    }
    const page = await inspectRenderedPage(application, { projectId, revision: input.revision, previewJobId,
      exportArtifactId: input.exportArtifactId, unitProof: input.unitProof,
      range: { startFrame, endFrame }, sampleFps: input.sampleFps, offset: input.offset }, workspaceRoot);
    const sourceId = previewJobId ?? input.exportArtifactId ?? input.unitProof?.jobId;
    const pageRef = owner && sourceId && await recordFramePage(workspaceRoot, {
      owner, sourceId, sourceHash: page.source_hash, range: { start: startFrame, end: endFrame },
      sampleFps: page.sample_fps, offset: page.offset, total: page.total_frames, frames: page.frames.map(({ frame }) => ({ frame }))
    });
    return { status: "ready", revision: page.revision, previewJobId, exportArtifactId: page.exportArtifactId, pageRef, sourceId,
      unitProof: page.unitProof, sourceHash: page.source_hash,
      offset: page.offset, total: page.total_frames, nextOffset: page.next_offset,
      frames: page.frames.map(({ frame, time_ms, relativePath }) => ({ frame, timeMs: time_ms, relativePath: relativePath.replaceAll("\\", "/") })) };
  });
  app.get("/api/projects/:projectId/unit-proofs/:jobId", async request => {
    const { projectId, jobId } = z.object({ projectId: z.string(), jobId: z.string() }).parse(request.params);
    const { ticket, runId, revision } = z.object({ ticket: z.string(), runId: z.string(),
      revision: z.coerce.number().int().positive() }).parse(request.query);
    const { path, startFrame, endFrame } = await readWorkbenchUnitProof(application, workspaceRoot, projectId, { jobId, runId, ticket, revision });
    return { path, startFrame, endFrame };
  });
  app.post("/api/projects/:projectId/workbench-observations", async (request) => {
    const { projectId } = z.object({ projectId: idSchema }).parse(request.params);
    const body = z.object({
      runId: idSchema.optional(), operationId: productionOperationIdSchema, revision: z.number().int().positive(),
      pass: z.enum(["audio_only", "mute_visual", "audiovisual", "first_viewer", "mode_specific"]),
      method: z.enum(["frames", "continuous_video", "audio", "audiovisual"]),
      observer: z.string().trim().min(1).max(160), observation: z.string().trim().min(1).max(2000),
      startFrame: z.number().int().nonnegative(), endFrame: z.number().int().positive(),
      playedRange: z.object({ startFrame: z.number().int().nonnegative(), endFrame: z.number().int().positive() }).strict().optional(),
      stageVisual: z.object({ ticket: idSchema, pageRefs: z.array(idSchema).min(1), sourceId: idSchema, sourceHash: idSchema,
        unitProof: unitProofSchema.optional(), findingId: idSchema.optional(), outcome: z.enum(["confirmed", "issue", "inconclusive"]) }).strict().optional(),
      adoptionRefs: z.array(z.object({ productionRunId: idSchema, decisionId: idSchema }).strict()).optional(),
      referenceReviews: z.array(referenceReviewInputSchema).optional(),
      responsibilityReviews: z.array(responsibilityReviewInputSchema).optional(),
      finding: z.object({ category: z.enum(["semantic", "pacing", "attention", "motion", "typography", "audio", "mode_specific"]), severity: z.enum(["blocking", "warning", "major", "minor", "suggestion", "inconclusive"]), summary: z.string().trim().min(1).max(2000), impact: z.string().trim().min(1).max(2000), objectId: idSchema.optional() }).strict().optional()
    }).strict().parse(request.body);
    const snapshot = application.readProject(projectId, body.revision).snapshot;
    if (body.endFrame <= body.startFrame || body.endFrame > snapshot.timeline.durationInFrames) throw new DomainError("观察范围超出目标版本", "EDITORIAL_EVIDENCE_RANGE_INVALID");
    const playedRange = body.playedRange;
    if (playedRange && (playedRange.startFrame > body.startFrame || playedRange.endFrame < body.endFrame
      || playedRange.endFrame > snapshot.timeline.durationInFrames)) {
      throw new DomainError("请在当前版本工作台播放完整观察范围", "WORKBENCH_PLAYBACK_RANGE_REQUIRED");
    }
    const stage = body.stageVisual;
    if (stage) {
      const owner = stageFrameOwner(workspaceRoot, projectId, body.revision, body.startFrame, body.endFrame,
        { ticket: stage.ticket, agentId: body.observer }, stage.findingId);
      if (owner.runId !== body.runId || body.method !== "frames" || body.pass !== "mute_visual"
        || (stage.outcome === "issue") !== (!!body.finding || [...body.referenceReviews ?? [], ...body.responsibilityReviews ?? []].some(review => review.outcome === "issue"))
        || stage.outcome === "confirmed" && [...body.referenceReviews ?? [], ...body.responsibilityReviews ?? []]
          .some(review => review.outcome !== "confirmed"))
        throw new Error("阶段帧页、观察轮次与作者结论不符");
      const current = stage.unitProof
        ? await readWorkbenchUnitProof(application, workspaceRoot, projectId, stage.unitProof)
        : await renderedAnalysisSource(application, projectId, stage.sourceId.startsWith("job_") ? { previewJobId: stage.sourceId }
          : { exportArtifactId: stage.sourceId });
      if (current.hash !== stage.sourceHash || (stage.unitProof ? stage.unitProof.jobId !== stage.sourceId || stage.unitProof.revision !== body.revision
        : "composition" in current && current.composition.revision !== body.revision))
        throw new Error("同版审片文件已变化，请重新取页");
      await requireFramePageCoverage(workspaceRoot, stage.pageRefs, owner, { sourceId: stage.sourceId, sourceHash: stage.sourceHash },
        stage.outcome === "confirmed" ? { start: body.startFrame, end: body.endFrame } : undefined);
    }
    const workbenchCapture = body.method === "frames" || playedRange
      ? { playedRange, stageVisual: stage && { ticket: stage.ticket, pageRefs: stage.pageRefs,
        ...(stage.findingId ? { findingId: stage.findingId } : {}), outcome: stage.outcome } } : undefined;
    if (body.referenceReviews?.some(item => item.outcome === "issue" && !item.impact?.trim())) {
      throw new DomainError("参考需要修复时请说明影响", "REFERENCE_REVIEW_DETAILS_REQUIRED");
    }
    const runOperationId = `workbench_run_${createHash("sha256").update(body.operationId).digest("hex")}`;
    const runId = body.runId ?? (await application.startProductionRun({ projectId, baseRevision: body.revision, intent: "review_only", completionScope: { kind: "frames", startFrame: body.startFrame, endFrame: body.endFrame }, operationId: runOperationId, loadedSkills: [] })).id;
    const report = await application.recordEditorialQualityReview({
      projectId, runId, operationId: body.operationId, revision: body.revision, passes: [body.pass], previewEvidence: [],
      observations: [{ source: "workbench", observer: body.observer, clientEnvironment: request.headers["user-agent"], workbenchCapture, pass: body.pass, method: body.method, startFrame: body.startFrame, endFrame: body.endFrame, observation: body.observation, adoptionRefs: body.adoptionRefs, referenceReviews: body.referenceReviews, responsibilityReviews: body.responsibilityReviews }],
      findings: body.finding ? [{ ...body.finding, pass: body.pass, evidence: body.observation, frameRange: { startFrame: body.startFrame, endFrame: body.endFrame } }] : []
    });
    const evidence = [...(report.editorialReviewHistory ?? []), ...(report.editorialReview ? [report.editorialReview] : [])]
      .flatMap(review => review.evidenceRecords ?? []).find(entry => entry.operationId === body.operationId);
    const findingIds = evidence ? [...new Set([...(report.editorialReview?.findings ?? []).filter(item =>
      item.workbenchEvidenceId === evidence.id || item.referenceEvidenceId === evidence.id || item.responsibilityEvidenceId === evidence.id).map(item => item.id),
      ...(body.referenceReviews ?? []).flatMap(item => item.outcome === "issue" && item.findingId ? [item.findingId] : [])])] : [];
    return { runId, review: report.editorialReview, evidenceId: evidence?.id, findingIds };
  });

  app.post("/api/projects/:projectId/editorial-resolutions", async (request) => {
    const { projectId } = z.object({ projectId: idSchema }).parse(request.params);
    const body = z.object({ runId: idSchema, operationId: productionOperationIdSchema, revision: z.number().int().positive(), pass: z.enum(["audio_only", "mute_visual", "audiovisual", "first_viewer", "mode_specific"]), findingId: idSchema, evidenceIds: z.array(idSchema).min(1).max(40), note: z.string().trim().min(1).max(2000), scope: z.enum(["caption_text", "stage_visual"]).optional() }).strict().parse(request.body);
    if (body.scope === "stage_visual") {
      const review = await application.readEditorialQualityReview({ projectId, revision: body.revision });
      const records = body.evidenceIds.map(id => review?.evidenceRecords?.find(entry => entry.id === id));
      const log = new HostDispatchLog(join(workspaceRoot, "production-dispatch"), true);
      try {
        for (const entry of records) {
          const stage = entry?.workbenchCapture?.stageVisual;
          const ticket = stage && log.read(stage.ticket);
          const order = ticket?.context as DirectorOrder | undefined;
          if (!entry || !ticket || ticket.runId !== body.runId || ticket.sentTo !== entry.observer
            || ticket.revision !== body.revision || ticket.replacedByReviewTicketId || ticket.unavailableReason
            || stage?.findingId && stage.findingId !== body.findingId
            || !order?.stageReview?.findingIds?.includes(body.findingId))
            throw new Error("请通过导演签发的本版复查票核对原问题");
        }
      } finally { log.close(); }
    }
    const report = await application.recordEditorialQualityReview({ projectId, runId: body.runId, operationId: body.operationId, revision: body.revision, passes: [body.pass], previewEvidence: [], observations: [], findings: [], resolutions: [{ findingId: body.findingId, evidenceIds: body.evidenceIds, note: body.note, scope: body.scope }] });
    return { runId: body.runId, review: report.editorialReview };
  });
}
