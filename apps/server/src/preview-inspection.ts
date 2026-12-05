import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { DomainError } from "@videocut/domain";
import type { EditingApplication } from "@videocut/application";
import { hashMediaFile, renderedAnalysisSource } from "../../../packages/edit-application/src/media-intelligence.js";
import { decodeFramePage, sampleFramePage, type SamplingOptions } from "./frame-sampling.js";
import { probeMotionVideoGeometry } from "../../render-worker/src/motion-video-geometry.js";
import { RevisionRenderer } from "../../render-worker/src/exporter.js";
import type { ProjectSnapshot } from "@videocut/contracts";
import { readRuntimeConfig } from "@videocut/project-overview";
import { readWorkbenchUnitProof, type UnitProofRequest } from "./workbench-unit-proof.js";

let proofRenderer: RevisionRenderer | undefined;

async function decodeComposedFrames(path: string, frames: number[], fps: number) {
  const { startTimeSeconds } = await probeMotionVideoGeometry(path);
  // 固定帧率成片先定位附近关键帧，再以视频流的真实起始 PTS 还原项目帧号。
  const seek = startTimeSeconds + (frames[0]! - 0.5) / fps;
  const clock = `setpts=PTS-round((${startTimeSeconds})/TB),settb=1/${fps}`;
  return decodeFramePage(path, frames, seek, clock);
}

export interface ComposedFrameArtifact {
  frame: number;
  path: string;
  relativePath: string;
}

function assertPathWithin(projectRoot: string, candidatePath: string): void {
  const relativePath = relative(projectRoot, candidatePath);
  if (relativePath.startsWith("..") || isAbsolute(relativePath)) {
    throw new DomainError("预览文件路径超出项目目录", "UNSAFE_PREVIEW_PATH");
  }
}

/**
 * 合成文件直接解码。单场试剪的字幕属于工作台合成层，使用同版校样组件出图。
 */
export async function inspectComposedFrames(input: {
  projectRoot: string;
  previewPath: string;
  revision: number;
  fromFrame: number;
  toFrame: number;
  fps: number;
  frames?: number[];
  sourceHash?: string;
  proof?: { snapshot: ProjectSnapshot; path: string; startFrame: number };
}): Promise<ComposedFrameArtifact[]> {
  if (!Number.isInteger(input.revision) || input.revision <= 0 || !Number.isInteger(input.fromFrame) || !Number.isInteger(input.toFrame) || !Number.isFinite(input.fps) || input.fromFrame < 0 || input.toFrame <= input.fromFrame || input.fps <= 0) {
    throw new DomainError("预览帧检查参数无效", "INVALID_PREVIEW_INSPECTION");
  }
  const projectRoot = resolve(input.projectRoot);
  const previewPath = resolve(input.previewPath);
  assertPathWithin(projectRoot, previewPath);
  if (!existsSync(previewPath)) throw new DomainError("局部预览文件不存在，无法抽取合成帧", "PREVIEW_NOT_FOUND");
  const requested = input.frames?.length
    ? input.frames
    : [input.fromFrame, Math.floor((input.fromFrame + input.toFrame - 1) / 2), input.toFrame - 1];
  const frames = [...new Set(requested)].sort((left, right) => left - right);
  if (frames.some((frame) => !Number.isInteger(frame) || frame < input.fromFrame || frame >= input.toFrame)) {
    throw new DomainError("请求的检查帧不在该局部预览范围内", "PREVIEW_FRAME_OUT_OF_RANGE");
  }
  const hash = input.sourceHash ?? await hashMediaFile(previewPath);
  const key = input.proof ? createHash("sha256").update(`unit-proof:${hash}:${readRuntimeConfig().runtime.releaseId}`).digest("hex") : hash;
  const prefix = join("previews", "frames", `r${input.revision}-f${input.fromFrame}-${key}`);
  const outputDirectory = join(projectRoot, prefix);
  await mkdir(outputDirectory, { recursive: true });
  const artifacts = frames.map(frame => {
    const relativePath = join(prefix, `f${frame}.jpg`);
    return { frame, relativePath, path: join(projectRoot, relativePath) };
  });
  const missing = artifacts.filter(item => !existsSync(item.path));
  if (missing.length) {
    const images = input.proof
      ? await (proofRenderer ??= new RevisionRenderer()).renderUnitProofFrames(input.proof.snapshot, input.proof, missing.map(item => item.frame))
      : await decodeComposedFrames(previewPath, missing.map(item => item.frame - input.fromFrame), input.fps);
    if (await hashMediaFile(previewPath) !== hash) throw new DomainError("抽帧期间预览文件发生变化，请重读预览", "MEDIA_REVIEW_SOURCE_CHANGED");
    const staging = await mkdtemp(join(outputDirectory, "batch-"));
    try {
      for (const [i, item] of missing.entries()) {
        const part = join(staging, `${i}.jpg`);
        await writeFile(part, images[i]!);
        await rename(part, item.path);
      }
    } finally { await rm(staging, { recursive: true, force: true }); }
  }
  return artifacts;
}

