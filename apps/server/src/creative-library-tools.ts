import type { ToolRegistrar } from "./mcp/tool-groups.js";
import type { EditingApplication } from "@videocut/application";
import { readRuntimeConfig } from "@videocut/project-overview";
import { DomainError } from "@videocut/domain";
import { resolve } from "node:path";
import { z } from "zod";
import { loadCreativeIndex,selectCreativeCards,readCreativeCase,assertCreativeSnapshot } from "../../../references/motion-cases/skillry/tools/creative-library.mjs";
import { digest } from "../../../packages/media-intelligence/src/index.js";
import { CREATIVE_TEXT_VERSION,CREATIVE_INSTRUCTION_VERSION,CREATIVE_QUERY_INSTRUCTION } from "../../../packages/media-intelligence/src/creative-library.js";
import { latestLibraryAttempt } from "./library-job.js";
import { motionJobRecovery } from "./motion-library-output.js";
import { projectCreativeSearchResult } from "./creative-library-output.js";
import { libraryOrigin } from "./library-origin.js";
import { timeRangeSchema } from "../../../packages/media-intelligence/src/index.js";

const id=z.string().regex(/^\d{3}-c\d{2}$/u),fingerprint=z.string().regex(/^[a-f0-9]{64}$/u);
const response=(value:unknown)=>({content:[{type:"text" as const,text:JSON.stringify(value)}]});
const failure=(error:unknown,sideEffects:"none"|"unknown"="none")=>({isError:true,...response({
  code:error instanceof Error&&"code" in error?error.code:"CREATIVE_LIBRARY_UNAVAILABLE",message:error instanceof Error?error.message:"创意资料读取失败",sideEffects})});

export function creativeLibraryJobPayload(sourceSha256: string, request?: Record<string, unknown>) {
  const config = readRuntimeConfig();
  return { ...(request ? { request } : { mode: "prepare_index" }), source_sha256: sourceSha256,
    modelConfig: { ...config.semantic, apiBaseUrl: config.bridge.apiBaseUrl }, textVersion: CREATIVE_TEXT_VERSION,
    instructionVersion: CREATIVE_INSTRUCTION_VERSION, instruction: CREATIVE_QUERY_INSTRUCTION };
}

export function prepareCreativeLibraryIndex(app: EditingApplication, projectId: string) {
  const index = loadCreativeIndex(resolve(process.cwd(), "references/motion-cases/skillry"));
  const payload = creativeLibraryJobPayload(index.source_sha256);
  return app.repository.createJob({ projectId, kind: "creative_library_search", payload, idempotencyKey: `creative-library-prepare:${digest(payload)}` });
}

export function registerCreativeLibraryTools(server: ToolRegistrar,root=resolve(process.cwd(),"references/motion-cases/skillry"),app?:EditingApplication,projectIdFrom?:(id?:string)=>string) {
  server.registerTool("search_creative_cases",{
    title:"检索完整创意案例",description:"用本片实料查询跨题材的整场编排和发展。首次语义查询返回 Job，track_job 成功后按 readback 读取当前页并继续分页。同查询分页复用排名。ids 精确定位，无 query/ids 时分页浏览。采用前由作者看原段并试用实料。",
    annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:true},
    inputSchema:{project_id:z.string().optional(),query:z.string().max(1000).optional(),ids:z.array(id).min(1).max(50).optional(),offset:z.number().int().min(0).optional(),limit:z.number().int().min(1).max(50).optional(),source_sha256:fingerprint.optional()}
  },async({project_id,...request})=>{
    let sideEffects:"none"|"unknown"="none";
    try{
      const index=loadCreativeIndex(root),browse=selectCreativeCards(index,request);
      if(!request.query?.trim())return response({...browse,diagnostics:{mode:request.ids?"exact":"browse",semantic_used:false}});
      if(!app||!projectIdFrom)throw new DomainError("语义检索未连接项目任务服务；仍可按编号读取或分页浏览","CREATIVE_SEMANTIC_UNAVAILABLE");
      const projectId=projectIdFrom(project_id);
      // 翻页、一次显式快照断言均不改变查询身份，完整排名由一个 Job 保存。
      const payload=creativeLibraryJobPayload(index.source_sha256, { query: request.query.trim().normalize("NFC") });
      sideEffects="unknown";
      const job=latestLibraryAttempt(app,projectId,app.repository.createJob({projectId,kind:"creative_library_search",payload,idempotencyKey:`creative-library:${digest(payload)}`}));
      let result:Record<string,unknown>;
      if(job.status==="succeeded"&&job.result){
        assertCreativeSnapshot(index,String(job.result.source_sha256));
        assertCreativeSnapshot(loadCreativeIndex(root),index.source_sha256);
        result={...selectCreativeCards(index,request,job.result.cards as Array<{id:string;score:number}>),diagnostics:{...job.result.diagnostics as object,job_id:job.id,status:job.status}};
      }else result={...browse,cards:[],total:0,next_offset:null,exhausted:false,diagnostics:{mode:"semantic",semantic_used:false,source_sha256:index.source_sha256,job_id:job.id,status:job.status,reason:job.error??"语义检索正在准备；track_job 后以相同查询读回",failure:job.result?.diagnostic,recovery:motionJobRecovery(job)}};
      return response(projectCreativeSearchResult(result));
    }catch(error){return failure(error,sideEffects);}
  });
  server.registerTool("read_creative_case",{
    title:"读取完整创意卡与媒体",description:"按真实 ID 读取正文、媒体和可复开的原片选段。source_sha256 取读卡结果顶层资料库指纹；range 是原片毫秒半开区间。工具不代表实际观看或听审。",
    annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false},
    inputSchema:{id,source_sha256:fingerprint.optional(),range:timeRangeSchema.optional(),include_storyboard:z.boolean().optional()}
  },async request=>{
    try{
      const loaded=readCreativeCase(root,{...request,preview_origin:libraryOrigin()});
      const content:Array<{type:"text";text:string}|{type:"image";data:string;mimeType:string}>=[{type:"text",text:JSON.stringify(loaded.result)}];
      if(loaded.image)content.push({type:"image",...loaded.image});
      return {content};
    }catch(error){return failure(error);}
  });
}
