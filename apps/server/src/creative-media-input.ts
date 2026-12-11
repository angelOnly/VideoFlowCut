import type { EditingApplication } from "@videocut/application";
import { DomainError } from "@videocut/domain";
import { probeMedia } from "@videocut/speech";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { readCreativeCase } from "../../../references/motion-cases/skillry/tools/creative-library.mjs";
import { timeRangeSchema, digest } from "../../../packages/media-intelligence/src/index.js";
import { deriveMediaInput, REFERENCE_PREPROCESSING_VERSION } from "../../../packages/media-intelligence/src/derive.js";
import { referenceFrameTimes } from "../../../packages/media-intelligence/src/reference-frame-times.js";
import { sha256File } from "./media-hash.js";
import { HostDispatchLog } from "./production/host-dispatch.js";
import type { DirectorOrder } from "./production/author-deliveries.js";
import { verifyManagedMediaFingerprint } from "./production/material-inspection.js";
import { readRuntimeConfig } from "@videocut/project-overview";
import { MOTION_VIDEO_PROMPT } from "../../../packages/media-intelligence/src/motion-library.js";
import { latestLibraryAttempt } from "./library-job.js";
import { projectMotionJob } from "./motion-library-output.js";

const id = z.string().min(1);
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
export const creativeMediaInputSchema = {
  project_id: id,
  source: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("reference"), id: z.string().regex(/^\d{3}-c\d{2}$/u), source_sha256: sha }).strict(),
    z.object({ kind: z.literal("trial"), ticket: id, agent_id: id, path: id, sha256: sha }).strict(),
    z.object({ kind: z.literal("proof"), ticket: id, agent_id: id, job_id: id }).strict()
  ]),
  range: timeRangeSchema,
  mode: z.enum(["video", "audio", "audiovisual"]),
  auxiliary_questions: z.array(z.string().min(1).max(1000)).min(1).max(8).optional()
};
type Input = z.infer<z.ZodObject<typeof creativeMediaInputSchema>>;

async function sourceFile(app: EditingApplication, workspace: string, root: string, input: Input) {
  const source = input.source;
  const projectRoot = app.getProjectRoot(input.project_id);
  if (source.kind === "reference") {
    const loaded = readCreativeCase(root, { id: source.id, source_sha256: source.source_sha256, range: input.range, include_storyboard: false });
    const path = (loaded.result.resources as { video?: { absolute_path?: string } }).video?.absolute_path;
    if (!path) throw new DomainError("参考原片不可读取", "CREATIVE_MEDIA_SOURCE_MISSING");
    const catalogue: { cases: Array<{ case_number: number; media_sha256?: string }> } = JSON.parse(await readFile(join(root, "case-catalogue.json"), "utf8"));
    const expected = catalogue.cases.find(item => item.case_number === Number(source.id.split("-")[0]))?.media_sha256;
    if (!expected || await sha256File(path) !== expected) throw new DomainError("参考原片字节与资料库指纹不符", "CREATIVE_MEDIA_SOURCE_CHANGED");
    return { id: source.id, version: source.source_sha256, hash: expected, path, projectRoot };
  }
  const log = new HostDispatchLog(join(workspace, "production-dispatch"), true);
  const ticket = (() => {
    try {
      const key = log.keyFor(source.ticket);
      if (!key || JSON.parse(key)[0] !== input.project_id) return;
      return log.read(source.ticket);
    } finally { log.close(); }
  })();
  if (!ticket || ticket.sentTo !== source.agent_id || ticket.unavailableReason)
    throw new DomainError("试演来源须属于本项目的原票收件人", "CREATIVE_MEDIA_TICKET_INVALID");
  if (source.kind === "proof") {
    if (!ticket.trialProofs?.[source.job_id]) throw new DomainError("校样须从原票登记的作业读取", "CREATIVE_MEDIA_TICKET_INVALID");
    const job = app.trackJob(source.job_id);
    const result = job.result;
    if (job.projectId !== input.project_id || job.status !== "succeeded" || result?.kind !== "motion_proof"
      || typeof result.previewPath !== "string" || typeof result.previewHash !== "string")
      throw new DomainError("范围校样尚未就绪", "CREATIVE_MEDIA_SOURCE_MISSING");
    const path = await verifyManagedMediaFingerprint(projectRoot, result.previewPath, result.previewHash);
    return { id: job.id, version: result.previewHash, hash: result.previewHash, path, projectRoot };
  }
  const directory = (ticket.context as (DirectorOrder & { manuscriptDirectory?: string }) | undefined)?.manuscriptDirectory;
  if (!directory || ticket.responsibility !== "creative_research")
    throw new DomainError("素材试演须位于原创意票的试演目录", "CREATIVE_MEDIA_TICKET_INVALID");
  const path = resolve(directory, source.path);
  const resolved = await verifyManagedMediaFingerprint(projectRoot, path, source.sha256);
  const fromTrialDirectory = relative(directory, resolved);
  if (!fromTrialDirectory || isAbsolute(fromTrialDirectory) || fromTrialDirectory === ".." || fromTrialDirectory.startsWith(`..${sep}`))
    throw new DomainError("素材试演须位于原创意票的试演目录", "CREATIVE_MEDIA_TICKET_INVALID");
  return { id: ticket.ticket, version: source.sha256, hash: source.sha256, path: resolved, projectRoot };
}

