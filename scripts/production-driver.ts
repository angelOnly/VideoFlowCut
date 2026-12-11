import { createHash } from "node:crypto";
import type { Call, CompletionNotification, DispatchTicket, HostWait } from "../apps/server/src/production/coordination.js";
import { ProductionConnectionError } from "../apps/server/src/production/connection-error.js";

type Queue = {
  cursor?: string; revision?: number;
  hostWait?: HostWait;
  projectId: string; runId: string; runStatus: string; finalRevision?: number; deliveryArtifactId?: string;
  dispatches: DispatchTicket[]; outstanding: Array<DispatchTicket & {
    authorWork?: { status: string; reason?: string; pendingUnits: Array<{ sceneId: string; unitId: string; startFrame: number; endFrame: number }> };
  }>; unavailable: DispatchTicket[];
  dispatchNext?: DispatchTicket | null;
  deferred?: Array<{ ticket: string; blockingTicket?: string; reason: string }>;
  authorReadbacks?: Array<{ key: string; ticket: string; agentId: string; draftId: string; jobId: string; wakeable: boolean }>;
  progressDispatches?: Array<{ progressId: string; agentId: string; message: string; needsDecision: boolean }>;
  progress?: Array<{ id: string; decisionPending: boolean }>;
  pendingOrders: Array<{ sourceTicket: string; deliveryIndex: number }>;
  pendingReconciliations: string[]; pendingNotifications: string[]; pendingUnitNotifications?: Array<{ sourceTicket: string; unitReturnId: string }>;
  directorHandover?: Array<{ sourceTicket: string; unitReturnId?: string; previousNotice: string; previousAgent?: string }>;
  pendingCompletionNotifications?: Array<CompletionNotification & { waitingJobIds: string[] }>;
  incompleteAuthorReturns?: CompletionNotification[];
  directorResults: Array<{ ticket: string; result: unknown }>;
  director?: { agentId: string; assignmentId: string };
  jobReceipts: Array<{ jobId: string; ticket: string; scope: DispatchTicket["scope"]; required?: boolean; watched: boolean }>;
  stageSequences: Record<string, number>;
  waiting: Array<{ jobId: string; status: string; required?: boolean; scope?: DispatchTicket["scope"] }>;
  draftGaps?: Array<{ sceneId: string; startFrame: number; endFrame: number }>;
  actions: unknown[]; blocked: unknown[];
};

export type DriverCheckpoint = {
  schemaVersion: 1; runId: string; cursor: string; revision: number;
  lastSuccessfulSyncAt: string; lastFullSnapshotAt: string;
};

export type DriverSync = {
  snapshot?: { queue: Queue; fullSnapshotAt: string };
  checkpoint?: DriverCheckpoint;
  save: (checkpoint: DriverCheckpoint) => void;
};

type Unchanged = { unchanged: true; projectId: string; runId: string; revision: number; cursor: string };

