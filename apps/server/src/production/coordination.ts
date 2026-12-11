import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { appendFile, mkdir, open, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { nativeDispatchIdentity, nativeFinalReachedRoot } from "../../../../plugins/videoflowcut/scripts/codex-native-history.mjs";
import { z } from "zod";
import { motionWorkForCue } from "@videocut/contracts";
import { ProductionConnectionError } from "./connection-error.js";
import { sha256File } from "../media-hash.js";
import { verifyReferenceObservation } from "../../../../packages/edit-application/src/production-unit-handoff.js";
import { requireFramePageCoverage } from "../../../../packages/edit-application/src/frame-page-evidence.js";
import { requireReferencePlayback } from "../../../../packages/edit-application/src/reference-playback.js";
import { editorialResolutionRange } from "../../../../packages/edit-application/src/editorial-range.js";
import { deviationDecisionSchema, deviationRequestSchema, referenceWatchModeSchema, playbackExcerptsSchema } from "../../../../packages/contracts/src/production-unit-handoff.js";
import { freezeManuscript, manuscriptSchema } from "./manuscript.js";
import type { ExportArtifact, JobRecord, RevisionRecord, ProductionResponsibility, ProjectSnapshot, SkillExecutionReport } from "@videocut/contracts";
import { activeProductionAssignments, assignmentCoversScope, assignmentScopesOverlap, normalizeProductionScope, resolveAssignmentOwnership, wholeFilmVisualLead } from "../../../../packages/edit-application/src/production-coordination.js";
import { missingReviewRanges } from "../../../../packages/quality-system/src/editorial-review.js";
import { unitDraftMatchesSnapshot } from "../../../../packages/edit-application/src/production-unit-handoff.js";
import type { productionCoordinationSummary, productionCoordinationView } from "../production-briefs.js";
import { completionEventsDirectory, HostDispatchConflict, HostDispatchLog, type AuthorProgress, type HostOrder, type HostTicket } from "./host-dispatch.js";
import { observeProductionTarget, productionPhase } from "./diagnostics.js";
import { classifyOrderRevisionCompatibility, type OrderRevisionCheck } from "./order-revision.js";
import { directorOrderSchema, deliverySchema, handoffOrder, materialOrder, missingDraftObservation, preflightUnitDelivery, projectActionInput, recoverUnitDelivery, submitAuthorDelivery, type DirectorOrder } from "./author-deliveries.js";
import { confirmMaterialInspection, InspectionChanged, MaterialInspectionError, prepareMaterialInspection, type HashOpenedMedia,
  type InspectionSnapshot, type PreparedInspection } from "./material-inspection.js";

type View = Awaited<ReturnType<typeof productionCoordinationView>>;
type SummaryView = ReturnType<typeof productionCoordinationSummary>;
export type Call = (<T>(name: string, args?: Record<string, unknown>, receiptKind?: "inspect_material") => Promise<T>) & {
  observeTarget?: (projectId: string, runId: string) => void;
  validateInput?: (name: string, args: Record<string, unknown>) => Promise<void>;
  readProjectHead?: (projectId: string) => { profile: string; rootPath: string; snapshotRoot: string; revision: number; aspectRatio: string };
  readRunReport?: (projectId: string, runId: string) => Promise<SkillExecutionReport>;
  readCoordinationSummary?: (projectId: string, runId: string) => Promise<{ view: SummaryView; report: SkillExecutionReport; snapshot: ProjectSnapshot }>;
  coordinationState?: (projectId: string) => { revision: number; fingerprint: string };
  nextCheckpoints?: Map<string, { cursor: string; stamp: string }>;
  hostTurn?: { session_id: string; thread_id: string; turn_id: string; agent_path?: string };
  installedPluginRoot?: string;
  readJob?: (id: string) => JobRecord | undefined;
};
const textField = z.string().trim().min(1);
const originalText = z.string().refine(value => value.trim().length > 0, "需要非空原文");
const hostTurnSchema = z.object({ session_id: textField, thread_id: textField, turn_id: textField, agent_path: textField.optional() });
export function productionHostTurn(meta: Record<string, unknown> | undefined) {
  const parsed = hostTurnSchema.safeParse(meta?.["x-codex-turn-metadata"]);
  return parsed.success ? parsed.data : undefined;
}
const deliveryInput = z.union([directorOrderSchema, deliverySchema, z.object({
  kind: z.enum(["story", "scene", "research", "handoff"]), path: textField, researchIndex: z.number().int().nonnegative().optional(),
    phase: z.enum(["creative_research", "motion_research", "visual_design", "adoption"]).optional()
}).strict()]);
export const taskSchema = z.object({
  workspace: textField, operationId: z.string().regex(/^[a-zA-Z0-9_-]{1,120}$/u).optional(),
  name: textField.optional(), projectId: textField.optional(), runId: textField.optional(),
  runtimeOrigin: z.string().url().optional(), brief: z.record(z.unknown()).optional(), authorInput: originalText.optional()
});
const materialObservationSchema = z.object({
  items: z.array(z.object({ assetId: textField, sourceRangeMs: z.object({
    startMs: z.number().nonnegative(), endMs: z.number().positive()
  }).refine(range => range.endMs > range.startMs).optional(), observation: textField, viewPath: textField.optional() })),
  needs: z.array(textField)
}).refine(result => result.items.length + result.needs.length > 0, "交回素材观察或具体补材需求");
const draftHandlingSchema = z.object({
  sceneId: textField, unitId: textField,
  resolution: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("order"), index: z.number().int().nonnegative() }).strict(),
    z.object({ kind: z.literal("ticket"), ticket: textField }).strict(),
    z.object({ kind: z.literal("job"), jobId: textField }).strict(),
    z.object({ kind: z.literal("external"), need: textField, attempted: textField }).strict()
  ])
}).strict();
export const authorReturnSchema = z.object({ action: z.literal("returned"), ticket: textField, agentId: textField, reply: originalText,
    manuscript: manuscriptSchema.optional(),
    unitReturn: z.object({ sceneId: textField, unitId: textField, operationId: textField }).strict().optional(),
    deliveries: z.array(deliveryInput).optional(), remaining: z.array(textField).optional(),
    attachments: z.array(textField).optional(), materialObservation: materialObservationSchema.optional(),
    handling: z.array(draftHandlingSchema).optional(), decidedProgressIds: z.array(textField).optional(),
    deviationDecisions: z.array(deviationDecisionSchema).optional() });
const proofRangeSchema = z.object({ startFrame: z.number().int().nonnegative(), endFrame: z.number().int().positive() }).strict();
export const commandSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("next"), after: textField.optional() }).strict(),
  z.object({ action: z.literal("prepare_unit_trial"), ticket: textField, agentId: textField,
    operationId: textField, draftId: textField.optional(), rootStartFrame: z.number().int().nonnegative(), proofRange: proofRangeSchema.optional(), work: z.record(z.unknown()) }).strict(),
  z.object({ action: z.literal("render_unit_proof"), ticket: textField, agentId: textField,
    operationId: textField, draftId: textField.optional(), prepareJobId: textField, proofRange: proofRangeSchema.optional() }).strict(),
  z.object({ action: z.literal("open"), replaceDirectorReason: textField.optional() }).strict(),
  z.object({ action: z.literal("issue"), sourceTicket: textField, deliveryIndex: z.number().int().nonnegative() }).strict(),
  z.object({ action: z.literal("claim_dispatch"), ticket: textField, attemptId: textField, replacesGeneration: textField.optional() }).strict(),
  z.object({ action: z.literal("dispatch_result"), ticket: textField, attemptId: textField,
    outcome: z.enum(["capacity", "not_sent", "unknown"]), reason: textField.optional() }).strict(),
  z.object({ action: z.literal("read_trial_result"), ticket: textField, jobId: textField, draftId: textField }).strict(),
  z.object({ action: z.literal("readback_reminded"), ticket: textField, key: textField, agentId: textField }).strict(),
  z.object({ action: z.literal("reconcile"), ticket: textField }).strict(),
  z.object({ action: z.literal("agent_completed"), ticket: textField, agentId: textField,
    eventId: textField, finalMessageReceived: z.boolean().default(false),
    failureReason: textField.optional() }).strict(),
  z.object({ action: z.literal("completion_notified"), ticket: textField, eventId: textField,
    finalMessageReceived: z.boolean() }).strict(),
  z.object({ action: z.literal("resume_director"), operationId: textField, result: z.unknown().optional() }).strict(),
  z.object({ action: z.literal("notify"), sourceTicket: textField, unitReturnId: textField.optional() }).strict(),
  z.object({ action: z.literal("read"), ticket: textField, draftId: textField.optional(), unitReturnId: textField.optional(), view: z.literal("original_only").optional() }),
  z.object({ action: z.literal("progress"), ticket: textField, agentId: textField,
    operationId: textField, revision: z.number().int().positive(), body: originalText,
    refs: z.array(textField).optional(),
    referenceCheck: z.object({ draftId: textField, mode: referenceWatchModeSchema,
      outcome: z.enum(["observed", "confirmed"]), playbackExcerpts: playbackExcerptsSchema.optional() }).strict().optional(),
    replyToProgressId: textField.optional(),
    findingId: textField.optional(), needsDecision: z.boolean().optional(), assetId: textField.optional(), deviationRequest: deviationRequestSchema.optional(),
    researchOutcome: z.object({ status: z.enum(["ready", "rejected", "blocked", "adaptation_pending"]),
      referenceId: textField, sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
      range: z.object({ startMs: z.number().int().nonnegative(), endMs: z.number().int().positive() }).strict()
        .refine(range => range.endMs > range.startMs, "研究区间须有实际长度") }).strict().optional(),
    acquisition: z.object({ candidateId: textField, sourceRangeMs: z.object({
      startMs: z.number().int().nonnegative(), endMs: z.number().int().positive()
    }).strict().optional() }).strict().optional() }).strict(),
  z.object({ action: z.literal("progress_sent"), progressId: textField, agentId: textField }).strict(),
  z.object({ action: z.literal("watch_returned_job"), ticket: textField, jobId: textField }).strict(),
  z.object({ action: z.literal("reject_order"), sourceTicket: textField, deliveryIndex: z.number().int().nonnegative(), reason: textField }).strict(),
  z.object({ action: z.literal("sent"), ticket: textField, agentId: textField, attemptId: textField.optional() }).strict(),
  z.object({ action: z.literal("unavailable"), ticket: textField, reason: textField }).strict(),
  authorReturnSchema
]);
type Task = z.infer<typeof taskSchema> & { skillsRoot: string };
type Command = z.infer<typeof commandSchema>;
const roleSkills: Record<ProductionResponsibility, string[]> = {
  director: ["project-basics", "production-director", "production-coordinator", "visual-explainer-director"], narration: ["narration-writing", "voice-production"],
  creative_research: ["creative-sequence-design", "creative-case-library"], asset_sourcing: ["visual-asset-sourcing"],
  visual_design: ["visual-treatment-planning", "creative-reference-to-sequence"],
  motion_research: ["motion-case-library"], review: ["quality-verification"]
};
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
const wholeProject = { kind: "project" } as const;

function toolScope(scope: HostOrder["scope"]) {
  switch (scope.kind) {
    case "objects": return { kind: scope.kind, object_ids: scope.objectIds };
    case "beats": return { kind: scope.kind, beat_ids: scope.beatIds };
    case "frames": return { kind: scope.kind, start_frame: scope.startFrame, end_frame: scope.endFrame };
    case "project": return scope;
  }
}

async function optionalFile(path: string) {
  try { return await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return "";
  }
}

async function resolveProductionTarget(task: Task, directory: string, call: Call, open: boolean) {
  if ((!task.projectId || !task.runId) && !task.operationId) throw new Error("提供项目和 Run，或提供开工操作编号");
  const pointer = join(directory, `${task.operationId}.project`);
  const savedId = task.operationId ? (await optionalFile(pointer)).trim() : "";
  if (task.projectId && savedId && savedId !== task.projectId) throw new Error("operationId 已绑定其他项目");
  let projectId = task.projectId ?? savedId;
  if (!projectId) {
    if (!open || !task.authorInput) throw new Error("请先用 open 建立制作任务并提供用户原话");
    if (task.runId || !task.name) throw new Error("建项需要项目名称，续办需要原项目");
    const project = await call<{ snapshot: { project: { id: string } } }>("create_production_project", {
      name: task.name, brief: task.brief, profile: "visual_explainer"
    });
    projectId = project.snapshot.project.id;
    await appendFile(pointer, projectId, { flag: "wx" }).catch(async error => {
      if (error.code !== "EEXIST" || (await optionalFile(pointer)).trim() !== projectId) throw error;
    });
  }
  const id = projectId;
  let loaded: Promise<InspectionSnapshot & { projectRoot: string }> | undefined;
  const project = () => loaded ??= productionPhase("project.read", async () => {
    const state = await call<InspectionSnapshot & { projectRoot: string }>("read_project", { project_id: id });
    if (task.brief?.aspectRatio && task.brief.aspectRatio !== state.snapshot.project.brief.aspectRatio)
      throw new Error("实际项目画幅与任务规格不符");
    await verifyProjectRoot(state.snapshot.project.rootPath, id, task.workspace);
    return state;
  });
  const head = await productionPhase("project.head", async () => {
    const state = call.readProjectHead ? undefined : await project();
    const result = state ? { rootPath: state.projectRoot, snapshotRoot: state.snapshot.project.rootPath,
      profile: state.snapshot.project.profile, revision: state.revision.number, aspectRatio: state.snapshot.project.brief.aspectRatio }
      : call.readProjectHead!(id);
    if (result.profile !== "visual_explainer") throw new Error("本入口用于完整纯解说新片");
    if (task.brief?.aspectRatio && task.brief.aspectRatio !== result.aspectRatio) throw new Error("实际项目画幅与任务规格不符");
    await verifyProjectRoot(result.rootPath, id, task.workspace);
    if (result.rootPath !== result.snapshotRoot) await verifyProjectRoot(result.snapshotRoot, id, task.workspace);
    return result;
  });
  const revisionPath = join(directory, `${task.operationId}.revision`);
  let runId = task.runId;
  if (!runId) {
    const initial = (await optionalFile(revisionPath)).trim();
    if (!open && !initial) throw new Error("请先用 open 建立制作任务");
    if (!initial) await appendFile(revisionPath, String(head.revision), { flag: "wx" });
    if (open) {
      const run = await call<SkillExecutionReport>("start_production_run", { project_id: projectId,
        base_revision_id: initial ? Number(initial) : head.revision, intent: "full_creation", completion_scope: wholeProject,
        operation_id: task.operationId, loaded_skills: ["project-basics", "production-coordinator"], delivery_review_required: true });
      runId = run.id;
    } else {
      runId = `production_run_${createHash("sha256").update(task.operationId!).digest("hex").slice(0, 32)}`;
    }
  }
  call.observeTarget?.(id, runId);
  observeProductionTarget({ projectId: id, runId, revision: head.revision });
  const target = { project_id: id, run_id: runId };
  const report = () => (call.readRunReport?.(id, runId) ?? call<SkillExecutionReport>("read_skill_execution_report", target)).then(run => {
    requireFullProductionRun(run);
    return run;
  });
  return { target, head, project, report };
}

function requireFullProductionRun(run: SkillExecutionReport) {
  if (run.intent !== "full_creation" || run.completionScope.kind !== "project") throw new Error("当前 Run 不是完整新制");
}

async function verifyProjectRoot(path: string, projectId: string, workspace: string) {
  const projectDirectory = join(resolve(workspace), "projects", projectId);
  const [expected, actual] = await Promise.all([realpath(projectDirectory), resolve(path) === projectDirectory ? undefined : realpath(path)]);
  if (!actual) return;
  if (relative(expected, actual)) throw new Error(`项目受管目录与任务工作区不一致。预期 ${expected}，实际 ${actual}。`);
}

function saveAuthorReturn(cmd: Extract<Command, { action: "returned" }>, item: HostTicket, log: HostDispatchLog) {
  if (item.unavailableReason || (item.sentTo && item.sentTo !== cmd.agentId) ||
      (item.agentId && item.agentId !== cmd.agentId) || (item.returnedBy && item.returnedBy !== cmd.agentId)) {
    throw new Error("回执与本次委托的实际收件人不符");
  }
  if (cmd.deliveries?.some(entry => entry.kind === "director_order") && item.responsibility !== "director") throw new Error("仅主导演可以签发专业委托");
  if (cmd.decidedProgressIds?.length) {
    const entries = progressEntries(log.related(item.ticket));
    if (item.responsibility !== "director" || cmd.decidedProgressIds.some(id => !entries.some(entry => entry.progress.id === id && entry.progress.needsDecision)))
      throw new Error("导演回件只能确认本次制作已登记的待决进展");
  }
  item.returnedBy = cmd.agentId;
  if (item.reply && item.reply !== cmd.reply) throw new Error("同一回件号已有不同原文");
  if (item.reply && (!isDeepStrictEqual(item.attachments, cmd.attachments) || !isDeepStrictEqual(item.remaining, cmd.remaining)
    || !isDeepStrictEqual(item.materialObservation, cmd.materialObservation)
    || !isDeepStrictEqual(item.handling, cmd.handling)
    || !isDeepStrictEqual(item.deliveryInputs, cmd.deliveries) || !isDeepStrictEqual(item.decidedProgressIds, cmd.decidedProgressIds)
    || !isDeepStrictEqual(item.deviationDecisions, cmd.deviationDecisions))) {
    throw new Error("同一回件号已有不同原件。更正后从原作者的新委托接回");
  }
  item.reply = cmd.reply;
  item.returnedAt = new Date().toISOString();
  item.attachments = cmd.attachments;
  item.materialObservation = cmd.materialObservation;
  item.handling = cmd.handling;
  item.deliveryInputs ??= cmd.deliveries;
  item.remaining ??= cmd.remaining;
  item.decidedProgressIds ??= cmd.decidedProgressIds;
  item.deviationDecisions ??= cmd.deviationDecisions;
  log.save(item);
  return { ticket: item.ticket, runId: item.runId, recorded: "returned" as const };
}

async function preflightDelivery(item: HostTicket, index: number, projectId?: string, validate?: Call["validateInput"], projectRoot?: string) {
  const entry = item.deliveries![index]!;
  if (entry.kind === "handoff") await preflightUnitDelivery(item, entry, index, projectRoot);
  if (entry.kind === "project_action" && projectId && validate
    && !["record_editorial_quality_review", "deliver"].includes(entry.data.action)) {
    const { tool, args } = projectActionInput(entry, projectId, item, index);
    await validate(tool, args);
    if (entry.data.action === "prepare_handoff") {
      const paths = [entry.data.params?.brief_path, entry.data.params?.timing_plan_path];
      const failures = await Promise.allSettled(paths.map(async path => {
        const file = await open(String(path), "r");
        try {
          if (!(await file.stat()).isFile()) throw new Error("交付输入须为文件");
        } finally { await file.close(); }
      }));
      const messages = failures.flatMap((result, fileIndex) => result.status === "rejected" ? [`${paths[fileIndex]}：${String(result.reason)}`] : []);
      if (messages.length) throw new Error(messages.join("\n"));
    }
  }
}

async function readAuthorDelivery(input: NonNullable<HostTicket["deliveryInputs"]>[number]) {
  if (!("path" in input)) return input;
  if (!isAbsolute(input.path)) throw new Error("作者原件需要绝对路径");
  return deliverySchema.parse({ kind: input.kind, data: JSON.parse(await readFile(input.path, "utf8")),
    ...(input.researchIndex === undefined ? {} : { researchIndex: input.researchIndex }),
    ...(input.phase === undefined ? {} : { phase: input.phase }) });
}

type ReturnFacts = {
  director?: { assignmentId: string; agentId: string };
  scenes: View["sceneHandoffs"];
  jobs: Pick<JobRecord, "id" | "status">[];
};
function offsetResearch(entries: NonNullable<HostTicket["deliveryInputs"]>, offset: number) {
  return entries.map(entry => "researchIndex" in entry && entry.researchIndex !== undefined
    ? { ...entry, researchIndex: offset + entry.researchIndex } : entry);
}

type PreparedUnitManuscript = {
  revision: number;
  assignmentId: string;
  order: DirectorOrder;
  entries: Awaited<ReturnType<typeof freezeManuscript>>;
};

