import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { WebSocketServer } from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { bindingPath, drainContinuation, rememberAuthorTicketRead } from "../plugins/videoflowcut/hooks/production-events.mjs";
import { wakeProductionSession } from "../plugins/videoflowcut/hooks/codex-production-session.mjs";

test("原生续办只放行原根纯作者等待，阶段与结束钩子全程零外接", async () => {
  const root = await mkdtemp(join(tmpdir(), "vfc-native-stop-"));
  const installed = join(root, "slot");
  const eventDirectory = join(root, "production-dispatch", `completion-events-${createHash("sha256").update(JSON.stringify(["project", "run"])).digest("hex")}`);
  const pointer = join(installed, "runtime", "repo-root.json");
  let hostWait = "native_authors";
  let connections = 0;
  const control = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  control.on("connection", socket => { connections += 1; socket.close(); });
  await new Promise(resolveReady => control.once("listening", resolveReady));
  const runtime = createServer((_, res) => res.end(JSON.stringify({ projectId: "project", runId: "run", ownerSessionId: "root",
    runState: "active", hostWait, pending: hostWait === "work" ? [{ key: "return:original" }] : [], receipts: [] })));
  await new Promise(resolveReady => runtime.listen(0, "127.0.0.1", resolveReady));
  const env = { ...process.env, PLUGIN_DATA: root };
  const hook = event => new Promise((resolveHook, reject) => {
    const child = spawn(process.execPath, [join(installed, "hooks", "production-continuation.mjs")],
      { env, windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolveHook(JSON.parse(output)) : reject(new Error(`钩子退出 ${code}`)));
    child.stdin.end(JSON.stringify({ session_id: "root", cwd: root, ...event }));
  });
  const bind = turn_id => hook({ turn_id, hook_event_name: "PostToolUse", tool_use_id: `next-${turn_id}`,
    tool_response: { structuredContent: { continuation: { projectId: "project", runId: "run",
      runtimeOrigin: `http://127.0.0.1:${runtime.address().port}`, eventDirectory, fullQueue: true } } } });
  const stop = turn_id => hook({ turn_id, hook_event_name: "Stop" });
  const client = new Client({ name: "native-stop", version: "1.0.0" });
  try {
    await cp(resolve("plugins/videoflowcut/hooks"), join(installed, "hooks"), { recursive: true });
    await cp(resolve("plugins/videoflowcut/scripts"), join(installed, "scripts"), { recursive: true });
    await mkdir(join(installed, "runtime"));
    await mkdir(join(root, ".codex"));
    await writeFile(join(root, ".codex", "config.toml"), "[features]\nmulti_agent_v2 = true\nwake_on_agent_messages = true\n");
    await writeFile(join(root, "control-token"), "fixture");
    await writeFile(pointer, JSON.stringify({ repoRoot: resolve("."), continuationDataRoot: root,
      continuationControl: { authorWake: "native", url: `ws://127.0.0.1:${control.address().port}`, tokenFile: join(root, "control-token") } }));
    assert.match((await bind("first")).hookSpecificOutput.additionalContext, /已关联原 Run/u);
    assert.deepEqual(await stop("first"), {});
    const readHost = async () => JSON.parse(await readFile(join(eventDirectory, "host", "status.json"), "utf8"));
    let host = await readHost();
    assert.equal(host.controlStatus, "waiting_for_authors");
    const generation = host.generation;
    await writeFile(join(root, ".codex", "config.toml"), "[features]\nmulti_agent_v2 = true\nwake_on_agent_messages = false\n");
    assert.equal((await stop("first")).decision, "block", "配置变化后不再按旧原生策略放行");
    await writeFile(join(root, ".codex", "config.toml"), "[features]\nmulti_agent_v2 = true\nwake_on_agent_messages = true\n");
    hostWait = "mixed";
    assert.equal((await stop("first")).decision, "block");
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [join(installed, "hooks", "production-hook-mcp.mjs")], env, stderr: "pipe" }));
    await rememberAuthorTicketRead({ workspace: root, projectId: "project", runId: "run" }, "original",
      { "x-codex-turn-metadata": { session_id: "root", thread_id: "child", turn_id: "child-turn" } }, "/root/author");
    for (let retry = 0; retry < 2; retry += 1) assert.equal((await client.callTool({ name: "author_stopped",
      arguments: { session_id: "root", turn_id: "child-turn", agent_id: "child" } })).isError, undefined);
    assert.equal((await readdir(eventDirectory)).filter(name => /^[a-f0-9]{64}\.json$/u.test(name)).length, 1);
    await bind("second");
    host = await readHost();
    assert.equal(host.generation, generation);
    assert.deepEqual(host.queueReads.map(read => read.turnId), ["first", "second"]);
    assert.deepEqual(await stop("first"), {});
    await hook({ turn_id: "second", hook_event_name: "Interrupt" });
    assert.deepEqual(await bind("second"), {});
    assert.equal((await readHost()).controlStatus, "paused");
    assert.equal(connections, 0);
  } finally {
    await client.close();
    await new Promise(done => control.close(done));
    runtime.closeAllConnections();
    await new Promise(done => runtime.close(done));
    await rm(root, { recursive: true, force: true });
  }
});