export async function driveProduction(call: Call, task: Record<string, unknown>, signal?: AbortSignal, sync?: DriverSync) {
  const coordinate = <T>(command: Record<string, unknown>) => call<T>("coordinate_production", { task, command });
  const resume = (result: unknown) => coordinate<DispatchTicket>({ action: "resume_director",
    operationId: createHash("sha256").update(JSON.stringify(result)).digest("hex"), result });
  for (;;) {
    signal?.throwIfAborted();
    let cached = sync?.snapshot;
    const after = cached?.queue.cursor;
    let response = await coordinate<Queue | Unchanged>({ action: "next", ...(after ? { after } : {}) });
    if ("unchanged" in response && (!cached || response.cursor !== after || response.runId !== cached.queue.runId
      || response.projectId !== cached.queue.projectId || response.revision !== cached.queue.revision)) {
      if (sync) sync.snapshot = undefined;
      cached = undefined;
      response = await coordinate<Queue>({ action: "next" });
    }
    const queue = "unchanged" in response ? cached?.queue : response;
    if (!queue || (task.runId && queue.runId !== task.runId) || (task.projectId && queue.projectId !== task.projectId)
      || !Array.isArray(queue.dispatches) || !Array.isArray(queue.pendingReconciliations) || !Array.isArray(queue.jobReceipts)) {
      if (sync) sync.snapshot = undefined;
      throw new Error("制作摘要缺失或与当前任务不符");
    }
    const fullSnapshotAt = "unchanged" in response && cached ? cached.fullSnapshotAt : new Date().toISOString();
    // 本轮写入及读回均成功后才推进游标。进程重启时先读完整摘要。
    const consumed = <T>(result: T): T => {
      if (sync && queue.cursor && typeof queue.revision === "number") {
        const previous = sync.checkpoint;
        if (previous?.runId !== queue.runId || previous.cursor !== queue.cursor || previous.revision !== queue.revision) {
          const checkpoint: DriverCheckpoint = { schemaVersion: 1, runId: queue.runId, cursor: queue.cursor, revision: queue.revision,
            lastSuccessfulSyncAt: new Date().toISOString(), lastFullSnapshotAt: fullSnapshotAt };
          sync.save(checkpoint);
          sync.checkpoint = checkpoint;
        }
        // 即使游标相同也办理完整摘要中的原票，检查点不等于宿主已送达。
        sync.snapshot = { queue, fullSnapshotAt };
      }
      return result;
    };
    const target = { project_id: queue.projectId };
    if (queue.runStatus === "completed") {
      const delivery = await call<{ status: string; artifactId: string; finalRevision: number; filePath: string; fileHash: string }>(
        "read_production_delivery", { ...target, run_id: queue.runId });
      if (delivery.status !== "completed") throw new Error("制作成片状态已变化");
      const { editorUrl } = await call<{ editorUrl: string }>("get_editor_url",
        { ...target, production_run_id: queue.runId, revision: delivery.finalRevision });
      return consumed({ ...delivery, status: "completed" as const, projectId: queue.projectId, runId: queue.runId,
        editorUrl: editorUrl + "#production-delivery" });
    }
    if (queue.runStatus === "abandoned") return consumed({ status: "abandoned" as const, projectId: queue.projectId, runId: queue.runId });
    const jobs = new Map(queue.waiting.map(job => [job.jobId, job]));
    const jobResults = [];
    const receipts = new Map(queue.jobReceipts.map(entry => [entry.jobId, entry]));
    const receiptIds = [...receipts.keys()];
    const jobStates = new Map<string, { id: string; status?: string; kind?: string; error?: string }>();
    for (let offset = 0; offset < receiptIds.length; offset += 100) {
      const batch = await call<Array<{ id: string; status?: string; kind?: string; error?: string }>>(
        "track_jobs", { job_ids: receiptIds.slice(offset, offset + 100) });
      for (const job of batch) jobStates.set(job.id, job);
    }
    for (const receipt of receipts.values()) {
      const job = jobStates.get(receipt.jobId);
      if (!job?.status || !job.kind) throw new Error(`无法读取原任务 ${receipt.jobId}：${job?.error ?? "缺少回执"}`);
      const watch = jobs.get(receipt.jobId);
      jobs.set(receipt.jobId, { jobId: receipt.jobId, status: job.status,
        required: watch?.required ?? receipt.required ?? true, scope: watch?.scope ?? receipt.scope });
      if (!receipt.watched && ["queued", "running"].includes(job.status))
        await coordinate({ action: "watch_returned_job", ticket: receipt.ticket, jobId: receipt.jobId });
      if (job.kind === "motion_authoring") {
        const afterSequence = queue.stageSequences[receipt.jobId] ?? 0;
        const stage = await call<{ sequence: number; authoring?: { receipts?: unknown[] } }>("wait_motion_authoring",
          { ...target, job_id: receipt.jobId, after_sequence: afterSequence, timeout_ms: 0 });
        if (stage.sequence > afterSequence && stage.authoring?.receipts?.length)
          jobResults.push({ jobId: receipt.jobId, ticket: receipt.ticket, scope: receipt.scope,
            stageSequence: stage.sequence, authoring: stage.authoring });
      }
      if (!["queued", "running", "pending"].includes(job.status)) {
        const readback = job.kind === "export" ? await call("track_export", { ...target, job_id: receipt.jobId })
          : await call<{ status: string; kind: string; result?: unknown; error?: string }>("track_job", { job_id: receipt.jobId })
            .then(({ status, kind, result, error }) => ({ status, kind, result, error }));
        jobResults.push({ ...receipt, readback });
      }
    }
    const targetRun = { projectId: queue.projectId, runId: queue.runId };
    for (const { sourceTicket, unitReturnId } of queue.pendingUnitNotifications ?? [])
      await coordinate({ action: "notify", sourceTicket, unitReturnId });
    for (const sourceTicket of queue.pendingNotifications) await coordinate({ action: "notify", sourceTicket });
    for (const order of queue.pendingOrders) {
      try { await coordinate({ action: "issue", ...order }); }
      catch (error) {
        if (error instanceof ProductionConnectionError) throw error;
        await coordinate({ action: "reject_order", ...order, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    if (queue.pendingOrders.length || queue.pendingNotifications.length || queue.pendingUnitNotifications?.length) {
      consumed(undefined);
      continue;
    }
    const busy = new Map<string | undefined, Queue["outstanding"][number]>(queue.outstanding
      .filter(t => t.authorWork?.status !== "paused").map(t => [t.agentId, t]));
    const dispatches = queue.dispatches;
    const deferredDispatches = queue.deferred ?? [];
    for (const ticket of dispatches) if (ticket.agentId) busy.set(ticket.agentId, ticket);
    if (dispatches.length || deferredDispatches.length) console.error(JSON.stringify({ event: "production_dispatch_batch", ...targetRun,
      count: dispatches.length, available: dispatches.map(({ ticket, responsibility, assignmentId, agentId, scope, dispatchWaitMs, hostAction }) =>
        ({ ticket, responsibility, assignmentId, agentId, scope, dispatchWaitMs, hostAction })), deferred: deferredDispatches }));
    // 已登记单元与新签票可先送达。对账一张后重新领取新增通知。
    if (!dispatches.length && queue.pendingReconciliations.length) {
      await coordinate({ action: "reconcile", ticket: queue.pendingReconciliations[0] });
      consumed(undefined);
      continue;
    }
    const progressDispatches = queue.progressDispatches ?? [];
    // 共享原件不占业务委托席位。待决事项才在导演空闲时续接一张决策票。
    const completionNotifications = queue.pendingCompletionNotifications ?? [];
    if (completionNotifications.some(event => event.projectId !== queue.projectId || event.runId !== queue.runId))
      throw new Error("作者完成通知与当前制作不符");
    const hostWork = { ...targetRun, hostWait: queue.hostWait, dispatches, progressDispatches, completionNotifications, outstanding: queue.outstanding,
      dispatchNext: queue.dispatchNext ?? dispatches[0] ?? null, authorReadbacks: queue.authorReadbacks ?? [],
      dispatchDiagnostics: { deferredCount: deferredDispatches.length, deferredDispatches }, waiting: [...jobs.values()] };
    const directorFailure = queue.unavailable.find(t => t.responsibility === "director"
      && (!queue.director || t.assignmentId === queue.director.assignmentId));
    if (directorFailure) {
      // 宿主已办理导演接替时，先送新导演票，再由其接回项目中的原件。
      const replacement = dispatches.find(t => t.responsibility === "director" && t.assignmentId !== directorFailure.assignmentId);
      if (replacement) return consumed({ status: "awaiting_host" as const, ...hostWork, dispatches: [replacement] });
      return consumed({ status: "blocked" as const, ...hostWork, reason: directorFailure.unavailableReason, ticket: directorFailure.ticket });
    }
    const activeJobs = [...jobs.values()].filter(job => ["queued", "running", "pending"].includes(job.status));
    const pendingJob = activeJobs.some(job => job.required !== false && (!job.scope || job.scope.kind === "project"));
    if (queue.director && !busy.has(queue.director.agentId)) {
      const settled = queue.waiting.filter(job => !["queued", "running", "pending"].includes(job.status));
      const results: unknown[] = [...(queue.progress ?? []).filter(entry => entry.decisionPending).map(entry => ({
        progressId: entry.id, instruction: "读回当前制作状态中的原件及各作者的回复，由你决定是否续派。"
      })), ...(queue.directorHandover?.length ? [{ directorHandover: queue.directorHandover }] : []),
      ...queue.directorResults, ...jobResults, ...(queue.incompleteAuthorReturns ?? []),
        ...queue.unavailable.filter(t => t.responsibility !== "director").map(t => ({
          ticket: t.ticket, assignmentId: t.assignmentId, agentId: t.agentId, reason: t.unavailableReason
        }))];
      for (const job of settled.filter(job => !queue.jobReceipts.some(r => r.jobId === job.jobId)))
        results.push({ job, readback: await call("track_job", { job_id: job.jobId }) });
      const unsigned = queue.draftGaps ?? [];
      if (unsigned.length) results.push({ draftGaps: unsigned });
      const gaps = { actions: queue.actions, blocked: queue.blocked };
      // 局部依赖由制作进度按 scope 过滤。无可办事项时继续跟踪正在运行的作业。
      if (!queue.outstanding.length && !queue.dispatches.length && !deferredDispatches.length && !pendingJob
        && (queue.actions.length || queue.blocked.length || !activeJobs.length)) results.push(gaps);
      let scheduled = false;
      for (const result of results) {
        const ticket = await resume(result);
        if (!ticket.sent && !ticket.unavailableReason) { scheduled = true; break; }
      }
      if (scheduled) {
        consumed(undefined);
        continue;
      }
      if (results.includes(gaps) && !progressDispatches.length) return consumed({ status: "blocked" as const, ...hostWork, ...gaps });
    }
    return consumed({ status: dispatches.length || progressDispatches.length || hostWork.authorReadbacks.some(item => item.wakeable)
      ? "awaiting_host" as const : "waiting" as const, ...hostWork });
  }
}
export type ProductionState = Awaited<ReturnType<typeof driveProduction>>;
