import { recordFramePage } from "../../../../packages/edit-application/src/frame-page-evidence.js";
import { stageCaptureSchema, stageFrameOwner } from "../workbench-review-routes.js";
import { readJobDiagnostics } from "../job-diagnostics.js";
import { referenceReviewToolInputSchema, responsibilityReviewToolInputSchema } from "../../../../packages/contracts/src/editorial-inputs.js";
import { z } from "zod";
import { DomainError } from "@videocut/domain";
import { evaluateQuality, evaluateQualityWithBrowser } from "@videocut/quality";
import { readFile } from "node:fs/promises";
import { inspectRenderedPage } from "../preview-inspection.js";
import { unitProofSchema } from "../workbench-unit-proof.js";
import { productionCoordinationSummary, productionCoordinationView } from "../production-briefs.js";
import type { McpContext } from "./context.js";
import type { McpToolGroups } from "./tool-groups.js";
import { asText, asError } from "./results.js";
import { applicationCompletionScope, productionCompletionScopeSchema, productionOperationIdSchema, referenceReviewFromTool, responsibilityReviewFromTool } from "./production-input.js";

export function registerReviewTools(groups: McpToolGroups, context: McpContext) {
  const { application, skillsRoot, workspaceRoot, projectIdFrom } = context;

  groups.production_quality.registerTool("validate_project_graph", {
    title: "验证项目对象图",
    description: "检查 Story、Scene、Item、Cue、Caption、Speech 与人物表演是否存在悬空引用；不会修改项目。",
    inputSchema: { project_id: z.string().optional() },
    annotations: { readOnlyHint: true }
  }, async ({ project_id }) => {
    try {
      const state = application.readProject(projectIdFrom(project_id));
      const report = evaluateQuality(state.snapshot, state.revision.number, undefined, undefined, state.reviews);
      return asText({ valid: !report.issues.some((entry) => entry.code === "PROJECT_GRAPH_INVALID"), issues: report.issues.filter((entry) => entry.code === "PROJECT_GRAPH_INVALID") });
    } catch (error) { return asError(error); }
  });

  groups.production_quality.registerTool("read_quality_report", {
    title: "读取质量报告",
    description: "执行技术检查、从指定 Revision 的 Story/VisualTreatment/有效对象推导整片对账，并返回逐轮审阅缺口和跨Run未关闭问题。字幕使用与Renderer相同的已部署Chromium、字体、字号、字重和安全宽度批量实测；浏览器不可用会明确失败，不回退到字符宽度估算。不会把布局通过、对象存在、抽帧或局部审片伪装成整片通过；只读，不创建Job或视频Revision。",
    inputSchema: { project_id: z.string().optional(), revision: z.number().int().positive().optional() },
    annotations: { readOnlyHint: true }
  }, async ({ project_id, revision }) => {
    try {
      const projectId = projectIdFrom(project_id);
      const state = application.readProject(projectId, revision);
      const editorialReview = await application.readEditorialQualityReview({ projectId, revision: state.revision.number });
      const quality = await evaluateQualityWithBrowser(state.snapshot, state.revision.number, editorialReview, state.reviews);
      return asText(await application.addDeliveryQualityIssues(projectId, state.revision.number, quality, editorialReview));
    } catch (error) { return asError(error); }
  });

  groups.production_quality.registerTool("render_preview_range", {
    title: "生成预览文件",
    description: "为文件交接、离线检查或渲染差异诊断生成指定版本的预览文件。整片使用普通 MP4 播放；问题定位后以固定 Revision 生成返修范围与前后接点。范围按 Timeline 半开区间 [from_frame,to_frame) 计，省略时覆盖目标时间线；可覆盖全片，不适用 inspect_asset 的短范围限制。track_job 成功后的 result 包含 revision、fromFrame、toFrame、path、sourceHash 和范围内的 motionCues（Cue、Work、定义哈希及相交帧段）；有音轨时 result.audio 包含实际输出完整解码的 integratedLufs、truePeakDbfs、loudnessRangeLu 和 method。测量只代表该输出的合成范围，局部值不能当全片值，也不是原 WAV 的独立测量或真实听审。",
    inputSchema: {
      project_id: z.string().optional(),
      revision: z.number().int().positive().optional(),
      from_frame: z.number().int().nonnegative().optional(),
      to_frame: z.number().int().positive().optional(),
      idempotency_key: z.string().optional()
    }
  }, async ({ project_id, revision, from_frame, to_frame, idempotency_key }) => {
    try { return asText(application.submitPreview({ projectId: projectIdFrom(project_id), revision, fromFrame: from_frame, toFrame: to_frame, idempotencyKey: idempotency_key })); } catch (error) { return asError(error); }
  });

  groups.production_quality.registerTool("inspect_composed_frames", {
    title: "检查真实合成帧",
    description: "按项目帧半开区间 range 和 sample_fps（可用小数）批量取合成图。提供一个来源：固定预览 preview_job_id、指定导出 export_artifact_id 或工作台单场校样 unit_proof。按 next_offset 翻页。也可指定 1–12 个项目帧，超过时分批调用。省略所有帧选择取首中尾。返回含同版字幕和各层的 JPEG、项目帧号、时码及来源身份。指定 range 并省略 sample_fps 可逐项目帧。纯视觉票用 stage_capture 留页。",
    inputSchema: {
      project_id: z.string().optional(),
      preview_job_id: z.string().min(1).optional(), export_artifact_id: z.string().min(1).optional(),
      unit_proof: unitProofSchema.optional().describe("单场校样取自其工作台链接，传 jobId、ticket、runId、revision，按项目帧取含同版字幕的画面。"),
      frames: z.array(z.number().int().nonnegative()).min(1).max(12).optional(),
      range: z.object({ startFrame: z.number().int().nonnegative(), endFrame: z.number().int().positive() }).strict().optional(),
      stage_capture: stageCaptureSchema.optional(),
      sample_fps: z.number().finite().positive().optional(), offset: z.number().int().nonnegative().optional(),
      limit: z.number().int().min(1).max(96).optional()
    },
    annotations: { readOnlyHint: false }
  }, async ({ project_id, preview_job_id, export_artifact_id, unit_proof, sample_fps, stage_capture, ...selection }) => {
    try {
      const projectId = projectIdFrom(project_id);
      const page = await inspectRenderedPage(application, { projectId, previewJobId: preview_job_id, exportArtifactId: export_artifact_id,
        unitProof: unit_proof, sampleFps: sample_fps, ...selection }, workspaceRoot);
      const pictures = await Promise.all(page.frames.map(async frame => ({
        type: "image" as const, mimeType: "image/jpeg", data: (await readFile(frame.path)).toString("base64")
      })));
      let page_ref: string | undefined;
      const sourceId = preview_job_id ?? export_artifact_id ?? unit_proof?.jobId;
      if (stage_capture) {
        if (!selection.range || !sourceId) throw new Error("阶段留页须指定同版来源和项目帧区间");
        const { startFrame, endFrame } = page.range;
        const owner = stageFrameOwner(workspaceRoot, projectId, page.revision, startFrame, endFrame, stage_capture);
        page_ref = await recordFramePage(workspaceRoot, { owner, sourceId, sourceHash: page.source_hash,
          range: { start: startFrame, end: endFrame }, sampleFps: page.sample_fps,
          offset: page.offset, total: page.total_frames, frames: page.frames.map(({ frame }) => ({ frame })) });
      }
      return { content: [...asText({ ...page, page_ref, sourceId }).content, ...pictures] };
    } catch (error) { return asError(error); }
  });

  const production_submit_export = groups.delivery.registerTool("submit_export", {
    title: "提交导出",
    description: "固定目标 Revision，按 draft 或 delivery 用途提交导出。完整新制正式交付先核对同版冻结制作回件、主要参考连续对照、整片声画观察和必修问题，再执行预检与渲染。最终文件的独立审片及用户认可在导出后分别记录。",
    inputSchema: { project_id: z.string().optional(), revision: z.number().int().positive().optional(), purpose: z.enum(["draft", "delivery"]).optional(), idempotency_key: z.string().optional(), preflight_job_id: z.string().optional() }
  }, async ({ project_id, revision, purpose, idempotency_key, preflight_job_id }) => {
    try { const projectId = projectIdFrom(project_id); if ((purpose ?? "delivery") === "delivery") await application.assertDeliveryQuality(projectId, revision);
      return asText(application.submitExport({ projectId, revision, purpose, idempotencyKey: idempotency_key, preflightJobId: preflight_job_id })); } catch (error) { return asError(error); }
  });

  const production_run_render_preflight = groups.delivery.registerTool("run_render_preflight", {
    title: "执行渲染前检查",
    description: "固定目标 Revision，检查实际引用素材、本地文件、可解码性、Mask 与当前 Remotion 组件依赖；检查通过不替代正式渲染或完整审片。",
    inputSchema: { project_id: z.string().optional(), revision: z.number().int().positive().optional(), purpose: z.enum(["draft", "delivery"]).optional(), idempotency_key: z.string().optional() }
  }, async ({ project_id, revision, purpose, idempotency_key }) => {
    try { return asText(application.submitRenderPreflight({ projectId: projectIdFrom(project_id), revision, purpose, idempotencyKey: idempotency_key })); } catch (error) { return asError(error); }
  });

  const production_track_export = groups.delivery.registerTool("track_export", {
    title: "跟踪导出任务",
    description: "读取指定 Export Job 的状态、Render Preflight、最终文件校验和 Artifact ID；Job 成功不等于用户已批准。",
    inputSchema: { project_id: z.string().optional(), job_id: z.string().min(1) },
    annotations: { readOnlyHint: true }
  }, async ({ project_id, job_id }) => {
    try {
      const projectId = projectIdFrom(project_id);
      const job = application.trackJob(job_id);
      if (job.projectId !== projectId || job.kind !== "export") throw new DomainError("该任务不是当前项目的 Export Job", "EXPORT_JOB_NOT_FOUND");
      return asText(job);
    } catch (error) { return asError(error); }
  });

  const production_read_export_artifact = groups.delivery.registerTool("read_export_artifact", {
    title: "读取导出产物",
    description: "读取不可变 ExportArtifact 的目标 Revision、哈希、技术校验、来源清单、成片复核和批准状态。",
    inputSchema: { project_id: z.string().optional(), artifact_id: z.string().min(1) },
    annotations: { readOnlyHint: true }
  }, async ({ project_id, artifact_id }) => {
    try { return asText(application.readExportArtifact({ projectId: projectIdFrom(project_id), artifactId: artifact_id })); } catch (error) { return asError(error); }
  });

  groups.delivery.registerTool("record_export_artifact_review", {
    title: "记录最终文件复核",
    description: "按实际观察追加固定文件审阅；逐条参考对照填写原片关系、本片实现、差异和明确结论，issue 自动登记必修问题。同一操作编号安全重试，抽样观察不充当连续声画。",
    inputSchema: {
      project_id: z.string().optional(), artifact_id: z.string().min(1), operation_id: productionOperationIdSchema.optional(),
      run_id: z.string().min(1).optional(), assignment_id: z.string().min(1).optional(), observer: z.string().trim().min(1).optional(),
      passes: z.array(z.enum(["audio_only", "mute_visual", "audiovisual", "first_viewer", "mode_specific"])).max(5).optional(),
      evidence: z.array(z.string().min(1).max(2000)).max(40).optional(),
      findings: z.array(z.object({ pass: z.enum(["audio_only", "mute_visual", "audiovisual", "first_viewer", "mode_specific"]),
        severity: z.enum(["blocking", "warning", "major", "minor", "suggestion", "inconclusive"]),
        category: z.enum(["semantic", "pacing", "attention", "motion", "typography", "audio", "mode_specific"]),
        summary: z.string().min(1).max(2000), evidence: z.string().min(1).max(2000), impact: z.string().min(1).max(2000),
        suggested_fix: z.string().max(2000).optional(), verification_method: z.string().max(2000).optional(), object_id: z.string().optional(),
        frame_range: z.object({ start_frame: z.number().int().nonnegative(), end_frame: z.number().int().positive() }).strict().optional() }).strict()).max(120).optional(),
      observations: z.array(z.object({ check: z.enum(["audiovisual", "event_sync", "reference"]), pass: z.enum(["audio_only", "mute_visual", "audiovisual", "first_viewer", "mode_specific"]).optional(), subject_id: z.string().min(1).optional(), required: z.boolean().optional(),
        method: z.enum(["frames", "continuous_video", "audio", "audiovisual", "sampled_av", "event_measurement"]),
        outcome: z.enum(["confirmed", "issue", "inconclusive"]), start_frame: z.number().int().nonnegative(), end_frame: z.number().int().positive(),
        note: z.string().trim().min(1).max(2000), media_observation_ids: z.array(z.string().min(1)).max(40).optional(),
        reference_reviews: z.array(referenceReviewToolInputSchema).max(40).optional(),
        responsibility_reviews: z.array(responsibilityReviewToolInputSchema).max(40).optional()
      }).strict()).max(120).optional(),
      resolutions: z.array(z.object({ finding_id: z.string().min(1), evidence_ids: z.array(z.string().min(1)).min(1).max(40), note: z.string().trim().min(1).max(2000) }).strict()).max(40).optional()
    }
  }, async input => {
    try {
      return asText(await application.recordExportArtifactReview({
        projectId: projectIdFrom(input.project_id), artifactId: input.artifact_id, operationId: input.operation_id,
        runId: input.run_id, assignmentId: input.assignment_id, observer: input.observer, passes: input.passes, evidence: input.evidence,
        findings: input.findings?.map(finding => ({ pass: finding.pass, severity: finding.severity, category: finding.category,
          summary: finding.summary, evidence: finding.evidence, impact: finding.impact, suggestedFix: finding.suggested_fix,
          verificationMethod: finding.verification_method, objectId: finding.object_id,
          frameRange: finding.frame_range && { startFrame: finding.frame_range.start_frame, endFrame: finding.frame_range.end_frame } })),
        observations: input.observations?.map(observation => ({ check: observation.check, pass: observation.pass, subjectId: observation.subject_id, required: observation.required,
          method: observation.method, outcome: observation.outcome, startFrame: observation.start_frame, endFrame: observation.end_frame,
          note: observation.note, mediaObservationIds: observation.media_observation_ids,
          referenceReviews: observation.reference_reviews?.map(referenceReviewFromTool),
          responsibilityReviews: observation.responsibility_reviews?.map(responsibilityReviewFromTool) })),
        resolutions: input.resolutions?.map(item => ({ findingId: item.finding_id, evidenceIds: item.evidence_ids, note: item.note }))
      }));
    } catch (error) { return asError(error); }
  });

  groups.delivery.registerTool("approve_export_artifact", {
    title: "批准交付产物",
    description: "仅在用户明确确认此文件后登记人工定稿；须传 file_hash 与 confirmed_by_user=true。无需 AI 五轮审阅；导出成功、AI 判断或用户沉默均不表示批准。后续 Revision 不继承此批准。",
    inputSchema: { project_id: z.string().optional(), artifact_id: z.string().min(1), file_hash: z.string().regex(/^[a-f0-9]{64}$/u), confirmed_by_user: z.literal(true), note: z.string().max(1_000).optional() }
  }, async ({ project_id, artifact_id, file_hash, confirmed_by_user, note }) => {
    try { return asText(await application.approveExportArtifact({ projectId: projectIdFrom(project_id), artifactId: artifact_id, fileHash: file_hash, confirmedByUser: confirmed_by_user, note })); } catch (error) { return asError(error); }
  });

  groups.delivery.registerTool("read_job_diagnostics", {
    title: "读取任务失败诊断", description: "只读获取指定Job的阶段、异常链、浏览器事件和错误输出。仅读取该Job独立诊断目录，不接受文件路径，不改项目或任务。",
    inputSchema: { project_id: z.string().optional(), job_id: z.string() }, annotations: { readOnlyHint: true }
  }, async ({ project_id, job_id }) => { try {
    const job = application.trackJob(job_id);
    if (job.projectId !== projectIdFrom(project_id)) throw new DomainError("Job不属于当前项目", "JOB_PROJECT_MISMATCH");
    return asText(await readJobDiagnostics(workspaceRoot, job));
  } catch (error) { return asError(error); } });

  const production_read_production_status = groups.delivery.registerTool("read_production_status", {
    title: "读取实际制作状态", description: "读取项目制作状态和审阅覆盖。coordination_summary 按 Run 返回状态和原件编号，coordination 可用 draft_id 仅展开指定冻结稿的待办原件。完整解说新片的 progress 列出可推进事项和已登记的等待任务，preparation.directWholeFilm 给出整片直接制作缺口和当前采用清单；cutawayOverlaps 标出与受管主视觉重叠、需视觉作者判断的辅助镜头。work.direct 可按原幂等键查回直接制作任务。audio.intentCoverage 按当前声音意图列出已明确留白、未上轨、需重绑和已上轨。用 run_id 与 reference_decision_id 读取视觉设计候选或导演采用的参考对照；用 reference_artifact_id 读取成片导出修订的参考对照。",
    inputSchema: { project_id: z.string().optional(), run_id: z.string().min(1).optional(), completion_scope: productionCompletionScopeSchema.optional(),
      reference_decision_id: z.string().min(1).optional(), reference_artifact_id: z.string().min(1).optional(),
      view: z.enum(["coordination", "coordination_summary"]).optional(), draft_id: z.string().min(1).optional() }, annotations: { readOnlyHint: true }
  }, async ({ project_id, run_id, completion_scope, reference_decision_id, reference_artifact_id, view, draft_id }) => {
    try {
      if ((completion_scope || reference_decision_id) && !run_id) throw new DomainError("completion_scope 和 reference_decision_id 需要 run_id", "PRODUCTION_STATUS_CONTEXT_REQUIRED");
      if (reference_decision_id && reference_artifact_id) throw new DomainError("请指定一个参考对照目标", "PRODUCTION_STATUS_CONTEXT_REQUIRED");
      const context = { runId: run_id, completionScope: completion_scope ? applicationCompletionScope(completion_scope) : undefined,
        referenceDecisionId: reference_decision_id, referenceArtifactId: reference_artifact_id };
      if (view && (!project_id || !run_id)) throw new DomainError("协调视图需要 project_id 和 run_id", "PRODUCTION_STATUS_CONTEXT_REQUIRED");
      if (draft_id && view !== "coordination") throw new DomainError("draft_id 需要 coordination 视图", "PRODUCTION_STATUS_CONTEXT_REQUIRED");
      const projectId = projectIdFrom(project_id);
      if (view && run_id) {
        const report = await application.readSkillExecutionReport({ projectId, runId: run_id });
        const state = application.readProject(projectId);
        const status = await application.readProductionStatus(projectId, context, { report, state });
        return asText(view === "coordination_summary" ? productionCoordinationSummary(status, report, state.snapshot)
          : await productionCoordinationView(status, report, skillsRoot, application, draft_id));
      }
      return asText(await application.readProductionStatus(projectId, context));
    } catch (error) { return asError(error); }
  });

  // 复用正式工具的输入 Schema 和写入逻辑，发行与源码使用同一协调入口。
  groups.delivery.registerTool("read_production_delivery", {
    title: "读回本次制作的正式成片",
    inputSchema: { project_id: z.string().min(1), run_id: z.string().min(1) },
    annotations: { readOnlyHint: true }
  }, async ({ project_id, run_id }) => {
    try { return asText(await application.readRunDelivery({ projectId: project_id, runId: run_id })); }
    catch (error) { return asError(error); }
  });

  return {
    submit_export: production_submit_export,
    run_render_preflight: production_run_render_preflight,
    track_export: production_track_export,
    read_export_artifact: production_read_export_artifact,
    read_production_status: production_read_production_status
  };
}
