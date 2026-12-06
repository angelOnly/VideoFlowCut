import { prepareCreativeLibraryIndex } from "../creative-library-tools.js";
import { prepareMotionLibraryIndex } from "../motion-library-tools.js";
import { handoffOrder, type DirectorOrder } from "../production/author-deliveries.js";
import { createHash } from "node:crypto";
import { comparisonInputSchema, renderReferenceComparison } from "../render-reference-comparison.js";
import { HostDispatchLog } from "../production/host-dispatch.js";
import { advanceProduction, authorReturnSchema, commandSchema, postAuthorReturn, preparePartialManuscript, taskSchema } from "../production/coordination.js";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { DomainError } from "@videocut/domain";
import { sha256File } from "../media-hash.js";
import { productionCoordinationView } from "../production-briefs.js";
import { resolveAssignmentOwnership } from "../../../../packages/edit-application/src/production-coordination.js";
import type { McpContext } from "./context.js";
import type { McpToolGroups } from "./tool-groups.js";
import { asText, asError } from "./results.js";
import type { RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";

import { hostAssignmentReceipt } from "./production-input.js";

export function registerCoordinationTools(groups: McpToolGroups, context: McpContext, productionTools: Readonly<Record<string, RegisteredTool>>, operations: { createProject: RegisteredTool; trackJob: () => RegisteredTool }) {
  const { application, skillsRoot, workspaceRoot, requireAlignedRuntimeRelease } = context;

  let productionQueue: Promise<unknown> = Promise.resolve();

  function enqueueProduction<T>(operation: string, context: { projectId?: string; runId?: string; ticket?: string; draftId?: string }, run: () => Promise<T>): Promise<T> {
    const enteredAt = Date.now();
    const work = productionQueue.then(async () => {
      const startedAt = Date.now();
      let status = "failed";
      try {
        const result = await run();
        status = "succeeded";
        return result;
      } finally {
        const endedAt = Date.now();
        console.error(JSON.stringify({ event: "production_queue", operation, ...context,
          enteredAt, startedAt, endedAt, queueWaitMs: startedAt - enteredAt, executionMs: endedAt - startedAt, status }));
      }
    });
    productionQueue = work.catch(() => undefined);
    return work;
  }

  groups.production_quality.registerTool("coordinate_production", {
    title: "推进整片解说制作",
    description: "open 建立或恢复制作，next 查询派工及阶段消息待办摘要，使用 after 传上次 cursor 可检测无变化，原话和原件通过 read 领取；issue 按主导演原件出票。视觉试剪首读使用 original_only，按本稿的 referenceRequirement 独立观察指定原段。普通正式研究签 visual，顺序帧覆盖采用段，疑点局部加密或短播。original_speed 用于明确的整段原速票。用 progress.referenceCheck 的 observed 保存本人所见，再读冻结稿 A–D。创意复核票从 context.inputs.draft 打开同份正文及 A 节。progress 在原票记录在办原件与回复；视觉作者独立观看原片并核对 A、B、C、D 后，用原视觉票的 referenceCheck 记录 confirmed 及本人依据，再用 prepare_unit_trial 固定当前稿的试剪源码。发现原稿缺口时在当前视觉票提交 return_draft。progress_sent 登记阶段送达，sent 登记实际收件人，unavailable 记录无法接续的原因。agent_completed 按原票及事件 ID 登记作者完成和最终消息送达。render_unit_proof 输出指定范围校样。reconcile 办理正式回件登记，包括将 manuscript 交 submit_draft 冻结，返回对象编号和处理状态，完整回件从原票读取。notify 生成交回主导演的通知票。批次试剪用 draftId 领取和定位本次单元，校样返回固定版本工作台链接。",
    inputSchema: { task: taskSchema, command: commandSchema.default({ action: "next" }) }
  }, async ({ task, command }, extra) => {
    const context = { projectId: task.projectId, runId: task.runId, ticket: "ticket" in command ? command.ticket : undefined,
      draftId: "draftId" in command ? command.draftId : undefined };
    const work = enqueueProduction(command.action, context, async () => {
      if (resolve(task.workspace) !== resolve(workspaceRoot)) throw new Error("任务工作区与当前 MCP 不一致");
      await requireAlignedRuntimeRelease();
      const invoke = async <T>(name: string, args = {}, receiptKind?: "inspect_material") => {
        if (name === "prepare_production_library") {
          const input = args as { project_id: string; library: "creative" | "motion" };
          return (input.library === "creative" ? prepareCreativeLibraryIndex : prepareMotionLibraryIndex)(application, input.project_id) as T;
        }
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
          const parsed = await (operations.createProject.inputSchema as z.ZodType).parseAsync(args);
          return application.createProject({ ...parsed, creation: {
            operationId: task.operationId!, inputHash: createHash("sha256").update(JSON.stringify([parsed, task.authorInput])).digest("hex")
          } }) as T;
        }
        const toolName = confirmed ? "update_production_run" : name;
        const tool = toolName === "track_job" ? operations.trackJob()
          : Object.hasOwn(productionTools, toolName) ? productionTools[toolName] : undefined;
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
      };
      const call = Object.assign(invoke, {
        observeTarget: (projectId: string, runId: string) => Object.assign(context, { projectId, runId }),
        validateInput: async (name: string, args: Record<string, unknown>) => {
          const tool = productionTools[name as keyof typeof productionTools];
          if (tool?.inputSchema) await (tool.inputSchema as z.ZodType).parseAsync(args);
        }
      });
      return advanceProduction({ ...task, workspace: workspaceRoot,
        runtimeOrigin: process.env.VIDEOFLOWCUT_RUNTIME_ORIGIN ?? task.runtimeOrigin, skillsRoot }, command, call);
    });
    try { return asText(await work); } catch (error) { return asError(error); }
  });

  groups.production_quality.registerTool("post_production_author_return", {
    title: "保存本票作者回件",
    description: "将作者原话、原件与实际缺口保存到原委托。导演的看料项显式给 assetIds 和非空 checks，省略 body、expected 及正式交接字段。完整纯解说创意票用 manuscript 交稿。units[].bodyPath 指向含 A 原片逐拍观察的 ABCDE 正文，units[].template.research.watchEvidence.reverseAudit 记录创意作者独立复看并回写 A 的证据，units[].research 关联研究决定。作者核看本单元可播放的实料试演后，逐单元填写 E。按问题核对结构或实际动态、声音短段，所需输入缺失时记录待核。首遍和反查各引本遍帧页或对应的浏览器播放回执，局部 playbackExcerpts 只补充实际区间。多单元票用 unitReturn 各交一项，原票保持在办，等待 reconcile 正式登记。未就绪用原票 progress。导演通过 deviationDecisions 登记改编决定。宿主办理登记并将回件送达导演。",
    inputSchema: authorReturnSchema.omit({ action: true })
  }, async input => {
    const context: { projectId?: string; runId?: string; ticket: string } = { ticket: input.ticket };
    const request = { ...input, action: "returned" as const };
    const readFps = (projectId: string, revision: number) => application.readProject(projectId, revision).snapshot.timeline.fps;
    const loadReport = (projectId: string, runId: string) => application.readSkillExecutionReport({ projectId, runId });
    let prepared: Awaited<ReturnType<typeof preparePartialManuscript>>;
    try { prepared = await preparePartialManuscript(workspaceRoot, request, readFps, loadReport); }
    catch (error) { return asError(error); }
    const work = enqueueProduction("post_production_author_return", context, () => postAuthorReturn(workspaceRoot, request,
      async (projectId, runId) => {
        const report = await application.readSkillExecutionReport({ projectId, runId });
        const status = await application.readProductionStatus(projectId, { runId });
        const view = await productionCoordinationView(status, report, skillsRoot, application);
        const ids = input.handling?.flatMap(entry => entry.resolution.kind === "job" ? [entry.resolution.jobId] : []) ?? [];
        const jobs = ids.map(id => application.trackJob(id)).filter(job => job.projectId === projectId);
        const ownership = resolveAssignmentOwnership(application.readProject(projectId).snapshot, report.assignments,
          "director", { kind: "project" });
        return { scenes: view.sceneHandoffs, jobs, director: ownership.status === "resolved" ? ownership.assignment : undefined };
      }, async (projectId, revision) => readFps(projectId, revision),
      (projectId, runId) => Object.assign(context, { projectId, runId }), prepared, loadReport));
    try { return asText(await work); } catch (error) { return asError(error); }
  });

  groups.production_quality.registerTool("render_reference_comparison", {
    title: "合成参考原段与实际试剪的对照",
    description: "正式源码制作使用当前试剪票、作者、范围校样任务和锚点生成对照回执。自由路径输入供独立看片。",
    inputSchema: comparisonInputSchema.partial().extend({
      ticket: z.string().optional(), agentId: z.string().optional(), operationId: z.string().optional(),
      proofJobId: z.string().optional(), draftId: z.string().optional()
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
      const context = handoffOrder(order.context as DirectorOrder, input.draftId);
      const preparation = order.trialPreparations?.[prepareJobId];
      const projectRange = context?.handoffUnits ? context.scope : order.scope;
      if (!context?.draftId || projectRange.kind !== "frames" || !preparation
        || preparation.draftId && preparation.draftId !== context.draftId) throw new Error("校样须来自本票的当前单元");
      const proof = application.trackJob(proofJobId);
      const prepared = application.trackJob(prepareJobId);
      if (proof.status !== "succeeded" || proof.result?.kind !== "motion_proof"
        || typeof proof.result.previewPath !== "string" || prepared.status !== "succeeded")
        throw new Error("范围校样尚未成功");
      const refresh = async () => {
        const status = await application.readProductionStatus(proof.projectId, { runId: order.runId });
        const report = await application.readSkillExecutionReport({ projectId: proof.projectId, runId: order.runId });
        const view = await productionCoordinationView(status, report, skillsRoot, application, context.draftId);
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
      const frames = proof.result.frameRange as { startFrame: number; endFrame: number } | undefined;
      if (!frames || frames.startFrame !== preparation.rootStartFrame + draft.startFrame - preparation.startFrame
        || frames.endFrame - frames.startFrame !== draft.endFrame - draft.startFrame)
        throw new Error("正式对照须使用完整覆盖当前稿的范围校样");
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
            proofJobId, previewHash: proof.result.previewHash, projectRange, rootRange: proof.result.frameRange } };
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

  groups.production_quality.registerTool("enable_production_continuation", {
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
}
