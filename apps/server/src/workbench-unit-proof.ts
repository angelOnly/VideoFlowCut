import { join, resolve } from "node:path";
import type { EditingApplication } from "@videocut/application";
import { z } from "zod";
import { HostDispatchLog } from "./production/host-dispatch.js";
import { sha256File } from "./media-hash.js";

export const unitProofSchema = z.object({ jobId: z.string().min(1), runId: z.string().min(1),
  ticket: z.string().min(1), revision: z.number().int().positive() }).strict();
export type UnitProofRequest = z.infer<typeof unitProofSchema>;

/** 播放器和批量取图沿同一试剪票解析校样及其在项目时钟上的起点。 */
export async function readWorkbenchUnitProof(application: EditingApplication, workspaceRoot: string, projectId: string,
  { jobId, runId, ticket, revision }: UnitProofRequest) {
  await application.readSkillExecutionReport({ projectId, runId });
  const log = new HostDispatchLog(join(workspaceRoot, "production-dispatch"), true);
  const item = (() => { try { return log.read(ticket); } finally { log.close(); } })();
  const preparationId = item?.trialProofs?.[jobId];
  const preparation = preparationId && item?.trialPreparations?.[preparationId];
  const job = application.trackJob(jobId);
  const state = application.readProject(projectId, revision);
  const result = job.result;
  const rootRange = result?.frameRange as { startFrame: number; endFrame: number } | undefined;
  if (item?.runId !== runId || !preparation || job.projectId !== projectId || job.status !== "succeeded"
    || result?.kind !== "motion_proof" || result.revision !== revision || !rootRange
    || typeof result.previewPath !== "string" || typeof result.previewHash !== "string"
    || result.previewHash !== await sha256File(resolve(state.snapshot.project.rootPath, result.previewPath)))
    throw new Error("固定版本的试剪校样不可读取");
  const startFrame = preparation.startFrame + rootRange.startFrame - preparation.rootStartFrame;
  const endFrame = startFrame + rootRange.endFrame - rootRange.startFrame;
  if (startFrame < preparation.startFrame || endFrame > preparation.endFrame || endFrame > state.snapshot.timeline.durationInFrames)
    throw new Error("校样范围超出签发范围");
  return { path: result.previewPath.replaceAll("\\", "/"), hash: result.previewHash, startFrame, endFrame };
}
