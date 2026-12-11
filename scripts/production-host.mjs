import "../plugins/videoflowcut/scripts/background-processes.mjs";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { observeTicketRead, productionReadMetadata } from "../plugins/videoflowcut/scripts/production-ticket.mjs";

const repository = fileURLToPath(new URL("../", import.meta.url));

function startProgram(args) {
  const child = spawn("node", ["--import", "tsx", ...args], {
    cwd: repository, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  let sequence = 0;
  const pending = new Map();
  const fail = error => { for (const request of pending.values()) request.reject(error); pending.clear(); };
  child.on("message", ({ id, state, error }) => {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    if (error) request.reject(new Error(error));
    else request.resolve(state);
  });
  child.once("error", fail);
  let errorOutput = "";
  child.stderr.on("data", data => { errorOutput = (errorOutput + data.toString()).slice(-4000); });
  child.once("exit", code => fail(new Error(`制作程序已退出 (${code})。${errorOutput}`)));
  const finished = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  // 启动错误也会通过当前请求返回；宿主可能要到最后才读取 finished。
  void finished.catch(() => {});
  function request(command) {
    if (!child.connected) return Promise.reject(new Error("制作驱动已退出"));
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.send({ id, command }, error => {
        if (error) { pending.delete(id); reject(error); }
      });
    });
  }
  const cancel = () => {
    if (child.connected) child.send({ action: "cancel" }, () => undefined);
  };
  const close = async () => {
    try { if (child.connected) await request({ method: "close" }); }
    finally { await finished; }
  };
  return { request, stdout: child.stdout, stderr: child.stderr, finished, cancel, close };
}

export function startProduction(taskFile, { notifyCompletion } = {}) {
  const taskPath = resolve(taskFile);
  const { request, stdout, stderr, finished, cancel } = startProgram(["scripts/run-explainer-production.ts", taskPath]);
  const readState = async command => {
    const state = await request(command);
    if (state.continuation) state.continuation = { ...state.continuation, taskFile: taskPath };
    return state;
  };
  let tail = Promise.resolve();
  function advance(command) {
    // 通知成功后逐条确认。连接或通知失败时，原票仍保留待通知事件。
    const work = tail.then(async () => {
      let state = await readState(command);
      if (!notifyCompletion) return state;
      const notificationFailures = [];
      for (const event of state.completionNotifications ?? []) {
        try { await notifyCompletion(event); }
        catch (error) {
          notificationFailures.push({ ticket: event.ticket, eventId: event.eventId, reason: String(error) });
          continue;
        }
        if (state.status === "awaiting_host" || state.status === "waiting") {
          state = await readState({ action: "completion_notified", ticket: event.ticket, eventId: event.eventId,
            finalMessageReceived: event.finalMessageReceived });
        }
      }
      return notificationFailures.length ? { ...state, notificationFailures } : state;
    });
    tail = work.catch(() => {});
    return work;
  }
  const next = ({ fresh = false } = {}) => advance({ action: "next", fresh });
  async function waitForWork({ timeoutMs = 30_000, signal } = {}) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 60_000) throw new Error("制作等待须在 0–60000 毫秒内");
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      signal?.throwIfAborted();
      const state = await next();
      if (state.status !== "waiting" || state.outstanding.length || state.completionNotifications.length
        || !state.waiting.some(job => ["queued", "running", "pending"].includes(job.status))) return state;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return state;
      // 只有工程 Job 在办时由脚本有界等候，作者状态仍由原生协作工具接收。
      await delay(Math.min(5000, remaining), undefined, { signal });
    }
  }
  return { next, waitForWork,
    sent: (ticket, agentId, attemptId) => advance({ action: "sent", ticket, agentId, attemptId }),
    claimDispatch: (ticket, attemptId, requestMeta, replacesGeneration) =>
      request({ action: "claim_dispatch", ticket, attemptId, replacesGeneration, requestMeta }).then(state => state.receipt),
    dispatchResult: (ticket, attemptId, outcome, requestMeta, reason) =>
      advance({ action: "dispatch_result", ticket, attemptId, outcome, requestMeta, reason }),
    readbackReminded: (ticket, key, agentId) => advance({ action: "readback_reminded", ticket, key, agentId }),
    progressSent: (progressId, agentId) => advance({ action: "progress_sent", progressId, agentId }),
    onAgentCompleted: (ticket, agentId, eventId, finalMessageReceived = false, failureReason) =>
      advance({ action: "agent_completed", ticket, agentId, eventId, finalMessageReceived, failureReason }),
    completionNotified: ({ ticket, eventId, finalMessageReceived }) =>
      advance({ action: "completion_notified", ticket, eventId, finalMessageReceived }),
    unavailable: (ticket, reason) => advance({ action: "unavailable", ticket, reason }),
    stdout, stderr, finished, cancel };
}

/** 子代理在 Node REPL 内保留原始 MCP 图像和文本，SDK 及 stdio 连接在后台 Node 中运行。 */
export async function withSourceMcp(task, work) {
  const peer = startProgram(["scripts/production-source-mcp.ts", resolve(task.workspace), ...(task.runtimeOrigin ? [task.runtimeOrigin] : [])]);
  try {
    return await work({ listTools: params => peer.request({ method: "tools/list", params }),
      callTool: params => peer.request({ method: "tools/call", params }) });
  } finally {
    await peer.close();
  }
}

/** 以实际读票回执关联作者回合，供原生结束事件精确找到本票。 */
export async function readProductionTicket(task, ticket, requestMeta, options = {}) {
  return callProductionTicket(task, { ...options, action: "read", ticket }, requestMeta);
}

export async function callProductionTicket(task, command, requestMeta) {
  return withSourceMcp(task, async client => {
    const meta = await productionReadMetadata(requestMeta, task);
    const result = await client.callTool({ name: "coordinate_production",
      arguments: { task, command }, _meta: meta });
    return observeTicketRead(task, command, result, meta);
  });
}
