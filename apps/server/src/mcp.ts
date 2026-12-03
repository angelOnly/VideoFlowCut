import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { comparisonInputSchema, renderReferenceComparison } from "./render-reference-comparison.js";
import { HostDispatchLog, readDeviationApprovals } from "../../../scripts/production-host-dispatch.js";
import { advanceProduction, authorReturnSchema, commandSchema, postAuthorReturn, taskSchema } from "../../../scripts/production-coordination.js";
import { registerPresenterTools } from "./presenter-tools.js";
import { creativeBriefSchema, creativeBriefUpdateSchema } from "../../../packages/contracts/src/creative-preferences.js";
import { registerMediaSearchTool } from "./media-search-tool.js";
import { readJobDiagnostics } from "./job-diagnostics.js";
import { toolErrorResult } from "./tool-error.js";
import { captionTextShadowSchema, captionPlacementSchema, captionDisplaySchema } from "../../../packages/contracts/src/caption-presentation.js";
import { projectFrameRateSchema } from "../../../packages/contracts/src/frame-rate.js";
import { canvasDimensionSchema } from "../../../packages/contracts/src/canvas-size.js";
import { explainerPlanWithContent } from "../../../packages/contracts/src/explainer-inputs.js";
import { sourceCaptionTextReviewSchema, referenceReviewToolInputSchema, responsibilityReviewToolInputSchema } from "../../../packages/contracts/src/editorial-inputs.js";
import { registerSourceResearchTools } from "./source-research-tools.js";
import { registerSoundTools } from "./sound-tools.js";
import { audioDesignSchema, soundRequirementSchema } from "../../../packages/edit-application/src/sound-design.js";
import { soundSourceCapabilities } from "@videocut/acquisition";
import { access, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { fontPreviewSchema } from "../../../packages/motion-work/src/font-preview.js";
import { listMotionFonts } from "../../../packages/motion-work/src/fonts.js";
import { createDefaultAssetProviderRegistry } from "@videocut/acquisition";
import { createApplication, PROJECT_DATABASE_TABLES } from "@videocut/application";
import { DomainError } from "@videocut/domain";
import { getProjectOverview, readRuntimeConfig } from "@videocut/project-overview";
import { evaluateQuality, evaluateQualityWithBrowser } from "@videocut/quality";
import { EFFECT_QUALITY_RULES, EFFECT_TYPES, type Asset, type AssetProvenance } from "@videocut/contracts";
import { inspectComposedFrames } from "./preview-inspection.js";
import { inspectAsset } from "./source-review.js";
import { registerMotionTools } from "./motion-tools.js";
import { productionUnitHandoffSchema, type DeviationApproval } from "../../../packages/contracts/src/production-unit-handoff.js";
import { registerObjectResourceTools } from "./object-resource-tools.js";
import { registerMotionLibraryTools } from "./motion-library-tools.js";
import { registerCreativeLibraryTools } from "./creative-library-tools.js";
import { projectMotionJob } from "./motion-library-output.js";
import { projectCommandResult } from "./command-receipt.js";
import { motionOnSuccessSchema } from "../../../packages/contracts/src/motion-continuation.js";
import { registerMediaIntelligenceTools } from "./media-intelligence-tools.js";
import { sha256File } from "./media-hash.js";
import { extractSourceAudio } from "./extract-source-audio.js";
import { browseLocalSoundEffects, inspectLocalSoundEffect, resolveLocalSoundEffectForImport } from "./local-sound-effects.js";
import { SOUND_SOURCES, MIXKIT_SOUND_CATEGORIES } from "../../../packages/asset-acquisition/src/sound-catalog.js";
import { productionCoordinationView, productionSkillsRoot } from "./production-briefs.js";

const runtimeConfig = readRuntimeConfig();
const skillsRoot = productionSkillsRoot(runtimeConfig.runtime.distributionDirectory);
const workspaceRoot = runtimeConfig.workspace.root;
const webOrigin = runtimeConfig.http.webOrigin;
const application = createApplication(workspaceRoot);
const assetProviders = createDefaultAssetProviderRegistry();
let targetProjectId: string | undefined;

const asFullText = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const asText = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(projectCommandResult(value), null, 2) }] });
const asError = toolErrorResult;
const referenceReviewFromTool = (ref: z.infer<typeof referenceReviewToolInputSchema>) => ({
  productionRunId: ref.production_run_id, decisionId: ref.decision_id, sceneId: ref.scene_id, referenceKind: ref.reference_kind,
  referenceId: ref.reference_id, sourceSha256: ref.source_sha256, targetRole: ref.target_role, startMs: ref.start_ms, endMs: ref.end_ms,
  originalRelation: ref.original_relation, actualImplementation: ref.actual_implementation, difference: ref.difference,
  outcome: ref.outcome, impact: ref.impact, findingId: ref.finding_id
});
const responsibilityReviewFromTool = (review: z.infer<typeof responsibilityReviewToolInputSchema>) => ({
  responsibility: review.responsibility, assignmentId: review.assignment_id, decisionIds: review.decision_ids,
  outcome: review.outcome, observation: review.observation, impact: review.impact, findingId: review.finding_id
});
const projectIdFrom = (projectId?: string) => {
  const resolved = projectId ?? targetProjectId;
  if (!resolved) throw new DomainError("请先调用 target_project 或显式传入 project_id", "PROJECT_NOT_TARGETED");
  return resolved;
};

type RuntimeReleaseStatus = {
  status: "ready" | "stopping";
  runtimeId: string;
  releaseId: string;
  workers: { media: boolean; render: boolean };
};

/** Runtime 状态接口没有控制令牌；它只提供版本一致性所需的最小健康事实。 */
async function readRuntimeReleaseStatus(): Promise<RuntimeReleaseStatus> {
  const endpoint = new URL("/api/runtime/status", `${webOrigin.replace(/\/$/u, "")}/`).toString();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3_000);
  try {
    const response = await fetch(endpoint, { signal: controller.signal });
    if (!response.ok) throw new DomainError(`Runtime 版本状态不可用（HTTP ${response.status}）`, "RUNTIME_RELEASE_UNAVAILABLE");
    const value = await response.json() as Partial<RuntimeReleaseStatus>;
    if ((value.status !== "ready" && value.status !== "stopping") || typeof value.runtimeId !== "string"
      || typeof value.releaseId !== "string" || typeof value.workers?.media !== "boolean"
      || typeof value.workers?.render !== "boolean") {
      throw new DomainError("Runtime 返回了无效的版本状态", "RUNTIME_RELEASE_STATUS_INVALID");
    }
    return value as RuntimeReleaseStatus;
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError(`无法连接 Runtime 版本状态：${error instanceof Error ? error.message : String(error)}`, "RUNTIME_RELEASE_UNAVAILABLE");
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * 真正改变工单部署状态前，MCP 与 Runtime 必须报告同一个发行摘要。
 * 这让旧会话即使还持有工具名，也不能为新版 Runtime 或候选版伪造“已部署”。
 */
async function requireAlignedRuntimeRelease(): Promise<RuntimeReleaseStatus> {
  const runtime = await readRuntimeReleaseStatus();
  const mcpReleaseId = runtimeConfig.runtime.releaseId;
  if (runtime.releaseId !== mcpReleaseId) {
    throw new DomainError("当前 MCP 与 Runtime 不是同一发行版本；请重新部署并重新连接 MCP", "RUNTIME_RELEASE_MISMATCH");
  }
  if (runtime.status !== "ready" || !runtime.workers.media || !runtime.workers.render) {
    throw new DomainError("当前 Runtime 未完成 API、媒体 Worker 与渲染 Worker 健康检查", "RUNTIME_NOT_READY");
  }
  return runtime;
}
const kindFromPath = (path: string) => {
  const extension = extname(path).toLowerCase();
  if ([".mp4", ".mov", ".webm", ".mkv"].includes(extension)) return "video" as const;
  if ([".mp3", ".wav", ".flac", ".m4a", ".aac"].includes(extension)) return "audio" as const;
  if ([".png", ".jpg", ".jpeg", ".webp"].includes(extension)) return "image" as const;
  if (extension === ".pdf") return "document" as const;
  throw new DomainError(`不支持的素材格式：${extension}`, "UNSUPPORTED_MEDIA");
};

const assetRoleSchema = z.enum(["a_roll", "b_roll", "vlog_source", "actor_mask", "voice_reference", "sfx", "bgm", "evidence", "cutaway", "style_reference", "generated_visual"]);
const assetProvenanceSchema = z.object({
  source: z.enum(["local_import", "generated", "provider"]),
  provider: z.string().max(240).optional(),
  source_url: z.string().url().max(2_000).optional(),
  original_asset_id: z.string().max(240).optional(),
  creator: z.string().max(240).optional(),
}).strict();
type McpAssetProvenance = z.infer<typeof assetProvenanceSchema>;

const actorAnchorSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  source: z.literal("manual_static")
}).strict();
const actorLayoutSchema = z.object({
  actor_head: actorAnchorSchema.optional(),
  actor_hands: actorAnchorSchema.optional()
}).strict().refine((layout) => Boolean(layout.actor_head || layout.actor_hands), {
  message: "人物布局至少需要一个头部或手部锚点"
});
const actorGenerationRangeSchema = z.object({
  start_frame: z.number().int().nonnegative(),
  end_frame: z.number().int().positive(),
  speech_segment_ids: z.array(z.string().min(1)).min(1).max(200)
}).strict().refine((range) => range.end_frame > range.start_frame, {
  message: "人物生成范围的结束帧必须大于开始帧"
});
const actorPlacementSchema = z.object({
  scene_id: z.string().min(1),
  start_frame: z.number().int().nonnegative(),
  end_frame: z.number().int().positive()
}).strict().refine((placement) => placement.end_frame > placement.start_frame, {
  message: "人物放置范围的结束帧必须大于开始帧"
});

const multicamMarkerSchema = z.object({
  asset_id: z.string().min(1),
  label: z.string().min(1).max(80),
  source_frame: z.number().int().nonnegative(),
  note: z.string().min(1).max(1_200)
}).strict();

const evidenceHighlightSchema = z.object({
  x: z.number().min(0).max(1).describe("页面快照左边缘到高亮框左边缘的距离 / 页面快照宽度，0到1；不是像素"),
  y: z.number().min(0).max(1).describe("页面快照上边缘到高亮框上边缘的距离 / 页面快照高度，0到1；不是像素"),
  width: z.number().positive().max(1).describe("高亮框宽度 / 页面快照宽度，大于0且x+width<=1"),
  height: z.number().positive().max(1).describe("高亮框高度 / 页面快照高度，大于0且y+height<=1"),
  label: z.string().min(1).max(160).optional()
}).strict().refine((highlight) => highlight.x + highlight.width <= 1 && highlight.y + highlight.height <= 1, {
  message: "证据高亮必须位于归一化页面范围内"
});
const explainerStateSchema = z.object({
  id: z.string().min(1).optional(),
  phase: z.enum(["entry", "progressive", "settled", "exit"]),
  start_frame: z.number().int().nonnegative(),
  end_frame: z.number().int().positive(),
  label: z.string().min(1).max(500),
  detail: z.string().min(1).max(2_000).optional()
}).strict().refine((state) => state.end_frame > state.start_frame, {
  message: "Explainer 状态结束帧必须大于开始帧"
});
const explainerVisualTreatmentSchema = z.object({
  mode: z.enum(["keep_presenter", "quiet", "light_overlay", "remotion", "b_roll", "cutaway", "evidence"]).optional(),
  intensity: z.enum(["low", "medium", "high"]).optional(),
  primary_attention: z.string().min(1).max(500).optional(),
  narrative_purpose: z.string().min(1).max(800).optional(),
  quiet_reason: z.string().min(1).max(800).optional(),
  fallback_plan: z.string().min(1).max(800).optional()
}).strict();

function provenanceFromMcp(input?: McpAssetProvenance): Omit<AssetProvenance, "acquiredAt"> | undefined {
  if (!input) return undefined;
  const optional = (value?: string) => value?.trim() || undefined;
  return {
    source: input.source,
    provider: optional(input.provider),
    sourceUrl: optional(input.source_url),
    originalAssetId: optional(input.original_asset_id),
    creator: optional(input.creator),
  };
}

async function importLocalMedia(projectId: string, baseRevision: number, filePath: string, metadata: {
  role?: Asset["role"];
  tags?: string[];
  provenance?: Omit<AssetProvenance, "acquiredAt">;
} = {}) {
  const sourcePath = resolve(filePath);
  // 导入原片可能很大；哈希用于去重，但不能为此占满进程内存。
  const sourceHash = await sha256File(sourcePath);
  const current = application.readProject(projectId);
  const duplicate = current.snapshot.assets.find((asset) => asset.sourceHash === sourceHash);
  if (duplicate) return { duplicate: true, asset: duplicate, state: current };
  const fileName = basename(sourcePath).replace(/[<>:"/\\|?*\x00-\x1F]/g, "_");
  const relativePath = join("assets", "source", `${Date.now()}-${sourceHash.slice(0, 10)}${extname(fileName)}`);
  const destination = join(current.snapshot.project.rootPath, relativePath);
  await mkdir(join(current.snapshot.project.rootPath, "assets", "source"), { recursive: true });
  await copyFile(sourcePath, destination);
  return application.registerImportedAsset({
    projectId,
    baseRevision,
    name: fileName,
    kind: kindFromPath(fileName),
    managedPath: relativePath,
    originalPath: sourcePath,
    sourceHash,
    role: metadata.role,
    tags: metadata.tags,
    provenance: metadata.provenance ? { ...metadata.provenance, acquiredAt: new Date().toISOString() } : undefined
  });
}

const server = new McpServer({ name: "video-editor-mcp", version: "0.1.0" });

server.registerTool("read_project_overview", {
  title: "读取项目总览",
  description: "只读返回运行配置、顶层生产流程、关键入口、数据库表结构和 MCP 能力分组；不会执行视频任务。",
  inputSchema: {},
  annotations: { readOnlyHint: true }
}, async () => asText({
  ...getProjectOverview(),
  assetProviders: assetProviders.catalog(),
  // 表结构来自真实 DDL 的唯一来源，不在总览中复制一份易漂移的 Schema。
  database: {
    engine: "SQLite",
    databasePath: join(workspaceRoot, "app.sqlite"),
    schemaSource: "packages/edit-application/src/persistence/schema.ts",
    tables: PROJECT_DATABASE_TABLES
  }
}));

server.registerTool("read_runtime_release", {
  title: "读取 MCP 与 Runtime 发行版本",
  description: "只读核对当前 MCP 和 Runtime 的 Release ID、Worker 健康状态；不会部署、重启或修改视频项目。",
  inputSchema: {},
  annotations: { readOnlyHint: true }
}, async () => {
  try {
    const runtime = await readRuntimeReleaseStatus();
    return asText({
      mcpReleaseId: runtimeConfig.runtime.releaseId,
      runtime,
      aligned: runtime.releaseId === runtimeConfig.runtime.releaseId
    });
  } catch (error) { return asError(error); }
});

server.registerTool("open_web_workbench", {
  title: "打开剪辑工作台",
  description: "返回当前 VideoFlowCut Web 工作台地址。插件启动器已确保同一工作区的 API、Worker、Render 与静态工作台可用。",
  inputSchema: {},
  annotations: { readOnlyHint: true }
}, async () => asText({ url: webOrigin, workspaceRoot }));

server.registerTool("list_projects", {
  title: "列出视频项目",
  description: "读取本地 Editing Application 中的项目摘要。",
  inputSchema: {}
}, async () => {
  try { return asText(application.listProjects()); } catch (error) { return asError(error); }
});

const production_create_project = server.registerTool("create_project", {
  title: "创建视频项目",
  description: "创建含 Revision 1 的项目与受管媒体目录。只在建项时继承用户保存的工作台默认，brief 中明确项优先；未指定方向由导演判断，不需要风格问卷。",
  inputSchema: {
    name: z.string().min(1),
    fps: projectFrameRateSchema.optional(),
    brief: creativeBriefSchema.optional(),
    profile: z.enum(["presenter_motion", "visual_explainer", "vlog", "hybrid"]).optional()
  }
}, async (input) => {
  try {
    const state = application.createProject(input);
    targetProjectId = state.snapshot.project.id;
    return asFullText(state);
  } catch (error) { return asError(error); }
});

server.registerTool("update_creative_brief", {
  title: "更新本任务明确创作偏好",
  description: "保存用户对本任务明确提出的偏好或来源展示策略并返回 Revision；sourceDisplayPolicy 例外须由主任务依据真实请求或署名要求填写，scopeId 为当前项目、Scene 或 NarrativeMap Beat。basis 是记录而非权限证明；策略只应用于新提交及明确重编，不改历史冻结输入。不改工作台默认，不自动重生成已有作品或在途 Job。只指定一维时保留其他明确项；explicitCreativePreferences=null 清空本任务偏好。导演当次判断沿 record_creative_decision 保存。",
  inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(), brief: creativeBriefUpdateSchema }
}, async ({ project_id, base_revision_id, brief }) => {
  try { return asText(application.updateCreativeBrief({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, brief })); }
  catch (error) { return asError(error); }
});

server.registerTool("preview_project_frame_rate_change", {
  title: "预检查项目帧率变更",
  description: "只读计算保持实际时间的帧率变更；返回取整误差、阻挡对象和需重建结果，不创建Revision。支持15至60整数帧率。",
  inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(), fps: projectFrameRateSchema },
  annotations: { readOnlyHint: true }
}, async ({ project_id, base_revision_id, fps }) => {
  try { return asText(application.previewProjectFrameRateChange({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, fps })); }
  catch (error) { return asError(error); }
});

server.registerTool("set_project_frame_rate", {
  title: "设置项目帧率",
  description: "按当前Revision原子修改项目帧率并保持实际时间；重算项目坐标，保留源文件、固定作品帧率和真实毫秒证据。零帧范围或相关Job未终态时拒绝。相同帧率不创建Revision；修改后需新预览及声画复核。",
  inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(), fps: projectFrameRateSchema }
}, async ({ project_id, base_revision_id, fps }) => {
  try { return asText(application.setProjectFrameRate({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, fps })); }
  catch (error) { return asError(error); }
});

server.registerTool("set_project_canvas_size", {
  title: "设置项目画布尺寸",
  description: "按当前Revision修改合成画布，支持9:16、16:9、1:1，宽高为64至1920的偶数。同步项目比例，不拉伸源作品或修改时钟；受影响固定作品按既有依赖置为stale，需匹配新画布并重新预览审片。相同尺寸不创建Revision。",
  inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(), width: canvasDimensionSchema, height: canvasDimensionSchema }
}, async ({ project_id, base_revision_id, width, height }) => {
  try { return asText(application.setProjectCanvasSize({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, width, height })); }
  catch (error) { return asError(error); }
});

server.registerTool("target_project", {
  title: "设定当前项目",
  description: "将 MCP 会话绑定到已存在的项目；不会修改项目内容。",
  inputSchema: { project_id: z.string().min(1) },
  annotations: { readOnlyHint: true }
}, async ({ project_id }) => {
  try {
    const state = application.readProject(project_id);
    targetProjectId = project_id;
    return asText({ projectId: project_id, revision: state.revision.number, name: state.snapshot.project.name });
  } catch (error) { return asError(error); }
});

const production_read_project = server.registerTool("read_project", {
  title: "读取项目",
  description: "读取 Project、Story/Scene/Timeline 的同一 Revision 快照。projectRoot 是当前数据库登记的实际受管目录，项目报告写入此目录。",
  inputSchema: { project_id: z.string().optional(), revision: z.number().int().positive().optional() },
  annotations: { readOnlyHint: true }
}, async ({ project_id, revision }) => {
  try {
    const id = projectIdFrom(project_id);
    return asFullText({ ...application.readProject(id, revision), projectRoot: application.getProjectRoot(id) });
  } catch (error) { return asError(error); }
});

const production_read_story = server.registerTool("read_story", {
  title: "读取 Story",
  description: "读取指定 Revision 或当前版本的 StoryDocument，用于核对作者原稿和工程已登记分段。",
  inputSchema: { project_id: z.string().optional(), revision: z.number().int().positive().optional() },
  annotations: { readOnlyHint: true }
}, async ({ project_id, revision }) => {
  try {
    const state = application.readProject(projectIdFrom(project_id), revision);
    return asText({ revision: state.revision.number, story: state.snapshot.story });
  } catch (error) { return asError(error); }
});

const production_manage_story = server.registerTool("manage_story", {
  title: "管理 Story",
  description: "原子更新 Story 标题、摘要或 Beat；不会直接改写 Timeline。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    title: z.string().max(160).optional(),
    summary: z.string().max(2_000).optional(),
    beats: z.array(z.object({ id: z.string().optional(), title: z.string().max(160), purpose: z.string().max(800), semantic_unit_ids: z.array(z.string()).optional(), scene_ids: z.array(z.string()).optional() })).max(40).optional()
  }
}, async (input) => {
  try {
    return asText(application.updateStory({
      projectId: projectIdFrom(input.project_id),
      baseRevision: input.base_revision_id,
      title: input.title,
      summary: input.summary,
      beats: input.beats?.map((beat) => ({ id: beat.id, title: beat.title, purpose: beat.purpose, semanticUnitIds: beat.semantic_unit_ids, sceneIds: beat.scene_ids }))
    }));
  } catch (error) { return asError(error); }
});

