import { isDeepStrictEqual } from "node:util";
import { referenceTemplateSchema } from "../../../packages/contracts/src/production-unit-handoff.js";
import { motionOnSuccessSchema } from "../../../packages/contracts/src/motion-continuation.js";
import { motionAuthoringRequestSchema, motionAuthoringTargetSchema, type MotionAuthoringSceneTarget } from "../../../packages/contracts/src/motion-authoring.js";
import { motionRootRangeAtProjectRange } from "../../../packages/contracts/src/frame-rate.js";
import type { MotionAuthoringTreatmentInput } from "@videocut/contracts";
import { readRuntimeConfig } from "@videocut/project-overview";
import { AUTHORED_MOTION_MANIFEST_CONTRACT, authoredMotionInputFields } from "../../../packages/contracts/src/authored-motion-manifest-v1.js";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { commandReceipt, motionJobReceipt } from "./command-receipt.js";
import { hyperframesContract } from "../../../packages/motion-work/src/hyperframes-contract.js";
import { toolErrorResult } from "./tool-error.js";
import { objectResourceCapabilities } from "../../../packages/media-intelligence/src/object-resources/index.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { EditingApplication } from "@videocut/application";
import { MOTION_SOURCES } from "../../../packages/motion-work/src/catalog.js";
import { motionSubmissionSchema, motionFrameRangeSchema, motionReviewFields } from "../../../packages/motion-work/src/schema.js";
import { inspectMotionReferenceViaRuntime } from "./motion-reference-client.js";
import { listMotionFonts } from "../../../packages/motion-work/src/fonts.js";
import { MOTION_ENGINE_VERSION } from "../../../packages/motion-work/src/compiler.js";
import { frozenMotionBundleSchema, importMotionBundle, readFrozenMotionWork } from "../../../packages/edit-application/src/motion-input.js";
import { prepareReferencePackage, readFrozenAuthorRequest } from "../../../packages/edit-application/src/opendesign-reference-package.mjs";
import { readReferenceDecision } from "../../../packages/edit-application/src/reference-comparison.js";
import { readUnitHandoff, requiresVisualReferenceUnits, unitHandoffDeliveryIssues } from "../../../packages/edit-application/src/production-unit-handoff.js";
import { productionUnitModeSchema } from "../../../packages/contracts/src/production-unit-handoff.js";
import { MotionAuthoringCoordinationError } from "../../../packages/edit-application/src/motion-coordination-error.js";
import { DomainError } from "@videocut/domain";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";

const handoffReferenceSchema = z.object({ id: z.string().min(1), sourceSha256: z.string().min(1),
  usage: z.enum(["study", "adopted"]), purpose: z.string().min(1) }).strict();
const referenceMappingSchema = z.object({ ...referenceTemplateSchema.shape, referenceId: z.string().min(1).describe("对应本场已采用参考的 ID；来源指纹使用场面 references 中对应记录"),
  referenceKind: z.enum(["creative", "motion"]).optional().describe("参考类型；同一 ID 同时对应创意和机制时必须填写"),
  unitId: z.string().trim().min(1).optional(), use: z.enum(["primary", "support"]).optional(),
  researchDecisionId: z.string().min(1), startMs: z.number().finite().nonnegative(), endMs: z.number().finite().positive(),
  targetRole: z.string().min(1), treatment: z.string().min(1), preserveRelation: z.string().optional().describe("需要保留的原参考关系"),
  targetRange: z.object({ startFrame: z.number().int().nonnegative(), endFrame: z.number().int().positive() }).strict().optional()
    .describe("ready 场面的采用参考必填场面内成片半开帧范围；pending 场面可暂缺") }).strict().partial();
