import "../../plugins/videoflowcut/scripts/background-processes.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { nativeDispatchIdentity, nativeFinalReachedRoot } from "../../plugins/videoflowcut/scripts/codex-native-history.mjs";

const [cli, scenario = "resident"] = process.argv.slice(2);
assert.ok(isAbsolute(cli ?? "") && ["resident", "unloaded"].includes(scenario), "传入桌面内核的绝对路径及 resident 或 unloaded");
const root = await mkdtemp(join(tmpdir(), "vfc-native-wake-"));
const counts = new Map();
const frames = [];
const responses = [];
const requests = new Map();
const turns = [];
const releases = [Promise.withResolvers(), Promise.withResolvers()];
let threadId;
let externalStarts = 0;

const model = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const input = JSON.parse(Buffer.concat(chunks).toString());
  const incoming = (input.input ?? []).filter(item => item.type === "agent_message");
  const recipient = incoming.at(-1)?.recipient;
  const role = recipient === "/root/author_a" ? 0 : recipient === "/root/author_b" ? 1 : "root";
  const sequence = (counts.get(role) ?? 0) + 1;
  counts.set(role, sequence);
  const id = `${role}-${sequence}`;
  const collab = input.tools?.find(tool => tool.name === "collaboration")?.tools?.map(tool => tool.name) ?? [];
  let item;
  if (role === "root" && sequence <= 2) {
    const taskName = sequence === 1 ? "author_a" : "author_b";
    item = { type: "function_call", namespace: "collaboration", name: "spawn_agent", id: `fc-${id}`, call_id: `call-${id}`,
      arguments: JSON.stringify({ task_name: taskName, message: `制作票 ${taskName}。完成隔离测试。` }), status: "completed" };
  } else {
    if (role !== "root") await releases[role].promise;
    item = { type: "message", role: "assistant", id: `msg-${id}`, status: "completed",
      content: [{ type: "output_text", text: `隔离回报 ${id}`, annotations: [] }] };
  }
  responses.push({ role, sequence, at: Date.now(), stageSignalAvailable: collab.includes("send_message"),
    incoming: incoming.map(item => ({ id: item.id, sender: item.author, recipient: item.recipient, text: item.content?.[0]?.text })) });
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  const send = (type, fields) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  const idFields = { id: `response-${id}` };
  send("response.created", { response: { ...idFields, status: "in_progress" } });
  send("response.output_item.added", { output_index: 0, item });
  send("response.output_item.done", { output_index: 0, item });
  send("response.completed", { response: { ...idFields, status: "completed", output: [item],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
  response.end();
}).listen(0, "127.0.0.1");
await once(model, "listening");
await writeFile(join(root, "config.toml"), `model_provider = "fixture"
model = "gpt-5.4"
thread_unload_delay_secs = ${scenario === "unloaded" ? 1 : 60}
[features]
apps = false
multi_agent_v2 = true
wake_on_agent_messages = true
[model_providers.fixture]
name = "VideoFlowCut 隔离模型"
base_url = "http://127.0.0.1:${model.address().port}/v1"
wire_api = "responses"
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
`);
const child = spawn(cli, ["app-server", "--stdio", "--strict-config"], {
  cwd: root, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, CODEX_HOME: root }
});
const exited = once(child, "close");
let stderr = "";
child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-4000); });
let sequence = 0;
function rpc(method, params) {
  if (method === "turn/start") externalStarts += 1;
  const id = ++sequence;
  child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  return new Promise((resolve, reject) => requests.set(id, { resolve, reject }));
}
createInterface({ input: child.stdout }).on("line", line => {
  const frame = JSON.parse(line);
  const request = requests.get(frame.id);
  if (request) {
    requests.delete(frame.id);
    if (frame.error) request.reject(new Error(JSON.stringify(frame.error)));
    else request.resolve(frame.result);
    return;
  }
  if (/^(?:thread|turn|item)\//u.test(frame.method ?? "")) frames.push(frame);
  if (frame.method === "turn/completed" && frame.params.threadId === threadId) {
    turns.push(frame.params.turn.id);
    if (scenario === "resident") releases[turns.length - 1]?.resolve();
    else if (turns.length === 1) {
      // 先取消根聊天订阅，再被动检查是否确实卸载。无需恢复聊天读取这个列表。
      void rpc("thread/unsubscribe", { threadId }).catch(error => { stderr += error.message; });
    }
  }
});

let unloadedAt;
let secondReleased = false;
let originalTurn;
try {
  await rpc("initialize", { clientInfo: { name: "vfc-native-probe", version: "1.0.0" }, capabilities: { experimentalApi: true } });
  const { thread } = await rpc("thread/start", { cwd: root, modelProvider: "fixture" });
  threadId = thread.id;
  const { turn } = await rpc("turn/start", { threadId, input: [{ type: "text", text: "启动隔离原生交接测试", text_elements: [] }] });
  originalTurn = turn.id;
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline && turns.length < 3) {
    if (scenario === "unloaded" && turns.length && !unloadedAt) {
      const loaded = await rpc("thread/loaded/list", {});
      if (!loaded.data.includes(threadId)) {
        unloadedAt = Date.now();
        releases[0].resolve();
      }
    }
    // 卸载后的新回合可能不会投到已经退订的客户端，模型请求证实它实际开始。
    if (unloadedAt && !secondReleased && responses.some(item => item.role === "root" && item.sequence > 3)) {
      secondReleased = true;
      releases[1].resolve();
    }
    if (unloadedAt && responses.some(item => item.role === "root" && item.sequence > 4)) break;
    await delay(100);
  }
} finally {
  releases.forEach(release => release.resolve());
  child.kill();
  model.closeAllConnections();
  await exited;
  await new Promise(resolve => model.close(resolve));
  // 回读隔离内核自己的记录，核对同一次派工的 UUID、路径和已到根聊天的最终消息。
  process.env.CODEX_HOME = root;
  const transfers = await Promise.all(["author_a", "author_b"].map(async taskName => {
    const at = new Date().toISOString();
    const assignment = await nativeDispatchIdentity({ sessionId: threadId, turnId: originalTurn, at,
      ticket: taskName, taskName, agentId: `/root/${taskName}` });
    const done = frames.find(frame => frame.method === "turn/completed" && frame.params.threadId === assignment?.childId);
    const finalAt = done && await nativeFinalReachedRoot({ ...assignment, at, turnId: done.params.turn.id });
    return { taskName, assignment, completedAt: done?.emittedAtMs, finalAt };
  }));
  const output = join(root, "evidence.json");
  await writeFile(output, JSON.stringify({ scenario, threadId, externalStarts, unloadedAt, turns, responses, transfers, frames, stderr }, null, 2));
  console.log(output);
  if (scenario === "resident") assert.ok(transfers.every(item => item.assignment && item.finalAt), "驻留回报须能从实际日志核对身份和到达时间");
}
assert.equal(externalStarts, 1, "只有最初的请求可以开轮");
if (scenario === "resident") assert.equal(turns.length, 3, "两份终态原生消息分别唤醒同一根聊天");
if (scenario === "unloaded") {
  assert.ok(unloadedAt, "未观察到原根确实卸载");
  assert.ok(responses.some(item => item.role === "root" && item.sequence > 3), "确认卸载后未看到原根新回合");
}
