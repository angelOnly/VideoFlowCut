import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { verifyProductionThread, withCodexSession } from "./codex-production-session.mjs";
import { continuationPolicy, pluginRootFromModule, resolveContinuationDataRoot } from "../scripts/repo-root.mjs";
import { bindingPath, continuationDirectory, readContinuation, readContinuationStatus, reportContinuation, withBindingLock, writeContinuation } from "./production-events.mjs";

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const event = JSON.parse(Buffer.concat(chunks).toString("utf8"));
let dataRoot;
const pluginRoot = pluginRootFromModule(import.meta.url);
const policy = continuationPolicy(pluginRoot, event.cwd);
try { dataRoot = resolveContinuationDataRoot(pluginRoot); }
catch (error) { process.stderr.write(`制作续办待恢复：${error.message}\n`); }
if (!dataRoot || !event.session_id || !event.turn_id) {
  process.stdout.write("{}\n");
  process.exit(0);
}
const directory = continuationDirectory(dataRoot);
const path = bindingPath(dataRoot, event.session_id);
const finish = value => process.stdout.write(`${JSON.stringify(value)}\n`);

if (event.hook_event_name === "PostToolUse") {
  const response = event.tool_response;
  if (event.agent_id || response?.isError) finish({});
  else {
    const text = response?.content?.find?.(item => item.type === "text")?.text;
    let result = response?.structuredContent;
    if (!result) {
      try { result = typeof text === "string" ? JSON.parse(text) : response; } catch { /* 仅接受制作工具的结构化回执。 */ }
    }
    const binding = result?.continuation ?? (event.tool_name?.endsWith("mcp__node_repl__js") ? undefined : result);
    if (binding?.projectId && binding?.runId && binding?.runtimeOrigin) {
      await mkdir(directory, { recursive: true });
      const saved = await withBindingLock(path, async previous => {
        const sameRun = previous?.runId === binding.runId && previous?.projectId === binding.projectId
          && previous?.eventDirectory === binding.eventDirectory && previous?.origin === binding.runtimeOrigin;
        const same = sameRun && (previous.authorWake ?? "external") === policy.authorWake
          && !!previous.stageSignal === !!policy.stageSignal && previous.nativeWakeReady === policy.nativeWakeReady;
        const host = isAbsolute(binding.eventDirectory ?? "")
          ? await readContinuation(join(binding.eventDirectory, "host", "status.json")) : undefined;
        const pausedTurn = host?.controlStatus === "paused" && host.sessionId === event.session_id ? host.turnId : undefined;
        const previousTurns = [...new Set([
          ...(sameRun ? previous.previousTurns ?? [] : []),
          ...(sameRun && previous.turnId !== event.turn_id ? [previous.turnId] : []),
          ...(pausedTurn ? [pausedTurn] : [])
        ])].slice(-32);
        // 已退出或已中断回合中的迟到工具回执不能抢回当前绑定。
        if (previousTurns.includes(event.turn_id)) return;
        if (sameRun && !same && (event.turn_id === previous.turnId || !binding.fullQueue)) return;
        const queueRead = binding.fullQueue && event.tool_use_id ? { turnId: event.turn_id,
          callId: event.tool_use_id, readAt: new Date().toISOString() } : same ? previous.queueRead : undefined;
        const queueReads = same ? previous.queueReads ?? [] : [];
        if (queueRead && !queueReads.some(read => read.turnId === queueRead.turnId)) queueReads.push(queueRead);
        if (same && previous.turnId === event.turn_id && host?.generation === previous.generation
          && host.turnId === event.turn_id && Date.now() - Date.parse(host.checkedAt) < 30_000
          && !binding.fullQueue && !["paused", "unavailable"].includes(host.controlStatus)
          && (!binding.taskFile || binding.taskFile === previous.taskFile)) return;
        const updated = { ...(same && previous.turnId === event.turn_id ? previous : {}),
          projectId: binding.projectId, runId: binding.runId, eventDirectory: binding.eventDirectory,
          origin: binding.runtimeOrigin, turnId: event.turn_id, sessionId: event.session_id,
          generation: same ? previous.generation : randomUUID(), previousTurns,
          interruptedAt: previous?.interruptedAt ?? (pausedTurn ? host.checkedAt : undefined),
          lastWake: same ? previous.lastWake : undefined, externalStarts: same ? previous.externalStarts : undefined,
          taskFile: binding.taskFile ?? (sameRun ? previous.taskFile : undefined),
          ...policy, cwd: event.cwd, queueRead, queueReads: queueReads.slice(-32), bindingTurnId: event.turn_id, bindingCallId: event.tool_use_id, dataRoot };
        await writeContinuation(path, updated);
        return updated;
      });
      if (!saved) finish({});
      else if (saved.authorWake !== "external") {
        await withBindingLock(path, current => {
          if (current?.generation === saved.generation && current.turnId === saved.turnId)
            return reportContinuation(current, "associated", { observer: "command_hook", dataRoot });
        });
        finish({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: saved.authorWake === "native"
          ? "已关联原 Run。请查全量队列并按 hostWait 和本票的阶段提醒设置接办。"
          : "已关联原 Run。当前续办策略待核，请在本回合有界等待并复查。" } });
      } else {
        let idleError;
        const idleResume = binding.eventDirectory && await withCodexSession(async call => {
          await verifyProductionThread(call, saved);
          return true;
        }).catch(error => { idleError = error; return false; });
        await withBindingLock(path, current => {
          if (current?.generation === saved.generation && current.turnId === saved.turnId)
            return reportContinuation(current, idleResume ? "verified" : "unavailable", {
              observer: "command_hook", dataRoot, ...(!idleResume ? { reasonCode: idleError?.reasonCode ?? "control_unavailable",
                controlStage: idleError?.stage ?? "thread/read" } : {})
            });
        });
        finish({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: idleResume
          ? "当前回合的完整成片续办检查已启用。已识别原制作聊天。"
          : `已保存制作绑定，连接原聊天失败${idleError ? `（${idleError.message}）` : ""}。请在当前回合继续办理原票。` } });
      }
    } else {
      finish({});
    }
  }
} else if (event.hook_event_name === "Interrupt") {
  if (!event.agent_id) {
    await mkdir(directory, { recursive: true });
    await withBindingLock(path, async binding => {
      if (binding?.turnId !== event.turn_id) return;
      await reportContinuation(binding, "paused");
      await mkdir(join(directory, binding.generation), { recursive: true });
      await writeContinuation(join(directory, binding.generation, "interrupted.json"), {
        sessionId: binding.sessionId, turnId: binding.turnId, interruptedAt: new Date().toISOString()
      });
      await rm(path, { force: true });
    });
  }
  finish({});
} else if (event.hook_event_name === "Stop") {
  const binding = await readContinuation(path);
  if (!binding || binding.turnId !== event.turn_id) finish({});
  else {
    try {
      const native = binding.authorWake === "native" && policy.authorWake === "native";
      const status = await readContinuationStatus(binding, 8000, native ? "continuation" : undefined);
      if (native && (status.projectId !== binding.projectId || status.runId !== binding.runId
        || status.ownerSessionId && status.ownerSessionId !== binding.sessionId)) throw new Error("原 Run 或制作宿主已变化");
      const current = await readContinuation(path);
      if (current?.generation !== binding.generation || current.turnId !== binding.turnId) finish({});
      else if (["completed", "abandoned"].includes(status.runState ?? status.progress?.state)) {
        await withBindingLock(path, async current => {
          if (current?.generation === binding.generation && current.turnId === binding.turnId) await rm(path, { force: true });
        });
        finish({});
      } else if (native && binding.nativeWakeReady && policy.nativeWakeReady && !!binding.stageSignal === !!policy.stageSignal && status.hostWait === "native_authors"
        && status.ownerSessionId === binding.sessionId && binding.queueRead?.turnId === binding.turnId) {
        await withBindingLock(path, latest => {
          if (latest?.generation === binding.generation && latest.turnId === binding.turnId)
            return reportContinuation(latest, "waiting_for_authors", { observer: "command_hook", dataRoot });
        });
        finish({});
      } else if (native || ["actionable", "waiting"].includes(status.progress?.state)) {
        // 同一回合多次尝试结束却没有任何状态变化时，最后一次要求解释原因，避免无限续办。
        const signature = JSON.stringify({ revision: status.revision, progress: status.progress,
          hostWait: status.hostWait, pending: status.pending });
        const unchangedStops = event.stop_hook_active && signature === binding.lastProgress ? (binding.unchangedStops ?? 0) + 1 : 0;
        if (binding.stalled && signature === binding.lastProgress) {
          finish({});
        } else if (unchangedStops >= 2) {
          await withBindingLock(path, async current => {
            if (current?.generation === binding.generation && current.turnId === binding.turnId)
              await writeContinuation(path, { ...current, lastProgress: signature, unchangedStops, stalled: true });
          });
          finish({ systemMessage: "完整成片尚未完成，连续续办未改变制作状态。请核对原 Run 的实际等待或阻塞后继续。" });
        } else {
          await withBindingLock(path, async current => {
            if (current?.generation === binding.generation && current.turnId === binding.turnId)
              await writeContinuation(path, { ...current, lastProgress: signature, unchangedStops, stalled: false });
          });
          if (unchangedStops === 1) {
            finish({ decision: "block", reason: `制作状态连续未变化。请核对原项目 ${binding.projectId} 的任务 ${binding.runId}，继续可执行工作或跟踪必要 Job；确实无法推进时说明未完成范围和具体原因。` });
          } else if (native) {
            finish({ decision: "block", reason: `请查原制作 Run ${binding.runId} 的全量队列（${status.hostWait ?? "待核"}），先办理待办，再按作者和 Job 的实际状态有界等待。` });
          } else if (status.progress.state === "actionable") {
            const actions = status.progress.actionable.slice(0, 8);
            finish({ decision: "block", reason: `完整成片尚未完成。请继续原项目 ${binding.projectId} 的制作任务 ${binding.runId}，先核对原票和作者回件，办理 reconcile，交主导演决定并签发后续委托，核对这些待办：${JSON.stringify(actions)}。` });
          } else {
            finish({ decision: "block", reason: `完整成片仍在等待原任务：${JSON.stringify(status.progress.waiting)}。请跟踪原 Job，继续其他可执行工作，回件后接回并推进正式制作。` });
          }
        }
      } else if (!status.progress) {
        finish({ decision: "block", reason: "当前 Runtime 没有返回制作续办状态，请核对版本并按实际情况继续或报告阻塞。" });
      } else if (!event.stop_hook_active) {
        finish({ decision: "block", reason: `完整成片仍未完成。请核对当前阻塞并继续可执行工作；确实无法推进时说明具体原因：${JSON.stringify(status.progress.blocked)}。` });
      } else finish({});
    } catch (error) {
      const message = `未能读取完整制作状态，请诊断 Runtime 并续接原任务；无法恢复时说明具体阻塞：${error instanceof Error ? error.message : String(error)}`;
      finish(event.stop_hook_active ? { systemMessage: message } : { decision: "block", reason: message });
    }
  }
} else finish({});