export async function prepareCreativeMediaInput(app: EditingApplication, workspace: string, root: string, input: Input) {
  const { range, mode } = input;
  if (mode === "audio" && input.auxiliary_questions) throw new DomainError("本工具的辅助观察使用视频工作流；纯音频可直接领取 WAV", "CREATIVE_MEDIA_ANALYSIS_MODE_INVALID");
  if (range.endMs - range.startMs > 15_000) throw new DomainError("一次提取最多 15 秒，请选出需要连续核对的区间", "CREATIVE_MEDIA_RANGE_INVALID");
  const source = await sourceFile(app, workspace, root, input);
  const metadata = await probeMedia(source.path);
  if (range.endMs > metadata.durationMs || !metadata.videoCodec)
    throw new DomainError("范围须落在实际试演或参考视频内", "CREATIVE_MEDIA_RANGE_INVALID");
  if (mode !== "video" && !metadata.hasAudio) throw new DomainError("源区间没有可提取的音轨", "CREATIVE_MEDIA_AUDIO_MISSING");
  const clock = await referenceFrameTimes(source.path, range, source.hash);
  const mediaId = `creative-input-${digest([source.id, source.version, source.hash, range, mode, REFERENCE_PREPROCESSING_VERSION])}`;
  const directory = join(source.projectRoot, "reports", "unit-drafts", "media-inputs");
  const destination = join(directory, mediaId);
  const filename = mode === "audio" ? "input.wav" : "input.mp4";
  const filePath = join(destination, filename);
  const readReceipt = async () => {
    const raw = await readFile(join(destination, "receipt.json"), "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!raw) return;
    const receipt = JSON.parse(raw);
    if (receipt.fileHash !== await sha256File(filePath)) throw new DomainError("派生输入文件已变化", "CREATIVE_MEDIA_SOURCE_CHANGED");
    return receipt;
  };
  let receipt = await readReceipt();
  if (!receipt) {
    await mkdir(directory, { recursive: true });
    const temporary = await mkdtemp(join(directory, ".media-"));
    try {
      const media = await deriveMediaInput({ ...source, kind: "video", startSeconds: clock.origin, hasAudio: mode !== "video" }, temporary,
        range, undefined, mode === "audio", clock.timestamps[0],
        { frameCount: clock.timestamps.length, leadingPts: clock.leadingPts, endPts: clock.endPts });
      const output = await probeMedia(media.path);
      if (!(output.durationMs > 0) || Boolean(output.videoCodec) !== (mode !== "audio") || output.hasAudio !== (mode !== "video"))
        throw new DomainError("派生文件缺少所请求的声画轨道", "CREATIVE_MEDIA_OUTPUT_INVALID");
      if (await sha256File(source.path) !== source.hash) throw new DomainError("派生期间源媒体已变化", "CREATIVE_MEDIA_SOURCE_CHANGED");
      receipt = { mediaId, filePath, fileHash: await sha256File(media.path), source: { id: source.id, version: source.version, hash: source.hash },
        mode, range, derivedDurationMs: output.durationMs, hasAudio: output.hasAudio, mapping: media.mapping };
      await writeFile(join(temporary, "receipt.json"), JSON.stringify(receipt));
      try { await rename(temporary, destination); }
      catch (error) {
        const concurrent = await readReceipt();
        if (!concurrent) throw error;
        receipt = concurrent;
      }
    } finally { await rm(temporary, { recursive: true, force: true }); }
  }
  const mimeType = mode === "audio" ? "audio/wav" : "video/mp4";
  let auxiliaryAnalysis;
  if (input.auxiliary_questions) {
    const config = readRuntimeConfig();
    const payload = { id: mediaId, source_sha256: receipt.fileHash, range: { startMs: 0, endMs: range.endMs - range.startMs },
      preparedMedia: { path: relative(source.projectRoot, filePath), source: receipt.source, sourceRange: range },
      analysisMode: mode, samplingVersion: "minicpmo-one-per-second-v1", referencePreprocessingVersion: REFERENCE_PREPROCESSING_VERSION,
      videoPrompt: `${MOTION_VIDEO_PROMPT}\n${mode === "audiovisual" ? "核对可辨认的声音与画面。" : "只判断画面。"}\n观察问题：${input.auxiliary_questions.join("；")}`,
      modelConfig: { ...config.semantic, apiBaseUrl: config.bridge.apiBaseUrl } };
    const projectId = input.project_id;
    const job = latestLibraryAttempt(app, projectId, app.repository.createJob({ projectId, kind: "motion_reference_analysis",
      payload, idempotencyKey: `motion-reference:${digest(payload)}` }));
    auxiliaryAnalysis = { channel: "backend_model", ...projectMotionJob(job) };
  }
  return { content: [
    { type: "text" as const, text: JSON.stringify({ ...receipt, auxiliaryAnalysis, authorInputStatus: "unconfirmed",
      note: "本回执证明派生文件和源时钟。视频以资源链接交付，audio 模式同时返回 WAV 内容块。请用本人回合的宿主输入记录核对实际收到的模态。" }) },
    { type: "resource_link" as const, uri: pathToFileURL(filePath).href, name: mediaId, mimeType },
    ...(mode === "audio" ? [{ type: "audio" as const, mimeType, data: (await readFile(filePath)).toString("base64") }] : [])
  ] };
}
