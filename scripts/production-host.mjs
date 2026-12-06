import "../plugins/videoflowcut/scripts/background-processes.mjs";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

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

export function startProduction(taskFile) {
  const { request, stdout, stderr, finished, cancel } = startProgram(["scripts/run-explainer-production.ts", resolve(taskFile)]);
  const next = () => request({ action: "next" });
  async function waitForWork({ timeoutMs = 30_000, signal } = {}) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 60_000) throw new Error("制作等待须在 0–60000 毫秒内");
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      signal?.throwIfAborted();
      const state = await next();
      if (state.status !== "waiting" || state.outstanding.length) return state;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return state;
      // 只有工程 Job 在办时由脚本有界等候，作者状态仍由原生协作工具接收。
      await delay(Math.min(5000, remaining), undefined, { signal });
    }
  }
  return { next, waitForWork,
    sent: (ticket, agentId) => request({ action: "sent", ticket, agentId }),
    progressSent: (progressId, agentId) => request({ action: "progress_sent", progressId, agentId }),
    onAgentCompleted: (ticket, agentId, eventId, finalMessageReceived = false) =>
      request({ action: "agent_completed", ticket, agentId, eventId, finalMessageReceived }),
    unavailable: (ticket, reason) => request({ action: "unavailable", ticket, reason }),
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
