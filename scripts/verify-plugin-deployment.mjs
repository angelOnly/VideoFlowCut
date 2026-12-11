import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readCodexRollout } from "../plugins/videoflowcut/scripts/codex-native-history.mjs";

const requiredTools = {
  videoflowcut: ["read_runtime_release", "track_job", "render_preview_range"],
  open_design: ["list_skills", "create_project", "start_run", "read_frozen_work"],
  videoflowcut_continuation: ["author_stopped"]
};

export function assertRuntimeReady(report, releaseId) {
  assert.ok(report.aligned && report.mcpReleaseId === releaseId
    && report.launcherReleaseId === releaseId && report.runtime?.releaseId === releaseId,
  "VideoFlowCut 启动器、MCP 和 Runtime 必须与本次发行一致");
  assert.ok(report.runtime.status === "ready" && report.runtime.workers?.media === true
    && report.runtime.workers?.render === true, "Runtime、媒体和渲染 Worker 必须就绪");
  assert.ok(report.openDesign?.status === "ready" && report.openDesign.releaseId === releaseId,
    `OD 未就绪（${report.openDesign?.status ?? "无状态"}），实际 ${report.openDesign?.releaseId ?? "未知"}，期望 ${releaseId}`);
}

export function assertProductionSmoke(authoring, bake, preview, renderRevision, projectId, switchedAt, releaseId) {
  for (const [job, kind] of [[authoring, "motion_authoring"], [bake, "motion_generation"], [preview, "preview"]]) {
    assert.ok(job.kind === kind && job.projectId === projectId && job.status === "succeeded"
      && Date.parse(job.createdAt) >= switchedAt, `${kind} 缺少切换后验收项目的成功任务`);
  }
  const stage = authoring.result?.authoring;
  const receipt = stage?.receipts?.at(-1);
  assert.ok(stage?.status === "succeeded" && receipt?.runId && receipt.frozenVersion && receipt.workId
    && receipt.ranges?.length && !["rejected", "needs_reconfirmation"].includes(receipt.status),
  "OD 制作缺少已接回的冻结阶段作品");
  assert.ok(bake.payload?.fixedWorkId === receipt.workId && bake.payload?.fixedDefinitionHash === receipt.definitionHash
    && bake.result?.workId === receipt.workId && bake.result?.assetId, "派生媒体须来自接回的冻结作品");
  assert.ok(Number.isInteger(renderRevision) && renderRevision >= receipt.revision && preview.result?.revision === renderRevision,
    "预览须使用已登记该作品媒体的 Revision");
  assert.equal(preview.result.releaseId, releaseId, "预览须由本次发行的渲染 Worker 生成");
  assert.ok(Date.parse(bake.createdAt) >= Date.parse(authoring.updatedAt) && Date.parse(preview.createdAt) >= Date.parse(bake.updatedAt)
    && preview.result?.sourceHash && receipt.ranges.some(range =>
      preview.result.fromFrame >= range.startFrame && preview.result.toFrame <= range.endFrame
      && preview.result.toFrame > preview.result.fromFrame), "预览须覆盖已接回作品中的实际帧");
  return { runId: receipt.runId, frozenVersion: receipt.frozenVersion, workId: receipt.workId,
    revision: renderRevision, authoringJobId: authoring.id, bakeJobId: bake.id, previewJobId: preview.id };
}

export async function callDeploymentTool(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
  const text = result.content.find(item => item.type === "text")?.text;
  assert.ok(!result.isError && text, `${name} 返回错误：${text ?? "无工具回执"}`);
  return JSON.parse(text);
}

export async function connectDeploymentServer(server) {
  const { command, args, cwd, env } = server.transport;
  const client = new Client({ name: "videoflowcut-deployment", version: "1.0.0" });
  const transport = new StdioClientTransport({ command, args, cwd, env: { ...process.env, ...env } });
  try {
    await client.connect(transport, { timeout: (server.startup_timeout_sec ?? 30) * 1000 });
    return client;
  } catch (error) {
    await transport.close().catch(() => {});
    throw error;
  }
}

