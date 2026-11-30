import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ProductionCompletionScope, ProductionResponsibility } from "@videocut/contracts";
import type { AuthorDelivery, DeliveryResult } from "./production-author-deliveries.js";

export type AuthorProgress = {
  id: string;
  operationId: string;
  revision: number;
  body: string;
  refs?: string[];
  acquisition?: { candidateId: string; sourceRangeMs?: { startMs: number; endMs: number } };
  acquisitionJobId?: string;
  assetId?: string;
  replyToProgressId?: string;
  findingId?: string;
  needsDecision?: boolean;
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
  manuscript?: import("zod").infer<typeof import("./production-manuscript.js").manuscriptSchema>;
  ticket: string;
  supersedes?: string;
  replacesReviewTicketId?: string;
  replacedByReviewTicketId?: string;
  reviewReplacedAt?: string;
  lateReviewReturnedAt?: string;
  sentTo?: string;
  orderErrors?: Record<number, string>;
  reply?: string;
  returnedBy?: string;
  attachments?: string[];
  materialObservation?: { items: Array<{ assetId: string; sourceRangeMs?: { startMs: number; endMs: number };
    observation: string; viewPath?: string }>; needs: string[] };
  deliveries?: AuthorDelivery[];
  deliveryInputs?: Array<AuthorDelivery | { kind: "story" | "scene" | "research" | "handoff"; path: string; researchIndex?: number; phase?: Extract<AuthorDelivery, { kind: "research" }>["phase"] }>;
  remaining?: string[];
  deliveryResults?: Array<DeliveryResult | null>;
  deliveryErrors?: Record<number, string>;
  handling?: Array<{ sceneId: string; unitId: string; resolution:
    { kind: "order"; index: number } | { kind: "ticket"; ticket: string } | { kind: "job"; jobId: string } | { kind: "external"; need: string; attempted: string } }>;
  trialPreparations?: Record<string, { rootStartFrame: number; startFrame: number; endFrame: number }>;
  trialProofs?: Record<string, string>;
  watchedJobs?: string[];
  unavailableReason?: string;
  progress?: AuthorProgress[];
  decidedProgressIds?: string[];
};

/** 事务只跨一次短命令。进程退出即释放锁，等作者期间没有持锁进程。 */
export class HostDispatchLog {
  private readonly db: DatabaseSync;
  constructor(directory: string, private readonly readOnly = false) {
    this.db = new DatabaseSync(join(directory, "host-dispatch.sqlite"), { readOnly });
    try {
      if (!readOnly) this.db.exec(`PRAGMA busy_timeout=10000;
        CREATE TABLE IF NOT EXISTS dispatches (
          run_id TEXT NOT NULL, ticket TEXT PRIMARY KEY, data TEXT NOT NULL
        );
        BEGIN IMMEDIATE`);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  read(ticket: string): HostTicket | undefined {
    const row = this.db.prepare("SELECT data FROM dispatches WHERE ticket=?").get(ticket);
    return row ? JSON.parse(String(row.data)) as HostTicket : undefined;
  }
  list(runKey: string): HostTicket[] {
    return this.db.prepare("SELECT data FROM dispatches WHERE run_id=? ORDER BY rowid")
      .all(runKey).map(row => JSON.parse(String(row.data)) as HostTicket);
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
    const item: HostTicket = { ...order, ticket, supersedes };
    this.db.prepare("INSERT INTO dispatches(run_id,ticket,data) VALUES (?,?,?)").run(runKey, ticket, JSON.stringify(item));
    return item;
  }
  save(item: HostTicket) {
    this.db.prepare("UPDATE dispatches SET data=? WHERE ticket=?").run(JSON.stringify(item), item.ticket);
  }
  replaceReview(runKey: string, order: HostOrder, previous: HostTicket): HostTicket {
    const next = this.issue(runKey, order);
    next.replacesReviewTicketId = previous.ticket;
    this.save(next);
    // 新票和旧票的有效状态在同一事务里提交。
    this.save({ ...previous, replacedByReviewTicketId: next.ticket, reviewReplacedAt: new Date().toISOString() });
    return next;
  }
  commit() { if (!this.readOnly) this.db.exec("COMMIT"); }
  checkpoint() { this.db.exec("COMMIT; BEGIN IMMEDIATE"); }
  close() { this.db.close(); }
}
