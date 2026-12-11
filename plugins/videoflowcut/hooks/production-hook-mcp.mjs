import { createRequire } from "node:module";
import { join } from "node:path";
import { pluginRootFromModule, resolveContinuationDataRoot, resolveRepoRoot } from "../scripts/repo-root.mjs";
import { acceptSubagentStop, bindingPath, drainContinuation, readContinuation, retryContinuations } from "./production-events.mjs";

const repo = resolveRepoRoot({ pluginRoot: pluginRootFromModule(import.meta.url) });
const require = createRequire(join(repo, "package.json"));
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { z } = require("zod");
const server = new McpServer({ name: "videoflowcut-continuation", version: "1.0.0" });
const report = error => process.stderr.write(`制作续办待恢复：${error instanceof Error ? error.message : error}\n`);
let root, rootError;
try { root = resolveContinuationDataRoot(pluginRootFromModule(import.meta.url)); }
catch (error) { rootError = error.message; report(error); }

server.registerTool("author_stopped", {
  description: "Codex 原生子代理结束钩子的本机接收入口。按已经绑定的主聊天及原票登记结束事件。",
  inputSchema: { session_id: z.string().min(1), turn_id: z.string().min(1), agent_id: z.string().min(1) }
}, async event => {
  if (!root) return { isError: true, content: [{ type: "text", text: rootError }] };
  const path = bindingPath(root, event.session_id);
  await acceptSubagentStop(root, await readContinuation(path), event);
  try { await drainContinuation(root, path, event.session_id, { immediate: true }); }
  catch (error) { report(error); }
  return { content: [{ type: "text", text: "{}" }] };
});

await server.connect(new StdioServerTransport());

if (root) {
  let polling = false;
  let retryAfter = 0;
  const retry = async () => {
    if (polling || Date.now() < retryAfter) return;
    polling = true;
    try { await retryContinuations(root); }
    catch (error) { retryAfter = Date.now() + 10_000; report(error); }
    finally { polling = false; }
  };
  void retry();
  setInterval(retry, 2000).unref();
}
