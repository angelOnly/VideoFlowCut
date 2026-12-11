import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { ProductionCompletionScope, ProductionResponsibility, SkillExecutionReport } from "@videocut/contracts";
import type { AuthorDelivery, DeliveryResult } from "./author-deliveries.js";

import { deviationDecisionSchema, deviationRequestSchema, type DeviationApproval } from "../../../../packages/contracts/src/production-unit-handoff.js";
import type { z } from "zod";

export function completionEventsDirectory(workspace: string, projectId: string, runId: string) {
  const key = createHash("sha256").update(JSON.stringify([projectId, runId])).digest("hex");
  return join(workspace, "production-dispatch", `completion-events-${key}`);
}

export type AuthorProgress = {
  id: string;
  operationId: string;
  revision: number;
  body: string;
  refs?: string[];
  referenceCheck?: { draftId: string; mode: "sampled_frames" | "original_speed"; outcome: "observed" | "confirmed"; playbackExcerpts?: Array<{ range: { startMs: number; endMs: number }; evidenceRef: string; observation: string }> };
  acquisition?: { candidateId: string; sourceRangeMs?: { startMs: number; endMs: number } };
  acquisitionJobId?: string;
  assetId?: string;
  replyToProgressId?: string;
  findingId?: string;
  researchOutcome?: { status: "ready" | "rejected" | "blocked" | "adaptation_pending";
    referenceId: string; sourceSha256: string; range: { startMs: number; endMs: number } };
  needsDecision?: boolean;
  deviationRequest?: z.infer<typeof deviationRequestSchema>;
  sentTo?: string[];
};

export type HostOrder = {
  key: string;
  code: string;
  unitId?: string;
  runId: string;
  revision: number;
  scope: ProductionCompletionScope;
  responsibility?: ProductionResponsibility;
  skills: string[];
  assignmentId?: string;
  agentId?: string;
  needsAssignment: boolean;
  prompt: string;
  context?: unknown;
};

export type HostTicket = HostOrder & {
  unitReturns?: Record<string, { signature: string; operationId: string; receivedAt: string; sceneId: string; unitId: string; start: number; end: number; reply: string }>;
  finalReturnSignature?: string;
  manuscript?: import("zod").infer<typeof import("./manuscript.js").manuscriptSchema>;
  ticket: string;
  supersedes?: string;
  replacesReviewTicketId?: string;
  replacedByReviewTicketId?: string;
  reviewReplacedAt?: string;
  lateReviewReturnedAt?: string;
  createdAt?: string;
  sentAt?: string;
  sentTo?: string;
  completion?: { eventId: string; completedAt: string; finalMessageReceivedAt?: string; reconciledAt?: string;
    outcome?: "completed" | "failed"; reason?: string; notifiedAt?: string;
    nativeTurn?: { sessionId: string; childId: string; turnId: string; at: string } };
  orderErrors?: Record<number, string>;
  reply?: string;
  returnedAt?: string;
  returnedBy?: string;
  attachments?: string[];
  materialObservation?: { items: Array<{ assetId: string; sourceRangeMs?: { startMs: number; endMs: number };
    observation: string; viewPath?: string }>; needs: string[] };
  deliveries?: AuthorDelivery[];
  deliveryInputs?: Array<AuthorDelivery | { kind: "story" | "scene" | "research" | "handoff"; path: string; researchIndex?: number; phase?: Extract<AuthorDelivery, { kind: "research" }>["phase"] }>;
  remaining?: string[];
  deliveryBaseRevisions?: Record<number, number>;
  deliveryResults?: Array<DeliveryResult | null>;
  deliveryErrors?: Record<number, string>;
  handling?: Array<{ sceneId: string; unitId: string; resolution:
    { kind: "order"; index: number } | { kind: "ticket"; ticket: string } | { kind: "job"; jobId: string } | { kind: "external"; need: string; attempted: string } }>;
  trialPreparations?: Record<string, { rootStartFrame: number; startFrame: number; endFrame: number; draftId?: string }>;
  trialProofs?: Record<string, string>;
  trialReadbacks?: Record<string, { agentId: string; readAt: string }>;
  trialReminders?: Record<string, string>;
  trialComparisons?: Record<string, { comparisonReceiptId: string; draftId: string; previewHash: string }>;
  sourceRead?: { agentId: string; childId: string; turnId: string; readAt: string; draftIds: string[] };
  dispatchOwner?: { sessionId: string; generation: string };
  nativeRecipient?: import("../../../../plugins/videoflowcut/scripts/codex-native-history.mjs").NativeDispatchIdentity;
  dispatchAttempt?: { id: string; sessionId: string; generation: string; at: string;
    turnId?: string;
    state: "claimed" | "unknown" | "capacity" | "not_sent"; reason?: string };
  watchedJobs?: string[];
  unavailableReason?: string;
  progress?: AuthorProgress[];
  decidedProgressIds?: string[];
  deviationDecisions?: z.infer<typeof deviationDecisionSchema>[];
};

