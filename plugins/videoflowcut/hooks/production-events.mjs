import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { acceptedProductionTurn, verifyProductionThread, wakeProductionSession, withCodexSession } from "./codex-production-session.mjs";
import { continuationPolicy, pluginRootFromModule } from "../scripts/repo-root.mjs";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const continuationDirectory = root => join(root, "production-continuation");
export const bindingPath = (root, sessionId) => join(continuationDirectory(root), `${createHash("sha256").update(sessionId).digest("hex")}.json`);
const deliveryDirectory = (inbox, eventKey) => join(inbox, "deliveries", eventKey);
export const readContinuation = file => readFile(file, "utf8").then(JSON.parse).catch(error => {
  if (error.code !== "ENOENT") throw error;
});

export async function writeContinuation(file, value, once = false) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value), { encoding: "utf8", mode: 0o600 });
  try {
    if (once) await link(temporary, file);
    else await rename(temporary, file);
  } catch (error) {
    if (!once || error.code !== "EEXIST") throw error;
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function acceptSubagentStop(root, binding, event) {
  if (![event.session_id, event.agent_id, event.turn_id].every(value => typeof value === "string" && value)) return;
  const folder = binding?.generation && isAbsolute(binding.eventDirectory ?? "")
    ? join(continuationDirectory(root), binding.generation) : unboundDirectory(root, event.session_id);
  await mkdir(folder, { recursive: true });
  const key = digest([event.session_id, event.agent_id, event.turn_id]);
  await writeContinuation(join(folder, `${key}.json`), {
    key, messageId: randomUUID(), childId: event.agent_id, turnId: event.turn_id, observedAt: new Date().toISOString()
  }, true);
}

const unboundDirectory = (root, sessionId) => join(continuationDirectory(root), "unbound", digest(sessionId));
const unboundRetention = 86_400_000;
let cleanupUnboundAt = 0;

async function expireUnbound(root) {
  const now = Date.now();
  if (now < cleanupUnboundAt) return;
  cleanupUnboundAt = now + 30 * 60_000;
  const parent = join(continuationDirectory(root), "unbound");
  const sessions = await readdir(parent).catch(error => { if (error.code !== "ENOENT") throw error; return []; });
  for (const session of sessions.filter(name => /^[a-f0-9]{64}$/u.test(name))) {
    const directory = join(parent, session);
    const names = await readdir(directory).catch(error => { if (error.code !== "ENOENT") throw error; return []; });
    for (const name of names.filter(name => /^[a-f0-9]{64}\.json$/u.test(name))) {
      const file = join(directory, name);
      const age = await stat(file).catch(error => { if (error.code !== "ENOENT") throw error; });
      if (age && now - age.mtimeMs > unboundRetention) await rm(file, { force: true });
    }
  }
}

export async function rememberAuthorTicketRead(task, ticket, requestMeta, confirmedAgentId) {
  const identity = requestMeta?.["x-codex-turn-metadata"];
  const sessionId = identity?.session_id;
  const childId = identity?.thread_id;
  const turnId = identity?.turn_id;
  if (!task.projectId || !task.runId || !sessionId || !childId || !turnId || sessionId === childId) return;
  const runKey = digest([task.projectId, task.runId]);
  const inbox = join(task.workspace, "production-dispatch", `completion-events-${runKey}`);
  const folder = deliveryDirectory(inbox, digest([sessionId, childId, turnId]));
  await mkdir(folder, { recursive: true });
  await writeContinuation(join(folder, `${digest(ticket)}.json`), {
    ticket, sessionId, childId, turnId, readAt: new Date().toISOString(), agentId: confirmedAgentId
  }, !confirmedAgentId);
}

// 派工正文中的读票参数来自宿主实际交给作者的输入。同回合合并多票时交原宿主对账。
function turnTickets(turn, binding) {
  const ids = new Set();
  for (const item of turn.items ?? []) {
    if (item.type !== "userMessage") continue;
    for (const block of item.content ?? []) {
      if (block.type !== "text") continue;
      for (const matched of block.text.matchAll(/制作票 ([a-zA-Z0-9_-]+)。[^\r\n]*?参数 (\{[^\r\n]*?\}\})。/gu)) {
        let invocation;
        try { invocation = JSON.parse(matched[2]); } catch { continue; }
        if (invocation.task?.projectId === binding.projectId && invocation.task?.runId === binding.runId
          && invocation.command?.action === "read" && invocation.command?.ticket === matched[1]) ids.add(matched[1]);
      }
    }
  }
  return [...ids];
}