const production_get_editor_url = server.registerTool("get_editor_url", {
  title: "获取工作台链接",
  description: "返回指定项目、版本、对象和范围的工作台入口，可关联本次 ProductionRun。使用工作台范围播放检查实际合成。panel=fonts 可打开字体库并展示 font_preview 字体候选；链接只展示候选，不自动选择或修改项目，主任务等待用户在聊天确认后续接原作者。",
  inputSchema: {
    project_id: z.string().optional(),
    production_run_id: z.string().min(1).optional(),
    scene_id: z.string().optional(),
    item_id: z.string().optional(),
    effect_cue_id: z.string().optional(),
    frame: z.number().int().nonnegative().optional(),
    revision: z.number().int().positive().optional(),
    from_frame: z.number().int().nonnegative().optional(),
    to_frame: z.number().int().positive().optional(),
    panel: z.literal("fonts").optional(),
    font_preview: fontPreviewSchema.optional()
  },
  annotations: { readOnlyHint: true }
}, async (input) => {
  try {
    const projectId = projectIdFrom(input.project_id);
    if (input.production_run_id) await application.readSkillExecutionReport({ projectId, runId: input.production_run_id });
    const state = application.readProject(projectId, input.revision);
    if ((input.from_frame === undefined) !== (input.to_frame === undefined) || (input.from_frame !== undefined && input.to_frame !== undefined && (input.to_frame <= input.from_frame || input.to_frame > state.snapshot.timeline.durationInFrames))) throw new Error("工作台范围必须是该版本内的非空区间");
    const url = new URL(webOrigin);
    url.searchParams.set("projectId", projectId);
    if (input.production_run_id) url.searchParams.set("productionRunId", input.production_run_id);
    if (input.revision !== undefined || input.production_run_id || input.frame !== undefined || input.from_frame !== undefined || input.scene_id || input.item_id || input.effect_cue_id) url.searchParams.set("revision", String(state.revision.number));
    if (input.from_frame !== undefined) url.searchParams.set("fromFrame", String(input.from_frame));
    if (input.to_frame !== undefined) url.searchParams.set("toFrame", String(input.to_frame));
    if (input.scene_id) url.searchParams.set("sceneId", input.scene_id);
    if (input.item_id) url.searchParams.set("itemId", input.item_id);
    if (input.effect_cue_id) url.searchParams.set("effectCueId", input.effect_cue_id);
    if (input.frame !== undefined) url.searchParams.set("frame", String(input.frame));
    if (input.panel || input.font_preview) url.searchParams.set("panel", "fonts");
    if (input.font_preview) {
      const available = new Set(listMotionFonts().map(font => font.id));
      for (const candidate of input.font_preview.candidates) if (!available.has(candidate.font_id)) throw new Error(`MOTION_FONT_UNKNOWN: 推荐字体${candidate.font_id}未登记，请重新查询字体库`);
      url.searchParams.set("fontPreview", JSON.stringify(input.font_preview));
    }
    return asText({ editorUrl: url.toString(), revision: state.revision.number, productionRunId: input.production_run_id });
  } catch (error) { return asError(error); }
});

server.registerTool("focus_editor_object", {
  title: "定位工作台对象",
  description: "返回指定项目、版本、对象和范围的工作台入口，可关联本次 ProductionRun，供实际播放与复查。",
  inputSchema: {
    project_id: z.string().optional(),
    production_run_id: z.string().min(1).optional(),
    scene_id: z.string().optional(),
    item_id: z.string().optional(),
    effect_cue_id: z.string().optional(),
    frame: z.number().int().nonnegative().optional(),
    revision: z.number().int().positive().optional(),
    from_frame: z.number().int().nonnegative().optional(),
    to_frame: z.number().int().positive().optional()
  },
  annotations: { readOnlyHint: true }
}, async (input) => {
  try {
    const projectId = projectIdFrom(input.project_id);
    if (input.production_run_id) await application.readSkillExecutionReport({ projectId, runId: input.production_run_id });
    const state = application.readProject(projectId, input.revision);
    if ((input.from_frame === undefined) !== (input.to_frame === undefined) || (input.from_frame !== undefined && input.to_frame !== undefined && (input.to_frame <= input.from_frame || input.to_frame > state.snapshot.timeline.durationInFrames))) throw new Error("工作台范围必须是该版本内的非空区间");
    const url = new URL(webOrigin);
    url.searchParams.set("projectId", projectId);
    if (input.production_run_id) url.searchParams.set("productionRunId", input.production_run_id);
    url.searchParams.set("revision", String(state.revision.number));
    if (input.from_frame !== undefined) url.searchParams.set("fromFrame", String(input.from_frame));
    if (input.to_frame !== undefined) url.searchParams.set("toFrame", String(input.to_frame));
    if (input.scene_id) url.searchParams.set("sceneId", input.scene_id);
    if (input.item_id) url.searchParams.set("itemId", input.item_id);
    if (input.effect_cue_id) url.searchParams.set("effectCueId", input.effect_cue_id);
    if (input.frame !== undefined) url.searchParams.set("frame", String(input.frame));
    return asText({ editorUrl: url.toString(), revision: state.revision.number, productionRunId: input.production_run_id, focus: input });
  } catch (error) { return asError(error); }
});

server.registerTool("read_impact_report", {
  title: "读取改动影响",
  description: "读取某个 Revision 的 ImpactReport、脏区与失效对象。",
  inputSchema: { project_id: z.string().optional(), revision: z.number().int().positive().optional() },
  annotations: { readOnlyHint: true }
}, async ({ project_id, revision }) => {
  try {
    const projectId = projectIdFrom(project_id);
    const current = application.readProject(projectId);
    const target = revision ? application.repository.getRevision(projectId, revision) : current.revision;
    return asText({ revision: target.number, summary: target.summary, impact: target.impact });
  } catch (error) { return asError(error); }
});

const production_list_revisions = server.registerTool("list_revisions", {
  title: "列出 Revision",
  description: "读取不可变 Revision 历史，不会改变当前项目。",
  inputSchema: { project_id: z.string().optional() },
  annotations: { readOnlyHint: true }
}, async ({ project_id }) => {
  try { return asText(application.readRevisions(projectIdFrom(project_id))); } catch (error) { return asError(error); }
});

server.registerTool("read_agent_work_orders", {
  title: "读取 Agent 工作单",
  description: "读取 Web 用户提交的意图、关联对象 ID 与当前状态；工作单不复制 Timeline，接手前请使用返回的 revision。",
  inputSchema: { project_id: z.string().optional() },
  annotations: { readOnlyHint: true }
}, async ({ project_id }) => {
  try { return asText(application.readAgentWorkOrders(projectIdFrom(project_id))); } catch (error) { return asError(error); }
});

