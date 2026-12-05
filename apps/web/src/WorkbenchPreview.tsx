import { useEffect, useLayoutEffect, useState } from "react";
import { AbsoluteFill, Html5Video, Sequence, useBufferState, useVideoConfig } from "remotion";
import { ProjectComposition, mediaUrl, type CompositionProps } from "@videocut/remotion";
import { api, type WorkbenchPlaybackFile } from "./api";

type ReviewRange = { from: number; to: number };
type Problem = { message: string; jobId?: string };

// 同一 Player 保留范围、循环、定位和观看记录。静止时可检查源码帧，播放时由一个文件同时驱动画面和声音。
export function WorkbenchPreview({ review, playing, ...input }: CompositionProps & { review?: ReviewRange; playing: boolean }) {
  if (!review || input.revision === undefined) return <ProjectComposition {...input} />;
  return <FixedPreview key={`${input.snapshot.project.id}/${input.revision}`} input={input} revision={input.revision}
    range={review} playing={playing} />;
}

function FixedPreview({ input, revision, range, playing }: { input: CompositionProps; revision: number; range: ReviewRange; playing: boolean }) {
  const { snapshot, mediaBaseUrl } = input;
  const projectId = snapshot.project.id;
  const { from, to } = range;
  const [file, setFile] = useState<WorkbenchPlaybackFile>();
  const covers = Boolean(file && file.fromFrame <= from && file.toFrame >= to);
  const buffer = useBufferState();
  const { width } = useVideoConfig();
  const [problem, setProblem] = useState<Problem>();
  const [message, setMessage] = useState("");
  const [retry, setRetry] = useState<{ from: number; to: number; jobId?: string }>();
  const pending = playing && (!covers || !!problem);
  useLayoutEffect(() => {
    if (!pending) return;
    // 准备文件的等待时间不能推进旁白、播放头或实际观看范围。
    const pause = buffer.delayPlayback();
    return () => pause.unblock();
  }, [buffer, pending]);

  useEffect(() => {
    setProblem(undefined);
    if (!playing || covers) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    setMessage(`正在准备 R${revision} 的 F${from}–${to} 审片预览…`);
    const load = async (jobId?: string) => {
      try {
        const result = await api.workbenchPlayback(projectId, { revision, startFrame: from, endFrame: to, previewJobId: jobId }, controller.signal);
        if (controller.signal.aborted) return;
        if (result.status === "ready") { setFile(result); return; }
        if (result.status === "queued" || result.status === "running") {
          setMessage(`R${revision} · F${from}–${to} · ${result.status === "queued" ? "等待区间渲染" : "正在渲染审片预览"}，就绪后自动播放`);
          timer = setTimeout(() => void load(result.previewJobId), 700);
          return;
        }
        setProblem({ message: result.error ?? "区间预览未完成", jobId: result.previewJobId });
      } catch (error) {
        if (!controller.signal.aborted) setProblem({ message: error instanceof Error ? error.message : String(error) });
      }
    };
    void load(retry?.from === from && retry.to === to ? retry.jobId : undefined);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [projectId, revision, from, to, playing, covers, retry]);

  if (!playing) return <ProjectComposition {...input} />;
  if (covers && file && !problem) return <Sequence from={file.fromFrame} durationInFrames={file.toFrame - file.fromFrame}>
    <Html5Video key={file.sourceHash} src={mediaUrl(snapshot, mediaBaseUrl, file.relativePath) + "?v=" + file.sourceHash}
      data-workbench-playback={file.previewJobId} pauseWhenBuffering style={{ width: "100%", height: "100%", objectFit: "contain" }}
      onError={error => setProblem({ message: error.message })} />
  </Sequence>;
  return <AbsoluteFill className="review-playback-status" data-review-playback-pending="true" style={{ fontSize: Math.max(15, width / 42) }}
    data-visible-motion-error={problem?.message}>
    <span role={problem ? "alert" : "status"}>{problem?.message ?? message}</span>
    {problem && <button onClick={event => {
      event.stopPropagation();
      const jobId = problem.jobId;
      setFile(undefined); setProblem(undefined);
      if (!jobId) { setRetry({ from, to }); return; }
      void api.retryJob(jobId).then(job => setRetry({ from, to, jobId: job.id }))
        .catch(error => setProblem({ message: error.message, jobId }));
    }}>重试审片预览</button>}
  </AbsoluteFill>;
}
