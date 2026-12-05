import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpContext } from "./mcp/context.js";
import { registerMcpTools } from "./mcp/registry.js";

const server = new McpServer({ name: "video-editor-mcp", version: "0.1.0" });
registerMcpTools(server, createMcpContext());

const transport = new StdioServerTransport();

/** CommonJS 发行构建不能保留顶层 await；开发与发行都从同一启动函数连接 stdio。 */
async function startMcpServer(): Promise<void> {
  await server.connect(transport);
  console.error("video-editor-mcp 已通过 stdio 启动");
}

void startMcpServer().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
