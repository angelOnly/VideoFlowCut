import { useEffect, useRef, useState } from "react";
import type { ExportArtifact, ProjectSnapshot } from "@videocut/contracts";
import { mediaUrl } from "@videocut/remotion";
import { api, API_BASE } from "./api";

type FramePage = Extract<Awaited<ReturnType<typeof api.sampleWorkbenchFrames>>, { status: "ready" }>;

export function WorkbenchFrameSampler({ snapshot, revision, startFrame, endFrame, artifacts, onSeek, unitProof, stageCapture, onPage }: {
  snapshot: ProjectSnapshot; revision: number; startFrame: number; endFrame: number; artifacts: ExportArtifact[];
  onSeek: (frame: number) => void;
  stageCapture?: { ticket: string; agentId: string };
  onPage?: (page: FramePage) => void;
  unitProof?: { jobId: string; ticket: string; runId: string; revision: number };
}) {
  const [rate, setRate] = useState("2");
  const [source, setSource] = useState("");
  const [page, setPage] = useState<FramePage>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [failedJob, setFailedJob] = useState<string>();
  const pending = useRef<AbortController | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const projectId = snapshot.project.id;
  const cancel = () => { pending.current?.abort(); clearTimeout(timer.current); };
  const clear = () => { cancel(); setPage(undefined); setMessage(""); setBusy(false); setFailedJob(undefined); };
  useEffect(() => {
    setPage(undefined); setMessage(""); setBusy(false); setFailedJob(undefined);
    return cancel;
  }, [projectId, revision, startFrame, endFrame]);

  const load = async (offset = 0, jobId?: string) => {
    cancel();
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true); setMessage("正在抽取合成帧…"); setFailedJob(undefined);
    const read = async (previewJobId?: string) => {
      try {
        const result = await api.sampleWorkbenchFrames(projectId, { revision, startFrame, endFrame, sampleFps: rate === "" ? undefined : Number(rate),
          offset, previewJobId, exportArtifactId: source || undefined, unitProof, stageCapture }, controller.signal);
        if (controller.signal.aborted) return;
        if (result.status === "ready") {
          onPage?.(result);
          setPage(result); setMessage(""); setBusy(false);
        } else if (result.status === "running" || result.status === "queued") {
          setMessage(`正在生成 R${revision} 的区间预览，完成后自动取图…`);
          timer.current = setTimeout(() => void read(result.previewJobId), 900);
        } else {
          setMessage(`预览 ${result.previewJobId} · ${result.error ?? result.status}`); setBusy(false);
          if (result.status === "failed" || result.status === "cancelled") setFailedJob(result.previewJobId);
        }
      } catch (error) {
        if (!controller.signal.aborted) { setMessage(error instanceof Error ? error.message : String(error)); setBusy(false); }
      }
    };
    await read(jobId);
  };

  return <details className="workbench-review frame-sampler">
    <summary>{unitProof ? "校样批量抽帧" : "批量抽帧"} · R{revision} · F{startFrame}–{endFrame}</summary>
    <div className="workbench-review-actions">
      {!unitProof && <label>画面来源 <select value={source} onChange={event => { clear(); setSource(event.target.value); }}>
        <option value="">本版时间线合成</option>
        {artifacts.filter(item => item.revision === revision).map(item => <option key={item.id} value={item.id}>
          {item.purpose === "delivery" ? "正式成片" : "导出草稿"} · {item.fileHash.slice(0, 12)}
        </option>)}
      </select></label>}
      <label>每秒抽帧数（留空逐项目帧） <input type="number" min="0" step="any" value={rate}
        onChange={event => { clear(); setRate(event.target.value); }} /></label>
      <button disabled={busy || (rate !== "" && !(Number(rate) > 0)) || endFrame <= startFrame} onClick={() => void load()}>抽取当前范围</button>
      {failedJob && <button onClick={() => void api.retryJob(failedJob).then(job => load(0, job.id))
        .catch(error => setMessage(error.message))}>重试区间预览</button>}
    </div>
    {endFrame <= startFrame && <p>请把工作台审阅范围移到当前画面的有效区间。</p>}
    {message && <p role="status">{message}</p>}
    {page && <>
      <p>第 {page.offset + 1}–{page.offset + page.frames.length} 张，共 {page.total} 张</p>
      <div className="sampled-frame-grid">{page.frames.map(item => <figure key={item.frame}>
        <a href={mediaUrl(snapshot, API_BASE, item.relativePath)} target="_blank" rel="noreferrer">
          <img src={mediaUrl(snapshot, API_BASE, item.relativePath)} alt={`R${revision} 合成帧 F${item.frame}`} />
        </a>
        <figcaption><button onClick={() => onSeek(item.frame)}>F{item.frame} · {(item.timeMs / 1000).toFixed(3)} 秒</button></figcaption>
      </figure>)}</div>
      {page.offset > 0 && <button disabled={busy} onClick={() => void load(Math.max(0, page.offset - 12), page.previewJobId)}>上一页</button>}
      {page.nextOffset !== null && <button disabled={busy} onClick={() => void load(page.nextOffset!, page.previewJobId)}>下一页</button>}
    </>}
  </details>;
}