async function resolveDelivery(call, binding, event, sessionId) {
  const { thread } = await call("thread/read", { threadId: event.childId, includeTurns: false });
  const child = thread.source?.subAgent?.thread_spawn;
  if (thread.id !== event.childId || thread.sessionId !== sessionId || (thread.parentThreadId ?? child?.parent_thread_id) !== sessionId)
    return { settled: "foreign" };
  const folder = deliveryDirectory(binding.eventDirectory, event.key);
  const names = await readdir(folder).catch(error => { if (error.code === "ENOENT") return []; throw error; });
  const recorded = names.filter(name => /^[a-f0-9]{64}\.json$/u.test(name));
  let tickets = [];
  let turn;
  if (recorded.length) {
    const inputs = await Promise.all(recorded.map(name => readContinuation(join(folder, name))));
    tickets = inputs.flatMap(input => input?.sessionId === sessionId && input.childId === event.childId && input.turnId === event.turnId
      && (!binding.interruptedAt || Date.parse(input.readAt) > Date.parse(binding.interruptedAt))
      && typeof input.ticket === "string" ? [input.ticket] : []);
    if (tickets.length > 1) {
      const response = await call("thread/read", { threadId: event.childId, includeTurns: true });
      turn = response.thread.turns.find(entry => entry.id === event.turnId);
      const delivered = turn ? turnTickets(turn, binding) : [];
      tickets = tickets.filter(ticket => delivered.includes(ticket));
    }
  } else {
    if (binding.interruptedAt) return { unmatched: true };
    const response = await call("thread/read", { threadId: event.childId, includeTurns: true });
    turn = response.thread.turns.find(entry => entry.id === event.turnId);
    if (!turn) return;
    tickets = turnTickets(turn, binding);
    if (!tickets.length && turn.status === "inProgress") return;
  }
  if (tickets.length !== 1) return { unmatched: true };
  return {
    ticket: tickets[0],
    agentId: child?.agent_path ?? thread.id,
    agentUuid: thread.id,
    ...(turn?.status === "failed" ? { failureReason: turn.error?.message || "作者回合失败" } : {})
  };
}

