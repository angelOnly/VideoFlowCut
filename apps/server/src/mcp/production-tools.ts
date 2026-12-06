import { isDeepStrictEqual } from "node:util";
import { HostDispatchLog, readDeviationApprovals } from "../production/host-dispatch.js";
import { missingDraftObservation } from "../production/author-deliveries.js";
import { referenceReviewToolInputSchema, responsibilityReviewToolInputSchema } from "../../../../packages/contracts/src/editorial-inputs.js";
import { access, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { DomainError } from "@videocut/domain";
import { productionUnitHandoffSchema, type DeviationApproval } from "../../../../packages/contracts/src/production-unit-handoff.js";
import { sha256File } from "../media-hash.js";
import type { McpContext } from "./context.js";
import type { McpToolGroups } from "./tool-groups.js";
import { asText, asError } from "./results.js";
import { applicationCompletionScope, productionCompletionScopeSchema, productionOperationIdSchema, referenceReviewFromTool, responsibilityReviewFromTool, hostAssignmentReceipt } from "./production-input.js";

export function registerProductionTools(groups: McpToolGroups, context: McpContext) {
  const { application, workspaceRoot, projectIdFrom, skillsRoot } = context;

  const production_start_production_run = groups.production_quality.registerTool("start_production_run", {
    title: "开始 ProductionRun",
    description: "建立本次制作审计。loaded_skills 和 loaded_references 声明当前加载的已发布文件，工具核对文件存在并登记运行版本。",
    inputSchema: {
      project_id: z.string().optional(),
      base_revision_id: z.number().int().positive(),
      intent: z.enum(["full_creation", "visual_rework", "local_edit", "review_only"]),
      completion_scope: productionCompletionScopeSchema,
      operation_id: productionOperationIdSchema,
      loaded_skills: z.array(z.string().min(1)).min(1).max(40),
      loaded_references: z.array(z.string().min(1)).max(120).optional(),
      delivery_review_required: z.boolean().optional(), delivery_production_run_id: z.string().min(1).optional()
    }
  }, async ({ project_id, base_revision_id, intent, completion_scope, operation_id, loaded_skills, loaded_references, delivery_review_required, delivery_production_run_id }) => {
    try {
      const skillFiles = loaded_skills.map(value => {
        const id = value.replace(/^videoflowcut:/u, "");
        if (!/^[a-z0-9][a-z0-9-]*$/u.test(id)) throw new Error(`未知制作技能：${value}`);
        return `${id}/SKILL.md`;
      });
      const references = (loaded_references ?? []).map(value => {
        const file = value.replaceAll("\\", "/").replace(/^(?:\.agents\/skills\/|plugins\/videoflowcut\/skills\/)/u, "").split("#", 1)[0]!;
        if (!/^[a-z0-9_-]+\/(?:[a-z0-9_-]+\/)*[^/:]+\.md$/iu.test(file)
          || file.split("/").some(part => part === "." || part === "..")) throw new Error(`未知制作参考：${value}`);
        return file;
      });
      for (const file of new Set([...skillFiles, ...references])) {
        const entry = await stat(join(skillsRoot, file)).catch(() => undefined);
        if (!entry?.isFile()) throw new Error(`当前发行目录缺少制作技能文件：${file}`);
      }
      const runtime = await context.readRuntimeReleaseStatus().catch(() => undefined);
      const run = await application.startProductionRun({
        releaseEvidence: { mcpReleaseId: context.runtimeConfig.runtime.releaseId, runtimeReleaseId: runtime?.releaseId,
          source: runtime ? "runtime-status" : "mcp-config" },
        projectId: projectIdFrom(project_id),
        baseRevision: base_revision_id,
        intent,
        completionScope: applicationCompletionScope(completion_scope),
        operationId: operation_id,
        loadedSkills: loaded_skills,
        loadedReferences: loaded_references,
        deliveryReviewRequired: delivery_review_required, deliveryProductionRunId: delivery_production_run_id
      });
      if (intent === "full_creation" && completion_scope.kind === "project"
        && application.readProject(run.projectId).snapshot.project.profile === "visual_explainer") {
        const status = await application.readProductionStatus(run.projectId, { runId: run.id });
        return asText({ ...run, progress: status.progress });
      }
      return asText(run);
    } catch (error) { return asError(error); }
  });

  const production_update_production_run = groups.production_quality.registerTool("update_production_run", {
    title: "更新制作职责与范围",
    description: "登记分派、接替、任务目标和逐单元交接。watch_job 将原 Job、实际范围、是否必需和回件后的动作关联到当前 Run；完成接回后用 unwatch_job 解除等待。record_unit_handoff 的 submit_draft 将 body 原样保存为受管 Markdown，登记 draft.path 和 draft.sha256，并冻结模板、参考、素材绑定与实料试用。完整解说主单元使用 full_reference，在 body 的 A 节保存完整原片逐拍观察，V2 template.research 保存观察索引。改编引用同项导演批准，独立局部机制使用 local_mechanism。视觉作者发现原稿缺口时用当前视觉票的 return_draft 退回当前 draftId，附原片时间和差异。通过制作前核验后，视觉作者用 submit_comparison 冻结完整动态对照，原创意作者用 review_comparison 复用同稿 A 和时间映射，按问题核看同版对照，结构用项目帧，动态及声画疑点用实际连续短段，V2 提交 elementReviews 与 relationReviews，视觉作者用 accept_draft 引用当前对照及确认接件。使用当前审计版本和稳定操作编号，回读 unitHandoffs。",
    inputSchema: {
      project_id: z.string().optional(), run_id: z.string().min(1), expected_audit_version: z.number().int().positive(), operation_id: productionOperationIdSchema,
      action: z.enum(["update_scope", "add_assignment", "replace_assignment", "select_delivery_artifact", "record_unit_handoff", "watch_job", "unwatch_job"]), completion_scope: productionCompletionScopeSchema.optional(), reason: z.string().optional(), artifact_id: z.string().min(1).optional(),
      job_id: z.string().min(1).optional(), job_scope: productionCompletionScopeSchema.optional(), required: z.boolean().optional(), next_action: z.string().min(1).optional(), assignment_id: z.string().min(1).optional(),
      handoff: productionUnitHandoffSchema.optional(),
      assignment: z.object({ assignment_id: z.string().min(1), agent_id: z.string().min(1),
        responsibilities: z.array(z.enum(["director", "narration", "asset_sourcing", "creative_research", "visual_design", "motion_research", "review"])).min(1),
        skill_ids: z.array(z.string().min(1)).min(1), scope: productionCompletionScopeSchema,
        input_revision: z.number().int().positive().nullable(), supersedes_assignment_id: z.string().optional() }).strict().optional()
    }
  }, async (input, extra) => {
    try {
      const base = { projectId: projectIdFrom(input.project_id), runId: input.run_id, expectedAuditVersion: input.expected_audit_version, operationId: input.operation_id };
      if (input.action === "update_scope") {
        if (!input.completion_scope || !input.reason) throw new DomainError("调整范围需要目标范围和原因", "PRODUCTION_SCOPE_REASON_REQUIRED");
        return asText(await application.updateProductionRun({ ...base, action: input.action, completionScope: applicationCompletionScope(input.completion_scope), reason: input.reason }));
      }
      if (input.action === "select_delivery_artifact") {
        if (!input.artifact_id) throw new DomainError("请选择交付文件", "PRODUCTION_DELIVERY_ARTIFACT_INVALID");
        return asText(await application.updateProductionRun({ ...base, action: input.action, artifactId: input.artifact_id }));
      }
      if (input.action === "record_unit_handoff") {
        if (!input.handoff) throw new DomainError("请交回具体单元的本片正文或视觉接件结果", "PRODUCTION_UNIT_HANDOFF_INVALID");
        let deviationApprovals: DeviationApproval[] | undefined;
        if (input.handoff.action === "submit_draft" && input.handoff.template?.deviations?.length) {
          const directory = join(workspaceRoot, "production-dispatch");
          if (await access(join(directory, "host-dispatch.sqlite")).then(() => true, error => {
            if (error.code === "ENOENT") return false;
            throw error;
          })) {
            const report = await application.readSkillExecutionReport({ projectId: base.projectId, runId: base.runId });
            const log = new HostDispatchLog(directory, true);
            try {
              deviationApprovals = readDeviationApprovals(log, report, input.handoff.template.deviations.map(item => item.approvalProgressId));
            } finally { log.close(); }
          }
        }
        let referenceTicket: Extract<Parameters<typeof application.updateProductionRun>[0], { action: "record_unit_handoff" }>["referenceTicket"];
        if (input.handoff.action === "submit_draft" && !input.handoff.sourceTicket) {
          const draft = input.handoff;
          const directory = join(workspaceRoot, "production-dispatch");
          const log = await access(join(directory, "host-dispatch.sqlite")).then(() => new HostDispatchLog(directory, true), error => {
            if (error.code === "ENOENT") return undefined;
            throw error;
          });
          try {
            if (log?.list(JSON.stringify([base.projectId, base.runId])).some(ticket => {
              const order = ticket.context as import("../production/author-deliveries.js").DirectorOrder | undefined;
              return ticket.code === "DIRECTOR_START" || ticket.assignmentId === draft.assignmentId
                && order?.expectedHandoff === "submit_draft" && order.draftUnits?.some(
                  unit => unit.sceneId === draft.sceneId && unit.unitId === draft.unitId);
            }) && draft.mode === "full_reference") {
              const report = await application.readSkillExecutionReport(base);
              if (!report.unitHandoffs?.some(event => event.action === "submit_draft" && event.operationId === base.operationId))
                throw new Error("本单元正式原稿须引用导演签发的来源票");
            }
          } finally { log?.close(); }
        }
        if (input.handoff.action === "submit_draft" && input.handoff.sourceTicket) {
          const draft = input.handoff;
          const log = new HostDispatchLog(join(workspaceRoot, "production-dispatch"), true);
          try {
            const ticket = log.read(draft.sourceTicket!);
            const order = ticket?.context as import("../production/author-deliveries.js").DirectorOrder | undefined;
            if (!ticket?.sentTo || ticket.assignmentId !== draft.assignmentId || ticket.revision !== draft.inputRevision
              || log.keyFor(ticket.ticket) !== JSON.stringify([base.projectId, base.runId])
              || order?.expectedHandoff !== "submit_draft" || !order.draftUnits?.some(unit => unit.sceneId === draft.sceneId
                && unit.unitId === draft.unitId && unit.startFrame === draft.startFrame && unit.endFrame === draft.endFrame))
              throw new Error("正式稿与导演原票不符");
            if (draft.mode === "full_reference" && !order.referenceRequirement) {
              const report = await application.readSkillExecutionReport(base);
              if (!report.unitHandoffs?.some(event => event.action === "submit_draft" && event.operationId === base.operationId))
                throw new Error(missingDraftObservation);
            }
            if (order.referenceRequirement) referenceTicket = { requirement: order.referenceRequirement, owner: {
              ticket: ticket.ticket, projectId: base.projectId, runId: base.runId, revision: ticket.revision,
              assignmentId: draft.assignmentId, agentId: ticket.sentTo, sceneId: draft.sceneId, unitId: draft.unitId,
              draftId: draft.expectedBaseDraftId ?? undefined
            } };
          } finally { log.close(); }
        }
        if (input.handoff.action === "submit_comparison") {
          const dispatchDirectory = join(workspaceRoot, "production-dispatch");
          const log = await access(join(dispatchDirectory, "host-dispatch.sqlite"))
            .then(() => new HostDispatchLog(dispatchDirectory, true), error => {
              if (error.code === "ENOENT") return undefined;
              throw error;
            });
          try {
            const coordinated = log?.list(JSON.stringify([base.projectId, base.runId])).some(ticket => ticket.code === "DIRECTOR_START");
            if (coordinated) {
              const source = input.handoff.trialSource;
              const ticket = source && log?.read(source.ticket);
              if (!source || !ticket || ticket.runId !== base.runId || ticket.assignmentId !== input.handoff.assignmentId
                || !ticket.trialProofs?.[source.proofJobId] || !/^[a-f0-9]{64}$/u.test(source.comparisonReceiptId))
                throw new Error("源码制作的正式对照须引用本票范围校样");
              const draftId = input.handoff.draftId;
              const report = await application.readSkillExecutionReport({ projectId: base.projectId, runId: base.runId });
              const draft = report.unitHandoffs?.find(event => event.action === "submit_draft" && event.draft.id === draftId);
              const replay = report.unitHandoffs?.some(event => event.action === "submit_comparison" && event.operationId === base.operationId);
              if (!replay && draft?.action === "submit_draft" && draft.draft.mode === "full_reference") {
                if (!draft.draft.referenceRequirement) throw new Error(missingDraftObservation);
                if (!ticket.progress?.some(progress => progress.referenceCheck?.draftId === draftId
                  && progress.referenceCheck.outcome === "confirmed"))
                  throw new Error("正式对照缺少原视觉作者对当前稿的确认");
              }
              const directory = join(application.getProjectRoot(base.projectId), "reports", "unit-drafts",
                base.runId, "comparisons", source.comparisonReceiptId);
              const receipt = JSON.parse(await readFile(join(directory, "receipt.json"), "utf8"));
              if (receipt.ticket !== source.ticket || receipt.draftId !== input.handoff.draftId
                || receipt.comparisonPath !== input.handoff.comparisonPath
                || !isDeepStrictEqual(receipt.trialSource, source)
                || !isDeepStrictEqual(receipt.timeMapping, input.handoff.timeMapping)
                || !isDeepStrictEqual(receipt.stillRange, input.handoff.stillRange)
                || receipt.fileHash !== await sha256File(join(directory, "comparison.mp4")))
                throw new Error("正式对照与受管回执不一致");
            }
          } finally { log?.close(); }
        }
        return asText(await application.updateProductionRun({ ...base, action: input.action, handoff: input.handoff, deviationApprovals, referenceTicket }));
      }
      if (input.action === "watch_job") {
        if (!input.job_id || !input.job_scope || input.required === undefined || !input.next_action) throw new DomainError("等待任务需要 Job、范围、是否必需和回件后的动作", "PRODUCTION_WATCH_INVALID");
        return asText(await application.updateProductionRun({ ...base, action: input.action, jobId: input.job_id,
          scope: applicationCompletionScope(input.job_scope), required: input.required, nextAction: input.next_action, assignmentId: input.assignment_id }));
      }
      if (input.action === "unwatch_job") {
        if (!input.job_id) throw new DomainError("请选择等待的任务", "PRODUCTION_WATCH_INVALID");
        return asText(await application.updateProductionRun({ ...base, action: input.action, jobId: input.job_id }));
      }
      if (!input.assignment) throw new DomainError("分派信息缺失", "PRODUCTION_ASSIGNMENT_INVALID");
      const report = await application.readSkillExecutionReport({ projectId: base.projectId, runId: base.runId });
      const origin = report.deliveryProductionRunId
        ? await application.readSkillExecutionReport({ projectId: base.projectId, runId: report.deliveryProductionRunId }) : report;
      const receipt = Reflect.get(extra, hostAssignmentReceipt);
      if (origin.intent === "full_creation" && origin.completionScope.kind === "project"
        && application.readProject(origin.projectId).snapshot.project.profile === "visual_explainer"
        && !receipt) {
        throw new DomainError("整片解说的作者分派须由宿主送达回执登记", "PRODUCTION_HOST_RECEIPT_REQUIRED");
      }
      const assignment = input.assignment;
      return asText(await application.updateProductionRun({ ...base, action: input.action, ...(receipt === "inspect_material" && { materialInspection: true }), assignment: { assignmentId: assignment.assignment_id,
        agentId: assignment.agent_id, responsibilities: assignment.responsibilities, skillIds: assignment.skill_ids,
        scope: applicationCompletionScope(assignment.scope), inputRevision: assignment.input_revision, supersedesAssignmentId: assignment.supersedes_assignment_id } }));
    } catch (error) { return asError(error); }
  });

  const production_record_creative_decision = groups.production_quality.registerTool("record_creative_decision", {
    title: "记录创作判断",
    description: "持久化作者判断、真实分派、输入版本和上游决定。observed_relation 写原片实见，decision 和 rationale 写选片用途和理由；主参考改为局部借用时，以新决定的 input_decision_ids 关联原决定并说明取舍。完整新制创意研究登记三层覆盖，covered 填实际研究与本片迁移，not_applicable 说明原因。有未完成层次或阻断问题时登记 pending；完整参考的 researched 由创意作者按票选择足以回答问题的方式核对采用段和关键中途，并根据本轮实料试演亲自判断后填写。写入成功仅表示记录已保存。正式采用须引用固定交付及视觉设计。research_references.source_sha256 使用读卡结果顶层资料库指纹。记录后由主任务转交。完整解说新片正式采用覆盖全片的导演稿时，引用同版视觉设计和冻结清单。每个主要视觉单元都要有覆盖其帧段的完整主参考；实际采用的辅助机制、原片区间和保持关系映射到同一版研究决定。前期研究、局部接件和候选设计可按其实际范围登记。",
    inputSchema: {
      project_id: z.string().optional(),
      run_id: z.string().min(1),
      operation_id: productionOperationIdSchema,
      category: z.enum(["story", "semantic", "scene", "visual", "audio", "quality"]),
      decision: z.string().min(1).max(2_000),
      rationale: z.string().min(1).max(4_000),
      object_ids: z.array(z.string()).max(80).optional(),
      evidence: z.array(z.string().max(1_000)).max(80).optional(),
      alternatives: z.array(z.string().max(1_000)).max(20).optional(),
      delivery_ref: z.object({ manifest_path: z.string().min(1), manifest_sha256: z.string().regex(/^[a-f0-9]{64}$/u),
        scene_ids: z.array(z.string().min(1)).min(1) }).strict().optional(),
      phase: z.enum(["creative_research", "motion_research", "visual_design", "adoption"]).optional(),
      assignment_id: z.string().min(1).optional(), input_revision: z.number().int().positive().nullable().optional(),
      input_decision_ids: z.array(z.string().min(1)).optional(), research_outcome: z.enum(["pending", "researched", "not_applicable"]).optional(),
      reused_decision_refs: z.array(z.object({ production_run_id: z.string().min(1), decision_id: z.string().min(1) }).strict()).optional()
        .describe("本次核对后沿用的同职责历史判断，多个来源合计须覆盖本次判断范围；部分沿用与新增判断按范围分别记录"),
      research_coverage: z.object({
        overall_visual: z.enum(["covered", "not_applicable", "pending"]),
        scene_composition: z.enum(["covered", "not_applicable", "pending"]),
        motion_mechanisms: z.enum(["covered", "not_applicable", "pending"]),
        layer_notes: z.object({ overall_visual: z.string().trim().min(1).max(4000).optional(),
          scene_composition: z.string().trim().min(1).max(4000).optional(), motion_mechanisms: z.string().trim().min(1).max(4000).optional()
        }).strict().optional().describe("各已覆盖层次的原片研究和本片迁移正文，分层填写；未完成层次可不填"),
        not_applicable_reasons: z.object({ overall_visual: z.string().trim().min(1).optional(), scene_composition: z.string().trim().min(1).optional(),
          motion_mechanisms: z.string().trim().min(1).optional() }).strict().optional(),
        blocking_questions: z.array(z.string().trim().min(1))
      }).strict().optional(),
      research_references: z.array(z.object({ kind: z.enum(["creative", "motion"]), id: z.string().min(1), source_sha256: z.string().regex(/^[a-f0-9]{64}$/u).describe("读卡结果顶层 source_sha256，表示资料库版本，不是原片文件哈希"),
        start_ms: z.number().finite().nonnegative().optional(), end_ms: z.number().finite().positive().optional(),
        observed_relation: z.string().min(1).max(2000).optional().describe("原片实见。用于逐单元正式照排时，按实际采用区间逐拍登记完整演出句，只用【名称】标可替换内容。") }).strict()).optional(),
      quiet_range: z.object({ start_frame: z.number().int().min(0), end_frame: z.number().int().positive(), reason: z.string().min(1).max(800) }).optional(),
      effect_decision: z.string().max(2_000).optional(),
      rejected_alternative: z.string().max(2_000).optional(),
      mcp_command: z.string().max(160).optional(),
      preview_evidence: z.string().max(2_000).optional(),
      quality_review: z.string().max(2_000).optional()
    }
  }, async (input) => {
    try {
      return asText(await application.recordCreativeDecision({
        projectId: projectIdFrom(input.project_id),
        runId: input.run_id,
        operationId: input.operation_id,
        category: input.category,
        decision: input.decision,
        rationale: input.rationale,
        objectIds: input.object_ids,
        evidence: input.evidence,
        alternatives: input.alternatives,
        deliveryRef: input.delivery_ref ? { manifestPath: input.delivery_ref.manifest_path,
          manifestSha256: input.delivery_ref.manifest_sha256, sceneIds: input.delivery_ref.scene_ids } : undefined,
        phase: input.phase, assignmentId: input.assignment_id, inputRevision: input.input_revision,
        inputDecisionIds: input.input_decision_ids, researchOutcome: input.research_outcome,
        reusedDecisionRefs: input.reused_decision_refs?.map(ref => ({ productionRunId: ref.production_run_id, decisionId: ref.decision_id })),
        researchCoverage: input.research_coverage ? { overallVisual: input.research_coverage.overall_visual,
          sceneComposition: input.research_coverage.scene_composition, motionMechanisms: input.research_coverage.motion_mechanisms,
          layerNotes: input.research_coverage.layer_notes ? { overallVisual: input.research_coverage.layer_notes.overall_visual,
            sceneComposition: input.research_coverage.layer_notes.scene_composition,
            motionMechanisms: input.research_coverage.layer_notes.motion_mechanisms } : undefined,
          notApplicableReasons: input.research_coverage.not_applicable_reasons ? {
            overallVisual: input.research_coverage.not_applicable_reasons.overall_visual,
            sceneComposition: input.research_coverage.not_applicable_reasons.scene_composition,
            motionMechanisms: input.research_coverage.not_applicable_reasons.motion_mechanisms
          } : undefined, blockingQuestions: input.research_coverage.blocking_questions } : undefined,
        researchReferences: input.research_references?.map(reference => ({ kind: reference.kind, id: reference.id, sourceSha256: reference.source_sha256,
          startMs: reference.start_ms, endMs: reference.end_ms, observedRelation: reference.observed_relation })),
        quietRange: input.quiet_range ? { startFrame: input.quiet_range.start_frame, endFrame: input.quiet_range.end_frame, reason: input.quiet_range.reason } : undefined,
        effectDecision: input.effect_decision,
        rejectedAlternative: input.rejected_alternative,
        mcpCommand: input.mcp_command,
        previewEvidence: input.preview_evidence,
        qualityReview: input.quality_review
      }));
    } catch (error) {
      // 阶段来源校验在审计持久化之前完成，允许按实际分派、版本和范围纠正输入。
      if (error instanceof DomainError && ["PRODUCTION_DECISION_SOURCE_REQUIRED", "PRODUCTION_RESEARCH_REFERENCE_INVALID",
        "PRODUCTION_RESEARCH_REFERENCE_STALE", "PRODUCTION_RESEARCH_LAYERS_INCOMPLETE"].includes(error.code)) {
        return { ...asText({ error: error.message, message: error.message, code: error.code,
          stage: "validation", sideEffects: "none", safeToRetry: true, recovery: "correct_input" }), isError: true };
      }
      return asError(error);
    }
  });

  const production_record_editorial_quality_review = groups.production_quality.registerTool("record_editorial_quality_review", {
    title: "记录真实审片结论",
    description: "记录实际工作台观察及问题，关联本次 ProductionRun、观察者、版本、范围和方式。逐条参考对照填写原片关系、本片实现、差异和明确结论；issue 自动登记必修问题，复查需引用原 finding_id。记录不改变视频 Revision。",
    inputSchema: {
      project_id: z.string().optional(),
      run_id: z.string().min(1),
      operation_id: productionOperationIdSchema,
      revision: z.number().int().positive(),
      passes: z.array(z.enum(["audio_only", "mute_visual", "audiovisual", "first_viewer", "mode_specific"])).min(1).max(5),
      preview_evidence: z.array(z.string().min(1).max(2_000)).max(40).default([]),
      observations: z.array(z.object({
        pass: z.enum(["audio_only", "mute_visual", "audiovisual", "first_viewer", "mode_specific"]),
        source: z.enum(["preview", "workbench"]).optional(),
        preview_job_id: z.string().min(1).optional(),
        observer: z.string().trim().min(1).max(160).optional(),
        start_frame: z.number().int().nonnegative(),
        end_frame: z.number().int().positive(),
        method: z.enum(["frames", "continuous_video", "audio", "audiovisual"]),
        observation: z.string().min(1).max(2_000),
        adoption_refs: z.array(z.object({ production_run_id: z.string().min(1), decision_id: z.string().min(1) }).strict()).optional(),
        reference_reviews: z.array(referenceReviewToolInputSchema).optional(),
        responsibility_reviews: z.array(responsibilityReviewToolInputSchema).optional()
      })).max(40).optional(),
      resolutions: z.array(z.object({
        finding_id: z.string().min(1),
        evidence_ids: z.array(z.string().min(1)).min(1).max(40),
        scope: z.literal("caption_text").optional(),
        note: z.string().min(1).max(2_000)
      })).max(120).optional(),
      findings: z.array(z.object({
        pass: z.enum(["audio_only", "mute_visual", "audiovisual", "first_viewer", "mode_specific"]),
        severity: z.enum(["blocking", "warning", "major", "minor", "suggestion", "inconclusive"]),
        category: z.enum(["semantic", "pacing", "attention", "motion", "typography", "audio", "mode_specific"]),
        summary: z.string().min(1).max(2_000),
        evidence: z.string().min(1).max(2_000),
        impact: z.string().min(1).max(2_000),
        suggested_fix: z.string().max(2_000).optional(),
        verification_method: z.string().max(2_000).optional(),
        object_id: z.string().optional(),
        frame_range: z.object({ start_frame: z.number().int().min(0), end_frame: z.number().int().positive() }).optional()
      })).max(120)
    }
  }, async (input) => {
    try {
      const report = await application.recordEditorialQualityReview({
        projectId: projectIdFrom(input.project_id),
        runId: input.run_id,
        operationId: input.operation_id,
        revision: input.revision,
        passes: input.passes,
        previewEvidence: input.preview_evidence,
        observations: input.observations?.map((entry) => ({ pass: entry.pass, source: entry.source, previewJobId: entry.preview_job_id, observer: entry.observer, startFrame: entry.start_frame, endFrame: entry.end_frame, method: entry.method, observation: entry.observation, adoptionRefs: entry.adoption_refs?.map(ref => ({ productionRunId: ref.production_run_id, decisionId: ref.decision_id })),
          referenceReviews: entry.reference_reviews?.map(referenceReviewFromTool),
          responsibilityReviews: entry.responsibility_reviews?.map(responsibilityReviewFromTool) })),
        resolutions: input.resolutions?.map((entry) => ({ findingId: entry.finding_id, evidenceIds: entry.evidence_ids, note: entry.note, scope: entry.scope })),
        findings: input.findings.map((finding) => ({
          pass: finding.pass,
          severity: finding.severity,
          category: finding.category,
          summary: finding.summary,
          evidence: finding.evidence,
          impact: finding.impact,
          suggestedFix: finding.suggested_fix,
          verificationMethod: finding.verification_method,
          objectId: finding.object_id,
          frameRange: finding.frame_range ? { startFrame: finding.frame_range.start_frame, endFrame: finding.frame_range.end_frame } : undefined
        }))
      });
      const reviews = [...(report.editorialReviewHistory ?? []), ...(report.editorialReview ? [report.editorialReview] : [])];
      const evidenceIds = reviews.flatMap(review => review.evidenceRecords ?? []).filter(entry => entry.operationId === input.operation_id).map(entry => entry.id);
      const findingIds = reviews.flatMap(review => review.findings).filter(entry => entry.operationId === input.operation_id || (entry.referenceEvidenceId && evidenceIds.includes(entry.referenceEvidenceId))
        || (entry.responsibilityEvidenceId && evidenceIds.includes(entry.responsibilityEvidenceId))).map(entry => entry.id);
      return asText({ ...report, reviewReceipt: { operationId: input.operation_id, evidenceIds, findingIds } });
    } catch (error) { return asError(error); }
  });

  const production_complete_production_run = groups.production_quality.registerTool("complete_production_run", {
    title: "完成 ProductionRun",
    description: "完成指定版本和范围的制作，检查结构、采用、工作台观察及必修问题复查。缺项返回 incomplete；相同操作重试不会重复写入，并返回当前记录。",
    inputSchema: {
      project_id: z.string().optional(),
      completion_scope: productionCompletionScopeSchema,
      run_id: z.string().min(1),
      operation_id: productionOperationIdSchema,
      final_revision: z.number().int().positive(),
      quality_review: z.array(z.string().max(2_000)).max(40).optional(),
      preview_evidence: z.array(z.string().max(2_000)).max(40).optional()
    }
  }, async ({ project_id, run_id, completion_scope, final_revision, operation_id, quality_review, preview_evidence }) => {
    try {
      return asText(await application.completeProductionRun({
        projectId: projectIdFrom(project_id),
        completionScope: applicationCompletionScope(completion_scope),
        runId: run_id,
        operationId: operation_id,
        finalRevision: final_revision,
        qualityReview: quality_review,
        previewEvidence: preview_evidence
      }));
    } catch (error) { return asError(error); }
  });

  const production_read_skill_execution_report = groups.production_quality.registerTool("read_skill_execution_report", {
    title: "读取 SkillExecutionReport",
    description: "读取某次 ProductionRun 的 Skills、创作判断、MCP 改动与预览/质量证据。",
    inputSchema: { project_id: z.string().optional(), run_id: z.string().min(1) },
    annotations: { readOnlyHint: true }
  }, async ({ project_id, run_id }) => {
    try { return asText(await application.readSkillExecutionReport({ projectId: projectIdFrom(project_id), runId: run_id })); } catch (error) { return asError(error); }
  });

  return {
    record_editorial_quality_review: production_record_editorial_quality_review,
    start_production_run: production_start_production_run,
    read_skill_execution_report: production_read_skill_execution_report,
    complete_production_run: production_complete_production_run,
    update_production_run: production_update_production_run,
    record_creative_decision: production_record_creative_decision
  };
}