server.registerTool("claim_agent_work_order", {
  title: "接手 Agent 工作单",
  description: "由 Codex 使用当前 Revision 原子接手一条待处理工作单；不会自动执行剪辑或调用 LLM。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    work_order_id: z.string().min(1),
    agent_id: z.string().trim().min(1).max(160)
  }
}, async ({ project_id, base_revision_id, work_order_id, agent_id }) => {
  try {
    return asText(application.claimAgentWorkOrder({
      projectId: projectIdFrom(project_id),
      baseRevision: base_revision_id,
      workOrderId: work_order_id,
      agentId: agent_id
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("complete_agent_work_order", {
  title: "完成 Agent 工作单",
  description: "由原接手 Codex 回写完成摘要。edited 必须从 Revision 历史取得实际对象变化；reviewed_no_change 只记录明确审查结论。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    work_order_id: z.string().min(1),
    agent_id: z.string().trim().min(1).max(160),
    completion_summary: z.string().trim().min(1).max(4_000),
    completion_kind: z.enum(["edited", "reviewed_no_change"])
  }
}, async ({ project_id, base_revision_id, work_order_id, agent_id, completion_summary, completion_kind }) => {
  try {
    return asText(application.completeAgentWorkOrder({
      projectId: projectIdFrom(project_id),
      baseRevision: base_revision_id,
      workOrderId: work_order_id,
      agentId: agent_id,
      completionSummary: completion_summary,
      completionKind: completion_kind
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("release_agent_work_order", {
  title: "释放 Agent 工作单",
  description: "原接手 Codex 无法继续时，用当前 Revision 将 claimed 工作单释放回 open；不会伪造完成。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    work_order_id: z.string().min(1),
    agent_id: z.string().trim().min(1).max(160),
    reason: z.string().trim().min(1).max(2_000)
  }
}, async ({ project_id, base_revision_id, work_order_id, agent_id, reason }) => {
  try {
    return asText(application.releaseAgentWorkOrder({
      projectId: projectIdFrom(project_id), baseRevision: base_revision_id, workOrderId: work_order_id, agentId: agent_id, reason
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("report_editing_blocker", {
  title: "报告剪辑阻断",
  description: "剪辑 Agent 因现有 MCP 工具缺失、报错、Runtime 故障或工作流无法继续时创建修复工单；不会创建视频 Revision、修改源码或尝试临时绕过。",
  inputSchema: {
    project_id: z.string().optional(),
    reported_revision: z.number().int().positive(),
    category: z.enum(["tool_missing", "tool_error", "runtime_failure", "workflow_blocker"]),
    summary: z.string().trim().min(1).max(1_000),
    detail: z.string().trim().min(1).max(8_000).optional(),
    tool_name: z.string().trim().min(1).max(160).optional(),
    job_id: z.string().min(1).optional(),
    reporter_id: z.string().trim().min(1).max(160),
    idempotency_key: z.string().trim().min(1).max(240)
  }
}, async (input) => {
  try {
    // Runtime 恰好已不可达时仍必须能留下故障记录；报告保存 MCP 自己携带的发行摘要，
    // 而“已部署/已恢复”两类状态才强制要求 Runtime 在线且版本一致。
    return asText(application.reportEditingBlocker({
      projectId: projectIdFrom(input.project_id),
      reportedRevision: input.reported_revision,
      category: input.category,
      summary: input.summary,
      detail: input.detail,
      toolName: input.tool_name,
      jobId: input.job_id,
      reporterId: input.reporter_id,
      reportedReleaseId: runtimeConfig.runtime.releaseId,
      idempotencyKey: input.idempotency_key
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("list_repair_tickets", {
  title: "读取修复工单",
  description: "读取独立于视频 Revision 的平台修复工单和当前视频 Revision；只读，不会接手、部署或改动 Timeline。",
  inputSchema: {
    project_id: z.string().optional(),
    statuses: z.array(z.enum(["open", "claimed", "ready_for_cutover", "deployed", "acknowledged", "resolved_without_deployment"])).max(6).optional()
  },
  annotations: { readOnlyHint: true }
}, async ({ project_id, statuses }) => {
  try { return asText(application.readRepairTickets({ projectId: projectIdFrom(project_id), statuses })); } catch (error) { return asError(error); }
});

server.registerTool("claim_repair_ticket", {
  title: "接手平台修复工单",
  description: "修复 Agent 接手一条待处理平台工单。报告剪辑 Agent 不能自行接手，且接手不授予修改正式视频项目的权限。",
  inputSchema: {
    ticket_id: z.string().min(1),
    repairer_id: z.string().trim().min(1).max(160)
  }
}, async ({ ticket_id, repairer_id }) => {
  try { return asText(application.claimRepairTicket({ ticketId: ticket_id, repairerId: repairer_id })); } catch (error) { return asError(error); }
});

server.registerTool("release_repair_ticket", {
  title: "释放平台修复工单",
  description: "原接手修复 Agent 无法继续时释放工单，保留原因供下一位修复者复现；不会把未完成修复伪装成已部署。",
  inputSchema: {
    ticket_id: z.string().min(1),
    repairer_id: z.string().trim().min(1).max(160),
    reason: z.string().trim().min(1).max(4_000)
  }
}, async ({ ticket_id, repairer_id, reason }) => {
  try { return asText(application.releaseRepairTicket({ ticketId: ticket_id, repairerId: repairer_id, reason })); } catch (error) { return asError(error); }
});

server.registerTool("resolve_repair_ticket_without_deployment", {
  title: "按非部署原因收口修复工单",
  description: "仅原接手修复 Agent 可在核实输入错误、重复报告或宿主外部恢复后，用具体证据收口；不会宣称平台代码已部署，也不会因 Job 后来成功自动关闭。",
  inputSchema: {
    ticket_id: z.string().min(1),
    repairer_id: z.string().trim().min(1).max(160),
    kind: z.enum(["invalid_input", "duplicate", "external_recovery"]),
    evidence: z.string().trim().min(16).max(8_000)
  }
}, async ({ ticket_id, repairer_id, kind, evidence }) => {
  try { return asText(application.resolveRepairTicketWithoutDeployment({ ticketId: ticket_id, repairerId: repairer_id, kind, evidence })); }
  catch (error) { return asError(error); }
});

server.registerTool("mark_repair_candidate_ready", {
  title: "标记修复候选版就绪",
  description: "记录已在独立工作区和独立端口完成复现与回归的候选 Release ID；不切换正式 Runtime，也不修改正式视频数据。",
  inputSchema: {
    ticket_id: z.string().min(1),
    repairer_id: z.string().trim().min(1).max(160),
    candidate_release_id: z.string().regex(/^release-[a-f0-9]{64}$/u),
    validation_summary: z.string().trim().min(1).max(8_000)
  }
}, async ({ ticket_id, repairer_id, candidate_release_id, validation_summary }) => {
  try {
    return asText(application.markRepairTicketReadyForCutover({
      ticketId: ticket_id,
      repairerId: repairer_id,
      candidateReleaseId: candidate_release_id,
      validationSummary: validation_summary
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("mark_repair_deployed", {
  title: "确认修复版已部署",
  description: "仅当当前 MCP 与 Runtime 均报告同一健康 Release ID 时，才把已验证候选版记为部署完成；旧 MCP 或旧 Runtime 无法确认。",
  inputSchema: {
    ticket_id: z.string().min(1),
    repairer_id: z.string().trim().min(1).max(160),
    deployment_evidence: z.string().trim().min(1).max(8_000)
  }
}, async ({ ticket_id, repairer_id, deployment_evidence }) => {
  try {
    const runtime = await requireAlignedRuntimeRelease();
    return asText(application.markRepairTicketDeployed({
      ticketId: ticket_id,
      repairerId: repairer_id,
      releaseId: runtime.releaseId,
      deploymentEvidence: deployment_evidence
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("acknowledge_repair_deployment", {
  title: "确认新版 MCP 后恢复剪辑",
  description: "原报告阻断的剪辑 Agent 在重新连接 MCP 后，用当前 Revision 与实际 Runtime Release ID 确认恢复；确认后才可继续剪辑。",
  inputSchema: {
    ticket_id: z.string().min(1),
    editor_id: z.string().trim().min(1).max(160),
    observed_revision: z.number().int().positive()
  }
}, async ({ ticket_id, editor_id, observed_revision }) => {
  try {
    const runtime = await requireAlignedRuntimeRelease();
    return asText(application.acknowledgeRepairTicketDeployment({
      ticketId: ticket_id,
      editorId: editor_id,
      releaseId: runtime.releaseId,
      observedRevision: observed_revision
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("rollback_revision", {
  title: "回退 Revision",
  description: "以明确 base_revision_id 原子恢复指定快照，并生成新的 Revision。",
  inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(), target_revision: z.number().int().positive() }
}, async ({ project_id, base_revision_id, target_revision }) => {
  try { return asText(application.rollbackToRevision({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, targetRevision: target_revision })); } catch (error) { return asError(error); }
});

server.registerTool("browse_assets", {
  title: "浏览素材库",
  description: "读取项目素材、媒体元数据和处理状态。",
  inputSchema: { project_id: z.string().optional(), kind: z.enum(["video", "audio", "image", "document", "actor_video", "speech", "derived"]).optional() },
  annotations: { readOnlyHint: true }
}, async ({ project_id, kind }) => {
  try {
    const state = application.readProject(projectIdFrom(project_id));
    return asText(kind ? state.snapshot.assets.filter((asset) => asset.kind === kind) : state.snapshot.assets);
  } catch (error) { return asError(error); }
});

const production_inspect_asset = server.registerTool("inspect_asset", {
  title: "审阅原素材",
  description: "只读地按 overview、range 或 dense 获取原素材的连续声画、联系表、声音辅助证据、转写、Shot 与当前使用位置。overview覆盖素材全长的概览，不生成完整连续代理；range最长60秒，dense最长12秒，源范围按项目fps的半开区间[start,end)计，range/dense必须提供起止帧。联系表上限分别为25/24/48帧。overview的声音只确认音轨；range/dense提供当前窗口的波形、静音和meanVolumeDb/maxVolumeDb（dBFS），均不提供LUFS或true peak，不能拼接短窗口读数推断全片响度。需要实际合成响度时，通过render_preview_range生成目标范围，再读取成功Job.result.audio；只有覆盖完整Timeline的输出才是全片混合测量，当前没有直接测原素材全长LUFS的独立MCP入口。音视频返回 reviewPath，只读审阅页面提供播放、暂停、重播和进度控件，浏览器优先打开此路径。派生文件只写入可重建缓存，不会创建 Revision 或自动做剪辑判断。返回diagnostics.status（complete/partial/unavailable/not_ready）、requestedFrames/generatedFrames、components、continuousReview、issues及recovery，sideEffects=review_cache_only。单张预览失败保留其他有效图片，代理和声音证据分别返回；空输出/超时不证明原视频损坏。inspect_available_evidence交原作者查看证据与缺口；select_another_candidate暂不采用当前候选、继续正常选材；只有report_platform_failure停止受影响步骤并报修，其他无依赖工作继续。wait_for_media_analysis等待媒体分析。没有连续代理的range/dense不能以截图宣称正式选段审阅通过；不自动改Asset状态、Revision、Job或创建工单，不授权重放旧下载/生成。",
  inputSchema: {
    project_id: z.string().optional(),
    asset_id: z.string().min(1),
    mode: z.enum(["overview", "range", "dense"]).default("overview").describe("overview为全长概览；range最长60秒，dense最长12秒；后两者必填源起止帧。"),
    source_start_frame: z.number().int().nonnegative().optional().describe("源起始帧（含），按项目fps计；range/dense必填。"),
    source_end_frame: z.number().int().positive().optional().describe("源结束帧（不含），按项目fps计；range/dense必填，差值分别≤60×fps/12×fps，且不超过素材真实范围。"),
    // 与 HTTP 合同保持一致；不同入口不能对同一请求给出不同的帧数边界。
    contact_sheet_frames: z.number().int().positive().max(48).optional().describe("联系表采样数：overview为1–25，range为1–24，dense为1–48。")
  },
  annotations: { readOnlyHint: true }
}, async ({ project_id, asset_id, mode, source_start_frame, source_end_frame, contact_sheet_frames }) => {
  try {
    return asText(await inspectAsset(application, {
      projectId: projectIdFrom(project_id),
      assetId: asset_id,
      mode,
      sourceStartFrame: source_start_frame,
      sourceEndFrame: source_end_frame,
      contactSheetFrames: contact_sheet_frames
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("browse_sound_sources", {
  title: "在线音效候选来源",
  description: "返回当前在线音效/音乐 Provider 的实际搜索、试听、原文件、分类、访问能力；不下载，也不表示已试听或适合成片。",
  inputSchema: {}, annotations: { readOnlyHint: true }
}, async () => asText({ sources: soundSourceCapabilities(), workflow: "段落计划 → 在线需求 → 搜索 → Qwen候选排序 → 原音频观察 → 原文件获取与复核 → manage_audio → 正式Preview与实际复核", listening: "来源可用不代表音效合适；模型观察与最终混合听审分别保存。" }));

const production_manage_asset_requirements = server.registerTool("manage_asset_requirements", {
  title: "管理素材需求",
  description: "在当前 Revision 创建、更新或关闭视觉/声音需求。首轮按主题探索，编排中补充具体缺少的画面；主任务将取得结果交回原作者，由导演组织判断用途是否完成。更新用途与找法保留候选及在途获取。close_outcome=completed 需有实际可用材料；cancelled 表示取消，单文件取得不自动完成需求。音频用 media_kind=audio、audio_brief、role=sfx/bgm，不填画幅；候选不会自动进入 Timeline。",
  inputSchema: z.object({
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    action: z.enum(["create", "update", "close"]),
    asset_request_id: z.string().min(1).optional(),
    title: z.string().max(160).optional(),
    purpose: z.string().max(800).optional().describe("说明本片主题或当前编排中材料承担的用途。"),
    visual_brief: z.string().max(1_600).optional().describe("首轮写相关对象、场景、活动及期待发现；补材时写目标场面、视觉角色、画面作用，以及缺少的主体、动作、空间、细节和源范围。"),
    media_kind: z.enum(["visual", "audio"]).optional(),
    audio_brief: z.string().max(1_600).optional(),
    sound: soundRequirementSchema.optional(),
    role: assetRoleSchema.optional(),
    query_hints: z.array(z.string().min(1).max(160)).max(12).optional(),
    excluded_terms: z.array(z.string().min(1).max(160)).max(20).optional(),
    target_aspect_ratio: z.enum(["9:16", "16:9", "1:1"]).optional().describe("画幅语境，不自动筛掉不同比例的源素材；省略不填默认值。"),
    min_duration_ms: z.number().int().positive().max(300_000).nullable().optional().describe("最终采用的视频或音频连续范围要求，单位毫秒；不拦截搜索或下载，图片不应用该条件。null 清空，省略保持原值，0 无效。"),
    fallback_plan: z.enum(["keep_presenter", "remotion", "minimax", "ask_user", "local_audio", "omit_audio"]).optional().describe("记录作者提出的替代考虑；实际采用由导演与原作者共同判断。"),
    close_reason: z.string().max(800).optional(),
    close_outcome: z.enum(["completed", "cancelled"]).optional().describe("关闭用途的原因类别；省略按取消处理，完成需有实际可用材料。")
  }).strict()
}, async ({ project_id, base_revision_id, action, asset_request_id, title, purpose, visual_brief, media_kind, audio_brief, sound, role, query_hints, excluded_terms, target_aspect_ratio, min_duration_ms, fallback_plan, close_reason, close_outcome }) => {
  try {
    return asText(application.manageAssetRequirement({
      projectId: projectIdFrom(project_id),
      baseRevision: base_revision_id,
      action,
      assetRequestId: asset_request_id,
      title,
      purpose,
      visualBrief: visual_brief,
      mediaKind: media_kind,
      audioBrief: audio_brief,
      sound,
      role,
      queryHints: query_hints,
      excludedTerms: excluded_terms,
      targetAspectRatio: target_aspect_ratio,
      minDurationMs: min_duration_ms,
      fallbackPlan: fallback_plan,
      closeReason: close_reason,
      closeOutcome: close_outcome
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("list_asset_providers", {
  title: "读取素材服务目录",
  description: "只读返回真实注册服务的准确 id、支持媒体类型、查询形式与配置缺口；enabled 表示已注册，不代表外网或下载器已通过连通性验证。",
  inputSchema: {},
  annotations: { readOnlyHint: true }
}, async () => asText({ providers: assetProviders.catalog(), network: { proxyConfigured: Boolean(process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY), scope: "素材外网请求；本地地址直连" } }));

registerMediaSearchTool(server, application, assetProviders, projectIdFrom);

server.registerTool("inspect_media_candidate", {
  title: "检查素材候选",
  description: "读取候选的来源、时长、画幅、技术过滤理由及其对应素材需求；只读，不代表候选已被采用。",
  inputSchema: { project_id: z.string().optional(), asset_candidate_id: z.string().min(1) },
  annotations: { readOnlyHint: true }
}, async ({ project_id, asset_candidate_id }) => {
  try { return asText(application.readAssetCandidate({ projectId: projectIdFrom(project_id), assetCandidateId: asset_candidate_id })); } catch (error) { return asError(error); }
});

const production_acquire_media_asset = server.registerTool("acquire_media_asset", {
  title: "下载并本地化素材候选",
  description: "按提交时固定的来源和选项取得候选，旧会话同源刷新地址，不因改稿重新搜索。自动探测真实媒体信息，缺省时长或短文件不阻止下载；成功文件不自动完成整项需求。quality_height 按目标画幅和裁切选择画质，省略使用项目高度；source_range_ms 仅用于 YouTube 已定位原片范围，省略取得整文件。返回 Job，完成后带原片范围、本地时间与已有候选观察。Worker 保留 MIME、文件头、哈希与媒体验证。未知或执行中任务只查原 Job；不同范围不冒充同一次获取。故障修复确认部署后才恢复明确失败的任务。",
  inputSchema: z.object({
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    asset_candidate_id: z.string().min(1),
    quality_height: z.number().int().min(144).max(8640).optional(),
    source_range_ms: z.object({ startMs: z.number().int().nonnegative(), endMs: z.number().int().positive() }).strict()
      .refine(range => range.endMs > range.startMs, "原片结束时间必须大于开始时间").optional(),
    idempotency_key: z.string().min(1).max(240).optional()
  }).strict()
}, async ({ project_id, base_revision_id, asset_candidate_id, idempotency_key, quality_height, source_range_ms }) => {
  try {
    return asText(application.acquireAssetCandidate({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, assetCandidateId: asset_candidate_id, idempotencyKey: idempotency_key,
      options: { qualityHeight: quality_height, sourceRange: source_range_ms } }));
  } catch (error) { return asError(error); }
});

const production_read_asset_provenance = server.registerTool("read_asset_provenance", {
  title: "读取素材来源",
  description: "读取已经本地化 Asset 的 Provider、来源页面、作者、原始素材 ID、取得时间和对应候选；只读。",
  inputSchema: { project_id: z.string().optional(), asset_id: z.string().min(1) },
  annotations: { readOnlyHint: true }
}, async ({ project_id, asset_id }) => {
  try { return asText(application.readAssetProvenance({ projectId: projectIdFrom(project_id), assetId: asset_id })); } catch (error) { return asError(error); }
});

server.registerTool("import_media", {
  title: "导入本地素材",
  description: "复制本地媒体到受管项目目录并创建媒体分析任务；可同时登记 A/B-roll 角色、来源信息。",
  inputSchema: z.object({
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    file_path: z.string().min(1),
    role: assetRoleSchema.optional(),
    tags: z.array(z.string().min(1).max(80)).max(30).optional(),
    provenance: assetProvenanceSchema.optional()
  }).strict()
}, async ({ project_id, base_revision_id, file_path, role, tags, provenance }) => {
  try {
    return asText(await importLocalMedia(projectIdFrom(project_id), base_revision_id, file_path, {
      role,
      tags,
      provenance: provenanceFromMcp(provenance)
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("extract_source_audio", {
  title: "提取已入库视频原声",
  description: "从已就绪视频的明确毫秒源范围提取独立 WAV 并登记来源；随后由媒体分析 Job 验证。不会自动写入声音轨，需读回 Asset 后再使用 manage_audio。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    source_asset_id: z.string().min(1),
    source_start_ms: z.number().int().nonnegative(),
    source_end_ms: z.number().int().positive()
  }
}, async ({ project_id, base_revision_id, source_asset_id, source_start_ms, source_end_ms }) => {
  try { return asText(await extractSourceAudio(application, { projectId: projectIdFrom(project_id), baseRevision: base_revision_id,
    sourceAssetId: source_asset_id, startMs: source_start_ms, endMs: source_end_ms })); }
  catch (error) { return asError(error); }
});

server.registerTool("browse_local_sound_effects", {
  title: "浏览本地音效库",
  description: "只浏览由 VIDEOFLOWCUT_SFX_ROOTS 显式配置的本地音效根目录；返回相对路径、时长与格式，不泄漏根目录外文件。",
  inputSchema: {
    query: z.string().trim().min(1).max(160).optional(),
    max_results: z.number().int().min(1).max(100).optional()
  },
  annotations: { readOnlyHint: true }
}, async ({ query, max_results }) => {
  try {
    return asText(await browseLocalSoundEffects({
      configuredRoots: runtimeConfig.localSoundEffects.roots,
      query,
      maxResults: max_results
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("inspect_local_sound_effect", {
  title: "检测本地音效起点",
  description: "读取一个已配置根目录内的音效，并用 silencedetect 提供可复核的非静音起点候选；该检测不等于人工确认。",
  inputSchema: {
    root_id: z.string().regex(/^sfx-root-\d+$/u),
    relative_path: z.string().min(1).max(1_000)
  },
  annotations: { readOnlyHint: true }
}, async ({ root_id, relative_path }) => {
  try {
    return asText(await inspectLocalSoundEffect({
      configuredRoots: runtimeConfig.localSoundEffects.roots,
      rootId: root_id,
      relativePath: relative_path
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("import_local_sound_effect", {
  title: "导入本地音效",
  description: "将已检测、且仍位于配置音效根目录内的文件复制到项目受管目录并创建媒体分析任务。",
  inputSchema: z.object({
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    root_id: z.string().regex(/^sfx-root-\d+$/u),
    relative_path: z.string().min(1).max(1_000),
    tags: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  }).strict()
}, async ({ project_id, base_revision_id, root_id, relative_path, tags, }) => {
  try {
    const local = await resolveLocalSoundEffectForImport({
      configuredRoots: runtimeConfig.localSoundEffects.roots,
      rootId: root_id,
      relativePath: relative_path
    });
    const result = await importLocalMedia(projectIdFrom(project_id), base_revision_id, local.absolutePath, {
      role: "sfx",
      tags: [...new Set(["local_sound_effect", ...(tags ?? [])])],
      provenance: {
        source: "local_import",
      }
    });
    return asText({
      ...result,
      importedSoundEffect: {
        rootId: local.effect.rootId,
        relativePath: local.effect.relativePath,
      }
    });
  } catch (error) { return asError(error); }
});

server.registerTool("update_asset_metadata", {
  title: "标注素材角色与来源",
  description: "为已导入素材记录叙事角色、标签、来源信息；不改变媒体文件或分析任务。",
  inputSchema: z.object({
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    asset_id: z.string().min(1),
    role: assetRoleSchema.optional(),
    tags: z.array(z.string().min(1).max(80)).max(30).optional(),
    provenance: assetProvenanceSchema.optional()
  }).strict()
}, async ({ project_id, base_revision_id, asset_id, role, tags, provenance }) => {
  try {
    const normalizedProvenance = provenanceFromMcp(provenance);
    return asText(application.updateAssetEditorialMetadata({
      projectId: projectIdFrom(project_id),
      baseRevision: base_revision_id,
      assetId: asset_id,
      role,
      tags,
      provenance: normalizedProvenance ? { ...normalizedProvenance, acquiredAt: new Date().toISOString() } : undefined
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("submit_transcription", {
  title: "提交 FunASR 转写",
  description: "使用动态读取 Schema 的 ComfyUI Bridge 工作流提交音频转写。",
  inputSchema: { project_id: z.string().optional(), asset_id: z.string().min(1), idempotency_key: z.string().optional() }
}, async ({ project_id, asset_id, idempotency_key }) => {
  try { return asText(application.submitTranscription({ projectId: projectIdFrom(project_id), assetId: asset_id, idempotencyKey: idempotency_key })); } catch (error) { return asError(error); }
});

server.registerTool("generate_source_audio_captions", {
  title: "生成原声 A-roll 字幕",
  description: "为已登记 use_source_audio 的 A-roll 提交 FunASR 段级对齐。Provider 返回的每个 segment 会自动生成一屏带真实原声时间的字幕；不生成旁白、不改 Script，也不需要手工逐条提交字幕 Program。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    timeline_item_id: z.string().min(1),
    idempotency_key: z.string().min(1).max(240).optional()
  }
}, async ({ project_id, base_revision_id, timeline_item_id, idempotency_key }) => {
  try {
    return asText(application.generateSourceAudioCaptions({
      projectId: projectIdFrom(project_id),
      baseRevision: base_revision_id,
      timelineItemId: timeline_item_id,
      idempotencyKey: idempotency_key
    }));
  } catch (error) { return asError(error); }
});

const production_generate_speech_captions = server.registerTool("generate_speech_captions", {
  title: "从最终旁白生成真实分屏字幕",
  description: "对当前已就绪 SpeechAsset 的完整 Dialogue 音频使用 FunASR 生成真实时间字幕段，原子替换未人工改写的整段默认卡。保留 Script、自然语音段、声音、Scene 与动效；不伪装原声 A-roll，不按字符估时。完成后用 read_source_audio_alignment、read_captions 核查；有可靠 token 时间时才可用 apply_source_caption_program 重分溢出卡。",
  inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(), idempotency_key: z.string().min(1).max(240).optional() }
}, async ({ project_id, base_revision_id, idempotency_key }) => {
  try {
    return asText(application.generateSpeechCaptions({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, idempotencyKey: idempotency_key }));
  } catch (error) { return asError(error); }
});

server.registerTool("read_source_audio_alignment", {
  title: "读取原声字幕段对齐",
  description: "读取指定音频使用的 Provider 字幕段、内部 token 时间证据和 Bridge 审计；speechSource 明确标注最终旁白版本，缺省为原声 A-roll。正常生成已自动完成；仅在排版溢出、错分段或回听纠错时用于诊断，不执行项目写入。",
  inputSchema: {
    project_id: z.string().optional(),
    alignment_id: z.string().min(1).optional(),
    timeline_item_id: z.string().min(1).optional()
  },
  annotations: { readOnlyHint: true }
}, async ({ project_id, alignment_id, timeline_item_id }) => {
  try {
    return asText({ sourceAudioAlignments: application.readSourceAudioAlignment({
      projectId: projectIdFrom(project_id),
      alignmentId: alignment_id,
      timelineItemId: timeline_item_id
    }) });
  } catch (error) { return asError(error); }
});

server.registerTool("apply_source_caption_program", {
  title: "覆盖原声字幕分屏",
  description: "仅在 Provider 单段实际超过两行、分段明显破坏语义、已回听确认错字或用户明确要求重新分屏时使用。根据已读取的内部时间证据原子替换当前默认 Program；不能手填时间、删词、补词或伪造时间。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    alignment_id: z.string().min(1),
    cards: z.array(z.object({
      token_start_index: z.number().int().min(0),
      token_end_index: z.number().int().positive(),
      display_text: z.string().trim().min(1).max(2_000).optional(),
      rationale: z.string().trim().min(1).max(240)
    })).min(1).max(300)
  }
}, async ({ project_id, base_revision_id, alignment_id, cards }) => {
  try {
    return asText(application.applySourceCaptionProgram({
      projectId: projectIdFrom(project_id),
      baseRevision: base_revision_id,
      alignmentId: alignment_id,
      cards: cards.map((card) => ({
        tokenStartIndex: card.token_start_index,
        tokenEndIndex: card.token_end_index,
        displayText: card.display_text,
        rationale: card.rationale
      }))
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("apply_manual_transcript", {
  title: "写入人工校正转写",
  description: "在 FunASR 不可用、结果需要修正或用户提供文稿时，基于明确 Revision 写入全文和候选句；不会伪造词级时间。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    asset_id: z.string().min(1),
    text: z.string().trim().min(1).max(20_000)
  }
}, async ({ project_id, base_revision_id, asset_id, text }) => {
  try {
    return asText(application.applyTranscript({
      projectId: projectIdFrom(project_id),
      baseRevision: base_revision_id,
      assetId: asset_id,
      text,
      source: "manual"
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("read_script", {
  title: "读取最终 Script",
  description: "读取转写候选、经语义判断的 SemanticUnit、最终 Script 和 SpeechSegment；不把标点候选伪装成语义或词级时序。",
  inputSchema: { project_id: z.string().optional() },
  annotations: { readOnlyHint: true }
}, async ({ project_id }) => {
  try {
    const snapshot = application.readProject(projectIdFrom(project_id)).snapshot;
    return asText({ transcriptSentenceCandidates: snapshot.transcriptSentenceCandidates, semanticUnits: snapshot.semanticUnits, script: snapshot.script, speechSegments: snapshot.speechSegments });
  } catch (error) { return asError(error); }
});

server.registerTool("apply_semantic_units", {
  title: "应用语义单元判断",
  description: "由 semantic-continuity 根据上下文将转写候选编译为完整 SemanticUnit，并明确停顿理由；这一步才会生成 SpeechSegment。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    units: z.array(z.object({
      candidate_ids: z.array(z.string()).min(1),
      text: z.string().min(1).max(2_000),
      kind: z.enum(["statement", "question", "answer", "cause", "conclusion", "contrast", "list_item", "setup", "payoff", "retake", "intentional_repetition"]),
      dependencies: z.array(z.string()).optional(),
      preceding_context: z.string().max(2_000).optional(),
      following_context: z.string().max(2_000).optional(),
      retake_group_id: z.string().optional(),
      confidence: z.number().min(0).max(1).optional(),
      pause_before: z.object({ duration_ms: z.number().int().min(0).max(10_000), reason: z.enum(["sentence", "contrast", "emotion", "breath", "chapter"]) }).optional()
    })).max(200)
  }
}, async (input) => {
  try {
    return asText(application.applySemanticUnits({
      projectId: projectIdFrom(input.project_id),
      baseRevision: input.base_revision_id,
      units: input.units.map((unit) => ({
        candidateIds: unit.candidate_ids,
        text: unit.text,
        kind: unit.kind,
        dependencies: unit.dependencies,
        precedingContext: unit.preceding_context,
        followingContext: unit.following_context,
        retakeGroupId: unit.retake_group_id,
        confidence: unit.confidence,
        pauseBefore: unit.pause_before ? { durationMs: unit.pause_before.duration_ms, reason: unit.pause_before.reason } : undefined
      }))
    }));
  } catch (error) { return asError(error); }
});

const production_apply_authored_script = server.registerTool("apply_authored_script", {
  title: "应用原创新稿",
  description: "将已经过语义审阅的原创新稿整体替换为当前 Script，生成无时间估算的 SpeechSegment。填写 source_note 说明来源；不需要也不允许把新稿绑定到音色素材或转写候选。不是局部追加：旧旁白、字幕和声音包装会按既有 Script 规则失效，写后读取 Revision、Script 与 Impact，再用 VoiceReference 合成真实旁白。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    source_note: z.string().trim().min(1).max(2_000),
    units: z.array(z.object({
      text: z.string().trim().min(1).max(2_000),
      kind: z.enum(["statement", "question", "answer", "cause", "conclusion", "contrast", "list_item", "setup", "payoff", "retake", "intentional_repetition"]),
      dependencies: z.array(z.string()).optional(),
      preceding_context: z.string().max(2_000).optional(),
      following_context: z.string().max(2_000).optional(),
      confidence: z.number().min(0).max(1).optional(),
      pause_before: z.object({ duration_ms: z.number().int().min(0).max(10_000), reason: z.enum(["sentence", "contrast", "emotion", "breath", "chapter"]) }).optional()
    }).strict()).min(1).max(200)
  }
}, async (input) => {
  try {
    return asText(application.applyAuthoredScript({
      projectId: projectIdFrom(input.project_id), baseRevision: input.base_revision_id, sourceNote: input.source_note,
      units: input.units.map((unit) => ({
        text: unit.text, kind: unit.kind, dependencies: unit.dependencies,
        precedingContext: unit.preceding_context, followingContext: unit.following_context, confidence: unit.confidence,
        pauseBefore: unit.pause_before ? { durationMs: unit.pause_before.duration_ms, reason: unit.pause_before.reason } : undefined
      }))
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("apply_script", {
  title: "应用语义 Script",
  description: "按完整语义单元更新最终 Script，并返回新 Revision 与 ImpactReport。",
  inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(), semantic_unit_ids: z.array(z.string()) }
}, async ({ project_id, base_revision_id, semantic_unit_ids }) => {
  try { return asText(application.applyScript({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, semanticUnitIds: semantic_unit_ids })); } catch (error) { return asError(error); }
});

const production_read_speech_asset = server.registerTool("read_speech_asset", {
  title: "读取语音资产",
  description: "读取 SpeechSegment、SegmentAsset、最终 SpeechAsset、可选真实词级对齐与本地 VoiceReference；不会伪造远端 Voice ID。",
  inputSchema: { project_id: z.string().optional() },
  annotations: { readOnlyHint: true }
}, async ({ project_id }) => {
  try {
    const snapshot = application.readProject(projectIdFrom(project_id)).snapshot;
    return asText({
      scriptRevision: snapshot.script.revision,
      voiceReferences: snapshot.voiceReferences,
      speechSegments: snapshot.speechSegments,
      speechSegmentAssets: snapshot.speechSegmentAssets,
      speechAsset: snapshot.speechAsset,
      speechAlignment: snapshot.speechAlignment
    });
  } catch (error) { return asError(error); }
});

server.registerTool("manage_voice_references", {
  title: "登记 VoiceReference",
  description: "将已就绪本地音频 Asset 作为 VoiceReference 登记；不会创建远端 Voice ID。",
  inputSchema: z.object({
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    asset_id: z.string().min(1),
    label: z.string().max(160).optional(),
    usage_note: z.string().max(500).optional()
  }).strict()
}, async ({ project_id, base_revision_id, asset_id, label, usage_note }) => {
  try {
    return asText(application.registerVoiceReference({
      projectId: projectIdFrom(project_id),
      baseRevision: base_revision_id,
      assetId: asset_id,
      label,
      usageNote: usage_note
    }));
  } catch (error) { return asError(error); }
});

const production_read_speech_timing = server.registerTool("read_speech_timing", {
  title: "读取语音时序",
  description: "读取 SpeechTiming 的当前精度、段级范围和可选真实词级对齐摘要；没有对齐审计时不会描述成词级时序。",
  inputSchema: { project_id: z.string().optional() },
  annotations: { readOnlyHint: true }
}, async ({ project_id }) => {
  try {
    const snapshot = application.readProject(projectIdFrom(project_id)).snapshot;
    return asText(snapshot.speechAsset
      ? { scriptRevision: snapshot.speechAsset.scriptRevision, timing: snapshot.speechAsset.timing, speechAlignment: snapshot.speechAlignment }
      : { timing: undefined, speechAlignment: undefined, reason: "尚未组装 SpeechAsset" });
  } catch (error) { return asError(error); }
});

server.registerTool("submit_speech_alignment", {
  title: "提交真实词级强制对齐",
  description: "对当前 SpeechAsset 以明确 Bridge workflow 提交强制对齐。Worker 会动态读取 Schema、上传本地音频和当前 Script，只接收明确 JSON 时间戳；run_id 丢失时不会自动重复提交。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    workflow_id: z.string().min(1).max(240),
    speech_asset_id: z.string().min(1).optional(),
    idempotency_key: z.string().min(1).max(240).optional()
  }
}, async (input) => {
  try {
    return asText(application.submitSpeechAlignment({
      projectId: projectIdFrom(input.project_id),
      baseRevision: input.base_revision_id,
      workflowId: input.workflow_id,
      speechAssetId: input.speech_asset_id,
      idempotencyKey: input.idempotency_key
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("read_speech_alignment", {
  title: "读取真实词级对齐",
  description: "读取当前 Revision 绑定的词/字时间戳、SpeechAsset、Script Revision 和 Bridge 审计；没有结果时返回空，不把段级时间升级为词级。",
  inputSchema: { project_id: z.string().optional() },
  annotations: { readOnlyHint: true }
}, async ({ project_id }) => {
  try { return asText({ speechAlignment: application.readSpeechAlignment(projectIdFrom(project_id)) }); } catch (error) { return asError(error); }
});

server.registerTool("rebuild_speech_timeline", {
  title: "修复 SpeechAsset 时间线",
  description: "为旧 Revision 将已就绪 SpeechAsset 重新写入 Dialogue 轨并恢复稳定字幕；不重新调用 OmniVoice。",
  inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive() }
}, async ({ project_id, base_revision_id }) => {
  try {
    return asText(application.rebuildSpeechAssetTimeline({
      projectId: projectIdFrom(project_id),
      baseRevision: base_revision_id
    }));
  } catch (error) { return asError(error); }
});

const production_submit_speech_placement = server.registerTool("submit_speech_placement", {
  title: "按帧编排已生成旁白",
  description: "按 Script 顺序给全部已就绪 SpeechSegment 指定起始帧；可给 duration_frames 为末段后补静音，令总轨覆盖完整场景。媒体 Worker 复用段音频并插入静音，完成后在同一 Revision 更新 Dialogue 总轨、SpeechTiming 和字幕；不重新合成声音。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    placements: z.array(z.object({ speech_segment_id: z.string().min(1), start_frame: z.number().int().nonnegative() })).min(1),
    duration_frames: z.number().int().positive().optional(),
    idempotency_key: z.string().trim().min(1)
  }
}, async ({ project_id, base_revision_id, placements, duration_frames, idempotency_key }) => {
  try {
    return asText(application.submitSpeechPlacement({
      projectId: projectIdFrom(project_id), baseRevision: base_revision_id,
      placements: placements.map((placement) => ({ speechSegmentId: placement.speech_segment_id, startFrame: placement.start_frame })),
      durationFrames: duration_frames,
      idempotencyKey: idempotency_key
    }));
  } catch (error) { return asError(error); }
});

const production_submit_voice_synthesis = server.registerTool("submit_voice_synthesis", {
  title: "提交段级声音合成",
  description: "按当前 SpeechSegment 文本调用 OmniVoice；省略参考参数时由服务端使用已配置的本地音色，不必向用户索要音频路径。指定 VoiceReference 时上传该参考覆盖默认音色。返回可跟踪 Job；默认音色工作流未配置时明确报错。",
  inputSchema: {
    project_id: z.string().optional(),
    voice_reference_id: z.string().min(1).optional(),
    voice_reference_asset_id: z.string().min(1).optional(),
    speech_segment_ids: z.array(z.string()).optional(),
    idempotency_key: z.string().optional()
  }
}, async ({ project_id, voice_reference_id, voice_reference_asset_id, speech_segment_ids, idempotency_key }) => {
  try {
    return asText(application.submitVoiceSynthesis({
      projectId: projectIdFrom(project_id),
      voiceReferenceId: voice_reference_id,
      voiceReferenceAssetId: voice_reference_asset_id,
      speechSegmentIds: speech_segment_ids,
      idempotencyKey: idempotency_key
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("submit_dialogue_processing", {
  title: "生成对白处理试听候选",
  description: "仅处理当前完整 SpeechAsset。必须先通过真实复听明确噪声、低频、齿音、响度或峰值问题并说明依据；Worker 生成原声、最小处理和强处理的对比候选，但不会自动替换当前 Dialogue。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    issue_types: z.array(z.enum(["noise", "low_frequency", "sibilance", "loudness", "true_peak"])).min(1).max(5),
    evidence_note: z.string().trim().min(1).max(2_000),
    idempotency_key: z.string().trim().min(1).max(240).optional()
  }
}, async ({ project_id, base_revision_id, issue_types, evidence_note, idempotency_key }) => {
  try {
    return asText(application.submitDialogueProcessing({
      projectId: projectIdFrom(project_id),
      baseRevision: base_revision_id,
      issueTypes: issue_types,
      evidenceNote: evidence_note,
      idempotencyKey: idempotency_key
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("select_dialogue_processing_variant", {
  title: "选择当前对白处理候选",
  description: "在完整试听原声、最小处理和强处理版本后，显式选择要写入 Dialogue 轨的版本。此操作创建新 Revision，并会要求重新复核词级对齐和生成型人物口型。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    profile: z.enum(["original", "minimal", "strong"])
  }
}, async ({ project_id, base_revision_id, profile }) => {
  try {
    return asText(application.selectDialogueProcessingVariant({
      projectId: projectIdFrom(project_id),
      baseRevision: base_revision_id,
      profile
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("read_captions", {
  title: "读取字幕卡",
  description: "读取当前 Revision、普通字幕样式归属、全片 captionFormat 和字幕卡；卡片保留语音来源文字与真实时序精度。",
  inputSchema: { project_id: z.string().optional() },
  annotations: { readOnlyHint: true }
}, async ({ project_id }) => {
  try {
    const { snapshot, revision } = application.readProject(projectIdFrom(project_id));
    return asText({ projectId: snapshot.project.id, revision: revision.number, presentation: snapshot.timeline.captionFormat ? "global" : "legacy_per_card", captionFormat: snapshot.timeline.captionFormat, captions: snapshot.timeline.captions, captionImports: snapshot.timeline.captionImports ?? [] });
  } catch (error) { return asError(error); }
});

server.registerTool("manage_captions", {
  title: "导入用户原 SRT 字幕",
  description: "import_srt 沿原生字幕管线原子导入用户 SRT 正文。必须提供真实来源名称、时间线半开目标范围、写入策略和幂等键。局部 SRT 默认 offset_ms=0，不根据目标起点二次平移；只使用显式偏移。保留原文和毫秒，以项目帧率最近帧量化，单边误差最多半帧；空范围、越界、重叠或损坏块全部拒绝，不部分写入。replace_range 替换范围内整卡，涉及原声 Program 须覆盖整组。subtitle_exact 只表示原文件段时间，不冒称 ASR 或词级对齐；统一样式仍由 edit_captions 管理。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    action: z.literal("import_srt"),
    srt_text: z.string().min(1).max(2_000_000),
    source_name: z.string().trim().min(1).max(500),
    offset_ms: z.number().int().safe().optional(),
    target_range: z.object({ start_frame: z.number().int().nonnegative(), end_frame: z.number().int().positive() }).strict(),
    write_policy: z.enum(["reject_conflicts", "replace_range"]),
    idempotency_key: z.string().trim().min(1).max(240)
  }
}, async ({ project_id, base_revision_id, srt_text, source_name, offset_ms, target_range, write_policy, idempotency_key }) => {
  try {
    return asText(application.importSrtCaptions({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, srtText: srt_text,
      sourceName: source_name, offsetMs: offset_ms, targetRange: { startFrame: target_range.start_frame, endFrame: target_range.end_frame },
      writePolicy: write_policy, idempotencyKey: idempotency_key }));
  } catch (error) { return asError(error); }
});

server.registerTool("edit_captions", {
  title: "编辑普通字幕与全片样式",
  description: "set_global_format 只传 format，统一全片普通字幕并由后续新卡继承。font_id 使用 read_motion_capabilities 的登记字体，max_lines 为行数上限，底板随实际行数向上增高、底部固定。统一后 update/reset 只改正文、纠错和显示范围，禁止单卡样式和强调。未切换的旧项目保留历史局部编辑与 bulk_source_format；不改声音和真实时间。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    caption_id: z.string().min(1).optional(),
    caption_ids: z.array(z.string().min(1)).min(1).max(200).optional(),
    action: z.enum(["update", "reset", "bulk_source_format", "set_global_format"]),
    text: z.string().max(80).optional(),
    display: captionDisplaySchema.nullable().optional().describe("仅改变显示。shown 可指定本卡内的时间线绝对帧半开 ranges；hidden 隐藏整卡；null 恢复整卡显示。"),
    source_text_review: sourceCaptionTextReviewSchema.optional().describe("显示纠错依据：listening 实际回听（兼容仅 note）；confirmed_script 须提供 scriptRevision 和 speechSegmentIds 并核验当前配音关系；user_instruction 须提供 instruction 与 source。只改显示，不改变原音频或时间"),
    format: z.object({
      font_id: z.string().regex(/^[a-z][a-z0-9-]{0,79}$/u).optional(),
      line_height: z.number().min(1).max(2).optional(),
      max_lines: z.union([z.literal(1), z.literal(2)]).optional(),
      padding_horizontal: z.number().min(0).max(72).optional(),
      padding_vertical: z.number().min(0).max(72).optional(),
      border_radius: z.number().min(0).max(72).optional(),
      box_width: z.enum(["content", "full"]).optional(),
      text_shadow: captionTextShadowSchema.nullable().optional().describe("null 关闭字幕阴影；对象指定偏移、模糊、颜色与透明度；省略保留当前外观，旧卡缺省沿用黑影"),
      placement: captionPlacementSchema.nullable().optional(),
      font_size: z.number().int().min(16).max(72).optional(),
      font_weight: z.number().int().min(400).max(900).optional(),
      color: z.string().regex(/^#[0-9a-f]{6}$/iu, "颜色必须是 #RRGGBB").optional(),
      background_color: z.string().regex(/^#[0-9a-f]{6}$/iu, "颜色必须是 #RRGGBB").nullable().optional(),
      background_opacity: z.number().min(0.1).max(1).nullable().optional().describe("背景透明度0.1–1；取消背景使用background_color:null并省略本字段，不能传0"),
      bottom_percent: z.number().min(0).max(95).optional(),
      horizontal_inset_percent: z.number().min(0).max(45).optional(),
      text_align: z.enum(["left", "center", "right"]).optional()
    }).strict().optional(),
    emphasis: z.object({
      text: z.string().min(1).max(40),
      occurrence: z.number().int().nonnegative(),
      color: z.string().regex(/^#[0-9a-f]{6}$/iu, "颜色必须是 #RRGGBB").optional(),
      background_color: z.string().regex(/^#[0-9a-f]{6}$/iu, "颜色必须是 #RRGGBB").optional(),
      font_weight: z.number().int().min(400).max(900).optional(),
      scale: z.number().min(0.8).max(1.35).optional()
    }).strict().nullable().optional()
  }
}, async ({ project_id, base_revision_id, caption_id, caption_ids, action, text, format, emphasis, source_text_review, display }) => {
  try {
    return asText(application.editCaptions({
      projectId: projectIdFrom(project_id),
      baseRevision: base_revision_id,
      captionId: caption_id,
      captionIds: caption_ids,
      sourceTextReview: source_text_review,
      display,
      action,
      text,
      format: format === undefined ? undefined : {
        fontId: format.font_id,
        lineHeight: format.line_height,
        maxLines: format.max_lines,
        paddingHorizontal: format.padding_horizontal,
        paddingVertical: format.padding_vertical,
        borderRadius: format.border_radius,
        boxWidth: format.box_width,
        textShadow: format.text_shadow,
        placement: format.placement,
        fontSize: format.font_size,
        fontWeight: format.font_weight,
        color: format.color,
        backgroundColor: format.background_color,
        backgroundOpacity: format.background_opacity,
        bottomPercent: format.bottom_percent,
        horizontalInsetPercent: format.horizontal_inset_percent,
        textAlign: format.text_align
      },
      emphasis: emphasis === undefined || emphasis === null ? emphasis : {
        text: emphasis.text,
        occurrence: emphasis.occurrence,
        color: emphasis.color,
        backgroundColor: emphasis.background_color,
        fontWeight: emphasis.font_weight,
        scale: emphasis.scale
      }
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("place_narration", {
  title: "放置已有旁白原音",
  description: "把已登记的原音频放到 Dialogue 轨，按真实源帧范围原速播放，不重新合成、循环或拉伸。目标终点由源长度计算且不能超出可播放视觉主线；有效已放置 ManagedMotion 可作为主线，空 Scene、失效 Cue 和声音自身不能。返回新 Revision；结果未知先读回原项目与 Item，不能重复创建。修改已有原音时传 timeline_item_id，不覆盖合成语音 Item。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    asset_id: z.string().min(1),
    start_frame: z.number().int().nonnegative(),
    source_start_frame: z.number().int().nonnegative().optional(),
    source_end_frame: z.number().int().positive().optional(),
    timeline_item_id: z.string().min(1).optional(),
    gain_db: z.number().min(-48).max(12).optional()
  }
}, async (input) => {
  try {
    return asText(application.placeNarration({ projectId: projectIdFrom(input.project_id), baseRevision: input.base_revision_id,
      assetId: input.asset_id, startFrame: input.start_frame, sourceStartFrame: input.source_start_frame,
      sourceEndFrame: input.source_end_frame, timelineItemId: input.timeline_item_id, gainDb: input.gain_db }));
    } catch (error) {
      // 本入口的这些检查均发生于事务提交前；未知异常和版本冲突保留原恢复合同。
      if (error instanceof DomainError && ["NARRATION_ITEM_NOT_FOUND", "NARRATION_SYNTHESIZED_ITEM", "NARRATION_OUT_OF_PROGRAM",
        "INVALID_AUDIO_SOURCE_RANGE", "INVALID_AUDIO_FRAME", "INVALID_AUDIO_GAIN", "AUDIO_PROGRAM_NOT_READY", "AUDIO_ASSET_NOT_READY", "TRACK_OVERLAP", "TRACK_LOCKED", "ASSET_NOT_FOUND"].includes(error.code)) {
        return { ...asText({ error: error.message, message: error.message, code: error.code, stage: "validation", sideEffects: "none", safeToRetry: true, recovery: "correct_input" }), isError: true };
      }
      return asError(error);
    }
});

server.registerTool("manage_audio", {
  title: "管理 BGM 与 SFX",
  description: "将已就绪的本地音频作为 BGM 或 SFX 写入专用轨。BGM 用 start_frame/end_frame 指定主线内范围，支持有限淡入淡出、循环和 Dialogue Duck；SFX 用 event_frame/onset_offset_frames 定位，不能用 BGM 范围参数代替。空 Scene、未放置或失效作品不构成主线，声音不能延长视觉；已有旁白用 place_narration。SFX 的 event_frame 是计划同步的事件，onset_offset_frames 是所选源范围内的偏移；检测候选或尚未复听时用 onset_review.status=inconclusive（缺省也是待审）并说明依据，允许草稿混合，待听结论作为质量待办记录，不自动阻挡导出。只有实际复听所选原文件范围后才能写 confirmed，仍不代表成片混合声画通过。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    action: z.enum(["create", "update", "remove"]),
    audio_cue_id: z.string().min(1).optional(),
    kind: z.enum(["bgm", "sfx"]).optional(),
    design: audioDesignSchema.optional(),
    asset_id: z.string().min(1).optional(),
    purpose: z.string().max(800).optional(),
    start_frame: z.number().int().nonnegative().optional(),
    end_frame: z.number().int().positive().optional(),
    source_start_frame: z.number().int().nonnegative().optional(),
    source_end_frame: z.number().int().positive().optional(),
    loop: z.boolean().optional(),
    gain_db: z.number().min(-48).max(12).optional(),
    fade_in_frames: z.number().int().min(0).max(480).optional(),
    fade_out_frames: z.number().int().min(0).max(480).optional(),
    event_frame: z.number().int().nonnegative().optional(),
    onset_offset_frames: z.number().int().nonnegative().optional(),
    onset_review: z.object({ status: z.enum(["confirmed", "inconclusive"]), note: z.string().min(16).max(2400) }).strict().optional(),
    effect_event: z.object({
      effect_cue_id: z.string().min(1),
      event_name: z.string().trim().min(1).max(160),
      local_frame: z.number().int().nonnegative(),
      end_local_frame: z.number().int().positive().optional(),
      event_id: z.string().optional(),
      work_version: z.string().optional(),
      sync_offset_frames: z.number().int().optional()
    }).strict().nullable().optional(),
    ducking: z.object({
      enabled: z.boolean().optional(),
      reduction_db: z.number().min(-36).max(-1).optional(),
      attack_frames: z.number().int().min(0).max(240).optional(),
      release_frames: z.number().int().min(0).max(240).optional(),
      hold_frames: z.number().int().min(0).max(240).optional()
    }).strict().optional()
  }
}, async (input) => {
  try {
    return asText(application.manageAudio({
      projectId: projectIdFrom(input.project_id),
      baseRevision: input.base_revision_id,
      action: input.action,
      audioCueId: input.audio_cue_id,
      kind: input.kind,
      design: input.design,
      assetId: input.asset_id,
      purpose: input.purpose,
      startFrame: input.start_frame,
      endFrame: input.end_frame,
      sourceStartFrame: input.source_start_frame,
      sourceEndFrame: input.source_end_frame,
      loop: input.loop,
      gainDb: input.gain_db,
      fadeInFrames: input.fade_in_frames,
      fadeOutFrames: input.fade_out_frames,
      eventFrame: input.event_frame,
      onsetOffsetFrames: input.onset_offset_frames,
      onsetReview: input.onset_review,
      effectEvent: input.effect_event === null ? null : input.effect_event ? {
        effectCueId: input.effect_event.effect_cue_id,
        eventName: input.effect_event.event_name,
        localFrame: input.effect_event.local_frame,
        endLocalFrame: input.effect_event.end_local_frame,
        eventId: input.effect_event.event_id,
        workVersion: input.effect_event.work_version,
        syncOffsetFrames: input.effect_event.sync_offset_frames
      } : undefined,
      ducking: input.ducking === undefined ? undefined : {
        enabled: input.ducking.enabled,
        reductionDb: input.ducking.reduction_db,
        attackFrames: input.ducking.attack_frames,
        releaseFrames: input.ducking.release_frames,
        holdFrames: input.ducking.hold_frames
      }
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("assemble_presenter_track", {
  title: "组装 Presenter A-roll",
  description: "仅将明确选择的已就绪视频拼接到 Actor / A-roll 轨；不会按素材数量猜测叙事 Scene。",
  inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(), asset_ids: z.array(z.string()).min(1) }
}, async ({ project_id, base_revision_id, asset_ids }) => {
  try { return asText(application.assemblePresenterTrack({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, assetIds: asset_ids })); } catch (error) { return asError(error); }
});

server.registerTool("edit_presenter_source", {
  title: "裁剪原声人物片段",
  description: "对既有无Mask、use_source_audio导入人物Item按明确保留源区间原子裁剪/拆分，原视频与原声同步；源帧统一使用项目FPS，范围有序且不重叠，空列表仅可删除非最后一条主画面。自动前移后续主轨及准确字幕，保留字幕版式与Provider时间证据；切口跨字幕卡会拒绝，须先按真实token分卡，不能按字数估时。与切口相交的效果、受影响Cutaway/BGM/SFX会标stale待复核，不生成媒体或隐式Job。先审阅源片、记录理由；有未终态Job/锁定轨道/独立Dialogue时拒绝。写后读回Impact并真实预览复听。",
  inputSchema: {
    project_id: z.string().optional(), base_revision_id: z.number().int().positive(), timeline_item_id: z.string(),
    keep_ranges: z.array(z.object({ source_start_frame: z.number().int().nonnegative(), source_end_frame: z.number().int().positive() }).strict()).max(160),
    reason: z.string().trim().min(1).max(2000)
  }
}, async (input) => {
  try { return asText(application.editPresenterSource({ projectId: projectIdFrom(input.project_id), baseRevision: input.base_revision_id,
    timelineItemId: input.timeline_item_id, reason: input.reason,
    keepRanges: input.keep_ranges.map((range) => ({ sourceStartFrame: range.source_start_frame, sourceEndFrame: range.source_end_frame })) })); }
  catch (error) { return asError(error); }
});

server.registerTool("compile_presenter_scenes", {
  title: "编译 Presenter 叙事场景",
  description: "将已建立的 Story Beat、语义判断与视觉方案编译为 PresenterScene；每个 A-roll Item 都必须被明确的 Scene 覆盖。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    scenes: z.array(z.object({
      title: z.string().min(1).max(160),
      purpose: z.string().min(1).max(800),
      start_frame: z.number().int().min(0),
      end_frame: z.number().int().positive(),
      narrative_beat_ids: z.array(z.string()).optional(),
      style_pack_id: z.string().max(160).optional()
    })).min(1).max(80)
  }
}, async (input) => {
  try {
    return asText(application.compilePresenterScenes({
      projectId: projectIdFrom(input.project_id),
      baseRevision: input.base_revision_id,
      scenes: input.scenes.map((scene) => ({
        title: scene.title,
        purpose: scene.purpose,
        startFrame: scene.start_frame,
        endFrame: scene.end_frame,
        narrativeBeatIds: scene.narrative_beat_ids,
        stylePackId: scene.style_pack_id
      }))
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("create_presenter_timeline", {
  title: "兼容创建 Presenter 主线",
  description: "旧客户端兼容入口：会按素材数量临时分组。正式创作请依次使用 assemble_presenter_track 与 compile_presenter_scenes。",
  inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(), asset_ids: z.array(z.string()).min(1), scene_size: z.number().int().min(1).max(8).optional() }
}, async ({ project_id, base_revision_id, asset_ids, scene_size }) => {
  try { return asText(application.buildPresenterTimeline({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, assetIds: asset_ids, sceneSize: scene_size })); } catch (error) { return asError(error); }
});

server.registerTool("align_presenter_to_speech", {
  title: "按旁白收齐 Presenter 主线",
  description: "将未被 direct_override 保护的 Presenter 主画面裁短到当前 SpeechAsset；遇到缺画面或既有 Cue 时明确拒绝自动改写。",
  inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive() }
}, async ({ project_id, base_revision_id }) => {
  try {
    return asText(application.alignPresenterToSpeech({
      projectId: projectIdFrom(project_id),
      baseRevision: base_revision_id
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("read_narrative_map", {
  title: "读取视觉解释 NarrativeMap",
  description: "读取当前 Revision 的观众问题、知识状态、递进问题与证据交接；它不另建一份 Story。",
  inputSchema: { project_id: z.string().optional() },
  annotations: { readOnlyHint: true }
}, async ({ project_id }) => {
  try { return asText(application.readNarrativeMap({ projectId: projectIdFrom(project_id) })); } catch (error) { return asError(error); }
});

server.registerTool("manage_narrative_map", {
  title: "管理视觉解释 NarrativeMap",
  description: "将既有 Story Beat 映射为观众已知信息、当前问题、新理解和延迟披露。变更会让依赖该拍的 Explainer Program 明确失效，而不会静默沿用旧画面。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    viewer_question: z.string().min(1).max(800),
    promised_model: z.string().min(1).max(1_200),
    conclusion: z.string().min(1).max(1_200),
    beats: z.array(z.object({
      narrative_beat_id: z.string().min(1),
      entering_knowledge: z.string().min(1).max(1_200),
      question: z.string().min(1).max(1_200),
      new_knowledge: z.string().min(1).max(1_200),
      deferred_information: z.string().min(1).max(1_200),
      claim: z.string().min(1).max(1_200).optional(),
      evidence_capture_ids: z.array(z.string().min(1)).max(40).optional(),
      scene_ids: z.array(z.string().min(1)).max(40).optional()
    }).strict()).min(1).max(80)
  }
}, async (input) => {
  try {
    return asText(application.manageNarrativeMap({
      projectId: projectIdFrom(input.project_id),
      baseRevision: input.base_revision_id,
      viewerQuestion: input.viewer_question,
      promisedModel: input.promised_model,
      conclusion: input.conclusion,
      beats: input.beats.map((beat) => ({
        narrativeBeatId: beat.narrative_beat_id,
        enteringKnowledge: beat.entering_knowledge,
        question: beat.question,
        newKnowledge: beat.new_knowledge,
        deferredInformation: beat.deferred_information,
        claim: beat.claim,
        evidenceCaptureIds: beat.evidence_capture_ids,
        sceneIds: beat.scene_ids
      }))
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("read_evidence_capture", {
  title: "读取证据快照",
  description: "读取已本地化真实来源、页面快照、原文摘录、适用限制和归一化高亮；不会把生成图或网页标题当成证据。",
  inputSchema: { project_id: z.string().optional(), evidence_capture_id: z.string().min(1).optional() },
  annotations: { readOnlyHint: true }
}, async ({ project_id, evidence_capture_id }) => {
  try { return asText(application.readEvidenceCapture({ projectId: projectIdFrom(project_id), evidenceCaptureId: evidence_capture_id })); } catch (error) { return asError(error); }
});

server.registerTool("manage_evidence_capture", {
  title: "管理证据快照与页面高亮",
  description: "登记或更新真实来源 Asset、非生成页面截图、原文摘录、主张、限制和页面高亮。create 必须提供 source_asset_id、source_title、source_url、excerpt、claim、limitation 和1到12个 highlights；update/remove 必须提供 evidence_capture_id，update 省略字段会保留原值，remove 无需 highlights。高亮按 snapshot_asset_id 对应页面快照的完整宽高归一化；未指定快照时使用 source_asset_id 页面。x/y为左上角，width/height为框大小，均为0到1比例而非像素，宽高必须大于0，x+width<=1且y+height<=1。更新会让依赖证据的 Explainer Scene 失效，待重新编译和预览。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    action: z.enum(["create", "update", "remove"]),
    evidence_capture_id: z.string().min(1).optional(),
    source_asset_id: z.string().min(1).optional(),
    snapshot_asset_id: z.string().min(1).optional(),
    source_title: z.string().min(1).max(800).optional(),
    publisher: z.string().min(1).max(400).optional(),
    source_url: z.string().url().max(2_000).optional(),
    captured_at: z.string().datetime({ offset: true }).optional(),
    page_or_range: z.string().min(1).max(500).optional(),
    excerpt: z.string().min(1).max(8_000).optional(),
    claim: z.string().min(1).max(2_000).optional(),
    limitation: z.string().min(1).max(2_000).optional(),
    highlights: z.array(evidenceHighlightSchema).min(1).max(12).optional().describe("create必填1到12个框；update省略时保留现有框，提供时替换全部框；remove无需提供。坐标相对完整页面快照宽高归一化，不包含播放器留白或画布尺寸。")
  }
}, async (input) => {
  try {
    return asText(application.manageEvidenceCapture({
      projectId: projectIdFrom(input.project_id),
      baseRevision: input.base_revision_id,
      action: input.action,
      evidenceCaptureId: input.evidence_capture_id,
      sourceAssetId: input.source_asset_id,
      snapshotAssetId: input.snapshot_asset_id,
      sourceTitle: input.source_title,
      publisher: input.publisher,
      sourceUrl: input.source_url,
      capturedAt: input.captured_at,
      pageOrRange: input.page_or_range,
      excerpt: input.excerpt,
      claim: input.claim,
      limitation: input.limitation,
      highlights: input.highlights
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("read_explainer_scene_programs", {
  title: "读取 Explainer Scene Program",
  description: "读取当前 Revision 中已编译的场景视觉语法、局部状态、素材与缓存键；只读且不把 Program 当成第二份 Timeline。",
  inputSchema: { project_id: z.string().optional(), scene_id: z.string().min(1).optional() },
  annotations: { readOnlyHint: true }
}, async ({ project_id, scene_id }) => {
  try { return asText(application.readExplainerScenePrograms({ projectId: projectIdFrom(project_id), sceneId: scene_id })); } catch (error) { return asError(error); }
});

server.registerTool("set_explainer_program_enabled", {
  title: "局部启停场景主视觉",
  description: "只启停指定 ExplainerProgram 的渲染；保留宿主 Scene 语义、ManagedMotion Cue、字幕、音效和素材。不会修复 stale，不会整批重编。停用后需预览检查替代画面及真实退出。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    program_id: z.string().min(1),
    enabled: z.boolean()
  }
}, async (input) => {
  try {
    return asText(application.setExplainerProgramEnabled({
      projectId: projectIdFrom(input.project_id), baseRevision: input.base_revision_id,
      programId: input.program_id, enabled: input.enabled
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("compile_explainer_scenes", {
  title: "编译视觉解释场景",
  description: "将 NarrativeMap Beat 原子编译为带内置主视觉的 ExplainerScene、Program 与 VisualTreatment。按 kind 提供该分支必需的 props 与真实素材，每个场景需四阶段连续局部状态。原创 ManagedMotion 独立承担主视觉时，可用 create_scene 建立基础 ExplainerScene 再放置作品，无需先编译随后停用内置 Program；承载 Scene 必须包含完整作品范围，多 Beat 覆盖声明不允许 Cue 跨 Scene 边界。失败先检查 isError 并保留完整 text；业务错误返回 JSON code/message，协议参数错误可能是文本。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    plans: z.array(explainerPlanWithContent({
      title: z.string().min(1).max(160),
      purpose: z.string().min(1).max(1_200),
      start_frame: z.number().int().nonnegative(),
      end_frame: z.number().int().positive(),
      narrative_map_beat_id: z.string().min(1),
      primary_task: z.string().min(1).max(1_200),
      asset_ids: z.array(z.string().min(1)).max(60).optional(),
      evidence_capture_id: z.string().min(1).optional(),
      states: z.array(explainerStateSchema).min(4).max(12),
      style_pack_id: z.string().min(1).max(160).optional(),
      visual_treatment: explainerVisualTreatmentSchema.optional()
    }).refine((plan) => plan.end_frame > plan.start_frame, {
      message: "Explainer 场景结束帧必须大于开始帧"
    })).min(1).max(80)
  }
}, async (input) => {
  try {
    return asText(application.compileExplainerScenes({
      projectId: projectIdFrom(input.project_id),
      baseRevision: input.base_revision_id,
      plans: input.plans.map((plan) => ({
        title: plan.title,
        purpose: plan.purpose,
        startFrame: plan.start_frame,
        endFrame: plan.end_frame,
        narrativeMapBeatId: plan.narrative_map_beat_id,
        kind: plan.kind,
        primaryTask: plan.primary_task,
        assetIds: plan.asset_ids,
        evidenceCaptureId: plan.evidence_capture_id,
        states: plan.states.map((state) => ({
          id: state.id,
          phase: state.phase,
          startFrame: state.start_frame,
          endFrame: state.end_frame,
          label: state.label,
          detail: state.detail
        })),
        props: plan.props,
        stylePackId: plan.style_pack_id,
        visualTreatment: plan.visual_treatment ? {
          mode: plan.visual_treatment.mode,
          intensity: plan.visual_treatment.intensity,
          primaryAttention: plan.visual_treatment.primary_attention,
          narrativePurpose: plan.visual_treatment.narrative_purpose,
          quietReason: plan.visual_treatment.quiet_reason,
          fallbackPlan: plan.visual_treatment.fallback_plan
        } : undefined
      }))
    }));
  } catch (error) { return { ...asText({ code: error instanceof DomainError ? error.code : "EXPLAINER_COMPILE_FAILED", message: error instanceof Error ? error.message : String(error) }), isError: true }; }
});

server.registerTool("read_vlog_plan", {
  title: "读取 Vlog 剪辑计划",
  description: "读取当前 Revision 的镜头边界证据、Event Map、Shot Select、环境声和人工确认的音乐拍点；不会把技术边界解释成事件或自动剪辑。",
  inputSchema: { project_id: z.string().optional() },
  annotations: { readOnlyHint: true }
}, async ({ project_id }) => {
  try { return asText(application.readVlogPlan(projectIdFrom(project_id))); } catch (error) { return asError(error); }
});

server.registerTool("submit_vlog_analysis", {
  title: "提交 Vlog 镜头边界分析",
  description: "对已完成媒体分析的实拍视频执行 FFmpeg 场景变化检测，回传源范围、变化分数与音轨事实。它不会推断人物动作、事件意义，也不会自动选择或剪辑镜头。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    asset_ids: z.array(z.string().min(1)).min(1).max(120),
    scene_threshold: z.number().min(0.05).max(0.9).optional(),
    idempotency_key: z.string().min(1).max(240).optional()
  }
}, async ({ project_id, base_revision_id, asset_ids, scene_threshold, idempotency_key }) => {
  try {
    return asText(application.submitVlogAnalysis({
      projectId: projectIdFrom(project_id),
      baseRevision: base_revision_id,
      assetIds: asset_ids,
      sceneThreshold: scene_threshold,
      idempotencyKey: idempotency_key
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("manage_vlog_events", {
  title: "管理 Vlog 事件地图",
  description: "将已分析的真实 Shot 组织为导演确认的 Event Map。目标、行动、变化、结果和反应都需要明确写入，系统不会按文件名、画质或镜头数量猜故事。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    action: z.enum(["create", "update", "remove"]),
    event_id: z.string().min(1).optional(),
    order: z.number().int().nonnegative().optional(),
    title: z.string().min(1).max(160).optional(),
    summary: z.string().min(1).max(2_000).optional(),
    shot_analysis_ids: z.array(z.string().min(1)).min(1).max(300).optional(),
    goal: z.string().max(800).optional(),
    action_note: z.string().max(800).optional(),
    change: z.string().max(800).optional(),
    reaction: z.string().max(800).optional(),
    outcome: z.string().max(800).optional(),
    location_note: z.string().max(800).optional(),
    continuity_note: z.string().max(1_200).optional(),
    status: z.enum(["draft", "ready"]).optional()
  }
}, async (input) => {
  try {
    return asText(application.manageVlogEvents({
      projectId: projectIdFrom(input.project_id),
      baseRevision: input.base_revision_id,
      action: input.action,
      eventId: input.event_id,
      order: input.order,
      title: input.title,
      summary: input.summary,
      shotAnalysisIds: input.shot_analysis_ids,
      goal: input.goal,
      actionNote: input.action_note,
      change: input.change,
      reaction: input.reaction,
      outcome: input.outcome,
      locationNote: input.location_note,
      continuityNote: input.continuity_note,
      status: input.status
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("manage_vlog_shot_selects", {
  title: "管理 Vlog Shot Select",
  description: "从 Event Map 的真实镜头边界中明确选择主线素材、镜头功能、连续性理由和原始现场声策略；不会因技术分数高就自动入选。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    action: z.enum(["create", "update", "remove"]),
    shot_select_id: z.string().min(1).optional(),
    event_id: z.string().min(1).optional(),
    shot_analysis_id: z.string().min(1).optional(),
    order: z.number().int().nonnegative().optional(),
    source_start_frame: z.number().int().nonnegative().optional(),
    source_end_frame: z.number().int().positive().optional(),
    function: z.enum(["establish", "action", "detail", "reaction", "transition", "atmosphere"]).optional(),
    selection_reason: z.string().max(1_200).optional(),
    continuity_note: z.string().max(1_200).optional(),
    source_audio_mode: z.enum(["keep", "mute"]).optional(),
    status: z.enum(["planned", "ready"]).optional()
  }
}, async (input) => {
  try {
    return asText(application.manageVlogShotSelects({
      projectId: projectIdFrom(input.project_id),
      baseRevision: input.base_revision_id,
      action: input.action,
      shotSelectId: input.shot_select_id,
      eventId: input.event_id,
      shotAnalysisId: input.shot_analysis_id,
      order: input.order,
      sourceStartFrame: input.source_start_frame,
      sourceEndFrame: input.source_end_frame,
      function: input.function,
      selectionReason: input.selection_reason,
      continuityNote: input.continuity_note,
      sourceAudioMode: input.source_audio_mode,
      status: input.status
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("compile_vlog_montage", {
  title: "编译 Vlog Montage 主线",
  description: "将导演已确认的 Shot Select 按 Event 与 Select 顺序编译到 Background 和 Ambient 轨。视频层会静音，只有明确 keep 的现场声才会在独立 Ambient 轨播放；不会自动变速或按音乐拍点改剪。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    shot_select_ids: z.array(z.string().min(1)).min(1).max(300),
    start_frame: z.number().int().nonnegative().optional(),
    title_prefix: z.string().min(1).max(120).optional()
  }
}, async ({ project_id, base_revision_id, shot_select_ids, start_frame, title_prefix }) => {
  try {
    return asText(application.compileVlogMontage({
      projectId: projectIdFrom(project_id),
      baseRevision: base_revision_id,
      shotSelectIds: shot_select_ids,
      startFrame: start_frame,
      titlePrefix: title_prefix
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("manage_vlog_music_beats", {
  title: "管理 Vlog 人工音乐拍点",
  description: "记录已由人试听确认的 BGM 拍点，供导演参考切点。拍点不会自动移动镜头，也不能代替动作、空间、声音和事件变化。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    action: z.enum(["create", "update", "remove"]),
    beat_id: z.string().min(1).optional(),
    audio_cue_id: z.string().min(1).optional(),
    frame: z.number().int().nonnegative().optional(),
    note: z.string().max(1_000).optional()
  }
}, async ({ project_id, base_revision_id, action, beat_id, audio_cue_id, frame, note }) => {
  try {
    return asText(application.manageVlogMusicBeats({
      projectId: projectIdFrom(project_id),
      baseRevision: base_revision_id,
      action,
      beatId: beat_id,
      audioCueId: audio_cue_id,
      frame,
      note
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("read_multicam_plan", {
  title: "读取多机位同步与切换计划",
  description: "读取同步 Group、每个机位的结构化证据、候选/确认状态及平铺 Cut。自动相关只是 candidate，不能据此假装已经可剪。",
  inputSchema: { project_id: z.string().optional() },
  annotations: { readOnlyHint: true }
}, async ({ project_id }) => {
  try { return asText(application.readMulticamPlan(projectIdFrom(project_id))); } catch (error) { return asError(error); }
});

server.registerTool("submit_multicam_sync", {
  title: "提交多机位音频同步",
  description: "使用输入机位的共同可解码音轨搜索固定偏移，只生成同步候选。机位名称必须显式提供；不会从文件名、creation_time 或画面相似性推断 A/B/C。当前首版只支持相机内录，不支持独立录音机。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    title: z.string().min(1).max(160).optional(),
    asset_ids: z.array(z.string().min(1)).min(2).max(24),
    angle_labels: z.record(z.string().min(1).max(80)),
    reference_asset_id: z.string().min(1).optional(),
    master_audio_asset_id: z.string().min(1).optional(),
    source_ranges: z.record(z.object({
      start_frame: z.number().int().nonnegative(),
      end_frame: z.number().int().positive()
    }).strict().refine((range) => range.end_frame > range.start_frame, {
      message: "同步源区间的结束帧必须大于开始帧"
    })).optional(),
    max_search_seconds: z.number().int().min(20).max(1_800).optional(),
    idempotency_key: z.string().min(1).max(240).optional()
  }
}, async (input) => {
  try {
    return asText(application.submitMulticamSync({
      projectId: projectIdFrom(input.project_id),
      baseRevision: input.base_revision_id,
      title: input.title,
      assetIds: input.asset_ids,
      angleLabels: input.angle_labels,
      referenceAssetId: input.reference_asset_id,
      masterAudioAssetId: input.master_audio_asset_id,
      sourceRanges: input.source_ranges && Object.fromEntries(Object.entries(input.source_ranges).map(([assetId, range]) => [assetId, {
        startFrame: range.start_frame,
        endFrame: range.end_frame
      }])),
      maxSearchSeconds: input.max_search_seconds,
      idempotencyKey: input.idempotency_key
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("create_manual_multicam_group", {
  title: "建立人工多机位同步",
  description: "在所有机位标记同一个拍手、落物或明确动作帧后建立已确认同步 Group。没有共同音轨或自动候选不可信时使用；不允许用文件日期、估算时长或猜测偏移替代同一事件。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    title: z.string().min(1).max(160),
    reference_asset_id: z.string().min(1),
    master_audio_asset_id: z.string().min(1),
    markers: z.array(multicamMarkerSchema).min(2).max(24)
  }
}, async (input) => {
  try {
    return asText(application.createManualMulticamGroup({
      projectId: projectIdFrom(input.project_id),
      baseRevision: input.base_revision_id,
      title: input.title,
      referenceAssetId: input.reference_asset_id,
      masterAudioAssetId: input.master_audio_asset_id,
      markers: input.markers.map((marker) => ({
        assetId: marker.asset_id,
        label: marker.label,
        sourceFrame: marker.source_frame,
        note: marker.note
      }))
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("verify_multicam_group", {
  title: "确认多机位同步预览",
  description: "只可确认已由所属同步 Job 生成并绑定受管并排 Preview 的自动 candidate。在该 Preview 的真实连续播放中核对口型、动作和现场声，并将明确人工核对说明写入 preview_evidence 后才标为 verified；缺少受管 Preview 或说明不能开始切机位。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    group_id: z.string().min(1),
    preview_evidence: z.string().min(1).max(2_000)
  }
}, async ({ project_id, base_revision_id, group_id, preview_evidence }) => {
  try { return asText(application.verifyMulticamGroup({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, groupId: group_id, previewEvidence: preview_evidence })); } catch (error) { return asError(error); }
});

server.registerTool("manage_multicam_cuts", {
  title: "管理多机位切换",
  description: "只在已确认 Group 的同步会话坐标中选择主画面机位、范围和连续性理由。源帧范围由同步偏移计算，不能绕过证据直接猜时间；首版不支持速度补偿。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    action: z.enum(["create", "update", "remove"]),
    group_id: z.string().min(1).optional(),
    cut_id: z.string().min(1).optional(),
    order: z.number().int().nonnegative().optional(),
    angle_asset_id: z.string().min(1).optional(),
    session_start_frame: z.number().int().nonnegative().optional(),
    session_end_frame: z.number().int().positive().optional(),
    reason: z.string().min(1).max(1_200).optional(),
    continuity_note: z.string().min(1).max(1_200).optional()
  }
}, async (input) => {
  try {
    return asText(application.manageMulticamCuts({
      projectId: projectIdFrom(input.project_id),
      baseRevision: input.base_revision_id,
      action: input.action,
      groupId: input.group_id,
      cutId: input.cut_id,
      order: input.order,
      angleAssetId: input.angle_asset_id,
      sessionStartFrame: input.session_start_frame,
      sessionEndFrame: input.session_end_frame,
      reason: input.reason,
      continuityNote: input.continuity_note
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("compile_multicam_program", {
  title: "编译多机位主线",
  description: "把同一已确认 Group 的连续 Cut 平铺到 Background，并从唯一 master audio 机位写入一条 Ambient。所有画面源声会静音；不同 Group、同步候选、会话空档和重叠都会被拒绝。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    group_id: z.string().min(1),
    cut_ids: z.array(z.string().min(1)).min(1).max(300),
    start_frame: z.number().int().nonnegative().optional(),
    title_prefix: z.string().min(1).max(120).optional()
  }
}, async ({ project_id, base_revision_id, group_id, cut_ids, start_frame, title_prefix }) => {
  try { return asText(application.compileMulticamProgram({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, groupId: group_id, cutIds: cut_ids, startFrame: start_frame, titlePrefix: title_prefix })); } catch (error) { return asError(error); }
});

server.registerTool("submit_music_generation", {
  title: "提交受控音乐生成",
  description: "用明确的 Bridge workflow、提示词和精确时长提交音乐生成。Worker 会动态读取 Schema、核验音频输出并保存审计；结果需按实际内容采用。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    workflow_id: z.string().min(1).max(240),
    prompt: z.string().min(1).max(4_000),
    duration_seconds: z.number().int().min(1).max(1_800),
    idempotency_key: z.string().min(1).max(240).optional()
  }
}, async (input) => {
  try {
    return asText(application.submitMusicGeneration({
      projectId: projectIdFrom(input.project_id),
      baseRevision: input.base_revision_id,
      workflowId: input.workflow_id,
      prompt: input.prompt,
      durationSeconds: input.duration_seconds,
      idempotencyKey: input.idempotency_key
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("submit_video_generation", {
  title: "提交受控视频生成",
  description: "提交文生、图生、首尾帧或多参考 MiniMax 视频生成。Worker 会动态读取 Bridge Schema、校验受管输入、下载并验证输出；生成结果不自动进入 Timeline。证据类 AssetRequest 不允许用生成画面替代。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    workflow_id: z.string().min(1).max(240),
    mode: z.enum(["text_to_video", "image_to_video", "first_last_frame", "multi_reference"]),
    input_asset_ids: z.array(z.string().min(1)).max(10).optional(),
    prompt: z.string().trim().min(1).max(4_000),
    duration_seconds: z.number().int().min(1).max(1_800),
    aspect_ratio: z.enum(["9:16", "16:9", "1:1"]).optional(),
    seed: z.number().int().nonnegative().optional(),
    megapixels: z.number().min(0.1).max(16).optional(),
    initial_seed: z.number().int().nonnegative().optional(),
    final_seed: z.number().int().nonnegative().optional(),
    initial_megapixels: z.number().min(0.1).max(16).optional(),
    final_megapixels: z.number().min(0.1).max(16).optional(),
    asset_request_id: z.string().min(1).optional(),
    idempotency_key: z.string().min(1).max(240).optional()
  }
}, async (input) => {
  try {
    return asText(application.submitVideoGeneration({
      projectId: projectIdFrom(input.project_id),
      baseRevision: input.base_revision_id,
      workflowId: input.workflow_id,
      mode: input.mode,
      inputAssetIds: input.input_asset_ids,
      prompt: input.prompt,
      durationSeconds: input.duration_seconds,
      aspectRatio: input.aspect_ratio,
      seed: input.seed,
      megapixels: input.megapixels,
      initialSeed: input.initial_seed,
      finalSeed: input.final_seed,
      initialMegapixels: input.initial_megapixels,
      finalMegapixels: input.final_megapixels,
      assetRequestId: input.asset_request_id,
      idempotencyKey: input.idempotency_key
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("read_actor_performances", {
  title: "读取人物表演",
  description: "读取绑定 Timeline Item 的导入/生成型人物表演、Mask、声音所有权与版本关系。",
  inputSchema: { project_id: z.string().optional() },
  annotations: { readOnlyHint: true }
}, async ({ project_id }) => {
  try {
    const snapshot = application.readProject(projectIdFrom(project_id)).snapshot;
    return asText(snapshot.actorPerformances);
  } catch (error) { return asError(error); }
});

server.registerTool("read_actor_capabilities", {
  title: "读取人物能力档案",
  description: "读取当前项目中已登记的数字人 Provider、输入、Mask、音频驱动口型、局部重生成和隐私信息；参考音频输入本身不等于已验证口型同步，实际提交前仍会读取 Provider 的最新 Schema。",
  inputSchema: { project_id: z.string().optional() },
  annotations: { readOnlyHint: true }
}, async ({ project_id }) => {
  try { return asText(application.listActorCapabilityProfiles(projectIdFrom(project_id))); } catch (error) { return asError(error); }
});

registerPresenterTools(server, application, projectIdFrom);

server.registerTool("manage_actor_capabilities", {
  title: "管理人物能力档案",
  description: "创建、更新或移除项目内的 ActorCapabilityProfile。档案只记录已确认能力；上传音频不自动代表口型同步，也不会把静态布局或生成结果伪装成姿态追踪。",
  inputSchema: z.object({
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    action: z.enum(["create", "update", "remove"]),
    profile_id: z.string().optional(),
    provider: z.literal("ltx23_audio_to_video").optional(),
    label: z.string().min(1).max(120).optional(),
    workflow_id: z.string().min(1).max(200).optional(),
    input_modes: z.array(z.enum(["audio", "text"])).min(1).max(2).optional(),
    mask_modes: z.array(z.enum(["alpha_asset", "embedded_alpha", "none"])).min(1).max(3).optional(),
    supports_reference_image: z.boolean().optional(),
    supports_reference_video: z.boolean().optional(),
    supports_audio_driven_lip_sync: z.boolean().optional(),
    supports_gaze_control: z.boolean().optional(),
    supports_gesture_control: z.boolean().optional(),
    supports_partial_regeneration: z.boolean().optional(),
    max_duration_seconds: z.number().int().min(1).max(1800).optional(),
    privacy_note: z.string().min(1).max(2000).optional()
  }).strict()
}, async (input) => {
  try {
    return asText(application.manageActorCapabilityProfile({
      projectId: projectIdFrom(input.project_id),
      baseRevision: input.base_revision_id,
      action: input.action,
      profileId: input.profile_id,
      provider: input.provider,
      label: input.label,
      workflowId: input.workflow_id,
      inputModes: input.input_modes,
      maskModes: input.mask_modes,
      supportsReferenceImage: input.supports_reference_image,
      supportsReferenceVideo: input.supports_reference_video,
      supportsAudioDrivenLipSync: input.supports_audio_driven_lip_sync,
      supportsGazeControl: input.supports_gaze_control,
      supportsGestureControl: input.supports_gesture_control,
      supportsPartialRegeneration: input.supports_partial_regeneration,
      maxDurationSeconds: input.max_duration_seconds,
      privacyNote: input.privacy_note
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("manage_actor_performance", {
  title: "登记人物表演与 Mask",
  description: "将 Actor / A-roll Item 绑定为人物表演，并明确原声、Dialogue 或静音的声音所有权；无 Mask 时显式使用前景降级。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    timeline_item_id: z.string().min(1),
    source: z.enum(["imported", "generated"]),
    mask_mode: z.enum(["alpha_asset", "embedded_alpha", "none"]),
    audio_mode: z.enum(["use_source_audio", "use_dialogue_track", "muted"]).optional(),
    mask_asset_id: z.string().optional(),
    speech_asset_id: z.string().optional(),
    capability_profile_id: z.string().optional(),
    layout: actorLayoutSchema.optional(),
    note: z.string().max(500).optional()
  }
}, async (input) => {
  try {
    return asText(application.registerActorPerformance({
      projectId: projectIdFrom(input.project_id),
      baseRevision: input.base_revision_id,
      timelineItemId: input.timeline_item_id,
      source: input.source,
      maskMode: input.mask_mode,
      audioMode: input.audio_mode,
      maskAssetId: input.mask_asset_id,
      speechAssetId: input.speech_asset_id,
      capabilityProfileId: input.capability_profile_id,
      layout: input.layout ? {
        actorHead: input.layout.actor_head,
        actorHands: input.layout.actor_hands
      } : undefined,
      note: input.note
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("prepare_avatar_sources", {
  title: "准备人物视频源",
  description: "只读计算当前 presenter_uses 可复用的真实源、必要连续生成组和校准缺口；不创建计划或修改 Revision。sourceGroupKey 与 planFingerprint 由系统生成。",
  inputSchema: { project_id: z.string().optional(), capability_profile_id: z.string().min(1),
    presenter_use_ids: z.array(z.string().min(1)).optional(), prompt: z.string().trim().min(1).max(4000).optional(),
    attempt: z.string().trim().min(1).max(120).optional() },
  annotations: { readOnlyHint: true }
}, async (input) => {
  try { return asText(application.prepareAvatarSources({ projectId: projectIdFrom(input.project_id),
    capabilityProfileId: input.capability_profile_id, presenterUseIds: input.presenter_use_ids, prompt: input.prompt, attempt: input.attempt })); }
  catch (error) { return asError(error); }
});

server.registerTool("submit_avatar_job", {
  title: "提交按需人物源生成",
  description: "新任务只接受 contract_version=2：从当前 presenter_uses 重新计算并固定真实声音裁片、照片和表演输入。多个不连续缺口按 prepare_avatar_sources 返回的 sourceGroupKey 分别提交。完成只登记源，用 adopt_avatar_source 按当前分镜采用；旧 Job 沿原 Job/Run 恢复，旧 generation_range/placement 参数需升级。",
  inputSchema: z.object({
    project_id: z.string().optional(), base_revision_id: z.number().int().positive(), contract_version: z.literal(2),
    capability_profile_id: z.string().min(1), presenter_use_ids: z.array(z.string().min(1)).min(1),
    source_group_key: z.string().min(1).optional(), plan_fingerprint: z.string().min(1).optional(),
    prompt: z.string().trim().min(1).max(4000).optional(), attempt: z.string().trim().min(1).max(120).optional(),
    idempotency_key: z.string().trim().min(1).max(240).optional()
  }).strict()
}, async (input) => {
  try { return asText(application.submitAvatarSourceGeneration({ projectId: projectIdFrom(input.project_id),
    baseRevision: input.base_revision_id, contractVersion: input.contract_version, capabilityProfileId: input.capability_profile_id,
    presenterUseIds: input.presenter_use_ids, sourceGroupKey: input.source_group_key, planFingerprint: input.plan_fingerprint,
    prompt: input.prompt, attempt: input.attempt, idempotencyKey: input.idempotency_key })); }
  catch (error) { return asError(error); }
});

server.registerTool("adopt_avatar_source", {
  title: "采用当前人物源",
  description: "核对当前出镜需求与真实声音映射，将已登记人物源的合法子范围写入现有 Timeline/ActorPerformance。源音轨静音，源码布局由视觉作者处理。修改 presenter_uses 撤回范围会停用旧使用，源文件保留。",
  inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(),
    presenter_use_id: z.string().min(1), asset_id: z.string().min(1),
    start_frame: z.number().int().nonnegative().optional(), end_frame: z.number().int().positive().optional(),
    layout: actorLayoutSchema.optional() }
}, async (input) => {
  try { return asText(application.adoptAvatarSource({ projectId: projectIdFrom(input.project_id), baseRevision: input.base_revision_id,
    presenterUseId: input.presenter_use_id, assetId: input.asset_id, startFrame: input.start_frame, endFrame: input.end_frame,
    layout: input.layout ? { actorHead: input.layout.actor_head, actorHands: input.layout.actor_hands } : undefined })); }
  catch (error) { return asError(error); }
});

server.registerTool("browse_scene_types", {
  title: "浏览场景类型",
  description: "读取当前第一版可创建的统一 Scene 类型。",
  inputSchema: {},
  annotations: { readOnlyHint: true }
}, async () => asText(["PresenterScene", "ExplainerScene", "VlogMontageScene", "CutawayScene", "EndCardScene"]));

const production_create_scene = server.registerTool("create_scene", {
  title: "创建场景",
  description: "基于明确时间范围创建 Scene，并通过 Revision 原子提交。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    type: z.enum(["PresenterScene", "ExplainerScene", "VlogMontageScene", "CutawayScene", "EndCardScene"]),
    title: z.string().min(1),
    purpose: z.string().min(1),
    start_frame: z.number().int().nonnegative(),
    end_frame: z.number().int().positive(),
    scene_id: z.string().min(1).optional(),
    narrative_beat_ids: z.array(z.string().min(1)).optional(),
    asset_ids: z.array(z.string()).optional()
  }
}, async (input) => {
  try {
    return asText(application.createScene({
      projectId: projectIdFrom(input.project_id),
      baseRevision: input.base_revision_id,
      type: input.type,
      title: input.title,
      purpose: input.purpose,
      startFrame: input.start_frame,
      endFrame: input.end_frame,
      sceneId: input.scene_id, narrativeBeatIds: input.narrative_beat_ids, assetIds: input.asset_ids
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("trim_scene", {
  title: "缩短场景终点",
  description: "在当前 Revision 中安全缩短已有 Scene；绑定内容超出新终点时拒绝提交。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    scene_id: z.string().min(1),
    end_frame: z.number().int().positive()
  }
}, async (input) => {
  try {
    return asText(application.trimScene({ projectId: projectIdFrom(input.project_id), baseRevision: input.base_revision_id, sceneId: input.scene_id, endFrame: input.end_frame }));
  } catch (error) { return asError(error); }
});

const production_manage_visual_treatment = server.registerTool("manage_visual_treatment", {
  title: "管理视觉处理计划",
  description: "保存视觉计划；action=adopt 时将一次导演采用涉及的多个已有计划和素材在同一版本生效。候选设计登记不改变当前采用。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    action: z.enum(["upsert", "remove", "adopt"]),
    adoptions: z.array(z.object({ visual_treatment_id: z.string().min(1),
      adopted_decision_ref: z.object({ production_run_id: z.string().min(1), decision_id: z.string().min(1) }).strict(),
      adopted_material_asset_ids: z.array(z.string().min(1)).optional().describe("本计划明确要求进入作品的展示素材；省略时沿用原清单，空数组表示清空。"), scene_id: z.string().min(1).nullable().optional(),
      narrative_beat_id: z.string().min(1).nullable().optional(), mode: z.enum(["keep_presenter", "quiet", "light_overlay", "remotion", "b_roll", "cutaway", "evidence"]).optional(),
      intensity: z.enum(["quiet", "low", "medium", "high"]).optional(), primary_attention: z.string().max(500).optional(),
      narrative_purpose: z.string().max(800).optional(), quiet_reason: z.string().max(800).nullable().optional(), fallback_plan: z.string().max(800).nullable().optional(),
      presenter_uses: z.array(z.object({ id: z.string().min(1), speech_asset_id: z.string().min(1), reference_image_asset_id: z.string().min(1),
        start_frame: z.number().int().nonnegative(), end_frame: z.number().int().positive(), performance_note: z.string().max(2000),
        timing_evidence: z.object({ kind: z.enum(["aligned", "audio_review"]), note: z.string().trim().min(1) }) }).strict()).optional() }).strict()).min(1).optional(),
    presenter_uses: z.array(z.object({
      id: z.string().min(1), speech_asset_id: z.string().min(1), reference_image_asset_id: z.string().min(1),
      start_frame: z.number().int().nonnegative(), end_frame: z.number().int().positive(), performance_note: z.string().max(2000),
      timing_evidence: z.object({ kind: z.enum(["aligned", "audio_review"]), note: z.string().trim().min(1) })
    }).strict()).optional(),
    adopted_material_asset_ids: z.array(z.string().min(1)).optional().describe("本计划明确要求进入作品的展示素材；按有效简报更新，不填候选、声音或人物参考照。"),
    adopted_decision_ref: z.object({ production_run_id: z.string().min(1), decision_id: z.string().min(1) }).strict().nullable().optional(),
    visual_treatment_id: z.string().min(1).optional(),
    narrative_beat_id: z.string().min(1).optional(),
    scene_id: z.string().min(1).optional(),
    mode: z.enum(["keep_presenter", "quiet", "light_overlay", "remotion", "b_roll", "cutaway", "evidence"]).optional(),
    primary_attention: z.string().max(500).optional(),
    narrative_purpose: z.string().max(800).optional(),
    intensity: z.enum(["quiet", "low", "medium", "high"]).optional(),
    quiet_reason: z.string().max(800).optional(),
    fallback_plan: z.string().max(800).optional()
  }
}, async (input) => {
  try {
    if (input.action === "adopt") return asText(application.applyVisualAdoptions({ projectId: projectIdFrom(input.project_id),
      baseRevision: input.base_revision_id, adoptions: (input.adoptions ?? []).map(item => ({ visualTreatmentId: item.visual_treatment_id,
        adoptedDecisionRef: { productionRunId: item.adopted_decision_ref.production_run_id, decisionId: item.adopted_decision_ref.decision_id },
        adoptedMaterialAssetIds: item.adopted_material_asset_ids, sceneId: item.scene_id, narrativeBeatId: item.narrative_beat_id,
        mode: item.mode, intensity: item.intensity, primaryAttention: item.primary_attention, narrativePurpose: item.narrative_purpose,
        quietReason: item.quiet_reason, fallbackPlan: item.fallback_plan,
        presenterUses: item.presenter_uses?.map(u => ({ id: u.id, speechAssetId: u.speech_asset_id, referenceImageAssetId: u.reference_image_asset_id,
          startFrame: u.start_frame, endFrame: u.end_frame, performanceNote: u.performance_note, timingEvidence: u.timing_evidence })) })) }));
    return asText(application.manageVisualTreatment({
      projectId: projectIdFrom(input.project_id),
      baseRevision: input.base_revision_id,
      action: input.action,
      presenterUses: input.presenter_uses?.map(u => ({ id: u.id, speechAssetId: u.speech_asset_id,
        referenceImageAssetId: u.reference_image_asset_id, startFrame: u.start_frame, endFrame: u.end_frame,
        performanceNote: u.performance_note, timingEvidence: u.timing_evidence })),
      adoptedMaterialAssetIds: input.adopted_material_asset_ids,
      adoptedDecisionRef: input.adopted_decision_ref === null ? null : input.adopted_decision_ref ? {
        productionRunId: input.adopted_decision_ref.production_run_id, decisionId: input.adopted_decision_ref.decision_id
      } : undefined,
      visualTreatmentId: input.visual_treatment_id,
      narrativeBeatId: input.narrative_beat_id,
      sceneId: input.scene_id,
      mode: input.mode,
      primaryAttention: input.primary_attention,
      narrativePurpose: input.narrative_purpose,
      intensity: input.intensity,
      quietReason: input.quiet_reason,
      fallbackPlan: input.fallback_plan
    }));
  } catch (error) { return input.action === "adopt" ? toolErrorResult(error, true) : asError(error); }
});

server.registerTool("manage_cutaways", {
  title: "管理 Cutaway",
  description: "基于已就绪的本地视频创建、调整或移除 Fullscreen/PiP Cutaway，并同步维护 CutawayScene 与顶层 Timeline Item。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    action: z.enum(["create", "update", "remove"]),
    cutaway_id: z.string().min(1).optional(),
    host_scene_id: z.string().min(1).optional(),
    asset_id: z.string().min(1).optional(),
    visual_treatment_id: z.string().min(1).optional(),
    title: z.string().max(160).optional(),
    mode: z.enum(["fullscreen", "pip"]).optional(),
    fit: z.enum(["cover", "contain"]).optional(),
    pip_anchor: z.enum(["top_left", "top_right", "middle_left", "middle_right", "bottom_left", "bottom_right", "center"]).optional(),
    pip_scale: z.number().min(0.2).max(0.6).optional(),
    audio_mode: z.enum(["continue_dialogue", "include_source_audio", "mute_source_audio"]).optional(),
    purpose: z.string().max(800).optional(),
    audience_task: z.string().max(800).optional(),
    source_start_frame: z.number().int().nonnegative().optional(),
    source_end_frame: z.number().int().positive().optional(),
    start_frame: z.number().int().nonnegative().optional(),
    end_frame: z.number().int().positive().optional()
  }
}, async (input) => {
  try {
    return asText(application.manageCutaway({
      projectId: projectIdFrom(input.project_id),
      baseRevision: input.base_revision_id,
      action: input.action,
      cutawayId: input.cutaway_id,
      hostSceneId: input.host_scene_id,
      assetId: input.asset_id,
      visualTreatmentId: input.visual_treatment_id,
      title: input.title,
      mode: input.mode,
      fit: input.fit,
      pipAnchor: input.pip_anchor,
      pipScale: input.pip_scale,
      audioMode: input.audio_mode,
      purpose: input.purpose,
      audienceTask: input.audience_task,
      sourceStartFrame: input.source_start_frame,
      sourceEndFrame: input.source_end_frame,
      startFrame: input.start_frame,
      endFrame: input.end_frame
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("replace_scene_asset", {
  title: "替换 Cutaway 素材",
  description: "只替换一个 Cutaway 的已本地化视频与源范围，不改写其主场景、EffectCue 或其他 Timeline Item。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    cutaway_id: z.string().min(1),
    asset_id: z.string().min(1),
    source_start_frame: z.number().int().nonnegative(),
    source_end_frame: z.number().int().positive()
  }
}, async ({ project_id, base_revision_id, cutaway_id, asset_id, source_start_frame, source_end_frame }) => {
  try {
    return asText(application.replaceSceneAsset({
      projectId: projectIdFrom(project_id),
      baseRevision: base_revision_id,
      cutawayId: cutaway_id,
      assetId: asset_id,
      sourceStartFrame: source_start_frame,
      sourceEndFrame: source_end_frame
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("browse_effect_types", {
  title: "浏览效果类型",
  description: "读取当前 Remotion Effect Registry 中可用的效果类型。",
  inputSchema: {},
  annotations: { readOnlyHint: true }
}, async () => asText(EFFECT_TYPES));

const productionMotionTools = registerMotionTools(server, application, projectIdFrom);
registerObjectResourceTools(server, application);
registerMotionLibraryTools(server, undefined, application, projectIdFrom);
registerCreativeLibraryTools(server, undefined, application, projectIdFrom);
registerMediaIntelligenceTools(server, application, projectIdFrom);
registerSourceResearchTools(server, projectIdFrom);
registerSoundTools(server, application, projectIdFrom);

server.registerTool("manage_effect_cues", {
  title: "管理视觉效果",
  description: "创建、按 cue_id 就地更新或移除单个 EffectCue，均须当前 Revision。范围必须满足 Scene.startFrame ≤ start_frame < end_frame ≤ Scene.endFrame；完整解说主要 Cue 由视觉作者通过 covered_narrative_beat_ids 声明实际覆盖的 Story Beat；ID 须存在并与 Cue 在所属 Scene 内相交。adopt_work通过work_id、target及idempotency_key排队采用已有正式作品，不重新生成；返回motion_adoption短Job。action 默认 create；update 保留 Cue ID 和未指定字段，不能更换 Scene/类型/层级；remove 只移除该 Cue，不删除作品或回退整片。visual_composition 仅用于 fullscreen ManagedMotion 主画面，显式列出被接管人物 Item；省略保持、null 清除，保留唯一原声与源时钟。ManagedMotion 保持固定源码、Props和画幅；source_start_frame/source_end_frame 按项目fps明确选择媒体源范围，长度等于目标范围。replace_range 提供 cue_id、replacement_work_id 与目标 start_frame/end_frame，在一次Revision中保留旧前后段并同步事件引用。正式局部素材来自 submit_motion_work(output_intent=asset)。所属Scene须承载全部目标范围。范围拒绝若返回 validation/none/correct_input，按实际 Scene 范围交回原作者修订后纠正一次，不原样重放。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    action: z.enum(["create", "update", "remove", "replace_range", "adopt_work"]).default("create"),
    idempotency_key: z.string().min(1).optional(),
    work_id: z.string().min(1).optional(),
    target: motionOnSuccessSchema.optional(),
    cue_id: z.string().min(1).optional(),
    replacement_work_id: z.string().min(1).optional(),
    source_start_frame: z.number().int().nonnegative().optional(),
    source_end_frame: z.number().int().positive().optional(),
    scene_id: z.string().optional(),
    type: z.enum(["MetricBackdrop", "ProductFan", "GlowCTA", "PortfolioWall", "CommentCloud", "EvidenceCard", "CameraPunch", "FullScreenMeme", "DeviceShowcase", "ContentCarousel", "EndCard", "ManagedMotion"]).optional(),
    layer: z.enum(["rear", "actor", "front", "fullscreen"]).optional(),
    start_frame: z.number().int().nonnegative().optional(),
    end_frame: z.number().int().positive().optional(),
    anchor_target_id: z.string().optional(),
    note: z.string().optional(),
    narrative_purpose: z.string().max(800).optional(),
    audience_task: z.string().max(800).optional(),
    semantic_anchor: z.object({ type: z.enum(["speech_segment", "narrative_beat", "scene", "absolute"]), target_id: z.string().optional(), relation: z.enum(["anticipate", "land_on", "react_after", "hold_through"]) }).optional(),
    visual_composition: z.object({ role: z.literal("primary"), replaces_actor_item_ids: z.array(z.string().min(1)) }).nullable().optional(),
    covered_narrative_beat_ids: z.array(z.string().min(1)).max(64).optional(),
    spatial_anchor: z.enum(["top_left", "top_right", "middle_left", "middle_right", "bottom_left", "bottom_right", "center", "full_frame"]).optional(),
    asset_bindings: z.array(z.object({ slot: z.string().min(1).max(80), asset_id: z.string().min(1) })).max(12).optional(),
    props: z.record(z.unknown()).optional(),
    motion: z.object({ enter_preset: z.string().max(80).optional(), settle_preset: z.string().max(80).optional(), exit_preset: z.string().max(80).optional(), enter_frames: z.number().int().min(0).max(240).optional(), hold_frames: z.number().int().min(0).max(10_000).optional(), exit_frames: z.number().int().min(0).max(240).optional() }).optional(),
    style_pack_id: z.string().max(160).optional(),
    // 不接受无执行语义的自由文本；具体的创作理由请写入 note / narrative_purpose。
    quality_rules: z.array(z.enum(EFFECT_QUALITY_RULES)).max(EFFECT_QUALITY_RULES.length).optional()
  }
}, async (input) => {
  try {
    const identity = { projectId: projectIdFrom(input.project_id), baseRevision: input.base_revision_id };
    if (input.action === "adopt_work") {
      if (!input.work_id || !input.target || !input.idempotency_key) throw new DomainError("采用需要work_id、target和幂等键", "MOTION_ADOPTION_INPUT_REQUIRED");
      return asText(application.submitMotionAdoption({ ...identity, workId: input.work_id, target: input.target, idempotencyKey: input.idempotency_key }));
    }
    if (input.action !== "create" && !input.cue_id) throw new Error("更新或移除效果必须提供 cue_id");
    if (input.action === "replace_range") {
      if (!input.replacement_work_id || input.start_frame === undefined || input.end_frame === undefined) throw new Error("局部替换需要 cue_id、replacement_work_id 及目标 start_frame/end_frame");
      if (Object.entries(input).some(([key,value])=>value !== undefined && !["project_id","base_revision_id","action","cue_id","replacement_work_id","start_frame","end_frame"].includes(key))) throw new Error("局部替换从原 Cue 继承编排，只接受明确替换范围与素材");
      return asText(application.replaceManagedMotionRange({ ...identity, cueId: input.cue_id!, workId: input.replacement_work_id, startFrame: input.start_frame, endFrame: input.end_frame }));
    }
    if (input.replacement_work_id !== undefined) throw new Error("replacement_work_id 只用于 replace_range");
    if (input.action === "remove") {
      if (Object.entries(input).some(([key, value]) => value !== undefined && !["project_id", "base_revision_id", "action", "cue_id"].includes(key))) throw new Error("移除效果只接受 cue_id 和版本，不接受被忽略的编辑字段");
      return asText(application.removeEffectCue({ ...identity, cueId: input.cue_id! }));
    }
    const details = {
      workId: input.work_id,
      sourceStartFrame: input.source_start_frame,
      sourceEndFrame: input.source_end_frame,
      note: input.note,
      narrativePurpose: input.narrative_purpose,
      audienceTask: input.audience_task,
      semanticAnchor: input.semantic_anchor ? { type: input.semantic_anchor.type, targetId: input.semantic_anchor.target_id, relation: input.semantic_anchor.relation } : undefined,
      visualComposition: input.visual_composition === null ? null : input.visual_composition ? { role: input.visual_composition.role, replacesActorItemIds: input.visual_composition.replaces_actor_item_ids } : undefined,
      coveredNarrativeBeatIds: input.covered_narrative_beat_ids,
      spatialAnchor: input.spatial_anchor,
      assetBindings: input.asset_bindings?.map((binding) => ({ slot: binding.slot, assetId: binding.asset_id })),
      props: input.props,
      motion: input.motion ? Object.fromEntries(Object.entries({
        enterPreset: input.motion.enter_preset,
        settlePreset: input.motion.settle_preset,
        exitPreset: input.motion.exit_preset,
        enterFrames: input.motion.enter_frames,
        holdFrames: input.motion.hold_frames,
        exitFrames: input.motion.exit_frames
      }).filter(([, value]) => value !== undefined)) : undefined,
      stylePackId: input.style_pack_id,
      qualityRules: input.quality_rules
    };
    if (input.action === "update") {
      if (input.scene_id !== undefined || input.type !== undefined || input.layer !== undefined || input.anchor_target_id !== undefined) throw new Error("更新不能更换 Scene/类型/层级；锚点请用 semantic_anchor");
      if (input.start_frame === undefined && input.end_frame === undefined && !Object.values(details).some((value) => value !== undefined)) throw new Error("更新效果至少需要一个明确字段");
      return asText(application.updateEffectCue({ ...identity, cueId: input.cue_id!, startFrame: input.start_frame, endFrame: input.end_frame, ...details }));
    }
    if (input.cue_id !== undefined || !input.scene_id || !input.type || !input.layer || input.start_frame === undefined || input.end_frame === undefined) throw new Error("创建效果须提供 scene_id、type、layer、start_frame、end_frame，且不能指定已有 cue_id");
    return asText(application.createEffectCue({ ...identity, sceneId: input.scene_id, type: input.type, layer: input.layer, startFrame: input.start_frame, endFrame: input.end_frame, anchorTargetId: input.anchor_target_id, ...details }));
  } catch (error) { return asError(error); }
});

server.registerTool("move_item", {
  title: "移动时间线片段",
  description: "以明确 base_revision_id 移动一个 Item；可选择同轨 ripple，冲突会原子回滚。",
  inputSchema: {
    project_id: z.string().optional(),
    base_revision_id: z.number().int().positive(),
    item_id: z.string().min(1),
    start_frame: z.number().int().nonnegative(),
    ripple: z.boolean().optional()
  }
}, async ({ project_id, base_revision_id, item_id, start_frame, ripple }) => {
  try {
    return asText(application.moveItem({
      projectId: projectIdFrom(project_id),
      baseRevision: base_revision_id,
      itemId: item_id,
      startFrame: start_frame,
      ripple
    }));
  } catch (error) { return asError(error); }
});

server.registerTool("preview_timeline", {
  title: "读取时间线窗口",
  description: "读取同一 Revision 的多轨 Timeline、Scene、Caption 与 Cue 结构。",
  inputSchema: { project_id: z.string().optional(), from_frame: z.number().int().nonnegative().optional(), to_frame: z.number().int().positive().optional() },
  annotations: { readOnlyHint: true }
}, async ({ project_id, from_frame, to_frame }) => {
  try {
    const state = application.readProject(projectIdFrom(project_id));
    const from = from_frame ?? 0;
    const to = to_frame ?? state.snapshot.timeline.durationInFrames;
    const overlaps = <T extends { startFrame: number; endFrame: number }>(entry: T) => entry.endFrame > from && entry.startFrame < to;
    return asText({
      revision: state.revision.number,
      timeline: { ...state.snapshot.timeline, items: state.snapshot.timeline.items.filter(overlaps), captions: state.snapshot.timeline.captions.filter(overlaps) },
      scenes: state.snapshot.scenes.filter(overlaps),
      effectCues: state.snapshot.effectCues.filter(overlaps),
      visualTreatments: state.snapshot.visualTreatments.filter((treatment) => !treatment.sceneId || state.snapshot.scenes.some((scene) => scene.id === treatment.sceneId && overlaps(scene))),
      cutaways: state.snapshot.cutaways.filter(overlaps)
    });
  } catch (error) { return asError(error); }
});

const productionCompletionScopeSchema = z.discriminatedUnion("kind", [z.object({ kind: z.literal("project") }), z.object({ kind: z.literal("beats"), beat_ids: z.array(z.string().min(1)).min(1) }), z.object({ kind: z.literal("objects"), object_ids: z.array(z.string().min(1)).min(1) }), z.object({ kind: z.literal("frames"), start_frame: z.number().int().nonnegative(), end_frame: z.number().int().positive() })]);
const productionOperationIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/u);
const applicationCompletionScope = (scope: z.infer<typeof productionCompletionScopeSchema>) => scope.kind === "beats" ? { kind: "beats" as const, beatIds: scope.beat_ids } : scope.kind === "objects" ? { kind: "objects" as const, objectIds: scope.object_ids } : scope.kind === "frames" ? { kind: "frames" as const, startFrame: scope.start_frame, endFrame: scope.end_frame } : { kind: "project" as const };

const production_start_production_run = server.registerTool("start_production_run", {
  title: "开始 ProductionRun",
  description: "建立本次制作审计。完整纯解说新片同时返回制作进度和工程缺项。",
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
    const run = await application.startProductionRun({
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

const hostAssignmentReceipt = Symbol("hostAssignmentReceipt");
const production_update_production_run = server.registerTool("update_production_run", {
  title: "更新制作职责与范围",
  description: "登记分派、接替、任务目标和逐单元交接。watch_job 将原 Job、实际范围、是否必需和回件后的动作关联到当前 Run；完成接回后用 unwatch_job 解除等待。record_unit_handoff 的 submit_draft 将 body 原样保存为受管 Markdown，登记 draft.path 和 draft.sha256，并冻结模板、参考、素材绑定与实料试用。完整解说主单元使用 full_reference，在 body 的 A 节保存完整原片逐拍观察，V2 template.research 保存观察索引。改编引用同项导演批准，独立局部机制使用 local_mechanism。视觉作者发现原稿缺口时用当前视觉票的 return_draft 退回当前 draftId，附原片时间和差异。通过制作前核验后，视觉作者用 submit_comparison 冻结完整动态对照，原创意作者用 review_comparison 复用同稿 A，V2 提交 elementReviews 与 relationReviews，视觉作者用 accept_draft 引用当前对照及确认接件。使用当前审计版本和稳定操作编号，回读 unitHandoffs。",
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
      return asText(await application.updateProductionRun({ ...base, action: input.action, handoff: input.handoff, deviationApprovals }));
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

const production_record_creative_decision = server.registerTool("record_creative_decision", {
  title: "记录创作判断",
  description: "持久化作者判断、真实分派、输入版本和上游决定。observed_relation 写原片实见，decision 和 rationale 写选片用途和理由；主参考改为局部借用时，以新决定的 input_decision_ids 关联原决定并说明取舍。完整新制创意研究登记三层覆盖，covered 填实际研究与本片迁移，not_applicable 说明原因。有未完成层次或阻断问题时登记 pending；完整参考的 researched 须在连续观看原片、定位关键中途、用本片实料试演并确认必须保留的关系后登记。写入成功仅表示记录已保存。正式采用须引用固定交付及视觉设计。research_references.source_sha256 使用读卡结果顶层资料库指纹。记录后由主任务转交。完整解说新片正式采用覆盖全片的导演稿时，引用同版视觉设计和冻结清单。每个主要视觉单元都要有覆盖其帧段的完整主参考；实际采用的辅助机制、原片区间和保持关系映射到同一版研究决定。前期研究、局部接件和候选设计可按其实际范围登记。",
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

const production_record_editorial_quality_review = server.registerTool("record_editorial_quality_review", {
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

const production_complete_production_run = server.registerTool("complete_production_run", {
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

const production_read_skill_execution_report = server.registerTool("read_skill_execution_report", {
  title: "读取 SkillExecutionReport",
  description: "读取某次 ProductionRun 的 Skills、创作判断、MCP 改动与预览/质量证据。",
  inputSchema: { project_id: z.string().optional(), run_id: z.string().min(1) },
  annotations: { readOnlyHint: true }
}, async ({ project_id, run_id }) => {
  try { return asText(await application.readSkillExecutionReport({ projectId: projectIdFrom(project_id), runId: run_id })); } catch (error) { return asError(error); }
});

server.registerTool("validate_project_graph", {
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

server.registerTool("read_quality_report", {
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

server.registerTool("render_preview_range", {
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

server.registerTool("inspect_composed_frames", {
  title: "检查真实合成帧",
  description: "从已完成的 Remotion 预览抽取进入、稳定、退出等关键帧；frames若提供，每次必须为1–12个非负整数，使用项目全局帧并落在该Preview的[fromFrame,toFrame)内。合并多个专项证据点后须去重并按最多12帧分批读取同一preview_job_id；省略frames由服务选择关键帧。不会重新渲染或修改视频Revision。",
  inputSchema: {
    project_id: z.string().optional(),
    preview_job_id: z.string().min(1),
    frames: z.array(z.number().int().nonnegative()).min(1).max(12).optional().describe("每次1–12个项目全局帧号，须位于当前Preview范围；更多证据点按最多12帧分批读取同一Preview。")
  },
  annotations: { readOnlyHint: true }
}, async ({ project_id, preview_job_id, frames }) => {
  try {
    const projectId = projectIdFrom(project_id);
    const job = application.trackJob(preview_job_id);
    if (job.projectId !== projectId || job.kind !== "preview") throw new DomainError("该任务不是当前项目的局部预览", "PREVIEW_JOB_NOT_FOUND");
    if (job.status !== "succeeded" || !job.result) throw new DomainError("局部预览尚未成功，不能检查合成帧", "PREVIEW_NOT_READY");
    const revision = Number(job.result.revision ?? job.payload.revision);
    const fromFrame = Number(job.result.fromFrame ?? job.payload.fromFrame);
    const toFrame = Number(job.result.toFrame ?? job.payload.toFrame);
    const previewPath = typeof job.result.path === "string" ? job.result.path : "";
    const state = application.readProject(projectId);
    const targetRevision = application.repository.getRevision(projectId, revision);
    const artifacts = await inspectComposedFrames({
      projectRoot: targetRevision.snapshot.project.rootPath,
      previewPath,
      revision,
      fromFrame,
      toFrame,
      fps: targetRevision.snapshot.timeline.fps,
      frames
    });
    await application.recordPreviewInspection({
      projectId,
      previewJobId: job.id,
      revision,
      frames: artifacts.map((artifact) => ({ frame: artifact.frame, relativePath: artifact.relativePath }))
    });
    return asText({ revision, sourcePreviewJobId: job.id, currentRevision: state.revision.number, frames: artifacts });
  } catch (error) { return asError(error); }
});

const production_submit_export = server.registerTool("submit_export", {
  title: "提交导出",
  description: "固定目标 Revision，按 draft 或 delivery 用途提交导出。完整新制正式交付先核对同版冻结制作回件、主要参考连续对照、整片声画观察和必修问题，再执行预检与渲染。最终文件的独立审片及用户认可在导出后分别记录。",
  inputSchema: { project_id: z.string().optional(), revision: z.number().int().positive().optional(), purpose: z.enum(["draft", "delivery"]).optional(), idempotency_key: z.string().optional(), preflight_job_id: z.string().optional() }
}, async ({ project_id, revision, purpose, idempotency_key, preflight_job_id }) => {
  try { const projectId = projectIdFrom(project_id); if ((purpose ?? "delivery") === "delivery") await application.assertDeliveryQuality(projectId, revision);
    return asText(application.submitExport({ projectId, revision, purpose, idempotencyKey: idempotency_key, preflightJobId: preflight_job_id })); } catch (error) { return asError(error); }
});

const production_run_render_preflight = server.registerTool("run_render_preflight", {
  title: "执行渲染前检查",
  description: "固定目标 Revision，检查实际引用素材、本地文件、可解码性、Mask 与当前 Remotion 组件依赖；检查通过不替代正式渲染或完整审片。",
  inputSchema: { project_id: z.string().optional(), revision: z.number().int().positive().optional(), purpose: z.enum(["draft", "delivery"]).optional(), idempotency_key: z.string().optional() }
}, async ({ project_id, revision, purpose, idempotency_key }) => {
  try { return asText(application.submitRenderPreflight({ projectId: projectIdFrom(project_id), revision, purpose, idempotencyKey: idempotency_key })); } catch (error) { return asError(error); }
});

const production_track_export = server.registerTool("track_export", {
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

const production_read_export_artifact = server.registerTool("read_export_artifact", {
  title: "读取导出产物",
  description: "读取不可变 ExportArtifact 的目标 Revision、哈希、技术校验、来源清单、成片复核和批准状态。",
  inputSchema: { project_id: z.string().optional(), artifact_id: z.string().min(1) },
  annotations: { readOnlyHint: true }
}, async ({ project_id, artifact_id }) => {
  try { return asText(application.readExportArtifact({ projectId: projectIdFrom(project_id), artifactId: artifact_id })); } catch (error) { return asError(error); }
});

server.registerTool("record_export_artifact_review", {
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

server.registerTool("approve_export_artifact", {
  title: "批准交付产物",
  description: "仅在用户明确确认此文件后登记人工定稿；须传 file_hash 与 confirmed_by_user=true。无需 AI 五轮审阅；导出成功、AI 判断或用户沉默均不表示批准。后续 Revision 不继承此批准。",
  inputSchema: { project_id: z.string().optional(), artifact_id: z.string().min(1), file_hash: z.string().regex(/^[a-f0-9]{64}$/u), confirmed_by_user: z.literal(true), note: z.string().max(1_000).optional() }
}, async ({ project_id, artifact_id, file_hash, confirmed_by_user, note }) => {
  try { return asText(await application.approveExportArtifact({ projectId: projectIdFrom(project_id), artifactId: artifact_id, fileHash: file_hash, confirmedByUser: confirmed_by_user, note })); } catch (error) { return asError(error); }
});

server.registerTool("read_job_diagnostics", {
  title: "读取任务失败诊断", description: "只读获取指定Job的阶段、异常链、浏览器事件和错误输出。仅读取该Job独立诊断目录，不接受文件路径，不改项目或任务。",
  inputSchema: { project_id: z.string().optional(), job_id: z.string() }, annotations: { readOnlyHint: true }
}, async ({ project_id, job_id }) => { try {
  const job = application.trackJob(job_id);
  if (job.projectId !== projectIdFrom(project_id)) throw new DomainError("Job不属于当前项目", "JOB_PROJECT_MISMATCH");
  return asText(await readJobDiagnostics(workspaceRoot, job));
} catch (error) { return asError(error); } });

const production_read_production_status = server.registerTool("read_production_status", {
  title: "读取实际制作状态", description: "读取项目制作状态和审阅覆盖。完整解说新片的 progress 列出可推进事项和已登记的等待任务，preparation.directWholeFilm 给出整片直接制作缺口和当前采用清单；cutawayOverlaps 标出与受管主视觉重叠、需视觉作者判断的辅助镜头。work.direct 可按原幂等键查回直接制作任务。audio.intentCoverage 按当前声音意图列出已明确留白、未上轨、需重绑和已上轨。用 run_id 与 reference_decision_id 读取视觉设计候选或导演采用的参考对照；用 reference_artifact_id 读取成片导出修订的参考对照。",
  inputSchema: { project_id: z.string().optional(), run_id: z.string().min(1).optional(), completion_scope: productionCompletionScopeSchema.optional(),
    reference_decision_id: z.string().min(1).optional(), reference_artifact_id: z.string().min(1).optional(),
    view: z.literal("coordination").optional() }, annotations: { readOnlyHint: true }
}, async ({ project_id, run_id, completion_scope, reference_decision_id, reference_artifact_id, view }) => {
  try {
    if ((completion_scope || reference_decision_id) && !run_id) throw new DomainError("completion_scope 和 reference_decision_id 需要 run_id", "PRODUCTION_STATUS_CONTEXT_REQUIRED");
    if (reference_decision_id && reference_artifact_id) throw new DomainError("请指定一个参考对照目标", "PRODUCTION_STATUS_CONTEXT_REQUIRED");
    const context = { runId: run_id, completionScope: completion_scope ? applicationCompletionScope(completion_scope) : undefined,
      referenceDecisionId: reference_decision_id, referenceArtifactId: reference_artifact_id };
    if (view && (!project_id || !run_id)) throw new DomainError("协调视图需要 project_id 和 run_id", "PRODUCTION_STATUS_CONTEXT_REQUIRED");
    const projectId = projectIdFrom(project_id);
    const status = await application.readProductionStatus(projectId, context);
    if (view && run_id) return asText(await productionCoordinationView(status,
      await application.readSkillExecutionReport({ projectId, runId: run_id }), skillsRoot, application));
    return asText(status);
  } catch (error) { return asError(error); }
});

// 复用正式工具的输入 Schema 和写入逻辑，发行与源码使用同一协调入口。
server.registerTool("read_production_delivery", {
  title: "读回本次制作的正式成片",
  inputSchema: { project_id: z.string().min(1), run_id: z.string().min(1) },
  annotations: { readOnlyHint: true }
}, async ({ project_id, run_id }) => {
  try { return asText(await application.readRunDelivery({ projectId: project_id, runId: run_id })); }
  catch (error) { return asError(error); }
});

const productionTools = {
  ...productionMotionTools,
  list_revisions: production_list_revisions,
  get_editor_url: production_get_editor_url,
  record_editorial_quality_review: production_record_editorial_quality_review,
  inspect_asset: production_inspect_asset,
  manage_asset_requirements: production_manage_asset_requirements,
  acquire_media_asset: production_acquire_media_asset,
  read_asset_provenance: production_read_asset_provenance,
  generate_speech_captions: production_generate_speech_captions,
  apply_authored_script: production_apply_authored_script,
  read_speech_asset: production_read_speech_asset,
  read_speech_timing: production_read_speech_timing,
  submit_speech_placement: production_submit_speech_placement,
  submit_voice_synthesis: production_submit_voice_synthesis,
  manage_visual_treatment: production_manage_visual_treatment,
  submit_export: production_submit_export,
  run_render_preflight: production_run_render_preflight,
  track_export: production_track_export,
  read_export_artifact: production_read_export_artifact,
  read_project: production_read_project,
  start_production_run: production_start_production_run,
  read_skill_execution_report: production_read_skill_execution_report,
  read_production_status: production_read_production_status,
  complete_production_run: production_complete_production_run,
  update_production_run: production_update_production_run,
  manage_story: production_manage_story,
  read_story: production_read_story,
  record_creative_decision: production_record_creative_decision,
  create_scene: production_create_scene,
};
let productionQueue: Promise<unknown> = Promise.resolve();
server.registerTool("coordinate_production", {
  title: "推进整片解说制作",
  description: "open 建立或恢复制作，next 查询派工及阶段消息待办，issue 按主导演原件出票，read 领取原票和共享进展。视觉和创意复核票从 context.inputs.draft 读取当前稿号、path、sha256、template 和 reference，由 path 打开同份正文及 A 节。progress 在原票记录在办原件与回复；视觉作者独立观看原片并核对 A、B、C、D 后，用原视觉票记录通过结论，再用 prepare_unit_trial 固定当前稿的试剪源码。发现原稿缺口时在当前视觉票提交 return_draft。progress_sent 登记阶段送达，sent 登记实际收件人，unavailable 记录无法接续的原因。render_unit_proof 输出指定范围校样。reconcile 办理正式回件登记，包括将 manuscript 交 submit_draft 冻结，notify 生成交回主导演的通知票。",
  inputSchema: { task: taskSchema, command: commandSchema.default({ action: "next" }) }
}, async ({ task, command }, extra) => {
  const work = productionQueue.then(async () => {
    if (resolve(task.workspace) !== resolve(workspaceRoot)) throw new Error("任务工作区与当前 MCP 不一致");
    await requireAlignedRuntimeRelease();
    return advanceProduction({ ...task, workspace: workspaceRoot, runtimeOrigin: process.env.VIDEOFLOWCUT_RUNTIME_ORIGIN ?? task.runtimeOrigin, skillsRoot }, command, async <T>(name: string, args = {}, receiptKind?: "inspect_material") => {
      if (name === "register_trial_motion_work") {
        const input = args as { project_id: string; revision: number; key: string; work: Parameters<typeof application.registerMotionWork>[0]["work"] };
        return application.registerMotionWork({ projectId: input.project_id, baseRevision: input.revision,
          idempotencyKey: input.key, work: input.work }) as T;
      }
      if (name === "render_trial_motion_proof") {
        const input = args as { project_id: string; revision: number; key: string; workId: string; definitionHash: string;
          frameRange: { startFrame: number; endFrame: number } };
        return application.submitMotionBake({ projectId: input.project_id, baseRevision: input.revision,
          idempotencyKey: input.key, workId: input.workId, definitionHash: input.definitionHash,
          frameRange: input.frameRange, outputIntent: "proof" }) as T;
      }
      const confirmed = name === "confirmed_host_assignment";
      if (name === "create_production_project") {
        const parsed = await (production_create_project.inputSchema as z.ZodType).parseAsync(args);
        return application.createProject({ ...parsed, creation: {
          operationId: task.operationId!, inputHash: createHash("sha256").update(JSON.stringify([parsed, task.authorInput])).digest("hex")
        } }) as T;
      }
      const tool = confirmed ? production_update_production_run : name === "track_job" ? production_track_job : productionTools[name as keyof typeof productionTools];
      if (!tool || typeof tool.handler !== "function" || !tool.inputSchema) throw new Error(`未登记协调操作 ${name}`);
      const input = await (tool.inputSchema as z.ZodType).parseAsync(args);
      const result = await (tool.handler as import("@modelcontextprotocol/sdk/server/mcp.js").ToolCallback<z.ZodRawShape>)(input, confirmed ? Object.assign({}, extra, { [hostAssignmentReceipt]: receiptKind ?? true }) : extra);
      const item = result.content.find(entry => entry.type === "text");
      if (result.isError || !item) {
        let code: string | undefined;
        try { code = JSON.parse(item?.text ?? "").code; } catch { /* 协议错误可能只有文本。 */ }
        throw Object.assign(new Error(`${name} ${item?.text ?? "缺少回执"}`), { code });
      }
      return JSON.parse(item.text) as T;
    });
  });
  productionQueue = work.catch(() => undefined);
  try { return asText(await work); } catch (error) { return asError(error); }
});

server.registerTool("post_production_author_return", {
  title: "保存本票作者回件",
  description: "将作者原话、原件与实际缺口保存到原委托。导演的看料项显式给 assetIds 和非空 checks，省略 body、expected 及正式交接字段。完整纯解说创意票用 manuscript 交稿。units[].bodyPath 指向含 A 原片逐拍观察的 ABCDE 正文，units[].template.research.watchEvidence.reverseAudit 记录创意作者独立复看并回写 A 的证据，units[].research 关联研究决定。作者连续观看实料试演后逐单元填写 E。未就绪用原票 progress。导演通过 deviationDecisions 登记改编决定。宿主办理登记并将回件送达导演。",
  inputSchema: authorReturnSchema.omit({ action: true })
}, async input => {
  const work = productionQueue.then(() => postAuthorReturn(workspaceRoot, { ...input, action: "returned" },
    async (projectId, runId) => {
      const report = await application.readSkillExecutionReport({ projectId, runId });
      const status = await application.readProductionStatus(projectId, { runId });
      const view = await productionCoordinationView(status, report, skillsRoot, application);
      const ids = input.handling?.flatMap(entry => entry.resolution.kind === "job" ? [entry.resolution.jobId] : []) ?? [];
      const jobs = ids.map(id => application.trackJob(id)).filter(job => job.projectId === projectId);
      const director = report.assignments.find(owner => owner.scope.kind === "project" && owner.responsibilities.includes("director")
        && !report.assignments.some(next => next.supersedesAssignmentId === owner.assignmentId));
      return { scenes: view.sceneHandoffs, jobs, director };
    }, async (projectId, revision) => application.readProject(projectId, revision).snapshot.timeline.fps));
  productionQueue = work.catch(() => undefined);
  try { return asText(await work); } catch (error) { return asError(error); }
});

server.registerTool("render_reference_comparison", {
  title: "合成参考原段与实际试剪的对照",
  description: "正式源码制作使用当前试剪票、作者、范围校样任务和锚点生成对照回执。自由路径输入供独立看片。",
  inputSchema: comparisonInputSchema.partial().extend({
    ticket: z.string().optional(), agentId: z.string().optional(), operationId: z.string().optional(),
    proofJobId: z.string().optional()
  }).strict()
}, async input => {
  try {
    if (!input.ticket) return asText(await renderReferenceComparison(comparisonInputSchema.parse(input)));
    const { ticket, agentId, operationId, proofJobId, anchors, still } = input;
    if (!agentId || !operationId || !proofJobId || !anchors || !still || input.reference || input.trial || input.output || input.fps)
      throw new Error("正式对照须提供试剪票、校样任务和对照锚点");
    const readTicket = () => {
      const log = new HostDispatchLog(join(workspaceRoot, "production-dispatch"), true);
      try { return log.read(ticket); } finally { log.close(); }
    };
    const order = readTicket();
    const prepareJobId = order?.trialProofs?.[proofJobId];
    if (!order || order.sentTo !== agentId || order.reply || order.unavailableReason || !prepareJobId)
      throw new Error("校样不属于当前在办试剪票");
    const context = order.context as { draftId: string };
    const proof = application.trackJob(proofJobId);
    const prepared = application.trackJob(prepareJobId);
    if (proof.status !== "succeeded" || proof.result?.kind !== "motion_proof"
      || typeof proof.result.previewPath !== "string" || prepared.status !== "succeeded")
      throw new Error("范围校样尚未成功");
    const refresh = async () => {
      const status = await application.readProductionStatus(proof.projectId, { runId: order.runId });
      const report = await application.readSkillExecutionReport({ projectId: proof.projectId, runId: order.runId });
      const view = await productionCoordinationView(status, report, skillsRoot, application);
      const action = view.actions.find(entry => entry.code === "UNIT_WAITING_FOR_COMPARISON"
        && entry.draftId === context.draftId && entry.assignmentId === order.assignmentId);
      if (!action?.inputs.original || !action.inputs.draft || readTicket()?.reply) throw new Error("试剪票或原稿已失效");
      return action.inputs;
    };
    const current = await refresh();
    const project = application.readProject(proof.projectId).snapshot;
    const root = project.project.rootPath;
    const trialPath = resolve(root, proof.result.previewPath);
    if (proof.result.previewHash !== await sha256File(trialPath)) throw new Error("范围校样文件已变化");
    const draft = current.draft!;
    if (anchors[0]?.sourceMs !== draft.reference.startMs || anchors.at(-1)?.sourceMs !== draft.reference.endMs
      || anchors[0]?.projectFrame !== draft.startFrame || anchors.at(-1)?.projectFrame !== draft.endFrame)
      throw new Error("对照锚点须覆盖照排原段和试剪完整范围");
    const id = createHash("sha256").update(JSON.stringify([ticket, operationId])).digest("hex");
    const inputHash = createHash("sha256").update(JSON.stringify([proofJobId, anchors, still])).digest("hex");
    const parent = join(root, "reports", "unit-drafts", order.runId, "comparisons");
    const destination = join(parent, id);
    const existing = async () => {
      const contents = await readFile(join(destination, "receipt.json"), "utf8").catch(error => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (!contents) return undefined;
      const saved = JSON.parse(contents);
      if (saved.inputHash !== inputHash) throw new Error("对照操作号已用于不同输入");
      return saved;
    };
    const saved = await existing();
    if (saved) return asText(saved);
    await mkdir(parent, { recursive: true });
    const temporary = await mkdtemp(join(parent, ".encoding-"));
    try {
      const comparison = await renderReferenceComparison({ reference: current.original!.path,
        trial: trialPath, output: join(temporary, "comparison.mp4"),
        fps: project.timeline.fps, anchors, still });
      await refresh();
      if (proof.result.previewHash !== await sha256File(trialPath)) throw new Error("对照生成期间范围校样已变化");
      const receipt = { ...comparison, comparisonPath: join(destination, "comparison.mp4"),
        comparisonReceiptId: id, inputHash, ticket, proofJobId, draftId: context.draftId,
        fileHash: await sha256File(join(temporary, "comparison.mp4")),
        trialSource: { comparisonReceiptId: id, ticket, workId: prepared.result?.workId, definitionHash: prepared.result?.definitionHash,
          proofJobId, previewHash: proof.result.previewHash, projectRange: order.scope, rootRange: proof.result.frameRange } };
      await writeFile(join(temporary, "receipt.json"), JSON.stringify(receipt));
      try { await rename(temporary, destination); }
      catch (error) {
        const concurrent = await existing();
        if (concurrent) return asText(concurrent);
        throw error;
      }
      return asText(receipt);
    } finally { await rm(temporary, { recursive: true, force: true }); }
  } catch (error) { return asError(error); }
});

server.registerTool("enable_production_continuation", {
  title: "启用完整成片的回合内续办",
  description: "为当前明确要求交付的完整解说制作提供收尾检查。需要受信任的插件 Stop 钩子；程序终止或宿主重启后的自动唤醒尚未接入。",
  inputSchema: { project_id: z.string().min(1), run_id: z.string().min(1) }
}, async ({ project_id, run_id }) => {
  try {
    const report = await application.readSkillExecutionReport({ projectId: project_id, runId: run_id });
    const project = application.readProject(project_id);
    if (report.intent !== "full_creation" || report.completionScope.kind !== "project" || project.snapshot.project.profile !== "visual_explainer"
      || !report.deliveryReviewRequired || ["completed", "abandoned"].includes(report.status)) {
      throw new DomainError("回合内续办需要进行中的整片解说制作任务", "PRODUCTION_CONTINUATION_INVALID");
    }
    const origin = process.env.VIDEOFLOWCUT_RUNTIME_ORIGIN;
    if (!origin) throw new DomainError("当前 MCP 没有已连接的 Runtime 地址", "PRODUCTION_CONTINUATION_RUNTIME_MISSING");
    return asText({ projectId: project_id, runId: run_id, runtimeOrigin: origin, revision: project.revision.number,
      message: "请确认插件钩子已受信任；当前机制覆盖本次回合，宿主重启后的自动唤醒尚未接入。" });
  } catch (error) { return asError(error); }
});

server.registerTool("retry_job", {
  title: "恢复原任务", description: "Web和MCP共用恢复入口；原失败任务只创建一个恢复子任务，结果未知先对账。预览失败不重新生成画面。",
  inputSchema: { project_id: z.string().optional(), job_id: z.string().min(1) }
}, async ({ project_id, job_id }) => {
  try { return asText(projectMotionJob(application.retryJob(projectIdFrom(project_id), job_id))); } catch (error) { return asError(error); }
});

const production_track_job = server.registerTool("track_job", {
  title: "跟踪任务",
  description: "读取原异步任务的状态、诊断和产物。创意或动效库搜索成功后按 readback 调用对应搜索工具读取候选页；失败按返回的恢复动作继续原任务。",
  inputSchema: { job_id: z.string().min(1) },
  annotations: { readOnlyHint: true }
}, async ({ job_id }) => {
  try { return asText(projectMotionJob(application.trackJob(job_id))); } catch (error) { return asError(error); }
});

server.registerTool("resume_voice_synthesis", {
  title: "恢复原配音任务", description: "按原 Job 的段级检查点恢复；复用已完成音频，有 Run ID 继续读原 Run。只有明确失败段可重新生成；未知提交不重放。重复恢复返回同一个任务。",
  inputSchema: { job_id: z.string().min(1) }
}, async ({ job_id }) => { try { return asText(application.resumeVoiceSynthesis(job_id)); } catch (error) { return asError(error); } });

server.registerTool("track_jobs", {
  title: "批量读取任务进展", description: "快速读回原 Job 的状态、尝试计时与最近检查点；不等待、不重提，不用续租时间冒充工作进展。终态产物详情用 track_job 读取。",
  inputSchema: { job_ids: z.array(z.string().min(1)).min(1).max(100) }, annotations: { readOnlyHint: true }
}, async ({ job_ids }) => asText([...new Set(job_ids)].map(id => {
  try {
    const job = application.trackJob(id);
    return { id, projectId: job.projectId, status: job.status, kind: job.kind, attempt: job.attempt, createdAt: job.createdAt,
      execution: job.result?.execution, progress: job.result?.motionProgress, error: job.error };
  } catch (error) { return { id, error: error instanceof Error ? error.message : String(error) }; }
})));

const transport = new StdioServerTransport();
/** CommonJS 发行构建不能保留顶层 await；开发与发行都从同一启动函数连接 stdio。 */
async function startMcpServer(): Promise<void> {
  await server.connect(transport);
  console.error("video-editor-mcp 已通过 stdio 启动");
}

void startMcpServer().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
