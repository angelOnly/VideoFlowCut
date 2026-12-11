import "../../plugins/videoflowcut/scripts/background-processes.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { readProductionThread, withCodexSession } from "../../plugins/videoflowcut/hooks/codex-production-session.mjs";

const [cli, output] = process.argv.slice(2);
assert.ok(isAbsolute(cli ?? "") && isAbsolute(output ?? ""), "传入桌面内置 Codex 程序和证据文件的绝对路径");
const root = await mkdtemp(join(tmpdir(), "vfc-desktop-timeout-"));
const configDir = join(root, "host");
const tokenPath = join(root, "control.token");
await mkdir(configDir);
await writeFile(tokenPath, randomBytes(32).toString("hex"), { mode: 0o600 });

let sample;
const model = createServer(async (request, response) => {
  if (request.method !== "POST" || !request.url?.endsWith("/responses")) return response.writeHead(404).end();
  for await (const _ of request) { /* 请求体到达后才开始计时。 */ }
  const current = sample;
  current.arrivals.push(Date.now());
  if (current.mode === "no_headers") return;
  response.writeHead(200, { "Content-Type": "text/event-stream" }).flushHeaders();
  current.headersAt = Date.now();
  if (current.mode === "no_stream") return;
  // 持续返回有效响应事件的请求可以超过一次流空闲期限。
  const send = (type, fields) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  const id = "response_fixture_" + current.mode;
  for (let index = 0; index < 4; index++) {
    send(index === 0 ? "response.created" : "response.in_progress", { response: { id, status: "in_progress" } });
    current.firstEventAt ??= Date.now();
    current.lastEventAt = Date.now();
    if (current.mode === "stopped_stream") return;
    await delay(700);
  }
  send("response.completed", { response: { id, status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
  response.end();
});
model.listen(0, "127.0.0.1");
await once(model, "listening");
const free = createServer().listen(0, "127.0.0.1");
await once(free, "listening");
const port = free.address().port;
await new Promise((resolve, reject) => free.close(error => error ? reject(error) : resolve()));
const endpoint = `ws://127.0.0.1:${port}`;
await writeFile(join(configDir, "config.toml"), `model_provider = "fixture"
model = "gpt-5.4"
[features]
apps = false
[model_providers.fixture]
name = "VideoFlowCut 测试服务"
base_url = "http://127.0.0.1:${model.address().port}/v1"
wire_api = "responses"
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
stream_idle_timeout_ms = 2000
`);

const host = spawn(cli, ["app-server", "--listen", endpoint, "--ws-auth", "capability-token", "--ws-token-file", tokenPath, "--strict-config"],
  { cwd: root, windowsHide: true, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, CODEX_HOME: configDir } });
const stopped = once(host, "close");
let stderr = "";
host.stderr.setEncoding("utf8");
host.stderr.on("data", text => { stderr = (stderr + text).slice(-2000); });
process.env.VIDEOFLOWCUT_CODEX_CONTROL_URL = endpoint;
process.env.VIDEOFLOWCUT_CODEX_CONTROL_TOKEN_FILE = tokenPath;

async function waitFor(read, timeoutMs) {
  const until = Date.now() + timeoutMs;
  do {
    const result = await read();
    if (result) return result;
    await delay(200);
  } while (Date.now() < until);
}

const evidence = { source: "桌面内置 App Server 与本机模拟模型服务", control: "本机认证 WebSocket", samples: [] };
try {
  assert.ok(await waitFor(async () => fetch(`http://127.0.0.1:${port}/readyz`, { signal: AbortSignal.timeout(400) })
    .then(result => result.ok, () => false), 10_000), `隔离 App Server 未就绪\n${stderr}`);
  for (const mode of ["healthy_long_stream", "no_stream", "no_headers", "stopped_stream"]) {
    sample = { mode, arrivals: [] };
    const identity = await withCodexSession(async call => {
      const { thread } = await call("thread/start", { cwd: root, modelProvider: "fixture", ephemeral: false });
      const { turn } = await call("turn/start", { threadId: thread.id, input: [{ type: "text", text: "只回答测试完成", text_elements: [] }] });
      return { threadId: thread.id, turnId: turn.id };
    });
    assert.ok(await waitFor(() => sample.arrivals[0], 8000), "模型测试服务未收到请求");
    const read = () => withCodexSession(async call => {
      const thread = await readProductionThread(call, identity.threadId);
      return { threadStatus: thread.status.type, turnStatus: thread.turns.find(turn => turn.id === identity.turnId)?.status };
    });
    let outcome = await waitFor(async () => {
      const value = await read();
      return value.turnStatus === "inProgress" ? undefined : value;
    }, mode === "no_headers" ? 8000 : 6000);
    outcome ??= await read();
    evidence.samples.push({ mode, ...identity, ...outcome, requestsReceived: sample.arrivals.length, requestAt: sample.arrivals[0],
      headersAt: sample.headersAt, firstEventAt: sample.firstEventAt, lastEventAt: sample.lastEventAt,
      observedMs: Date.now() - sample.arrivals[0] });
  }
} finally {
  await writeFile(output, JSON.stringify(evidence, null, 2));
  host.kill();
  await stopped.catch(() => {});
  model.closeAllConnections();
  await new Promise(resolve => model.close(resolve));
}
assert.equal(evidence.samples[0].turnStatus, "completed", "正常长流应完成");
assert.equal(evidence.samples[1].turnStatus, "failed", "返回响应头后停流应由宿主结束回合");
assert.equal(evidence.samples[3].turnStatus, "failed", "返回首个事件后停流应由宿主结束回合");
console.log(output);
