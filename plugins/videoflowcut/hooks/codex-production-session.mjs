import "../scripts/background-processes.mjs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pluginRootFromModule, readRepoPointer, resolveRepoRoot } from "../scripts/repo-root.mjs";

function controlConfiguration() {
  const configured = readRepoPointer(pluginRootFromModule(import.meta.url))?.continuationControl;
  const url = process.env.VIDEOFLOWCUT_CODEX_CONTROL_URL || process.env.CODEX_APP_SERVER_WS_URL;
  const tokenFile = process.env.VIDEOFLOWCUT_CODEX_CONTROL_TOKEN_FILE;
  if (configured && ((url && url !== configured.url) || (tokenFile && tokenFile !== configured.tokenFile)))
    throw controlError("connect", new Error("Codex 宿主控制配置与安装指针不一致"));
  return configured ?? { url, tokenFile };
}

export function codexControlMode() {
  return controlConfiguration().url ? "websocket" : "proxy";
}

function controlError(stage, error) {
  const failure = new Error(`${stage}：${error.message}`, { cause: error });
  failure.stage = stage;
  failure.reasonCode = /10061|ECONNREFUSED|被拒绝/u.test(error.message) ? "connection_refused"
    : /超时|Timeout/iu.test(error.message) ? "timeout" : "control_unavailable";
  return failure;
}

// 部署清单诊断可以直读同版程序；读写实际聊天须使用桌面控制连接。
export function withCodexHookInventory(cli, cwd, work) {
  return withStdioSession([cli, ["app-server", "--listen", "stdio://"]], work, { cwd, timeoutMs: 12000 });
}

export async function withCodexSession(work) {
  const { url: endpoint, tokenFile } = controlConfiguration();
  if (endpoint) {
    try { return await withSharedSession(endpoint, tokenFile, work); }
    catch (error) { throw error.stage ? error : controlError("connect", error); }
  }
  const processArgs = process.platform === "win32"
    ? [process.env.ComSpec ?? "cmd.exe", ["/d", "/c", "codex app-server proxy"]]
    : ["codex", ["app-server", "proxy"]];
  return withStdioSession(processArgs, work);
}

async function withStdioSession(processArgs, work, { cwd, timeoutMs = 3000 } = {}) {
  const child = spawn(...processArgs, { cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: child.stdout });
  let proxyFailure;
  let sequence = 0;
  let pending;
  let closed;
  const fail = error => { closed = error; pending?.reject(error); };
  child.once("error", fail);
  child.once("close", () => fail(new Error(proxyFailure === "10061" ? "Codex 宿主控制连接被拒绝（10061）" : "Codex 宿主控制连接已退出")));
  child.stdin.on("error", fail);
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => { if (chunk.includes("10061")) proxyFailure = "10061"; });
  lines.on("line", line => {
    let response;
    try { response = JSON.parse(line); } catch { return; }
    if (!pending || response.id !== pending.id) return;
    if (response.error) pending.reject(new Error(response.error.message));
    else pending.resolve(response.result);
  });
  function call(method, params) {
    if (closed) return Promise.reject(controlError(method, closed));
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      pending = { id, resolve, reject: error => reject(controlError(method, error)) };
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }
  const timeout = setTimeout(() => fail(new Error("Codex 宿主控制连接超时")), timeoutMs);
  try {
    await call("initialize", { clientInfo: { name: "videoflowcut-production", version: "1.0.0" }, capabilities: { experimentalApi: true } });
    child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
    return await work(call);
  } finally {
    clearTimeout(timeout);
    lines.close();
    child.stdin.end();
    child.kill();
  }
}