export async function verifyDeploymentTools(client, name, installedRoot) {
  assert.ok(Object.hasOwn(requiredTools, name), `${name} 缺少功能验收`);
  const available = new Set();
  let cursor;
  do {
    const page = await client.listTools(cursor ? { cursor } : {});
    for (const tool of page.tools) available.add(tool.name);
    cursor = page.nextCursor;
  } while (cursor);
  const catalog = name === "videoflowcut"
    ? JSON.parse(await readFile(join(installedRoot, "runtime", "dist", "mcp-tools.json"), "utf8")) : null;
  for (const tool of [...requiredTools[name], ...(catalog?.tools ?? []).map(item => item.name)]) {
    assert.ok(available.has(tool), `${name} 缺少 ${tool}`);
  }
  if (name === "open_design") {
    const skills = await callDeploymentTool(client, "list_skills");
    assert.ok(JSON.stringify(skills).includes("motion-design"), "OD 缺少动效制作技能");
  }
  return { tools: available.size };
}

export async function verifyDeploymentPreview(authoring, bake, preview, renderRevision, projectId, switchedAt, releaseId) {
  const production = assertProductionSmoke(authoring, bake, preview, renderRevision, projectId, switchedAt, releaseId);
  assert.ok(typeof preview.result.path === "string" && isAbsolute(preview.result.path), "预览缺少本机交付路径");
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(preview.result.path)) hash.update(bytes);
  assert.equal(hash.digest("hex"), preview.result.sourceHash, "预览文件与渲染回件摘要不一致");
  return production;
}

const continuationEvents = ["postToolUse", "subagentStop", "stop", "interrupt"];

export function readDesktopHookStates(inventory, sourcePath) {
  return continuationEvents.map(eventName => {
    const entries = inventory.data?.flatMap(entry => entry.hooks ?? []).filter(
      hook => hook.pluginId === "videoflowcut@videoflowcut" && hook.eventName === eventName) ?? [];
    const entry = entries[0];
    const sameSource = entry?.sourcePath && (process.platform === "win32"
      ? entry.sourcePath.replaceAll("\\", "/").toLowerCase() === sourcePath.replaceAll("\\", "/").toLowerCase()
      : entry.sourcePath === sourcePath);
    const status = entries.length !== 1 ? (entries.length ? "duplicate" : "missing")
      : !sameSource ? "wrong_release" : !entry.enabled ? "disabled" : entry.trustStatus ?? "unknown";
    return { eventName, status };
  });
}

async function readDirectorTicket(call, eventDirectory, receipt, threadId, baseTime) {
  const folder = join(eventDirectory, "deliveries");
  const markerName = createHash("sha256").update(JSON.stringify(receipt.ticket)).digest("hex") + ".json";
  const folders = await readdir(folder, { withFileTypes: true }).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  const markers = await Promise.all(folders.filter(entry => entry.isDirectory() && /^[a-f0-9]{64}$/u.test(entry.name))
    .map(entry => readFile(join(folder, entry.name, markerName), "utf8").then(JSON.parse).catch(error => {
      if (error.code !== "ENOENT") throw error;
    })));
  const reads = markers.filter(marker => marker?.ticket === receipt.ticket && marker.sessionId === threadId
    && marker.childId && marker.turnId && Date.parse(marker.readAt) >= baseTime);
  const childIds = new Set(reads.map(marker => marker.childId));
  assert.equal(childIds.size, 1, childIds.size ? "导演收件归属待核" : "尚未读到导演的本次原票领取记录");
  const { thread } = await call("thread/read", { threadId: reads[0].childId, includeTurns: true });
  const source = thread.source?.subAgent?.thread_spawn;
  assert.ok(thread.id === reads[0].childId && thread.sessionId === threadId
    && (thread.parentThreadId ?? source?.parent_thread_id) === threadId
    && (source?.agent_path ?? thread.id) === receipt.agentId, "读票人不属于本次桌面的原导演");
  const directorTurn = thread.turns?.find(turn => reads.some(marker => marker.turnId === turn.id));
  assert.ok(directorTurn, "导演读票回合无法从同一宿主读回");
  const nextAction = thread.turns.slice(thread.turns.indexOf(directorTurn)).flatMap(turn => turn.items ?? [])
    .find(item => {
      if (item.type !== "mcpToolCall" || item.status !== "completed" || item.result?.isError) return false;
      if (item.server === "videoflowcut" && item.tool === "post_production_author_return")
        return item.arguments?.ticket === receipt.ticket && item.arguments.deliveries?.length > 0;
      if (item.server === "node_repl" && item.tool === "js") {
        const input = JSON.stringify(item.arguments ?? {});
        const output = JSON.stringify(item.result ?? {});
        return input.includes("post_production_author_return") && input.includes(receipt.ticket)
          && output.includes(receipt.ticket) && output.includes('"returned"');
      }
      return false;
    });
  return { threadId: thread.id, turnId: directorTurn.id, nextActionId: nextAction?.id };
}