const performanceSchema = z.object({
  mode: z.enum(["continuous_motion", "quiet_observation", "direct_cut"]),
  openingState: z.string(), primaryRole: z.string(), retainedRoles: z.array(z.string()), respondingRoles: z.array(z.string()),
  handoffRole: z.string().optional(),
  handoffTo: z.object({ unitId: z.string().trim().min(1), role: z.string().trim().min(1) }).strict().optional()
    .describe("确有跨单元接力时填写相邻单元和接收角色"),
  stages: z.array(z.object({ phase: z.enum(["entry", "anticipation", "build", "key_moment", "result", "settle", "exit"]),
    startFrame: z.number().int().nonnegative(), endFrame: z.number().int().positive(), action: z.string(), visibleRoles: z.array(z.string()) }).strict()).optional(),
  quietPurpose: z.string().optional(), transitionPurpose: z.string().optional()
}).strict().partial().describe("本单元的完整演出和观看关系；缺项保留待补");
const handoffSceneSchema = z.object({
  sceneId: z.string().min(1), status: z.enum(["ready", "pending"]),
  references: z.array(z.object({ kind: z.enum(["creative", "motion"]), id: z.string().min(1), sourceSha256: z.string().min(1),
    startMs: z.number().nonnegative(), endMs: z.number().positive(), purpose: z.string().min(1) }).strict()).optional(),
  resourceIds: z.array(z.string().min(1)).optional(),
  visualRoles: z.array(z.object({ role: z.string().min(1),
    referenceFunction: z.string().min(1), usage: z.string().min(1),
    assetIds: z.array(z.string().min(1)).describe("本对象使用的项目素材 ID；工具自动收集文件，无素材时填空数组。"), sourceRanges: z.array(z.object({ assetId: z.string().optional(),
      startMs: z.number().nonnegative(), endMs: z.number().positive() }).strict()).optional() }).strict()).optional(),
  visualPlan: z.object({ primaryRoles: z.array(z.string().min(1)).optional(),
    units: z.array(z.object({
      id: z.string().trim().min(1), title: z.string().trim().min(1),
      startFrame: z.number().int().nonnegative(), endFrame: z.number().int().positive(),
      mode: productionUnitModeSchema,
      creativeDecisionId: z.string().trim().min(1).optional(),
      creativeDraftId: z.string().trim().min(1).optional(),
      handoffReceiptId: z.string().trim().min(1).optional(),
      performance: performanceSchema.optional(),
      restage: z.object({ resourceId: z.string().trim().min(1), sourceMs: z.number().finite().nonnegative().optional(),
        projectFrame: z.number().int().nonnegative() }).strict().optional()
        .describe("本片对照证据，填写原片毫秒和本片帧；完整迁移使用同状态及连续过程视频")
    }).strict()).optional(),
    researchLayers: z.array(z.object({ level: z.enum(["overallVisual", "sceneComposition", "motionMechanisms"]),
      researchDecisionId: z.string().trim().min(1), designExcerpt: z.string().trim().min(1)
        .describe("视觉作者写入本场导演稿的原文，说明这一层研究如何用于本片") }).strict()).optional(),
    referenceMappings: z.array(referenceMappingSchema).optional(),
    composition: z.object({ opening: z.string().optional(), primarySubject: z.string().optional(), supportingSubjects: z.array(z.string()).optional(),
      spatialRelations: z.array(z.object({ roles: z.array(z.string()), relation: z.string() }).strict()).optional(),
      textAndGraphics: z.string().optional(), ending: z.string().optional() }).strict().optional(),
    sequence: z.array(z.object({ unitId: z.string().trim().min(1).optional(), purpose: z.string().optional(), subjects: z.array(z.string()).optional(), action: z.string().optional(),
      retainedElements: z.array(z.string()).optional(), transition: z.string().optional() }).strict()).optional(),
    attentionPath: z.array(z.string()).optional(),
    odBoundaries: z.object({ locked: z.array(z.string()).optional(), adjustable: z.array(z.string()).optional(), escalation: z.string().optional() }).strict().optional()
  }).strict().optional(),
  process: z.string().optional(), preserve: z.array(z.string()).optional(), adapt: z.array(z.string()).optional()
}).strict();

