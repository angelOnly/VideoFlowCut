import { fullReferenceDraftSections } from "../packages/contracts/src/production-unit-handoff.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, stat, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { runProcess } from "@videocut/speech";
import { freezeManuscript, manuscriptSchema } from "../apps/server/src/production/manuscript.js";
import { readFrozenAuthorRequest, templateReplicationIssues } from "../packages/edit-application/src/opendesign-reference-package.mjs";

test("创意原文及试用交一次，制作请求读同一份冻结原文", async () => {
  const root = await mkdtemp(join(tmpdir(), "vfc-manuscript-"));
  try {
    const body = fullReferenceDraftSections.filter(section => section !== "A. 原片研究记录")
      .map(section => `## ${section}\n\n本用例的正式记录。\n\n`).join("") + "## A. 原片研究记录\n\n以下为原片采用区间的连续观察。\n\n### A2. 原片独立对象清单\n\nwindow：右侧活动窗。\n\n### A3. 原片逐拍状态时间轴\n\n400 ms：右侧活动窗持续播放。\n";
    const bodyPath = join(root, "unit.md");
    const trialPath = join(root, "trial.mp4");
    await writeFile(bodyPath, body);
    await runProcess("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x64:r=25:d=1", "-c:v", "libx264", trialPath]);
    const unit = { sceneId: "A", unitId: "u", startFrame: 0, endFrame: 25, assetIds: ["site"] };
    const fingerprint = createHash("sha256").update(await readFile(trialPath)).digest("hex");
    const sourceRange = { startMs: 0, endMs: 1000 };
    const form = manuscriptSchema.parse({ research: [], units: [{
      sceneId: "A", unitId: "u", research: { decisionId: "decision" }, primary: { referenceIndex: 0, startMs: 0, endMs: 1000 },
      template: { schemaVersion: 2,
        research: { referenceId: "ref", sourceSha256: fingerprint, sourceRange,
          watchEvidence: { mode: "original_speed", watchedRanges: [sourceRange], observations: [{ sourceMs: 400, observation: "活动窗" }], evidenceRefs: ["原片"],
            reverseAudit: { watchedRanges: [sourceRange], evidenceRefs: ["原片"], reconciled: true, observations: [
              { sourceMs: 600, observation: "测试输入，窗口仍在播放", relatedElementIds: ["window"], finding: "no_change" }] } },
          researchConclusion: "右侧活动窗持续播放" },
        relations: [], migrationReview: { authorConclusion: "ready", conclusion: "连续观看通过",
          preservedElementIds: ["window"], unresolvedElements: [], trialEvidence: { path: trialPath, sha256: fingerprint,
            coveredRange: { startFrame: 0, endFrame: 25 } } },
        templateElements: [{ elementId: "window", kind: "video_slot", sourceRange: { startMs: 0, endMs: 1000 },
        visualRole: "活动窗", visualDescription: "活动窗持续播放", layout: "右侧", required: true }],
        substitutions: [{ elementId: "window", targetType: "asset", assetIds: ["site"], preservedRole: "活动窗", adaptation: "实拍替换",
          sourceRanges: [{ ...sourceRange, assetId: "site" }], targetRange: { startFrame: 0, endFrame: 25 } }] },
      bodyPath, trialPath, adoptedRelation: "旧层保持，同时看右窗接手。",
      assets: [{ assetId: "site", role: "活动窗", mediaUse: "video_slot", sourceRange: { startMs: 0, endMs: 1000 } }]
    }] });
    const [delivery] = await freezeManuscript(form, { responsibility: "creative_research", inputRevision: 1,
      scope: { kind: "objects", objectIds: ["A"] }, draftUnits: [unit] }, join(root, "frozen"), "creative", 25);
    assert.equal(delivery?.kind, "handoff");
    if (delivery?.kind !== "handoff" || !delivery.data.materialTrial) throw new Error("缺少正式稿");
    assert.equal(delivery.data.body, body);
    assert.equal(delivery.data.template.schemaVersion, 2);
    assert.deepEqual(delivery.data.template.research, form.units[0]!.template.research);
    assert.notEqual(delivery.data.materialTrial.path, trialPath);
    assert.deepEqual(delivery.data.template.migrationReview.trialEvidence, {
      ...form.units[0]!.template.migrationReview.trialEvidence, path: delivery.data.materialTrial.path
    });
    assert.equal(form.units[0]!.template.migrationReview.trialEvidence?.path, trialPath);
    assert.equal(manuscriptSchema.safeParse({ ...form, units: [{ ...form.units[0], template: undefined }] }).success, false);
    assert.equal(delivery.data.adoptedRelation, "旧层保持，同时看右窗接手。");
    const refreeze = (candidate: typeof form, fps: number) => freezeManuscript(candidate, {
      responsibility: "creative_research", inputRevision: 1, scope: { kind: "objects", objectIds: ["A"] }, draftUnits: [unit]
    }, join(root, "frozen"), "creative", fps);
    const [tooShort] = await refreeze(form, 24);
    assert.ok(tooShort?.kind === "handoff" && "manuscriptError" in tooShort.data);
    assert.match(tooShort.data.manuscriptError ?? "", /时长不足/u);
    // 夹具的观察和 E 都是显式作者输入；拒收或冻结时均不应代填质量判断。
    const unitTemplate = form.units[0]!.template;
    const blockedResearch = structuredClone(form);
    blockedResearch.research.push({ key: "study", study: { choice: "参考", why: "用途", sceneIds: ["A"], outcome: "researched",
      sources: [], layers: { overallVisual: { state: "pending" }, sceneComposition: { state: "pending" }, motionMechanisms: { state: "pending" } },
      blockingQuestions: ["关键动作待核"] } });
    blockedResearch.units[0]!.research = { key: "study" };
    const blockedResults = await refreeze(blockedResearch, 25);
    const blockedUnit = blockedResults.find(entry => entry.kind === "handoff");
    assert.ok(blockedUnit?.kind === "handoff" && blockedUnit.data.manuscriptError?.includes("blockingQuestions"));
    assert.deepEqual(blockedResearch.research[0]?.study.blockingQuestions, ["关键动作待核"]);
    for (const field of ["authorConclusion", "conclusion", "preservedElementIds", "unresolvedElements"]) {
      const incomplete = structuredClone(form);
      Reflect.deleteProperty(incomplete.units[0]!.template.migrationReview, field);
      assert.equal(manuscriptSchema.safeParse(incomplete).success, false, field);
    }
    for (const state of ["blocked", "adaptation_pending"] as const) {
      const incomplete = structuredClone(form);
      incomplete.units[0]!.template.migrationReview.authorConclusion = state;
      const [result] = await refreeze(incomplete, 25);
      assert.ok(result?.kind === "handoff" && result.data.manuscriptError?.includes("阶段进展"));
    }
    const incomplete = structuredClone(form);
    const review = incomplete.units[0]!.template.migrationReview;
    review.unresolvedElements.push({ elementId: "window", reason: "缺尾段", impact: "看不清出口", nextAction: "request_assets" });
    const [unresolved] = await refreeze(incomplete, 25);
    assert.ok(unresolved?.kind === "handoff" && unresolved.data.manuscriptError?.includes("阶段进展"));
    assert.equal(review.unresolvedElements.length, 1);
    const noAudit = structuredClone(form);
    delete noAudit.units[0]!.template.research.watchEvidence.reverseAudit;
    const [legacy] = await refreeze(noAudit, 25);
    assert.ok(legacy?.kind === "handoff" && legacy.data.manuscriptError?.includes("反向查漏"));
    const noSelection = structuredClone(form);
    noSelection.units[0]!.template.migrationReview.preservedElementIds = [];
    const [emptySelection] = await refreeze(noSelection, 25);
    assert.ok(emptySelection?.kind === "handoff" && emptySelection.data.manuscriptError?.includes("阶段进展"));
    assert.deepEqual(noSelection.units[0]!.template.migrationReview.preservedElementIds, []);
    assert.equal(delivery.data.template.migrationReview.conclusion, unitTemplate.migrationReview.conclusion);
    const wrongHash = structuredClone(form);
    wrongHash.units[0]!.template.migrationReview.trialEvidence!.sha256 = "f".repeat(64);
    const [wrongEvidence] = await refreeze(wrongHash, 25);
    assert.ok(wrongEvidence?.kind === "handoff" && "manuscriptError" in wrongEvidence.data);
    assert.match(wrongEvidence.data.manuscriptError ?? "", /SHA256/u);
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

test("134-c02 原件回归保留三张独立照片，缺图时不能冻结或丢掉共存关系", async t => {
  const archive = resolve("deliveries/20261201-把工作交给AI之后-五场制作档案");
  const original = join(archive, "04_媒体", "参考原片", "134-c02.mp4");
  const proofPath = join(archive, "04_媒体", "成片校样", "场2-实际入片校样.mp4");
  const mediaStats = await Promise.all([original, proofPath].map(path => stat(path)));
  if (mediaStats.some(file => file.size < 1024)) {
    t.skip("档案原片和校样需要检出 Git LFS 原件");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "vfc-134-c02-"));
  try {
    const archivedBody = await readFile(join(archive, "02_创意冻结稿", "作者原稿-2.md"), "utf8");
    const bodyPath = join(root, "unit.md");
    await writeFile(bodyPath, archivedBody + fullReferenceDraftSections.filter(section => !archivedBody.includes(`## ${section}\n`))
      .map(section => `\n\n## ${section}\n\n参见上面的原始档案正文。\n`).join(""));
    const trialPath = join(archive, "04_媒体", "创意试剪", "trial-2.mp4");
    const research = JSON.parse(await readFile(join(archive, "02_创意冻结稿", "research-summary.json"), "utf8"));
    const reference = research.find((entry: { k: { id: string } }) => entry.k.id === "134-c02");
    assert.match(await readFile(bodyPath, "utf8"), /左下照片先入，中窗次之，右窗最后/u);
    const sourceRange = { startMs: 18600, endMs: 28400 };
    const targetRange = { startFrame: 0, endFrame: 245 };
    const frameRange = (start: number, end: number) => ({ startFrame: Math.round((start - 18600) / 40),
      endFrame: Math.round((end - 18600) / 40) });
    // 窗口帧段用于程序回归，原片实际演出和可替换性仍由作者观看判断。
    const elements = [
      ["paper", "background", 18600, 28000, "纸页底层"], ["document", "graphic", 18600, 22600, "左侧文档"],
      ["red-card", "graphic", 18850, 22600, "纸页前的红牌"], ["building", "graphic", 19250, 22600, "右侧建筑窄条"],
      ["stat", "typography", 18600, 22600, "右侧数字卡"], ["underline", "graphic", 19100, 22600, "红线逐行推进"],
      ["count", "typography", 22600, 28000, "数值从零变化"], ["photo-1", "image_slot", 22900, 28000, "左窗"],
      ["photo-2", "image_slot", 23600, 28000, "中窗"], ["photo-3", "image_slot", 24300, 28000, "右窗"],
      ["quote", "typography", 25000, 28000, "前景斜向引文"], ["exit", "transition", 28000, 28400, "出场"]
    ] as const;
    const photos = ["gemini-head.png", "gemini-quote.png", "assessment-report-head.png"];
    const bindings = await Promise.all(photos.map(async assetId => {
      const bytes = await readFile(join(archive, "04_媒体", "素材", assetId));
      assert.equal(bytes.subarray(1, 4).toString(), "PNG");
      return { assetId, mediaUse: "still" as const, role: "档案实料" };
    }));
    const relation = (relationId: string, elementIds: string[], startMs: number, endMs: number) => ({
      relationId, elementIds, relationType: "overlap", sourceRange: { startMs, endMs },
      targetRange: frameRange(startMs, endMs), description: "相应对象在画面中共同保留"
    });
    const form = manuscriptSchema.parse({ research: [], units: [{
      sceneId: "scene-134", unitId: "134-c02", research: { decisionId: "archived-research" },
      primary: { referenceIndex: 0, ...sourceRange }, bodyPath, trialPath, assets: bindings.slice(0, 2),
      template: { schemaVersion: 2,
        research: { referenceId: reference.k.id, sourceSha256: reference.k.source_sha256, sourceRange,
          watchEvidence: { mode: "original_speed", watchedRanges: [sourceRange],
            observations: [{ sourceMs: 18600, observation: reference.d.obs }], evidenceRefs: [bodyPath],
            reverseAudit: { watchedRanges: [sourceRange], evidenceRefs: [bodyPath], reconciled: true,
              observations: [
                { sourceMs: 18610, observation: "纸页和出处条先在", relatedElementIds: ["paper"], finding: "no_change" },
                { sourceMs: 18850, observation: "红牌和牌下黑字已出现，右侧仍空", relatedElementIds: ["red-card"], finding: "timing_correction" },
                { sourceMs: 19250, observation: "右侧建筑窄条已出现", relatedElementIds: ["building"], finding: "new_element" }
              ] } },
          researchConclusion: "保留档案原文、数字与三窗逐步共存" },
        templateElements: elements.map(([elementId, kind, startMs, endMs, role]) => ({ elementId, kind,
          sourceRange: { startMs, endMs }, visualRole: role, visualDescription: role, layout: role, required: true })),
        substitutions: elements.filter(([id]) => id !== "photo-3").map(([elementId, kind, startMs, endMs, role]) => ({
          elementId, targetRange: frameRange(startMs, endMs), preservedRole: role, adaptation: "保持入场及留场关系",
          ...(kind === "image_slot" ? { targetType: "asset", assetIds: [photos[Number(elementId.at(-1)) - 1]], sourceRanges: [] }
            : { targetType: "retain" })
        })),
        relations: [relation("document-stat", ["document", "stat"], 18600, 22600),
          relation("two-photos", ["photo-1", "photo-2"], 23600, 24300),
          relation("three-photos-count", ["photo-1", "photo-2", "photo-3", "count"], 24300, 28000),
          relation("foreground-quote", ["photo-1", "photo-2", "photo-3", "quote"], 25000, 28000)],
        migrationReview: { authorConclusion: "blocked", conclusion: "第三窗欠料",
          preservedElementIds: elements.map(([id]) => id).filter(id => id !== "photo-3"), unresolvedElements: [{
            elementId: "photo-3", reason: "缺少第三窗实料", impact: "三窗累积无法成立", nextAction: "request_assets"
          }] }
      }
    }] });
    const [delivery] = await freezeManuscript(form, { responsibility: "creative_research", inputRevision: 1,
      scope: { kind: "objects", objectIds: ["scene-134"] },
      draftUnits: [{ sceneId: "scene-134", unitId: "134-c02", ...targetRange, assetIds: photos }] }, root, "creative", 25);
    assert.ok(delivery?.kind === "handoff" && "manuscriptError" in delivery.data);
    assert.match(delivery.data.manuscriptError ?? "", /阶段进展/u);
    const template = form.units[0]!.template;
    assert.equal(template.templateElements.filter(element => element.kind === "image_slot").length, 3);
    const issues = templateReplicationIssues({ ...template, ...sourceRange, targetRange },
      bindings.slice(0, 2).map(binding => ({ ...binding, kind: "image", sourceRanges: [] })));
    assert.ok(issues.some(issue => issue.includes("关系 three-photos-count")));

    await runProcess("ffmpeg", ["-v", "error", "-xerror", "-ss", "18.600", "-i", original,
      "-t", "9.800", "-map", "0:v:0", "-f", "null", "-"]);
    const proofHash = createHash("sha256").update(await readFile(proofPath)).digest("hex");
    const ready = structuredClone(form);
    const recoveredUnit = ready.units[0]!;
    recoveredUnit.assets = bindings;
    recoveredUnit.trialPath = proofPath;
    recoveredUnit.template.substitutions.push({ elementId: "photo-3", targetType: "asset", assetIds: [photos[2]!],
      sourceRanges: [], targetRange: frameRange(24300, 28000), adaptation: "静帧填入右窗", preservedRole: "右窗" });
    recoveredUnit.template.migrationReview = { authorConclusion: "ready", conclusion: "三窗完整映射的程序回归夹具",
      preservedElementIds: elements.map(([id]) => id), unresolvedElements: [],
      trialEvidence: { path: proofPath, sha256: proofHash, coveredRange: targetRange } };
    assert.deepEqual(templateReplicationIssues({ ...recoveredUnit.template, ...sourceRange, targetRange },
      bindings.map(binding => ({ ...binding, kind: "image", sourceRanges: [] }))), []);
    const [frozen] = await freezeManuscript(ready, { responsibility: "creative_research", inputRevision: 1,
      scope: { kind: "objects", objectIds: ["scene-134"] },
      draftUnits: [{ sceneId: "scene-134", unitId: "134-c02", ...targetRange, assetIds: photos }] }, root, "creative", 25);
    assert.ok(frozen?.kind === "handoff" && frozen.data.materialTrial);
    assert.equal(frozen.data.template.schemaVersion, 2);
    assert.deepEqual(frozen.data.template.research.watchEvidence.reverseAudit?.observations.map(point => point.sourceMs), [18610, 18850, 19250]);
    assert.equal(frozen.data.template.migrationReview.trialEvidence?.sha256, proofHash);
    assert.notEqual(frozen.data.materialTrial.path, proofPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