async function verifyManuscriptPages(workspace: string, projectId: string, item: HostTicket,
  manuscript: NonNullable<z.infer<typeof authorReturnSchema>["manuscript"]>,
  loadReport?: (projectId: string, runId: string) => Promise<SkillExecutionReport>) {
  const order = item.context as DirectorOrder & { draftBaselines?: Record<string, string | null> };
  if (order?.expectedHandoff !== "submit_draft" || !item.sentTo || !item.assignmentId) return;
  if (!order.referenceRequirement) throw new Error(missingDraftObservation);
  let report: SkillExecutionReport | undefined;
  for (const unit of manuscript.units) {
    const { referenceId, sourceSha256, watchEvidence } = unit.template.research;
    const previousId = order.draftBaselines?.[JSON.stringify([unit.sceneId, unit.unitId])] ?? undefined;
    if (previousId && loadReport) report ??= await loadReport(projectId, item.runId);
    const prior = previousId ? report?.unitHandoffs?.flatMap(event =>
      event.action === "submit_draft" && event.draft.id === previousId ? [event.draft] : [])[0] : undefined;
    try {
      await verifyReferenceObservation(workspace, watchEvidence,
        { referenceId, sourceSha256, range: { startMs: unit.primary.startMs, endMs: unit.primary.endMs } },
        { requirement: order.referenceRequirement, owner: {
          ticket: item.ticket, projectId, runId: item.runId, revision: item.revision, agentId: item.sentTo,
          assignmentId: item.assignmentId, sceneId: unit.sceneId, unitId: unit.unitId,
          draftId: previousId
        } }, prior, report?.assignments.find(owner => owner.assignmentId === prior?.assignmentId)?.agentId);
    } catch (error) {
      throw new Error(`单元 ${unit.sceneId}/${unit.unitId} 的原片观察待补：${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
}

export async function preparePartialManuscript(workspace: string, input: z.infer<typeof authorReturnSchema>,
  readFps: (projectId: string, revision: number) => number,
  loadReport?: (projectId: string, runId: string) => Promise<SkillExecutionReport>): Promise<PreparedUnitManuscript | undefined> {
  if (!input.unitReturn || !input.manuscript) return;
  const log = new HostDispatchLog(join(workspace, "production-dispatch"), true);
  const { item, runKey } = (() => {
    try { return { item: log.read(input.ticket), runKey: log.keyFor(input.ticket) }; }
    finally { log.close(); }
  })();
  const order = item?.context as (DirectorOrder & { manuscriptDirectory?: string }) | undefined;
  const { operationId, sceneId, unitId } = input.unitReturn;
  if (!item || !runKey || item.sentTo !== input.agentId || item.reply || item.unavailableReason || !item.assignmentId
    || item.unitReturns?.[digest([operationId])] || order?.expectedHandoff !== "submit_draft" || !order.manuscriptDirectory
    || input.manuscript.units.length !== 1 || input.deliveries?.length
    || !input.manuscript.units.some(unit => unit.sceneId === sceneId && unit.unitId === unitId)
    || !order.draftUnits?.some(unit => unit.sceneId === sceneId && unit.unitId === unitId)) return;
  const [projectId] = JSON.parse(runKey) as [string, string];
  await verifyManuscriptPages(workspace, projectId, item, input.manuscript, loadReport);
  // 媒体读取和试用探测在派工写事务外完成，落账前再次核对原票。
  const entries = await freezeManuscript(input.manuscript, order, order.manuscriptDirectory, item.assignmentId, readFps(projectId, item.revision));
  return { revision: item.revision, assignmentId: item.assignmentId, order, entries };
}

async function freezeAuthorReturn(input: z.infer<typeof authorReturnSchema>, item: HostTicket, log: HostDispatchLog,
  readFacts?: () => Promise<ReturnFacts>, readFps?: () => Promise<number>, prepared?: PreparedUnitManuscript) {
  if (item.replacedByReviewTicketId) {
    if (item.sentTo !== input.agentId) throw new Error("回件人与旧票实际收件人不符");
    if (!item.reply) log.save({ ...item, reply: input.reply, returnedBy: input.agentId, lateReviewReturnedAt: new Date().toISOString(),
      attachments: input.attachments, deliveryInputs: input.deliveries });
    return { ticket: item.ticket, replacedByReviewTicketId: item.replacedByReviewTicketId };
  }
  const finalReturnSignature = digest(input);
  const order = item.context as (DirectorOrder & { manuscriptDirectory?: string }) | undefined;
  if (input.unitReturn) {
    const { sceneId, unitId, operationId } = input.unitReturn;
    const targets = (order?.draftUnits ?? order?.handoffUnits)?.filter(unit => unit.sceneId === sceneId && unit.unitId === unitId);
    const target = order?.handoffUnits && targets?.length === 1 ? order.handoffUnits.find(unit => unit.sceneId === sceneId && unit.unitId === unitId) : undefined;
    const entry = input.deliveries?.[0];
    const data = entry?.kind === "handoff" && "data" in entry ? entry.data : undefined;
    const creative = order?.expectedHandoff === "submit_draft";
    if (item.sentTo !== input.agentId || !item.assignmentId || !order || targets?.length !== 1 || (creative
      ? !order.manuscriptDirectory || !input.manuscript || input.manuscript.units.length !== 1 || input.deliveries?.length
        || !order.draftUnits?.some(unit => unit.sceneId === sceneId && unit.unitId === unitId)
        || !input.manuscript.units.some(unit => unit.sceneId === sceneId && unit.unitId === unitId)
      : !target || input.manuscript || input.deliveries?.length !== 1 || !data
        || !(data.action === order.expectedHandoff || data.action === "return_draft" && ["submit_comparison", "accept_draft"].includes(order.expectedHandoff!)
          || data.action === "revise_comparison" && order.expectedHandoff === "accept_draft")
        || (order.expectedHandoff === "review_comparison" ? data.comparisonId !== target.comparisonId : data.draftId !== target.draftId)
        || (order as { inputs?: { units?: Array<{ draftId: string; error?: string }> } }).inputs?.units
          ?.some(unit => unit.draftId === target.draftId && unit.error))) {
      throw new Error("部分回件须由原票作者交付一个获签单元");
    }
    const key = digest([operationId]);
    const signature = digest(input);
    const receipt = { ticket: item.ticket, unitReturnId: operationId, recorded: "received" as const, sceneId, unitId };
    const previous = item.unitReturns?.[key];
    if (previous) {
      if (previous.signature !== signature) throw new Error("部分回件操作号已用于不同输入");
      return receipt;
    }
    if (item.reply || item.unavailableReason || creative && !readFps) throw new Error("原票已结束或无法读取输入版本");
    if (creative && !order.referenceRequirement) throw new Error(missingDraftObservation);
    const existing = expectedTargets(item).find(result => result.target.sceneId === sceneId && result.target.unitId === unitId);
    if (existing?.indexes.some(index => !item.deliveryErrors?.[index])) throw new Error("该单元已有待办或已登记的回件");
    if (prepared && (prepared.revision !== item.revision || prepared.assignmentId !== item.assignmentId
      || !isDeepStrictEqual(prepared.order, order))) throw new Error("部分回件准备后原票已变化");
    const frozen = creative
      ? prepared?.entries ?? await freezeManuscript(input.manuscript!, order, order.manuscriptDirectory!, item.assignmentId, await readFps!())
      : input.deliveries!;
    const deliveries = item.deliveryInputs ??= [];
    const start = deliveries.length;
    // 研究和原稿复用原票的交件下标和登记编号。
    deliveries.push(...offsetResearch(frozen, start));
    (item.unitReturns ??= {})[key] = { signature, operationId, sceneId, unitId, start, end: deliveries.length, reply: input.reply, receivedAt: new Date().toISOString() };
    log.save(item);
    return receipt;
  }
  if (input.manuscript) {
    if (item.sentTo !== input.agentId || !item.assignmentId || !order?.manuscriptDirectory || input.deliveries?.length) {
      throw new Error("正式创意原稿须由本票作者通过原稿入口交回");
    }
    if (item.reply && !isDeepStrictEqual(item.manuscript, input.manuscript)) throw new Error("同一回件号已有不同原稿");
    let deliveries = item.reply ? item.deliveryInputs : undefined;
    if (!item.reply) {
      if (order.expectedHandoff === "submit_draft" && !order.referenceRequirement) throw new Error(missingDraftObservation);
      if (!readFps) throw new Error("无法读取原票输入版本的帧率");
      deliveries = await freezeManuscript(input.manuscript, order, order.manuscriptDirectory, item.assignmentId, await readFps());
    }
    item.manuscript = input.manuscript;
    input = { ...input, deliveries };
  } else if (order?.manuscriptDirectory && input.deliveries?.some(delivery => delivery.kind === "handoff")) {
    throw new Error("完整纯解说的正式创意稿请通过 manuscript 交回");
  }
  const look = order?.visualTask;
  if (look?.kind === "inspect_material" && look.checks) {
    if (!input.materialObservation || input.deliveries?.length)
      throw new Error("看料票只交素材观察、取景和补材需求");
    const assets = new Set(look.assetIds);
    for (const source of log.related(item.ticket)) {
      for (const progress of source.progress ?? []) {
        if (progress.assetId && progress.sentTo?.includes(input.agentId)) assets.add(progress.assetId);
      }
    }
    if (input.materialObservation.items.some(entry => !assets.has(entry.assetId)))
      throw new Error("观察须引用本票或共享进展中的素材");
  }
  const decision = item.context as { targetResults?: ReturnType<typeof targetResults>;
    draftGaps?: Array<{ sceneId: string; startFrame: number; endFrame: number }> } | undefined;
  const targets = decision?.targetResults;
  if (!item.reply && item.responsibility === "director" && decision?.draftGaps?.length) {
    for (const gap of decision.draftGaps) {
      const refersToScene = (order: DirectorOrder) =>
        (order.scope.kind === "objects" && order.scope.objectIds.includes(gap.sceneId))
        || order.inputRefs?.includes(gap.sceneId);
      const planned = input.deliveries?.some(delivery => delivery.kind === "director_order"
        && ["creative_research", "asset_sourcing"].includes(delivery.data.responsibility) && refersToScene(delivery.data));
      if (!planned && !input.handling?.some(entry => entry.sceneId === gap.sceneId && entry.resolution.kind === "external"))
        throw new Error(`场面 ${gap.sceneId} 仍有可办理的照排欠件，请确认续派。`);
    }
  }
  if (!item.reply && item.responsibility === "director" && targets) {
    const related = log.related(item.ticket);
    const facts = await readFacts?.();
    const source = related.find(ticket => ticket.ticket === (item.context as { sourceTicket?: string }).sourceTicket);
    const isFix = (order: DirectorOrder | undefined, sceneId: unknown, unitId: unknown) => !!order &&
      (order.expectedHandoff === "submit_draft"
        ? !!order.draftUnits?.some(unit => unit.sceneId === sceneId && unit.unitId === unitId)
        : ["creative_research", "asset_sourcing"].includes(order.responsibility) &&
          (order.scope.kind === "objects" && order.scope.objectIds.includes(String(sceneId))
            || order.scope.kind === "project" && !!order.inputRefs?.includes(String(sceneId))));
    for (const result of targets) {
      if (result.expected !== "submit_draft" || !["missing", "registration_failed"].includes(result.status)) continue;
      const { sceneId, unitId } = result.target;
      const alreadyFiled = facts
        ? facts.scenes.find(scene => scene.sceneId === sceneId)?.units.some(unit =>
            unit.unitId === unitId && !!unit.draft && unit.status !== "returned" && unit.status !== "waiting_for_draft")
        : related.some(ticket => ticket.assignmentId === source?.assignmentId &&
            targetResults(ticket).some(row => row.expected === "submit_draft" && row.status === "fulfilled"
              && row.target.sceneId === sceneId && row.target.unitId === unitId));
      if (alreadyFiled) continue;
      const handling = input.handling?.find(entry => entry.sceneId === sceneId && entry.unitId === unitId)?.resolution;
      const order = handling?.kind === "order" ? input.deliveries?.[handling.index] : undefined;
      if (order?.kind === "director_order" && isFix(order.data, sceneId, unitId)) continue;
      if (handling?.kind === "ticket" && related.some(ticket => ticket.ticket === handling.ticket && !ticket.reply
        && !ticket.unavailableReason && isFix(ticket.context as DirectorOrder | undefined, sceneId, unitId))) continue;
      if (handling?.kind === "job" && facts?.jobs.some(job => job.id === handling.jobId
        && ["queued", "running", "pending"].includes(job.status))) {
        const feedsScene = related.some(ticket => {
          const order = ticket.context as DirectorOrder | undefined;
          return isFix(order, sceneId, unitId) && (ticket.deliveryResults?.some(entry => entry?.jobId === handling.jobId)
            || ticket.progress?.some(entry => entry.acquisitionJobId === handling.jobId));
        });
        if (feedsScene) continue;
      }
      if (handling?.kind === "external") continue;
      if (!handling && input.deliveries?.some(delivery => delivery.kind === "director_order"
        && isFix(delivery.data, sceneId, unitId))) continue;
      throw new Error(`照排仍有欠件（${sceneId}/${unitId}）。请在原票续派原创意补稿、补看或请素材作者补材`);
    }
  }
  if (input.deviationDecisions?.length && !item.reply) {
    const facts = await readFacts?.();
    const tickets = log.related(item.ticket);
    const entries = progressEntries(tickets);
    if (item.responsibility !== "director" || item.sentTo !== input.agentId
      || facts?.director?.assignmentId !== item.assignmentId || facts?.director?.agentId !== input.agentId
      || new Set(input.deviationDecisions.map(decision => decision.progressId)).size !== input.deviationDecisions.length
      || input.deviationDecisions.some(({ progressId }) => !input.decidedProgressIds?.includes(progressId)
        || !entries.some(entry => entry.item.runId === item.runId && entry.item.responsibility === "creative_research"
          && entry.progress.id === progressId && entry.progress.needsDecision && entry.progress.deviationRequest)
        || tickets.some(ticket => ticket.deviationDecisions?.some(decision => decision.progressId === progressId)))) {
      throw new Error("改编决定须由同一制作任务的现任主导演在原票处理，且每项申请只登记一次");
    }
  }
  const replay = !!item.reply;
  if (item.unitReturns) {
    if (replay) {
      if (item.finalReturnSignature !== finalReturnSignature) throw new Error("同一回件号已有不同原件");
      input = { ...input, deliveries: item.deliveryInputs };
    } else {
      const prior = item.deliveryInputs ?? [];
      input = { ...input, deliveries: [...prior, ...offsetResearch(input.deliveries ?? [], prior.length)] };
      item.deliveryInputs = undefined;
      item.finalReturnSignature = finalReturnSignature;
    }
  }
  const receipt = saveAuthorReturn(input, item, log);
  if (replay) return { ...receipt, deliveries: deliveryStatus(item), targetResults: targetResults(item) };
  for (const [index, delivery] of (item.deliveryInputs ?? []).entries()) {
    if (item.deliveryResults?.[index] || item.deliveryErrors?.[index]) continue;
    try {
      (item.deliveries ??= [])[index] ??= await readAuthorDelivery(delivery);
      await preflightDelivery(item, index);
      if (delivery.kind === "director_order") {
        try { materialOrder(delivery.data); }
        catch (error) { (item.orderErrors ??= {})[index] = error instanceof Error ? error.message : String(error); }
      }
      if (item.deliveryErrors) delete item.deliveryErrors[index];
    } catch (error) {
      (item.deliveryErrors ??= {})[index] = error instanceof Error ? error.message : String(error);
    }
  }
  log.save(item);
  return { ...receipt, deliveries: deliveryStatus(item) };
}

export async function postAuthorReturn(workspace: string, input: z.infer<typeof authorReturnSchema>,
  readFacts?: (projectId: string, runId: string) => Promise<ReturnFacts>,
  readFps?: (projectId: string, revision: number) => Promise<number>,
  onTarget?: (projectId: string, runId: string) => void, prepared?: PreparedUnitManuscript,
  loadReport?: (projectId: string, runId: string) => Promise<SkillExecutionReport>) {
  for (let attempt = 0; ; attempt++) {
    const log = new HostDispatchLog(join(workspace, "production-dispatch"));
    try {
      const item = log.read(input.ticket);
      if (!item) throw new Error("当前工作区没有这张委托");
      const runKey = log.keyFor(item.ticket);
      const projectId = runKey && (JSON.parse(runKey) as [string, string])[0];
      if (projectId) onTarget?.(projectId, item.runId);
      if (projectId && input.manuscript && !input.unitReturn && !item.reply && item.sentTo === input.agentId)
        await verifyManuscriptPages(workspace, projectId, item, input.manuscript, loadReport);
      const result = await productionPhase("author_return.validation", () => freezeAuthorReturn(input, item, log,
        projectId && readFacts ? () => readFacts(projectId, item.runId) : undefined,
        projectId && readFps ? () => readFps(projectId, item.revision) : undefined, prepared));
      await productionPhase("host_dispatch.write", () => log.commit());
      return result;
    } catch (error) {
      if (!(error instanceof HostDispatchConflict) || attempt >= 2) throw error;
    } finally { log.close(); }
  }
}

async function recordReceipt(cmd: Extract<Command, { action: "unavailable" | "sent" }>, item: HostTicket, log: HostDispatchLog, run: SkillExecutionReport, call: Call) {
  if (cmd.action === "unavailable") {
    if (item.returnedBy) throw new Error("已有作者回件，请核对原委托");
    if (item.unavailableReason && item.unavailableReason !== cmd.reason) throw new Error("原票已有无法接续的原因");
    item.unavailableReason = cmd.reason;
    if (item.sentTo && !item.completion) recordCompletion(item, { agentId: item.sentTo, eventId: `completed:${item.ticket}`,
      finalMessageReceived: false, failureReason: cmd.reason });
  } else {
    if (item.unavailableReason || (item.returnedBy && item.returnedBy !== cmd.agentId) || (item.sentTo && item.sentTo !== cmd.agentId) || (item.agentId && item.agentId !== cmd.agentId)) {
      throw new Error("回执与本次委托的实际收件人不符");
    }
    // 恢复过项目记录时，用同一真实送达回执核对岗位，已登记的分派不重复写入。
    if (item.needsAssignment) {
      const context = { project_id: run.projectId, run_id: item.runId };
      const owner = await call<SkillExecutionReport>("read_skill_execution_report", context);
      const saved = owner.assignments.find(entry => entry.assignmentId === item.assignmentId);
      if (saved && saved.agentId !== cmd.agentId) throw new Error("该岗位委托已登记给另一位作者");
      if (!saved) {
        if (item.supersedes && owner.assignments.some(entry => entry.assignmentId === item.supersedes && entry.agentId === cmd.agentId)) {
          throw new Error("原作者可续接时使用其现有分派");
        }
        const separateRole = item.responsibility === "creative_research" ? "visual_design" : item.responsibility === "visual_design" ? "creative_research" : undefined;
        if (separateRole && owner.assignments.some(entry => entry.agentId === cmd.agentId && entry.responsibilities.includes(separateRole))) {
          throw new Error("创意研究与整片视觉分别交给两位实际作者");
        }
        if (item.responsibility === "review" && run.assignments.some(entry => entry.agentId === cmd.agentId
          && entry.responsibilities.includes("visual_design"))) throw new Error("独立审片需要独立于本片视觉作者的收件人");
        const receiptKind = (item.context as DirectorOrder | undefined)?.visualTask?.kind;
        await call("confirmed_host_assignment", { ...context, action: item.supersedes ? "replace_assignment" : "add_assignment",
          expected_audit_version: owner.auditVersion, operation_id: item.assignmentId, assignment: {
            assignment_id: item.assignmentId, agent_id: cmd.agentId, responsibilities: [item.responsibility], skill_ids: item.skills,
            scope: toolScope(item.scope), input_revision: item.revision, supersedes_assignment_id: item.supersedes
          } }, receiptKind === "inspect_material" ? receiptKind : undefined);
      }
    }
    item.sentTo = cmd.agentId;
    item.sentAt ??= new Date().toISOString();
    item.agentId = cmd.agentId;
  }
  log.save(item);
  return { ticket: item.ticket, code: item.code, revision: item.revision, scope: item.scope, runId: item.runId, assignmentId: item.assignmentId, agentId: item.sentTo,
    recorded: cmd.action, dispatchWaitMs: dispatchWaitMs(item), deliveries: deliveryStatus(item), remaining: item.remaining };
}

function deliveryStatus(item: HostTicket) {
  return item.deliveryInputs?.map((entry, index) => {
    const error = entry.kind === "director_order" ? item.orderErrors?.[index] : item.deliveryErrors?.[index];
    const result = item.deliveryResults?.[index];
    return { kind: entry.kind, index, error, result,
      status: result ? "registered" : error ? "needs_attention" : entry.kind === "director_order" ? "ready_to_issue" : "pending" };
  });
}

function deliverySummary(item: HostTicket) {
  return deliveryStatus(item)?.map(({ result, ...entry }) => {
    if (!result) return { ...entry, result: undefined };
    const { readback: _readback, ...receipt } = result;
    return { ...entry, result: receipt };
  });
}

function expectedTargets(item: HostTicket) {
  const order = item.context as DirectorOrder | undefined;
  const expected = order?.expectedHandoff ?? (order?.visualTask?.kind === "arrange" ? order.visualTask.step
    : order?.visualTask?.kind === "produce" ? order.visualTask.method === "direct" ? "register_visual_work" : "start_visual_authoring" : undefined);
  if (!expected) return [];
  const targets: Array<Record<string, unknown>> = order?.draftUnits?.map(({ sceneId, unitId, startFrame, endFrame }) =>
    ({ sceneId, unitId, startFrame, endFrame })) ?? order?.handoffUnits ?? (order?.draftId ? [{ draftId: order.draftId }]
    : order?.visualTask?.kind === "produce" ? [{ manifestSha256: order.visualTask.manifestSha256 }]
    : item.scope.kind === "objects" ? item.scope.objectIds.map(sceneId => ({ sceneId })) : []);
  return targets.map(target => ({
    target, expected, indexes: (item.deliveryInputs ?? []).flatMap((input, index) => {
      const entry = item.deliveries?.[index] ?? ("data" in input ? input : undefined);
      const event = item.deliveryResults?.[index]?.readback as { action?: string; draft?: { sceneId: string; unitId: string } } | undefined;
      if (!entry && event) {
        if (order?.draftUnits) return event.action === expected && event.draft?.sceneId === target.sceneId
          && event.draft?.unitId === target.unitId ? [index] : [];
        return order?.draftId && input.kind === "handoff" ? [index] : [];
      }
      if (entry?.kind === "handoff") {
        const { data } = entry;
        if (order?.draftUnits) return data.action === expected && data.sceneId === target.sceneId && data.unitId === target.unitId ? [index] : [];
        return (order?.handoffUnits ? (data.draftId === target.draftId ||
          data.action === "review_comparison" && data.comparisonId === target.comparisonId) : order?.draftId)
          && (data.action === expected || data.action === "return_draft"
          || expected === "accept_draft" && data.action === "revise_comparison") ? [index] : [];
      }
      if (entry?.kind === "research" && entry.phase === expected && Array.isArray(entry.data.object_ids)
        && entry.data.object_ids.includes(target.sceneId)) return [index];
      if (entry?.kind !== "project_action" || entry.data.action !== expected) return [];
      const params = entry.data.params;
      return (expected === "save_plan" ? params?.scene_id === target.sceneId
        : expected === "prepare_handoff" ? Array.isArray(params?.selected_scene_ids) && params.selected_scene_ids.includes(target.sceneId) : true) ? [index] : [];
    })
  }));
}

function targetResults(item: HostTicket) {
  return expectedTargets(item).map(({ target, expected, indexes }) => {
    const index = indexes.find(candidate => item.deliveryResults?.[candidate])
      ?? indexes.find(candidate => !item.deliveryErrors?.[candidate]) ?? indexes.at(-1);
    const result = index === undefined ? undefined : item.deliveryResults?.[index];
    const error = index === undefined ? undefined : item.deliveryErrors?.[index];
    const event = result?.readback as { action?: string; outcome?: string; gap?: string; sourceMs?: number;
      projectFrame?: number; impact?: string; finding?: unknown; observation?: string } | undefined;
    const status = index === undefined ? item.reply ? "missing" : "in_progress" : error ? "registration_failed"
      : !result ? "pending_registration" : event?.action === "return_draft" ? "returned"
      : event?.action === "revise_comparison" ? "review_issue"
      : event?.outcome === "issue" ? "review_issue" : event?.outcome === "inconclusive" ? "review_inconclusive" : "fulfilled";
    return { target, expected, status, actual: event?.action ?? (result ? expected : undefined), ids: result?.objectIds, error,
      gap: event?.gap, sourceMs: event?.sourceMs, projectFrame: event?.projectFrame, impact: event?.impact,
      finding: event?.finding, observation: event?.observation, jobId: result?.jobId };
  });
}

function deriveAuthorWorkState(item: HostTicket, transferred: (target: NonNullable<DirectorOrder["draftUnits"]>[number] | NonNullable<DirectorOrder["handoffUnits"]>[number]) => boolean = () => false) {
  const deliveries = deliveryStatus(item) ?? [];
  const reconciliation = deliveries.some(entry => entry.status === "pending") ? "pending" as const
    : deliveries.some(entry => entry.status === "needs_attention") ? "failed" as const : "complete" as const;
  const order = item.context as DirectorOrder | undefined;
  const expected = order?.draftUnits ?? order?.handoffUnits;
  const parts = Object.entries(item.unitReturns ?? {});
  const lastResearch = (item.progress ?? []).filter(progress => progress.researchOutcome).at(-1)?.researchOutcome;
  // 作者已退出且明确停止研究时保留原票欠项，同时释放作者去做独立工作。
  const paused = item.completion && lastResearch && lastResearch.status !== "ready" ? "paused" as const : undefined;
  const result = { reconciliation, deliveries, parts: [] as typeof parts, reason: undefined as string | undefined,
    pendingUnits: [] as Array<{ sceneId: string; unitId: string; startFrame: number; endFrame: number }> };
  if (!expected) return { ...result, status: parts.length ? "unknown" as const : item.reply ? "released" as const
    : paused ?? (item.completion ? "unknown" as const : "active" as const), reason: parts.length ? "原票缺少可对应的批次范围"
      : paused ? "已保存原研究成果，等待导演决定" : item.completion && !item.reply ? "作者完成事件缺少正式回件" : undefined };
  if (!expected.length || new Set(expected.map(unit => unit.unitId)).size !== expected.length)
    return { ...result, status: "unknown" as const, reason: "原票缺少唯一的批次单元" };

  const targets = expectedTargets(item);
  const received = new Set<string>();
  const validParts = parts.filter(([key, part]) => {
    if (!Number.isInteger(part.start) || !Number.isInteger(part.end) || part.start < 0 || part.end > deliveries.length
      || part.end <= part.start || part.operationId && key !== digest([part.operationId])) return false;
    const indices = deliveries.slice(part.start, part.end).map(entry => entry.index);
    const valid = targets.some(({ target, indexes }) => target.sceneId === part.sceneId && target.unitId === part.unitId
      && indexes.some(index => indices.includes(index)));
    if (valid) received.add(part.unitId);
    return valid;
  });
  if (validParts.length !== parts.length)
    return { ...result, parts: validParts, status: "unknown" as const, reason: "部分回件无法对应原票单元" };
  const unavailable = (order as { inputs?: { units?: Array<{ draftId: string; error?: string }> } }).inputs?.units;
  const pendingUnits = expected.filter(unit => !received.has(unit.unitId) && !transferred(unit)
    && !("draftId" in unit && unavailable?.some(input => input.draftId === unit.draftId && input.error))
    && !targets.some(entry => entry.target.unitId === unit.unitId && entry.indexes.length))
    .map(({ sceneId, unitId, startFrame, endFrame }) => ({ sceneId, unitId, startFrame, endFrame }));
  // 整票正式回件的欠项由导演续办。仅有宿主完成事件时，原票仍接受作者补交。
  return { ...result, parts: validParts, pendingUnits, status: item.reply || !pendingUnits.length ? "released" as const : paused ?? ("active" as const) };
}

function unitNotification(item: HostTicket, part: NonNullable<HostTicket["unitReturns"]>[string]) {
  const entries = item.deliveryResults?.slice(part.start, part.end) ?? [];
  const delivery = entries.find(result => result?.readback && typeof result.readback === "object" && "action" in result.readback);
  const event = delivery?.readback as { operationId?: string; draft?: { id: string; path: string; sha256: string; materialTrial?: { path: string; sha256: string } }; draftId?: string } | undefined;
  return { sceneId: part.sceneId, unitId: part.unitId, unitReturnId: part.operationId, operationId: event?.operationId ?? part.operationId,
    revision: delivery?.revision ?? item.revision, draftId: event?.draft?.id ?? event?.draftId,
    files: event?.draft ? { manuscript: { path: event.draft.path, sha256: event.draft.sha256 }, materialTrial: event.draft.materialTrial } : undefined };
}

function completionNotification(item: HostTicket, projectId: string, runId: string, work: ReturnType<typeof deriveAuthorWorkState>) {
  const completion = item.completion;
  if (!completion) return;
  return { event: "production.agent.completed" as const, projectId, runId, ticket: item.ticket, assignmentId: item.assignmentId,
    agentId: item.sentTo, eventId: completion.eventId, completedAt: completion.completedAt,
    finalMessageReceived: !!completion.finalMessageReceivedAt, outcome: completion.outcome ?? "completed", reason: completion.reason,
    hasAuthorReturn: !!item.reply || !!Object.keys(item.unitReturns ?? {}).length, authorWorkStatus: work.status,
    pendingUnits: work.pendingUnits, awaitingReconciliation: work.reconciliation === "pending",
    relatedJobIds: [...new Set([...(item.watchedJobs ?? []), ...(item.deliveryResults ?? []).flatMap(result => result?.jobId ?? [])])] };
}
export type CompletionNotification = NonNullable<ReturnType<typeof completionNotification>>;

function recordCompletion(item: HostTicket, cmd: { eventId: string; agentId: string; finalMessageReceived: boolean; failureReason?: string }, observedAt = new Date().toISOString()) {
  if (item.sentTo !== cmd.agentId) throw new Error("完成事件不属于原票收件人");
  if (item.completion && item.completion.eventId !== cmd.eventId) throw new Error("原票已登记另一完成事件");
  const completion: NonNullable<HostTicket["completion"]> = item.completion ?? { eventId: cmd.eventId,
    completedAt: observedAt, ...(cmd.failureReason ? { outcome: "failed", reason: cmd.failureReason } : {}) };
  if (cmd.finalMessageReceived && !completion.finalMessageReceivedAt) {
    completion.finalMessageReceivedAt = new Date().toISOString();
    delete completion.notifiedAt;
  }
  item.completion = completion;
  const work = deriveAuthorWorkState(item);
  if (work.status === "released" && work.reconciliation !== "pending") completion.reconciledAt ??= new Date().toISOString();
  return { ticket: item.ticket, completion, awaitingAuthorReturn: work.status !== "released" };
}

const hookCompletionSchema = z.object({ projectId: textField, runId: textField, agentId: textField,
  observedAt: z.string().datetime(), ticket: textField.optional(), agentUuid: textField.optional(),
  nativeEventKey: z.string().regex(/^[a-f0-9]{64}$/u).optional(), agentTurnId: textField.optional(), rootSessionId: textField.optional(),
  failureReason: textField.optional() }).strict();

async function collectHookCompletions(task: Task, directory: string, call: Call) {
  const { projectId, runId } = task;
  if (!projectId || !runId) return;
  const inbox = completionEventsDirectory(task.workspace, projectId, runId);
  const names = (await readdir(inbox).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  })).filter(name => /^[a-f0-9-]+\.json$/u.test(name));
  const wake = await readProductionWake(task.workspace, projectId, runId, call.hostTurn?.session_id);
  if (!names.length && wake?.authorWake !== "native") return;
  const report = await call<SkillExecutionReport>("read_skill_execution_report", { project_id: projectId, run_id: runId });
  if (["completed", "abandoned"].includes(report.status)) return;
  const log = new HostDispatchLog(directory);
  try {
    const tickets = log.list(JSON.stringify([projectId, runId]));
    const owner = tickets.find(ticket => ticket.code === "DIRECTOR_START")?.dispatchOwner;
    const consumed: string[] = [];
    for (const name of names) {
      const file = join(inbox, name);
      const contents = await readFile(file, "utf8").catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!contents) continue;
      const event = hookCompletionSchema.parse(JSON.parse(contents));
      if (event.projectId !== projectId || event.runId !== runId || event.nativeEventKey
        && (!event.ticket || name !== `${event.nativeEventKey}.json`)) throw new Error("宿主完成事件与当前制作不符");
      // 精确票可等待迟到的 sent。历史无票号事件仅在能唯一定位已有送达时接回。
      const candidates = event.ticket ? tickets.filter(ticket => ticket.ticket === event.ticket)
        : tickets.filter(ticket => ticket.sentTo === event.agentId && ticket.sentAt && ticket.sentAt <= event.observedAt);
      const item = candidates.length === 1 ? candidates[0] : undefined;
      if (!item?.sentTo || item.createdAt && item.createdAt > event.observedAt
        || (item.sentTo !== event.agentId && item.sentTo !== event.agentUuid)) continue;
      if (!item.completion) {
        recordCompletion(item, { agentId: item.sentTo, failureReason: event.failureReason,
          eventId: event.agentTurnId ? `native:${event.nativeEventKey}` : `completed:${item.ticket}`, finalMessageReceived: false }, event.observedAt);
        log.save(item);
      }
      if (!item.completion!.nativeTurn && event.agentTurnId && event.agentUuid && event.rootSessionId
        && event.rootSessionId === owner?.sessionId) {
        item.completion!.nativeTurn = { sessionId: event.rootSessionId, childId: event.agentUuid, turnId: event.agentTurnId, at: event.observedAt };
        log.save(item);
      }
      consumed.push(file);
    }
    for (const item of tickets) {
      if (!item.completion?.nativeTurn || item.completion.finalMessageReceivedAt) continue;
      const evidence = await nativeFinalReachedRoot(item.completion.nativeTurn);
      if (evidence) {
        item.completion.finalMessageReceivedAt = evidence;
        delete item.completion.notifiedAt;
        log.save(item);
      }
    }
    log.commit();
    // 派工库先提交。重启后残余回执会命中同一票，已登记的完成事件保持原值。
    for (const file of consumed) await rm(file, { force: true });
  } finally { log.close(); }
}

function isWholeFilmVisualOrder(order: DirectorOrder | undefined) {
  const task = order?.visualTask;
  return order?.scope?.kind === "project" && (task?.kind === "produce" || task?.kind === "follow_work" && task.step === "inspect");
}

function notificationKey(item: HostTicket, directorAssignment: string) {
  return digest(["notify", item.ticket, directorAssignment, deliveryStatus(item), targetResults(item)]);
}

function previousDirectorNotice(notices: HostTicket[], source: HostTicket, directorAssignment: string, unitReturnId?: string) {
  const match = notices.filter(notice => {
    if (notice.code !== "AUTHOR_RETURN" || !notice.sentTo || notice.assignmentId === directorAssignment) return false;
    const context = notice.context as { sourceTicket?: string; unitReturn?: { unitReturnId?: string } };
    return context.sourceTicket === source.ticket && context.unitReturn?.unitReturnId === unitReturnId;
  });
  const decided = match.find(notice => notice.returnedBy === notice.sentTo
    && (notice.deliveries?.some(entry => entry.kind === "director_order" || entry.kind === "project_action") || !!notice.handling?.length));
  const notice = decided ?? match.at(-1);
  if (notice) return { notice, decided: !!decided };
}

function returnedJobNotice(tickets: HostTicket[], job: JobRecord, directorAgentId?: string) {
  if (!directorAgentId) return;
  return tickets.find(ticket => {
    if (ticket.code !== "DIRECTOR_RESUME" || ticket.sentTo !== directorAgentId) return false;
    const context = ticket.context as { jobId?: string; job?: { jobId?: string }; readback?: { status?: string } } | undefined;
    return (context?.jobId ?? context?.job?.jobId) === job.id && context?.readback?.status === job.status;
  });
}

type ContinuationWork = {
  key: string;
  step: "register_return" | "deliver_director" | "read_director" | "director_handover" | "deliver_order" | "read_job" | "report_completion"
    | "read_trial_preparation" | "read_trial_proof";
  ticket?: string;
  unitReturnId?: string;
  unitId?: string;
  sceneId?: string;
  jobId?: string;
  since?: string;
  agentId?: string;
  wakeable?: boolean;
  reason?: string;
};

function trialKey(ticket: string, job: JobRecord) {
  return `trial:${ticket}:${job.id}:${job.attempt}:${job.status}`;
}

function trialTarget(item: HostTicket, jobId: string) {
  const proof = item.trialProofs?.[jobId];
  const prepareJobId = proof ?? jobId;
  const preparation = item.trialPreparations?.[prepareJobId];
  const order = handoffOrder(item.context as DirectorOrder | undefined, preparation?.draftId);
  if (!preparation || !order?.draftId || order.expectedHandoff !== "submit_comparison") return;
  return { draftId: order.draftId, preparation, prepareJobId, proof: !!proof };
}

function trialReadbacks(items: HostTicket[], run: SkillExecutionReport, snapshot: ProjectSnapshot,
  readJob: (id: string) => JobRecord | undefined) {
  const drafts = new Map<string, Extract<NonNullable<SkillExecutionReport["unitHandoffs"]>[number], { action: "submit_draft" }>["draft"]>();
  const current = new Map<string, string>();
  for (const entry of run.unitHandoffs ?? []) {
    if (entry.action === "submit_draft") {
      drafts.set(entry.draft.id, entry.draft);
      current.set(JSON.stringify([entry.draft.sceneId, entry.draft.unitId]), entry.draft.id);
    }
    if (entry.action === "return_draft") drafts.delete(entry.draftId);
  }
  return items.flatMap(item => {
    if (item.responsibility !== "visual_design" || !item.sentTo || item.unavailableReason || item.replacedByReviewTicketId) return [];
    return [...Object.keys(item.trialPreparations ?? {}), ...Object.keys(item.trialProofs ?? {})].flatMap(jobId => {
      const target = trialTarget(item, jobId);
      const draft = target && drafts.get(target.draftId);
      if (!target || !draft || current.get(JSON.stringify([draft.sceneId, draft.unitId])) !== draft.id
        || !unitDraftMatchesSnapshot(draft, snapshot)) return [];
      const owner = resolveAssignmentOwnership(snapshot, run.assignments, "visual_design",
        { kind: "frames", startFrame: draft.startFrame, endFrame: draft.endFrame });
      if (owner.status !== "resolved" || owner.assignment.assignmentId !== item.assignmentId || owner.assignment.agentId !== item.sentTo) return [];
      const job = readJob(jobId);
      if (!job || job.projectId !== run.projectId || job.kind !== "motion_generation") return [];
      if (!target.proof && Object.values(item.trialProofs ?? {}).includes(jobId)) return [];
      const key = trialKey(item.ticket, job);
      const read = item.trialReadbacks?.[key];
      const comparison = item.trialComparisons?.[jobId];
      const used = comparison?.draftId === draft.id && comparison.previewHash === job.result?.previewHash
        || run.unitHandoffs?.some(event => event.action === "submit_comparison" && event.draftId === draft.id
          && event.trialSource?.ticket === item.ticket && event.trialSource.proofJobId === jobId
          && event.trialSource.previewHash === job.result?.previewHash);
      const alreadyReturned = item.reply || Object.values(item.unitReturns ?? {})
        .some(part => part.sceneId === draft.sceneId && part.unitId === draft.unitId);
      if (alreadyReturned && !read && !used) return [];
      const step = target.proof ? "read_trial_proof" as const : "read_trial_preparation" as const;
      return [{ key, ticket: item.ticket, agentId: item.sentTo!, draftId: draft.id, unitId: draft.unitId, sceneId: draft.sceneId,
        step, jobId, jobStatus: job.status, since: job.updatedAt, readAt: read?.readAt, used: !!used,
        wakeable: ["succeeded", "failed", "cancelled"].includes(job.status) && !item.trialReminders?.[key],
        reason: job.error ?? (job.status === "unknown" ? "作业结果待核" : undefined) }];
    });
  });
}

/** 巡查只读原票和任务事实。交件、通知及采用仍走正式派工入口。 */
export async function readContinuationWork(workspace: string, run: SkillExecutionReport,
  snapshot: ProjectSnapshot, view: SummaryView, readJob: (id: string) => JobRecord | undefined) {
  const directory = join(workspace, "production-dispatch");
  const pending: ContinuationWork[] = [];
  const receipts: Array<{ key: string; ticket?: string; agentId?: string; completionRecorded?: boolean;
    kind?: "director_delivery" | "director_read" | "previous_director" | "trial_read" | "trial_used";
    sourceTicket?: string; unitReturnId?: string; unitId?: string; sceneId?: string; sentAt?: string; readAt?: string;
    receivedAt?: string; sourceAgentId?: string; directorThreadId?: string; directorTurnId?: string;
    draftIds?: string[]; handledAt?: string; nextTickets?: Array<{ ticket: string; sentAt?: string; readAt?: string }>; jobId?: string }> = [];
  const result = { projectId: run.projectId, runId: run.id, revision: view.revision, runState: run.status,
    hostWait: "other" as HostWait, pending, receipts };
  if (["completed", "abandoned"].includes(run.status)) return result;
  const log = await stat(join(directory, "host-dispatch.sqlite")).then(() => new HostDispatchLog(directory, true),
    error => { if (error.code !== "ENOENT") throw error; });
  let tickets: HostTicket[];
  try { tickets = log?.list(JSON.stringify([run.projectId, run.id])) ?? []; }
  finally { log?.close(); }
  const managed = tickets.filter(item => !item.replacedByReviewTicketId);
  const ownerSessionId = tickets.find(item => item.code === "DIRECTOR_START")?.dispatchOwner?.sessionId;
  const byKey = new Map(tickets.map(item => [item.key, item]));
  const director = projectDirector(snapshot, run);
  const sentToDirector = (item?: HostTicket) => item?.sentTo && item.sentTo === director?.agentId;
  const jobs = new Set((run.watchedJobs ?? []).map(job => job.jobId));
  const resumeTickets = managed.filter(item => item.code === "DIRECTOR_RESUME" && sentToDirector(item));
  for (const result of trialReadbacks(managed, run, snapshot, readJob)) {
    if (result.used || result.readAt) receipts.push({ ...result, kind: result.used ? "trial_used" : "trial_read" });
    else pending.push(result);
  }
  for (const item of managed) {
    for (const entry of item.deliveryResults ?? []) if (entry?.jobId) jobs.add(entry.jobId);
    if (item.completion) {
      const key = `completion:${item.ticket}`;
      receipts.push({ key, ticket: item.ticket, completionRecorded: true });
      const reported = resumeTickets.find(ticket => {
        const context = ticket.context as { ticket?: string; eventId?: string } | undefined;
        return context?.ticket === item.ticket && context?.eventId === item.completion?.eventId;
      });
      const work = deriveAuthorWorkState(item);
      const pausedForDecision = work.status === "paused" && item.progress?.some(progress => progress.researchOutcome && progress.needsDecision);
      if (item.responsibility !== "director" && !item.unavailableReason && !pausedForDecision && !reported
        && (work.status !== "released" || item.completion.outcome === "failed")) {
        pending.push({ key, ticket: item.ticket, step: "report_completion", since: item.completion.completedAt });
      }
    }
    if (!item.sentTo || (!item.reply && !item.unitReturns)) continue;
    const work = deriveAuthorWorkState(item);
    if (item.responsibility === "director") {
      if (work.reconciliation === "pending")
        pending.push({ key: `return:${item.ticket}`, ticket: item.ticket, step: "register_return" });
      for (const [index, entry] of (item.deliveries ?? []).entries()) {
        if (entry.kind !== "director_order" || item.orderErrors?.[index]) continue;
        const order = byKey.get(digest([item.ticket, index]));
        if (!order)
          pending.push({ key: `order:${item.ticket}:${index}`, ticket: item.ticket, step: "deliver_order" });
      }
      continue;
    }
    if (!director) continue;
    const recordReturn = (key: string, notification: HostTicket | undefined, needsRegistration: boolean,
      unit?: { unitReturnId: string; unitId: string; sceneId: string }, since?: string) => {
      if (notification && sentToDirector(notification)) {
        const read = notification.sourceRead;
        const handled = notification.returnedBy === notification.sentTo && !!notification.reply
          && (notification.deliveries?.some(entry => entry.kind === "director_order" || entry.kind === "project_action") || !!notification.handling?.length);
        const nextTickets = handled ? (notification.deliveries ?? []).flatMap((entry, index) => {
          if (entry.kind !== "director_order") return [];
          const order = byKey.get(digest([notification.ticket, index]));
          return [{ ticket: order?.ticket ?? "", sentAt: order?.sentAt, readAt: order?.sourceRead?.readAt }];
        }) : undefined;
        receipts.push({ key, ticket: notification.ticket, kind: read ? "director_read" : "director_delivery",
          agentId: notification.sentTo, sourceTicket: item.ticket, ...unit, receivedAt: since, sourceAgentId: item.sentTo,
          sentAt: notification.sentAt, readAt: read?.readAt, directorThreadId: read?.childId, directorTurnId: read?.turnId,
          draftIds: read?.draftIds, handledAt: handled ? notification.returnedAt : undefined, nextTickets });
        if (!read && unit && (notification.context as { unitReturn?: { files?: { manuscript?: unknown } } }).unitReturn?.files?.manuscript)
          pending.push({ key: `read:${notification.ticket}`, ticket: notification.ticket, step: "read_director",
          agentId: notification.sentTo, ...unit, since: notification.sentAt, wakeable: false });
      }
      else {
        const previous = previousDirectorNotice(tickets, item, director.assignmentId, unit?.unitReturnId);
        if (previous?.decided) receipts.push({ key, ticket: previous.notice.ticket, kind: "previous_director", agentId: previous.notice.sentTo,
          sourceTicket: item.ticket, ...unit, sentAt: previous.notice.sentAt, readAt: previous.notice.sourceRead?.readAt });
        else pending.push({ key, ticket: item.ticket, step: needsRegistration ? "register_return" : previous ? "director_handover" : "deliver_director",
          wakeable: needsRegistration || !previous, ...unit, since });
      }
    };
    for (const [key, part] of work.parts) {
      recordReturn(`return:${item.ticket}:${key}`, byKey.get(unitNotificationKey(item.ticket, director.assignmentId, key)),
        work.deliveries.slice(part.start, part.end).some(entry => entry.status === "pending"),
        { unitReturnId: part.operationId ?? key, unitId: part.unitId, sceneId: part.sceneId }, part.receivedAt);
    }
    if (item.reply) recordReturn(`return:${item.ticket}`, byKey.get(notificationKey(item, director.assignmentId)),
      work.reconciliation === "pending");
  }
  for (const item of managed) {
    if (["DIRECTOR_START", "DIRECTOR_ORDER", "AUTHOR_RETURN", "DIRECTOR_RESUME"].includes(item.code)
      && !item.sentTo && !item.unavailableReason) {
      const wait = item.dispatchAttempt;
      const awaitingProof = wait?.state === "claimed" || wait?.state === "unknown";
      const waitingCapacity = wait?.state === "capacity" && Date.now() < Date.parse(wait.at) + 30_000;
      pending.push({ key: `dispatch:${item.ticket}`, ticket: item.ticket, step: "deliver_order", since: item.createdAt,
        wakeable: !awaitingProof && !waitingCapacity,
        reason: awaitingProof ? "上次投递结果待核" : waitingCapacity ? "宿主名额暂满" : undefined });
    }
  }
  for (const id of jobs) {
    const job = readJob(id);
    if (job?.projectId !== run.projectId || ["queued", "running", "pending"].includes(job.status)) continue;
    const receipt = returnedJobNotice(resumeTickets, job, director?.agentId);
    const key = `job:${id}:${job.status}`;
    if (receipt) receipts.push({ key, ticket: receipt.ticket, agentId: receipt.sentTo });
    else pending.push({ key, jobId: id, step: "read_job", since: job.updatedAt });
  }
  const task = { workspace, projectId: run.projectId, runId: run.id };
  const wake = await readProductionWake(workspace, run.projectId, run.id, ownerSessionId);
  const { hostWait, progressDispatches } = productionQueue(tickets, run, snapshot, view, readJob, Date.now(), wake, task);
  for (const progress of progressDispatches) pending.push({ key: `progress:${progress.progressId}:${progress.agentId}`,
    step: "deliver_order", agentId: progress.agentId });
  return { ...result, hostWait, ownerSessionId };
}

function unitNotificationKey(ticket: string, assignment: string, unitKey: string) {
  return digest(["notify-unit", ticket, assignment, unitKey]);
}

function deliveryJobRequired(delivery: NonNullable<HostTicket["deliveries"]>[number] | undefined) {
  return delivery?.kind === "project_action" ? delivery.data.jobRequired ?? true : true;
}

function localDeliveryScope(delivery: NonNullable<HostTicket["deliveries"]>[number] | undefined) {
  if (delivery?.kind !== "project_action") return undefined;
  const { action, params } = delivery.data;
  const ids = action === "save_plan" ? [params?.scene_id] : action === "prepare_handoff" ? params?.selected_scene_ids : undefined;
  if (!Array.isArray(ids) || !ids.length || !ids.every(id => typeof id === "string" && id.length)) return undefined;
  return { kind: "objects" as const, objectIds: ids as string[] };
}

async function submitPendingDeliveries(item: HostTicket, log: HostDispatchLog, projectId: string, call: Call, projectRoot: string) {
  for (const { indexes } of expectedTargets(item)) {
    const pending = indexes.filter(index => !item.deliveryErrors?.[index]);
    if (pending.length > 1) for (const index of pending)
      if (!item.deliveryResults?.[index])
      (item.deliveryErrors ??= {})[index] ??= `同一目标提交了互斥交件：${indexes.join("、")}`;
  }
  // 先解析整批原件，逐项记录结构错误，再提交通过预检的交件。
  for (const [index, input] of (item.deliveryInputs ?? []).entries()) {
    if (item.deliveryResults?.[index] || item.deliveryErrors?.[index]) continue;
    try {
      (item.deliveries ??= [])[index] ??= await readAuthorDelivery(input);
      await productionPhase("delivery.preflight", () => preflightDelivery(item, index, projectId, call.validateInput, projectRoot));
    }
    catch (error) { (item.deliveryErrors ??= {})[index] = error instanceof Error ? error.message : String(error); }
  }
  log.save(item);
  await productionPhase("host_dispatch.checkpoint", () => log.checkpoint());
  for (const [index, input] of (item.deliveryInputs ?? []).entries()) {
    if (item.deliveryResults?.[index] || input.kind === "director_order") continue;
    try {
      if (input.kind === "handoff") {
        const recovered = await recoverUnitDelivery(call, projectId, item, index);
        if (recovered) {
          (item.deliveryResults ??= [])[index] = recovered;
          if (item.deliveryErrors) delete item.deliveryErrors[index];
          log.save(item);
          await productionPhase("host_dispatch.checkpoint", () => log.checkpoint());
          continue;
        }
      }
      if (item.deliveryErrors?.[index]) continue;
      const delivery = item.deliveries?.[index];
      const scope = localDeliveryScope(delivery);
      let effectiveRevision = item.deliveryBaseRevisions?.[index] ?? item.revision;
      if (scope && delivery?.kind === "project_action" && delivery.data.revision === undefined && item.deliveryBaseRevisions?.[index] === undefined) {
        const earlier = (item.deliveryResults ?? []).slice(0, index);
        const candidate = Math.max(item.revision, ...earlier.flatMap((result, entryIndex) =>
          result?.revision && !result.jobId && localDeliveryScope(item.deliveries?.[entryIndex]) ? [result.revision] : []));
        if (candidate > item.revision) {
          const target = { project_id: projectId };
          const latest = await call<InspectionSnapshot>("read_project", target);
          const history = await call<Array<Pick<RevisionRecord, "number" | "impact">>>("list_revisions", target);
          const changes = history.filter(entry => entry.number > item.revision && entry.number <= candidate);
          // 每个跨过的版本都须有本票的局部写入回执，并可从历史核对影响。
          const safe = latest.revision.number === candidate && changes.length === candidate - item.revision && changes.every(entry => {
            const writer = earlier.findIndex((result, writerIndex) => result?.revision === entry.number && !result.jobId
              && item.deliveries?.[writerIndex]?.kind === "project_action"
              && item.deliveries[writerIndex].data.action === "save_plan");
            const previousScope = localDeliveryScope(item.deliveries?.[writer]);
            const impact = entry.impact;
            if (!previousScope || !impact || impact.conflicts.length
              || assignmentScopesOverlap(latest.snapshot, previousScope, scope)) return false;
            const ids = [...impact.changed, ...impact.moved, ...impact.stale];
            const inputs = (item.context as DirectorOrder | undefined)?.inputRefs ?? [];
            return ids.every(id => !inputs.includes(id) && assignmentCoversScope(latest.snapshot, previousScope, { kind: "objects", objectIds: [id] })
              && !assignmentCoversScope(latest.snapshot, scope, { kind: "objects", objectIds: [id] })
              && !assignmentScopesOverlap(latest.snapshot, scope, { kind: "objects", objectIds: [id] }))
              && impact.dirtyRanges.every(range => !assignmentScopesOverlap(latest.snapshot, scope, { kind: "frames", ...range }));
          });
          if (!safe) throw new Error(`原票 R${item.revision} 到 R${latest.revision.number} 存在相交或未确认的改动，请主导演核对后续派。`);
          effectiveRevision = candidate;
        }
      }
      if (scope && item.deliveryBaseRevisions?.[index] === undefined) {
        (item.deliveryBaseRevisions ??= {})[index] = effectiveRevision;
        log.save(item);
        await productionPhase("host_dispatch.checkpoint", () => log.checkpoint());
      }
      (item.deliveryResults ??= [])[index] = await productionPhase("delivery.register", () => submitAuthorDelivery(call, projectId, item, index, effectiveRevision));
      if (item.deliveryErrors) delete item.deliveryErrors[index];
    } catch (error) {
      if (error instanceof ProductionConnectionError || error instanceof HostDispatchConflict) throw error;
      if (error instanceof Error && Reflect.get(error, "code") === "PRODUCTION_AUDIT_CONFLICT") continue;
      (item.deliveryErrors ??= {})[index] = error instanceof Error ? error.message : String(error);
    }
    log.save(item);
    await productionPhase("host_dispatch.checkpoint", () => log.checkpoint());
  }
}

function dispatchWaitMs(item: HostTicket) {
  return item.createdAt && item.sentAt ? Date.parse(item.sentAt) - Date.parse(item.createdAt) : undefined;
}

function dispatchQueue(items: HostTicket[], send: (item: HostTicket) => DispatchTicket, now: number,
  director: ReturnType<typeof projectDirector>) {
  const deferred: Array<{ ticket: string; reason: string; blockingTicket?: string; retryAt?: number }> = [];
  const occupied = new Map(items.filter(item => item.sentTo && !item.unavailableReason
    && !["paused", "released"].includes(deriveAuthorWorkState(item).status)).map(item => [item.sentTo!, item.ticket]));
  const releasedAt = Math.max(0, ...items.map(item => Date.parse(item.completion?.completedAt ?? "") || 0));
  const lastCapacity = Math.max(0, ...items.filter(item => !item.sentTo && item.dispatchAttempt?.state === "capacity")
    .map(item => Date.parse(item.dispatchAttempt!.at)));
  const retryAt = lastCapacity >= releasedAt ? lastCapacity + 30_000 : 0;
  const ordered = items.filter(item => !item.sentTo && !item.unavailableReason
    && (item.code !== "AUTHOR_RETURN" && item.code !== "DIRECTOR_RESUME" || item.assignmentId === director?.assignmentId));
  // 只移动导演明确点名的两张票。同一作者会在本次批次中最多占一个位置。
  for (const item of [...ordered].reverse()) {
    const before = (item.context as DirectorOrder | undefined)?.dispatchBefore;
    const position = before ? ordered.findIndex(row => row.ticket === before.ticket) : -1;
    const at = ordered.indexOf(item);
    if (position >= 0 && position < at) ordered.splice(position, 0, ...ordered.splice(at, 1));
  }
  const dispatches = ordered.flatMap(item => {
    const envelope = send(item);
    if (envelope.hostAction === "confirm_delivery") return [envelope];
    const agentId = envelope.agentId;
    const blockingTicket = agentId && occupied.get(agentId);
    if (blockingTicket) deferred.push({ ticket: item.ticket, blockingTicket, reason: "同一作者仍有在办委托或待核投递" });
    else if (["claimed", "unknown"].includes(item.dispatchAttempt?.state ?? "")) {
      deferred.push({ ticket: item.ticket, reason: "上次投递结果待核" });
      if (agentId) occupied.set(agentId, item.ticket);
    } else if (now < retryAt) deferred.push({ ticket: item.ticket, retryAt, reason: "宿主名额暂满" });
    else {
      if (agentId) occupied.set(agentId, item.ticket);
      return [envelope];
    }
    return [];
  });
  dispatches.sort((a, b) => Number(b.hostAction === "confirm_delivery") - Number(a.hostAction === "confirm_delivery"));
  return { dispatches, dispatchNext: dispatches[0] ?? null, deferred };
}

// 首派名称稳定，用来将宿主的 Started 活动和派工尝试对应。
const taskNameFor = (item: HostTicket) => `${item.responsibility}_${(item.assignmentId ?? item.key).replace(/^author-/u, "").slice(0, 12)}`;

function envelope(item: HostTicket, projectId: string, productionRunId: string,
  task: Pick<Task, "workspace" | "runtimeOrigin">, installedPluginRoot?: string, authorWake?: AuthorWake) {
  const trial = (item.context as DirectorOrder | undefined)?.expectedHandoff === "submit_comparison";
  const unitReturnId = item.code === "AUTHOR_RETURN"
    ? (item.context as { unitReturn?: { unitReturnId?: string } }).unitReturn?.unitReturnId : undefined;
  const sourceTask = { workspace: task.workspace, runtimeOrigin: task.runtimeOrigin, projectId, runId: productionRunId };
  const agentId = item.sentTo ?? item.agentId ?? item.returnedBy;
  // 首派名称取自持久分派。宿主在启动成功、尚未登记时中断，也能在原聊天找到同一个子代理。
  const taskName = taskNameFor(item);
  const hostAction = !item.sentTo && item.returnedBy ? "confirm_delivery" as const
    : agentId ? "followup_task" as const : "spawn_agent" as const;
  const entry = installedPluginRoot
    ? `使用当前安装版 coordinate_production(read)。若回执提示未关联作者回合，在本人 Node REPL 中从 ${JSON.stringify(join(installedPluginRoot, "scripts", "production-ticket.mjs"))} 调用 readProductionTicket(task, ticket, nodeRepl.requestMeta, options) 重新领同票。`
    : "在本人 Node REPL 中用仓库 scripts/production-host.mjs 的 readProductionTicket(task, ticket, nodeRepl.requestMeta, options) 领票。后续工具调用沿用 withSourceMcp。";
  const skillLocation = installedPluginRoot ? join(installedPluginRoot, "skills") : ".agents/skills";
  return { ticket: item.ticket, projectId, productionRunId, runId: item.runId, assignmentId: item.assignmentId,
    responsibility: item.responsibility, taskName, agentId, hostAction, sent: !!item.sentTo, unavailableReason: item.unavailableReason,
    completion: item.completion, authorWake,
    revisionCheck: (item.context as { revisionCheck?: OrderRevisionCheck } | undefined)?.revisionCheck,
    scope: item.scope, inputRevision: item.revision,
    dispatchWaitMs: dispatchWaitMs(item),
    message: `制作票 ${item.ticket}。你是发起制作聊天中的独立子代理。首次接件及每次续派由本人领取原票。${entry} options 传票中 read 的 view 和单元参数。调用 coordinate_production 对应参数 ${JSON.stringify({task: sourceTask, command: {action:"read", ticket: item.ticket, unitReturnId, ...(trial ? { view: "original_only" } : {})}})}。打开 ${skillLocation} 内票列技能及 production-coordinator/references/source-dispatch.md，按票核对正式输入和范围，按本人实际观察办理。导演交件通知返回原稿时核对正文、稿号和版本。${authorWake === "native" ? "按 source-dispatch 的原生阶段提醒办理，使用原生 send_message 通知直属父聊天 /root。" : ""}校样回件按原票和实际作业号调用 read_trial_result。正式交件用 post_production_author_return，agentId 取本票已确认的 sentTo。父 Run 为 ${productionRunId}，交件 Run 为 ${item.runId}。` };
}
export type DispatchTicket = ReturnType<typeof envelope>;


function authorProgressView(managed: HostTicket[], active: ReturnType<typeof activeProductionAssignments>,
  director: ReturnType<typeof projectDirector>, readAssignment: (key: string) => string | undefined) {
  const entries = progressEntries(managed);
  const decided = new Set(managed.filter(ticket => ticket.sentTo === ticket.returnedBy && ticket.reply && ticket.responsibility === "director")
    .flatMap(ticket => ticket.decidedProgressIds ?? []));
  const sharedWith = (item: HostTicket) => {
    const sharing = item.context as { sourceTicket?: string; shareWithAssignmentIds?: string[]; shareWithOrderIndexes?: number[] } | undefined;
    return [...(sharing?.shareWithAssignmentIds ?? []), ...(sharing?.shareWithOrderIndexes ?? []).map(index => {
      const key = digest([sharing?.sourceTicket, index]);
      return readAssignment(key);
    })];
  };
  const recipients = (item: HostTicket, progress: AuthorProgress) => {
    const parent = entries.find(entry => entry.progress.id === progress.replyToProgressId)?.item;
    const assignments = new Set([...sharedWith(item), ...(parent ? [...sharedWith(parent), parent.assignmentId] : []), director?.assignmentId]);
    const authors = active.filter(author => assignments.has(author.assignmentId)).map(author => author.agentId);
    return [...new Set(authors)].filter(agentId => agentId !== item.sentTo);
  };
  const describe = ({ item, progress }: (typeof entries)[number]) => {
    const { sentTo, ...record } = progress;
    return { ...record, ticket: item.ticket, assignmentId: item.assignmentId, agentId: item.sentTo, scope: item.scope,
      notified: sentTo ?? [], decisionPending: !!record.needsDecision && !decided.has(record.id) };
  };
  return { entries, recipients, describe };
}

const jobInProgress = (status: string) => ["pending", "queued", "running"].includes(status);
const isManagedTicket = (item: HostTicket) => !item.replacedByReviewTicketId
  && ["DIRECTOR_START", "DIRECTOR_ORDER", "AUTHOR_RETURN", "DIRECTOR_RESUME"].includes(item.code);

export type HostWait = "work" | "native_authors" | "jobs" | "mixed" | "other";
type AuthorWake = "native" | "external" | "in_turn";
type ProductionWake = { authorWake: AuthorWake; stageSignal?: boolean; nativeWakeReady?: boolean; sessionId: string };

const stageWake = (wake?: ProductionWake): AuthorWake | undefined =>
  wake?.authorWake === "native" && !wake.stageSignal ? "in_turn" : wake?.authorWake;

async function readProductionWake(workspace: string, projectId: string, runId: string, sessionId?: string) {
  const eventDirectory = completionEventsDirectory(workspace, projectId, runId);
  const hostState = z.object({ projectId: textField, runId: textField, generation: textField, sessionId: textField,
    dataRoot: textField, authorWake: z.enum(["native", "external", "in_turn"]), stageSignal: z.boolean().optional(),
    nativeWakeReady: z.boolean().optional() });
  const read = async (file: string) => {
    try { return hostState.parse(JSON.parse(await readFile(file, "utf8"))); }
    catch { return undefined; }
  };
  const host = await read(join(eventDirectory, "host", "status.json"));
  if (!host || host.projectId !== projectId || host.runId !== runId || !isAbsolute(host.dataRoot)
    || sessionId && sessionId !== host.sessionId) return;
  const key = createHash("sha256").update(host.sessionId).digest("hex");
  const binding = await read(join(host.dataRoot, "production-continuation", `${key}.json`));
  if (!binding || !isDeepStrictEqual(binding, host)) return;
  return host;
}

function productionQueue(tickets: HostTicket[], run: SkillExecutionReport, assignmentState: ProjectSnapshot, view: SummaryView,
  readJob: (id: string) => JobRecord | undefined, now: number, wake: ProductionWake | undefined,
  task: Pick<Task, "workspace" | "runtimeOrigin">, installedPluginRoot?: string) {
  const managed = tickets.filter(isManagedTicket);
  const send = (item: HostTicket) => envelope(item, run.projectId, run.id, task, installedPluginRoot, stageWake(wake));
  const director = projectDirector(assignmentState, run);
  const active = activeProductionAssignments(assignmentState, run.assignments);
  const { entries, recipients, describe } = authorProgressView(managed, active, director,
    key => tickets.find(ticket => ticket.key === key)?.assignmentId);
  const draftGaps = (view: SummaryView) => view.sceneHandoffs.flatMap(scene => {
    if (!view.actions.some(action => action.sceneId === scene.sceneId && action.hasAvailableAssets)) return [];
    const underway = managed.flatMap(ticket => {
      const order = ticket.context as DirectorOrder | undefined;
      return !ticket.reply && !ticket.unavailableReason && order?.expectedHandoff === "submit_draft"
        ? order.draftUnits?.filter(unit => unit.sceneId === scene.sceneId) ?? [] : [];
    });
    return scene.missingDraftRanges.flatMap(range => missingReviewRanges(underway, range.startFrame, range.endFrame)
      .map(gap => ({ sceneId: scene.sceneId, ...gap })));
  });
  const waitingJobs = new Set(view.waiting.filter(job => ["pending", "queued", "running"].includes(job.status)).map(job => job.jobId));
  const knownKeys = new Set(tickets.map(item => item.key));
  const directorHandover: Array<{ sourceTicket: string; unitReturnId?: string; previousNotice: string; previousAgent?: string }> = [];
  const handedOver = (item: HostTicket, unitReturnId?: string) => {
    if (!director) return false;
    const previous = previousDirectorNotice(tickets, item, director.assignmentId, unitReturnId);
    if (!previous) return false;
    if (!previous.decided) directorHandover.push({ sourceTicket: item.ticket, unitReturnId, previousNotice: previous.notice.ticket,
      previousAgent: previous.notice.sentTo });
    return true;
  };
  const work = managed.map(item => ({ item, state: deriveAuthorWorkState(item, unit => {
    if (!item.responsibility || !run.assignments.some(entry => entry.supersedesAssignmentId)) return false;
    const owner = resolveAssignmentOwnership(assignmentState, run.assignments, item.responsibility,
      { kind: "frames", startFrame: unit.startFrame, endFrame: unit.endFrame });
    if (owner.status !== "resolved" || owner.assignment.agentId === item.sentTo) return false;
    let replaced = owner.assignment.supersedesAssignmentId;
    while (replaced) {
      if (replaced === item.assignmentId) return true;
      replaced = run.assignments.find(assignment => assignment.assignmentId === replaced)?.supersedesAssignmentId;
    }
    return false;
  }) }));
  const queue = dispatchQueue(managed, send, now, director);
  const authorReadbacks = trialReadbacks(managed, run, assignmentState, readJob);
  const summary = { ...view, ...queue, ...(installedPluginRoot ? { hostEntry: join(installedPluginRoot, "scripts", "production-ticket.mjs") } : {}),
    draftGaps: draftGaps(view), projectId: run.projectId, runId: run.id, runStatus: run.status, finalRevision: run.finalRevision,
    deliveryArtifactId: run.deliveryArtifactId, director, assignments: active,
    authorReadbacks: authorReadbacks.filter(entry => !entry.readAt && !entry.used && !jobInProgress(entry.jobStatus)),
    // 摘要仅保留变化索引；原话与附件仍从原票 read 获取。
    progress: entries.map(entry => {
      const { body: _body, refs: _refs, ...summary } = describe(entry);
      return summary;
    }),
    progressDispatches: entries.flatMap(entry => recipients(entry.item, entry.progress)
      .filter(agentId => !entry.progress.sentTo?.includes(agentId)).map(agentId => ({
        progressId: entry.progress.id, agentId, needsDecision: agentId === director?.agentId && describe(entry).decisionPending,
        message: entry.item.responsibility === "creative_research" && active.some(owner =>
          owner.agentId === agentId && owner.responsibilities.includes("visual_design"))
          ? `创意进展 ${entry.progress.id}（原票 ${entry.item.ticket}）。本人先观察原片，再读对应冻结稿。`
          : `制作阶段进展 ${entry.progress.id}（原票 ${entry.item.ticket}）。请从当前制作票的 sharedProgress 查阅共享原件或回复。`
      }))),
    outstanding: work.filter(({ item, state }) => item.sentTo && !item.unavailableReason && state.status !== "released")
      .map(({ item, state }) => ({ ...send(item), authorWork: { status: state.status, reason: state.reason, pendingUnits: state.pendingUnits } })),
    unavailable: managed.filter(item => item.unavailableReason).map(send),
    pendingCompletionNotifications: ["completed", "abandoned"].includes(run.status) ? [] :
      work.flatMap(({ item, state }) => {
        const event = !item.completion?.notifiedAt && completionNotification(item, run.projectId, run.id, state);
        return event ? [{ ...event, waitingJobIds: event.relatedJobIds.filter(id => waitingJobs.has(id)) }] : [];
      }),
    incompleteAuthorReturns: work.flatMap(({ item, state }) => item.responsibility !== "director" && !item.unavailableReason
      && (state.status !== "released" || item.completion?.outcome === "failed")
      && (state.status !== "paused" || !item.progress?.some(progress => progress.researchOutcome && progress.needsDecision))
      ? completionNotification(item, run.projectId, run.id, state) ?? [] : []),
    pendingReconciliations: work.filter(({ item, state }) => item.sentTo && (item.reply || item.unitReturns) && state.reconciliation === "pending").map(({ item }) => item.ticket),
    pendingUnitNotifications: director ? work.flatMap(({ item, state }) => state.parts.flatMap(([id, part]) => {
      const entries = state.deliveries.slice(part.start, part.end);
      const key = unitNotificationKey(item.ticket, director.assignmentId, id);
      return entries.length && entries.every(entry => entry.status !== "pending") && !knownKeys.has(key)
        && !handedOver(item, part.operationId ?? id)
        ? [{ sourceTicket: item.ticket, ...unitNotification(item, part), unitReturnId: part.operationId ?? id }] : [];
    })) : [],
    pendingNotifications: managed.filter(item => director && item.sentTo && item.reply && item.responsibility !== "director"
      && !deliveryStatus(item)?.some(d => d.status === "pending")
      && !tickets.some(t => t.key === notificationKey(item, director.assignmentId)) && !handedOver(item)).map(item => item.ticket),
    directorHandover,
    directorResults: managed.filter(item => item.sentTo && item.reply && item.responsibility === "director")
      .flatMap(item => (deliverySummary(item) ?? []).filter(d => d.status === "registered" || d.status === "needs_attention")
        .map(result => ({ ticket: item.ticket, result }))),
    jobReceipts: managed.flatMap(item => (item.deliveryResults ?? []).flatMap((result, index) =>
      result?.jobId ? [{ jobId: result.jobId, ticket: item.ticket, scope: item.scope,
        required: deliveryJobRequired(item.deliveries?.[index]), watched: item.watchedJobs?.includes(result.jobId) ?? false }] : [])),
    stageSequences: managed.filter(item => item.code === "DIRECTOR_RESUME" && item.sentTo)
      .reduce<Record<string, number>>((sequences, item) => {
        const result = item.context as { jobId?: string; stageSequence?: number } | undefined;
        if (result?.jobId && typeof result.stageSequence === "number")
          sequences[result.jobId] = Math.max(sequences[result.jobId] ?? 0, result.stageSequence);
        return sequences;
      }, {}),
    pendingOrders: managed.filter(item => director && item.sentTo && item.assignmentId === director.assignmentId)
      .flatMap(item => (item.deliveries ?? []).flatMap((entry, index) => entry?.kind === "director_order"
        && !item.orderErrors?.[index] && !knownKeys.has(digest([item.ticket, index]))
        ? [{ sourceTicket: item.ticket, deliveryIndex: index }] : [])),
    returns: tickets.filter(item => item.reply || item.unitReturns).map(item => ({ ticket: item.ticket, responsibility: item.responsibility,
      inputRevision: item.revision, scope: item.scope, dispatchWaitMs: dispatchWaitMs(item),
      returnedBy: item.returnedBy, completion: item.completion, deliveries: deliverySummary(item),
      targetResults: targetResults(item) })) };
  // 已结束、待核和待决的票不能当作仍在工作的作者。
  const owner = tickets.find(item => item.code === "DIRECTOR_START")?.dispatchOwner;
  const outstanding = work.filter(({ item, state }) => item.sentTo && !item.unavailableReason && state.status !== "released");
  const live = outstanding.filter(({ item, state }) => state.status === "active" && !item.completion);
  const jobIds = new Set([...waitingJobs, ...summary.jobReceipts.map(job => job.jobId),
    ...authorReadbacks.filter(item => !item.readAt && !item.used).map(item => item.jobId)]);
  const hasJobs = [...jobIds].some(id => waitingJobs.has(id) || jobInProgress(readJob(id)?.status ?? ""));
  const terminalJobs = [...new Set([...summary.jobReceipts.map(job => job.jobId), ...(run.watchedJobs ?? []).map(job => job.jobId)])]
    .flatMap(id => readJob(id) ?? []).some(job => job.projectId === run.projectId && !jobInProgress(job.status)
      && !returnedJobNotice(managed, job, director?.agentId));
  const actionable = summary.dispatchNext || summary.progressDispatches.length || summary.pendingReconciliations.length
    || summary.pendingUnitNotifications.length || summary.pendingNotifications.length || summary.pendingOrders.length
    || summary.directorHandover.length || summary.pendingCompletionNotifications.some(event => !event.waitingJobIds.length)
    || summary.authorReadbacks.some(item => item.wakeable) || terminalJobs
    || view.actions.some(action => ["COLLECT_JOB", "RECONCILE_JOB", "RECONCILE_PRODUCTION_JOB", "COMPLETE_RUN"].includes(action.code));
  const nativeOnly = wake?.authorWake === "native" && wake.nativeWakeReady !== false && !!owner && owner.sessionId === wake.sessionId
    && live.length > 0 && outstanding.length === live.length && !summary.deferred.length
    && !summary.unavailable.some(item => item.responsibility === "director" && item.assignmentId === director?.assignmentId)
    && !summary.blocked.length && !summary.progress.some(progress => progress.decisionPending)
    && !summary.waiting.some(job => !jobInProgress(job.status))
    && [...jobIds].every(id => waitingJobs.has(id) || !!readJob(id))
    && live.every(({ item }) => item.dispatchAttempt?.sessionId === owner.sessionId
      && item.dispatchAttempt.generation === owner.generation
      && (wake.stageSignal || ["narration", "review"].includes(item.responsibility ?? "")));
  const hostWait: HostWait = ["completed", "abandoned"].includes(run.status) ? "other" : actionable ? "work"
    : hasJobs ? live.length ? "mixed" : "jobs" : nativeOnly ? "native_authors" : "other";
  return { ...summary, hostWait };
}

function progressEntries(tickets: HostTicket[]) {
  return tickets.flatMap(item => (item.progress ?? []).map(progress => ({ item, progress })));
}

const projectDirector = (snapshot: ProjectSnapshot, report: SkillExecutionReport) => {
  const owner = resolveAssignmentOwnership(snapshot, report.assignments, "director", wholeProject);
  return owner.status === "resolved" ? owner.assignment : undefined;
};

function signedOrder(source: HostTicket, index: number, director: ReturnType<typeof projectDirector>) {
  const order = source.deliveries?.[index];
  if (!director || source.assignmentId !== director.assignmentId || source.sentTo !== director.agentId
    || source.returnedBy !== director.agentId || order?.kind !== "director_order")
    throw new Error("出票需要现任主导演的已送达原件");
  return order.data;
}

async function inspectBeforeIssue(task: Task, cmd: Extract<Command, { action: "issue" }>, directory: string, call: Call,
  hash?: HashOpenedMedia) {
  const log = new HostDispatchLog(directory, true);
  let source: HostTicket;
  let runKey: string;
  try {
    const item = log.read(cmd.sourceTicket);
    const order = item?.deliveries?.[cmd.deliveryIndex];
    if (!item || order?.kind !== "director_order" || order.data.visualTask?.kind !== "inspect_material") return;
    source = item;
    runKey = log.keyFor(item.ticket)!;
    if (log.list(runKey).some(issued => issued.key === digest([item.ticket, cmd.deliveryIndex]))) return;
  } finally { log.close(); }
  const target = await resolveProductionTarget(task, directory, call, false);
  const run = await target.report();
  const latest = await target.project();
  if (runKey !== JSON.stringify([run.projectId, run.id])) throw new Error("当前制作没有这张派工回执");
  if (run.status === "completed" || run.status === "abandoned") throw new Error("该制作已结束");
  const data = signedOrder(source, cmd.deliveryIndex, projectDirector(latest.snapshot, run));
  if (source.orderErrors?.[cmd.deliveryIndex]) throw new Error(source.orderErrors[cmd.deliveryIndex]);
  const order = materialOrder(data)!;
  const label = `导演票 ${source.ticket} 第 ${cmd.deliveryIndex + 1} 项（签发 R${order.inputRevision}，核对 R${latest.revision.number}）`;
  if (order.inputRevision > latest.revision.number) throw new Error(`${label} 签发版本超前，请导演核对版本`);
  let signed: InspectionSnapshot = latest;
  if (order.inputRevision !== latest.revision.number) {
    try {
      signed = await call<InspectionSnapshot>("read_project", { project_id: run.projectId, revision: order.inputRevision });
    } catch (error) {
      if (error instanceof ProductionConnectionError) throw error;
      throw new Error(`${label} 无法读取签发版本，请导演核对。 ${error instanceof Error ? error.message : String(error)}`);
    }
    if (signed.revision.number !== order.inputRevision) throw new Error(`${label} 未读到指定签发版本，请导演核对`);
  }
  return prepareMaterialInspection(order, signed, latest, hash);
}

async function staleOrderReason(call: Call, projectId: string, source: HostTicket, index: number, data: DirectorOrder,
  { revision, snapshot }: InspectionSnapshot) {
  const main = `导演票 ${source.ticket} 第 ${index + 1} 项签于 R${data.inputRevision}，出票时为 R${revision.number}。委托范围 ${JSON.stringify(data.scope)}。请导演核对后重新签发。`;
  try {
    const history = await call<Array<Pick<RevisionRecord, "number" | "impact">>>("list_revisions", { project_id: projectId });
    const changes = history.filter(entry => entry.number > data.inputRevision && entry.number <= revision.number).flatMap(entry => {
      const ids = [...new Set([...entry.impact.changed, ...entry.impact.moved, ...entry.impact.stale])].filter(id =>
        assignmentScopesOverlap(snapshot, data.scope, { kind: "objects", objectIds: [id] }));
      const ranges = entry.impact.dirtyRanges.filter(range => assignmentScopesOverlap(snapshot, data.scope, { kind: "frames", ...range }));
      const facts = [...ids, ...ranges.map(range => `[${range.startFrame},${range.endFrame})`)];
      return facts.length ? [`R${entry.number} ${facts.join("、")}`] : [];
    });
    return main + (changes.length ? `相交改动 ${changes.join("。")}` : "历史记录中未找到相交改动。");
  } catch (error) {
    const detail = `${main}改动明细暂不可用（${error instanceof Error ? error.message : String(error)}）`;
    if (error instanceof ProductionConnectionError) throw new ProductionConnectionError(detail, { cause: error });
    return detail;
  }
}

async function step(task: Task, cmd: Command, directory: string, log: HostDispatchLog, call: Call,
  inspection?: PreparedInspection | MaterialInspectionError) {
  const target = await resolveProductionTarget(task, directory, call, cmd.action === "open");
  const context = target.target;
  const runKey = JSON.stringify([context.project_id, context.run_id]);
  const readWake = () => readProductionWake(task.workspace, context.project_id, context.run_id, call.hostTurn?.session_id);
  const wake = await readWake();
  const nextStamp = async () => {
    if (!call.coordinationState) return;
    try {
      return await productionPhase("coordination.change_markers", async () => {
        const current = call.coordinationState!(context.project_id);
        return { revision: current.revision, stamp: digest([current, log.fingerprint(runKey), await readWake()]) };
      });
    } catch { return; }
  };
  const now = Date.now();
  const before = cmd.action === "next" ? await nextStamp() : undefined;
  const checkpoint = call.nextCheckpoints?.get(runKey);
  if (cmd.action === "next" && cmd.after && checkpoint?.cursor === cmd.after && before?.stamp === checkpoint.stamp) {
    return { projectId: context.project_id, runId: context.run_id, revision: before.revision, cursor: checkpoint.cursor, unchanged: true as const };
  }
  const nextData = cmd.action === "next" ? await call.readCoordinationSummary?.(context.project_id, context.run_id) : undefined;
  const run = nextData?.report ?? await target.report();
  requireFullProductionRun(run);
  if (nextData) await verifyProjectRoot(nextData.snapshot.project.rootPath, run.projectId, task.workspace);
  const targeted = cmd.action === "read" || cmd.action === "read_trial_result" || cmd.action === "readback_reminded"
    || cmd.action === "progress" || cmd.action === "reconcile"
    || cmd.action === "unavailable" || cmd.action === "agent_completed" || cmd.action === "completion_notified" || cmd.action === "returned";
  const addressed = targeted ? await productionPhase("host_dispatch.read_ticket", () =>
    log.keyFor(cmd.ticket) === runKey ? log.read(cmd.ticket) : undefined) : undefined;
  if (targeted && !addressed) throw new Error("当前制作没有这张派工回执");
  const readOrder = addressed?.context as DirectorOrder | undefined;
  const sharesProgress = cmd.action === "read" && addressed?.sentTo && readOrder?.stageReview?.purpose !== "visual_only";
  const tickets = !targeted || cmd.action === "progress" && (cmd.replyToProgressId || cmd.assetId)
    ? await productionPhase("host_dispatch.list", () => log.list(runKey)) : addressed ? [addressed] : [];
  if (sharesProgress) tickets.push(...await productionPhase("host_dispatch.read_shared_progress", () =>
    log.progressTickets(runKey).filter(item => item.ticket !== addressed?.ticket)));
  const managed = tickets.filter(isManagedTicket);
  const send = (item: HostTicket) => envelope(item, run.projectId, run.id, task, call.installedPluginRoot, stageWake(wake));
  const needsAssignmentView = !targeted || sharesProgress && tickets.some(item => item.progress?.length)
    || cmd.action === "progress" && !!cmd.replyToProgressId;
  const assignmentState = needsAssignmentView ? nextData?.snapshot ?? (await target.project()).snapshot : undefined;
  const active = assignmentState ? activeProductionAssignments(assignmentState, run.assignments) : [];
  const director = assignmentState ? projectDirector(assignmentState, run) : undefined;
  const selectDispatch = (candidates = log.list(runKey).filter(isManagedTicket)) => ({ ...dispatchQueue(candidates, send, now, director),
    ...(call.installedPluginRoot ? { hostEntry: join(call.installedPluginRoot, "scripts", "production-ticket.mjs") } : {}) });
  const issued = (item: HostTicket) => ({ ...send(item), issuedTicket: item.ticket, ...selectDispatch() });
  const ticketOwner = async (item: HostTicket, agentId: string) => {
    const responsibility = item.responsibility;
    if (!responsibility) return false;
    const report = item.runId === run.id ? run : await call<SkillExecutionReport>("read_skill_execution_report", {
      ...context, run_id: item.runId
    });
    const snapshot = (await target.project()).snapshot;
    if (isWholeFilmVisualOrder(item.context as DirectorOrder | undefined)) {
      const lead = wholeFilmVisualLead(snapshot, report);
      if (lead) return lead.assignmentId === item.assignmentId && lead.agentId === agentId;
    }
    const owner = resolveAssignmentOwnership(snapshot, report.assignments, responsibility, item.scope);
    const eligible = owner.status === "resolved" ? [owner.assignment]
      : owner.status === "unassigned" && (item.context as DirectorOrder | undefined)?.stageReview?.findingIds?.length
        ? activeProductionAssignments(snapshot, report.assignments) : [];
    return eligible.some(entry => entry.assignmentId === item.assignmentId && entry.agentId === agentId
      && entry.responsibilities.includes(responsibility));
  };
  const lookup = (id: string) => {
    const item = tickets.find(entry => entry.ticket === id);
    if (!item) throw new Error("当前制作没有这张派工回执");
    return item;
  };
  const { entries, recipients, describe } = authorProgressView(managed, active, director,
    key => sharesProgress ? log.assignmentForKey(runKey, key) : tickets.find(ticket => ticket.key === key)?.assignmentId);
  const actualReader = async (item: HostTicket) => {
    const turn = call.hostTurn;
    if (!turn || turn.session_id === turn.thread_id || !item.sentTo) return;
    const originalTickets = log.list(runKey);
    const anchor = originalTickets.find(ticket => ticket.code === "DIRECTOR_START")?.dispatchOwner;
    if (anchor && anchor.sessionId !== turn.session_id || wake?.authorWake === "native" && !anchor) return;
    if (item.sentTo !== turn.thread_id && item.sentTo !== turn.agent_path) {
      if (wake?.authorWake !== "native") return;
      const first = originalTickets.find(ticket => ticket.assignmentId === item.assignmentId && ticket.sentTo === item.sentTo
        && ticket.dispatchAttempt?.sessionId === turn.session_id && !!ticket.dispatchAttempt?.turnId);
      const attempt = first?.dispatchAttempt;
      const identity = first?.nativeRecipient ?? (first && attempt && await nativeDispatchIdentity({ ...attempt,
        ticket: first.ticket, taskName: taskNameFor(first), agentId: item.sentTo }));
      if (identity?.sessionId !== turn.session_id || identity.childId !== turn.thread_id) return;
    }
    return { agentId: item.sentTo, childId: turn.thread_id, turnId: turn.turn_id };
  };
  if (cmd.action === "next") {
    const view = nextData?.view ?? await call<SummaryView>("read_production_status", { ...context, view: "coordination_summary" });
    const summary = productionQueue(tickets, run, assignmentState!, view, call.readJob ?? (() => undefined), now, wake, task, call.installedPluginRoot);
    const { deferred } = summary;
    // 游标只比较摘要；客户端持有完整快照时才可直接使用 unchanged。
    const after = await nextStamp();
    const consistent = before && after?.stamp === before.stamp && before.revision === view.revision;
    const cursor = digest([summary, after?.stamp]);
    // 已进入校样、采用或审阅阶段的摘要可能依赖可在版本外失效的原件，继续实际读回。
    const state = assignmentState!;
    if (consistent && !deferred.some(item => item.retryAt) && run.status === "active" && !run.unitHandoffs?.length && !run.deliveryArtifactId
      && !run.editorialReview && !run.editorialReviewHistory?.length && !run.composedFrameEvidence?.length
      && !state.timeline.items.length && !state.effectCues.length && !state.visualTreatments.length) {
      call.nextCheckpoints?.delete(runKey);
      if (call.nextCheckpoints && call.nextCheckpoints.size >= 32) call.nextCheckpoints.delete(call.nextCheckpoints.keys().next().value!);
      call.nextCheckpoints?.set(runKey, { cursor, stamp: before.stamp });
    } else call.nextCheckpoints?.delete(runKey);
    if (cmd.after === cursor && (consistent || !call.coordinationState))
      return { projectId: run.projectId, runId: run.id, revision: view.revision, cursor, unchanged: true as const };
    return { ...summary, cursor };
  }
  async function currentTrialAction(item: HostTicket, order: DirectorOrder) {
    const view = await call<View>("read_production_status", { ...context, view: "coordination", draft_id: order.draftId });
    const action = view.actions.find(entry => entry.code === "UNIT_WAITING_FOR_COMPARISON" && entry.draftId === order.draftId
      && entry.assignmentId === item.assignmentId && entry.inputs.original && entry.inputs.draft);
    if (!action?.inputs.draft || action.inputError || !isDeepStrictEqual(action.scope, order.handoffUnits ? order.scope : item.scope)) {
      throw new Error(`试剪原稿 ${order.draftId} 或范围已变化，请按当前稿续派原视觉作者`);
    }
    const bytes = await readFile(action.inputs.draft.path).catch(() => undefined);
    if (!bytes || createHash("sha256").update(bytes).digest("hex") !== action.inputs.draft.sha256)
      throw new Error(`试剪原稿 ${order.draftId} 的冻结正文无法读取或指纹已变化`);
    return { view, action };
  }
  if (cmd.action === "read") {
    const original = lookup(cmd.ticket);
    const reader = await actualReader(original);
    const item = { ...original, readerAgentId: reader?.agentId, authorWake: stageWake(wake) };
    if (cmd.unitReturnId) {
      if (item.code !== "AUTHOR_RETURN") throw new Error("单元原稿须从对应导演通知票领取");
      const notice = item.context as { sourceTicket?: string; unitReturn?: { unitReturnId?: string } };
      const source = notice.sourceTicket ? log.read(notice.sourceTicket) : undefined;
      const state = source ? deriveAuthorWorkState(source) : undefined;
      const unitId = notice.unitReturn?.unitReturnId;
      if (cmd.unitReturnId && cmd.unitReturnId !== unitId) throw new Error("交稿编号与本通知不符");
      const part = state?.parts.find(([key, saved]) => unitId && (saved.operationId ?? key) === unitId)?.[1];
      const originals = part && source ? [unitNotification(source, part)] : [];
      const manuscripts = await Promise.all(originals.flatMap(original => {
        if (!original.files?.manuscript) return [];
        const { path, sha256 } = original.files.manuscript;
        return [realpath(path).then(async file => {
          const rel = relative(await realpath(target.head.rootPath), file);
          if (!rel || isAbsolute(rel) || rel.split(/[\\/]/u)[0] === "..") throw new Error("正式原稿不在本项目目录");
          const bytes = await readFile(file);
          if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error("正式原稿指纹已变化");
          return { ...original, sha256, body: bytes.toString("utf8") };
        })];
      }));
      if (reader && manuscripts.length && !item.sourceRead && await ticketOwner(item, reader.agentId)) {
        item.sourceRead = { ...reader, readAt: new Date().toISOString(), draftIds: manuscripts.flatMap(draft => draft.draftId ?? []) };
        original.sourceRead = item.sourceRead;
        log.save(original);
      }
      return { ...item, sharedProgress: entries.filter(entry => entry.item === original
        || !!item.sentTo && recipients(entry.item, entry.progress).includes(item.sentTo)).map(describe),
        sourceDelivery: { sourceTicket: notice.sourceTicket, unitReturnId: unitId, manuscripts },
        receiptStatus: item.sourceRead ? "recorded" : "unconfirmed" };
    }
    const order = item.context as DirectorOrder & { inputs?: unknown } | undefined;
    const selected = handoffOrder(order, cmd.draftId);
    let trialInputs: Awaited<ReturnType<typeof currentTrialAction>>["action"]["inputs"] | undefined;
    if (order?.expectedHandoff === "submit_comparison" && !item.reply && !item.unavailableReason) {
      const metadata = { ticket: item.ticket, runId: item.runId, revision: item.revision, scope: selected?.scope ?? item.scope,
        skills: item.skills, sentTo: item.sentTo, assignmentId: item.assignmentId, readerAgentId: item.readerAgentId, authorWake: item.authorWake };
      if (order.handoffUnits && !cmd.draftId)
        return { ...metadata, units: order.handoffUnits.map(({ sceneId, unitId, draftId, startFrame, endFrame }) =>
          ({ sceneId, unitId, draftId, startFrame, endFrame })) };
      if (!selected || cmd.draftId && selected.draftId !== cmd.draftId) throw new Error("原稿不属于本票");
      const signed = (order.inputs as { units?: Array<{ draftId: string; error?: string }> } | undefined)?.units
        ?.find(unit => unit.draftId === selected.draftId);
      if (signed?.error) throw new Error(signed.error);
      const { action } = await currentTrialAction(item, selected);
      trialInputs = action.inputs;
      const { draft, original } = trialInputs;
      if (draft && (cmd.view === "original_only" || draft.mode === "full_reference" && (!draft.referenceRequirement
        || !item.progress?.some(progress => progress.referenceCheck?.draftId === draft.id && progress.referenceCheck.outcome === "observed")))) {
        const { id, kind, sourceSha256, startMs, endMs } = draft.reference;
        return { ...metadata, context: { sceneId: draft.sceneId, unitId: draft.unitId,
          referenceRequirement: draft.referenceRequirement,
          ...(draft.mode === "full_reference" && !draft.referenceRequirement ? { instruction: missingDraftObservation } : {}),
          inputs: { draft: { id: draft.id, sha256: draft.sha256 }, reference: { id, kind, sourceSha256, startMs, endMs }, original } } };
      }
    }
    if (order?.stageReview?.purpose === "visual_only") {
      const inputs = order.inputs as { editorUrl: string };
      const url = new URL(inputs.editorUrl);
      url.searchParams.set("stageTicket", item.ticket);
      url.searchParams.set("stageAuthor", item.sentTo ?? "");
      return { ...item, context: { ...order, inputs: { ...inputs, editorUrl: url.href } }, targetResults: targetResults(item) };
    }
    const inspecting = order?.visualTask?.kind === "inspect_material";
    const sharedProgress = entries.filter(entry => !(order?.expectedHandoff === "submit_comparison" && entry.item.responsibility === "creative_research") && (entry.item === original
      || !!item.sentTo && (inspecting ? entry.progress.sentTo?.includes(item.sentTo)
        : recipients(entry.item, entry.progress).includes(item.sentTo)))).map(describe);
    if (order?.handoffUnits && cmd.draftId) {
      const selected = handoffOrder(order, cmd.draftId);
      const signed = (order.inputs as { units: Array<{ draftId: string; inputs?: object; error?: string }> }).units
        .find(unit => unit.draftId === cmd.draftId);
      if (!selected || !signed || signed.error) throw new Error(signed?.error ?? "原稿不属于当前委托");
      const current = trialInputs;
      return { ...item, context: { ...selected, inputs: { ...signed.inputs, ...current } }, targetResults: targetResults(item), sharedProgress };
    }
    if (!order?.handoffUnits && order?.expectedHandoff === "submit_comparison" && !item.reply && !item.unavailableReason) {
      return { ...item, context: { ...order, inputs: { ...(order.inputs as object | undefined), ...trialInputs } },
        targetResults: targetResults(item), sharedProgress };
    }
    if (inspecting) {
      return { ticket: item.ticket, runId: item.runId, revision: item.revision, scope: item.scope,
        skills: item.skills, sentTo: item.sentTo, assignmentId: item.assignmentId, visualTask: order.visualTask,
        readerAgentId: item.readerAgentId, authorWake: item.authorWake,
        instruction: "核看本票素材，交源段观察、取景和补材需求。按稿试剪由导演另派。",
        inputs: order.inputs, sharedProgress: sharedProgress.map(({ body, ...progress }) => ({ ...progress, observation: body })) };
    }
    return { ...item, targetResults: targetResults(item), sharedProgress };
  }
  if (run.status === "completed" && cmd.action === "open") return { projectId: run.projectId, runId: run.id, dispatches: [] };
  if (run.status === "completed" || run.status === "abandoned") throw new Error("该制作已结束");
  if (cmd.action === "progress_sent") {
    const entry = entries.find(({ progress }) => progress.id === cmd.progressId);
    if (!entry || !recipients(entry.item, entry.progress).includes(cmd.agentId)) throw new Error("阶段进展收件人与导演委托不符");
    if (!entry.progress.sentTo?.includes(cmd.agentId)) {
      (entry.progress.sentTo ??= []).push(cmd.agentId);
      log.save(entry.item);
    }
    return { progressId: cmd.progressId, agentId: cmd.agentId, recorded: "progress_sent" as const };
  }
  if (cmd.action === "claim_dispatch" || cmd.action === "dispatch_result") {
    const item = lookup(cmd.ticket);
    const host = call.hostTurn;
    if (!host || host.thread_id !== host.session_id) throw new Error("缺少可信的制作主聊天回合");
    if (["completed", "abandoned"].includes(run.status) || !managed.includes(item))
      throw new Error("该制作票已退出当前派工");
    const attempt = item.dispatchAttempt;
    if (cmd.action === "dispatch_result") {
      if (!attempt || attempt.id !== cmd.attemptId || attempt.sessionId !== host.session_id)
        throw new Error("投递结果须对应原发送尝试");
      if (attempt.state !== "claimed" && attempt.state !== cmd.outcome)
        throw new Error("该发送尝试已有记录");
      if (!item.sentTo && attempt.state === "claimed") {
        item.dispatchAttempt = { ...attempt, at: new Date(now).toISOString(), state: cmd.outcome, reason: cmd.reason };
        log.save(item);
      }
      return { ticket: item.ticket, ...selectDispatch() };
    }
    const anchor = tickets.find(row => row.code === "DIRECTOR_START");
    if (!anchor) throw new Error("制作缺少主导演原票");
    const owner = anchor.dispatchOwner;
    if (owner && owner.sessionId !== host.session_id && owner.generation !== cmd.replacesGeneration)
      return { result: "host_replaced" as const, generation: owner.generation };
    // 候选票与现任宿主从同一份事务快照选择，提交时核对这一份快照。
    const queue = selectDispatch(managed);
    if (item.sentTo || attempt?.id === cmd.attemptId || ["claimed", "unknown"].includes(attempt?.state ?? ""))
      return { result: "reconcile_attempt" as const, ticket: item.ticket, attempt };
    const next = queue.dispatchNext;
    if (next?.ticket !== item.ticket || next.hostAction === "confirm_delivery")
      return { result: "reselect" as const, ...queue };
    const generation = owner?.sessionId === host.session_id ? owner.generation : randomUUID();
    const lease = { id: cmd.attemptId, sessionId: host.session_id, turnId: host.turn_id,
      generation, at: new Date(now).toISOString(), state: "claimed" as const };
    if (!owner || owner.generation !== generation) {
      anchor.dispatchOwner = { sessionId: host.session_id, generation };
      log.save(anchor);
    }
    log.save({ ...item, ...(item.ticket === anchor.ticket ? { dispatchOwner: anchor.dispatchOwner } : {}), dispatchAttempt: lease });
    return { result: "claimed" as const, attemptId: lease.id, dispatch: next };
  }
  const findIssued = (key: string) => tickets.find(item => item.key === key);
  const project = target.project;
  if (cmd.action === "open") {
    if (!run.unitHandoffs?.length) await call("prepare_production_library", { project_id: run.projectId, library: "creative" })
      .catch(error => console.error("创意库索引准备未提交", error));
    const pending = tickets.find(item => item.code === "DIRECTOR_START" && !item.sentTo && !item.unavailableReason);
    const failedStart = tickets.filter(item => item.code === "DIRECTOR_START" && item.unavailableReason).at(-1);
    if (pending || !cmd.replaceDirectorReason && (director || failedStart)) return { projectId: run.projectId, runId: run.id,
      director, ...selectDispatch() };
    const original = tickets.find(item => item.code === "DIRECTOR_START");
    const prompt = original?.prompt ?? task.authorInput;
    if (!prompt) throw new Error("启动主导演需要用户原话");
    const key = digest([run.id, "director", director?.assignmentId ?? failedStart?.ticket]);
    const item = log.issue(runKey, { key, code: "DIRECTOR_START", runId: run.id,
      revision: (await project()).revision.number, scope: wholeProject, responsibility: "director",
      skills: roleSkills.director, assignmentId: `author-${key}`, needsAssignment: true, prompt,
      context: { brief: task.brief ?? (original?.context as { brief?: unknown } | undefined)?.brief, replacementReason: cmd.replaceDirectorReason }
    }, director?.assignmentId);
    return issued(item);
  }
  if (cmd.action === "resume_director") {
    if (!director) throw new Error("请先启动主导演");
    const key = digest(["resume-director", director.assignmentId, cmd.operationId]);
    return issued(findIssued(key) ?? log.issue(runKey, {
      key, code: "DIRECTOR_RESUME", runId: run.id, revision: (await project()).revision.number, scope: wholeProject,
      responsibility: "director", skills: director.skillIds, assignmentId: director.assignmentId, agentId: director.agentId,
      needsAssignment: false, prompt: "请查阅当前制作状态和原件，协调当前待办并交回决定。", context: cmd.result
    }));
  }
  if (cmd.action === "notify") {
    const source = lookup(cmd.sourceTicket);
    if (source.replacedByReviewTicketId) throw new Error("这张审片票已由新版接替");
    if (!director || (!source.reply && !source.unitReturns) || !source.sentTo)
      throw new Error("需要已送达的专业作者回件及现任导演");
    const part = cmd.unitReturnId ? deriveAuthorWorkState(source).parts.find(([key, entry]) =>
      entry.operationId === cmd.unitReturnId || key === cmd.unitReturnId)?.[1] : undefined;
    if (cmd.unitReturnId && !part || !part && !source.reply) throw new Error("未取得该票的正式回件");
    const deliveries = part ? deliveryStatus(source)?.slice(part.start, part.end) : deliveryStatus(source);
    if (deliveries?.some(item => item.status === "pending")) throw new Error("请先对账正式交件");
    const key = part ? unitNotificationKey(source.ticket, director.assignmentId, part.operationId ? digest([part.operationId]) : cmd.unitReturnId!)
      : notificationKey(source, director.assignmentId);
    const results = targetResults(source);
    return issued(findIssued(key) ?? log.issue(runKey, {
      key, code: "AUTHOR_RETURN", runId: run.id, revision: (await project()).revision.number, scope: source.scope,
      responsibility: "director", skills: director.skillIds, assignmentId: director.assignmentId, agentId: director.agentId,
      needsAssignment: false, prompt: "请领取原作者回件，查看正式登记结果并决定下一步。",
      context: { sourceTicket: source.ticket, assignmentId: source.assignmentId, materialObservation: source.materialObservation, deliveries,
        unitReturn: part && { ...part, ...unitNotification(source, part) }, targetResults: part
        ? results.filter(result => result.target.sceneId === part.sceneId && result.target.unitId === part.unitId) : results }
    }));
  }
  if (cmd.action === "reject_order") {
    const source = lookup(cmd.sourceTicket);
    if (source.assignmentId !== director?.assignmentId || source.deliveries?.[cmd.deliveryIndex]?.kind !== "director_order")
      throw new Error("只能登记现任导演委托的办理失败");
    if (!findIssued(digest([source.ticket, cmd.deliveryIndex]))) (source.orderErrors ??= {})[cmd.deliveryIndex] ??= cmd.reason;
    log.save(source);
    return { ticket: source.ticket };
  }
  if (cmd.action === "issue") {
    const source = lookup(cmd.sourceTicket);
    const data = signedOrder(source, cmd.deliveryIndex, director);
    const key = digest([source.ticket, cmd.deliveryIndex]);
    const existing = findIssued(key);
    if (existing) return issued(existing);
    if (data.dispatchBefore && !managed.some(item => item.ticket === data.dispatchBefore?.ticket && !item.sentTo && !item.unavailableReason))
      throw new Error("改序须点名同次制作中尚未送达的有效原票");
    if (data.expectedHandoff === "submit_draft" && !data.referenceRequirement)
      throw new Error("本项正式照排票缺 referenceRequirement，请在 visual 与 original_speed 中选定");
    if (data.stageReview && !data.stageReview.purpose)
      throw new Error("本项阶段审片票缺 purpose，请选 visual_only 或 playback");
    if (source.orderErrors?.[cmd.deliveryIndex]) throw new Error(source.orderErrors[cmd.deliveryIndex]);
    if (inspection instanceof MaterialInspectionError) throw inspection;
    const look = materialOrder(data)?.visualTask;
    const previousReview = data.replacesReviewTicketId ? lookup(data.replacesReviewTicketId) : undefined;
    if (previousReview) {
      const previous = previousReview.context as DirectorOrder | undefined;
      const oldScope = previousReview.scope;
      const newScope = data.scope;
      if (data.responsibility !== "review" || previousReview.responsibility !== "review"
        || !data.stageReview || !previous?.stageReview || data.replacementReason
        || previousReview.replacedByReviewTicketId || previousReview.unavailableReason || previousReview.reply
        || previousReview.runId !== run.id || !previousReview.agentId || !data.assignmentId
        || data.assignmentId !== previousReview.assignmentId
        || (data.recipientAgentId && data.recipientAgentId !== previousReview.agentId)
        || !active.some(owner => owner.assignmentId === data.assignmentId && owner.agentId === previousReview.agentId)
        || data.inputRevision < previousReview.revision
        || (data.inputRevision === previousReview.revision
          && (!("previewJobId" in data.stageReview) || !("previewJobId" in previous.stageReview)
            || data.stageReview.previewJobId === previous.stageReview.previewJobId))
        || oldScope.kind !== "frames" || newScope.kind !== "frames"
        || newScope.startFrame > oldScope.startFrame || newScope.endFrame < oldScope.endFrame
        || previous.stageReview.findingIds?.some(id => !data.stageReview?.findingIds?.includes(id))) {
        throw new Error("新版须交同一原审片分派，覆盖旧票的待核范围与问题");
      }
    }
    if (data.responsibility === "visual_design" && Boolean(data.expectedHandoff) === Boolean(data.visualTask)
      || data.responsibility !== "visual_design" && data.visualTask) throw new Error("视觉票必须指定一种办理事项");
    if (Boolean(data.draftUnits) !== (data.expectedHandoff === "submit_draft")
      || !data.expectedHandoff && (data.draftId || data.comparisonId || data.reviewId)
      || data.handoffUnits && (!data.expectedHandoff || data.draftUnits || data.draftId || data.comparisonId || data.reviewId)) throw new Error("正式交接字段与办理事项不符");
    const handoffOwner = data.expectedHandoff === "review_comparison" || data.expectedHandoff === "submit_draft" ? "creative_research" : "visual_design";
    if (data.expectedHandoff && data.responsibility !== handoffOwner) throw new Error("该交件动作与作者职责不符");
    if (data.scope.kind === "frames" && data.scope.endFrame <= data.scope.startFrame) throw new Error("委托帧段为空");
    if (!look && (!data.body || !data.expected)) throw new Error("委托须填写正文及交件要求");
    if (data.responsibility === "motion_research")
      await call("prepare_production_library", { project_id: run.projectId, library: "motion" })
        .catch(error => console.error("动效库索引准备未提交", error));
    const latest = await project();
    const { revision, snapshot } = data.stageReview && data.inputRevision !== latest.revision.number
      ? await call<typeof latest>("read_project", { project_id: run.projectId, revision: data.inputRevision }) : latest;
    let revisionCheck: OrderRevisionCheck | undefined;
    if (data.inputRevision !== revision.number && !inspection?.sourceOnly) {
      let scopedOrder = data;
      if (data.expectedHandoff !== "submit_draft") {
        const draftIds = data.handoffUnits?.map(unit => unit.draftId) ?? (data.draftId ? [data.draftId] : []);
        const drafts = (run.unitHandoffs ?? []).flatMap(event => event.action === "submit_draft" && draftIds.includes(event.draft.id) ? [event.draft] : []);
        if (!data.expectedHandoff || !draftIds.length || drafts.length !== draftIds.length
          || drafts.some(draft => !unitDraftMatchesSnapshot(draft, snapshot))) {
          throw new Error(await staleOrderReason(call, run.projectId, source, cmd.deliveryIndex, data, latest));
        }
        // 续派使用冻结稿的真实素材和原片依据，接件动作仍按当前单元校验。
        const handoffRefs = new Set([data.comparisonId, data.reviewId, ...draftIds, ...(data.handoffUnits ?? []).flatMap(unit => [unit.comparisonId, unit.reviewId])]);
        scopedOrder = { ...data, referenceRequirement: drafts[0]!.referenceRequirement,
          draftUnits: drafts.map(draft => ({ sceneId: draft.sceneId, unitId: draft.unitId, startFrame: draft.startFrame,
            endFrame: draft.endFrame, assetIds: draft.assets.map(asset => asset.assetId) })),
          inputRefs: [...new Set([...(data.inputRefs ?? []).filter(ref => !handoffRefs.has(ref)), ...drafts.map(draft => draft.reference.researchDecisionId)])] };
      }
      try {
        const signed = await call<InspectionSnapshot>("read_project", { project_id: run.projectId, revision: data.inputRevision });
        const history = await call<Array<Pick<RevisionRecord, "number" | "impact">>>("list_revisions", { project_id: run.projectId });
        revisionCheck = await productionPhase("revision.compare_inputs", () => classifyOrderRevisionCompatibility(scopedOrder, signed, latest, history, run));
      } catch (error) {
        if (error instanceof ProductionConnectionError) throw error;
        revisionCheck = { status: "unknown", signedRevision: data.inputRevision, checkedRevision: revision.number,
          details: [error instanceof Error ? error.message : String(error)], directlyChanged: [], affectedRanges: [],
          affectedUnits: [], affectedDependencies: [], reusableInputs: [] };
      }
      if (revisionCheck.status !== "safe_to_continue") throw new Error(`导演票 ${source.ticket} 第 ${cmd.deliveryIndex + 1} 项 R${revisionCheck.signedRevision} → R${revisionCheck.checkedRevision} ${revisionCheck.status}，委托范围 ${JSON.stringify(data.scope)}。范围诊断 ${JSON.stringify(revisionCheck)}。请导演核对。`);
    }
    if (!assignmentCoversScope(snapshot, run.completionScope, data.scope)) throw new Error("委托超出制作范围");
    const findingId = data.visualTask?.kind === "follow_work" && data.visualTask.step === "revise" ? data.visualTask.findingId : undefined;
    const oldResearch = data.resumeResearchFrom ? entries.find(entry => entry.progress.id === data.resumeResearchFrom
      && entry.progress.researchOutcome && entry.item.responsibility === data.responsibility) : undefined;
    if (data.resumeResearchFrom && !oldResearch) throw new Error("续研须引用本次制作原作者的研究进展");
    const priorRepair = findingId ? managed.slice().reverse().find(item => {
      const prior = (item.context as DirectorOrder | undefined)?.visualTask;
      return item.responsibility === data.responsibility && prior?.kind === "follow_work" && prior.step === "revise" && prior.findingId === findingId;
    }) : undefined;
    const previousWork = priorRepair || oldResearch?.item;
    if (previousWork) {
      const prior = previousWork.context as DirectorOrder;
      const oldRefs = new Set([...(prior.inputRefs ?? []), ...(oldResearch?.progress.refs ?? [])]);
      const newRefs = (data.inputRefs ?? []).filter(ref => !oldRefs.has(ref));
      const realNewInput = newRefs.some(ref =>
        snapshot.assets.some(asset => asset.id === ref && asset.status === "ready")
        || entries.some(entry => entry.progress.id === ref)
        || managed.some(ticket => ticket.responsibility === "director" && ticket.deviationDecisions?.some(decision =>
          decision.progressId === ref && decision.outcome === "approved")));
      const newWork = prior.visualTask?.kind === "follow_work" && data.visualTask?.kind === "follow_work"
        && prior.visualTask.sourceJobId !== data.visualTask.sourceJobId && data.visualTask.sourceJobId;
      // 新作业仍须通过下方已有的项目、Run、作品和帧范围核对。
      const sameScope = isDeepStrictEqual(normalizeProductionScope(previousWork.scope), normalizeProductionScope(data.scope));
      if (priorRepair && !previousWork.unavailableReason && !previousWork.reply)
        throw new Error(`问题 ${findingId} 已有在办返修票 ${previousWork.ticket}，请续接原票并查看原回件和进展`);
      const formalHandoff = oldResearch?.progress.researchOutcome?.status === "ready" && data.expectedHandoff === "submit_draft";
      if (sameScope && !formalHandoff && !realNewInput && !newWork) {
        const previousRevision = previousWork.revision;
        const history = data.inputRevision > previousRevision
          ? await call<Array<Pick<RevisionRecord, "number" | "impact">>>("list_revisions", { project_id: run.projectId }) : [];
        const localChange = history.some(({ number, impact }) => number > previousRevision && number <= data.inputRevision && impact
          && (impact.dirtyRanges.some(range => assignmentScopesOverlap(snapshot, data.scope, { kind: "frames", ...range }))
            || [...impact.changed, ...impact.moved].some(id => assignmentScopesOverlap(snapshot, data.scope, { kind: "objects", objectIds: [id] }))));
        if (!localChange) throw new Error(`原票 ${previousWork.ticket} R${previousRevision} 已记录${findingId ? `问题 ${findingId}` : `研究 ${oldResearch!.progress.id}`}。请读回原结果，补充新证据、条件或范围后再签发。`);
      }
    }
    let targetRun = run;
    const sourceDefinitionPath = (workId: string, definitionHash: string) => {
      const entry = snapshot.motionWorks?.find(work => work.id === workId);
      const work = entry && [entry, ...(entry.previousVersions ?? [])].find(version => version.definitionHash === definitionHash);
      return work && resolve(snapshot.project.rootPath, work.definitionPath);
    };
    let inputs: unknown;
    if (data.stageReview) {
      if (data.responsibility !== "review" || data.artifactId || data.scope.kind !== "frames"
        || data.scope.endFrame > snapshot.timeline.durationInFrames) throw new Error("阶段审片需要本 Run 的有效帧段和同版作品");
      const reviews = [...(run.editorialReviewHistory ?? []), ...(run.editorialReview ? [run.editorialReview] : [])];
      for (const id of data.stageReview.findingIds ?? []) {
        const finding = reviews.flatMap(review => review.findings).find(entry => entry.id === id);
        if (!finding || reviews.some(review => review.resolutions?.some(entry => entry.findingId === id && entry.revision <= data.inputRevision)))
          throw new Error(`复查须引用本次制作仍待复查的原问题 ${id}`);
        const original = reviews.flatMap(review => review.evidenceRecords ?? []).find(entry => entry.id === finding.workbenchEvidenceId);
        if (original?.workbenchCapture) {
          const originalTicket = original.workbenchCapture.stageVisual?.ticket;
          const reviewer = active.find(entry => entry.assignmentId === data.assignmentId && entry.agentId === original.observer
            && entry.responsibilities.includes("review"));
          if (!reviewer || data.replacementReason || originalTicket && lookup(originalTicket).assignmentId !== reviewer.assignmentId)
            throw new Error(`问题 ${id} 须交回原审片分派和收件人`);
        }
        const originalRevision = finding.revision;
        const range = originalRevision === undefined ? { startFrame: 0, endFrame: snapshot.timeline.durationInFrames }
          : originalRevision === data.inputRevision ? finding.frameRange ?? { startFrame: 0, endFrame: snapshot.timeline.durationInFrames }
          : editorialResolutionRange(finding, (await call<InspectionSnapshot>("read_project",
            { project_id: run.projectId, revision: originalRevision })).snapshot, snapshot);
        if (data.scope.startFrame > range.startFrame || data.scope.endFrame < range.endFrame)
          throw new Error(`复查票范围不足。问题 ${id} 需复查 [${range.startFrame},${range.endFrame})`);
      }
      const editor = await call<{ editorUrl: string }>("get_editor_url", { ...context, production_run_id: run.id, revision: data.inputRevision,
        from_frame: data.scope.startFrame, to_frame: data.scope.endFrame });
      inputs = editor;
      if ("previewJobId" in data.stageReview) {
        const preview = await call<{ projectId: string; kind: string; status: string; result?: { revision: number; fromFrame: number; toFrame: number } }>("track_job", { job_id: data.stageReview.previewJobId });
        if (preview.projectId !== run.projectId || preview.kind !== "preview" || preview.status !== "succeeded"
          || preview.result?.revision !== data.inputRevision || preview.result.fromFrame > data.scope.startFrame || preview.result.toFrame < data.scope.endFrame)
          throw new Error("补充预览须对应本项目、指定版本及审片范围");
        inputs = { ...(inputs as object), previewJobId: data.stageReview.previewJobId, preview: preview.result };
      }
    } else if (data.responsibility === "review") {
      if (!data.artifactId || data.artifactId !== run.deliveryArtifactId || data.scope.kind !== "project")
        throw new Error("独立审片须指定本次选定的整片交付文件");
      targetRun = await call<SkillExecutionReport>("start_production_run", { project_id: run.projectId,
        base_revision_id: data.inputRevision, intent: "review_only", completion_scope: wholeProject,
        operation_id: `review-${digest([run.id, data.artifactId])}`, loaded_skills: roleSkills.review, delivery_production_run_id: run.id });
    } else if (data.artifactId) throw new Error("交付文件仅用于独立审片委托");
    const candidates = targetRun === run ? active : activeProductionAssignments(snapshot, targetRun.assignments);
    if (data.shareWithAssignmentIds?.some(id => !active.some(author => author.assignmentId === id)))
      throw new Error("阶段原件只能送给导演指定的现任制作作者");
    if (data.shareWithOrderIndexes?.some(index => index === cmd.deliveryIndex || source.deliveries?.[index]?.kind !== "director_order"))
      throw new Error("共同收件人须引用本轮签发的其他委托");
    const recipient = candidates.find(item => item.assignmentId === data.assignmentId);
    // 问题复查的帧段可随新版接点移动，导演仍可把明确的新范围交给原质量作者。
    const stageRecheck = data.stageReview?.findingIds?.length;
    const lead = isWholeFilmVisualOrder(data) ? wholeFilmVisualLead(snapshot, targetRun) : undefined;
    const ownership = lead ? { status: "resolved" as const, assignment: lead }
      : resolveAssignmentOwnership(snapshot, targetRun.assignments, data.responsibility, data.scope);
    if (ownership.status === "mixed") throw new Error("委托涉及多个负责人或未分派范围，请导演按实际负责人拆分");
    if (data.assignmentId && (!recipient?.responsibilities.includes(data.responsibility)
      || (ownership.status === "resolved" ? ownership.assignment.assignmentId !== recipient.assignmentId : !stageRecheck))) {
      throw new Error("指定负责人或范围无效");
    }
    if (!data.assignmentId && ownership.status === "resolved") throw new Error("该范围已有负责人，请指定原分派");
    const namedAgent = data.recipientAgentId;
    if (namedAgent && (data.replacementReason || recipient && recipient.agentId !== namedAgent
      || ![...active, ...candidates].some(entry => entry.agentId === namedAgent))) throw new Error("指定会话须为当前制作的现任作者");
    if (data.responsibility === "director" && !recipient) throw new Error("导演续办必须指定本 Run 的现任导演");
    if (data.replacementReason && (!recipient || data.responsibility === "director")) throw new Error("接替需要原专业分派");
    if ((!recipient || data.replacementReason) && managed.some(item => item.runId === targetRun.id && item.needsAssignment
      && !item.sentTo && !item.unavailableReason && item.responsibility === data.responsibility
      && assignmentScopesOverlap(snapshot, item.scope, data.scope))) throw new Error("该职责已有待确认送达的委托，请先核对原票");
    if (data.responsibility === "review" && data.artifactId) {
      const artifact = await call<ExportArtifact>("read_export_artifact", { project_id: run.projectId, artifact_id: data.artifactId });
      const view = await call<View>("read_production_status", { ...context, view: "coordination" });
      const review = view.actions.find(action => action.artifactId === artifact.id);
      inputs = { ...review?.inputs, artifact: { ...artifact,
        path: resolve(task.workspace, "projects", run.projectId, artifact.relativePath) } };
    } else if (data.expectedHandoff === "submit_draft") {
      const units = data.draftUnits!;
      if (new Set(units.map(unit => unit.unitId)).size !== units.length) throw new Error("同一批次的照排单元 ID 不得重复");
      const sceneIds = [...new Set(units.map(unit => unit.sceneId))].sort();
      if (data.scope.kind !== "objects" || !isDeepStrictEqual([...data.scope.objectIds].sort(), sceneIds))
        throw new Error("正式照排票须列出目标场面");
      const view = await call<View>("read_production_status", { ...context, view: "coordination" });
      const scenes = view.sceneHandoffs.filter(scene => sceneIds.includes(scene.sceneId));
      const previousBatch = (source.context as { targetResults?: ReturnType<typeof targetResults> } | undefined)?.targetResults;
      const assets = [];
      for (const unit of units) {
        const scene = scenes.find(scene => scene.sceneId === unit.sceneId);
        const savedUnit = scene?.units.find(other => other.unitId === unit.unitId);
        // 补交同一批次时保留已登记的单元，只有被单独退回的单元可以重交。
        if (savedUnit?.draft && !["returned", "waiting_for_draft"].includes(savedUnit.status)
          && previousBatch?.some(result => result.expected === "submit_draft" && result.status === "fulfilled"
            && result.target.sceneId === unit.sceneId && result.target.unitId === unit.unitId))
          throw new Error(`批次单元 ${unit.sceneId}/${unit.unitId} 已登记，续派仅列待补单元`);
        if (!scene || unit.startFrame < scene.startFrame || unit.endFrame > scene.endFrame || unit.endFrame <= unit.startFrame
          || units.some(other => other !== unit && other.sceneId === unit.sceneId && (other.unitId === unit.unitId
            || other.startFrame < unit.endFrame && unit.startFrame < other.endFrame))
          || scene.units.some(other => other.draft && other.unitId !== unit.unitId &&
            other.draft.startFrame < unit.endFrame && unit.startFrame < other.draft.endFrame)) {
          throw new Error(`照排目标 ${unit.sceneId}/${unit.unitId} 的帧段无效或重叠`);
        }
        const existing = savedUnit?.draft;
        if (existing && !data.inputRefs?.includes(existing.id)) throw new Error("重交正式稿须引用当前原稿编号");
        for (const id of unit.assetIds) {
          const asset = snapshot.assets.find(asset => asset.id === id && asset.status === "ready" && ["video", "image", "actor_video"].includes(asset.kind));
          const path = asset && resolve(snapshot.project.rootPath, asset.managedPath);
          if (!path || !(await stat(path).catch(() => undefined))?.isFile()) throw new Error(`代表素材不可读：${id}`);
          assets.push({ id, path, metadata: asset!.metadata });
        }
      }
      const orderedScenes = snapshot.scenes.filter(scene => scene.type === "ExplainerScene")
        .sort((left, right) => left.startFrame - right.startFrame);
      const nearby = new Set(sceneIds);
      for (const [index, scene] of orderedScenes.entries()) {
        if (!sceneIds.includes(scene.id)) continue;
        if (orderedScenes[index - 1]) nearby.add(orderedScenes[index - 1]!.id);
        if (orderedScenes[index + 1]) nearby.add(orderedScenes[index + 1]!.id);
      }
      inputs = { draftUnits: units, scenes: snapshot.scenes.filter(scene => nearby.has(scene.id)),
        story: snapshot.story, speechAsset: snapshot.speechAsset, speechSegments: snapshot.speechSegments,
        timeline: snapshot.timeline, references: data.inputRefs, assets };
    } else if (data.expectedHandoff) {
      const states = { submit_comparison: "UNIT_WAITING_FOR_COMPARISON", review_comparison: "UNIT_WAITING_FOR_CREATIVE_REVIEW", accept_draft: "UNIT_WAITING_FOR_VISUAL" };
      const view = await call<View>("read_production_status", { ...context, view: "coordination" });
      const readTarget = async (selected: DirectorOrder, sceneId?: string, unitId?: string) => {
        const action = view.actions.find(item => selected.draftId && item.draftId === selected.draftId
          && (!selected.expectedHandoff || selected.expectedHandoff !== "submit_draft" && item.code === states[selected.expectedHandoff] && item.assignmentId === selected.assignmentId)
          && (!selected.comparisonId || item.comparisonId === selected.comparisonId)
          && (!selected.reviewId || item.reviewId === selected.reviewId)
          && (!sceneId || item.sceneId === sceneId && item.unitId === unitId) && isDeepStrictEqual(selected.scope, item.scope));
        if (!action || action.inputError || !action.inputs.original || action.inputs.assets?.some(asset => !asset.path)
          || (selected.expectedHandoff === "review_comparison" && !selected.comparisonId)
          || (selected.expectedHandoff === "accept_draft" && (!selected.comparisonId || !selected.reviewId)))
          throw new Error("指定的迁移稿、原段、实料或同版对照尚未就绪");
        if (!(await stat(action.inputs.draft!.path).catch(() => undefined))?.isFile()
          || !(await stat(action.inputs.original.path).catch(() => undefined))?.isFile()
          || !(await Promise.all((action.inputs.assets ?? []).map(asset => stat(asset.path!).then(file => file.isFile()).catch(() => false)))).every(Boolean))
          throw new Error("固定原稿、参考原段或本片素材不可读取");
        const previous = (view.sceneHandoffs.find(scene => scene.sceneId === action.sceneId)?.units
          .find(unit => unit.draft?.id === selected.draftId)?.comparison)?.trialSource;
        return { ...action.inputs, previousTrial: previous && {
          ...previous, definitionPath: sourceDefinitionPath(previous.workId, previous.definitionHash)
        } };
      };
      if (data.handoffUnits) {
        const targets = data.handoffUnits;
        if (data.scope.kind !== "objects" || !data.assignmentId
          || new Set(targets.map(unit => unit.draftId)).size !== targets.length
          || !isDeepStrictEqual([...new Set(targets.map(unit => unit.sceneId))].sort(), [...data.scope.objectIds].sort())) {
          throw new Error("批次须指定原作者及精确场面，各稿号唯一");
        }
        const units = await Promise.all(targets.map(async unit => {
          try { return { ...unit, inputs: await readTarget(handoffOrder(data, unit.draftId)!, unit.sceneId, unit.unitId) }; }
          catch (error) { return { ...unit, error: error instanceof Error ? error.message : String(error) }; }
        }));
        if (units.every(unit => "error" in unit)) throw new Error(units.map(unit => "error" in unit ? unit.error : "").join("。"));
        inputs = { units };
      } else inputs = await readTarget(data);
    } else if (data.visualTask?.kind === "inspect_material") {
      if (!inspection) throw new Error("看料原件缺少本次预检，请重新领取原票");
      inputs = await confirmMaterialInspection(inspection, latest);
    } else if (data.visualTask) {
      const view = await call<View>("read_production_status", { ...context, view: "coordination" });
      const visual = data.visualTask;
      if (visual.kind === "arrange") {
        if (data.scope.kind !== "objects") throw new Error("正式编排须指定场面");
        const ids = data.scope.objectIds;
        const scenes = view.sceneHandoffs.filter(scene => ids.includes(scene.sceneId));
        if (scenes.length !== ids.length || scenes.some(scene => scene.acceptanceOverlaps || scene.missingAcceptanceRanges.length || scene.units.some(unit =>
          unit.status !== "accepted" || unit.assignmentId !== data.assignmentId))) throw new Error("正式编排须先完成选中场的全部接件");
        const acceptedUnits = scenes.flatMap(scene => scene.units);
        inputs = { acceptedUnits, trials: acceptedUnits.flatMap(unit => {
          const source = unit.comparison?.trialSource;
          return source ? [{ ...source, definitionPath: sourceDefinitionPath(source.workId, source.definitionHash) }] : [];
        }) };
      } else if (visual.kind === "produce") {
        const action = view.actions.find(action => action.code === "COLLECT_WHOLE_FILM_WORK" && action.assignmentId === data.assignmentId);
        if (data.scope.kind !== "project" || !action?.inputs.delivery || action.inputs.delivery.manifestSha256 !== visual.manifestSha256)
          throw new Error("正式制作须领取当前已采用的整片清单");
        inputs = action.inputs;
      } else {
        const source = visual.sourceJobId ? await call<JobRecord>("track_job", { job_id: visual.sourceJobId }) : undefined;
        const origin = source?.payload.productionOrigin as { runId?: string } | undefined;
        const commission = source?.payload.input as { productionRunId?: string } | undefined;
        const sourceRange = source?.payload.targetRange as { startFrame: number; endFrame: number } | undefined;
        const authoring = source?.result?.authoring as { receipts?: Array<{ workId: string; definitionHash: string }> } | undefined;
        const sourceCues = snapshot.effectCues.filter(cue => {
          const work = motionWorkForCue(snapshot, cue);
          return !!work && (work.jobId === source?.id || authoring?.receipts?.some(receipt =>
            receipt.workId === work.id && receipt.definitionHash === work.definitionHash));
        });
        const takeover = source?.kind === "motion_authoring" && ["failed", "unknown", "cancelled"].includes(source.status);
        const covered = data.scope.kind === "frames" && (sourceCues.some(cue =>
          assignmentCoversScope(snapshot, { kind: "frames", startFrame: cue.startFrame, endFrame: cue.endFrame }, data.scope))
          || takeover && sourceRange && assignmentCoversScope(snapshot, { kind: "frames", ...sourceRange }, data.scope));
        const job = source?.projectId === run.projectId && (source.kind === "motion_generation" && origin?.runId === run.id
          || source.kind === "motion_authoring" && commission?.productionRunId === run.id) && covered ? source : undefined;
        const action = view.actions.find(action => action.assignmentId === data.assignmentId
          && ["VISUAL_AUTHOR_REVIEW_PENDING", "VISUAL_AUTHOR_REVISION_REQUIRED", "FINDING_PENDING"].includes(action.code)
          && assignmentCoversScope(snapshot, action.scope, data.scope)
          && (!visual.findingId || action.relatedRefs?.includes(visual.findingId)));
        if (visual.step === "revise" && !job || visual.findingId && !action || !action && !job)
          throw new Error("作品复看或返修须引用本轮实际作品和问题");
        inputs = { ...action?.inputs, sourceJob: job };
      }
    }
    if (data.responsibility === "creative_research" && !data.expectedHandoff) {
      const refs = new Set(data.inputRefs);
      const observations = entries.filter(entry => refs.has(entry.progress.id) && entry.progress.assetId);
      const assets = snapshot.assets.filter(asset => refs.has(asset.id) || observations.some(entry => entry.progress.assetId === asset.id));
      const results = await Promise.all(assets.map(async asset => {
        const path = resolve(snapshot.project.rootPath, asset.managedPath);
        if (asset.status !== "ready" || !await stat(path).then(file => file.isFile(), () => false))
          throw new Error(`创意研究素材 ${asset.id} 未就绪，请导演续原素材作者`);
        return { id: asset.id, kind: asset.kind, path, metadata: asset.metadata,
          observations: observations.filter(entry => entry.progress.assetId === asset.id).map(describe) };
      }));
      inputs = { story: snapshot.story, scenes: snapshot.scenes, assets: results,
        speechSegments: snapshot.speechSegments, speechAsset: snapshot.speechAsset, timeline: snapshot.timeline };
    }
    const selectedAgent = recipient?.agentId ?? namedAgent;
    if (selectedAgent && !data.replacementReason && ((data.responsibility === "review"
      && run.assignments.some(entry => entry.agentId === selectedAgent && entry.responsibilities.includes("visual_design")))
      || (["creative_research", "visual_design"].includes(data.responsibility) && active.some(entry => entry.agentId === selectedAgent
        && entry.responsibilities.some(role => role !== data.responsibility && ["creative_research", "visual_design"].includes(role)))))) {
      throw new Error("创意、视觉和独立审片须遵循对应的独立分派要求");
    }
    const manuscriptDirectory = data.expectedHandoff === "submit_draft" && run.intent === "full_creation"
      && snapshot.project.profile === "visual_explainer"
      ? join(snapshot.project.rootPath, "reports", "unit-drafts", targetRun.id, "material-trials") : undefined;
    const draftBaselines = data.draftUnits && Object.fromEntries(data.draftUnits.map(unit => [
      JSON.stringify([unit.sceneId, unit.unitId]),
      [...(run.unitHandoffs ?? [])].reverse().flatMap(event => event.action === "submit_draft"
        && event.draft.sceneId === unit.sceneId && event.draft.unitId === unit.unitId ? [event.draft.id] : [])[0] ?? null
    ]));
    const hostOrder = { key, code: "DIRECTOR_ORDER", runId: targetRun.id, revision: data.inputRevision,
      scope: data.scope, responsibility: data.responsibility, skills: [...new Set([...roleSkills[data.responsibility], ...(data.stageReview ? ["web-editor-operator"] : []),
        ...(data.skillIds ?? recipient?.skillIds ?? [])])],
      assignmentId: recipient && !data.replacementReason ? recipient.assignmentId : `author-${key}`,
      agentId: data.replacementReason ? undefined : recipient?.agentId ?? namedAgent, needsAssignment: !recipient || !!data.replacementReason,
      prompt: look ? "核看本票素材，按检查项交观察、取景和补材需求。" : data.body!, context: { ...data, body: undefined, sourceTicket: source.ticket, deliveryIndex: cmd.deliveryIndex, inputs, manuscriptDirectory, draftBaselines, revisionCheck,
        previousWork: previousWork ? { ticket: previousWork.ticket, inputRevision: previousWork.revision, scope: previousWork.scope,
          findingId, progressId: oldResearch?.progress.id } : undefined }
    };
    // 出票前重新核对核验期间可能由其他正式入口推进的版本和接替分派。
    if (revisionCheck && (await target.report()).auditVersion !== run.auditVersion) throw new InspectionChanged("核验期间制作记录已变化");
    if (call.readProjectHead && call.readProjectHead(run.projectId).revision !== latest.revision.number) throw new InspectionChanged("核验期间项目版本已变化");
    const item = previousReview ? log.replaceReview(runKey, hostOrder, previousReview)
      : log.issue(runKey, hostOrder, data.replacementReason ? recipient?.assignmentId : undefined);
    return issued(item);
  }
  const item = lookup(cmd.ticket);
  if (item.replacedByReviewTicketId) {
    if (cmd.action === "returned") return freezeAuthorReturn(cmd, item, log);
    throw new Error("这张审片票已由新版接替");
  }
  if (cmd.action === "read_trial_result" || cmd.action === "readback_reminded") {
    const getJob = (id: string) => {
      if (call.readJob) return Promise.resolve(call.readJob(id));
      return call<JobRecord>("track_job", { job_id: id });
    };
    if (!item.sentTo || !await ticketOwner(item, item.sentTo)) throw new Error("请由现任视觉作者从原票取试剪结果");
    const ids = cmd.action === "read_trial_result" ? [cmd.jobId]
      : [...Object.keys(item.trialPreparations ?? {}), ...Object.keys(item.trialProofs ?? {})];
    if (ids.some(id => !trialTarget(item, id))) throw new Error("作业不属于本票试剪原件");
    const found = new Map((await Promise.all(ids.map(getJob))).flatMap(job => job ? [[job.id, job] as const] : []));
    const candidates = trialReadbacks([item], run, (await target.project()).snapshot, id => found.get(id));
    if (cmd.action === "readback_reminded") {
      const entry = candidates.find(row => row.key === cmd.key && row.agentId === cmd.agentId);
      if (!entry) throw new Error("提醒不属于原作者的本次作业");
      (item.trialReminders ??= {})[entry.key] ??= new Date().toISOString();
      log.save(item);
      return { ticket: item.ticket, key: entry.key, remindedAt: item.trialReminders[entry.key] };
    }
    const trial = trialTarget(item, cmd.jobId);
    const job = found.get(cmd.jobId);
    if (!job || job.projectId !== run.projectId || trial?.draftId !== cmd.draftId)
      throw new Error("未找到本票同稿作业");
    const entry = candidates.find(row => row.jobId === job.id);
    const reader = await actualReader(item);
    if (entry && reader && !entry.readAt && !entry.used && ["succeeded", "failed", "cancelled"].includes(job.status)) {
      const revision = job.result?.revision ?? job.payload.requestedRevision;
      if (!Number.isSafeInteger(revision)) throw new Error("作业缺少可核对的实际版本");
      if (trial.proof && job.status === "succeeded") {
        const { previewPath, previewHash } = job.result ?? {};
        if (typeof previewPath !== "string" || typeof previewHash !== "string"
          || await sha256File(resolve(target.head.rootPath, previewPath)) !== previewHash)
          throw new Error("校样文件无法按作业指纹读回");
      }
      (item.trialReadbacks ??= {})[entry.key] ??= { agentId: reader.agentId, readAt: new Date().toISOString() };
      log.save(item);
    }
    const revision = job.result?.revision ?? job.payload.requestedRevision;
    const frameRange = (job.result?.frameRange ?? job.payload.frameRange) as { startFrame: number; endFrame: number } | undefined;
    let editorUrl: string | undefined;
    if (trial.proof && job.status === "succeeded" && typeof revision === "number" && frameRange) {
      const shift = trial.preparation.startFrame - trial.preparation.rootStartFrame;
      const editor = await call<{ editorUrl: string }>("get_editor_url", { ...context, production_run_id: run.id, revision,
        from_frame: frameRange.startFrame + shift, to_frame: frameRange.endFrame + shift });
      const url = new URL(editor.editorUrl);
      url.searchParams.set("unitProofJobId", job.id);
      url.searchParams.set("unitProofTicket", item.ticket);
      editorUrl = url.href;
    }
    const { work: _work, boundImages: _images, boundVideos: _videos, boundFonts: _fonts, ...payload } = job.payload;
    return { ticket: item.ticket, draftId: cmd.draftId, job: { ...job, payload }, editorUrl, receiptStatus: entry?.used ? "used"
      : entry && item.trialReadbacks?.[entry.key] ? "recorded" : "unconfirmed",
      readAt: entry && item.trialReadbacks?.[entry.key]?.readAt };
  }
  if (cmd.action === "prepare_unit_trial" || cmd.action === "render_unit_proof") {
    const ticketOrder = item.context as DirectorOrder & { inputs?: { units?: Array<{ draftId: string; error?: string }> } } | undefined;
    const order = handoffOrder(ticketOrder, cmd.draftId);
    const scope = order?.scope ?? item.scope;
    if (ticketOrder?.inputs?.units?.find(unit => unit.draftId === cmd.draftId)?.error)
      throw new Error("该单元领取失败，请按当前稿续派");
    if (item.sentTo !== cmd.agentId || item.reply || item.unavailableReason || scope.kind !== "frames"
      || order?.expectedHandoff !== "submit_comparison"
      || !await ticketOwner(item, cmd.agentId))
      throw new Error("范围校样须由在办试剪票的原视觉作者提交");
    const { view, action } = await currentTrialAction(item, order);
    const { startFrame, endFrame } = cmd.proofRange ?? scope;
    if (startFrame < scope.startFrame || endFrame > scope.endFrame || startFrame >= endFrame)
      throw new Error("校样帧段须为原票范围内的有效半开区间");
    const key = digest([item.ticket, cmd.action, cmd.operationId, ...(ticketOrder?.handoffUnits ? [order.draftId] : [])]);
    if (cmd.action === "prepare_unit_trial") {
      const draft = action.inputs.draft;
      if (draft?.mode === "full_reference" && !draft.referenceRequirement) throw new Error(missingDraftObservation);
      if (draft?.mode === "full_reference" && !item.progress?.some(progress => progress.referenceCheck?.draftId === order.draftId
        && progress.referenceCheck?.outcome === "confirmed")) throw new Error("请先在原视觉票交本稿的独立核对结论");
      const { timeline } = (await project()).snapshot;
      if (cmd.work.width !== timeline.width || cmd.work.height !== timeline.height || cmd.work.fps !== timeline.fps
        || typeof cmd.work.durationInFrames !== "number" || cmd.work.durationInFrames < cmd.rootStartFrame + endFrame - startFrame)
        throw new Error("试剪源码画幅、帧率或根范围与项目不符");
      const job = await call<{ id: string }>("register_trial_motion_work", {
        ...context, revision: view.revision, key, work: cmd.work
      });
      const preparation = { rootStartFrame: cmd.rootStartFrame, startFrame, endFrame, ...(ticketOrder?.handoffUnits ? { draftId: order.draftId } : {}) };
      if (item.trialPreparations?.[job.id] && !isDeepStrictEqual(item.trialPreparations[job.id], preparation))
        throw new Error("试剪操作号已用于不同根帧");
      (item.trialPreparations ??= {})[job.id] = preparation;
      log.save(item);
      return { prepareJobId: job.id };
    }
    const preparation = item.trialPreparations?.[cmd.prepareJobId];
    if (!preparation || ticketOrder?.handoffUnits && preparation.draftId !== order.draftId) throw new Error("固定源码须来自本票的当前单元");
    const original = await productionPhase("proof.read_source_receipt", () => call<JobRecord>("track_job", { job_id: cmd.prepareJobId }));
    if (original.status !== "succeeded" || original.result?.kind !== "motion_work")
      throw new Error("固定源码尚未就绪，先读取原任务");
    const range = cmd.proofRange ?? preparation;
    if (range.startFrame < preparation.startFrame || range.endFrame > preparation.endFrame)
      throw new Error("校样帧段超出固定源码准备范围");
    const job = await call<{ id: string }>("render_trial_motion_proof", {
      ...context, revision: view.revision, key, workId: original.result.workId, definitionHash: original.result.definitionHash,
      frameRange: {
        startFrame: preparation.rootStartFrame + range.startFrame - preparation.startFrame,
        endFrame: preparation.rootStartFrame + range.endFrame - preparation.startFrame
      }
    });
    observeProductionTarget({ jobId: job.id, revision: view.revision });
    (item.trialProofs ??= {})[job.id] = original.id;
    log.save(item);
    const { editorUrl } = await call<{ editorUrl: string }>("get_editor_url", {
      ...context, production_run_id: run.id, revision: view.revision, from_frame: range.startFrame, to_frame: range.endFrame
    });
    const proofUrl = new URL(editorUrl);
    proofUrl.searchParams.set("unitProofJobId", job.id);
    proofUrl.searchParams.set("unitProofTicket", item.ticket);
    return { proofJobId: job.id, editorUrl: proofUrl.toString() };
  }
  if (cmd.action === "progress") {
    const { action, ticket, agentId, ...input } = cmd;
    const { operationId } = input;
    const id = digest([ticket, operationId]);
    if (item.sentTo !== agentId || item.unavailableReason) throw new Error("阶段进展须由原票实际收件人交回");
    const existing = item.progress?.find(progress => progress.id === id);
    let acquisitionJobId = existing?.acquisitionJobId;
    if (existing) {
      const { sentTo, acquisitionJobId: savedJob, ...record } = existing;
      if (!isDeepStrictEqual(record, { ...input, id })) throw new Error("同一阶段编号已有不同原件");
    } else {
      if (item.reply || !managed.includes(item)) throw new Error("阶段进展需要正在办理的原票");
      if (!await ticketOwner(item, agentId))
        throw new Error("阶段进展须由现任作者提交");
      if (input.referenceCheck) {
        const check = input.referenceCheck;
        const order = handoffOrder(item.context as DirectorOrder | undefined, check.draftId);
        if (order?.expectedHandoff !== "submit_comparison" || order.draftId !== check.draftId || input.revision !== item.revision)
          throw new Error("独立核对须绑定本票当前冻结稿");
        const { action } = await currentTrialAction(item, order);
        const draft = action.inputs.draft!;
        if (draft.mode === "full_reference" && !draft.referenceRequirement) throw new Error(missingDraftObservation);
        const { id, sourceSha256, startMs, endMs } = draft.reference;
        const refs = input.refs ?? [];
        const reference = { referenceId: id, sourceSha256, range: { startMs, endMs } };
        if (check.outcome === "confirmed" && !item.progress?.some(progress => progress.referenceCheck?.draftId === draft.id
          && progress.referenceCheck.outcome === "observed")) throw new Error("请先记录读稿前的本人观察");
        if (draft.referenceRequirement === "visual") {
          if (check.mode !== "sampled_frames") throw new Error("纯视觉核对须引用本人帧页");
          // 修回稿可引用本人此前实际看的同一原段，结论仍需绑定新稿。
          const priorDraft = run.unitHandoffs?.slice().reverse().flatMap(event => event.action === "submit_draft"
            && event.draft.id !== draft.id && event.draft.sceneId === draft.sceneId && event.draft.unitId === draft.unitId
            ? [event.draft] : [])[0];
          const priorRefs = priorDraft?.reference.id === id && priorDraft.reference.sourceSha256 === sourceSha256
            && priorDraft.reference.startMs === startMs && priorDraft.reference.endMs === endMs
            ? tickets.filter(previous => previous.sentTo === agentId && previous.assignmentId === item.assignmentId)
              .flatMap(previous => previous.progress?.filter(progress => progress.referenceCheck?.draftId === priorDraft.id)
                .flatMap(progress => progress.refs ?? []) ?? []) : [];
          await requireFramePageCoverage(task.workspace, refs, { ticket, projectId: run.projectId, runId: item.runId,
            revision: item.revision, agentId, assignmentId: item.assignmentId, draftId: draft.id,
            sceneId: draft.sceneId, unitId: draft.unitId, pass: "visual" },
            { sourceId: id, sourceVersion: sourceSha256 }, check.outcome === "confirmed" ? { start: startMs, end: endMs } : undefined,
            priorRefs.length ? { refs: priorRefs, owner: { projectId: run.projectId, runId: item.runId, agentId,
              assignmentId: item.assignmentId, draftId: priorDraft!.id, pass: "visual" } } : undefined);
        } else {
          if (check.mode !== "original_speed") throw new Error("本票要求原速核看完整采用段");
          const creativeRefs = draft.template && "research" in draft.template ? draft.template.research.watchEvidence.evidenceRefs : [];
          await requireReferencePlayback(task.workspace, reference, refs.filter(ref => !creativeRefs.includes(ref)));
        }
        for (const excerpt of check.playbackExcerpts ?? []) {
          if (!refs.includes(excerpt.evidenceRef)) throw new Error("短段播放须引用本人回执");
          await requireReferencePlayback(task.workspace, { ...reference, range: excerpt.range }, [excerpt.evidenceRef], true);
        }
      }
      if (input.deviationRequest && (!input.needsDecision || item.responsibility !== "creative_research" || item.runId !== run.id)) {
        throw new Error("改编申请须由本次制作的原创意作者在原票提交待决进展");
      }
      if (input.researchOutcome && (item.responsibility !== "creative_research" || item.runId !== run.id
        || ["blocked", "adaptation_pending"].includes(input.researchOutcome.status) && !input.needsDecision)) {
        throw new Error("原创意作者在本票报告研究结果，阻断和改编待决须交导演处理");
      }
      const parent = entries.find(entry => entry.progress.id === input.replyToProgressId);
      if (input.replyToProgressId && (!parent || !recipients(parent.item, parent.progress).includes(agentId)
        || (item.context as DirectorOrder | undefined)?.visualTask?.kind === "inspect_material" && !parent.progress.sentTo?.includes(agentId)
        || input.revision !== parent.progress.revision)) throw new Error("回复须引用本作者收到的同版进展");
      if (input.findingId && ![...(run.editorialReview?.findings ?? []),
        ...(run.editorialReviewHistory ?? []).flatMap(review => review.findings)].some(finding => finding.id === input.findingId))
        throw new Error("阶段进展须引用本次制作已登记的问题");
      if (!input.replyToProgressId || input.assetId) {
        const { snapshot } = await call<{ snapshot: { assets: Array<{ id: string; status: string }> } }>("read_project", {
          project_id: run.projectId, revision: input.revision
        });
        if (input.assetId && !snapshot.assets.some(asset => asset.id === input.assetId && asset.status === "ready"))
          throw new Error("阶段素材必须在所报版本中可用");
      }
      if (input.acquisition) {
        if (item.responsibility !== "asset_sourcing" || input.assetId) throw new Error("仅素材作者可在原票提交待获取素材");
        const job = await call<{ id: string }>("acquire_media_asset", { project_id: run.projectId,
          base_revision_id: input.revision, asset_candidate_id: input.acquisition.candidateId,
          source_range_ms: input.acquisition.sourceRangeMs, idempotency_key: `progress-${id}` });
        acquisitionJobId = job.id;
        if (!acquisitionJobId) throw new Error("素材获取没有返回原 Job");
      }
      (item.progress ??= []).push({ ...input, id, acquisitionJobId });
      log.save(item);
    }
    return { ticket, progressId: id, acquisitionJobId, recorded: "progress" as const };
  }
  if (cmd.action === "watch_returned_job") {
    const index = item.deliveryResults?.findIndex(result => result?.jobId === cmd.jobId) ?? -1;
    if (index < 0) throw new Error("作业须来自原票已登记的工程回件");
    if (!(item.watchedJobs ?? []).includes(cmd.jobId)) {
      const operationId = `watch-${digest([item.ticket, cmd.jobId])}`;
      if (!run.watchedJobs?.some(job => job.jobId === cmd.jobId)) {
        const nextAction = (item.context as DirectorOrder | undefined)?.expected ?? "把原作业结果交回主导演和原作者";
        await call("update_production_run", { ...context, action: "watch_job", expected_audit_version: run.auditVersion,
          operation_id: operationId, job_id: cmd.jobId, job_scope: toolScope(item.scope), assignment_id: item.assignmentId,
          required: deliveryJobRequired(item.deliveries?.[index]), next_action: nextAction });
      }
      (item.watchedJobs ??= []).push(cmd.jobId);
      log.save(item);
    }
    return { ticket: item.ticket };
  }
  if (cmd.action === "sent" && !managed.includes(item) && !item.sentTo) throw new Error("旧自动委托仅供审计，请由现任导演签发");
  if (cmd.action === "agent_completed") {
    const result = recordCompletion(item, cmd);
    log.save(item);
    // 宿主消息只记录送达。正式原件仍由作者提交，再由原对账流程登记。
    return result;
  }
  if (cmd.action === "completion_notified") {
    if (!item.completion || item.completion.eventId !== cmd.eventId) throw new Error("通知回执须对应原完成事件");
    if (!!item.completion.finalMessageReceivedAt === cmd.finalMessageReceived && !item.completion.notifiedAt) {
      item.completion.notifiedAt = new Date().toISOString();
      log.save(item);
    }
    return { ticket: item.ticket, completion: item.completion };
  }
  if (cmd.action === "reconcile") {
    if (!item.sentTo || (!item.reply && !item.unitReturns)) throw new Error("先确认实际送达与作者回件");
    await productionPhase("submit_pending_deliveries", () => submitPendingDeliveries(item, log, run.projectId, call, target.head.rootPath));
    const work = deriveAuthorWorkState(item);
    if (item.completion && work.status === "released" && work.reconciliation !== "pending") {
      item.completion.reconciledAt ??= new Date().toISOString();
      log.save(item);
    }
    return { ticket: item.ticket, deliveries: deliverySummary(item), targetResults: targetResults(item) };
  }
  if (cmd.action === "returned") return freezeAuthorReturn(cmd, item, log, async () => {
    const view = await call<View>("read_production_status", { ...context, view: "coordination" });
    const ids = cmd.handling?.flatMap(entry => entry.resolution.kind === "job" ? [entry.resolution.jobId] : []) ?? [];
    const jobs = await Promise.all(ids.map(id => call<JobRecord>("track_job", { job_id: id })));
    return { scenes: view.sceneHandoffs, jobs: jobs.filter(job => job.projectId === run.projectId), director: projectDirector((await project()).snapshot, run) };
  }, async () => (await call<{ snapshot: ProjectSnapshot }>("read_project", {
    project_id: run.projectId, revision: item.revision
  })).snapshot.timeline.fps);
  if (cmd.action === "sent" && !item.needsAssignment && !item.sentTo) {
    if (!await ticketOwner(item, cmd.agentId)) throw new Error("委托收件人已接替或委托范围已变化");
  }
  if (cmd.action === "sent" && cmd.attemptId && item.dispatchAttempt?.id !== cmd.attemptId)
    throw new Error("送达回执须对应原发送尝试");
  if (cmd.action === "sent" && !item.sentTo && item.dispatchAttempt && wake?.authorWake === "native") {
    item.nativeRecipient = await nativeDispatchIdentity({ ...item.dispatchAttempt, ticket: item.ticket,
      taskName: taskNameFor(item), agentId: cmd.agentId });
  }
  const receipt = await recordReceipt(cmd, item, log, run, call);
  return cmd.action === "sent" ? { ...receipt, ...selectDispatch() } : receipt;
}

export async function advanceProduction(task: Task, command: Command, call: Call, hash?: HashOpenedMedia) {
  const directory = join(resolve(task.workspace), "production-dispatch");
  if (command.action === "open") await mkdir(directory, { recursive: true });
  else if (!await stat(join(directory, "host-dispatch.sqlite")).catch(() => undefined)) throw new Error("请先用 open 建立制作任务");
  for (let attempt = 0; ; attempt++) {
    try {
      if (command.action === "next") await collectHookCompletions(task, directory, call);
      const inspection = command.action === "issue" ? await inspectBeforeIssue(task, command, directory, call, hash).catch(error => {
        // 核验期间另一宿主可能已出票，事务内先认原票，再处理本次文件错误。
        if (error instanceof MaterialInspectionError) return error;
        throw error;
      }) : undefined;
      const writesRead = command.action === "read" && !!command.unitReturnId && !!call.hostTurn;
      const log = new HostDispatchLog(directory, command.action === "next" || command.action === "read" && !writesRead);
      try {
        const result = await step(task, command, directory, log, call, inspection);
        if (command.action !== "next" && (command.action !== "read" || writesRead))
          await productionPhase("host_dispatch.write", () => log.commit());
        return result;
      } finally { log.close(); }
    } catch (error) {
      if (!attempt && error instanceof InspectionChanged) continue;
      if (attempt < 2 && error instanceof HostDispatchConflict) continue;
      if (command.action === "issue" && error instanceof MaterialInspectionError)
        throw new Error(`导演票 ${command.sourceTicket} 第 ${command.deliveryIndex + 1} 项。${error.message}`, { cause: error });
      throw error;
    }
  }
}
