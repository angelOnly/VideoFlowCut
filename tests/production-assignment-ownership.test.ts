import assert from "node:assert/strict";
import test from "node:test";
import type { ProductionAssignment, ProductionCompletionScope, ProjectSnapshot } from "@videocut/contracts";
import { activeProductionAssignments, assignmentCoversScope, assignmentScopesOverlap, resolveAssignmentOwnership } from "../packages/edit-application/src/production-coordination.js";

const frames = (startFrame: number, endFrame: number): ProductionCompletionScope => ({ kind: "frames", startFrame, endFrame });
const objects = (...objectIds: string[]): ProductionCompletionScope => ({ kind: "objects", objectIds });
const beats = (...beatIds: string[]): ProductionCompletionScope => ({ kind: "beats", beatIds });
const snapshot = {
  scenes: [{ id: "A", startFrame: 0, endFrame: 10, narrativeBeatIds: [] },
    { id: "B", startFrame: 10, endFrame: 30, narrativeBeatIds: [] }],
  timeline: { items: [], captions: [], durationInFrames: 30 }, audioCues: [], visualTreatments: [], effectCues: [], cutaways: []
} as unknown as ProjectSnapshot;
const assignment = (assignmentId: string, scope: ProductionCompletionScope, supersedesAssignmentId?: string): ProductionAssignment => ({
  assignmentId, agentId: assignmentId, responsibilities: ["creative_research"], scope, supersedesAssignmentId,
  inputRevision: 1, skillIds: [], operationId: assignmentId
});

test("部分接替后原作者保留原分派，后继只接管指定范围", () => {
  const original = assignment("original", objects("A", "B"));
  const successor = assignment("successor", objects("B"), "original");
  const next = assignment("next", frames(20, 30), "successor");
  const assignments = [original, successor, next];
  const ownership = (scope: ProductionCompletionScope) => resolveAssignmentOwnership(snapshot, assignments, "creative_research", scope);
  assert.deepEqual(ownership(objects("A")), { status: "resolved", assignment: original });
  assert.deepEqual(ownership(frames(10, 20)), { status: "resolved", assignment: successor });
  assert.deepEqual(ownership(frames(20, 30)), { status: "resolved", assignment: next });
  assert.equal(ownership(objects("B")).status, "mixed");
  assert.deepEqual(activeProductionAssignments(snapshot, assignments), assignments);
  assert.equal(resolveAssignmentOwnership(snapshot, assignments, "visual_design", objects("A")).status, "unassigned");
});

test("同一职责的多个接替可用半开帧区间覆盖原分派", () => {
  const original = assignment("original", frames(0, 30));
  const left = assignment("left", frames(0, 10), "original");
  const right = assignment("right", frames(10, 30), "original");
  const assignments = [original, left, right];
  assert.deepEqual(activeProductionAssignments(snapshot, assignments), [left, right]);
  assert.deepEqual(resolveAssignmentOwnership(snapshot, assignments, "creative_research", frames(10, 11)),
    { status: "resolved", assignment: right });
  assert.deepEqual(resolveAssignmentOwnership(snapshot, assignments, "creative_research", frames(0, 30)),
    { status: "mixed", assignments: [left, right] });
});

test("只接替同场的片尾对象时，片头对象依然由原作者负责", () => {
  const project = { ...snapshot, timeline: { ...snapshot.timeline, items: [
    { id: "opening", sceneId: "B", startFrame: 10, endFrame: 20 },
    { id: "ending", sceneId: "B", startFrame: 20, endFrame: 30 }
  ] as ProjectSnapshot["timeline"]["items"] } };
  const original = assignment("original", { kind: "project" });
  const replacement = assignment("replacement", objects("ending"), original.assignmentId);
  const owner = (scope: ProductionCompletionScope) => resolveAssignmentOwnership(project, [original, replacement], "creative_research", scope);
  assert.equal(assignmentScopesOverlap(project, objects("opening"), objects("ending")), false);
  assert.equal(assignmentCoversScope(project, objects("B"), objects("opening", "ending")), true);
  assert.deepEqual(owner(objects("opening")), { status: "resolved", assignment: original });
  assert.deepEqual(owner(objects("ending")), { status: "resolved", assignment: replacement });
  assert.deepEqual(owner(objects("opening", "ending")), { status: "mixed", assignments: [original, replacement] });

  const overlappingItem = { ...project.timeline.items[0]!, id: "overlay", startFrame: 20, endFrame: 30 };
  project.timeline.items.push(overlappingItem);
  const successor = assignment("successor", frames(20, 30), replacement.assignmentId);
  assert.deepEqual(resolveAssignmentOwnership(project, [original, replacement, successor], "creative_research", objects("overlay")),
    { status: "resolved", assignment: original });
});

test("全片创意作者在三拍被接走及后二拍再次接替后仍保留开篇", () => {
  const project = { kind: "project" } as const;
  const original = assignment("original", project);
  const replacement = assignment("replacement", beats("middle", "later", "ending"), original.assignmentId);
  const next = assignment("next", beats("later", "ending"), replacement.assignmentId);
  const full = assignment("full", project, original.assignmentId);
  const owner = (assignments: ProductionAssignment[], scope: ProductionCompletionScope) =>
    resolveAssignmentOwnership(snapshot, assignments, "creative_research", scope);

  assert.deepEqual(owner([original], project), { status: "resolved", assignment: original });
  assert.deepEqual(owner([original, full], project), { status: "resolved", assignment: full });
  assert.deepEqual(activeProductionAssignments(snapshot, [original, full]), [full]);
  assert.deepEqual(owner([original, replacement, next], beats("opening")), { status: "resolved", assignment: original });
  assert.deepEqual(owner([original, replacement, next], beats("middle")), { status: "resolved", assignment: replacement });
  assert.deepEqual(owner([original, replacement, next], beats("later", "ending")), { status: "resolved", assignment: next });
  assert.equal(owner([original, replacement, next], beats("opening", "ending")).status, "mixed");
});