export class HostDispatchConflict extends Error {
  constructor() { super("制作票据已变化，请从原票读回并重试"); }
}

export class HostDispatchLog {
  private readonly db: DatabaseSync;
  private readonly observed = new Map<string, string>();
  private readonly runs = new Map<string, string>();
  private readonly changes = new Map<string, { runKey?: string; data: string }>();
  constructor(directory: string, private readonly readOnly = false) {
    this.db = new DatabaseSync(join(directory, "host-dispatch.sqlite"), { readOnly });
    try {
      if (!readOnly) this.db.exec(`PRAGMA busy_timeout=10000;
        CREATE TABLE IF NOT EXISTS dispatches (
          run_id TEXT NOT NULL, ticket TEXT PRIMARY KEY, data TEXT NOT NULL
        )`);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  private rows(runKey: string) {
    return this.db.prepare("SELECT ticket,data FROM dispatches WHERE run_id=? ORDER BY rowid")
      .all(runKey) as Array<{ ticket: string; data: string }>;
  }
  fingerprint(runKey: string) {
    return createHash("sha256").update(JSON.stringify(this.rows(runKey))).digest("hex");
  }
  read(ticket: string): HostTicket | undefined {
    const saved = this.changes.get(ticket)?.data;
    if (saved) return JSON.parse(saved) as HostTicket;
    const row = this.db.prepare("SELECT data FROM dispatches WHERE ticket=?").get(ticket);
    if (!row) return;
    const data = String(row.data);
    this.observed.set(ticket, data);
    return JSON.parse(data) as HostTicket;
  }
  list(runKey: string): HostTicket[] {
    const rows = this.rows(runKey);
    this.runs.set(runKey, JSON.stringify(rows));
    for (const row of rows) this.observed.set(row.ticket, row.data);
    return [...rows.map(row => this.changes.get(row.ticket)?.data ?? row.data),
      ...[...this.changes.values()].filter(change => change.runKey === runKey).map(change => change.data)]
      .map(data => JSON.parse(data) as HostTicket);
  }
  progressTickets(runKey: string): HostTicket[] {
    return this.db.prepare(`SELECT data FROM dispatches WHERE run_id=?
      AND (json_array_length(data, '$.progress')>0 OR json_array_length(data, '$.decidedProgressIds')>0) ORDER BY rowid`)
      .all(runKey).map(row => JSON.parse(String(row.data)) as HostTicket);
  }
  assignmentForKey(runKey: string, key: string): string | undefined {
    const row = this.db.prepare(`SELECT json_extract(data, '$.assignmentId') AS assignmentId FROM dispatches
      WHERE run_id=? AND json_extract(data, '$.key')=?`).get(runKey, key);
    return typeof row?.assignmentId === "string" ? row.assignmentId : undefined;
  }
  keyFor(ticket: string): string | undefined {
    const row = this.db.prepare("SELECT run_id FROM dispatches WHERE ticket=?").get(ticket);
    return row && String(row.run_id);
  }
  related(ticket: string): HostTicket[] {
    const key = this.keyFor(ticket);
    return key ? this.list(key) : [];
  }
  issue(runKey: string, order: HostOrder, supersedes?: string): HostTicket {
    const ticket = randomUUID();
    const item: HostTicket = { ...order, ticket, supersedes, createdAt: new Date().toISOString() };
    this.changes.set(ticket, { runKey, data: JSON.stringify(item) });
    return item;
  }
  save(item: HostTicket) {
    this.changes.set(item.ticket, { runKey: this.changes.get(item.ticket)?.runKey, data: JSON.stringify(item) });
  }
  replaceReview(runKey: string, order: HostOrder, previous: HostTicket): HostTicket {
    const next = this.issue(runKey, order);
    next.replacesReviewTicketId = previous.ticket;
    this.save(next);
    // 新票和旧票的有效状态在同一事务里提交。
    this.save({ ...previous, replacedByReviewTicketId: next.ticket, reviewReplacedAt: new Date().toISOString() });
    return next;
  }
  commit() {
    if (this.readOnly || !this.changes.size) return;
    // 仅在提交票据时持有 SQLite 写锁。文件和外部工具在事务外运行。
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const [key, observed] of this.runs) {
        if (JSON.stringify(this.rows(key)) !== observed) throw new HostDispatchConflict();
      }
      for (const [ticket, { runKey, data }] of this.changes) {
        if (runKey) this.db.prepare("INSERT INTO dispatches(run_id,ticket,data) VALUES (?,?,?)").run(runKey, ticket, data);
        else if (!this.db.prepare("UPDATE dispatches SET data=? WHERE ticket=? AND data=?")
          .run(data, ticket, this.observed.get(ticket) ?? null).changes) throw new HostDispatchConflict();
      }
      for (const key of this.runs.keys()) this.runs.set(key, JSON.stringify(this.rows(key)));
      for (const [ticket, { data }] of this.changes) this.observed.set(ticket, data);
      this.db.exec("COMMIT");
      this.changes.clear();
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  checkpoint() { this.commit(); }
  close() { this.db.close(); }
}

export function readDeviationApprovals(log: HostDispatchLog, run: SkillExecutionReport, progressIds: readonly string[]): DeviationApproval[] {
  const tickets = log.list(JSON.stringify([run.projectId, run.id]));
  const approvals: DeviationApproval[] = [];
  for (const progressId of new Set(progressIds)) {
    const requestTicket = tickets.find(ticket => ticket.runId === run.id && ticket.responsibility === "creative_research"
      && ticket.sentTo && !ticket.unavailableReason && ticket.progress?.some(progress => progress.id === progressId && progress.needsDecision));
    const request = deviationRequestSchema.safeParse(requestTicket?.progress?.find(progress => progress.id === progressId)?.deviationRequest);
    const decisionTicket = tickets.find(ticket => ticket.runId === run.id && ticket.responsibility === "director"
      && ticket.sentTo && ticket.sentTo === ticket.returnedBy && ticket.reply && !ticket.unavailableReason
      && ticket.decidedProgressIds?.includes(progressId) && ticket.deviationDecisions?.some(item => item.progressId === progressId));
    const decision = deviationDecisionSchema.safeParse(decisionTicket?.deviationDecisions?.find(item => item.progressId === progressId));
    if (!request.success || !decision.success || decision.data.outcome !== "approved" || !requestTicket?.assignmentId
      || !decisionTicket?.assignmentId || !decisionTicket.sentTo) continue;
    approvals.push({ request: request.data, decision: decision.data, projectId: run.projectId, runId: run.id,
      creativeAssignmentId: requestTicket.assignmentId, directorAssignmentId: decisionTicket.assignmentId,
      directorAgentId: decisionTicket.sentTo, requestTicket: requestTicket.ticket, decisionTicket: decisionTicket.ticket });
  }
  return approvals;
}
