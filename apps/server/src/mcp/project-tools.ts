import { creativeBriefSchema, creativeBriefUpdateSchema } from "../../../../packages/contracts/src/creative-preferences.js";
import { projectFrameRateSchema } from "../../../../packages/contracts/src/frame-rate.js";
import { canvasDimensionSchema } from "../../../../packages/contracts/src/canvas-size.js";
import { join } from "node:path";
import { z } from "zod";
import { fontPreviewSchema } from "../../../../packages/motion-work/src/font-preview.js";
import { listMotionFonts } from "../../../../packages/motion-work/src/fonts.js";
import { PROJECT_DATABASE_TABLES } from "@videocut/application";
import { getProjectOverview } from "@videocut/project-overview";
import type { McpContext } from "./context.js";
import type { McpToolGroups } from "./tool-groups.js";
import { asText, asFullText, asError } from "./results.js";
import type { McpCapabilityGroup } from "@videocut/project-overview";

export function registerProjectTools(groups: McpToolGroups, context: McpContext, catalog: readonly McpCapabilityGroup[]) {
  const { application, assetProviders, runtimeConfig, workspaceRoot, webOrigin, projectIdFrom, readRuntimeReleaseStatus, requireAlignedRuntimeRelease, setTargetProject } = context;

  groups.overview.registerTool("read_project_overview", {
    title: "读取项目总览",
    description: "只读返回运行配置、顶层生产流程、关键入口、数据库表结构和 MCP 能力分组；不会执行视频任务。",
    inputSchema: {},
    annotations: { readOnlyHint: true }
  }, async () => asText({
    ...getProjectOverview({}, catalog),
    assetProviders: assetProviders.catalog(),
    // 表结构来自真实 DDL 的唯一来源，不在总览中复制一份易漂移的 Schema。
    database: {
      engine: "SQLite",
      databasePath: join(workspaceRoot, "app.sqlite"),
      schemaSource: "packages/edit-application/src/persistence/schema.ts",
      tables: PROJECT_DATABASE_TABLES
    }
  }));

  groups.overview.registerTool("read_runtime_release", {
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

  groups.project.registerTool("open_web_workbench", {
    title: "打开剪辑工作台",
    description: "返回当前 VideoFlowCut Web 工作台地址。插件启动器已确保同一工作区的 API、Worker、Render 与静态工作台可用。",
    inputSchema: {},
    annotations: { readOnlyHint: true }
  }, async () => asText({ url: webOrigin, workspaceRoot }));

  groups.project.registerTool("list_projects", {
    title: "列出视频项目",
    description: "读取本地 Editing Application 中的项目摘要。",
    inputSchema: {}
  }, async () => {
    try { return asText(application.listProjects()); } catch (error) { return asError(error); }
  });

  const production_create_project = groups.project.registerTool("create_project", {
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
      setTargetProject(state.snapshot.project.id);
      return asFullText(state);
    } catch (error) { return asError(error); }
  });

  groups.project.registerTool("update_creative_brief", {
    title: "更新本任务明确创作偏好",
    description: "保存用户对本任务明确提出的偏好或来源展示策略并返回 Revision；sourceDisplayPolicy 例外须由主任务依据真实请求或署名要求填写，scopeId 为当前项目、Scene 或 NarrativeMap Beat。basis 是记录而非权限证明；策略只应用于新提交及明确重编，不改历史冻结输入。不改工作台默认，不自动重生成已有作品或在途 Job。只指定一维时保留其他明确项；explicitCreativePreferences=null 清空本任务偏好。导演当次判断沿 record_creative_decision 保存。",
    inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(), brief: creativeBriefUpdateSchema }
  }, async ({ project_id, base_revision_id, brief }) => {
    try { return asText(application.updateCreativeBrief({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, brief })); }
    catch (error) { return asError(error); }
  });

  groups.project.registerTool("preview_project_frame_rate_change", {
    title: "预检查项目帧率变更",
    description: "只读计算保持实际时间的帧率变更；返回取整误差、阻挡对象和需重建结果，不创建Revision。支持15至60整数帧率。",
    inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(), fps: projectFrameRateSchema },
    annotations: { readOnlyHint: true }
  }, async ({ project_id, base_revision_id, fps }) => {
    try { return asText(application.previewProjectFrameRateChange({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, fps })); }
    catch (error) { return asError(error); }
  });

  groups.project.registerTool("set_project_frame_rate", {
    title: "设置项目帧率",
    description: "按当前Revision原子修改项目帧率并保持实际时间；重算项目坐标，保留源文件、固定作品帧率和真实毫秒证据。零帧范围或相关Job未终态时拒绝。相同帧率不创建Revision；修改后需新预览及声画复核。",
    inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(), fps: projectFrameRateSchema }
  }, async ({ project_id, base_revision_id, fps }) => {
    try { return asText(application.setProjectFrameRate({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, fps })); }
    catch (error) { return asError(error); }
  });

  groups.project.registerTool("set_project_canvas_size", {
    title: "设置项目画布尺寸",
    description: "按当前Revision修改合成画布，支持9:16、16:9、1:1，宽高为64至1920的偶数。同步项目比例，不拉伸源作品或修改时钟；受影响固定作品按既有依赖置为stale，需匹配新画布并重新预览审片。相同尺寸不创建Revision。",
    inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(), width: canvasDimensionSchema, height: canvasDimensionSchema }
  }, async ({ project_id, base_revision_id, width, height }) => {
    try { return asText(application.setProjectCanvasSize({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, width, height })); }
    catch (error) { return asError(error); }
  });

  groups.project.registerTool("target_project", {
    title: "设定当前项目",
    description: "将 MCP 会话绑定到已存在的项目；不会修改项目内容。",
    inputSchema: { project_id: z.string().min(1) },
    annotations: { readOnlyHint: true }
  }, async ({ project_id }) => {
    try {
      const state = application.readProject(project_id);
      setTargetProject(project_id);
      return asText({ projectId: project_id, revision: state.revision.number, name: state.snapshot.project.name });
    } catch (error) { return asError(error); }
  });

  const production_read_project = groups.project.registerTool("read_project", {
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

  const production_read_story = groups.project.registerTool("read_story", {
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

  const production_manage_story = groups.project.registerTool("manage_story", {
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

  const production_get_editor_url = groups.project.registerTool("get_editor_url", {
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

  groups.project.registerTool("focus_editor_object", {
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

  groups.project.registerTool("read_impact_report", {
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

  const production_list_revisions = groups.project.registerTool("list_revisions", {
    title: "列出 Revision",
    description: "读取不可变 Revision 历史，不会改变当前项目。",
    inputSchema: { project_id: z.string().optional() },
    annotations: { readOnlyHint: true }
  }, async ({ project_id }) => {
    try { return asText(application.readRevisions(projectIdFrom(project_id))); } catch (error) { return asError(error); }
  });

  groups.project.registerTool("read_agent_work_orders", {
    title: "读取 Agent 工作单",
    description: "读取 Web 用户提交的意图、关联对象 ID 与当前状态；工作单不复制 Timeline，接手前请使用返回的 revision。",
    inputSchema: { project_id: z.string().optional() },
    annotations: { readOnlyHint: true }
  }, async ({ project_id }) => {
    try { return asText(application.readAgentWorkOrders(projectIdFrom(project_id))); } catch (error) { return asError(error); }
  });

  groups.project.registerTool("claim_agent_work_order", {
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

  groups.project.registerTool("complete_agent_work_order", {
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

  groups.project.registerTool("release_agent_work_order", {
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

  groups.project.registerTool("report_editing_blocker", {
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

  groups.project.registerTool("list_repair_tickets", {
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

  groups.project.registerTool("claim_repair_ticket", {
    title: "接手平台修复工单",
    description: "修复 Agent 接手一条待处理平台工单。报告剪辑 Agent 不能自行接手，且接手不授予修改正式视频项目的权限。",
    inputSchema: {
      ticket_id: z.string().min(1),
      repairer_id: z.string().trim().min(1).max(160)
    }
  }, async ({ ticket_id, repairer_id }) => {
    try { return asText(application.claimRepairTicket({ ticketId: ticket_id, repairerId: repairer_id })); } catch (error) { return asError(error); }
  });

  groups.project.registerTool("release_repair_ticket", {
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

  groups.project.registerTool("resolve_repair_ticket_without_deployment", {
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

  groups.project.registerTool("mark_repair_candidate_ready", {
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

  groups.project.registerTool("mark_repair_deployed", {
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

  groups.project.registerTool("acknowledge_repair_deployment", {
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

  groups.project.registerTool("rollback_revision", {
    title: "回退 Revision",
    description: "以明确 base_revision_id 原子恢复指定快照，并生成新的 Revision。",
    inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(), target_revision: z.number().int().positive() }
  }, async ({ project_id, base_revision_id, target_revision }) => {
    try { return asText(application.rollbackToRevision({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, targetRevision: target_revision })); } catch (error) { return asError(error); }
  });

  return {
    create_project: production_create_project,
    list_revisions: production_list_revisions,
    get_editor_url: production_get_editor_url,
    read_project: production_read_project,
    manage_story: production_manage_story,
    read_story: production_read_story
  };
}
