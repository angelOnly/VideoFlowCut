import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { motionWorkForCue } from "@videocut/contracts";
import type { ExportArtifact, JobRecord, ProjectSnapshot, QualityReport, SkillExecutionReport } from "@videocut/contracts";
import { fullReferenceDraftSections, legacyFullReferenceObservationSections, productionUnitHandoffSchema, referenceRequirementSchema } from "../../../../packages/contracts/src/production-unit-handoff.js";
import { activeProductionAssignments, resolveAssignmentOwnership, wholeFilmProductionScenes } from "../../../../packages/edit-application/src/production-coordination.js";
import { missingMarkdownSections } from "../../../../packages/edit-application/src/production-unit-handoff.js";
import type { productionCoordinationView } from "../production-briefs.js";
import type { HostTicket } from "./host-dispatch.js";
import { ProductionConnectionError } from "./connection-error.js";

const text = z.string().trim().min(1);
const stageReviewPurpose = z.enum(["visual_only", "playback"]);
export const missingDraftObservation = "本稿未记录原票观看方式，请导演在原单元续签正式照排票并引用当前稿号";
const inspectionAssets = z.array(text);
const inspectionChecks = z.array(z.enum(["framing", "readability", "source_action", "adjacent_material"]));
const inspectionTask = z.object({
  kind: z.literal("inspect_material"), assetIds: inspectionAssets.optional(), checks: inspectionChecks.optional()
}).strict().describe("看料须显式给 assetIds（可为空）和至少一项 checks。省略普通正文、正式交接和审片字段。");
const payload = z.record(z.unknown());
const actionRoles = {
  asset_request: "asset_sourcing", acquire_asset: "asset_sourcing",
  apply_authored_script: "narration", submit_voice_synthesis: "narration",
  submit_speech_placement: "narration", generate_speech_captions: "narration",
  save_plan: "visual_design", prepare_handoff: "visual_design", adopt_visual: "director",
  register_visual_work: "visual_design", start_visual_authoring: "visual_design",
  record_editorial_quality_review: "review",
  run_render_preflight: "director", export_delivery: "director", select_artifact: "director", deliver: "director"
} as const;
const toolByAction = {
  asset_request: "manage_asset_requirements", acquire_asset: "acquire_media_asset",
  save_plan: "manage_visual_treatment", prepare_handoff: "prepare_motion_handoff", adopt_visual: "manage_visual_treatment",
  register_visual_work: "register_visual_author_motion_work", start_visual_authoring: "start_motion_authoring", export_delivery: "submit_export"
} as const;
export const directorOrderSchema = z.object({
  kind: z.literal("director_order"),
  data: z.object({
    responsibility: z.enum(["narration", "asset_sourcing", "creative_research", "visual_design", "motion_research", "review", "director"]),
    assignmentId: text.optional(),
    recipientAgentId: text.optional(),
    replacementReason: text.optional(),
    dispatchBefore: z.object({ ticket: text, reason: text }).strict().optional(),
    replacesReviewTicketId: text.optional(),
    inputRevision: z.number().int().positive(),
    scope: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("project") }),
      z.object({ kind: z.literal("objects"), objectIds: z.array(text).min(1) }),
      z.object({ kind: z.literal("beats"), beatIds: z.array(text).min(1) }),
      z.object({ kind: z.literal("frames"), startFrame: z.number().int().nonnegative(), endFrame: z.number().int().positive() })
    ]),
    skillIds: z.array(text).min(1).optional(),
    body: z.string().refine(value => value.trim().length > 0).optional(),
    expected: text.optional(),
    expectedHandoff: z.enum(["submit_draft", "submit_comparison", "review_comparison", "accept_draft"]).optional(),
    referenceRequirement: referenceRequirementSchema.optional(),
    draftUnits: z.array(z.object({
      sceneId: text, unitId: text, startFrame: z.number().int().nonnegative(),
      endFrame: z.number().int().positive(), assetIds: z.array(text).min(1)
    }).strict()).min(1).optional(),
    handoffUnits: z.array(z.object({
      sceneId: text, unitId: text, draftId: text, startFrame: z.number().int().nonnegative(),
      endFrame: z.number().int().positive(), comparisonId: text.optional(), reviewId: text.optional()
    }).strict()).min(1).optional(),
    visualTask: z.discriminatedUnion("kind", [
      inspectionTask,
      z.object({ kind: z.literal("arrange"), step: z.enum(["save_plan", "prepare_handoff", "visual_design"]) }).strict(),
      z.object({ kind: z.literal("produce"), method: z.enum(["direct", "opendesign"]), manifestSha256: z.string().regex(/^[a-f0-9]{64}$/u) }).strict(),
      z.object({ kind: z.literal("follow_work"), step: z.enum(["inspect", "revise"]), sourceJobId: text.optional(), findingId: text.optional() }).strict()
    ]).optional(),
    draftId: text.optional(), comparisonId: text.optional(), reviewId: text.optional(),
    artifactId: text.optional(), inputRefs: z.array(text).optional(),
    resumeResearchFrom: text.optional(),
    shareWithAssignmentIds: z.array(text).optional(),
    shareWithOrderIndexes: z.array(z.number().int().nonnegative()).optional(),
    stageReview: z.object({ workbench: z.literal(true), purpose: stageReviewPurpose.optional(), findingIds: z.array(text).optional() }).strict()
      .or(z.object({ previewJobId: text, purpose: stageReviewPurpose.optional(), findingIds: z.array(text).optional() }).strict()).optional()
  }).strict()
}).strict();

