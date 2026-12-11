import { isAbsolute, join } from "node:path";
import { readFile } from "node:fs/promises";
import { recordFramePage } from "../../../packages/edit-application/src/frame-page-evidence.js";
import { HostDispatchLog } from "./production/host-dispatch.js";
import { type DirectorOrder } from "./production/author-deliveries.js";
import type { ToolRegistrar } from "./mcp/tool-groups.js";
import { resolve } from "node:path";
import { z } from "zod";
import { loadLibraryIndex, searchLibraryIndex, readLibraryMechanism } from "../../../references/motion-cases/skillry/tools/library-store.mjs";
import { readCreativeCase } from "../../../references/motion-cases/skillry/tools/creative-library.mjs";
import { termsFor } from "../../../references/motion-cases/skillry/taxonomy.mjs";
import type { EditingApplication } from "@videocut/application";
import { readRuntimeConfig } from "@videocut/project-overview";
import { DomainError } from "@videocut/domain";
import { digest, timeRangeSchema } from "../../../packages/media-intelligence/src/index.js";
import { REFERENCE_PREPROCESSING_VERSION } from "../../../packages/media-intelligence/src/derive.js";
import { MOTION_TEXT_VERSION, MOTION_INSTRUCTION_VERSION, MOTION_QUERY_INSTRUCTION, MOTION_VIDEO_PROMPT } from "../../../packages/media-intelligence/src/motion-library.js";
import { motionJobRecovery, projectMotionJob, projectMotionMechanismResult, projectMotionSearchResult } from "./motion-library-output.js";
import { latestLibraryAttempt as latestAttempt } from "./library-job.js";
import { libraryOrigin } from "./library-origin.js";
import { readSourceFramePage, referenceFrames } from "./reference-frames.js";

const id = z.string().regex(/^\d{3}-m\d{2}$/u);
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/u);
const choices = (field: string) => z.array(z.enum(termsFor(field) as [string, ...string[]])).max(20).optional();
const failure = (error: unknown, sideEffects: "none" | "unknown" = "none") => ({ isError: true, content: [{ type: "text" as const, text: JSON.stringify({code:error instanceof DomainError?error.code:"MOTION_LIBRARY_UNAVAILABLE",message:error instanceof Error?error.message:"参考资料读取失败",sideEffects}) }] });

export function motionLibraryJobPayload(sourceSha256: string, request?: Record<string, unknown>) {
  const config = readRuntimeConfig();
  return { ...(request ? { request } : { mode: "prepare_index" }), source_sha256: sourceSha256,resultFormatVersion:"semantic-pools-v1",
    modelConfig: { ...config.semantic, apiBaseUrl: config.bridge.apiBaseUrl }, textVersion: MOTION_TEXT_VERSION,
    instructionVersion: MOTION_INSTRUCTION_VERSION, instruction: MOTION_QUERY_INSTRUCTION };
}

export function prepareMotionLibraryIndex(app: EditingApplication, projectId: string) {
  const index = loadLibraryIndex(resolve(process.cwd(), "references/motion-cases/skillry"));
  const payload = motionLibraryJobPayload(index.source_sha256);
  return app.repository.createJob({ projectId, kind: "motion_library_search", payload, idempotencyKey: `motion-library-prepare:${digest(payload)}` });
}

