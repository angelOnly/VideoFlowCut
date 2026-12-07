import { registerMediaSearchTool } from "../media-search-tool.js";
import { soundRequirementSchema } from "../../../../packages/edit-application/src/sound-design.js";
import { soundSourceCapabilities } from "@videocut/acquisition";
import { copyFile, mkdir } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { z } from "zod";
import { DomainError } from "@videocut/domain";
import { type Asset, type AssetProvenance } from "@videocut/contracts";
import { inspectAsset } from "../source-review.js";
import { sha256File } from "../media-hash.js";
import { extractSourceAudio } from "../extract-source-audio.js";
import { browseLocalSoundEffects, inspectLocalSoundEffect, resolveLocalSoundEffectForImport } from "../local-sound-effects.js";
import type { McpContext } from "./context.js";
import type { McpToolGroups } from "./tool-groups.js";
import { asText, asError } from "./results.js";
import { productionPhase, traceProductionCall } from "../production/diagnostics.js";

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

export function registerAssetsTools(groups: McpToolGroups, context: McpContext) {
  const { application, assetProviders, runtimeConfig, projectIdFrom } = context;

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

  groups.assets.registerTool("browse_assets", {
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

  const production_inspect_asset = groups.assets.registerTool("inspect_asset", {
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
      const target = { projectId: project_id };
      return await traceProductionCall("inspect_asset", target, Date.now(), async () => {
      target.projectId = await productionPhase("asset.parse_target", () => projectIdFrom(project_id));
      const result = await inspectAsset(application, {
        projectId: target.projectId,
        assetId: asset_id,
        mode,
        sourceStartFrame: source_start_frame,
        sourceEndFrame: source_end_frame,
        contactSheetFrames: contact_sheet_frames
      });
      return productionPhase("asset.readback", () => asText(result));
      });
    } catch (error) { return asError(error); }
  });

  groups.speech.registerTool("browse_sound_sources", {
    title: "在线音效候选来源",
    description: "返回当前在线音效/音乐 Provider 的实际搜索、试听、原文件、分类、访问能力；不下载，也不表示已试听或适合成片。",
    inputSchema: {}, annotations: { readOnlyHint: true }
  }, async () => asText({ sources: soundSourceCapabilities(), workflow: "段落计划 → 在线需求 → 搜索 → Qwen候选排序 → 原音频观察 → 原文件获取与复核 → manage_audio → 正式Preview与实际复核", listening: "来源可用不代表音效合适；模型观察与最终混合听审分别保存。" }));

  const production_manage_asset_requirements = groups.assets.registerTool("manage_asset_requirements", {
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

  groups.assets.registerTool("list_asset_providers", {
    title: "读取素材服务目录",
    description: "只读返回真实注册服务的准确 id、支持媒体类型、查询形式与配置缺口；enabled 表示已注册，不代表外网或下载器已通过连通性验证。",
    inputSchema: {},
    annotations: { readOnlyHint: true }
  }, async () => asText({ providers: assetProviders.catalog(), network: { proxyConfigured: Boolean(process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY), scope: "素材外网请求；本地地址直连" } }));

  registerMediaSearchTool(groups.assets, application, assetProviders, projectIdFrom);

  groups.assets.registerTool("inspect_media_candidate", {
    title: "检查素材候选",
    description: "读取候选的来源、时长、画幅、技术过滤理由及其对应素材需求；只读，不代表候选已被采用。",
    inputSchema: { project_id: z.string().optional(), asset_candidate_id: z.string().min(1) },
    annotations: { readOnlyHint: true }
  }, async ({ project_id, asset_candidate_id }) => {
    try { return asText(application.readAssetCandidate({ projectId: projectIdFrom(project_id), assetCandidateId: asset_candidate_id })); } catch (error) { return asError(error); }
  });

  const production_acquire_media_asset = groups.assets.registerTool("acquire_media_asset", {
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

  const production_read_asset_provenance = groups.assets.registerTool("read_asset_provenance", {
    title: "读取素材来源",
    description: "读取已经本地化 Asset 的 Provider、来源页面、作者、原始素材 ID、取得时间和对应候选；只读。",
    inputSchema: { project_id: z.string().optional(), asset_id: z.string().min(1) },
    annotations: { readOnlyHint: true }
  }, async ({ project_id, asset_id }) => {
    try { return asText(application.readAssetProvenance({ projectId: projectIdFrom(project_id), assetId: asset_id })); } catch (error) { return asError(error); }
  });

  groups.assets.registerTool("import_media", {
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

  groups.assets.registerTool("extract_source_audio", {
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

  groups.speech.registerTool("browse_local_sound_effects", {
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

  groups.speech.registerTool("inspect_local_sound_effect", {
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

  groups.speech.registerTool("import_local_sound_effect", {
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

  groups.assets.registerTool("update_asset_metadata", {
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

  return {
    inspect_asset: production_inspect_asset,
    manage_asset_requirements: production_manage_asset_requirements,
    acquire_media_asset: production_acquire_media_asset,
    read_asset_provenance: production_read_asset_provenance
  };
}