// 传输层接住同批原件，办理层只退回格式有误的那一项。
const inspectionOrderSchema = directorOrderSchema.shape.data.pick({
  assignmentId: true, recipientAgentId: true, replacementReason: true, dispatchBefore: true, inputRevision: true, scope: true,
  skillIds: true, inputRefs: true, shareWithAssignmentIds: true, shareWithOrderIndexes: true
}).extend({
  responsibility: z.literal("visual_design"),
  visualTask: inspectionTask.extend({ assetIds: inspectionAssets, checks: inspectionChecks.min(1) })
}).strict();
export type MaterialOrder = z.infer<typeof inspectionOrderSchema>;

export function materialOrder(data: DirectorOrder): MaterialOrder | undefined {
  if (data.visualTask?.kind !== "inspect_material") return;
  const parsed = inspectionOrderSchema.safeParse(data);
  if (parsed.success) return parsed.data;
  const fields = parsed.error.issues.map(issue => {
    if (issue.code === "unrecognized_keys") return `请删除 ${issue.keys.join("、")}`;
    if (issue.path.at(-1) === "assetIds") return "请显式填写 visualTask.assetIds，待料可填 []";
    if (issue.path.at(-1) === "checks") return "请在 visualTask.checks 填至少一项检查";
    return `请核对 ${issue.path.join(".")}（看料职责为 visual_design）`;
  });
  throw new Error(`看料票格式有误。${fields.join("。")}`);
}

export const deliverySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("story"), data: z.object({
    title: text.max(160).optional(), summary: z.string().max(2000).optional(),
    beats: z.array(z.object({ id: text.optional(), title: text.max(160), purpose: text.max(800),
      semantic_unit_ids: z.array(text).optional(), scene_ids: z.array(text).optional() }).strict()).min(1).max(40)
  }).strict() }).strict(),
  z.object({ kind: z.literal("scene"), data: z.union([
    z.object({ beat_ids: z.array(text).min(1), title: text, purpose: text, start_frame: z.number().int().nonnegative(),
      end_frame: z.number().int().positive(), asset_ids: z.array(text).optional() }).strict(),
    z.object({ beat_ids: z.array(text).min(1), scene_id: text }).strict()
  ]) }).strict(),
  z.object({ kind: z.literal("research"), phase: z.enum(["creative_research", "motion_research", "visual_design", "adoption"]).optional(), data: payload }).strict(),
  z.object({ kind: z.literal("handoff"), data: payload, researchIndex: z.number().int().nonnegative().optional() }).strict(),
  z.object({ kind: z.literal("receipt"), data: z.object({
    objectType: z.enum(["asset", "job", "speech_asset", "export_artifact_review"]), id: text,
    artifactId: text.optional(), revision: z.number().int().positive().optional()
  }).strict() }).strict(),
  z.object({ kind: z.literal("project_action"), data: z.object({
    action: z.enum(Object.keys(actionRoles) as [keyof typeof actionRoles, ...Array<keyof typeof actionRoles>]),
    params: payload.optional(), jobRequired: z.boolean().default(true), artifactId: text.optional(), revision: z.number().int().positive().optional()
  }).strict() }).strict()
]);
export type DirectorOrder = z.infer<typeof directorOrderSchema>["data"];
export function handoffOrder(order: DirectorOrder | undefined, draftId?: unknown, comparisonId?: unknown) {
  if (!order?.handoffUnits) return order;
  const target = order.handoffUnits.find(unit => draftId ? unit.draftId === draftId : comparisonId && unit.comparisonId === comparisonId);
  return target && { ...order, ...target, scope: { kind: "frames" as const, startFrame: target.startFrame, endFrame: target.endFrame } };
}
export type AuthorDelivery = z.infer<typeof deliverySchema> | z.infer<typeof directorOrderSchema>;
export type DeliveryResult = { revision?: number; objectIds: string[]; auditVersion?: number; readback?: unknown; jobId?: string };
type Call = <T>(name: string, args: Record<string, unknown>) => Promise<T>;
type Story = { revision: number; story: { title: string; summary?: string; beats: Array<{
  id: string; title: string; purpose: string; semanticUnitIds: string[]; sceneIds: string[];
}> } };

export async function recoverUnitDelivery(call: Call, projectId: string, item: HostTicket, index: number) {
  const report = await call<SkillExecutionReport>("read_skill_execution_report", { project_id: projectId, run_id: item.runId });
  const saved = report.unitHandoffs?.find(value => value.operationId === `delivery-${item.ticket}-${index}`);
  if (!saved) return undefined;
  const order = handoffOrder(item.context as DirectorOrder | undefined, "draftId" in saved ? saved.draftId : undefined, "comparisonId" in saved ? saved.comparisonId : undefined);
  const assignment = saved.action === "submit_draft" ? saved.draft : saved;
  const expected = order?.expectedHandoff;
  const expectedAction = saved.action === expected
    || (saved.action === "return_draft" && (expected === "submit_comparison" || expected === "accept_draft"))
    || (saved.action === "revise_comparison" && expected === "accept_draft");
  if (!expectedAction || assignment.assignmentId !== item.assignmentId || assignment.inputRevision !== item.revision
    || (saved.action === "submit_draft" && !order?.draftUnits?.some(unit => unit.sceneId === saved.draft.sceneId
      && unit.unitId === saved.draft.unitId && unit.startFrame === saved.draft.startFrame && unit.endFrame === saved.draft.endFrame))
    || ("draftId" in saved && saved.draftId !== order?.draftId)
    || ("comparisonId" in saved && order?.comparisonId && saved.comparisonId !== order.comparisonId)
    || ("reviewId" in saved && order?.reviewId && saved.reviewId !== order.reviewId)) throw new Error("已登记的交件与原票不符");
  return { auditVersion: report.auditVersion, readback: saved, objectIds: [saved.action === "submit_draft"
    ? saved.draft.id : saved.action === "return_draft" ? saved.draftId : saved.id] };
}

const comparisonReceiptIdSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const manuscriptPrimarySchema = z.object({ referenceIndex: z.number().int().nonnegative(), startMs: z.number(), endMs: z.number() });

async function comparisonDelivery(item: HostTicket, draftId: unknown, receiptId: unknown, projectRoot: string) {
  const id = comparisonReceiptIdSchema.parse(receiptId);
  const receipt = JSON.parse(await readFile(join(projectRoot, "reports", "unit-drafts", item.runId,
    "comparisons", id, "receipt.json"), "utf8"));
  if (receipt.ticket !== item.ticket || receipt.draftId !== draftId || !item.trialProofs?.[receipt.proofJobId])
    throw new Error("对照回执须来自本票的同稿范围校样");
  const { comparisonPath, stillRange, timeMapping, trialSource } = receipt;
  return { action: "submit_comparison", draftId, comparisonPath, stillRange, timeMapping, trialSource };
}

export async function preflightUnitDelivery(item: HostTicket, entry: Extract<AuthorDelivery, { kind: "handoff" }>, index: number, projectRoot?: string) {
  const { data, researchIndex } = entry;
  if (typeof data.manuscriptError === "string") throw new Error(data.manuscriptError);
  if (researchIndex !== undefined && (researchIndex >= index || item.deliveryInputs?.[researchIndex]?.kind !== "research"
    || data.action !== "submit_draft")) throw new Error("原稿须引用本回件中位于此前的研究决定");
  const author = { assignmentId: item.assignmentId, inputRevision: item.revision };
  if (data.action === "submit_comparison") {
    comparisonReceiptIdSchema.parse(data.comparisonReceiptId);
    if (projectRoot) {
      const comparison = await comparisonDelivery(item, data.draftId, data.comparisonReceiptId, projectRoot);
      productionUnitHandoffSchema.parse({ ...comparison, ...author });
    }
    return;
  }
  if (data.action === "submit_draft") {
    const order = item.context as DirectorOrder | undefined;
    if (!order?.draftUnits?.some(unit => unit.sceneId === data.sceneId && unit.unitId === data.unitId
      && unit.startFrame === data.startFrame && unit.endFrame === data.endFrame && unit.startFrame < unit.endFrame))
      throw new Error("正式原稿的场面、单元或帧段与导演票不符");
    if (data.mode === "full_reference" && typeof data.body === "string") {
      const missing = missingMarkdownSections(data.body, fullReferenceDraftSections);
      if (missing.length) throw new Error(`完整参考原稿缺少 Markdown 小节或正文：${missing.join("、")}`);
    }
    // 正式登记时从研究回执补齐原片身份和指纹。
    if (data.manuscriptPrimary) {
      manuscriptPrimarySchema.parse(data.manuscriptPrimary);
      return;
    }
    if (researchIndex !== undefined) return;
  }
  const parsed = productionUnitHandoffSchema.parse({ ...data, ...author });
  if (parsed.action === "accept_draft" && parsed.comparisonId && parsed.reviewId) {
    const missing = missingMarkdownSections(parsed.observation, legacyFullReferenceObservationSections);
    if (missing.length) throw new Error(`完整参考接件缺少 Markdown 小节或观察：${missing.join("、")}`);
  }
}

export function projectActionInput(entry: Extract<AuthorDelivery, { kind: "project_action" }>, projectId: string,
  item: HostTicket, index: number, effectiveRevision = item.revision) {
  const { action, params = {}, revision = effectiveRevision } = entry.data;
  const operationId = `delivery-${item.ticket}-${index}`;
  const tool = toolByAction[action as keyof typeof toolByAction] ?? action;
  return { tool, args: {
      ...params, project_id: projectId,
      ...(!["submit_voice_synthesis", "export_delivery", "run_render_preflight"].includes(action) ? { base_revision_id: revision } : {}),
      ...(!["asset_request", "apply_authored_script", "save_plan", "adopt_visual", "prepare_handoff"].includes(action) ? { idempotency_key: operationId } : {}),
      ...(["prepare_handoff", "register_visual_work", "start_visual_authoring"].includes(action) ? { production_run_id: item.runId } : {}),
      ...(["save_plan", "prepare_handoff"].includes(action) ? { operation_id: operationId } : {}),
      ...(action === "register_visual_work" ? { visual_author_assignment_id: item.assignmentId } : {}),
      ...(action === "save_plan" ? { action: "upsert" } : action === "adopt_visual" ? { action: "adopt" } : {}),
      ...(action === "export_delivery" || action === "run_render_preflight" ? { revision, purpose: "delivery" } : {})
    } };
}