const eventAt = row => Date.parse(row?.timestamp ?? "");
const turnOf = row => row.payload?.turn_id ?? row.payload?.internal_chat_message_metadata_passthrough?.turn_id;
const rowEvent = (row, type) => row.type === "event_msg" && row.payload?.type === type;
const asJson = value => JSON.stringify(value ?? null);

function completedProductionCalls(rollout, tool, matches) {
  return rollout.flatMap(row => {
    if (!rowEvent(row, "mcp_tool_call_end")) return [];
    const { invocation, result, call_id: id } = row.payload;
    const reply = result?.Ok ?? result?.ok;
    if (!reply || reply.isError || reply.is_error) return [];
    let body = reply.structuredContent;
    if (!body) {
      const output = reply.content?.find(item => item.type === "text")?.text;
      try { body = JSON.parse(output); } catch { body = output; }
    }
    const direct = invocation?.server === "videoflowcut" && invocation.tool === tool;
    const source = invocation?.server === "node_repl" && invocation.tool === "js"
      && asJson(invocation.arguments).includes(tool);
    if ((direct || source) && matches(invocation.arguments, body, direct)) return [{ id, row }];
    return [];
  });
}

export function verifyNativeWakeTimeline({ root, author, threadId, queueReads, delivery, scenario, notifications = [] }) {
  const source = author[0]?.payload;
  const sourcePath = source?.source?.subagent?.thread_spawn?.agent_path;
  assert.ok(source?.session_id === threadId && source.parent_thread_id === threadId
    && (sourcePath === delivery.sourceAgentId || source.id === delivery.sourceAgentId), "交件作者不属于指定原根及原票");
  const receivedAt = Date.parse(delivery.receivedAt);
  const sentAt = Date.parse(delivery.sentAt);
  const readAt = Date.parse(delivery.readAt);
  const handledAt = Date.parse(delivery.handledAt);
  assert.ok(receivedAt <= sentAt && sentAt <= readAt && readAt <= handledAt && delivery.draftIds?.length,
    "正式收件、送达、导演读稿及办理的同稿回执不齐");
  const messageType = scenario === "partial" ? "MESSAGE" : "FINAL_ANSWER";
  const rootTurnStarts = root.filter(row => rowEvent(row, "task_started"));
  for (const row of root.filter(row => row.type === "response_item" && row.payload?.type === "agent_message")) {
    const { payload } = row;
    const address = payload.author === sourcePath && payload.recipient === "/root" && row.metadata?.client_authored === false;
    const message = payload.content?.find(item => item.type === "input_text")?.text ?? "";
    if (!address || !message.startsWith(`Message Type: ${messageType}\n`) || !payload.id) continue;
    const wakeTurnId = turnOf(row);
    const index = rootTurnStarts.findIndex(entry => turnOf(entry) === wakeTurnId);
    if (index < 1) continue;
    const start = rootTurnStarts[index];
    const base = rootTurnStarts[index - 1];
    const baseEnd = root.find(entry => rowEvent(entry, "task_complete") && turnOf(entry) === turnOf(base));
    const wakeAt = eventAt(start);
    if (!(eventAt(baseEnd) < receivedAt && receivedAt <= wakeAt && wakeAt <= eventAt(row) && eventAt(row) <= sentAt)) continue;
    // 原生日志保留上一个根回合编号，中途手动输入或其他开轮来源全部排除。
    const cause = start.payload.turn_attribution;
    if (cause?.turn_trigger || cause?.root_turn_id !== (base.payload.root_turn_id ?? turnOf(base))) continue;
    if (root.some(entry => rowEvent(entry, "item_completed") && entry.payload.item?.type === "UserMessage"
      && eventAt(entry) > eventAt(baseEnd) && eventAt(entry) <= handledAt)) continue;
    const authorDone = author.find(entry => rowEvent(entry, "task_complete") && eventAt(entry) >= receivedAt
      && entry.payload.last_agent_message && message.endsWith(`Payload:\n${entry.payload.last_agent_message}`));
    if (scenario === "partial") {
      const stage = author.find(entry => entry.type === "response_item" && entry.payload?.type === "function_call"
        && entry.payload.name === "send_message" && eventAt(entry) >= receivedAt && eventAt(entry) <= wakeAt
        && entry.payload.arguments?.includes(delivery.unitReturnId));
      const stageTurn = turnOf(stage ?? { payload: {} });
      if (!stage || author.some(entry => rowEvent(entry, "task_complete") && turnOf(entry) === stageTurn && eventAt(entry) <= handledAt)) continue;
    } else if (!authorDone || eventAt(authorDone) > wakeAt) continue;
    if (scenario === "unloaded" && !notifications.some(entry => entry.method === "thread/closed"
      && entry.params?.threadId === threadId && entry.emittedAtMs >= eventAt(baseEnd) && entry.emittedAtMs < receivedAt)) continue;
    const queueRead = queueReads?.find(item => item.turnId === wakeTurnId && wakeAt <= Date.parse(item.readAt) && Date.parse(item.readAt) <= sentAt);
    if (!queueRead?.callId) continue;
    return { baseTurnId: turnOf(base), wakeTurnId, toolCallId: queueRead.callId, nativeMessageId: payload.id, messageType,
      sourceThreadId: source.id, receivedAt: delivery.receivedAt, wakeAt: start.timestamp, sentAt: delivery.sentAt,
      readAt: delivery.readAt, handledAt: delivery.handledAt, wakeDelayMs: wakeAt - receivedAt, directorDelayMs: readAt - wakeAt };
  }
  assert.fail("缺少同一原根在真实回合结束后收到作者原生消息并全量查票的证据");
}

