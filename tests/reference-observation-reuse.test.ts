import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordFramePage } from "../packages/edit-application/src/frame-page-evidence.js";
import { verifyReferenceObservation } from "../packages/edit-application/src/production-unit-handoff.js";

test("同一作者续派可复用原片两遍帧页，其他作者和不同原片不得复用", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "observation-reuse-"));
  try {
    const oldOwner = { projectId: "project", runId: "run", assignmentId: "old", agentId: "author",
      ticket: "old-ticket", revision: 1, sceneId: "scene", unitId: "unit" };
    const page = async (pass: "first" | "reverse") => recordFramePage(workspace, { owner: { ...oldOwner, pass },
      sourceId: "reference", sourceVersion: "source-sha", sourceHash: "actual-hash", range: { start: 0, end: 1000 },
      sampleFps: 1, offset: 0, total: 1, frames: [{ frame: 0 }] });
    const first = await page("first"), reverse = await page("reverse");
    const watch = { mode: "sampled_frames", evidenceRefs: [first, reverse], reverseAudit: { mode: "sampled_frames", evidenceRefs: [reverse] } };
    const draft = { assignmentId: "old", reference: { id: "reference", sourceSha256: "source-sha", startMs: 0, endMs: 1000 },
      template: { research: { watchEvidence: watch } } };
    const reference = { referenceId: "reference", sourceSha256: "source-sha", range: { startMs: 0, endMs: 1000 } };
    const ticket = { requirement: "visual" as const, owner: { ...oldOwner, ticket: "new-ticket", assignmentId: "new", revision: 2 } };
    await verifyReferenceObservation(workspace, watch as never, reference, ticket, draft as never, "author");
    await assert.rejects(verifyReferenceObservation(workspace, watch as never, reference, ticket, draft as never, "other"), /帧页/);
    await assert.rejects(verifyReferenceObservation(workspace, watch as never, { ...reference, sourceSha256: "changed" }, ticket, draft as never, "author"), /帧页/);
  } finally { await rm(workspace, { recursive: true, force: true }); }
});
