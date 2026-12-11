import "../plugins/videoflowcut/scripts/background-processes.mjs";
import { readFile, mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { on } from "node:events";
import { fileURLToPath } from "node:url";
import { authorReturnSchema, commandSchema, taskSchema, type Call, type advanceProduction } from "../apps/server/src/production/coordination.js";
import { driveProduction, type DriverCheckpoint, type DriverSync, type ProductionState } from "./production-driver.js";
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { withMcpClient, ProductionConnectionError } from "./production-source-mcp.js";

export async function coordinateProduction(input: unknown, command: unknown = { action: "open" }) {
  const task = taskSchema.parse(input);
  const cmd = commandSchema.parse(command);
  return callProductionTool<Awaited<ReturnType<typeof advanceProduction>>>(task, "coordinate_production", { task, command: cmd });
}

export async function postProductionAuthorReturn(input: unknown, receipt: unknown) {
  const task = taskSchema.parse(input);
  return callProductionTool(task, "post_production_author_return", authorReturnSchema.omit({ action: true }).parse(receipt));
}

async function callProductionTool<T>(task: ReturnType<typeof taskSchema.parse>, name: string, args: Record<string, unknown>) {
  return withProductionMcp(task, call => call<T>(name, args));
}

type SourceCall = Call & { fromHost: (name: string, args: Record<string, unknown>, meta?: Record<string, unknown>) => Promise<unknown> };

export async function withProductionMcp<T>(task: ReturnType<typeof taskSchema.parse>, body: (call: SourceCall) => Promise<T>) {
  return withMcpClient(task, async mcp => {
    const invoke = async <R>(name: string, args: Record<string, unknown> = {}, meta?: Record<string, unknown>) => {
      const response = await mcp.callTool({ name, arguments: args, _meta: meta }, CallToolResultSchema).catch(error => {
        throw new ProductionConnectionError(`源码 MCP 通信失败 ${name}`, { cause: error });
      });
      const item = (response as CallToolResult).content.find(entry => entry.type === "text");
      if (response.isError) {
        let code: string | undefined;
        try { code = JSON.parse(item?.text ?? "").code; } catch { /* 协议错误可能只有文本。 */ }
        throw Object.assign(new Error(`${name} ${item?.text ?? "缺少回执"}`), { code });
      }
      try { return JSON.parse(item?.text ?? "") as R; }
      catch (error) { throw new ProductionConnectionError(`源码 MCP 回执无法读取 ${name}`, { cause: error }); }
    };
    return body(Object.assign(<R>(name: string, args?: Record<string, unknown>) => invoke<R>(name, args), { fromHost: invoke }));
  });
}

type ContinuationBinding = { status: string; reason?: string; projectId?: string; runId?: string; runtimeOrigin?: string; eventDirectory?: string; taskFile?: string; fullQueue?: boolean };
export type HostProductionState = ProductionState & { continuation?: ContinuationBinding };
type DispatchClaim = { status: "control_receipt"; receipt: unknown };
type Advance = (receipt?: unknown) => Promise<HostProductionState | DispatchClaim>;

function readDriverCheckpoint(database: DatabaseSync, runId: string): DriverCheckpoint | undefined {
  const row = database.prepare("SELECT state_value FROM driver_state WHERE state_key = 'next'").get();
  if (typeof row?.state_value !== "string") return undefined;
  try {
    const saved = JSON.parse(row.state_value) as Partial<DriverCheckpoint> | null;
    if (saved?.schemaVersion === 1 && saved.runId === runId && typeof saved.cursor === "string"
      && /^[a-f0-9]{32}$/u.test(saved.cursor) && typeof saved.revision === "number" && Number.isSafeInteger(saved.revision)
      && typeof saved.lastSuccessfulSyncAt === "string" && typeof saved.lastFullSnapshotAt === "string") return saved as DriverCheckpoint;
  } catch { /* 检查点内容损坏时，从 Run 和正式票据重建快照。 */ }
  return undefined;
}

export async function runProduction(input: unknown, signal?: AbortSignal, serveHost?: (advance: Advance) => Promise<ProductionState>) {
  const parsed = taskSchema.parse(input);
  const task = { ...parsed, workspace: resolve(parsed.workspace) };
  const directory = join(task.workspace, "production-dispatch");
  await mkdir(directory, { recursive: true });
  return withProductionMcp(task, async call => {
    await call("read_runtime_release");
    // 占用单独的数据库，只限制同一任务的驱动。作者回件仍走派工库。
    const start = await call<{ projectId: string; runId: string; continuation?: ContinuationBinding }>(
      "coordinate_production", { task, command: { action: "open" } });
    if (start.continuation) console.error(JSON.stringify({ event: "production_continuation", ...start.continuation }));
    const key = createHash("sha256").update(JSON.stringify([start.projectId, start.runId])).digest("hex");
    const lock = new DatabaseSync(join(directory, `driver-${key}.sqlite`));
    let stateDatabase: DatabaseSync | undefined;
    try {
      lock.exec("BEGIN IMMEDIATE");
      // 长事务保持驱动独占，独立的检查点文件允许每轮提交后立即持久化。
      stateDatabase = new DatabaseSync(join(directory, `driver-state-${key}.sqlite`));
      stateDatabase.exec(`CREATE TABLE IF NOT EXISTS driver_state (
        state_key TEXT PRIMARY KEY, state_value TEXT NOT NULL, updated_at TEXT NOT NULL
      )`);
      const save = stateDatabase.prepare(`INSERT INTO driver_state VALUES ('next', ?, ?)
        ON CONFLICT(state_key) DO UPDATE SET state_value = excluded.state_value, updated_at = excluded.updated_at`);
      const sync: DriverSync = { checkpoint: readDriverCheckpoint(stateDatabase, start.runId),
        save: checkpoint => { save.run(JSON.stringify(checkpoint), checkpoint.lastSuccessfulSyncAt); } };
      const current = { workspace: task.workspace, runtimeOrigin: task.runtimeOrigin, projectId: start.projectId, runId: start.runId };
      const advance: Advance = async (receipt = { action: "next" }) => {
        const { requestMeta, fresh, ...input } = receipt as Record<string, unknown>;
        const command = commandSchema.parse(input);
        if (command.action !== "next" && command.action !== "sent" && command.action !== "progress_sent"
          && command.action !== "unavailable" && command.action !== "agent_completed" && command.action !== "completion_notified"
          && command.action !== "claim_dispatch" && command.action !== "dispatch_result" && command.action !== "readback_reminded")
          throw new Error("制作宿主只领取待办、确认子代理送达或报告无法接续");
        async function processReceipt(connected: SourceCall) {
          if (command.action === "claim_dispatch" || command.action === "dispatch_result") {
            const recorded = await connected.fromHost("coordinate_production", { task: current, command },
              requestMeta as Record<string, unknown> | undefined);
            if (command.action === "claim_dispatch") return { status: "control_receipt" as const, receipt: recorded };
          } else if (command.action !== "next") await connected("coordinate_production", { task: current, command });
          if (command.action === "agent_completed" || command.action === "next" && fresh === true) sync.snapshot = undefined;
          const fullQueue = !sync.snapshot;
          return { ...await driveProduction(connected, current, signal, sync),
            continuation: start.continuation && { ...start.continuation, fullQueue } };
        }
        try { return await processReceipt(call); }
        catch (error) {
          if (!(error instanceof ProductionConnectionError)) throw error;
          signal?.throwIfAborted();
          sync.snapshot = undefined;
          return withProductionMcp(current, async reconnect => {
            await reconnect("read_runtime_release");
            return processReceipt(reconnect);
          });
        }
      };
      return serveHost ? await serveHost(advance) : { ...await driveProduction(call, current, signal, sync), continuation: start.continuation };
    } finally {
      stateDatabase?.close();
      lock.close();
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , taskPath, extra] = process.argv;
  if (!taskPath || extra) throw new Error("用法：npm run production:run -- <任务 JSON>");
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  process.once("SIGTERM", () => controller.abort());
  process.on("message", message => {
    if (message && typeof message === "object" && "action" in message && message.action === "cancel") controller.abort();
  });
  process.once("disconnect", () => controller.abort());
  // 在异步打开项目之前订阅，避免丢失宿主发来的第一张领票请求。
  const requests = process.send ? on(process, "message", { signal: controller.signal }) : undefined;
  try {
    const result = await runProduction(JSON.parse(await readFile(taskPath, "utf8")), controller.signal, requests ? async advance => {
      for await (const [request] of requests) {
        if (!request || typeof request.id !== "number") continue;
        try {
          const state = await advance(request.command);
          process.send!({ id: request.id, state });
          if (state.status !== "awaiting_host" && state.status !== "waiting" && state.status !== "control_receipt") return state;
        } catch (error) {
          process.send!({ id: request.id, error: error instanceof Error ? error.message : String(error) });
        }
      }
      throw new Error("制作聊天已断开，下次从同一任务文件接续");
    } : undefined);
    console.log(JSON.stringify(result));
    if (result.status === "blocked" || result.status === "abandoned") process.exitCode = 2;
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    console.log(JSON.stringify({ status: "paused", taskFile: resolve(taskPath) }));
    process.exitCode = 2;
  } finally {
    await requests?.return?.();
    if (process.connected) process.disconnect();
  }
}