async function verifyNativeDesktop(input, receipt, check, host, matches) {
  check.step = "原生唤醒与同稿办理";
  const evidence = JSON.parse(await readFile(input.evidencePath, "utf8"));
  assert.ok(evidence.desktopVersion && evidence.cliVersion === receipt.codex?.cliVersion
    && evidence.installedRoot === receipt.installedRoot && evidence.releaseId === receipt.releaseId
    && receipt.codex.features.multi_agent_v2 && receipt.codex.features.wake_on_agent_messages,
    "原生证据与本次桌面版本、配置及安装槽不一致");
  assert.ok(host?.authorWake === "native" && host.sessionId === input.threadId && host.externalStarts === 0
    && Date.parse(host.checkedAt) >= Date.parse(receipt.switchedAt), "本次原生绑定或零外部开轮证据不完整");
  assert.equal(matches.length, 1, "原单元尚无唯一的导演送达回执");
  const [delivery] = matches;
  assert.equal(delivery.kind, "director_read", "现任导演尚未在本人回合打开这份正式原稿");
  const [root, author, director] = await Promise.all([
    readCodexRollout(evidence.rootRollout, input.threadId),
    readCodexRollout(evidence.authorRollout, evidence.authorThreadId),
    readCodexRollout(evidence.directorRollout, delivery.directorThreadId)
  ]);
  const identity = director[0]?.payload;
  assert.ok(identity?.parent_thread_id === input.threadId && identity.session_id === input.threadId
    && (identity.id === delivery.agentId || identity.agent_path === delivery.agentId)
    && director.some(row => rowEvent(row, "task_started") && turnOf(row) === delivery.directorTurnId), "导演实际读票回合无法核实");
  assert.ok(Date.parse(delivery.receivedAt) >= Date.parse(receipt.switchedAt), "原交件发生于本次候选安装前");
  const timeline = verifyNativeWakeTimeline({ root, author, threadId: input.threadId, queueReads: host.queueReads,
    delivery, scenario: input.scenario, notifications: evidence.notifications });
  const fullRead = completedProductionCalls(root, "coordinate_production", (args, body, direct) => direct
    ? args?.command?.action === "next" && args.command.after === undefined && body?.continuation?.fullQueue === true
    : asJson(body).includes('"fullQueue":true') && asJson(args).includes("next"));
  // Node REPL 的续办正文由受信任钩子读回，原生日志另核对同一次工具调用。
  assert.ok(fullRead.some(call => call.id === timeline.toolCallId && turnOf(call.row) === timeline.wakeTurnId)
    || root.some(row => rowEvent(row, "mcp_tool_call_end") && row.payload.call_id === timeline.toolCallId
      && turnOf(row) === timeline.wakeTurnId && row.payload.invocation?.server === "node_repl"
      && asJson(row.payload.invocation.arguments).includes("next")), "唤醒回合缺少同一次全量查票调用");
  const decisions = completedProductionCalls(director, "post_production_author_return", (args, body, direct) => direct
    ? args?.ticket === delivery.ticket && (args.deliveries?.length || args.handling?.length) && body?.ticket === delivery.ticket
    : asJson(args).includes(delivery.ticket) && asJson(body).includes(delivery.ticket));
  const decision = decisions.find(call => eventAt(call.row) >= Date.parse(delivery.readAt));
  assert.ok(decision, "缺少现任导演在本人聊天中办理同稿的工具回执");
  for (const next of delivery.nextTickets ?? []) {
    const file = evidence.downstream?.find(entry => entry.ticket === next.ticket);
    assert.ok(next.sentAt && file, "导演新签的原票尚未核实下游实际领票");
    const history = await readCodexRollout(file.rollout, file.threadId);
    const reads = completedProductionCalls(history, "coordinate_production", (args, body, direct) => direct
      ? args?.command?.action === "read" && args.command.ticket === next.ticket && body?.ticket === next.ticket
      : asJson(args).includes(next.ticket) && asJson(body).includes(next.ticket));
    assert.ok(history[0]?.payload?.parent_thread_id === input.threadId
      && reads.some(call => eventAt(call.row) >= Date.parse(next.sentAt)), "下游实际领票结果待核");
  }
  return Object.assign(check, timeline, { status: "verified", step: "完成", controlMode: "native", scenario: input.scenario,
    threadId: input.threadId, generation: host.generation, desktopVersion: evidence.desktopVersion, cliVersion: evidence.cliVersion,
    sourceTicket: input.sourceTicket, unitReturnId: input.unitReturnId, deliveryTicket: delivery.ticket,
    directorThreadId: delivery.directorThreadId, directorTurnId: delivery.directorTurnId, directorActionId: decision.id,
    externalStarts: host.externalStarts });
}