export async function readContinuationStatus(binding, timeout = 3000, view) {
  const url = new URL(`/api/projects/${encodeURIComponent(binding.projectId)}/production-status`, binding.origin);
  url.searchParams.set("runId", binding.runId);
  if (view) url.searchParams.set("view", view);
  const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function claim(path) {
  const database = new DatabaseSync(path);
  try {
    // 与制作驱动沿用相同的进程锁方式。进程退出时由 SQLite 释放。
    database.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
    return database;
  } catch (error) {
    database.close();
    if (error.errcode !== 5) throw error;
  }
}

export async function withBindingLock(path, work) {
  const deadline = Date.now() + 1000;
  for (;;) {
    const lock = claim(`${path}.lock.sqlite`);
    if (lock) {
      try { return await work(await readContinuation(path)); }
      finally { lock.close(); }
    }
    if (Date.now() >= deadline) throw new Error("制作聊天绑定正在更新");
    await delay(25);
  }
}

export async function reportContinuation(binding, controlStatus, details = {}) {
  if (!isAbsolute(binding.eventDirectory ?? "")) return;
  const folder = join(binding.eventDirectory, "host");
  await mkdir(folder, { recursive: true });
  await writeContinuation(join(folder, "status.json"), {
    ...details, projectId: binding.projectId, runId: binding.runId, generation: binding.generation,
    sessionId: binding.sessionId, turnId: details.turnId ?? binding.turnId, dataRoot: details.dataRoot ?? binding.dataRoot,
    authorWake: binding.authorWake ?? "external", stageSignal: binding.stageSignal, nativeWakeReady: binding.nativeWakeReady,
    queueRead: binding.queueRead, queueReads: binding.queueReads, externalStarts: binding.externalStarts ?? 0,
    lastWake: binding.lastWake,
    controlStatus, checkedAt: new Date().toISOString()
  });
}

const checkInterval = 30_000;
const stalledAfter = 180_000;
const terminal = turn => ["completed", "failed"].includes(turn?.status);
const connectionFailure = error => ({
  reasonCode: error.reasonCode ?? "control_unavailable",
  controlStage: error.stage
});

function recordAcceptedWake(state, turnId) {
  state.attempt.turnId = turnId;
  const history = state.keyAttempts ??= {};
  for (const key of state.attempt.keys) {
    if (history[key]?.turnId === turnId) continue;
    history[key] = { turnId, count: (history[key]?.count ?? 0) + 1 };
  }
}

export async function drainContinuation(root, path, sessionId, { now = Date.now(), immediate = false, observer = "mcp",
  policy = cwd => continuationPolicy(pluginRootFromModule(import.meta.url), cwd) } = {}) {
  const binding = await readContinuation(path);
  if (!binding?.generation || binding.sessionId !== sessionId || !isAbsolute(binding.eventDirectory ?? "")) return;
  const folder = join(continuationDirectory(root), binding.generation);
  await mkdir(folder, { recursive: true });
  const lock = claim(join(folder, "processing.sqlite"));
  if (!lock) return;
  try {
    const stateFile = join(folder, "monitor.json");
    const state = await readContinuation(stateFile) ?? {};
    if (!immediate && now < (state.nextCheck ?? 0)) return;
    const currentBinding = async () => {
      const current = await readContinuation(path);
      return current?.generation === binding.generation && current.turnId === binding.turnId;
    };
    if (!await currentBinding()) return;
    const publish = (status, details) => withBindingLock(path, current => {
      if (current?.generation === binding.generation && current.turnId === binding.turnId)
        return reportContinuation(current, status, { observer, dataRoot: root,
          ...(state.lastNativeEvent ? { lastNativeEvent: state.lastNativeEvent } : {}), ...details });
    });
    let work;
    try {
      work = await readContinuationStatus(binding, 3000, "continuation");
      if (work.projectId !== binding.projectId || work.runId !== binding.runId
        || !Array.isArray(work.pending) || !Array.isArray(work.receipts)) throw new Error("Runtime 未返回原制作续办状态");
    } catch (error) {
      await publish("unavailable", { reasonCode: /HTTP 4/iu.test(error.message) ? "status_unavailable" : "runtime_unavailable" });
      throw error;
    }
    if (["completed", "abandoned"].includes(work.runState)) {
      await withBindingLock(path, async current => {
        if (current?.generation === binding.generation && current.turnId === binding.turnId) await rm(path, { force: true });
      });
      return;
    }
    if (work.ownerSessionId && work.ownerSessionId !== sessionId) {
      await publish("unavailable", { reasonCode: "superseded" });
      return;
    }
    const names = (await readdir(folder)).filter(name => /^[a-f0-9]{64}\.json$/u.test(name));
    const files = await Promise.all(names.map(async name => {
      const file = join(folder, name);
      return { file, event: await readContinuation(file) };
    }));
    const recorded = new Set(work.receipts.filter(row => row.completionRecorded).map(row => row.ticket));
    const pending = [];
    for (const { file, event } of files) {
      if (!event || event.settled) continue;
      if (recorded.has(event.delivery?.ticket)) await writeContinuation(file, { ...event, settled: "recorded" });
      else pending.push({ file, event });
    }
    const unbound = unboundDirectory(root, sessionId);
    const waiting = await readdir(unbound).catch(error => { if (error.code !== "ENOENT") throw error; return []; });
    for (const name of waiting.filter(name => /^[a-f0-9]{64}\.json$/u.test(name))) {
      const file = join(unbound, name);
      const event = await readContinuation(file);
      if (!event || now - Date.parse(event.observedAt) > unboundRetention) await rm(file, { force: true });
      else if (!binding.interruptedAt || Date.parse(event.observedAt) > Date.parse(binding.interruptedAt)) pending.push({ file, event, unbound: true });
    }
    state.nextCheck = now + checkInterval;
    const actionable = work.pending.filter(item => item.wakeable !== false);
    if ((binding.authorWake ?? "external") !== "external" || policy(binding.cwd).authorWake !== "external") {
      if (binding.authorWake !== "native" || policy(binding.cwd).authorWake !== "native") return;
      // 结束钩子只证实子回合结束。最终消息由实际收到消息的父回合确认。
      for (const { file, event } of pending) {
        if (!await currentBinding()) return;
        const marks = deliveryDirectory(binding.eventDirectory, event.key);
        const names = await readdir(marks).catch(error => { if (error.code !== "ENOENT") throw error; return []; });
        const reads = await Promise.all(names.filter(name => /^[a-f0-9]{64}\.json$/u.test(name))
          .map(name => readContinuation(join(marks, name))));
        const matches = reads.filter(read => read?.sessionId === sessionId && read.childId === event.childId
          && read.turnId === event.turnId && (!binding.interruptedAt || read.readAt > binding.interruptedAt));
        if (matches.length !== 1 || !matches[0].agentId) continue;
        const { ticket, agentId } = matches[0];
        if (!recorded.has(ticket)) await writeContinuation(join(binding.eventDirectory, `${event.key}.json`), {
          projectId: binding.projectId, runId: binding.runId, ticket, agentId, agentUuid: event.childId,
          nativeEventKey: event.key, agentTurnId: event.turnId, rootSessionId: sessionId, observedAt: event.observedAt
        }, true);
        await writeContinuation(file, { ...event, delivery: { ticket, agentId }, settled: "native_observed" });
      }
      await writeContinuation(stateFile, state);
      return;
    }
    if (!pending.length && !actionable.length) {
      state.observation = undefined;
      state.attempt = undefined;
      state.keyAttempts = undefined;
      await writeContinuation(stateFile, state);
      try {
        await withCodexSession(async call => {
          await verifyProductionThread(call, binding);
        });
        await publish("verified");
      } catch (error) {
        await publish("unavailable", connectionFailure(error));
        throw error;
      }
      return;
    }
    const ready = new Map(actionable.map(item => [item.key, item]));
    try { await withCodexSession(async call => {
      const thread = await verifyProductionThread(call, binding);
      for (const candidate of pending) {
        const { event } = candidate;
        let { file } = candidate;
        if (!event.delivery) {
          // 重启后的未归票事件必须有这次子回合的真实读票标记，旧回合不能借新绑定唤醒。
          if (candidate.unbound) {
            const marks = await readdir(deliveryDirectory(binding.eventDirectory, event.key)).catch(error => {
              if (error.code !== "ENOENT") throw error;
              return [];
            });
            if (!marks.length || binding.interruptedAt) continue;
          }
          const delivery = await resolveDelivery(call, binding, event, sessionId);
          if (!delivery || delivery.unmatched) continue;
          if (delivery.settled) {
            await writeContinuation(file, { ...event, settled: delivery.settled });
            continue;
          }
          if (!await currentBinding()) return;
          event.delivery = delivery;
          if (candidate.unbound) {
            file = join(folder, `${event.key}.json`);
            await writeContinuation(file, event, true);
            await rm(candidate.file, { force: true });
          }
        }
        if (recorded.has(event.delivery.ticket)) {
          await writeContinuation(file, { ...event, settled: "recorded" });
          continue;
        }
        if (!event.inboxWritten) {
          await mkdir(binding.eventDirectory, { recursive: true });
          await writeContinuation(join(binding.eventDirectory, `${event.key}.json`), {
            ...event.delivery, projectId: binding.projectId, runId: binding.runId, nativeEventKey: event.key, observedAt: event.observedAt
          }, true);
          await writeContinuation(file, { ...event, inboxWritten: true });
        }
        state.lastNativeEvent = { key: event.key, ticket: event.delivery.ticket, childId: event.childId, turnId: event.turnId };
        ready.set(`completion:${event.delivery.ticket}`, { ticket: event.delivery.ticket, since: event.observedAt });
      }
      if (!ready.size) return;
      const accepted = acceptedProductionTurn(thread, state.attempt?.id)
        ?? (state.attempt?.turnId ? thread.turns?.find(turn => turn.id === state.attempt.turnId) : undefined);
      if (accepted && accepted.id === binding.turnId && !state.attempt.turnId) {
        recordAcceptedWake(state, accepted.id);
        await writeContinuation(stateFile, state);
        await adoptWake(path, binding, state.attempt);
      }
      if (accepted && accepted.id !== binding.turnId && thread.turns?.at(-1)?.id === accepted.id
        && binding.turnId === state.attempt.baseTurnId) {
        recordAcceptedWake(state, accepted.id);
        await writeContinuation(stateFile, state);
        await adoptWake(path, binding, state.attempt);
        return;
      }
      const trackedTurn = thread.turns?.find(turn => turn.id === binding.turnId);
      const action = trackedTurn?.items?.filter(item => [
        "agentMessage", "mcpToolCall", "dynamicToolCall", "commandExecution", "fileChange", "webSearch"
      ].includes(item.type)).at(-1);
      const fingerprint = digest([binding.turnId, action?.id, action?.status, action?.type === "agentMessage" ? action.text?.length : undefined]);
      const observation = state.observation;
      const previousWait = new Map(observation?.waitingSince ?? []);
      const waitingSince = [...ready].map(([key, item]) => [key, Date.parse(item.since)
        || previousWait.get(key) || (observation?.keys.includes(key) ? observation.since : now)]);
      const since = Math.min(now, ...waitingSince.map(([, firstSeen]) => firstSeen));
      const lastAction = action ? (observation?.fingerprint === fingerprint ? observation.lastAction : now) : undefined;
      state.observation = { keys: [...ready.keys()], waitingSince, since, lastAction, fingerprint };
      const details = { since: new Date(since).toISOString(),
        waitingTickets: [...ready.values()].filter(item => !item.step).map(item => item.ticket).filter(Boolean).slice(0, 8),
        ...(lastAction ? { lastParentActionAt: new Date(lastAction).toISOString() } : {}) };
      if (thread.status.type === "active") {
        const flags = thread.status.activeFlags ?? [];
        const waiting = flags.some(flag => ["waitingOnApproval", "waitingOnUserInput"].includes(typeof flag === "string" ? flag : flag.type));
        await publish(waiting ? "waiting_for_user" : now - Math.max(since, lastAction ?? since) >= stalledAfter ? "stalled" : "active", details);
        return;
      }
      const attempt = state.attempt;
      const keyAttempts = state.keyAttempts ??= Object.fromEntries(attempt?.turnId
        ? attempt.keys.map(key => [key, { turnId: attempt.turnId, count: attempt.count ?? 1 }]) : []);
      for (const key of Object.keys(keyAttempts)) {
        if (!ready.has(key)) delete keyAttempts[key];
      }
      const latest = thread.turns?.at(-1);
      const canRetry = latest?.id === binding.turnId && latest?.status === "failed";
      const eligible = [...ready.keys()].filter(key => {
        const previous = keyAttempts[key];
        return !previous || (canRetry && previous.turnId === latest.id && previous.count < 2);
      });
      // 结果未知时沿用原编号重读，已知结果按原票分别计次。
      const unconfirmed = attempt && !attempt.turnId && attempt.baseTurnId === binding.turnId
        && attempt.keys.some(key => ready.has(key));
      if (!unconfirmed && !eligible.length) {
        await publish(terminal(latest) ? "recovery_failed" : "wake_accepted", details);
        return;
      }
      if (!unconfirmed) {
        const originalEvent = !attempt && pending.find(({ event }) => event.wakeAccepted && event.delivery
          && eligible.includes(`completion:${event.delivery.ticket}`))?.event;
        state.attempt = { id: originalEvent?.messageId ?? randomUUID(), baseTurnId: binding.turnId,
          keys: eligible };
        await writeContinuation(stateFile, state);
      }
      const subjects = [...new Set(state.attempt.keys.map(key => ready.get(key))
        .map(item => item?.unitReturnId ?? item?.ticket ?? item?.jobId).filter(Boolean))].slice(0, 8);
      const mayStart = async () => policy(binding.cwd).authorWake === "external" && await currentBinding();
      if (!await mayStart()) return;
      const result = await wakeProductionSession(async (method, params) => {
        if (method === "turn/start") {
          const allowed = await withBindingLock(path, async current => {
            if (policy(binding.cwd).authorWake !== "external" || current?.generation !== binding.generation || current.turnId !== binding.turnId) return false;
            await writeContinuation(path, { ...current, externalStarts: (current.externalStarts ?? 0) + 1 });
            return true;
          });
          if (!allowed) throw new Error("制作续办策略已切换");
        }
        return call(method, params);
      }, binding, sessionId, state.attempt.id, mayStart, subjects);
      if (result.status === "accepted") {
        recordAcceptedWake(state, result.turnId);
        await writeContinuation(stateFile, state);
        await adoptWake(path, binding, state.attempt, { observer, dataRoot: root, lastNativeEvent: state.lastNativeEvent });
      } else if (result.status === "unavailable" || result.status === "superseded") {
        await publish("unavailable", { ...details, reasonCode: result.status });
      }
    }); } catch (error) {
      await publish("unavailable", connectionFailure(error));
      throw error;
    } finally {
      await writeContinuation(stateFile, state);
    }
  } finally {
    lock.close();
  }
}

async function adoptWake(path, binding, attempt, details) {
  await withBindingLock(path, async current => {
    if (current?.generation !== binding.generation || ![binding.turnId, attempt.turnId].includes(current.turnId)) return;
    const lastWake = { turnId: attempt.turnId, baseTurnId: attempt.baseTurnId, messageId: attempt.id, keys: attempt.keys };
    const updated = { ...current, turnId: attempt.turnId, lastWake,
      previousTurns: [...new Set([...(current.previousTurns ?? []), attempt.baseTurnId])].slice(-32),
      lastProgress: undefined, unchangedStops: 0, stalled: false };
    await writeContinuation(path, updated);
    await reportContinuation(updated, "wake_accepted", details);
  });
}

export async function retryContinuations(root) {
  if (!root) return;
  await expireUnbound(root);
  const folder = continuationDirectory(root);
  const names = await readdir(folder).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const attempts = await Promise.allSettled(names.filter(name => /^[a-f0-9]{64}\.json$/u.test(name)).map(async name => {
    const file = join(folder, name);
    const binding = await readContinuation(file);
    if (binding?.sessionId) await drainContinuation(root, file, binding.sessionId);
  }));
  const failure = attempts.find(attempt => attempt.status === "rejected");
  if (failure) throw failure.reason;
}
