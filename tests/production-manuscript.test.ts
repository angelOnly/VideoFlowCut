import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runProcess } from "@videocut/speech";
import { freezeManuscript, manuscriptSchema } from "../scripts/production-manuscript.js";
import { readFrozenAuthorRequest } from "../packages/edit-application/src/opendesign-reference-package.mjs";

test("创意原文及试用交一次，制作请求读同一份冻结原文", async () => {
  const root = await mkdtemp(join(tmpdir(), "vfc-manuscript-"));
  try {
    const body = "先看活动窗。\n\n### 场面 这是创意作者原文\n\n旧层保持，同时看右窗接手。\n";
    const bodyPath = join(root, "unit.md");
    const trialPath = join(root, "trial.mp4");
    await writeFile(bodyPath, body);
    await runProcess("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x64:r=25:d=1", "-c:v", "libx264", trialPath]);
    const unit = { sceneId: "A", unitId: "u", startFrame: 0, endFrame: 25, assetIds: ["site"] };
    const form = manuscriptSchema.parse({ research: [], units: [{
      sceneId: "A", unitId: "u", research: { decisionId: "decision" }, primary: { referenceIndex: 0, startMs: 0, endMs: 1000 },
      template: { templateElements: [{ elementId: "window", kind: "video_slot", sourceRange: { startMs: 0, endMs: 1000 },
        visualDescription: "活动窗持续播放", layout: "右侧", required: true }],
        substitutions: [{ elementId: "window", targetType: "asset", assetId: "site",
          sourceRange: { startMs: 0, endMs: 1000 }, targetRange: { startFrame: 0, endFrame: 25 } }] },
      bodyPath, trialPath, adoptedRelation: "旧层保持，同时看右窗接手。",
      assets: [{ assetId: "site", role: "活动窗", mediaUse: "video_slot", sourceRange: { startMs: 0, endMs: 1000 } }]
    }] });
    const [delivery] = await freezeManuscript(form, { responsibility: "creative_research", inputRevision: 1,
      scope: { kind: "objects", objectIds: ["A"] }, draftUnits: [unit] }, join(root, "frozen"), "creative");
    assert.equal(delivery?.kind, "handoff");
    if (delivery?.kind !== "handoff" || !delivery.data.materialTrial) throw new Error("缺少正式稿");
    assert.equal(delivery.data.body, body);
    assert.deepEqual(delivery.data.template, form.units[0]!.template);
    assert.equal(manuscriptSchema.safeParse({ ...form, units: [{ ...form.units[0], template: undefined }] }).success, false);
    assert.equal(delivery.data.adoptedRelation, "旧层保持，同时看右窗接手。");
    const trialBytes = await readFile(trialPath);
    await rm(trialPath);
    assert.deepEqual(await readFile(delivery.data.materialTrial.path), trialBytes);

    const brief = "## 发给 OD 的完整请求\n\n### 场面 A\n\n按真实时钟做。\n";
    await writeFile(join(root, "brief.md"), brief);
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    const manifest = {
      projectId: "test", revision: 1, briefPath: "brief.md", diagnostics: [], selectedSceneIds: ["A"],
      files: [
        { sourcePath: join(root, "brief.md"), deliveredPath: "brief.md", localReadable: true, sha256: hash(brief), uses: [] },
        { sourcePath: bodyPath, deliveredPath: "unit.md", localReadable: true, sha256: hash(body), uses: [{ kind: "reference", id: "draft" }] }
      ],
      scenes: [{ sceneId: "A", status: "ready" as const, visualPlan: { units: [{ id: "u", title: "试用", startFrame: 0, endFrame: 25,
        mode: "full_reference" as const, creativeDraftId: "draft", manuscriptSha256: hash(body) }] } }]
    };
    const file = join(root, "delivery-manifest.json");
    const result = await readFrozenAuthorRequest(manifest, file);
    assert.ok(result && result.text.endsWith(body));
    assert.equal(result.sha256, hash(result.text));
    await writeFile(bodyPath, "另一份原稿");
    await assert.rejects(readFrozenAuthorRequest(manifest, file), /冻结创意原稿已变化/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
