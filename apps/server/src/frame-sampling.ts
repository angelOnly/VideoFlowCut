import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProcess } from "@videocut/speech";

export type SamplingOptions = { sampleFps?: number; offset?: number; limit?: number };

/** 在每个采样时刻取当时正在显示的帧。按实际帧遍历，可变帧率或超密采样都不会产生重复图片。 */
export function sampleFramePage(count: number, timeMs: (index: number) => number,
  startMs: number, endMs: number, options: SamplingOptions) {
  const { sampleFps, offset = 0, limit = 24 } = options;
  if ((sampleFps !== undefined && !(Number.isFinite(sampleFps) && sampleFps > 0))
    || !Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 96) {
    throw new Error("抽帧率须为正数，分页起点须为非负整数，每页可取 1 至 96 张");
  }
  // 半开区间右端点恰好落在采样网格上时，把它留给下一帧。
  const ticksBefore = (ms: number) => {
    const ticks = (ms - startMs) / 1000 * sampleFps!;
    return Math.ceil(ticks - Math.abs(ticks) * Number.EPSILON * 8);
  };
  const indices: number[] = [];
  let total = 0;
  for (let index = 0; index < count; index++) {
    if (index && sampleFps !== undefined) {
      const left = timeMs(index), right = index + 1 < count ? timeMs(index + 1) : endMs;
      if (right - left < 1000 / sampleFps && ticksBefore(left) === ticksBefore(right)) continue;
    }
    if (total >= offset && indices.length < limit) indices.push(index);
    total++;
  }
  if (!indices.length) throw new Error("抽帧分页起点超出所选范围");
  return { indices, total, offset, nextOffset: offset + indices.length < total ? offset + indices.length : null };
}

/** 一次解码出一页有序 JPEG；临时目录独立，失败时不会读到前一次操作留下的图。 */
export async function decodeFramePage(path: string, pts: number[], seekSeconds: number, clockFilter?: string): Promise<Buffer[]> {
  const directory = await mkdtemp(join(tmpdir(), "vfc-sampled-frames-"));
  try {
    const select = pts.map(value => `eq(pts,${value})`).join("+");
    const inputSeek = seekSeconds > 0 ? ["-noaccurate_seek", "-seek_timestamp", "1", "-ss", seekSeconds.toFixed(6)] : [];
    const filters = [clockFilter, `select='${select}'`, "scale=w='min(960,iw)':h=-2"].filter(Boolean).join(",");
    await runProcess("ffmpeg", ["-v", "error", "-nostdin", "-copyts", ...inputSeek, "-i", path,
      "-map", "0:v:0", "-vf", filters, "-frames:v", String(pts.length),
      "-fps_mode", "passthrough", "-q:v", "3", join(directory, "%04d.jpg")]);
    const files = (await readdir(directory)).filter(name => /^\d{4}\.jpg$/u.test(name)).sort();
    if (files.length !== pts.length) throw new Error(`期望 ${pts.length} 个源帧，实际解码得到 ${files.length} 张`);
    return await Promise.all(files.map(file => readFile(join(directory, file))));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
