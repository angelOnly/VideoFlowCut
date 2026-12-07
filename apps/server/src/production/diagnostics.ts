import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

type Target = { projectId?: string; runId?: string; ticket?: string; draftId?: string; revision?: number; jobId?: string };
const calls = new AsyncLocalStorage<{ callId: string; operation: string; target: Target; coveredMs: number; nested?: boolean }>();
const log = (record: Record<string, unknown>) => console.error(JSON.stringify(record));
const errorCode = (error: unknown) => error instanceof Error ? (Reflect.get(error, "code") ?? error.name) : "unknown";

export async function traceProductionCall<T>(operation: string, target: Target, enteredAt: number, work: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  const trace = { callId: randomUUID(), operation, target, coveredMs: 0 };
  let status = "succeeded";
  let errorCategory: unknown;
  try { return await calls.run(trace, work); }
  catch (error) { status = "failed"; errorCategory = errorCode(error); throw error; }
  finally {
    const endedAt = Date.now();
    const executionMs = endedAt - startedAt;
    log({ event: "production_queue", callId: trace.callId, operation, ...target, enteredAt, startedAt, endedAt,
      queueWaitMs: startedAt - enteredAt, executionMs, unclassifiedMs: Math.max(0, executionMs - trace.coveredMs), status, errorCategory });
  }
}

export function observeProductionTarget(target: Target) {
  const trace = calls.getStore();
  if (trace) Object.assign(trace.target, target);
}

export async function productionPhase<T>(phase: string, work: () => T | Promise<T>): Promise<T> {
  const trace = calls.getStore();
  if (!trace) return work();
  const startedAt = Date.now();
  let status = "succeeded";
  let errorCategory: unknown;
  try { return await calls.run({ ...trace, nested: true }, work); }
  catch (error) { status = "failed"; errorCategory = errorCode(error); throw error; }
  finally {
    const durationMs = Date.now() - startedAt;
    // 父阶段已经覆盖子阶段的耗时，外层对账只累计首层阶段。
    if (!trace.nested) trace.coveredMs += durationMs;
    log({ event: "production_phase", callId: trace.callId, operation: trace.operation, ...trace.target,
      phase, startedAt, durationMs, status, errorCategory });
  }
}
