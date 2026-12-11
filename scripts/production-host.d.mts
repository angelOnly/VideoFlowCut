import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { ChildProcess } from "node:child_process";
import type { HostProductionState as ProductionState } from "./run-explainer-production.js";
import type { CompletionNotification } from "../apps/server/src/production/coordination.js";

type SourceClient = {
  listTools(params?: Parameters<Client["listTools"]>[0]): ReturnType<Client["listTools"]>;
  callTool(params: Parameters<Client["callTool"]>[0]): Promise<import("@modelcontextprotocol/sdk/types.js").CallToolResult>;
};
export function withSourceMcp<T>(task: { workspace: string; runtimeOrigin?: string }, work: (client: SourceClient) => Promise<T>): Promise<T>;
export function readProductionTicket(task: { workspace: string; projectId: string; runId: string; runtimeOrigin?: string },
  ticket: string, requestMeta?: Record<string, unknown>, options?: { view?: "original_only"; draftId?: string; unitReturnId?: string }): ReturnType<SourceClient["callTool"]>;
export function callProductionTicket(task: { workspace: string; projectId: string; runId: string; runtimeOrigin?: string },
  command: Record<string, unknown>, requestMeta?: Record<string, unknown>): ReturnType<SourceClient["callTool"]>;
export function startProduction(taskFile: string, options?: { notifyCompletion?: (event: CompletionNotification) => Promise<void> }): {
  next(options?: { fresh?: boolean }): Promise<ProductionState>;
  waitForWork(options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<ProductionState>;
  onAgentCompleted(ticket: string, agentId: string, eventId: string, finalMessageReceived?: boolean, failureReason?: string): Promise<ProductionState>;
  completionNotified(event: Pick<CompletionNotification, "ticket" | "eventId" | "finalMessageReceived">): Promise<ProductionState>;
  sent(ticket: string, agentId: string, attemptId?: string): Promise<ProductionState>;
  claimDispatch(ticket: string, attemptId: string, requestMeta: Record<string, unknown>, replacesGeneration?: string): Promise<unknown>;
  dispatchResult(ticket: string, attemptId: string, outcome: "capacity" | "not_sent" | "unknown",
    requestMeta: Record<string, unknown>, reason?: string): Promise<ProductionState>;
  readbackReminded(ticket: string, key: string, agentId: string): Promise<ProductionState>;
  progressSent(progressId: string, agentId: string): Promise<ProductionState>;
  unavailable(ticket: string, reason: string): Promise<ProductionState>;
  stdout: ChildProcess["stdout"];
  stderr: ChildProcess["stderr"];
  finished: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  cancel(): void;
};
