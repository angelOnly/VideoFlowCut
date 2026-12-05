import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useBufferState } from "remotion";
import type { MotionWork } from "@videocut/contracts";

const seekTimeoutMessage = "目标画面未按时就绪，请查看素材解码与作品诊断。";

/** 父合成只提供根帧；请求序号对应真实完成帧，慢帧不排成无限积压。 */
export function MotionSourceLayer({ work, projectId, revision, mediaBaseUrl, frame, projectFps, playbackControl, visible = true }: {
  work: MotionWork; projectId: string; revision: number; mediaBaseUrl: string; frame: number; projectFps: number; playbackControl?: { playing: boolean }; visible?: boolean;
}) {
  const iframe = useRef<HTMLIFrameElement>(null);
  const buffer = useBufferState();
  const desired = useRef(frame), sequence = useRef(0);
  const active = useRef<{ sequence: number; frame: number } | undefined>(undefined);
  const retried = useRef<number | undefined>(undefined);
  const stopped = useRef<{ frame: number; terminal: boolean } | undefined>(undefined);
  const drawn = useRef<number | undefined>(undefined);
  const previousPlaying = useRef(false);
  const playing = useRef(false);
  const ready = useRef(false), handle = useRef<ReturnType<typeof buffer.delayPlayback> | undefined>(undefined);
  const [displayed, setDisplayed] = useState<number>();
  const [failure, setFailure] = useState<string>();
  const requestTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const send = useRef<() => void>(() => undefined);
  const retry = useRef<(frame: number, error: string) => void>(() => undefined);
  if (desired.current !== frame) retried.current = undefined;
  desired.current = frame;
  playing.current = Boolean(playbackControl?.playing);
  retry.current = (target, error) => {
    if (target !== desired.current) { send.current(); return; }
    if (retried.current !== target) {
      retried.current = target;
      send.current();
      return;
    }
    stopped.current = { frame: target, terminal: false };
    setFailure(error);
  };
  send.current = () => {
    const target = desired.current;
    if (!ready.current || active.current || stopped.current?.terminal || stopped.current?.frame === target || drawn.current === target) return;
    if (stopped.current) { stopped.current = undefined; setFailure(undefined); }
    const request = { sequence: ++sequence.current, frame: target };
    active.current = request;
    requestTimer.current = setTimeout(() => {
      if (active.current !== request) return;
      active.current = undefined;
      retry.current(target, seekTimeoutMessage);
    }, 15_000);
    iframe.current?.contentWindow?.postMessage({ type: "vfc-motion-seek", workId: work.id, ...request }, "*");
  };
  useLayoutEffect(() => {
    const resumed = playing.current && !previousPlaying.current;
    previousPlaying.current = playing.current;
    if (resumed && stopped.current && !stopped.current.terminal) {
      stopped.current = undefined;
      retried.current = undefined;
      setFailure(undefined);
    }
    if (!visible || failure) {
      // 隐藏的预备作品和已失败作品都不能让整条合成一直等待。
      handle.current?.unblock(); handle.current = undefined;
      send.current();
      return;
    }
    // 暂停定位等待准确帧；连续播放只在未就绪或落后一帧以上时统一缓冲。
    if (drawn.current !== frame && (!playing.current || !ready.current || drawn.current === undefined || Math.abs(frame - drawn.current) > Math.ceil(work.fps / projectFps))) handle.current ??= buffer.delayPlayback();
    send.current();
  }, [frame, buffer, playbackControl, playbackControl?.playing, projectFps, work.fps, visible, failure]);
  useEffect(() => {
    const listener = (event: MessageEvent) => {
      const message = event.data;
      if (event.source !== iframe.current?.contentWindow || message?.workId !== work.id) return;
      if (message.type === "vfc-motion-ready" && !stopped.current?.terminal) {
        ready.current = true;
        setFailure(undefined);
        send.current();
      }
      if (message.type === "vfc-motion-error") {
        if (message.sequence !== undefined && (message.sequence !== active.current?.sequence || message.frame !== active.current?.frame)) return;
        clearTimeout(requestTimer.current);
        active.current = undefined;
        const error = String(message.error);
        if (message.sequence !== undefined && message.retryable === true) { retry.current(message.frame, error); return; }
        stopped.current = { frame: desired.current, terminal: true };
        setFailure(error);
        return;
      }
      if (message.type !== "vfc-motion-frame" || !active.current || message.sequence !== active.current.sequence || message.frame !== active.current.frame) return;
      clearTimeout(requestTimer.current);
      active.current = undefined;
      drawn.current = message.frame;
      // 连续播放保留已绘制帧的进度，暂停拖动只确认最后一个目标。
      if (message.frame === desired.current || playing.current) setDisplayed(message.frame);
      if (message.frame !== desired.current) { send.current(); return; }
      handle.current?.unblock(); handle.current = undefined;
    };
    window.addEventListener("message", listener);
    const timeout = window.setTimeout(() => { if (!ready.current) setFailure("作品初始化未完成，请查看固定资源和运行时状态。"); }, 30_000);
    return () => { clearTimeout(timeout); clearTimeout(requestTimer.current); window.removeEventListener("message", listener); handle.current?.unblock(); };
  }, [work.id, work.definitionHash]);
  const url = `${mediaBaseUrl.replace(/\/$/u, "")}/motion-work/${encodeURIComponent(projectId)}/${encodeURIComponent(work.id)}/${revision}/${work.definitionHash}/document`;
  // 预备层不能使用 display:none：隐藏 iframe 的绘制回调会被浏览器暂停，导致预取帧超时。
  return <div data-motion-work={work.id} data-requested-frame={frame} data-displayed-frame={displayed} data-motion-error={failure} data-visible-motion-error={visible ? failure : undefined} style={{ position: "absolute", inset: 0, overflow: "hidden", visibility: visible ? undefined : "hidden" }}>
    <iframe ref={iframe} title={work.name} src={url} sandbox="allow-scripts" style={{ width: work.width, height: work.height, border: 0, background: "transparent", pointerEvents: "none" }} />
    {failure && <div role="alert" style={{ position: "absolute", inset: 0, background: "#200e19", color: "white", padding: 32 }}>{failure}</div>}
  </div>;
}
