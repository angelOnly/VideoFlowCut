import { hashMediaFile } from "../../../packages/edit-application/src/media-intelligence.js";
import { readCreativeCase } from "../../../references/motion-cases/skillry/tools/creative-library.mjs";
import { libraryVideo } from "../../../references/motion-cases/skillry/tools/library-store.mjs";
import { referenceFrameTimes } from "../../../packages/media-intelligence/src/reference-frame-times.js";
import { decodeFramePage, sampleFramePage } from "./frame-sampling.js";

export async function referenceFrames(root: string, request: {
  id: string; source_sha256: string; range: { startMs: number; endMs: number };
  sample_fps?: number; offset?: number; limit?: number;
}) {
  const { id, source_sha256 } = request;
  const creative = id.includes("-c") ? readCreativeCase(root, { id, source_sha256, include_storyboard: false }) : undefined;
  const path = creative ? (creative.result.resources as { video: { absolute_path?: string } }).video.absolute_path : libraryVideo(root, id, source_sha256);
  if (!path) throw new Error(`参考 ${id} 原片不可读取`);
  return { id, source_sha256, ...await readSourceFramePage(path, request) };
}

export async function readSourceFramePage(path: string, request: {
  range: { startMs: number; endMs: number }; sample_fps?: number; offset?: number; limit?: number;
}, expectedHash?: string) {
  const { range, sample_fps, offset, limit } = request;
  const sourceHash = await hashMediaFile(path);
  if (expectedHash && sourceHash !== expectedHash) throw new Error("当前文件与票据指纹不符");
  const clock = await referenceFrameTimes(path, range, sourceHash);
  const sourceMs = (index: number) => (clock.timestamps[index]! - clock.origin) * 1000;
  const page = sampleFramePage(clock.timestamps.length, sourceMs, range.startMs, range.endMs,
    { sampleFps: sample_fps, offset, limit: limit ?? (sample_fps === undefined ? 96 : 24) });
  const images = await decodeFramePage(path, page.indices.map(i => clock.sourcePts[i]!), clock.timestamps[page.indices[0]!]! - 0.001);
  if (await hashMediaFile(path) !== sourceHash) throw new Error("解码期间原片发生变化，请重新读取");
  const frames = page.indices.map((i, n) => ({ source_ms: Math.round(sourceMs(i) * 1000) / 1000,
    source_frame: clock.firstFrame + i, source_pts: clock.sourcePts[i]!, data: images[n]!.toString("base64") }));
  return { source_hash: sourceHash, range, frame_count: frames.length,
    sample_fps: sample_fps ?? null, total_frames: page.total, offset: page.offset, next_offset: page.nextOffset,
    first_source_ms: frames[0]!.source_ms, last_source_ms: frames.at(-1)!.source_ms, frame_rate: clock.frameRate,
    time_base: clock.timeBase, frame_times: frames.map(({ source_ms, source_frame, source_pts }) => ({ source_ms, source_frame, source_pts })),
    observation: "按原片时钟返回画面。起点落在一帧中间时，第一张保留该帧的原始时码。声音与原速节奏可在播放器核对。", frames };
}
