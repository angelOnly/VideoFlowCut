import { z } from "zod";
import { projectMotionJob } from "../motion-library-output.js";
import type { McpContext } from "./context.js";
import type { McpToolGroups } from "./tool-groups.js";
import { asText, asError } from "./results.js";

export function registerJobsTools(groups: McpToolGroups, context: McpContext) {
  const { application, projectIdFrom } = context;

  groups.delivery.registerTool("retry_job", {
    title: "恢复原任务", description: "Web和MCP共用恢复入口；原失败任务只创建一个恢复子任务，结果未知先对账。预览失败不重新生成画面。",
    inputSchema: { project_id: z.string().optional(), job_id: z.string().min(1) }
  }, async ({ project_id, job_id }) => {
    try { return asText(projectMotionJob(application.retryJob(projectIdFrom(project_id), job_id))); } catch (error) { return asError(error); }
  });

  const production_track_job = groups.delivery.registerTool("track_job", {
    title: "跟踪任务",
    description: "读取原异步任务的状态、诊断和产物。创意或动效库搜索成功后按 readback 调用对应搜索工具读取候选页；失败按返回的恢复动作继续原任务。",
    inputSchema: { job_id: z.string().min(1) },
    annotations: { readOnlyHint: true }
  }, async ({ job_id }) => {
    try { return asText(projectMotionJob(application.trackJob(job_id))); } catch (error) { return asError(error); }
  });

  groups.delivery.registerTool("resume_voice_synthesis", {
    title: "恢复原配音任务", description: "按原 Job 的段级检查点恢复；复用已完成音频，有 Run ID 继续读原 Run。只有明确失败段可重新生成；未知提交不重放。重复恢复返回同一个任务。",
    inputSchema: { job_id: z.string().min(1) }
  }, async ({ job_id }) => { try { return asText(application.resumeVoiceSynthesis(job_id)); } catch (error) { return asError(error); } });

  groups.delivery.registerTool("track_jobs", {
    title: "批量读取任务进展", description: "快速读回原 Job 的状态、尝试计时与最近检查点；不等待、不重提，不用续租时间冒充工作进展。终态产物详情用 track_job 读取。",
    inputSchema: { job_ids: z.array(z.string().min(1)).min(1).max(100) }, annotations: { readOnlyHint: true }
  }, async ({ job_ids }) => asText([...new Set(job_ids)].map(id => {
    try {
      const job = application.trackJob(id);
      return { id, projectId: job.projectId, status: job.status, kind: job.kind, attempt: job.attempt, createdAt: job.createdAt,
        execution: job.result?.execution, progress: job.result?.motionProgress, error: job.error };
    } catch (error) { return { id, error: error instanceof Error ? error.message : String(error) }; }
  })));

  return {
    track_job: production_track_job
  };
}