export async function inspectRenderedPage(app: EditingApplication, input: {
  projectId: string; previewJobId?: string; exportArtifactId?: string; revision?: number; frames?: number[];
  unitProof?: UnitProofRequest;
  range?: { startFrame: number; endFrame: number };
} & SamplingOptions, workspaceRoot: string) {
  const { projectId, previewJobId, exportArtifactId, unitProof, range } = input;
  if ([previewJobId, exportArtifactId, unitProof].filter(Boolean).length !== 1)
    throw new DomainError("请选择一个预览、导出文件或单场校样", "INVALID_PREVIEW_INSPECTION");
  const trial = unitProof && await readWorkbenchUnitProof(app, workspaceRoot, projectId, unitProof);
  const proof = trial && { ...trial, snapshot: app.readProject(projectId, unitProof!.revision).snapshot };
  const source = proof ? { path: resolve(proof.snapshot.project.rootPath, proof.path), hash: proof.hash,
    composition: { revision: unitProof!.revision, fromFrame: proof.startFrame, toFrame: proof.endFrame, fps: proof.snapshot.timeline.fps } }
    : await renderedAnalysisSource(app, projectId, { previewJobId, exportArtifactId });
  const { revision, fromFrame, toFrame, fps } = source.composition;
  if (input.revision !== undefined && revision !== input.revision) throw new DomainError("预览与所选工作台版本不同", "PREVIEW_REVISION_MISMATCH");
  if (input.frames && (range || input.sampleFps !== undefined || input.offset !== undefined || input.limit !== undefined)) {
    throw new DomainError("请单选指定帧号或按区间抽帧", "INVALID_PREVIEW_INSPECTION");
  }
  const start = range?.startFrame ?? fromFrame, end = range?.endFrame ?? toFrame;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < fromFrame || end > toFrame || start >= end) {
    throw new DomainError("所选项目帧段超出该预览范围", "PREVIEW_FRAME_OUT_OF_RANGE");
  }
  const paged = range || input.sampleFps !== undefined || input.offset !== undefined || input.limit !== undefined;
  const page = paged ? sampleFramePage(end - start, i => i * 1000 / fps, 0, (end - start) * 1000 / fps,
    { ...input, limit: input.limit ?? 12 }) : undefined;
  const frames = await inspectComposedFrames({ projectRoot: app.getProjectRoot(projectId), previewPath: source.path,
    ...source.composition, sourceHash: source.hash, proof, frames: page ? page.indices.map(i => start + i) : input.frames });
  if (previewJobId) await app.recordPreviewInspection({ projectId, previewJobId, revision, sourceHash: source.hash, frames });
  return { revision, sourcePreviewJobId: previewJobId, exportArtifactId, unitProof, currentRevision: app.readProject(projectId).revision.number,
    range: { startFrame: start, endFrame: end }, fps, sample_fps: input.sampleFps ?? null, source_hash: source.hash,
    total_frames: page?.total ?? frames.length, offset: page?.offset ?? 0, next_offset: page?.nextOffset ?? null,
    frames: frames.map(item => ({ ...item, time_ms: Math.round(item.frame * 1_000_000 / fps) / 1000 })) };
}