export function registerMotionLibraryTools(server: ToolRegistrar, root = resolve(process.cwd(), "references/motion-cases/skillry"), app?: EditingApplication, projectIdFrom?: (id?: string) => string) {
  // 启动器将 cwd 固定到源码仓库；只接收编号，调用方不能指定磁盘路径。
  server.registerTool("search_motion_mechanisms", {
    title:"查找运动机制",
    description:"视觉作者依据场面目标检索完整运动和连接。语义查询需要当前项目，待完成时返回空候选和原 Job；track_job 成功后按 readback 读取语义候选，同一查询翻页复用结果。编号、选择串和浏览无需语义任务。采用前读取正文和实际媒体。",
    annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:true},
    inputSchema:{project_id:z.string().optional(),query:z.string().max(1000).optional(),stages:z.array(z.string().min(1).max(1000)).min(1).max(8).optional(),
      categories:choices('categories'),actions:choices('actions'),entry:choices('entry'),exit:choices('exit'),holds:choices('holds'),exclude_actions:choices('actions'),
      similar_to:id.optional(),before:id.optional(),after:id.optional(),ids:z.array(id).min(1).max(40).optional(),
      selection:z.string().max(16000).optional(),offset:z.number().int().min(0).optional(),limit:z.number().int().min(1).max(50).optional(),source_sha256:fingerprint.optional()}
  }, async ({project_id,...request}) => {
    let sideEffects: "none" | "unknown" = "none";
    try {
      const index=loadLibraryIndex(root);
      const lexical=searchLibraryIndex(index,request);
      let result:Record<string,unknown>={...lexical,diagnostics:{mode:"lexical",semantic_used:false,reason:"精确定位或无文本需求"}};
      if(!request.ids&&!request.selection&&(request.query?.trim()||request.stages||request.similar_to||request.before||request.after)) {
        if(!app||!projectIdFrom) throw new DomainError("语义检索未连接项目任务服务；仍可按编号读取或分页浏览", "MOTION_SEMANTIC_UNAVAILABLE");
        const projectId=projectIdFrom(project_id);
        const config=readRuntimeConfig();
        const {offset,limit,source_sha256,...searchRequest}=request;
        const normalized={...searchRequest,
          ...(searchRequest.query!==undefined?{query:searchRequest.query.trim().normalize("NFC")}:{}),
          ...(searchRequest.stages?{stages:searchRequest.stages.map(stage=>stage.trim().normalize("NFC"))}:{})};
        const payload=motionLibraryJobPayload(index.source_sha256, normalized);
        sideEffects="unknown";
        const submitted=app.repository.createJob({projectId,kind:"motion_library_search",payload,idempotencyKey:`motion-library:${digest(payload)}`});
        // 显式恢复后沿同一请求返回最新尝试，不自动重放失败或未知提交。
        const job=latestAttempt(app,projectId,submitted);
        if(job.status==="succeeded"&&job.result) {
          if(index.source_sha256!==job.payload.source_sha256) throw new DomainError("机制原文已变化，请重新检索", "MOTION_LIBRARY_STALE");
          const pools=job.result.pools as Record<string,unknown>;
          const source=index.mechanisms.find(entry=>entry.id===(normalized.similar_to??normalized.before??normalized.after));
          const query=String(normalized.query??source?.search_text??"");
          result={...searchLibraryIndex(index,{...normalized,offset,limit,source_sha256},normalized.stages?pools:{candidates:pools[query]}),diagnostics:{...(job.result.diagnostics as Record<string,unknown>),job_id:job.id,status:job.status}};
          if(loadLibraryIndex(root).source_sha256!==index.source_sha256) throw new DomainError("机制原文已变化，请重新检索", "MOTION_LIBRARY_STALE");
        } else {
          // 等待和失败时保留任务身份，避免把词法候选误认为最终语义结果。
          result = {
            ...lexical,
            cards: [],
            groups: undefined,
            connections: undefined,
            total: 0,
            next_offset: null,
            exhausted: false,
            diagnostics: {
              mode: "semantic",
              semantic_used: false,
              source_sha256: lexical.source_sha256,
              job_id: job.id,
              status: job.status,
              reason: job.error ?? "语义检索正在准备；track_job 后按 readback 读取候选",
              failure: job.result?.diagnostic,
              recovery: motionJobRecovery(job)
            }
          };
        }
      }
      return {content:[{type:"text" as const,text:JSON.stringify(projectMotionSearchResult(result))}]};
    }catch(error){return failure(error,sideEffects);}
  });
  server.registerTool("read_motion_mechanism", {
    title:"读取运动指令和分镜",
    description:"读取完整机制正文、媒体和可复开的原片选段。source_sha256 取读卡结果顶层资料库指纹；range 是原片毫秒半开区间。工具不代表实际观看或听审。",
    annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false},
    inputSchema:{id,part:z.enum(['mechanism','overview']).optional(),source_sha256:fingerprint.optional(),range:timeRangeSchema.optional(),include_storyboard:z.boolean().optional()}
  }, async (request) => {
    try {
      const loaded=readLibraryMechanism(root,{...request,preview_origin:libraryOrigin()});
      const content: Array<{type:"text";text:string}|{type:"image";data:string;mimeType:string}>=[{type:"text",text:JSON.stringify(projectMotionMechanismResult(loaded.result))}];
      if(loaded.image)content.push({type:"image",...loaded.image});
      return {content};
    } catch(error) {return failure(error);}
  });
  server.registerTool("inspect_motion_reference_frames", {
    title:"按区间和帧率抽取创意或动效原片",
    description:"传卡号、读卡顶层资料库指纹、原片毫秒半开区间和可选 sample_fps，直接返回一批带原片帧号和时码的 JPEG。可用小数帧率粗看，再缩小范围加密，省略帧率逐帧查看。超过源密度时只取实际不同源帧。按 next_offset 原参数续页。仅含画面。正式观察传 capture 记录本票帧页的身份、范围与时码。作者在本人回件说明实际所见。普通创意照排用同一源时码缩小疑点区间并加密取帧。试演与正式对照通过 file_source 按文件毫秒取图。",
    annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false},
    inputSchema:{id:z.string().regex(/^\d{3}-[mc]\d{2}$/u).optional(),source_sha256:fingerprint.optional(),range:timeRangeSchema,
      file_source:z.discriminatedUnion("kind", [
        z.object({kind:z.literal("trial"),ticket:z.string(),agentId:z.string(),sceneId:z.string(),unitId:z.string(),path:z.string(),sha256:fingerprint}).strict(),
        z.object({kind:z.literal("comparison"),ticket:z.string(),agentId:z.string(),draftId:z.string(),
          comparisonReceiptId:fingerprint.optional(),comparisonId:z.string().optional()}).strict()
      ]).optional(),
      sample_fps:z.number().finite().positive().optional(),offset:z.number().int().nonnegative().optional(),limit:z.number().int().min(1).max(96).optional(),
      capture:z.object({ticket:z.string(),agentId:z.string(),sceneId:z.string(),unitId:z.string(),
        pass:z.enum(["first","reverse","visual"]),draftId:z.string().optional()}).strict().optional()}
  },async request=>{
    try {
      const {capture, file_source, ...selection} = request;
      if (file_source && (capture || selection.id || selection.source_sha256) || !file_source && (!selection.id || !selection.source_sha256))
        throw new Error("请选择案例卡或本票文件之一");
      let owner;
      if (capture) {
        if (!app) throw new Error("未连接正式观察工作区");
        const log = new HostDispatchLog(join(app.repository.workspaceRoot, "production-dispatch"), true);
        try {
          const ticket = log.read(capture.ticket);
          const runKey = log.keyFor(capture.ticket);
          const order = ticket?.context as (DirectorOrder & { draftBaselines?: Record<string, string | null> }) | undefined;
          if (!ticket || !runKey || ticket.sentTo !== capture.agentId || !ticket.assignmentId || ticket.unavailableReason || ticket.reply)
            throw new Error("正式页须由在办原票的实际作者取得");
          const [projectId] = JSON.parse(runKey) as [string, string];
          let draftId = capture.draftId;
          if (capture.pass === "visual") {
            if (!draftId || order?.expectedHandoff !== "submit_comparison"
              || order.draftId !== draftId && !order.handoffUnits?.some(unit => unit.draftId === draftId))
              throw new Error("视觉取页须指明本票冻结稿");
            const report = await app.readSkillExecutionReport({ projectId, runId: ticket.runId });
            const draft = report.unitHandoffs?.find(event => event.action === "submit_draft" && event.draft.id === draftId);
            if (draft?.action !== "submit_draft" || draft.draft.sceneId !== capture.sceneId || draft.draft.unitId !== capture.unitId
              || draft.draft.reference.id !== selection.id || draft.draft.reference.sourceSha256 !== selection.source_sha256)
              throw new Error("视觉取页与本稿单元或原片不符");
          } else {
            if (order?.expectedHandoff !== "submit_draft" || !order.draftUnits?.some(unit =>
              unit.sceneId === capture.sceneId && unit.unitId === capture.unitId))
              throw new Error("首遍和反查须引用创意票单元");
            draftId = order.draftBaselines?.[JSON.stringify([capture.sceneId, capture.unitId])] ?? undefined;
          }
          owner = { ...capture, draftId, projectId, runId: ticket.runId, revision: ticket.revision, assignmentId: ticket.assignmentId };
        } finally { log.close(); }
      }
      let result;
      let mapping;
      if (file_source) {
        if (!app) throw new Error("未连接正式观察工作区");
        const log = new HostDispatchLog(join(app.repository.workspaceRoot, "production-dispatch"), true);
        const { ticket, runKey } = (() => {
          try { return { ticket: log.read(file_source.ticket), runKey: log.keyFor(file_source.ticket) }; }
          finally { log.close(); }
        })();
        if (!ticket || !runKey || ticket.sentTo !== file_source.agentId || ticket.unavailableReason)
          throw new Error("本票文件须由实际收件人读取");
        const [projectId] = JSON.parse(runKey) as [string, string];
        const order = ticket.context as DirectorOrder | undefined;
        if (file_source.kind === "trial") {
          if (order?.expectedHandoff !== "submit_draft" || !order.draftUnits?.some(unit =>
            unit.sceneId === file_source.sceneId && unit.unitId === file_source.unitId) || !isAbsolute(file_source.path))
            throw new Error("试演须为本人本票单元的真实文件");
          result = await readSourceFramePage(file_source.path, selection, file_source.sha256);
        } else {
          const selected = order?.handoffUnits?.find(unit => unit.draftId === file_source.draftId) ?? order;
          if (selected?.draftId !== file_source.draftId || Boolean(file_source.comparisonId) === Boolean(file_source.comparisonReceiptId))
            throw new Error("请指明本稿的一个正式对照");
          let receiptId = file_source.comparisonReceiptId;
          if (file_source.comparisonId) {
            if (selected.comparisonId !== file_source.comparisonId) throw new Error("对照不属于本票");
            const report = await app.readSkillExecutionReport({ projectId, runId: ticket.runId });
            const comparison = report.unitHandoffs?.find(event => event.action === "submit_comparison"
              && event.id === file_source.comparisonId && event.draftId === file_source.draftId);
            if (comparison?.action === "submit_comparison") receiptId = comparison.trialSource?.comparisonReceiptId;
          }
          if (!receiptId || !/^[a-f0-9]{64}$/u.test(receiptId)) throw new Error("当前对照没有受管回执");
          const directory = join(app.getProjectRoot(projectId), "reports", "unit-drafts", ticket.runId, "comparisons", receiptId);
          const receipt = JSON.parse(await readFile(join(directory, "receipt.json"), "utf8"));
          if (receipt.draftId !== file_source.draftId || file_source.comparisonReceiptId && receipt.ticket !== ticket.ticket)
            throw new Error("对照回执与本稿不符");
          result = await readSourceFramePage(join(directory, "comparison.mp4"), selection, receipt.fileHash);
          mapping = { stillRange: receipt.stillRange, timeMapping: receipt.timeMapping };
        }
      } else {
        result = await referenceFrames(root, { ...selection, id: selection.id!, source_sha256: selection.source_sha256! });
      }
      const {frames,...summary} = result;
      const page_ref = owner && app && await recordFramePage(app.repository.workspaceRoot, {
        owner, sourceId: selection.id!, sourceVersion: selection.source_sha256, sourceHash: summary.source_hash,
        range: { start: selection.range.startMs, end: selection.range.endMs }, sampleFps: summary.sample_fps,
        offset: summary.offset, total: summary.total_frames,
        frames: summary.frame_times.map(frame => ({ frame: frame.source_frame, pts: frame.source_pts }))
      });
      return {content:[{type:"text" as const,text:JSON.stringify({...summary, ...mapping, page_ref})},...frames.flatMap(frame=>[
        {type:"text" as const,text:`原片 ${frame.source_ms} 毫秒 · F${frame.source_frame}`},{type:"image" as const,data:frame.data,mimeType:"image/jpeg"}])]};
    } catch(error) {return failure(error);}
  });
  if(app&&projectIdFrom) server.registerTool("analyze_motion_reference", {
    title:"分析创意或动效参考原片",
    description:"按创意卡或动效卡编号、读卡结果顶层 source_sha256、原片毫秒范围和观察问题提交辅助分析，单段最多15秒。当前模型接收约每秒一张图。audiovisual 请求保留原声，实际模型输入帧和音频覆盖以 track_job 的 sampling 为准。失败任务沿 retry_media_job 显式恢复。",
    annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:true},
    inputSchema:{project_id:z.string().optional(),id:z.string().regex(/^\d{3}-[mc]\d{2}$/u),source_sha256:fingerprint,range:timeRangeSchema,
      mode:z.enum(["visual","audiovisual"]).default("audiovisual"),observation_questions:z.array(z.string().min(1).max(1000)).max(8).optional()}
  },async({project_id,...request})=>{
    let sideEffects: "none" | "unknown" = "none";
    try{
      if(request.range.endMs-request.range.startMs>15000)throw new Error("原片范围不能超过15秒");
      if (request.id.includes("-c")) readCreativeCase(root,{id:request.id,source_sha256:request.source_sha256,include_storyboard:false});
      else readLibraryMechanism(root,{id:request.id,source_sha256:request.source_sha256,include_storyboard:false});
      // 提示参与任务身份，避免新观察要求命中旧的成功 Job；Worker 沿提交时的提示执行。
      const config=readRuntimeConfig(),payload={id:request.id,source_sha256:request.source_sha256,range:request.range,analysisMode:request.mode,samplingVersion:"minicpmo-one-per-second-v1",referencePreprocessingVersion:REFERENCE_PREPROCESSING_VERSION,
        videoPrompt:[MOTION_VIDEO_PROMPT,request.mode==="audiovisual"?"同时描述本段实际听到的声音及其与画面的关系，无法分辨时说明未知。":"只判断画面。",
          ...(request.observation_questions?.length?[`本次需要观察的问题：${request.observation_questions.join("；")}`]:[])].join("\n"),
        modelConfig:{...config.semantic,apiBaseUrl:config.bridge.apiBaseUrl}};
      const projectId=projectIdFrom(project_id);
      sideEffects="unknown";
      const submitted=app.repository.createJob({projectId,kind:"motion_reference_analysis",payload,idempotencyKey:`motion-reference:${digest(payload)}`});
      const job=latestAttempt(app,projectId,submitted);
      return {content:[{type:"text" as const,text:JSON.stringify(projectMotionJob(job))}]};
    }catch(error){return failure(error,sideEffects);}
  });
}