export function registerMotionTools(server: McpServer, application: EditingApplication, projectIdFrom: (value?: string) => string) {
  const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
  const failure = toolErrorResult;
  server.registerTool("read_motion_capabilities", {
    title: "读取受管动画能力与字体", description: "只读查询当前动画引擎、HTML 合同与固定运行库及随Runtime发布的字体。fontBindings用槽名映射fontId；平台校验文件并在作者初始化前加载，源码使用vfc.fonts[槽位]的family、weight、style，不自行加载字体或联网。新增字体需要发布新版Runtime。",
    inputSchema: {}, annotations: { readOnlyHint: true }
  }, async () => { try { return result({ engineVersion: MOTION_ENGINE_VERSION, authoredManifestContract: AUTHORED_MOTION_MANIFEST_CONTRACT,
    authoredManifestSchema: toJsonSchemaCompat(authoredMotionInputFields),
    authoredManifestRules: ["阶段命令根据实际源码填写 sourceFile、sourceSha256 和 authorSubmissionId", "readyRanges 和 changedRanges 均使用作品根帧半开范围，结束帧不得超出完整作品", "画布宽高为偶数，作品输出体积须在安全整数范围内", "视频源毫秒范围与作品帧范围按作品 fps 对应，允许毫秒取整及不足一帧余量", "源码声明的图片和视频槽必须有绑定，根合成规格与作品一致"],
    html: hyperframesContract, fonts: listMotionFonts(), objectResources: objectResourceCapabilities,
    videoBindings: { maxSlots: null, clock: "work_root", playback: "normal_speed_muted", description: "不设作品视频选段总数上限；每槽固定源身份、哈希、源范围和作品帧范围。分块串行解码并复用缓存，真实资源不足明确失败，不删减选段或静默降质；解码块预算不等于浏览器总内存预算。" },
    fontBindingExample: { title: "noto-sans-sc-bold" }, execution: "仅使用已登记本地字体；通过fontBindings声明，props.fonts由平台注入。配色、描边与帧驱动动效由作者生成，不要求花字模板。理想字体未收录不是平台故障：主任务控制流程，未被用户锁定时由原视觉作者选择合法字体并记录；用户锁定且无法满足时再展示工作台预览并回询。不报工单。已登记原件缺失、变更或加载失败仍明确报错。" }); } catch (error) { return failure(error); } });
  server.registerTool("inspect_motion_reference", {
    title: "查看在线动效参考", description: "在独立浏览器只读查看四个来源的公开页面。先返回预览索引和页面截图，再通过 preview_index 连续采样一个动效；不下载媒体，不跨越登录、验证或付费限制。",
    inputSchema: { source_url: z.string().url(), preview_index: z.number().int().nonnegative().max(300).optional(), sample_duration_ms: z.number().int().min(1000).max(20000).default(6000) }, annotations: { readOnlyHint: true }
  }, async ({ source_url, preview_index, sample_duration_ms }) => { try {
    const { images, ...evidence } = await inspectMotionReferenceViaRuntime(source_url, preview_index, sample_duration_ms);
    return { content: [...result({ ...evidence, samples: images.map(({ elapsedMs }) => ({ elapsedMs })) }).content, ...images.map((item) => ({ type: "image" as const, mimeType: "image/png", data: item.data }))] };
  } catch (error) { return failure(error); } });
  const prepare_motion_handoff = server.registerTool("prepare_motion_handoff", {
    title: "准备场面制作交付",
    description: "固定当前导演稿、时间资料、真实素材和采用参考。导演稿「发给 OD 的完整请求」先写共用要求，再用三级标题「场面 <实际SceneID>」分场，写入对应场面 odBoundaries.locked 原文。每个主要单元的 performance 写入口、主体、保持与响应及接管；连续运动写项目帧内的入口、发展、结果、出口，安静观察或直接剪接说明目的。完整解说新片使用 full_reference，关联原稿、接件回执和可解码的同状态及连续过程对照视频；primary 覆盖单元，其他采用以 support 定位。sequence.unitId 关联演出，researchLayers 关联研究；缺项按场返回待补。",
    inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(),
      production_run_id: z.string().min(1).optional().describe("完整解说新片正式组包须提供当前 Run，逐单元核对视觉接件回执"),
      operation_id: z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/u).optional(),
      brief_path: z.string().min(1),
      timing_plan_path: z.string().min(1), selected_scene_ids: z.array(z.string().min(1)).min(1),
      assets: z.array(z.object({ id: z.string().min(1), path: z.string().optional(), purpose: z.string().min(1),
        sourceStartMs: z.number().nonnegative().optional(), sourceEndMs: z.number().positive().optional() }).strict()).optional(),
      creative: z.array(handoffReferenceSchema).optional(), motion: z.array(handoffReferenceSchema).optional(),
      references: z.array(z.object({ id: z.string().min(1), usage: z.enum(["study", "adopted"]), purpose: z.string().min(1),
        files: z.array(z.object({ path: z.string().min(1), deliveredPath: z.string().min(1) }).strict()).min(1) }).strict()).optional(),
      scenes: z.array(handoffSceneSchema).min(1) }
  }, async ({ project_id, base_revision_id, production_run_id, operation_id, brief_path, timing_plan_path, selected_scene_ids, assets, creative, motion, references, scenes }) => { try {
    const projectId = projectIdFrom(project_id), current = application.readProject(projectId);
    const inputHash = createHash("sha256").update(JSON.stringify([base_revision_id, production_run_id, brief_path, timing_plan_path,
      selected_scene_ids, assets, creative, motion, references, scenes])).digest("hex");
    const handoffId = operation_id ? createHash("sha256").update(operation_id).digest("hex") : randomUUID();
    const output = join(current.snapshot.project.rootPath, "reports", "motion-handoffs", handoffId);
    const receiptPath = join(output, "operation-receipt.json");
    if (operation_id) {
      const existing = await readFile(receiptPath, "utf8").catch(error => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (existing) {
        const receipt = JSON.parse(existing);
        if (receipt.inputHash !== inputHash) throw new Error("组包操作号已用于其他输入");
        return result(receipt.value);
      }
    }
    if (current.revision.number !== base_revision_id) throw new Error("项目 Revision 已变化，请读取当前项目后准备交付");
    if (!production_run_id && scenes.some(scene => scene.status === "ready" && scene.visualPlan?.units?.length)) {
      throw new DomainError("含逐单元创意交件的正式组包需要当前制作 Run", "PRODUCTION_UNIT_HANDOFF_RUN_REQUIRED");
    }
    const report = production_run_id ? await application.readSkillExecutionReport({ projectId, runId: production_run_id }) : undefined;
    const fullCreation = report && requiresVisualReferenceUnits(report, current.snapshot);
    await mkdir(output, { recursive: true });
    const snapshotPath = join(output, "project-snapshot.json");
    await writeFile(snapshotPath, JSON.stringify(current), "utf8");
    const trialReferences: NonNullable<typeof references> = [];
    const creativeReferences = new Map((creative ?? []).map(entry => [entry.id, entry]));
    const motionReferences = new Map((motion ?? []).map(entry => [entry.id, entry]));
    const resolvedScenes = scenes.map(scene => {
      const units = scene.visualPlan?.units;
      const projectScene = current.snapshot.scenes.find(item => item.id === scene.sceneId);
      if (!report || !units || !projectScene || scene.status !== "ready" || !selected_scene_ids.includes(scene.sceneId)) return scene;
      const resourceIds = new Set(scene.resourceIds);
      const sceneReferences = [...(scene.references ?? [])];
      const mappings = [...(scene.visualPlan?.referenceMappings ?? [])];
      const resolvedUnits = units.map(unit => {
        const state = readUnitHandoff(report, current.snapshot, projectScene, unit.id);
        const rejectUnit = (code: string, message: string): never => {
          throw new MotionAuthoringCoordinationError([{ code, state: "pending",
            scope: { kind: "frames", startFrame: unit.startFrame, endFrame: unit.endFrame },
            relatedDecisionIds: state.draft ? [state.draft.creativeDecisionId] : [], relatedObjectIds: [scene.sceneId],
            assignmentId: state.assignmentId, message: `场面 ${scene.sceneId} 单元 ${unit.id}：${message}`,
            nextAction: "按当前原稿、接件与视觉设计重新组包" }]);
        };
        if (state.status !== "accepted" || state.receipt.id !== unit.handoffReceiptId || !state.draft)
          return rejectUnit(state.status === "waiting_for_draft" ? "VISUAL_UNIT_HANDOFF_DRAFT_REQUIRED"
            : state.status === "returned" ? "VISUAL_UNIT_HANDOFF_RETURNED" : state.status === "accepted"
              ? "VISUAL_UNIT_HANDOFF_MISMATCH" : "VISUAL_UNIT_HANDOFF_REVIEW_REQUIRED", ("gap" in state ? state.gap : undefined) ?? state.nextAction);
        const draft = state.draft;
        const accepted = state.receipt;
        const frozenUnit = draft.mode === "full_reference" ? { creativeDraftId: draft.id, creativeDecisionId: draft.creativeDecisionId,
          manuscriptSha256: draft.sha256, comparisonId: accepted.comparisonId, reviewId: accepted.reviewId } : {};
        if (draft.mode === "full_reference") {
          const source = draft.reference;
          const decision = report.creativeDecisions.find(item => item.id === source.researchDecisionId);
          if (!decision || !draft.template) throw new Error("单元缺少正式创意研究");
          const observations = (decision.researchReferences ?? []).filter(item => item.id === source.id
            && item.kind === source.kind && item.sourceSha256 === source.sourceSha256
            && item.startMs !== undefined && item.endMs !== undefined
            && item.startMs < source.endMs && source.startMs < item.endMs);
          const preserveRelation = draft.adoptedRelation
            ?? observations.map(item => `${item.startMs}–${item.endMs} 毫秒 ${item.observedRelation}`).join("\n");
          const primaryIndexes = mappings.flatMap((item, index) => item.unitId === unit.id && item.use === "primary" ? [index] : []);
          if (primaryIndexes.length !== 1)
            return rejectUnit("VISUAL_UNIT_PRIMARY_REFERENCE_MISSING", "需要恰好一条主参考映射");
          const mappingIndex = primaryIndexes[0]!;
          const proposed = mappings[mappingIndex]!;
          if (proposed.targetRange && (proposed.targetRange.startFrame !== draft.startFrame || proposed.targetRange.endFrame !== draft.endFrame)
            || proposed.referenceId && proposed.referenceId !== source.id || proposed.referenceKind && proposed.referenceKind !== source.kind
            || proposed.researchDecisionId && proposed.researchDecisionId !== source.researchDecisionId
            || proposed.startMs !== undefined && proposed.startMs !== source.startMs || proposed.endMs !== undefined && proposed.endMs !== source.endMs)
            return rejectUnit("VISUAL_UNIT_REFERENCE_MAPPING_MISMATCH", "主参考来源或目标帧段与当前接件不一致");
          for (const field of ["templateElements", "substitutions", "deviations"] as const) {
            if (proposed[field] !== undefined && !isDeepStrictEqual(proposed[field], draft.template[field]))
              return rejectUnit("VISUAL_UNIT_TEMPLATE_MISMATCH", "主参考模板与当前接件不一致");
          }
          const { targetRole, treatment } = mappings[mappingIndex]!;
          mappings[mappingIndex] = { ...draft.template, unitId: unit.id, use: "primary", targetRole, treatment, preserveRelation,
            researchDecisionId: source.researchDecisionId, referenceId: source.id, referenceKind: source.kind,
            startMs: source.startMs, endMs: source.endMs, targetRange: { startFrame: draft.startFrame, endFrame: draft.endFrame } };
          if (!sceneReferences.some(item => item.id === source.id && item.kind === source.kind
            && item.startMs === source.startMs && item.endMs === source.endMs)) {
            sceneReferences.push({ ...source, purpose: decision.rationale });
          }
          (source.kind === "creative" ? creativeReferences : motionReferences).set(source.id, { id: source.id, sourceSha256: source.sourceSha256, usage: "adopted", purpose: decision.rationale });
          resourceIds.add(draft.id);
          trialReferences.push({ id: draft.id, usage: "adopted", purpose: "原创意作者的冻结原稿",
            files: [
              { path: draft.path, deliveredPath: `references/unit-drafts/${draft.id}.md` },
              ...(draft.materialTrial ? [{ path: draft.materialTrial.path,
                deliveredPath: `references/unit-drafts/${draft.id}-trial${extname(draft.materialTrial.path)}` }] : [])
            ] });
        }
        const comparison = state.comparison;
        if (!comparison?.trialSource) {
          if (draft.mode !== "full_reference") return unit;
          const resourceId = accepted.comparisonId!;
          resourceIds.add(resourceId);
          trialReferences.push({ id: resourceId, usage: "adopted", purpose: "当前单元已接件的连续对照",
            files: [{ path: accepted.comparisonPath, deliveredPath: `references/unit-trials/${resourceId}/comparison.mp4` }] });
          return { ...unit, ...frozenUnit, restage: { resourceId, sourceMs: accepted.sourceMs, projectFrame: accepted.projectFrame } };
        }
        const trial = comparison.trialSource;
        const resourceId = comparison.id;
        const proof = application.trackJob(trial.proofJobId);
        const work = application.readSourceMotionWork(projectId, trial.workId, base_revision_id, trial.definitionHash).work;
        if (typeof proof.result?.previewPath !== "string" || proof.status !== "succeeded")
          throw new Error("本单元的同版校样不可读取，请回原视觉作者补齐");
        const folder = `references/unit-trials/${resourceId}`;
        trialReferences.push({ id: resourceId, usage: "adopted", purpose: "当前单元已接件的并排、校样和可编辑源",
          files: [
            { path: comparison.comparisonPath, deliveredPath: `${folder}/comparison.mp4` },
            { path: resolve(current.snapshot.project.rootPath, proof.result.previewPath), deliveredPath: `${folder}/proof.mp4` },
            { path: resolve(current.snapshot.project.rootPath, work.definitionPath), deliveredPath: `${folder}/source.json` }
          ] });
        resourceIds.add(resourceId);
        return { ...unit, ...frozenUnit, trialSource: { ...trial, resourceId },
          restage: { resourceId, sourceMs: accepted.sourceMs, projectFrame: accepted.projectFrame } };
      });
      return { ...scene, references: sceneReferences, resourceIds: [...resourceIds], visualPlan: { ...scene.visualPlan, units: resolvedUnits, referenceMappings: mappings } };
    });
    const manifest = await prepareReferencePackage({ projectId, revision: base_revision_id, projectSnapshot: snapshotPath,
      brief: brief_path, timingPlan: timing_plan_path, deliveryPrefix: `handoffs/${handoffId}`, freezeInputs: true, selectedSceneIds: selected_scene_ids, assets,
      creative: [...creativeReferences.values()], motion: [...motionReferences.values()], references: [...(references ?? []), ...trialReferences], scenes: resolvedScenes }, output);
    const manifestPath = join(output, "delivery-manifest.json");
    const manifestSha256 = createHash("sha256").update(await readFile(manifestPath)).digest("hex");
    if (report && (fullCreation || scenes.some(scene => scene.status === "ready" && scene.visualPlan?.units?.length))) {
      const latest = application.readProject(projectId);
      if (latest.revision.number !== base_revision_id) throw new DomainError("组包期间项目版本变化，请按当前输入重新准备", "PRODUCTION_AUDIT_CONFLICT");
      const liveReport = await application.readSkillExecutionReport({ projectId, runId: report.id });
      const issues = selected_scene_ids.flatMap(id => {
        const scene = latest.snapshot.scenes.find(item => item.id === id);
        const delivered = manifest.scenes?.find(item => item.sceneId === id);
        if (!fullCreation && !scenes.find(item => item.sceneId === id)?.visualPlan?.units?.length) return [];
        if (scene && delivered?.status === "ready") return unitHandoffDeliveryIssues(liveReport, latest.snapshot, manifest, scene, delivered);
        return [{ code: "VISUAL_SCENE_HANDOFF_NOT_READY", scope: { kind: "objects" as const, objectIds: [id] },
          state: "pending" as const, relatedDecisionIds: [], relatedObjectIds: [id],
          message: `「${scene?.title ?? id}」尚未具备正式交付：${delivered?.diagnostics?.join("、") || "本场待补"}`,
          nextAction: "读取本场接件状态，交回对应作者补齐，只选当前就绪场面准备正式包" }];
      });
      if (issues.length) throw new MotionAuthoringCoordinationError(issues);
    }
    const readySceneIds = manifest.scenes?.filter(scene => scene.status === "ready").map(scene => scene.sceneId) ?? [];
    // 未绑定 Run 的解说包可以检查素材，正式请求须在 Run 下确定范围。
    const authorRequest = current.snapshot.project.profile === "visual_explainer" && !report
      ? undefined : await readFrozenAuthorRequest(manifest, manifestPath, readySceneIds);
    const value = { projectId, inputRevision: base_revision_id, manifestPath, manifestSha256, selectedSceneIds: manifest.selectedSceneIds,
      ...(authorRequest ? { authorRequest: { ...authorRequest, manifestPath, manifestSha256, sceneIds: readySceneIds } } : {}),
      scenes: manifest.scenes, diagnostics: manifest.diagnostics,
      files: manifest.files.map(file => ({ path: file.deliveredPath, localPath: join(output, file.deliveredPath),
        sha256: file.sha256, requiredForRun: file.requiredForRun !== false, uses: file.uses })) };
    if (operation_id) {
      const temporary = `${receiptPath}.${randomUUID()}.tmp`;
      await writeFile(temporary, JSON.stringify({ inputHash, value }), "utf8");
      await rename(temporary, receiptPath);
    }
    return result(value);
  } catch (error) { return failure(error); } });
  const start_motion_authoring = server.registerTool("start_motion_authoring", {
    title: "启动阶段画面制作",
    description: "完整横屏或竖屏纯解说新片使用 target.action=whole_film，一次发送已采用的整片冻结稿及资料，阶段回件按场接回。新增画面从冻结稿取正文，省略 prompt。局部返修使用范围正文、新幂等键和 continue_from_run_id。完整解说新片的首次正式委托使用 whole_film。开工前复核本版每个主要单元的完整参考、实际采用的辅助机制和视觉锁定正文。沿这次委托的同一时钟接回阶段成果。",
    inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(), production_run_id: z.string().min(1),
      visual_treatment_ids: z.array(z.string().min(1)).min(1).optional(), target: motionAuthoringTargetSchema, opendesign_request: motionAuthoringRequestSchema, idempotency_key: z.string().min(1).max(120) }
  }, async ({ project_id, base_revision_id, production_run_id, visual_treatment_ids, target, opendesign_request, idempotency_key }) => { try {
    const job = await application.startMotionAuthoring({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, productionRunId: production_run_id,
      visualTreatmentIds: visual_treatment_ids, target, openDesignRequest: opendesign_request, idempotencyKey: idempotency_key });
    return result({ projectId: job.projectId, jobId: job.id, status: job.status, authoring: job.result?.authoring });
  } catch (error) { return failure(error); } });
  const wait_motion_authoring = server.registerTool("wait_motion_authoring", {
    title: "等待阶段画面制作结果",
    description: "按 sequence 接回阶段制作与采用结果。needs_reconfirmation 保留固定作品及 pendingRanges；rangeMappings 提供项目帧与作品根帧。指定 range_request 时读取该冻结版对应的 referenceComparisons。creativeBrief 是作者说明，仍须复看作品。超时表示暂无新进展。",
    inputSchema: { project_id: z.string().optional(), job_id: z.string().min(1), after_sequence: z.number().int().nonnegative().default(0), timeout_ms: z.number().int().min(0).max(30000).default(20000),
      range_request: z.object({ run_id: z.string().min(1), frozen_version: z.string().min(1), project_range: motionFrameRangeSchema }).strict().optional() },
    annotations: { readOnlyHint: true }
  }, async ({ project_id, job_id, after_sequence, timeout_ms, range_request }) => { try {
    const config = readRuntimeConfig(), projectId = projectIdFrom(project_id);
    const url = new URL(`/api/projects/${encodeURIComponent(projectId)}/motion-authoring/${encodeURIComponent(job_id)}/wait`, config.http.webOrigin);
    url.searchParams.set("afterSequence", String(after_sequence)); url.searchParams.set("timeoutMs", String(timeout_ms));
    const response = await fetch(url, { headers: { "x-videoflowcut-release-id": config.runtime.releaseId }, signal: AbortSignal.timeout(timeout_ms + 5000) });
    const value = await response.json() as { message?: string; error?: string; authoring?: { receipts?: Array<{ runId: string; frozenVersion: string; workId: string;
      definitionHash: string; authoringInputs?: MotionAuthoringTreatmentInput[];
      rangeMappings?: Array<{ projectRange: { startFrame: number; endFrame: number } }> }> } };
    if (!response.ok) throw new Error(value.message ?? value.error ?? `Runtime HTTP ${response.status}`);
    if (response.headers.get("x-videoflowcut-release-id") !== config.runtime.releaseId) throw new Error("RUNTIME_RELEASE_MISMATCH");
    if (!range_request) return result(value);
    const { run_id: runId, frozen_version: frozenVersion, project_range: projectRange } = range_request;
    const receipt = value.authoring?.receipts?.find(item => item.runId === runId && item.frozenVersion === frozenVersion);
    let covered = projectRange.startFrame;
    for (const { projectRange: range } of [...(receipt?.rangeMappings ?? [])].sort((a, b) => a.projectRange.startFrame - b.projectRange.startFrame)) {
      if (range.startFrame <= covered) covered = Math.max(covered, range.endFrame);
    }
    if (!receipt || covered < projectRange.endFrame) {
      throw new Error("返修范围不属于指定 Run 和冻结版本的已交回阶段");
    }
    const job = application.trackJob(job_id);
    if (job.projectId !== projectId || job.kind !== "motion_authoring") throw new Error("制作任务不属于当前项目");
    const target = job.payload.targetRange as { startFrame: number; sourceStartFrame: number };
    const work = application.readSourceMotionWork(projectId, receipt.workId, undefined, receipt.definitionHash).work;
    // 按原目标入点和作品帧率换算，避免阶段子段或不同帧率时沿用整段范围。
    const workRootRange = motionRootRangeAtProjectRange(target.sourceStartFrame + projectRange.startFrame - target.startFrame,
      target.sourceStartFrame + projectRange.endFrame - target.startFrame, work.fps, Number(job.payload.projectFps));
    const decisions = new Map((receipt.authoringInputs ?? []).map(({ adoptedDecisionRef: ref }) => [JSON.stringify(ref), ref]));
    const sceneIds = (job.payload.sceneTargets as MotionAuthoringSceneTarget[] | undefined)?.map(entry => entry.target.sceneId) ?? [job.payload.targetSceneId];
    const comparisons = await Promise.all([...decisions.values()].map(async ref => {
      const report = await application.readSkillExecutionReport({ projectId, runId: ref.productionRunId });
      const { referenceComparisons } = await readReferenceDecision(application, report, ref.decisionId);
      return referenceComparisons.filter(item => sceneIds.includes(item.identity.sceneId)
        && item.targetRange.startFrame < projectRange.endFrame && item.targetRange.endFrame > projectRange.startFrame);
    }));
    return result({ ...value, requestedRangeMapping: { runId, frozenVersion, projectRange, workRootRange }, referenceComparisons: comparisons.flat() });
  } catch (error) { return failure(error); } });
  server.registerTool("browse_motion_sources", { title: "在线动效来源", description: "返回已选的四个在线视觉参考库与访问入口，不下载整库，不表示已经观看预览。AE/Jitter 与开源组件均可作为视觉制作参考。", inputSchema: {}, annotations: { readOnlyHint: true } }, async () => result({ sources: MOTION_SOURCES, execution: "完整新制或主要视觉重做应主动检索并学习创意、美术和动效参考；本在线来源按需补充。通过 register_motion_work 登记完整 HyperFrames HTML，再按需使用 submit_motion_work 生成媒体；按实际观察记录布局、运动、节奏和适配依据。" }));
  server.registerTool("import_motion_bundle", {
    title: "导入固定动画源码包", description: "导入 Local Codex 固定的源码和作者清单，仅写受管输入；不创建素材、版本或生成任务。相同幂等键和相同包可重试。",
    inputSchema: { project_id: z.string().optional(), idempotency_key: z.string().min(1).max(160), bundle: frozenMotionBundleSchema }
  }, async ({ project_id, idempotency_key, bundle }) => { try {
    const id = projectIdFrom(project_id), root = application.readProject(id).snapshot.project.rootPath;
    return result(await importMotionBundle(root, id, idempotency_key, bundle));
  } catch (error) { return failure(error); } });
  server.registerTool("register_motion_work", {
    title: "登记固定动画源码作品",
    description: "校验并固定源码、资源、时钟和引擎，真实初始化取得事件，登记 workId；不捕帧、不编码、不创建视频素材。work 与 frozen_work 二选一。图片用 data-vfc-image-slot，视频用有稳定 id 的 data-vfc-video-slot；字体通过 fontBindings 固定发行原件，视频按完整作品根时钟静音执行。可提供已明确采用目标 on_success；采用冲突保留作品，读回冲突后重新确认。",
    inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(), idempotency_key: z.string().min(1).max(160), work: motionSubmissionSchema.optional(), frozen_work: z.object({ bundle_path: z.string().min(1), manifest_sha256: z.string().regex(/^[a-f0-9]{64}$/u) }).strict().optional(), on_success: motionOnSuccessSchema.optional() }
  }, async ({ project_id, base_revision_id, idempotency_key, work, frozen_work, on_success }) => { try {
    const id = projectIdFrom(project_id);
    if (Boolean(work) === Boolean(frozen_work)) throw new Error("work 与 frozen_work 必须且只能提供一个");
    const loaded = frozen_work ? await readFrozenMotionWork(application.readProject(id).snapshot.project.rootPath, frozen_work.bundle_path, frozen_work.manifest_sha256) : undefined;
    const registration = { projectId: id, baseRevision: base_revision_id, idempotencyKey: idempotency_key,
      work: loaded?.work ?? work!, inputBundle: loaded?.inputBundle, readyRanges: loaded?.readyRanges, onSuccess: on_success };
    return result(motionJobReceipt(application.registerMotionWork(registration)));
  } catch (error) { return failure(error); } });
  const register_visual_author_motion_work = server.registerTool("register_visual_author_motion_work", {
    title: "登记视觉作者直接制作的作品",
    description: "按本次制作任务和已采用清单登记视觉作者源码。整片目标自动读取各场计划和时间线，一次接回；局部目标需明确视觉计划及采用范围。返回原任务，使用 track_job 跟踪结果。",
    inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(), idempotency_key: z.string().min(1).max(160),
      production_run_id: z.string().min(1), visual_author_assignment_id: z.string().min(1), work: motionSubmissionSchema,
      target: z.union([z.object({ action: z.literal("whole_film"), manifest_sha256: z.string().regex(/^[a-f0-9]{64}$/u) }).strict(),
        z.object({ action: z.literal("range"), visual_treatment_ids: z.array(z.string().min(1)).min(1), on_success: motionOnSuccessSchema, supersedes_job_id: z.string().min(1).optional() }).strict()]) }
  }, async ({ project_id, base_revision_id, idempotency_key, production_run_id, visual_author_assignment_id, work, target }) => { try {
    const projectId = projectIdFrom(project_id);
    const productionOrigin = { method: "visual_author" as const, runId: production_run_id, assignmentId: visual_author_assignment_id,
      ...(target.action === "range" && target.supersedes_job_id ? { supersedesJobId: target.supersedes_job_id } : {}) };
    const common = { projectId, baseRevision: base_revision_id, idempotencyKey: idempotency_key, work, productionOrigin };
    const job = target.action === "whole_film"
      ? await application.registerWholeFilmVisualAuthorMotionWork({ ...common, manifestSha256: target.manifest_sha256 })
      : await application.registerVisualAuthorMotionWork({ ...common, visualTreatmentIds: target.visual_treatment_ids, onSuccess: target.on_success });
    return result(motionJobReceipt(job));
  } catch (error) { return failure(error); } });
  server.registerTool("submit_motion_work", {
    title: "按固定作品生成媒体",
    description: "只接受已登记的 work_id；按同一源码、固定资源和实际引擎生成真实媒体，按完整输出及临时工作区的真实磁盘需求预检。frame_range 为完整作品 fps 的根半开区间；默认生成范围校样，output_intent=asset 登记正式派生媒体；省略范围生成完整媒体。生成媒体不修改 Cue 的 workId，不自动生成合成预览。",
    inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(), idempotency_key: z.string().min(1).max(160), work_id: z.string().min(1), definition_hash: z.string().regex(/^[a-f0-9]{64}$/u).optional(), frame_range: motionFrameRangeSchema.optional(), output_intent: z.enum(["proof", "asset"]).optional(), proof_job_id: z.string().optional() }
  }, async ({ project_id, base_revision_id, idempotency_key, work_id, definition_hash, frame_range, output_intent, proof_job_id }) => { try {
    return result(motionJobReceipt(application.submitMotionBake({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, idempotencyKey: idempotency_key, workId: work_id, definitionHash: definition_hash, frameRange: frame_range, outputIntent: output_intent, proofJobId: proof_job_id })));
  } catch (error) { return failure(error); } });
  server.registerTool("read_motion_work", {
    title: "读取固定源码作品",
    description: "按 work_id 读取唯一作品身份、完整时钟、绑定、事件和可用范围；任务进度使用 track_job。不会返回整份 HTML 或修改工程。",
    inputSchema: { project_id: z.string().optional(), work_id: z.string().min(1), revision: z.number().int().positive().optional(), definition_hash: z.string().regex(/^[a-f0-9]{64}$/u).optional() }, annotations: { readOnlyHint: true }
  }, async ({ project_id, work_id, revision, definition_hash }) => { try { return result(application.readSourceMotionWork(projectIdFrom(project_id), work_id, revision, definition_hash)); } catch (error) { return failure(error); } });
  server.registerTool("inspect_motion_frames", {
    title: "检查源码作品指定帧",
    description: "以正式引擎检查固定作品根帧，比较顺序、同页回跳与干净页结果；不编码视频、不创建素材或编辑版本。返回 Job，结果仅代表实际检查的帧。",
    inputSchema: { project_id: z.string().optional(), revision: z.number().int().positive(), work_id: z.string().min(1), definition_hash: z.string().regex(/^[a-f0-9]{64}$/u).optional(), frames: z.array(z.number().int().nonnegative()).min(1), idempotency_key: z.string().min(1).max(160) }
  }, async ({ project_id, revision, work_id, definition_hash, frames, idempotency_key }) => { try {
    return result(motionJobReceipt(application.submitMotionInspection({ projectId: projectIdFrom(project_id), revision, workId: work_id, definitionHash: definition_hash, frames, idempotencyKey: idempotency_key })));
  } catch (error) { return failure(error); } });
  server.registerTool("review_motion_work", {
    title: "记录作品动态审阅", description: "对照完整制作简报、采用参考与同版实际作品记录 outcome、note 和 evidence，creativeBrief 保存提交摘要。evidence 使用半开范围，work_proxy 使用作品局部帧，project_preview 和 workbench 使用项目全局帧。failed/inconclusive 可记录局部观察；passed 使用 continuous_video 或 audiovisual。绑定制作 Run 时可确认实际采用的局部范围，完成评估按采用范围累计；独立作品确认须覆盖完整作品。审阅独立保存，不产生新 Revision，未观察范围如实记录。",
    inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(), work_id: z.string(), production_run_id: z.string().min(1).optional(), visual_author_assignment_id: z.string().min(1).optional(), definition_hash: z.string().regex(/^[a-f0-9]{64}$/u).optional(), asset_id: z.string().optional(), outcome: motionReviewFields.outcome, note: motionReviewFields.note, evidence: motionReviewFields.evidence }
  }, async ({ project_id, base_revision_id, work_id, definition_hash, asset_id, outcome, evidence, note, production_run_id, visual_author_assignment_id }) => { try { return result(commandReceipt(await application.reviewSourceMotionWork({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, workId: work_id, productionRunId: production_run_id, assignmentId: visual_author_assignment_id, definitionHash: definition_hash, assetId: asset_id, outcome, evidence, note }), { assetId: asset_id, outcome }, true)); } catch (error) { return failure(error); } });
  return { prepare_motion_handoff, start_motion_authoring, wait_motion_authoring, register_visual_author_motion_work };
}