export async function verifyDesktopContinuation({ cli, cwd, receipt, client, check }) {
  const { installedRoot, desktopCheck: input } = receipt;
  const { withCodexHookInventory, withCodexSession, readProductionThread,
    acceptedProductionTurn, codexControlMode } = await import(
    pathToFileURL(join(installedRoot, "hooks", "codex-production-session.mjs")).href);
  const from = await realpath(join(installedRoot, "hooks", "hooks.json"));
  const workdir = input?.cwd ?? cwd;
  const inventory = await withCodexHookInventory(cli, workdir, call => call("hooks/list", { cwds: [workdir] }));
  check.hooks = readDesktopHookStates(inventory, from);
  check.step = "钩子信任";
  const blocked = check.hooks.filter(hook => hook.status !== "trusted");
  assert.equal(blocked.length, 0, `Codex 尚未信任本次安装的钩子。请在 Codex 的钩子管理中审阅插件后重验（${blocked.map(({ eventName, status }) => `${eventName} ${status}`).join("、")}）`);

  check.step = "实际桌面连接";
  assert.ok(input, "缺少从日常桌面取得的验收任务。用 --desktop-check 提供原聊天、项目、Run 和单元原票");
  const { threadId, projectId, runId, sourceTicket, unitReturnId } = input;
  const binding = await callDeploymentTool(client, "enable_production_continuation", { project_id: projectId, run_id: runId });
  assert.ok(binding.projectId === projectId && binding.runId === runId && isAbsolute(binding.eventDirectory),
    "Runtime 未返回验收项目的原绑定信息");
  const { readContinuation, readContinuationStatus } = await import(pathToFileURL(join(installedRoot, "hooks", "production-events.mjs")).href);
  const { readRepoPointer } = await import(pathToFileURL(join(installedRoot, "scripts", "repo-root.mjs")).href);
  // 用发行钩子留下的证据定位恢复回合，再从同一个活宿主核对读写。
  const host = await readContinuation(join(binding.eventDirectory, "host", "status.json"));
  const status = await readContinuationStatus({ projectId, runId, origin: binding.runtimeOrigin }, 3000, "continuation");
  const matches = status.receipts?.filter(item => item.sourceTicket === sourceTicket && item.unitReturnId === unitReturnId) ?? [];
  if (input.wakeMode === "native") return verifyNativeDesktop(input, receipt, check, host, matches);
  check.controlMode = codexControlMode();
  const activeDesktop = await withCodexSession(async call => {
    const thread = await readProductionThread(call, threadId);
    assert.notEqual(thread.status?.type, "notLoaded", "控制连接只读到历史，未连接日常桌面的活动聊天");
    return thread;
  });
  check.threadId = activeDesktop.id;
  check.step = "本次安装后的绑定";
  const switchedAt = Date.parse(receipt.switchedAt);
  assert.ok(host?.sessionId === threadId && host.projectId === projectId && host.runId === runId && host.generation
    && Date.parse(host.checkedAt) >= switchedAt, "缺少本次安装后的原聊天绑定回执");
  check.generation = host.generation;
  const root = readRepoPointer(installedRoot)?.continuationDataRoot;
  assert.ok(isAbsolute(root ?? "") && host.dataRoot === root && host.observer === "mcp",
    "真实续办 MCP 尚未从本次安装的数据目录巡查原绑定");
  check.step = "自动续办并送达";
  const wake = host.lastWake;
  const base = activeDesktop.turns?.find(turn => turn.id === wake?.baseTurnId);
  const toolCall = base?.items?.find(item => item.type === "mcpToolCall" && item.status === "completed"
    && ((item.server === "videoflowcut" && ["coordinate_production", "enable_production_continuation"].includes(item.tool))
      || (item.server === "node_repl" && item.tool === "js"))
    && [projectId, runId].every(id => JSON.stringify([item.arguments, item.result]).includes(id)));
  const recovered = acceptedProductionTurn(activeDesktop, wake?.messageId);
  assert.ok(toolCall?.id && recovered && recovered.id === wake.turnId
    && activeDesktop.turns[activeDesktop.turns.indexOf(base) + 1]?.id === recovered.id,
    "同一聊天未读回本次制作调用及插件自行启动的下一轮");
  assert.equal(matches.length, 1, "原单元尚无唯一的导演送达回执");
  const [delivery] = matches;
  assert.ok(wake.keys?.includes(delivery.key) && delivery.agentId && delivery.ticket
    && Date.parse(delivery.sentAt) >= switchedAt, "续办回合、原稿和导演送达回执不一致");
  assert.ok(delivery.kind === "director_read" && Date.parse(delivery.readAt) >= Date.parse(delivery.sentAt),
    "现任导演尚未在本人回合打开这份正式原稿");
  const director = await withCodexSession(call => readDirectorTicket(call, binding.eventDirectory, delivery, threadId, switchedAt));
  assert.ok(director.nextActionId, "导演读稿后尚未查到对应的下一项办理");
  Object.assign(check, { status: "verified", step: "完成", baseTurnId: base.id, toolCallId: toolCall.id,
    wakeTurnId: recovered.id, sourceTicket, unitReturnId, deliveryTicket: delivery.ticket,
    agentId: delivery.agentId, directorThreadId: director.threadId, directorTurnId: director.turnId, directorActionId: director.nextActionId });
  return check;
}
