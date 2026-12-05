import { spawn } from "node:child_process";
import { validateOutputFrameRate } from "@videocut/speech";
import { z } from "zod";

const anchor = z.object({ sourceMs: z.number(), projectFrame: z.number() });
export const comparisonInputSchema = z.object({
  reference: z.string(), trial: z.string(), output: z.string(), fps: z.number(),
  anchors: z.array(anchor), still: anchor
});

export async function renderReferenceComparison(input: z.infer<typeof comparisonInputSchema>) {
  const { anchors, still, fps } = input;
  const first = anchors?.[0];
  const last = anchors?.at(-1);
  const valid = (point: z.infer<typeof anchor>) => Number.isFinite(point.sourceMs) && point.sourceMs >= 0
    && Number.isInteger(point.projectFrame) && point.projectFrame >= 0;
  if (!input.reference || !input.trial || !input.output || !Number.isFinite(fps) || fps <= 0 || !first || !last
    || anchors.length < 2 || anchors.some((point, index) => !valid(point) || index > 0
      && (point.sourceMs <= anchors[index - 1]!.sourceMs || point.projectFrame <= anchors[index - 1]!.projectFrame))
    || !still || !valid(still) || still.sourceMs < first.sourceMs || still.sourceMs >= last.sourceMs
    || still.projectFrame < first.projectFrame || still.projectFrame >= last.projectFrame) {
    throw new Error("检查原片、本片、帧率和递增的连续对照锚点");
  }

  const frameSeconds = (frame: number) => (frame - first.projectFrame) / fps;
  const fit = "scale=960:540:force_original_aspect_ratio=decrease,pad=960:540:(ow-iw)/2:(oh-ih)/2,setsar=1";
  const half = (source: number, start: number, duration: number, speed: number, label: string) =>
    `[${source}:v]trim=start=${start},setpts=(PTS-STARTPTS)*${speed},fps=${fps},${fit},`
    + `tpad=stop_mode=clone:stop_duration=${1 / fps},trim=duration=${duration},setpts=PTS-STARTPTS[${label}]`;
  const stillFrames = Math.ceil(fps * 2);
  const stillEnd = stillFrames * 1000 / fps;
  const stillHalf = (source: number, start: number, label: string) =>
    `[${source}:v]trim=start=${start},setpts=PTS-STARTPTS,trim=end_frame=1,${fit},`
    + `tpad=stop_mode=clone:stop_duration=${stillEnd / 1000},fps=${fps},trim=end_frame=${stillFrames}[${label}]`;
  const graph = [
    stillHalf(0, still.sourceMs / 1000, "as"),
    stillHalf(1, frameSeconds(still.projectFrame), "bs"),
    "[as][bs]hstack[still]"
  ];
  for (const [index, start] of anchors.slice(0, -1).entries()) {
    const end = anchors[index + 1]!;
    const duration = frameSeconds(end.projectFrame) - frameSeconds(start.projectFrame);
    graph.push(half(0, start.sourceMs / 1000, duration, duration * 1000 / (end.sourceMs - start.sourceMs), `a${index}`),
      half(1, frameSeconds(start.projectFrame), duration, 1, `b${index}`), `[a${index}][b${index}]hstack[p${index}]`);
  }
  graph.push(`[still]${anchors.slice(1).map((_, index) => `[p${index}]`).join("")}concat=n=${anchors.length}:v=1:a=0[v]`);
  const child = spawn(process.env.VFC_FFMPEG ?? "ffmpeg", [
    "-nostdin", "-n", "-v", "error", "-i", input.reference, "-i", input.trial, "-filter_complex", graph.join(";"),
    "-map", "[v]", "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", input.output
  ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-4000); });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve() : reject(new Error(`对照渲染失败（${code}） ${diagnostics}`)));
  });
  const measured = await validateOutputFrameRate(input.output, fps, stillFrames + last.projectFrame - first.projectFrame);
  return { ...measured, comparisonPath: input.output, stillRange: { startMs: 0, endMs: stillEnd },
    timeMapping: anchors.map(point => ({ ...point, fileMs: stillEnd + frameSeconds(point.projectFrame) * 1000 })) };
}