test("完整成片钩子仅接续绑定的当前回合，并响应完成和中断", async () => {
  const root = await mkdtemp(join(tmpdir(), "vfc-continuation-hook-"));
  let progress = { state: "actionable", actionable: [{ code: "UNIT_WAITING_FOR_DRAFT", sceneId: "scene-a" }] };
  let disconnected = false;
  let mainStatus = "active";
  let mainTurns = [{ id: "turn", status: "inProgress", items: [{ type: "mcpToolCall", tool: "coordinate_production",
    id: "production-bind", result: { projectId: "project", runId: "run" } }] }];
  let pendingWork = [];
  const wakes = [];
  const authorTurn = (turn, ticket) => ({ id: turn, items: [{ type: "userMessage", content: [{ type: "text",
    text: `制作票 ${ticket}。请读原票，参数 ${JSON.stringify({ task: { projectId: "project", runId: "run" }, command: { action: "read", ticket } })}。` }] }] });
  const control = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise(ready => control.once("listening", ready));
  const tokenFile = join(root, "token");
  const controlEnv = { VIDEOFLOWCUT_CODEX_CONTROL_URL: `ws://127.0.0.1:${control.address().port}`, VIDEOFLOWCUT_CODEX_CONTROL_TOKEN_FILE: tokenFile };
  await writeFile(tokenFile, "fixture-token");
  const pluginRoot = join(root, "installed");
  await cp(resolve("plugins/videoflowcut/hooks"), join(pluginRoot, "hooks"), { recursive: true });
  await cp(resolve("plugins/videoflowcut/scripts"), join(pluginRoot, "scripts"), { recursive: true });
  await mkdir(join(pluginRoot, "runtime"));
  await writeFile(join(pluginRoot, "runtime", "repo-root.json"), JSON.stringify({
    schemaVersion: 1, repoRoot: resolve("."), continuationDataRoot: root,
    continuationControl: { url: controlEnv.VIDEOFLOWCUT_CODEX_CONTROL_URL, tokenFile }
  }));
  const installedEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !["PLUGIN_DATA", "CODEX_APP_SERVER_WS_URL", ...Object.keys(controlEnv)].includes(key)));
  control.on("connection", (socket, request) => {
    assert.equal(request.headers.authorization, "Bearer fixture-token");
    socket.on("message", input => {
      const message = JSON.parse(input);
      if (!message.id) return;
      let result = {};
      if (message.method === "thread/read") {
        const id = message.params.threadId;
        result = { thread: id === "session" ? { id, status: { type: mainStatus }, turns: mainTurns }
          : { id, sessionId: "session", parentThreadId: id === "foreign" ? "other" : "session",
            source: { subAgent: { thread_spawn: { agent_path: `/root/${id}` } } },
            turns: id === "visual" ? [{ id: "visual-turn", items: [] }]
              : [authorTurn(`${id}-turn`, `ticket-${id}-first`), authorTurn(`${id}-later`, `ticket-${id}-later`)] } };
      }
      if (message.method === "turn/start") {
        wakes.push(message.params);
        const id = wakes.length === 1 ? "wake-turn" : `wake-turn-${wakes.length}`;
        result = { turn: { id } };
        mainStatus = "active";
        mainTurns.push({ id, status: "inProgress",
          items: [{ type: "userMessage", clientId: message.params.clientUserMessageId }] });
      }
      socket.send(JSON.stringify({ id: message.id, result }));
    });
  });
  const server = createServer((request, response) => {
    const continuation = request.url === "/api/projects/project/production-status?runId=run&view=continuation";
    if (!continuation) assert.equal(request.url, "/api/projects/project/production-status?runId=run");
    response.writeHead(disconnected ? 503 : 200, { "content-type": "application/json" });
    response.end(JSON.stringify(continuation ? { projectId: "project", runId: "run", pending: pendingWork, receipts: [] } : { progress }));
  });
  await new Promise(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const runHook = event => new Promise((resolveHook, reject) => {
    const child = spawn(process.execPath, [join(pluginRoot, "hooks", "production-continuation.mjs")], {
      env: installedEnv, windowsHide: true, stdio: ["pipe", "pipe", "pipe"]
    });
    let output = "", error = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { error += chunk; });
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolveHook(JSON.parse(output)) : reject(new Error(error)));
    child.stdin.end(JSON.stringify(event));
  });
  const common = { session_id: "session", turn_id: "turn" };
  const native = new Client({ name: "续办验收", version: "1.0.0" });
  await native.connect(new StdioClientTransport({ command: process.execPath, args: [join(pluginRoot, "hooks", "production-hook-mcp.mjs")],
    env: installedEnv, stderr: "pipe" }));
  try {
    assert.deepEqual(await runHook({ ...common, hook_event_name: "Stop" }), {});
    const runKey = createHash("sha256").update(JSON.stringify(["project", "run"])).digest("hex");
    const eventDirectory = join(root, "production-dispatch", `completion-events-${runKey}`);
    await rememberAuthorTicketRead({ workspace: root, projectId: "project", runId: "run" }, "ticket-visual-first",
      { "x-codex-turn-metadata": { session_id: "session", thread_id: "visual", turn_id: "visual-turn" } });
    const bound = await runHook({ ...common, hook_event_name: "PostToolUse", tool_use_id: "production-bind", tool_response: { content: [{ type: "text",
      text: JSON.stringify({ continuation: { projectId: "project", runId: "run", runtimeOrigin: origin, eventDirectory } }) }] } });
    assert.match(bound.hookSpecificOutput.additionalContext, /已启用/u);
    disconnected = true;
    const stop = async id => {
      const result = await native.callTool({ name: "author_stopped", arguments: { ...common, turn_id: `${id}-turn`, agent_id: id } });
      assert.equal(result.isError, undefined);
    };
    await Promise.all([stop("creative"), stop("visual")]);
    assert.match((await runHook({ ...common, hook_event_name: "Stop" })).reason, /HTTP 503/u);
    disconnected = false;
    const oldEnv = Object.fromEntries(Object.keys(controlEnv).map(key => [key, process.env[key]]));
    Object.assign(process.env, controlEnv);
    try {
      const check = now => drainContinuation(root, bindingPath(root, "session"), "session", { immediate: true, now });
      const start = Date.now();
      await check(start);
      await check(start + 181_000);
      const readHost = async () => JSON.parse(await readFile(join(eventDirectory, "host", "status.json"), "utf8"));
      assert.equal((await readHost()).controlStatus, "stalled");
      assert.equal(wakes.length, 0, "主聊天在办时交给当前回合");
      mainTurns[0].items.push({ id: "next-production-tool", type: "mcpToolCall", status: "completed" });
      await check(start + 182_000);
      assert.equal((await readHost()).controlStatus, "active");
      mainStatus = "systemError";
      mainTurns[0].status = "failed";
      await check(start + 185_000);
      assert.equal((await readHost()).controlStatus, "wake_accepted");
      pendingWork = [{ key: "job:one:succeeded", jobId: "one", step: "read_job" }];
      await check(start + 190_000);
    } finally {
      for (const [key, value] of Object.entries(oldEnv)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await stop("creative");
    await stop("foreign");
    const events = await Promise.all((await readdir(eventDirectory)).filter(name => name.endsWith(".json"))
      .map(name => readFile(join(eventDirectory, name), "utf8").then(JSON.parse)));
    assert.deepEqual(events.map(entry => entry.agentId).sort(), ["/root/creative", "/root/visual"]);
    assert.deepEqual(events.map(entry => entry.ticket).sort(), ["ticket-creative-first", "ticket-visual-first"]);
    assert.ok(events.every(entry => entry.projectId === "project" && entry.runId === "run"));
    assert.equal(wakes.length, 1, "两位作者只唤醒原聊天一次");
    assert.equal(wakes[0].threadId, "session");
    // 后续用确定时点主动巡查，避免真实 MCP 的定时巡查抢占同一个处理锁。
    await native.close();
    await runHook({ ...common, turn_id: "wake-turn", hook_event_name: "Interrupt" });
    assert.equal(JSON.parse(await readFile(join(eventDirectory, "host", "status.json"), "utf8")).controlStatus, "paused");
    assert.deepEqual(await runHook({ ...common, turn_id: "wake-turn", hook_event_name: "PostToolUse", tool_response: { structuredContent: {
      projectId: "project", runId: "run", runtimeOrigin: origin, eventDirectory
    } } }), {}, "取消回合的迟到回执不能重绑");
    await runHook({ ...common, hook_event_name: "PostToolUse", tool_response: { structuredContent: {
      projectId: "project", runId: "run", runtimeOrigin: origin, eventDirectory
    } } });
    assert.deepEqual(await runHook({ ...common, turn_id: "another-turn", hook_event_name: "Stop" }), {});
    const active = await runHook({ ...common, hook_event_name: "Stop" });
    assert.equal(active.decision, "block");
    assert.match(active.reason, /UNIT_WAITING_FOR_DRAFT/u);
    const unchanged = await runHook({ ...common, hook_event_name: "Stop", stop_hook_active: true });
    assert.equal(unchanged.decision, "block");
    assert.match(unchanged.reason, /连续未变化/u);
    const stalled = await runHook({ ...common, hook_event_name: "Stop", stop_hook_active: true });
    assert.match(stalled.systemMessage, /尚未完成/u);
    assert.deepEqual(await runHook({ ...common, hook_event_name: "Stop" }), {});
    await runHook({ ...common, hook_event_name: "PostToolUse", tool_response: { content: [{ type: "text",
      text: JSON.stringify({ projectId: "project", runId: "run", runtimeOrigin: origin }) }] } });
    progress = { state: "waiting", waiting: [{ jobId: "original" }] };
    assert.match((await runHook({ ...common, hook_event_name: "Stop" })).reason, /original/u);
    assert.match((await runHook({ ...common, hook_event_name: "Stop", stop_hook_active: true })).reason, /连续未变化/u);
    progress = { state: "waiting", waiting: [{ jobId: "resumed" }] };
    assert.match((await runHook({ ...common, hook_event_name: "Stop", stop_hook_active: true })).reason, /resumed/u);
    progress = { state: "blocked", blocked: [{ jobId: "original", status: "cancelled" }] };
    assert.equal((await runHook({ ...common, hook_event_name: "Stop" })).decision, "block");
    assert.deepEqual(await runHook({ ...common, hook_event_name: "Stop", stop_hook_active: true }), {});
    progress = { state: "completed" };
    assert.deepEqual(await runHook({ ...common, hook_event_name: "Stop" }), {});
    assert.deepEqual(await runHook({ ...common, hook_event_name: "Stop" }), {});
    await runHook({ ...common, hook_event_name: "PostToolUse", tool_response: { content: [{ type: "text",
      text: JSON.stringify({ projectId: "project", runId: "run", runtimeOrigin: origin }) }] } });
    await runHook({ ...common, hook_event_name: "Interrupt" });
    assert.deepEqual(await runHook({ ...common, hook_event_name: "Stop" }), {});
    const jobTurn = { ...common, turn_id: "job-turn" };
    mainStatus = "systemError";
    mainTurns = [{ id: "job-turn", status: "failed", items: [{ type: "mcpToolCall", tool: "coordinate_production",
      id: "job-bind", result: { projectId: "project", runId: "run" } }] }];
    await runHook({ ...jobTurn, hook_event_name: "PostToolUse", tool_response: { structuredContent: {
      projectId: "project", runId: "run", runtimeOrigin: origin, eventDirectory
    } } });
    Object.assign(process.env, controlEnv);
    try {
      await drainContinuation(root, bindingPath(root, "session"), "session", { immediate: true });
      await drainContinuation(root, bindingPath(root, "session"), "session", { immediate: true });
      mainStatus = "idle";
      mainTurns.at(-1).status = "completed";
      await drainContinuation(root, bindingPath(root, "session"), "session", { immediate: true });
      assert.equal(wakes.length, 2, "完成的续办回合未清旧票时，保留旧票等待人工核对");
      pendingWork.push({ key: "return:new:unit", ticket: "new", unitReturnId: "new-submission", step: "deliver_director" });
      await drainContinuation(root, bindingPath(root, "session"), "session", { immediate: true });
      assert.equal(wakes.length, 3, "老票与新交稿并存时，新稿仍可单独唤醒");
      assert.match(wakes[2].input[0].text, /本次涉及 new-submission/u);
      const hosted = JSON.parse(await readFile(join(eventDirectory, "host", "status.json"), "utf8"));
      assert.deepEqual(hosted.lastWake.keys, ["return:new:unit"]);
    } finally {
      for (const [key, value] of Object.entries(oldEnv)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    assert.equal(wakes.length, 3);
    assert.match(wakes[1].input[0].text, /本次涉及 one/u);
  } finally {
    await native.close();
    await new Promise(resolveClose => control.close(resolveClose));
    await new Promise(resolveClose => server.close(resolveClose));
    await rm(root, { recursive: true, force: true });
  }
});

test("只有原目标失败且宿主可接续时才能自动在同一个聊天开新一轮", async () => {
  const binding = { turnId: "failed-turn", projectId: "project", runId: "run", taskFile: "E:/fixture/task.json" };
  const calls = [];
  let turns = [{ id: binding.turnId, status: "failed", items: [] }];
  let status = "systemError";
  const call = async (method, params) => {
    if (method === "thread/read") return { thread: { id: "fixture", status: { type: status }, turns } };
    calls.push(params);
    return { turn: { id: "recovery-turn" } };
  };
  const wake = () => wakeProductionSession(call, binding, "fixture", "one-message", async () => true, ["job-one"]);
  turns.push({ id: "new-user-turn", status: "inProgress", items: [] });
  assert.equal((await wake()).status, "superseded");
  turns.pop();
  status = "active";
  assert.equal((await wake()).status, "active");
  assert.equal(calls.length, 0);
  status = "systemError";
  assert.equal((await wake()).turnId, "recovery-turn");
  assert.equal(calls[0].threadId, "fixture");
  assert.match(calls[0].input[0].text, /task\.json.*job-one/u);
  turns = [{ id: "recovery-turn", status: "inProgress", items: [{ type: "userMessage", clientId: "one-message" }] }];
  assert.equal((await wake()).turnId, "recovery-turn");
  assert.equal(calls.length, 1);
});
