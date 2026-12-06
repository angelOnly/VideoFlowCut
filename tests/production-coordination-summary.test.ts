import assert from "node:assert/strict";
import { test } from "node:test";
import { productionCoordinationSummary } from "../apps/server/src/production-briefs.js";

test("协调摘要保留单元状态和欠稿范围，不展开固定稿正文", () => {
  const draft = { id: "draft-1", startFrame: 0, endFrame: 40, assets: [{ assetId: "asset-1" }],
    template: { privateOriginal: "完整创意原件" } };
  const status = { projectId: "project-1", revision: 3,
    progress: { state: "active", actionable: [{ code: "UNIT_WAITING_FOR_COMPARISON", sceneId: "scene-1", unitId: "unit-1" }], waiting: [], blocked: [] },
    unitHandoffs: [{ sceneId: "scene-1", unitId: "unit-1", status: "accepted", draft }], files: { exports: [] } };
  const project = { cutaways: [], scenes: [{ id: "scene-1", startFrame: 0, endFrame: 100, assetIds: ["asset-1"] }],
    assets: [{ id: "asset-1" }] };
  const result = productionCoordinationSummary(status as never, { id: "run-1", auditVersion: 2, assignments: [] } as never,
    { readProject: () => ({ snapshot: project }) } as never);
  assert.equal(result.actions[0]?.hasAvailableAssets, true);
  assert.equal(result.sceneHandoffs[0]?.units[0]?.draftId, "draft-1");
  assert.deepEqual(result.sceneHandoffs[0]?.missingDraftRanges, [{ startFrame: 40, endFrame: 100 }]);
  assert.doesNotMatch(JSON.stringify(result), /完整创意原件/);
});