async function withSharedSession(endpoint, tokenPath, work) {
  const url = new URL(endpoint);
  if (url.protocol !== "ws:" || !["127.0.0.1", "[::1]"].includes(url.hostname))
    throw new Error("Codex 控制端点须使用本机 WebSocket");
  const token = tokenPath && (await readFile(tokenPath, "utf8")).trim();
  if (!token) throw new Error("Codex 本机控制端点缺少认证配置");
  const repo = resolveRepoRoot({ pluginRoot: pluginRootFromModule(import.meta.url) });
  const { WebSocket } = createRequire(join(repo, "package.json"))("ws");
  const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
  const now = AbortSignal.timeout(5000);
  let pending;
  let failure;
  let sequence = 0;
  const fail = error => {
    failure ??= error instanceof Error ? error : new Error(now.aborted ? "Codex 本机控制连接超时" : "Codex 本机控制连接已断开");
    pending?.reject(controlError(pending.method, failure));
  };
  try {
    await new Promise((resolve, reject) => {
      pending = { method: "connect", reject };
      socket.once("open", resolve);
      socket.on("error", fail);
      socket.once("close", fail);
      now.addEventListener("abort", fail);
    });
    socket.on("message", data => {
      let response;
      try { response = JSON.parse(data.toString()); } catch { return; }
      if (!pending || response.id !== pending.id) return;
      if (response.error) pending.reject(controlError(pending.method, new Error(response.error.message)));
      else pending.resolve(response.result);
    });
    function call(method, params) {
      if (failure) return Promise.reject(controlError(method, failure));
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        pending = { id, method, resolve, reject };
        socket.send(JSON.stringify({ id, method, params }));
      });
    }
    await call("initialize", { clientInfo: { name: "videoflowcut-production", version: "1.0.0" }, capabilities: { experimentalApi: true } });
    socket.send(JSON.stringify({ method: "initialized" }));
    return await work(call);
  } finally {
    now.removeEventListener("abort", fail);
    socket.terminate();
  }
}

export async function readProductionThread(call, threadId) {
  const { thread } = await call("thread/read", { threadId, includeTurns: true });
  if (thread?.id !== threadId) throw controlError("thread/read", new Error("Codex 控制连接返回了其他聊天"));
  return thread;
}

export async function verifyProductionThread(call, binding) {
  return verifyBindingInThread(await readProductionThread(call, binding.sessionId), binding);
}

function verifyBindingInThread(thread, binding) {
  if (thread.status?.type === "notLoaded")
    throw controlError("thread/read", new Error("只读到聊天历史，实际桌面未加载此聊天"));
  const bound = thread.turns?.find(turn => turn.id === (binding.bindingTurnId ?? binding.turnId));
  if (!bound) throw controlError("thread/read", new Error("实际桌面缺少本次制作回合"));
  if (binding.bindingTurnId) {
    const item = bound.items?.find(item => {
      if (item.type !== "mcpToolCall" || !["coordinate_production", "enable_production_continuation", "js"].includes(item.tool)) return false;
      if (binding.bindingCallId && item.id !== binding.bindingCallId) return false;
      const evidence = JSON.stringify([item.arguments, item.result]);
      return [binding.projectId, binding.runId].every(id => evidence.includes(id));
    });
    if (!item)
      throw controlError("thread/read", new Error("实际桌面未读回本次制作调用"));
  }
  return thread;
}

export function acceptedProductionTurn(thread, eventId) {
  return eventId && thread.turns?.find(turn => turn.items?.some(item => item.type === "userMessage" && item.clientId === eventId));
}

export async function wakeProductionSession(call, binding, threadId, eventId, beforeStart, subjects = []) {
  const current = await readProductionThread(call, threadId);
  const previous = acceptedProductionTurn(current, eventId);
  if (previous && current.status.type !== "notLoaded") return { status: "accepted", turnId: previous.id };
  const thread = verifyBindingInThread(current, binding);
  if (thread.status.type === "active") return { status: "active" };
  const turns = thread.turns ?? [];
  const latest = turns.at(-1);
  if ((latest && latest.id !== binding.turnId) || latest?.status === "interrupted") return { status: "superseded" };
  const failed = thread.status.type === "systemError" && latest?.id === binding.turnId && latest.status === "failed";
  if (turns.some(turn => turn.status === "inProgress") || (!failed && thread.status.type !== "idle"))
    return { status: "unavailable" };
  if (!await beforeStart()) return { status: "cancelled" };
  const entry = binding.taskFile
    ? `使用原任务文件 ${JSON.stringify(binding.taskFile)} 读取 run.next()。`
    : "使用原聊天已有的任务输入执行 coordinate_production(next)，核对返回的项目和 Run。";
  const text = `VideoFlowCut 收到待接回事项。请在原项目 ${binding.projectId}、原 Run ${binding.runId} ${entry}本次涉及 ${subjects.join("、") || "原队列"}。核对原回件、已登记结果和剩余事项，把需要取舍的内容交原导演。`;
  const { turn } = await call("turn/start", { threadId, clientUserMessageId: eventId, input: [{ type: "text", text, text_elements: [] }] });
  return { status: "accepted", turnId: turn.id };
}
