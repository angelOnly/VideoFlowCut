import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { ChildProcess } from "node:child_process";
import type { ProductionState } from "./production-driver.js";

type SourceClient = {
  listTools(params?: Parameters<Client["listTools"]>[0]): ReturnType<Client["listTools"]>;
  callTool(params: Parameters<Client["callTool"]>[0]): Promise<import("@modelcontextprotocol/sdk/types.js").CallToolResult>;
};
export function withSourceMcp<T>(task: { workspace: string; runtimeOrigin?: string }, work: (client: SourceClient) => Promise<T>): Promise<T>;
export function startProduction(taskFile: string): {
  next(): Promise<ProductionState>;
  waitForWork(options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<ProductionState>;
  onAgentCompleted(ticket: string, agentId: string, eventId: string, finalMessageReceived?: boolean): Promise<ProductionState>;
  sent(ticket: string, agentId: string): Promise<ProductionState>;
  progressSent(progressId: string, agentId: string): Promise<ProductionState>;
  unavailable(ticket: string, reason: string): Promise<ProductionState>;
  stdout: ChildProcess["stdout"];
  stderr: ChildProcess["stderr"];
  finished: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  cancel(): void;
};