export async function submitAuthorDelivery(call: Call, projectId: string, item: HostTicket, index: number, effectiveRevision = item.revision): Promise<DeliveryResult> {
  const entry = item.deliveries![index]!;
  if (entry.kind === "director_order") throw new Error("导演委托应通过 issue 出票");
  const target = { project_id: projectId };
  const context = { ...target, run_id: item.runId };
  const operationId = `delivery-${item.ticket}-${index}`;
  const report = await call<SkillExecutionReport>("read_skill_execution_report", context);
  const responsibility = item.responsibility;
  if (!responsibility) throw new Error("回件缺少原票职责");
  const { snapshot: current } = await call<{ snapshot: ProjectSnapshot }>("read_project", target);
  const owner = resolveAssignmentOwnership(current, report.assignments, responsibility, item.scope);
  const assignment = owner.status === "resolved" ? owner.assignment
    : owner.status === "unassigned" && (item.context as DirectorOrder | undefined)?.stageReview?.findingIds?.length
      ? activeProductionAssignments(current, report.assignments).find(value => value.assignmentId === item.assignmentId
        && value.responsibilities.includes(responsibility)) : undefined;
  if (assignment?.assignmentId !== item.assignmentId || assignment?.agentId !== item.sentTo
    || report.status === "abandoned" || report.status === "completed") {
    throw new Error("交件需要当前有效作者和进行中的制作任务");
  }
  if (entry.kind === "receipt") {
    const { objectType, id, artifactId, revision } = entry.data;
    let readback: unknown;
    if (objectType === "job") {
      const job = await call<JobRecord>("track_job", { job_id: id });
      if (job.projectId !== projectId) throw new Error("回件 Job 不属于当前项目");
      return { objectIds: [id], readback: job, jobId: id };
    }
    if (objectType === "export_artifact_review") {
      if (item.responsibility !== "review" || !artifactId || artifactId !== (item.context as { artifactId?: string })?.artifactId)
        throw new Error("请回交本次独立审片委托所选文件的实际观察");
      const artifact = await call<ExportArtifact>("read_export_artifact", { ...target, artifact_id: artifactId });
      const observation = artifact.artifactReview?.observations?.find(o => o.id === id && o.runId === item.runId
        && o.assignmentId === item.assignmentId && o.observer === item.sentTo);
      if (!observation) throw new Error("未读回原审片分派的实际观察");
      readback = observation;
    } else if (objectType === "asset") {
      readback = await call("inspect_asset", { ...target, asset_id: id, revision });
    } else {
      const speech = await call<{ speechAsset?: { id: string }; speechSegmentAssets: Array<{ id: string }> }>("read_speech_asset", target);
      readback = [speech.speechAsset, ...speech.speechSegmentAssets].find(asset => asset?.id === id);
      if (!readback) throw new Error("未读回本次语音资产");
    }
    return { revision, objectIds: [id], readback };
  }
  const order = item.context as DirectorOrder | undefined;
  const visual = order?.visualTask;
  const coordination = () => call<Awaited<ReturnType<typeof productionCoordinationView>>>("read_production_status", { ...context, view: "coordination" });
  async function assertAcceptedScenes() {
    if (item.scope.kind !== "objects") throw new Error("正式编排须指定场面");
    const sceneIds = item.scope.objectIds;
    const scenes = (await coordination()).sceneHandoffs.filter(scene => sceneIds.includes(scene.sceneId));
    const issued = (item.context as { inputs?: { acceptedUnits?: Array<{ status: string; receipt?: { id: string } }> } }).inputs?.acceptedUnits;
    const receiptIds = scenes.flatMap(scene => scene.units.flatMap(unit => unit.status === "accepted" ? [unit.receipt.id] : []));
    if (scenes.length !== sceneIds.length || scenes.some(scene => scene.acceptanceOverlaps || scene.missingAcceptanceRanges.length ||
        scene.units.some(unit => unit.status !== "accepted" || unit.assignmentId !== item.assignmentId))
      || !isDeepStrictEqual(receiptIds.sort(), (issued ?? []).flatMap(unit => unit.receipt ? [unit.receipt.id] : []).sort())) {
      throw new Error("正式照排接件已变化，请按当前输入重新派工");
    }
  }
  if (entry.kind === "project_action") {
    const { action, params = {}, artifactId, revision = effectiveRevision } = entry.data;
    if (item.responsibility !== actionRoles[action] && !(action === "apply_authored_script" && item.responsibility === "director"))
      throw new Error("工程交件与实际分派职责不符");
    if (item.responsibility === "visual_design") {
      const motionTarget = params.target as { action?: string; manifest_sha256?: string; supersedes_job_id?: string; on_success?: unknown } | undefined;
      const allowed = visual?.kind === "arrange" ? visual.step === action
        : visual?.kind === "produce" ? motionTarget?.action === "whole_film" && (visual.method === "direct"
          ? action === "register_visual_work" && motionTarget.manifest_sha256 === visual.manifestSha256
          : action === "start_visual_authoring")
        : visual?.kind === "follow_work" && visual.step === "revise" &&
          (action === "register_visual_work" && motionTarget?.action === "range"
            || action === "start_visual_authoring" && ["replace_range", "replace_cue"].includes(motionTarget?.action ?? ""));
      if (!allowed) throw new Error("工程动作超出视觉票办理权限");
      if (visual?.kind === "arrange") await assertAcceptedScenes();
      if (visual?.kind === "produce") {
        const current = await coordination();
        const launch = current.actions.find(entry => entry.code === "COLLECT_WHOLE_FILM_WORK" && entry.assignmentId === item.assignmentId);
        if (launch?.inputs.delivery?.manifestSha256 !== visual.manifestSha256 || current.revision !== revision) {
          const status = await call<{ work: {
            direct: Array<{ idempotencyKey: string }>; commissions: Array<{ jobId: string }>
          } }>("read_production_status", context);
          const replays = visual.method === "direct" ? status.work.direct.some(job => job.idempotencyKey === operationId)
            : (await Promise.all(status.work.commissions.map(job => call<JobRecord>("track_job", { job_id: job.jobId }))))
              .some(job => job.idempotencyKey === `motion-authoring:${operationId}`);
          if (!replays) throw new Error("整片开工所用采用清单或项目版本已变化");
          // 原作业由业务工具核对相同幂等键下的真实提交内容。
        }
      }
      if (visual?.kind === "follow_work") {
        const source = await call<JobRecord>("track_job", { job_id: visual.sourceJobId });
        const { snapshot } = await call<{ snapshot: ProjectSnapshot }>("read_project", target);
        const replacement = (action === "register_visual_work" ? motionTarget?.on_success : motionTarget) as {
          action?: string; cueId?: string; sceneId?: string; startFrame?: number; endFrame?: number;
          targetRange?: { startFrame: number; endFrame: number }
        } | undefined;
        const cue = snapshot.effectCues.find(entry => entry.id === replacement?.cueId);
        const replacing = replacement?.action === "replace_range" || replacement?.action === "replace_cue";
        const takeover = action === "register_visual_work" && motionTarget?.supersedes_job_id === source.id
          && source.kind === "motion_authoring" && ["failed", "unknown", "cancelled"].includes(source.status)
          && (source.payload.input as { productionRunId?: string } | undefined)?.productionRunId === item.runId;
        const range = replacement?.action === "replace_range" ? replacement.targetRange : replacing ? cue
          : takeover && typeof replacement?.startFrame === "number" && typeof replacement.endFrame === "number"
            ? { startFrame: replacement.startFrame, endFrame: replacement.endFrame } : undefined;
        const sourceRange = takeover ? source.payload.targetRange as typeof range : cue;
        const work = cue && motionWorkForCue(snapshot, cue);
        const authoring = source.result?.authoring as { receipts?: Array<{ workId: string; definitionHash: string }> } | undefined;
        const matchesSource = work && (work.jobId === source.id || authoring?.receipts?.some(receipt =>
          receipt.workId === work.id && receipt.definitionHash === work.definitionHash));
        const request = params.opendesign_request as { continue_from_run_id?: string } | undefined;
        if (source.projectId !== projectId || !range || !sourceRange || item.scope.kind !== "frames"
          || !takeover && (!replacing || !matchesSource || motionTarget?.supersedes_job_id !== undefined)
          || range.startFrame < Math.max(sourceRange.startFrame, item.scope.startFrame)
          || range.endFrame > Math.min(sourceRange.endFrame, item.scope.endFrame)
          || action === "start_visual_authoring" && (!work?.author?.run_id || request?.continue_from_run_id !== work.author.run_id))
          throw new Error("返修须沿本票原作品和指定帧段执行");
      }
    }
    if (["save_plan", "prepare_handoff", "adopt_visual"].includes(action)) {
      const { snapshot } = await call<{ snapshot: ProjectSnapshot }>("read_project", target);
      const sameScenes = (ids: unknown, expected: string[]) => Array.isArray(ids) &&
        isDeepStrictEqual([...new Set(ids)].sort(), [...expected].sort());
      if (action === "adopt_visual") {
        const main = wholeFilmProductionScenes(snapshot).map(scene => scene.id);
        const adoptions = params.adoptions as Array<{ visual_treatment_id: string; scene_id?: string;
          adopted_decision_ref: { production_run_id: string; decision_id: string } }> | undefined;
        const decision = report.creativeDecisions.find(entry => entry.id === adoptions?.[0]?.adopted_decision_ref?.decision_id);
        if (!adoptions?.length || decision?.phase !== "adoption" || decision.assignmentId !== item.assignmentId
          || !sameScenes(decision.deliveryRef?.sceneIds, main)
          || !sameScenes(adoptions.map(value => value.scene_id ?? snapshot.visualTreatments.find(plan => plan.id === value.visual_treatment_id)?.sceneId), main)
          || adoptions.some(value => value.adopted_decision_ref?.production_run_id !== item.runId
            || value.adopted_decision_ref?.decision_id !== decision.id)) throw new Error("采用须覆盖同一份整片清单");
      } else {
        if (item.scope.kind !== "objects") throw new Error("正式编排须指定场面");
        const ids = item.scope.objectIds;
        if (action === "save_plan") {
          const plan = snapshot.visualTreatments.find(value => value.id === params.visual_treatment_id);
          const beat = snapshot.story.beats.find(value => value.id === params.narrative_beat_id);
          if (typeof params.scene_id !== "string" || !ids.includes(params.scene_id)
            || params.visual_treatment_id && (!plan || !plan.sceneId || !ids.includes(plan.sceneId))
            || params.narrative_beat_id && (!beat || !beat.sceneIds.includes(params.scene_id))
            || ["adopted_decision_ref", "adopted_material_asset_ids", "adoptions"].some(key => key in params))
            throw new Error("候选计划作用对象超出正式编排票");
        } else if (!Array.isArray(params.selected_scene_ids) || !params.selected_scene_ids.length
          || !params.selected_scene_ids.every(id => typeof id === "string" && ids.includes(id)) || !Array.isArray(params.scenes)
          || !sameScenes(params.scenes.map(scene => scene.sceneId), params.selected_scene_ids)) throw new Error("组包场面与导演票不符");
      }
    }
    if (action === "record_editorial_quality_review") {
      const stage = order?.stageReview;
      if (!stage || item.scope.kind !== "frames" || revision !== item.revision) throw new Error("阶段审片须使用导演指定的版本与帧段");
      const { startFrame, endFrame } = item.scope;
      const receiptInput = z.object({ evidence_ids: z.array(text).min(1) }).strict().safeParse(params);
      if (!receiptInput.success) throw new Error("请在固定版本工作台保存观察，并用 evidence_ids 交回观察编号");
      const evidenceIds = receiptInput.data.evidence_ids;
      const chosen = new Set(evidenceIds);
      const reviews = [...(report.editorialReviewHistory ?? []), ...(report.editorialReview ? [report.editorialReview] : [])];
      const records = reviews.flatMap(review => review.evidenceRecords ?? []);
      const valid = records.filter(record => {
        const capture = record.workbenchCapture;
        if (!chosen.has(record.id) || !capture || record.revision !== revision
          || record.observer !== item.sentTo || record.startFrame < startFrame || record.endFrame > endFrame) return false;
        if (stage.purpose === "visual_only") return capture.stageVisual?.ticket === item.ticket;
        if (stage.purpose === "playback") {
          const played = capture.playedRange;
          return (record.method === "continuous_video" || record.method === "audio" || record.method === "audiovisual")
            && !!played && played.startFrame <= record.startFrame && played.endFrame >= record.endFrame;
        }
        return true;
      });
      if (new Set(valid.map(record => record.id)).size !== chosen.size)
        throw new Error(stage.purpose === "playback"
          ? "请在指定版本工作台实际播放所申报的范围并保存，引用本票作者的播放观察编号"
          : "请使用指定版本工作台实际审阅并保存，引用本票作者的观察编号");
      const findings = reviews.flatMap(review => review.findings).filter(finding => {
        const linked = finding.workbenchEvidenceId ?? finding.referenceEvidenceId ?? finding.responsibilityEvidenceId;
        return linked && chosen.has(linked);
      });
      const resolutions = reviews.flatMap(review => review.resolutions ?? []).filter(resolution => resolution.revision === revision
        && resolution.evidenceIds.every(id => chosen.has(id)) && stage.findingIds?.includes(resolution.findingId));
      const receipt = { evidenceIds: [...chosen], findingIds: [...new Set(findings.map(finding => finding.id))],
        resolvedFindingIds: [...new Set(resolutions.map(resolution => resolution.findingId))],
        ...(stage.purpose === "visual_only" ? { stageOutcomes: valid.map(record => ({ evidenceId: record.id,
          startFrame: record.startFrame, endFrame: record.endFrame, outcome: record.workbenchCapture?.stageVisual?.outcome })) } : {}) };
      return { revision, objectIds: [...receipt.evidenceIds, ...receipt.findingIds, ...receipt.resolvedFindingIds], readback: receipt };
    }
    if (action === "deliver" || action === "select_artifact") {
      if (!artifactId) throw new Error("请指定实际 Artifact");
      const artifact = await call<ExportArtifact>("read_export_artifact", { ...target, artifact_id: artifactId });
      if (artifact.revision !== revision || artifact.purpose !== "delivery") throw new Error("Artifact 版本或用途与交付委托不符");
      if (action === "select_artifact") {
        const readback = await call<SkillExecutionReport>("update_production_run", { ...context, action: "select_delivery_artifact",
          artifact_id: artifactId, expected_audit_version: report.auditVersion, operation_id: operationId });
        if (readback.deliveryArtifactId !== artifactId) throw new Error("未读回已选 Artifact");
        return { revision, objectIds: [artifactId], readback };
      }
      if (report.deliveryArtifactId !== artifactId) throw new Error("请交付本次已选且已审阅的文件");
      const result = await call<SkillExecutionReport & { evaluation: { ready: boolean } }>("complete_production_run", {
        ...context, final_revision: revision, completion_scope: { kind: "project" }, operation_id: operationId });
      if (result.status !== "completed" || !result.evaluation.ready) throw new Error(JSON.stringify(result.evaluation));
      return { revision, objectIds: [artifactId], readback: artifact };
    }
    if (action === "run_render_preflight" || action === "export_delivery") {
      const quality = await call<QualityReport>("read_quality_report", { ...target, revision });
      const gaps = quality.productionReconciliation?.flatMap(({ beatId, sceneIds, frameRanges, structuralGaps }) =>
        structuralGaps.map(gap => ({ beatId, sceneIds, frameRanges, ...gap }))) ?? [];
      if (gaps.length) throw new Error(`R${revision} 的全长渲染存在结构缺口，请原视觉作者补齐：${JSON.stringify(gaps)}`);
    }
    const { tool, args } = projectActionInput(entry, projectId, item, index, effectiveRevision);
    const readback = await call<Record<string, unknown>>(tool, args);
    const asynchronous = ["acquire_asset", "submit_voice_synthesis", "submit_speech_placement", "generate_speech_captions",
      "register_visual_work", "start_visual_authoring", "run_render_preflight", "export_delivery"].includes(action);
    const id = readback.jobId ?? readback.id;
    if (asynchronous && typeof id !== "string") throw new Error("业务工具未返回原 Job ID");
    if (asynchronous) return { objectIds: [String(id)], readback, jobId: String(id) };
    const receiptRevision = action === "prepare_handoff" && typeof readback.inputRevision === "number" ? readback.inputRevision
      : typeof readback.revision === "number" ? readback.revision
      : (readback.revision as { number?: number } | undefined)?.number;
    const actualRevision = receiptRevision ?? (await call<{ revision: { number: number } }>("read_project", target)).revision.number;
    return { revision: actualRevision, objectIds: typeof id === "string" ? [id] : [], readback };
  }
  if (entry.kind === "story") {
    if (item.responsibility !== "director") throw new Error("叙事分段须由主导演交回");
    const before = await call<Story>("read_story", { ...target, revision: item.revision });
    let current = await call<Story>("read_story", target);
    const storyData = entry.data;
    const beats = storyData.beats.map(beat => {
      const existing = before.story.beats.find(value => beat.id ? value.id === beat.id : value.title === beat.title && value.purpose === beat.purpose);
      const currentBeat = current.story.beats.find(value => existing ? value.id === existing.id
        : value.title === beat.title && value.purpose === beat.purpose);
      return { ...beat, id: existing?.id ?? beat.id,
        scene_ids: beat.scene_ids ?? currentBeat?.sceneIds ?? existing?.sceneIds ?? [],
        semantic_unit_ids: beat.semantic_unit_ids ?? currentBeat?.semanticUnitIds ?? existing?.semanticUnitIds ?? [] };
    });
    const matches = (value: Story) => value.story.title === (storyData.title ?? before.story.title)
      && (value.story.summary ?? "") === (storyData.summary?.trim() ?? before.story.summary ?? "")
      && value.story.beats.length === beats.length && beats.every((beat, index) => {
        const saved = value.story.beats[index]!;
        return (!beat.id || saved.id === beat.id) && saved.title === beat.title && saved.purpose === beat.purpose
          && isDeepStrictEqual(saved.sceneIds, beat.scene_ids) && isDeepStrictEqual(saved.semanticUnitIds, beat.semantic_unit_ids);
      });
    if (!matches(current)) {
      // Revision 可以因素材导入而前进，已有叙事变更须请原导演核对。
      if (!isDeepStrictEqual(current.story, before.story)) throw new Error("工程叙事已有变化，请将当前 Story 与原稿交导演核对");
      await call("manage_story", { ...target, ...storyData, beats, base_revision_id: current.revision });
      current = await call<Story>("read_story", target);
      if (!matches(current)) throw new Error("写入后读回的叙事与作者原件不同");
    }
    return { revision: current.revision, objectIds: current.story.beats.map(beat => beat.id) };
  }
  if (entry.kind === "scene") {
    if (item.responsibility !== "director") throw new Error("建场须由主导演确认");
    const { beat_ids, ...scene } = entry.data;
    const current = await call<Story>("read_story", target);
    if (item.scope.kind === "beats" && !item.scope.beatIds.some(id => beat_ids.includes(id))) {
      throw new Error("建场交件未覆盖本票叙事段");
    }
    if (beat_ids.some(id => !current.story.beats.some(beat => beat.id === id))) throw new Error("建场引用了不存在的叙事段");
    if ("scene_id" in scene) {
      const beats = current.story.beats.map(beat => ({ id: beat.id, title: beat.title, purpose: beat.purpose,
        semantic_unit_ids: beat.semanticUnitIds,
        scene_ids: beat_ids.includes(beat.id) ? [...new Set([...beat.sceneIds, scene.scene_id])] : beat.sceneIds }));
      if (current.story.beats.some(beat => beat_ids.includes(beat.id) && !beat.sceneIds.includes(scene.scene_id))) {
        await call("manage_story", { ...target, base_revision_id: current.revision, beats });
      }
      return { revision: (await call<Story>("read_story", target)).revision, objectIds: [scene.scene_id] };
    }
    const sceneId = `scene_${createHash("sha256").update(operationId).digest("hex").slice(0, 32)}`;
    const existing = current.story.beats.filter(beat => beat_ids.includes(beat.id)).flatMap(beat => beat.sceneIds);
    if (existing.some(id => id !== sceneId)) throw new Error("叙事段已有场面，请核对后引用现有 Scene ID");
    const saved = await call<{ revision: { number: number } }>("create_scene", { ...target, ...scene,
      base_revision_id: current.revision, type: "ExplainerScene", scene_id: sceneId, narrative_beat_ids: beat_ids });
    const readback = await call<Story>("read_story", { ...target, revision: saved.revision.number });
    if (!beat_ids.every(id => readback.story.beats.some(beat => beat.id === id && beat.sceneIds.includes(sceneId)))) {
      throw new Error("未读回建场关联");
    }
    return { revision: saved.revision.number, objectIds: [sceneId] };
  }
  if (entry.kind === "research") {
    const phase = entry.phase ?? "creative_research";
    if (item.responsibility !== (phase === "adoption" ? "director" : phase)) throw new Error("交件阶段与实际分派职责不符");
    if (phase === "visual_design") await assertAcceptedScenes();
    if (phase === "visual_design" || phase === "adoption") {
      const { snapshot } = await call<{ snapshot: ProjectSnapshot }>("read_project", target);
      const sceneIds = phase === "adoption" ? wholeFilmProductionScenes(snapshot).map(scene => scene.id)
        : item.scope.kind === "objects" ? item.scope.objectIds : [];
      const delivery = entry.data.delivery_ref as { scene_ids?: string[] } | undefined;
      if (phase === "visual_design" && !(visual?.kind === "arrange" && visual.step === "visual_design")
        || !sceneIds.length || !isDeepStrictEqual([...(delivery?.scene_ids ?? [])].sort(), [...sceneIds].sort())
        || !Array.isArray(entry.data.object_ids) || !isDeepStrictEqual([...entry.data.object_ids].sort(), [...sceneIds].sort()))
        throw new Error("正式设计或采用的场面与本票范围不符");
    }
    let saved = report.creativeDecisions.find(value => value.operationId === operationId);
    if (!saved) {
      await call("record_creative_decision", { ...entry.data, ...context, operation_id: operationId,
        category: "visual", phase, assignment_id: item.assignmentId, input_revision: item.revision });
      saved = (await call<SkillExecutionReport>("read_skill_execution_report", context)).creativeDecisions.find(value => value.operationId === operationId);
    }
    if (!saved) throw new Error("未读回本次研究决定");
    return { auditVersion: (await call<SkillExecutionReport>("read_skill_execution_report", context)).auditVersion, objectIds: [saved.id] };
  }
  const researchId = entry.researchIndex === undefined ? undefined : item.deliveryResults?.[entry.researchIndex]?.objectIds[0];
  if (entry.researchIndex !== undefined && (!researchId || entry.researchIndex >= index
    || item.deliveries?.[entry.researchIndex]?.kind !== "research" || entry.data.action !== "submit_draft")) {
    throw new Error("原稿须引用本回件中先登记的研究决定");
  }
  let input = entry.data;
  if (typeof input.manuscriptError === "string") throw new Error(input.manuscriptError);
  if (input.action === "submit_draft" && input.manuscriptPrimary) {
    const { manuscriptPrimary, ...draft } = input;
    const selection = manuscriptPrimarySchema.parse(manuscriptPrimary);
    const decisionId = researchId ?? draft.creativeDecisionId;
    const decision = report.creativeDecisions.find(item => item.id === decisionId);
    const source = decision?.researchReferences?.[selection.referenceIndex];
    if (!source) throw new Error("正式原稿引用的原片观察未登记");
    input = { ...draft, creativeDecisionId: decisionId, reference: { researchDecisionId: decisionId, kind: source.kind,
      id: source.id, sourceSha256: source.sourceSha256, startMs: selection.startMs, endMs: selection.endMs } };
  }
  if (input.action === "submit_comparison") {
    const { projectRoot } = await call<{ projectRoot: string }>("read_project", { project_id: projectId });
    input = await comparisonDelivery(item, input.draftId, input.comparisonReceiptId, projectRoot);
  }
  const handoff = productionUnitHandoffSchema.parse({ ...input,
    ...(input.action === "submit_draft" ? { sourceTicket: item.ticket } : {}), assignmentId: item.assignmentId, inputRevision: item.revision,
    ...(researchId ? { creativeDecisionId: researchId, reference: { ...z.object({}).passthrough().parse(input.reference),
      researchDecisionId: researchId } } : {}) });
  const role = handoff.action === "submit_draft" || handoff.action === "review_comparison" ? "creative_research" : "visual_design";
  if (item.responsibility !== role) throw new Error("交件动作与实际分派职责不符");
  const requested = handoffOrder(item.context as DirectorOrder | undefined, "draftId" in handoff ? handoff.draftId : undefined, "comparisonId" in handoff ? handoff.comparisonId : undefined);
  const signed = item.context as { inputs?: { units?: Array<{ draftId: string; error?: string }> } } | undefined;
  if (signed?.inputs?.units?.some(unit => unit.draftId === requested?.draftId && unit.error))
    throw new Error("该单元签发时未就绪，请由导演续派");
  if (handoff.action === "submit_draft" && !requested?.draftUnits?.some(unit => unit.sceneId === handoff.sceneId
    && unit.unitId === handoff.unitId && unit.startFrame === handoff.startFrame && unit.endFrame === handoff.endFrame)) {
    throw new Error("正式原稿的场面、单元或帧段与导演票不符");
  }
  if (handoff.action === "review_comparison" && !report.unitHandoffs?.some(event =>
    event.action === "submit_comparison" && event.id === handoff.comparisonId && event.draftId === requested?.draftId)) {
    throw new Error("复核对照不属于本票原稿");
  }
  if (!requested?.expectedHandoff || (handoff.action !== requested.expectedHandoff
    && !(handoff.action === "revise_comparison" && requested.expectedHandoff === "accept_draft")
    && !(handoff.action === "return_draft" && ["submit_comparison", "accept_draft"].includes(requested.expectedHandoff))
    || ("draftId" in handoff && handoff.draftId !== requested.draftId)
    || ("comparisonId" in handoff && requested.comparisonId && handoff.comparisonId !== requested.comparisonId)
    || ("reviewId" in handoff && requested.reviewId && handoff.reviewId !== requested.reviewId))) {
    throw new Error("交件动作或原件版本与导演票不符");
  }
  try {
    await call("update_production_run", { ...context, expected_audit_version: report.auditVersion,
      operation_id: operationId, action: "record_unit_handoff", handoff });
  } catch (error) {
    // 工具回执丢失时先回读原操作，避免把已写入的单元误报为登记失败。
    const recovered = await recoverUnitDelivery(call, projectId, item, index);
    if (recovered) return recovered;
    if (!(error instanceof Error) || Reflect.get(error, "code") !== "PRODUCTION_AUDIT_CONFLICT") throw error;
    const latest = await call<SkillExecutionReport>("read_skill_execution_report", context);
    await call("update_production_run", { ...context, expected_audit_version: latest.auditVersion,
      operation_id: operationId, action: "record_unit_handoff", handoff });
  }
  const saved = await recoverUnitDelivery(call, projectId, item, index);
  if (!saved) throw new ProductionConnectionError("未读回本次单元交件，保留原操作待对账");
  return saved;
}
