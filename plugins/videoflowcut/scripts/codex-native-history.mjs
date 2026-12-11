import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

export async function readCodexRollout(path, threadId) {
  if (!basename(path).endsWith(`-${threadId}.jsonl`)) return [];
  const text = await readFile(path, "utf8");
  const rows = text.split(/\r?\n/u).flatMap(line => {
    // 桌面可能正在追加最后一条记录，稍后按原票重读。
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  return rows[0]?.type === "session_meta" && rows[0].payload?.id === threadId ? rows : [];
}

async function readNativeHistory(threadId, at) {
  if (!/^[a-f0-9-]{36}$/u.test(threadId)) return [];
  const codexHome = process.env.CODEX_HOME || join(homedir(), ".codex");
  const time = Date.parse(at);
  if (!Number.isFinite(time)) return [];
  const creation = threadId[14] === "7" ? Number.parseInt(threadId.slice(0, 13).replace("-", ""), 16) : time;
  const dates = [-1, 0, 1].map(offset => new Date(creation + offset * 86_400_000).toISOString().slice(0, 10).split("-"));
  const folders = [...dates.map(date => join(codexHome, "sessions", ...date)), join(codexHome, "archived_sessions")];
  const paths = await Promise.all(folders.map(async folder => {
    const names = await readdir(folder).catch(() => []);
    const name = names.find(file => file.endsWith(`-${threadId}.jsonl`));
    return name && join(folder, name);
  }));
  const path = paths.find(Boolean);
  return path ? readCodexRollout(path, threadId).catch(() => []) : [];
}

export async function nativeDispatchIdentity({ sessionId, turnId, at, ticket, taskName, agentId }) {
  if (!turnId || agentId !== `/root/${taskName}`) return;
  const rows = await readNativeHistory(sessionId, at);
  const calls = new Set(rows.flatMap(({ payload }) => {
    if (payload?.type !== "function_call" || payload.name !== "spawn_agent" || payload.namespace !== "collaboration"
      || payload.internal_chat_message_metadata_passthrough?.turn_id !== turnId) return [];
    try {
      const args = JSON.parse(payload.arguments);
      if (args.task_name === taskName && args.message?.startsWith(`制作票 ${ticket}。`)) return [payload.call_id];
    } catch { /* 跳过未写完的工具输入。 */ }
    return [];
  }));
  const starts = rows.flatMap(({ payload }) => {
    const item = payload?.item;
    return payload?.type === "item_completed" && payload.thread_id === sessionId && payload.turn_id === turnId
      && item?.type === "SubAgentActivity" && item.kind === "started" && calls.has(item.id) && item.agent_path === agentId
      ? [{ sessionId, childId: item.agent_thread_id, agentId, callId: item.id }] : [];
  });
  if (starts.length === 1 && starts[0].childId) return starts[0];
}

export async function nativeFinalReachedRoot({ sessionId, childId, turnId, at }) {
  const [root, child] = await Promise.all([readNativeHistory(sessionId, at), readNativeHistory(childId, at)]);
  const meta = child[0]?.payload;
  if (meta?.session_id !== sessionId || meta.parent_thread_id !== sessionId || !meta.agent_path) return;
  const done = child.find(row => row.type === "event_msg" && row.payload?.type === "task_complete" && row.payload.turn_id === turnId);
  const body = done?.payload?.last_agent_message;
  if (!body) return;
  const matched = root.find(row => row.type === "response_item" && row.payload?.type === "agent_message"
    && row.payload.author === meta.agent_path && row.payload.recipient === "/root" && row.metadata?.client_authored === false
    && Date.parse(row.timestamp) >= Date.parse(done.timestamp) && row.payload.content?.some(item => item.type === "input_text"
      && item.text?.startsWith("Message Type: FINAL_ANSWER\n") && item.text.endsWith(`Payload:\n${body}`)));
  return matched?.timestamp;
}
