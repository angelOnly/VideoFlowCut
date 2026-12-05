import "../plugins/videoflowcut/scripts/background-processes.mjs";
import { on } from "node:events";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

import { ProductionConnectionError } from "../apps/server/src/production/connection-error.js";
export { ProductionConnectionError } from "../apps/server/src/production/connection-error.js";

export async function withMcpClient<T>(task: { workspace: string; runtimeOrigin?: string }, work: (client: Client) => Promise<T>) {
  const client = new Client({ name: "local-explainer-production", version: "1.0.0" });
  const env = Object.fromEntries(Object.entries({ ...process.env, VIDEOCUT_WORKSPACE: resolve(task.workspace),
    ...(task.runtimeOrigin ? { WEB_ORIGIN: task.runtimeOrigin, VIDEOFLOWCUT_RUNTIME_ORIGIN: task.runtimeOrigin } : {}) })
    .filter((entry): entry is [string, string] => entry[1] !== undefined));
  const transport = new StdioClientTransport({ command: process.execPath,
    args: ["--import", "tsx", "apps/server/src/mcp.ts"], cwd: fileURLToPath(new URL("../", import.meta.url)), env, stderr: "inherit" });
  try {
    await client.connect(transport).catch(error => { throw new ProductionConnectionError("无法连接源码 MCP", { cause: error }); });
    return await work(client);
  } finally { await client.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [workspace, runtimeOrigin] = process.argv.slice(2);
  if (!workspace || !process.send) throw new Error("请从制作聊天使用 withSourceMcp 连接本票工作区");
  const controller = new AbortController();
  process.once("disconnect", () => controller.abort());
  const requests = on(process, "message", { signal: controller.signal });
  try {
    await withMcpClient({ workspace, runtimeOrigin }, async client => {
      for await (const [{ id, command }] of requests) {
        try {
          if (command.method === "close") {
            if (process.connected) process.send!({ id, state: true });
            break;
          }
          // 完整传递 SDK 回执，保留素材、案例与工作台工具返回的图片。
          let result;
          if (command.method === "tools/list") result = await client.listTools(command.params);
          else if (command.method === "tools/call") result = await client.callTool(command.params, CallToolResultSchema);
          else throw new Error("未识别的源码 MCP 请求");
          if (process.connected) process.send!({ id, state: result });
        } catch (error) {
          if (process.connected) process.send!({ id, error: error instanceof Error ? error.message : String(error) });
        }
      }
    });
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    await requests.return?.();
    if (process.connected) process.disconnect();
  }
}
