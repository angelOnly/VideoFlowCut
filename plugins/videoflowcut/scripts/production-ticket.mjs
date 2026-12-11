import "./background-processes.mjs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { readContinuation, rememberAuthorTicketRead } from "../hooks/production-events.mjs";
import { withCodexSession } from "../hooks/codex-production-session.mjs";
import { continuationPolicy, pluginRootFromModule, resolveRepoRoot } from "./repo-root.mjs";

const turnKey = "x-codex-turn-metadata";

export async function productionReadMetadata(meta, task) {
  const turn = meta?.[turnKey];
  if (!turn?.thread_id || !turn.session_id || turn.thread_id === turn.session_id || turn.agent_path) return meta;
  if (continuationPolicy(pluginRootFromModule(import.meta.url)).authorWake !== "external") return meta;
  if (task?.workspace && task.projectId && task.runId) {
    const key = createHash("sha256").update(JSON.stringify([task.projectId, task.runId])).digest("hex");
    const host = await readContinuation(join(task.workspace, "production-dispatch", `completion-events-${key}`, "host", "status.json"))
      .catch(() => undefined);
    if (host?.sessionId === turn.session_id && host.authorWake && host.authorWake !== "external") return meta;
  }
  try {
    const agentPath = await withCodexSession(async call => {
      const { thread } = await call("thread/read", { threadId: turn.thread_id, includeTurns: false });
      const owner = thread.source?.subAgent?.thread_spawn;
      if (thread.id === turn.thread_id && thread.sessionId === turn.session_id
        && (thread.parentThreadId ?? owner?.parent_thread_id) === turn.session_id) return owner?.agent_path;
    });
    return agentPath ? { ...meta, [turnKey]: { ...turn, agent_path: agentPath } } : meta;
  } catch { return meta; }
}

export function productionResult(result) {
  if (result.isError) return;
  try { return result.structuredContent ?? JSON.parse(result.content.find(block => block.type === "text")?.text); }
  catch { return; }
}

export async function observeTicketRead(task, command, result, meta) {
  const receipt = productionResult(result);
  if (!["read", "read_trial_result"].includes(command?.action) || receipt?.ticket !== command.ticket) return result;
  const turn = meta?.[turnKey];
  if (turn?.session_id === turn?.thread_id && turn?.session_id) return result;
  let reason;
  if (!turn?.session_id || !turn.thread_id || !turn.turn_id) reason = "宿主未提供子作者回合身份";
  else if (command.action === "read") {
    try {
      await rememberAuthorTicketRead(task, command.ticket, meta, receipt.readerAgentId);
    } catch (error) { reason = error.message; }
  }
  if (!reason && receipt.receiptStatus !== "unconfirmed") return result;
  reason ??= "尚未核实本回合与领票人，或原结果仍未就绪";
  return { ...result, content: [...result.content, { type: "text", text: `已读原票，作者回合尚未关联：${reason}` }] };
}

export async function callProductionTicket(task, command, requestMeta) {
  const pluginRoot = pluginRootFromModule(import.meta.url);
  const repo = resolveRepoRoot({ pluginRoot });
  const require = createRequire(join(repo, "package.json"));
  const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
  const client = new Client({ name: "videoflowcut-ticket", version: "1.0.0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(pluginRoot, "scripts", "mcp-launcher.mjs")],
    cwd: pluginRoot, stderr: "pipe", env: { ...process.env, VIDEOCUT_WORKSPACE: task.workspace } });
  transport.stderr?.resume();
  try {
    await client.connect(transport);
    const release = productionResult(await client.callTool({ name: "read_runtime_release", arguments: {} }));
    if (!release?.aligned) throw new Error("领票入口未对齐本次安装的 Runtime");
    return await client.callTool({ name: "coordinate_production", arguments: { task, command }, _meta: requestMeta });
  } finally { await client.close(); }
}

export function readProductionTicket(task, ticket, requestMeta, options = {}) {
  return callProductionTicket(task, { ...options, action: "read", ticket }, requestMeta);
}
