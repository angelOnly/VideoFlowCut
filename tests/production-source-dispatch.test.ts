import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { createApplication } from "@videocut/application";
import { loadCreativeIndex } from "../references/motion-cases/skillry/tools/creative-library.mjs";
import type { ProductionUnitDraft } from "@videocut/contracts";
import { fullReferenceDraftSections, isReferenceTemplateV2 } from "../packages/contracts/src/production-unit-handoff.js";
import { runProcess } from "@videocut/speech";
import { createScene } from "@videocut/domain";
import { createServer as createVideoServer } from "../apps/server/src/app.js";
import { coordinateProduction, postProductionAuthorReturn, runProduction, withProductionMcp } from "../scripts/run-explainer-production.js";
import { HostDispatchLog, type HostTicket } from "../scripts/production-host-dispatch.js";
import { submitAuthorDelivery } from "../scripts/production-author-deliveries.js";
import { driveProduction } from "../scripts/production-driver.js";
import type { Call } from "../scripts/production-coordination.js";
import { startProduction, withSourceMcp } from "../scripts/production-host.mjs";

test("源码 MCP 只按导演原件出票，状态查询与正式交件各自办理", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "vfc-director-orders-"));
  const app = createApplication(workspace);
  const runtime = createServer((_, res) => res.end(JSON.stringify({
    status: "ready", runtimeId: "isolated", releaseId: process.env.VIDEOFLOWCUT_RELEASE_ID ?? "manual",
    workers: { media: true, render: true }
  })));
  try {
    await new Promise<void>(done => runtime.listen(0, "127.0.0.1", done));
    const address = runtime.address();
    assert.ok(address && typeof address !== "string");
    const task = { name: "隔离派工", workspace, operationId: "director-orders",
      runtimeOrigin: `http://127.0.0.1:${address.port}`, authorInput: "  用户原话  " };
    const opened = await coordinateProduction(task, { action: "open" });
    assert.ok("projectId" in opened && opened.projectId && "dispatches" in opened);
    const director = opened.dispatches?.[0];
    assert.ok(director && director.responsibility === "director");
    assert.equal(opened.dispatches?.length, 1);
    const projectId = opened.projectId;
    const runId = director.runId;
    const resume = { workspace, projectId, runId, runtimeOrigin: task.runtimeOrigin };
    const invoke = (cmd: Record<string, unknown>) => coordinateProduction(resume, cmd);
    const state = () => invoke({ action: "next" });
    const beforeSend = await state();
    assert.ok("dispatches" in beforeSend);
    assert.deepEqual(beforeSend.dispatches?.map(item => item.ticket), [director.ticket]);
    const directorAgent = "/root/director";
    await invoke({ action: "sent", ticket: director.ticket, agentId: directorAgent });
    const orderBody = "  先看料并列出需要补搜的镜头。\n这轮交看料单。  ";
    const actualRevision = app.readProject(projectId).revision.number;
    const order = { responsibility: "visual_design", inputRevision: actualRevision, scope: { kind: "project" },
      visualTask: { kind: "inspect_material", assetIds: [], checks: ["framing"] } };
    await postProductionAuthorReturn(resume, { ticket: director.ticket, agentId: directorAgent, reply: "本轮签发",
      deliveries: [{ kind: "director_order", data: order },
        { kind: "director_order", data: { ...order, visualTask: undefined, body: orderBody, expected: "范围试剪", expectedHandoff: "submit_comparison", draftId: "missing-draft" } },
        { kind: "director_order", data: { ...order, visualTask: undefined } },
        { kind: "director_order", data: { ...order, body: orderBody, expected: "整片" } }] });
    const afterReturn = await state();
    assert.ok("pendingOrders" in afterReturn);
    assert.deepEqual(afterReturn.pendingOrders.map(item => item.deliveryIndex), [0, 1, 2]);
    assert.equal(afterReturn.directorResults.filter(item => item.result.index === 3).length, 1);
    await assert.rejects(invoke({ action: "issue", sourceTicket: director.ticket, deliveryIndex: 3 }), /看料票/);
    await assert.rejects(invoke({ action: "issue", sourceTicket: director.ticket, deliveryIndex: 2 }), /办理事项/);
    assert.deepEqual(afterReturn.dispatches, []);
    await assert.rejects(invoke({ action: "issue", sourceTicket: director.ticket, deliveryIndex: 1 }), /尚未就绪/);
    const issued = await invoke({ action: "issue", sourceTicket: director.ticket, deliveryIndex: 0 });
    assert.ok("message" in issued && "ticket" in issued);
    assert.ok(!String(issued.message).includes(orderBody));
    const issuedAgain = await invoke({ action: "issue", sourceTicket: director.ticket, deliveryIndex: 0 });
    assert.ok("ticket" in issuedAgain);
    assert.equal(issuedAgain.ticket, issued.ticket);
    const readback = await invoke({ action: "read", ticket: issued.ticket });
    assert.ok("instruction" in readback);
    assert.ok(!("prompt" in readback));
    const author = "/root/visual";
    const earlyReturn = { ticket: issued.ticket, agentId: author, reply: "阶段校样，尚无迁移稿",
      deliveries: [{ kind: "project_action", data: { action: "save_plan" } }] };
    await assert.rejects(postProductionAuthorReturn(resume, earlyReturn), /只交素材观察/);
    const lookReturn = { ticket: issued.ticket, agentId: author, reply: "看料",
      materialObservation: { items: [], needs: ["补可辨键盘连续动作"] } };
    await postProductionAuthorReturn(resume, lookReturn);
    await assert.rejects(invoke({ action: "sent", ticket: issued.ticket, agentId: "/root/wrong" }), /收件人/);
    await invoke({ action: "sent", ticket: issued.ticket, agentId: author });
    await assert.rejects(invoke({ action: "issue", sourceTicket: issued.ticket, deliveryIndex: 0 }), /现任主导演/);
    await postProductionAuthorReturn(resume, lookReturn);
    const notice = await invoke({ action: "notify", sourceTicket: issued.ticket });
    assert.ok("agentId" in notice && notice.agentId === directorAgent && "ticket" in notice);
    await invoke({ action: "sent", ticket: notice.ticket, agentId: directorAgent });
    const story = join(workspace, "story.json");
    await writeFile(story, JSON.stringify({ beats: [{ title: "首场", purpose: "理解对象" }] }));
    await postProductionAuthorReturn(resume, { ticket: notice.ticket, agentId: directorAgent, reply: "锁定叙事",
      deliveries: [{ kind: "story", path: story }] });
    await writeFile(story, "{}");
    await state();
    assert.equal(app.readProject(projectId).snapshot.story.beats.length, 0);
    const reconcile = () => invoke({ action: "reconcile", ticket: notice.ticket });
    await reconcile();
    const saved = app.readProject(projectId);
    assert.equal(saved.snapshot.story.beats[0]?.title, "首场");
    await reconcile();
    assert.equal(app.readProject(projectId).revision.number, saved.revision.number);
    const roughCut = app.repository.commit(projectId, saved.revision.number, "隔离审片测试帧段", snapshot => {
      snapshot.scenes.push({ ...createScene({ type: "ExplainerScene", title: "隔离试剪",
        purpose: "验证审片交接", startFrame: 0, endFrame: 24 }), status: "ready" });
    });
    assert.equal(roughCut.snapshot.timeline.durationInFrames, 24);
    const reviewDirector = await invoke({ action: "resume_director", operationId: "rough-cut-review" });
    assert.ok("ticket" in reviewDirector);
    await invoke({ action: "sent", ticket: reviewDirector.ticket, agentId: directorAgent });
    const reviewOrder = { kind: "director_order", data: { responsibility: "review", inputRevision: roughCut.revision.number,
      scope: { kind: "frames", startFrame: 0, endFrame: 4 }, stageReview: { workbench: true },
      body: "在隔离工作台核对首帧范围", expected: "阶段观察与问题编号" } };
    await postProductionAuthorReturn(resume, { ticket: reviewDirector.ticket, agentId: directorAgent, reply: "签发阶段审片", deliveries: [reviewOrder] });
    const reviewTicket = await invoke({ action: "issue", sourceTicket: reviewDirector.ticket, deliveryIndex: 0 });
    assert.ok("ticket" in reviewTicket && "runId" in reviewTicket);
    assert.equal(reviewTicket.runId, runId);
    const reviewer = "/root/quality";
    await invoke({ action: "sent", ticket: reviewTicket.ticket, agentId: reviewer });
    await postProductionAuthorReturn(resume, { ticket: reviewTicket.ticket, agentId: reviewer, reply: "登记隔离测试观察",
      deliveries: [{ kind: "project_action", data: { action: "record_editorial_quality_review", params: {
        passes: ["mute_visual"], observations: [{ pass: "mute_visual", start_frame: 0, end_frame: 1,
          method: "frames", observation: "测试写入", observer: "/root/placeholder" }],
        findings: [{ pass: "mute_visual", severity: "minor", category: "typography", summary: "测试问题",
          evidence: "测试位置", impact: "测试读回", object_id: roughCut.snapshot.scenes[0]!.id,
          frame_range: { start_frame: 0, end_frame: 1 } }]
      } } }] });
    const stage = await invoke({ action: "reconcile", ticket: reviewTicket.ticket });
    assert.ok("deliveries" in stage && Array.isArray(stage.deliveries));
    const delivery = stage.deliveries[0];
    assert.ok(delivery && "status" in delivery);
    assert.equal(delivery.status, "registered", JSON.stringify(stage.deliveries));
    const report = await app.readSkillExecutionReport({ projectId, runId });
    assert.equal(report.editorialReview?.evidenceRecords?.[0].observer, reviewer);
    const finding = report.editorialReview?.findings[0];
    assert.ok(finding);
    assert.ok(delivery.result?.objectIds.includes(finding.id));
    const repeatedStage = await invoke({ action: "reconcile", ticket: reviewTicket.ticket });
    assert.deepEqual(repeatedStage, stage);
    const reviewNotice = await invoke({ action: "notify", sourceTicket: reviewTicket.ticket });
    assert.ok("ticket" in reviewNotice && "agentId" in reviewNotice);
    assert.equal(reviewNotice.agentId, directorAgent);
    await invoke({ action: "sent", ticket: reviewNotice.ticket, agentId: directorAgent });
    const repaired = app.repository.commit(projectId, roughCut.revision.number, "隔离测试返修", snapshot => {
      snapshot.scenes[0]!.title = "修订试剪";
    });
    assert.ok("assignmentId" in reviewTicket);
    await postProductionAuthorReturn(resume, { ticket: reviewNotice.ticket, agentId: directorAgent, reply: "续接原质量作者复查",
      deliveries: [{ ...reviewOrder, data: { ...reviewOrder.data, assignmentId: reviewTicket.assignmentId,
        inputRevision: repaired.revision.number, stageReview: { workbench: true, findingIds: [finding.id] } } }] });
    const recheck = await invoke({ action: "issue", sourceTicket: reviewNotice.ticket, deliveryIndex: 0 });
    assert.ok("ticket" in recheck && "agentId" in recheck);
    assert.equal(recheck.agentId, reviewer);
    await invoke({ action: "sent", ticket: recheck.ticket, agentId: reviewer });
    const observation = await app.recordEditorialQualityReview({ projectId, runId, revision: repaired.revision.number,
      operationId: "stage-recheck-evidence", passes: ["mute_visual"], previewEvidence: [], findings: [],
      observations: [{ source: "workbench", observer: reviewer, pass: "mute_visual", method: "continuous_video",
        startFrame: 0, endFrame: 2, observation: "隔离数据模拟新版复查" }] });
    const evidenceIds = observation.editorialReview?.evidenceRecords?.map(record => record.id);
    assert.ok(evidenceIds?.length);
    await postProductionAuthorReturn(resume, { ticket: recheck.ticket, agentId: reviewer, reply: "完成隔离回归复查",
      deliveries: [{ kind: "project_action", data: { action: "record_editorial_quality_review",
        params: { passes: ["mute_visual"], resolutions: [{ finding_id: finding.id, evidence_ids: evidenceIds, note: "复查确认" }] } } }] });
    const checked = await invoke({ action: "reconcile", ticket: recheck.ticket });
    assert.ok("deliveries" in checked && checked.deliveries?.[0] && "status" in checked.deliveries[0]);
    assert.equal(checked.deliveries[0].status, "registered", JSON.stringify(checked.deliveries));
    const closed = await app.readSkillExecutionReport({ projectId, runId });
    assert.equal(closed.editorialReview?.resolutions?.[0]?.findingId, finding.id);
    const oldReviewDirector = await invoke({ action: "resume_director", operationId: "review-before-replacement" });
    assert.ok("ticket" in oldReviewDirector);
    await invoke({ action: "sent", ticket: oldReviewDirector.ticket, agentId: directorAgent });
    await postProductionAuthorReturn(resume, { ticket: oldReviewDirector.ticket, agentId: directorAgent, reply: "签发旧版复查",
      deliveries: [{ ...reviewOrder, data: { ...reviewOrder.data, assignmentId: reviewTicket.assignmentId } }] });
    const oldReview = await invoke({ action: "issue", sourceTicket: oldReviewDirector.ticket, deliveryIndex: 0 });
    assert.ok("ticket" in oldReview);
    await invoke({ action: "sent", ticket: oldReview.ticket, agentId: reviewer });
    const replacementDirector = await invoke({ action: "resume_director", operationId: "replace-stage-review" });
    assert.ok("ticket" in replacementDirector);
    await invoke({ action: "sent", ticket: replacementDirector.ticket, agentId: directorAgent });
    await postProductionAuthorReturn(resume, { ticket: replacementDirector.ticket, agentId: directorAgent, reply: "以新版接替旧票",
      deliveries: [{ ...reviewOrder, data: { ...reviewOrder.data, assignmentId: reviewTicket.assignmentId,
        inputRevision: repaired.revision.number, replacesReviewTicketId: oldReview.ticket } }] });
    const replacementCommand = { action: "issue" as const, sourceTicket: replacementDirector.ticket, deliveryIndex: 0 };
    const replacementReview = await invoke(replacementCommand);
    assert.ok("ticket" in replacementReview && "agentId" in replacementReview);
    assert.equal(replacementReview.agentId, reviewer);
    assert.deepEqual(await invoke(replacementCommand), replacementReview);
    const queueAfterReplacement = await invoke({ action: "next" });
    assert.ok("outstanding" in queueAfterReplacement && "dispatches" in queueAfterReplacement);
    assert.ok(!queueAfterReplacement.outstanding.some(item => item.ticket === oldReview.ticket));
    assert.ok(queueAfterReplacement.dispatches.some(item => item.ticket === replacementReview.ticket));
    await postProductionAuthorReturn(resume, { ticket: oldReview.ticket, agentId: reviewer, reply: "迟回旧版" });
    await assert.rejects(invoke({ action: "reconcile", ticket: oldReview.ticket }), /已由新版接替/);
    await invoke({ action: "sent", ticket: replacementReview.ticket, agentId: reviewer });
    await postProductionAuthorReturn(resume, { ticket: replacementReview.ticket, agentId: reviewer, reply: "新版已收到" });
    const sourcePath = join(app.getProjectRoot(projectId), "assets", "source", "trial.png");
    await mkdir(dirname(sourcePath), { recursive: true });
    await writeFile(sourcePath, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nmZkAAAAASUVORK5CYII=", "base64"));
    const asset = app.registerImportedAsset({ projectId, baseRevision: repaired.revision.number, name: "隔离看料",
      kind: "image", managedPath: "assets/source/trial.png", sourceHash: createHash("sha256").update(await readFile(sourcePath)).digest("hex") }).asset;
    app.applyMediaAnalysis({ projectId, assetId: asset.id, metadata: { width: 1, height: 1, durationMs: 1000, hasAudio: false } });
    const sceneId = repaired.snapshot.scenes[0]!.id;
    const draftRevision = app.readProject(projectId).revision.number;
    const creative = "/root/creative";
    const researchDirector = await invoke({ action: "resume_director", operationId: "research-existing-material" });
    assert.ok("ticket" in researchDirector);
    await invoke({ action: "sent", ticket: researchDirector.ticket, agentId: directorAgent });
    await postProductionAuthorReturn(resume, { ticket: researchDirector.ticket, agentId: directorAgent, reply: "把已取得素材交原创意",
      deliveries: [{ kind: "director_order", data: { responsibility: "creative_research", inputRevision: draftRevision,
        scope: { kind: "project" }, body: "按真实素材研究首场", expected: "原段观察", inputRefs: [asset.id] } }] });
    const researchTicket = await invoke({ action: "issue", sourceTicket: researchDirector.ticket, deliveryIndex: 0 });
    assert.ok("ticket" in researchTicket && "assignmentId" in researchTicket);
    await invoke({ action: "sent", ticket: researchTicket.ticket, agentId: creative });
    const researchInput = await invoke({ action: "read", ticket: researchTicket.ticket });
    assert.ok("context" in researchInput);
    const available = (researchInput.context as { inputs: { assets: Array<{ id: string; path: string }> } }).inputs.assets;
    assert.deepEqual(available.map(({ id, path }) => [id, path]), [[asset.id, sourcePath]]);
    await postProductionAuthorReturn(resume, { ticket: researchTicket.ticket, agentId: creative, reply: "实料已能打开" });
    const draftDirector = await invoke({ action: "resume_director", operationId: "request-two-drafts" });
    assert.ok("ticket" in draftDirector);
    await invoke({ action: "sent", ticket: draftDirector.ticket, agentId: directorAgent });
    const units = [
      { sceneId, unitId: "first", startFrame: 0, endFrame: 12, assetIds: [asset.id] },
      { sceneId, unitId: "second", startFrame: 12, endFrame: 24, assetIds: [asset.id] }
    ];
    await postProductionAuthorReturn(resume, { ticket: draftDirector.ticket, agentId: directorAgent, reply: "要两段正式照排",
      deliveries: [{ kind: "director_order", data: { responsibility: "creative_research", inputRevision: draftRevision,
        scope: { kind: "objects", objectIds: [sceneId] }, assignmentId: researchTicket.assignmentId, body: "用本片素材试演", expected: "两份正式稿",
        expectedHandoff: "submit_draft", draftUnits: units } }] });
    const draftTicket = await invoke({ action: "issue", sourceTicket: draftDirector.ticket, deliveryIndex: 0 });
    assert.ok("ticket" in draftTicket);
    await invoke({ action: "sent", ticket: draftTicket.ticket, agentId: creative });
    await postProductionAuthorReturn(resume, { ticket: draftTicket.ticket, agentId: creative, reply: "交研究，正式稿待补",
      deliveries: [{ kind: "research", phase: "creative_research", data: {
        decision: "初步研究", rationale: "需要继续测试", object_ids: [sceneId], research_outcome: "pending" } }] });
    const draftReturn = await invoke({ action: "reconcile", ticket: draftTicket.ticket });
    assert.ok("targetResults" in draftReturn);
    assert.deepEqual(draftReturn.targetResults?.map(row => [row.target.unitId, row.status]), [["first", "missing"], ["second", "missing"]]);
    const firstNotice = await invoke({ action: "notify", sourceTicket: draftTicket.ticket });
    assert.deepEqual(await invoke({ action: "notify", sourceTicket: draftTicket.ticket }), firstNotice);
    assert.ok("ticket" in firstNotice);
    await invoke({ action: "sent", ticket: firstNotice.ticket, agentId: directorAgent });
    await assert.rejects(postProductionAuthorReturn(resume, {
      ticket: firstNotice.ticket, agentId: directorAgent, reply: "认可独立 MP4", attachments: ["independent.mp4"]
    }), /照排仍有欠件/);
    const stillOpen = await state();
    assert.ok("outstanding" in stillOpen && stillOpen.outstanding?.some(ticket => ticket.ticket === firstNotice.ticket));

    await withProductionMcp(resume, async call => {
      const coordinate = <T = { ticket: string }>(command: Record<string, unknown>) =>
        call<T>("coordinate_production", { task: resume, command });
      const post = (args: Record<string, unknown>) => call("post_production_author_return", args);
      const approvalOrder = await coordinate({ action: "resume_director", operationId: "approved-deviation-draft" });
      assert.ok("ticket" in approvalOrder);
      await coordinate({ action: "sent", ticket: approvalOrder.ticket, agentId: directorAgent });
      const unit = units[0]!;
      await post({ ticket: approvalOrder.ticket, agentId: directorAgent, reply: "续派原作者",
        deliveries: [{ kind: "director_order", data: { responsibility: "creative_research", inputRevision: draftRevision,
          scope: { kind: "objects", objectIds: [sceneId] }, assignmentId: researchTicket.assignmentId,
          body: "交两段完整照排", expected: "两份正式稿", expectedHandoff: "submit_draft", draftUnits: units } }] });
      const approvalDraft = await coordinate({ action: "issue", sourceTicket: approvalOrder.ticket, deliveryIndex: 0 });
      assert.ok("ticket" in approvalDraft);
      await coordinate({ action: "sent", ticket: approvalDraft.ticket, agentId: creative });
      const reference = { kind: "creative", id: "002-c01", sourceSha256: loadCreativeIndex(resolve("references/motion-cases/skillry")).source_sha256, startMs: 0, endMs: 480 };
      const targetRange = { startFrame: unit.startFrame, endFrame: unit.endFrame };
      const request = { sceneId, unitId: unit.unitId, reference, targetRange, elementId: "background",
        original: "全幅暗色面", replacement: "局部暗色面" };
      const { progressId } = await coordinate<{ progressId: string }>({ action: "progress", ticket: approvalDraft.ticket, agentId: creative,
        operationId: "background", revision: draftRevision, body: "已尝试取景，暗色面遮挡本片真实资料", needsDecision: true, deviationRequest: request });
      assert.ok(progressId);
      const beforeDraft = await coordinate<{ targetResults: Array<{ status: string }> }>({ action: "read", ticket: approvalDraft.ticket });
      assert.deepEqual(beforeDraft.targetResults.map(row => row.status), ["in_progress", "in_progress"]);
      const approvalDirector = await coordinate({ action: "resume_director", operationId: "decide-background" });
      assert.ok("ticket" in approvalDirector);
      await coordinate({ action: "sent", ticket: approvalDirector.ticket, agentId: directorAgent });
      await post({ ticket: approvalDirector.ticket, agentId: directorAgent,
        reply: "核对原片及实料后批准局部暗色面", decidedProgressIds: [progressId],
        deviationDecisions: [{ progressId, outcome: "approved", reason: "资料可读区需要保留" }] });
      const bodyPath = join(workspace, "原稿.md"), trialPath = join(workspace, "试用.mp4");
      const originalObservation = "### A2. 原片独立对象清单\n\nbackground：全幅暗色面。\n\n### A3. 原片逐拍状态时间轴\n\n0–480 ms：暗色面持续保持。";
      const body = fullReferenceDraftSections.map(section => section === "A. 原片研究记录"
        ? `## ${section}\n\n以下记录采用区间内的原片所见。\n\n${originalObservation}`
        : `## ${section}\n同版素材观察与表现。`).join("\n\n") + "\n";
      await writeFile(bodyPath, body);
      await runProcess("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x64:r=25:d=1", "-c:v", "libx264", trialPath]);
      const trialSha = createHash("sha256").update(await readFile(trialPath)).digest("hex");
      const sourceRange = { startMs: 0, endMs: 480 };
      const template = { schemaVersion: 2 as const, relations: [],
        research: { referenceId: reference.id, sourceSha256: reference.sourceSha256, sourceRange,
          watchEvidence: { mode: "original_speed" as const, watchedRanges: [sourceRange],
            observations: [{ sourceMs: 120, observation: "全幅暗色面" }], evidenceRefs: ["原片 120 ms", "原片 0–480 ms"],
            reverseAudit: { watchedRanges: [sourceRange], evidenceRefs: ["原片 0–480 ms"], reconciled: true,
              observations: [{ sourceMs: 320, observation: "测试作者复看暗色面的持续范围", finding: "no_change" as const }] } }, researchConclusion: "暗色面全程保持" },
        migrationReview: { authorConclusion: "ready" as const, conclusion: "批准后试用通过", preservedElementIds: [request.elementId],
          unresolvedElements: [], trialEvidence: { path: trialPath, sha256: trialSha, coveredRange: targetRange } },
        templateElements: [{ elementId: request.elementId, kind: "background",
        sourceRange: { startMs: 0, endMs: 480 }, visualRole: "背景", visualDescription: request.original, layout: "全幅", required: true }],
        substitutions: [], deviations: [{ elementId: request.elementId, original: request.original, replacement: request.replacement,
          reason: "暗色面遮挡资料", confirmed: true, approvalProgressId: progressId, targetRange }] };
      const research = [{ key: "study", study: { choice: "采用参考", why: "保持观看关系", sceneIds: [sceneId], outcome: "researched",
        sources: [{ id: reference.id, sourceSha256: reference.sourceSha256, startMs: 0, endMs: 480, observation: "实际原片观察" }],
        layers: { overallVisual: { state: "covered", note: "暗色面覆盖背景" },
          sceneComposition: { state: "covered", note: "主体占满画面" }, motionMechanisms: { state: "not_applicable", reason: "固定机位" } } } }];
      const authorReturn = { ticket: approvalDraft.ticket, agentId: creative, reply: "原稿和实料试用已备齐" };
      const original = { sceneId, unitId: unit.unitId, research: { key: "study" },
        primary: { referenceIndex: 0, startMs: 0, endMs: 480 }, bodyPath, trialPath, assets: [{ assetId: asset.id, role: "主体", mediaUse: "still" }] };
      await assert.rejects(post({ ...authorReturn, manuscript: { research, units: [original] } }), /template/u);
      const second = units[1]!;
      const failedTemplate = { ...template, deviations: [],
        migrationReview: { ...template.migrationReview,
          trialEvidence: { ...template.migrationReview.trialEvidence, sha256: "f".repeat(64),
            coveredRange: { startFrame: second.startFrame, endFrame: second.endFrame } } } };
      const manuscript = { research, units: [{ ...original, template }, { ...original, unitId: second.unitId, template: failedTemplate }] };
      await post({ ...authorReturn, manuscript });
      const approved = await coordinate<{ targetResults: Array<{ status: string }> }>({ action: "reconcile", ticket: approvalDraft.ticket });
      assert.ok("targetResults" in approved);
      assert.deepEqual(approved.targetResults.map(row => row.status), ["fulfilled", "registration_failed"], JSON.stringify(approved));
      const approvalReport = await app.readSkillExecutionReport({ projectId, runId });
      const frozen = approvalReport.unitHandoffs?.find(event => event.action === "submit_draft" && event.draft.unitId === unit.unitId);
      assert.ok(frozen?.action === "submit_draft");
      assert.notEqual(frozen.draft.path, bodyPath);
      const frozenBody = await readFile(frozen.draft.path);
      assert.deepEqual(frozenBody, Buffer.from(body));
      assert.equal(createHash("sha256").update(frozenBody).digest("hex"), frozen.draft.sha256);
      assert.deepEqual(frozen.draft.template, { ...template, migrationReview: { ...template.migrationReview,
        trialEvidence: { ...template.migrationReview.trialEvidence, path: frozen.draft.materialTrial!.path } } });
      assert.equal(frozen.draft.deviationApprovals?.[0]?.decisionTicket, approvalDirector.ticket);
      // 模拟正式写入成功后，宿主未保存回执即中断。
      const dispatchLog = new HostDispatchLog(join(workspace, "production-dispatch"));
      try {
        const saved = dispatchLog.read(approvalDraft.ticket)!;
        saved.deliveryResults![1] = null;
        dispatchLog.save(saved);
        dispatchLog.commit();
      } finally { dispatchLog.close(); }
      await rm(trialPath);
      await post({ ...authorReturn, manuscript });
      const recovered = await coordinate<typeof approved>({ action: "reconcile", ticket: approvalDraft.ticket });
      assert.deepEqual(recovered, approved);
      const reconciledReport = await app.readSkillExecutionReport({ projectId, runId });
      assert.equal(reconciledReport.unitHandoffs?.filter(event => event.operationId === frozen.operationId).length, 1);

      const visual = approvalReport.assignments.find(owner => owner.responsibilities.includes("visual_design"))!;
      const trialDirector = await coordinate({ action: "resume_director", operationId: "approved-trial" });
      await coordinate({ action: "sent", ticket: trialDirector.ticket, agentId: directorAgent });
      await post({ ticket: trialDirector.ticket, agentId: directorAgent, reply: "按审批后的原稿试剪",
        deliveries: [{ kind: "director_order", data: { responsibility: "visual_design", inputRevision: draftRevision,
          scope: { kind: "frames", ...targetRange }, assignmentId: visual.assignmentId, body: "按本票冻结原稿试剪", expected: "动态对照",
          expectedHandoff: "submit_comparison", draftId: frozen.draft.id } }] });
      const trial = await coordinate({ action: "issue", sourceTicket: trialDirector.ticket, deliveryIndex: 0 });
      await coordinate({ action: "sent", ticket: trial.ticket, agentId: visual.agentId });
      const view = await coordinate<{ context: { inputs: { draft: ProductionUnitDraft } } }>({ action: "read", ticket: trial.ticket });
      assert.equal(view.context.inputs.draft.id, frozen.draft.id);
      assert.equal(view.context.inputs.draft.path, frozen.draft.path);
      assert.equal(view.context.inputs.draft.sha256, frozen.draft.sha256);
      assert.deepEqual(view.context.inputs.draft.reference, frozen.draft.reference);
      assert.deepEqual(view.context.inputs.draft.template, frozen.draft.template);
      assert.deepEqual(view.context.inputs.draft.deviationApprovals, frozen.draft.deviationApprovals);
      await post({ ticket: trial.ticket, agentId: visual.agentId, reply: "独立核验发现原稿没有明确暗色面的持续范围",
        deliveries: [{ kind: "handoff", data: { action: "return_draft", draftId: frozen.draft.id, assignmentId: visual.assignmentId,
          inputRevision: draftRevision, sourceMs: 120, projectFrame: targetRange.startFrame,
          gap: "A3 未注明从入口保持到出口", impact: "无法核对背景持续范围" } }] });
      const returned = await coordinate<{ targetResults: Array<{ status: string }> }>({ action: "reconcile", ticket: trial.ticket });
      assert.equal(returned.targetResults[0]?.status, "returned", JSON.stringify(returned));
      const returnedEvent = (await app.readSkillExecutionReport({ projectId, runId })).unitHandoffs?.at(-1);
      assert.ok(returnedEvent?.action === "return_draft");
      assert.equal(returnedEvent.draftId, frozen.draft.id);
      assert.equal(returnedEvent.assignmentId, visual.assignmentId);
      const amendedBody = body.replace(originalObservation, originalObservation.replace("暗色面持续保持", "暗色面从入口到出口保持全幅"));
      const amendedResearch = { ...template.research, watchEvidence: { ...template.research.watchEvidence,
        observations: [{ sourceMs: 120, observation: "暗色面持续覆盖整个画幅" }] } };
      const replacement = await app.updateProductionRun({ projectId, runId, expectedAuditVersion: (await app.readSkillExecutionReport({ projectId, runId })).auditVersion,
        operationId: "replace-approved-draft", action: "record_unit_handoff", handoff: { action: "submit_draft", mode: "full_reference",
          sceneId, unitId: unit.unitId, ...targetRange, inputRevision: draftRevision, assignmentId: frozen.draft.assignmentId,
          creativeDecisionId: frozen.draft.creativeDecisionId, reference: frozen.draft.reference, body: amendedBody,
          materialTrial: frozen.draft.materialTrial, expectedBaseDraftId: frozen.draft.id,
          assets: [{ assetId: asset.id, role: "主体", mediaUse: "still" }], template: { ...template, research: amendedResearch, deviations: undefined,
            migrationReview: { ...template.migrationReview, trialEvidence: { ...template.migrationReview.trialEvidence, path: frozen.draft.materialTrial!.path } },
            templateElements: [{ ...template.templateElements[0]!, kind: "background" }],
            substitutions: [{ elementId: request.elementId, targetType: "retain", adaptation: "按原片全幅保留", preservedRole: "背景", targetRange }] } } });
      const next = replacement.unitHandoffs?.at(-1);
      assert.ok(next?.action === "submit_draft");
      assert.notEqual(next.draft.sha256, frozen.draft.sha256);
      assert.equal(await readFile(next.draft.path, "utf8"), amendedBody);
      assert.ok(next.draft.template && isReferenceTemplateV2(next.draft.template));
      assert.deepEqual(next.draft.template.research, amendedResearch);
      assert.equal(await readFile(frozen.draft.path, "utf8"), body);
      assert.notEqual(next.draft.id, frozen.draft.id);
      const resumedDirector = await coordinate({ action: "resume_director", operationId: "amended-trial" });
      await coordinate({ action: "sent", ticket: resumedDirector.ticket, agentId: directorAgent });
      const visualOrder = { responsibility: "visual_design", inputRevision: draftRevision,
        scope: { kind: "frames", ...targetRange }, assignmentId: visual.assignmentId,
        body: "独立核对修订稿后试剪", expected: "同版动态对照", expectedHandoff: "submit_comparison" };
      await post({ ticket: resumedDirector.ticket, agentId: directorAgent, reply: "把修订稿续派给原视觉作者",
        deliveries: [frozen.draft.id, next.draft.id].map(draftId => ({ kind: "director_order", data: { ...visualOrder, draftId } })) });
      await assert.rejects(coordinate({ action: "issue", sourceTicket: resumedDirector.ticket, deliveryIndex: 0 }), /尚未就绪/u);
      const amendedTrial = await coordinate({ action: "issue", sourceTicket: resumedDirector.ticket, deliveryIndex: 1 });
      await coordinate({ action: "sent", ticket: amendedTrial.ticket, agentId: visual.agentId });
      const amendedView = await coordinate<typeof view>({ action: "read", ticket: amendedTrial.ticket });
      assert.equal(amendedView.context.inputs.draft.id, next.draft.id);
      assert.equal(amendedView.context.inputs.draft.path, next.draft.path);
      assert.equal(amendedView.context.inputs.draft.sha256, next.draft.sha256);
      const amendedTemplate = amendedView.context.inputs.draft.template;
      assert.ok(amendedTemplate && isReferenceTemplateV2(amendedTemplate));
      assert.deepEqual(amendedTemplate.research, amendedResearch);

      const conflicts = await coordinate({ action: "resume_director", operationId: "changed-trial-inputs" });
      await coordinate({ action: "sent", ticket: conflicts.ticket, agentId: directorAgent });
      const trialOrder = { kind: "director_order", data: { ...visualOrder, draftId: next.draft.id } };
      await post({ ticket: conflicts.ticket, agentId: directorAgent, reply: "核对试剪依赖", deliveries: [trialOrder, trialOrder] });
      const before = app.readProject(projectId);
      const changedVoice = app.repository.commit(projectId, before.revision.number, "隔离替换旁白", snapshot => {
        snapshot.speechAsset = { id: "changed-voice", assetId: "test-voice", scriptRevision: draftRevision, segmentAssetIds: [],
          status: "ready", timing: { precision: "segment_exact", source: "隔离试剪合同", segments: [] } };
      });
      await assert.rejects(coordinate({ action: "issue", sourceTicket: conflicts.ticket, deliveryIndex: 0 }), /旁白声音已变化/u);
      app.repository.commit(projectId, changedVoice.revision.number, "隔离移动场界", snapshot => {
        snapshot.speechAsset = before.snapshot.speechAsset;
        snapshot.scenes.find(scene => scene.id === sceneId)!.endFrame += 1;
      });
      await assert.rejects(coordinate({ action: "issue", sourceTicket: conflicts.ticket, deliveryIndex: 1 }), /场面 .*相邻接点已变化/u);
    });

    const http = await createVideoServer({ workspaceRoot: workspace });
    try {
      const response = await http.app.inject({ method: "GET", url: `/api/projects/${projectId}/production-status?runId=${runId}` });
      assert.equal(response.statusCode, 200);
      assert.ok(!("dispatchBriefs" in response.json().progress));
      const delivery = await http.app.inject({ method: "GET", url: `/api/projects/${projectId}/production-runs/${runId}/delivery` });
      assert.equal(delivery.statusCode, 200);
      assert.deepEqual(delivery.json(), { status: "active" });
    } finally { await http.app.close(); http.application.close(); }
  } finally {
    await new Promise<void>(done => runtime.close(() => done()));
    app.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("默认制作入口给原生子代理出票，中断后补登真实收件人并将返修交回原作者", { timeout: 65_000 }, async () => {
  const workspace = await mkdtemp(join(tmpdir(), "vfc-native-driver-"));
  const runtime = createServer((_, res) => res.end(JSON.stringify({
    status: "ready", runtimeId: "isolated", releaseId: process.env.VIDEOFLOWCUT_RELEASE_ID ?? "manual",
    workers: { media: true, render: true }
  })));
  let host: ReturnType<typeof startProduction> | undefined;
  try {
    await new Promise<void>(done => runtime.listen(0, "127.0.0.1", done));
    const address = runtime.address();
    assert.ok(address && typeof address !== "string");
    const task = { workspace, runtimeOrigin: `http://127.0.0.1:${address.port}`, operationId: "native-resume",
      name: "隔离派工", authorInput: "用横屏画面解释比例", brief: { aspectRatio: "16:9" } };
    const file = join(workspace, "task.json");
    await writeFile(file, JSON.stringify(task));
    const cli = await runProduction(task);
    assert.equal(cli.status, "awaiting_host");
    host = startProduction(file);
    const initial = await host.next();
    assert.equal(initial.status, "awaiting_host");
    const [director] = initial.dispatches;
    assert.equal(director.ticket, cli.dispatches[0].ticket);
    assert.equal(director.hostAction, "spawn_agent");
    assert.equal(director.responsibility, "director");
    const directorId = `/root/${director.taskName}`;
    const scope = { kind: "project" };
    const order = (responsibility: string) => ({ kind: "director_order", data: {
      responsibility, inputRevision: 1, scope,
      ...(responsibility === "visual_design"
        ? { visualTask: { kind: "inspect_material", assetIds: [], checks: ["readability"] } }
        : { body: "完成当前研究并交回原件", expected: "阶段研究原件" }) } });
    // 宿主刚启动导演就断线。原生作者已领票交稿，送达回执晚于原件。
    await withSourceMcp(task, async client => {
      const tools = await client.listTools();
      const authorReturnSchema = JSON.stringify(tools.tools.find(tool => tool.name === "post_production_author_return")?.inputSchema);
      const formalHandoffSchema = JSON.stringify(tools.tools.find(tool => tool.name === "update_production_run")?.inputSchema);
      assert.match(authorReturnSchema, /"migrationReview"/u);
      assert.match(formalHandoffSchema, /"elementReviews"/u);
      assert.match(formalHandoffSchema, /"relationReviews"/u);
      const posted = await client.callTool({ name: "post_production_author_return", arguments: {
        ticket: director.ticket, agentId: directorId, reply: "创意、视觉先行", deliveries: [order("creative_research"), order("visual_design")] } });
      assert.ok(!posted.isError);
    });
    host.cancel();
    await host.finished;
    host = startProduction(file);
    const resumed = await host.next();
    assert.equal(resumed.status, "awaiting_host");
    assert.equal(resumed.dispatches[0].hostAction, "confirm_delivery");
    assert.equal(resumed.dispatches[0].ticket, director.ticket);
    await assert.rejects(host.sent(director.ticket, "/root/wrong"), /收件人/);
    const authors = await host.sent(director.ticket, directorId);
    assert.equal(authors.status, "awaiting_host");
    assert.deepEqual(authors.dispatches.map(t => t.responsibility), ["creative_research", "visual_design"]);
    const [creative, visual] = authors.dispatches;
    assert.equal(creative.hostAction, "spawn_agent");
    assert.equal(visual.hostAction, "spawn_agent");
    assert.notEqual(creative.taskName, visual.taskName);
    const creativeId = `/root/${creative.taskName}`;
    const visualId = `/root/${visual.taskName}`;
    await host.sent(creative.ticket, creativeId);
    const working = await host.sent(visual.ticket, visualId);
    assert.equal(working.status, "waiting");
    assert.deepEqual(working.outstanding.map(t => t.agentId), [creativeId, visualId]);
    await withProductionMcp(task, async call => {
      await call("post_production_author_return", { ticket: creative.ticket, agentId: creativeId, reply: "已交观看动作" });
    });
    const back = await host.next();
    assert.equal(back.status, "awaiting_host");
    const notice = back.dispatches[0];
    assert.equal(notice.hostAction, "followup_task");
    assert.equal(notice.agentId, directorId);
    await host.sent(notice.ticket, directorId);
    const revise = order("creative_research");
    await postProductionAuthorReturn(task, { ticket: notice.ticket, agentId: directorId, reply: "原创意作者补动作落点",
      deliveries: [{ ...revise, data: { ...revise.data, assignmentId: creative.assignmentId,
        shareWithAssignmentIds: [visual.assignmentId] } }] });
    const revision = await host.next();
    assert.equal(revision.status, "awaiting_host");
    assert.equal(revision.dispatches[0].hostAction, "followup_task");
    assert.equal(revision.dispatches[0].assignmentId, creative.assignmentId);
    assert.equal(revision.dispatches[0].agentId, creativeId);
    const creativeTicket = revision.dispatches[0].ticket;
    await host.sent(creativeTicket, creativeId);
    const command = { action: "progress", ticket: creativeTicket, agentId: creativeId,
      operationId: "first-trial", revision: 1, body: "  已完成首批试摆，仍在找出口。  ", refs: ["首批校样，源段 0–400ms"] };
    const posted = await coordinateProduction(task, command);
    assert.ok("progressId" in posted);
    const queued = await host.next();
    assert.equal(queued.status, "awaiting_host");
    assert.deepEqual(queued.outstanding.map(t => t.agentId), [visualId, creativeId]);
    assert.deepEqual(new Set(queued.progressDispatches.map(t => t.agentId)), new Set([directorId, visualId]));
    for (const recipient of queued.progressDispatches) await host.progressSent(recipient.progressId, recipient.agentId);
    assert.deepEqual(await coordinateProduction(task, command), posted);
    await assert.rejects(coordinateProduction(task, { ...command, body: "改写旧进展" }), /不同原件/);
    const feedback = await coordinateProduction(task, { action: "progress", ticket: visual.ticket, agentId: visualId,
      operationId: "visual-feedback", revision: 1, replyToProgressId: posted.progressId,
      needsDecision: true, body: "现有出口缺一段接管动作。" });
    assert.ok("progressId" in feedback);
    const response = await host.next();
    assert.equal(response.status, "awaiting_host");
    assert.deepEqual(new Set(response.progressDispatches.map(t => t.agentId)), new Set([directorId, creativeId]));
    for (const recipient of response.progressDispatches) await host.progressSent(recipient.progressId, recipient.agentId);
    const shared = await coordinateProduction(task, { action: "read", ticket: notice.ticket });
    assert.ok("sharedProgress" in shared && shared.sharedProgress);
    const sharedItem = shared.sharedProgress.find(entry => entry.id === posted.progressId);
    assert.equal(sharedItem && ("body" in sharedItem ? sharedItem.body : sharedItem.observation), command.body);
    assert.equal(shared.sharedProgress.find(entry => entry.id === feedback.progressId)?.replyToProgressId, posted.progressId);
    assert.equal(shared.sharedProgress.find(entry => entry.id === feedback.progressId)?.decisionPending, true);
    const decisionTicket = response.dispatches.find(entry => entry.agentId === directorId);
    assert.ok(decisionTicket);
    await host.sent(decisionTicket.ticket, directorId);
    await postProductionAuthorReturn(task, { ticket: decisionTicket.ticket, agentId: directorId,
      reply: "按当前范围继续试剪", decidedProgressIds: [feedback.progressId] });
    const decided = await coordinateProduction(task, { action: "read", ticket: decisionTicket.ticket });
    assert.ok("sharedProgress" in decided && decided.sharedProgress);
    assert.equal(decided.sharedProgress.find(entry => entry.id === feedback.progressId)?.decisionPending, false);
    const unavailable = await host.unavailable(visual.ticket, "宿主已确认视觉子代理无法接续");
    assert.equal(unavailable.status, "awaiting_host");
    assert.equal(unavailable.dispatches[0].agentId, directorId);
    assert.equal(unavailable.outstanding[0].agentId, creativeId);
    const stopped = await host.unavailable(unavailable.dispatches[0].ticket, "原导演已无法接续");
    assert.equal(stopped.status, "blocked");
    await host.finished;
    await coordinateProduction(task, { action: "open", replaceDirectorReason: "宿主已确认原导演无法接续" });
    host = startProduction(file);
    const replacement = await host.next();
    assert.equal(replacement.status, "awaiting_host");
    assert.equal(replacement.dispatches[0].hostAction, "spawn_agent");
    assert.notEqual(replacement.dispatches[0].taskName, director.taskName);
  } finally {
    host?.cancel();
    await host?.finished;
    await new Promise<void>(done => runtime.close(() => done()));
    await rm(workspace, { recursive: true, force: true });
  }
});

test("正式预检先按票面版本读结构对账，缺项可定位且不产生渲染任务", async () => {
  const ticket: HostTicket = {
    runId: "run", key: "director", code: "DIRECTOR_RESUME", ticket: "review", revision: 8,
    scope: { kind: "project" }, responsibility: "director", skills: [], needsAssignment: false,
    prompt: "正式预检", assignmentId: "assignment", sentTo: "/root/director",
    deliveries: [{ kind: "project_action", data: { action: "run_render_preflight" } }]
  };
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  let hasGap = true;
  const call: Call = async <T>(tool: string, args = {}) => {
    calls.push({ tool, args });
    if (tool === "read_skill_execution_report") return {
      status: "running", assignments: [{ assignmentId: ticket.assignmentId, agentId: ticket.sentTo }]
    } as T;
    if (tool === "read_quality_report") return {
      productionReconciliation: [{ beatId: "beat", sceneIds: ["scene"], frameRanges: [{ sceneId: "scene", startFrame: 4, endFrame: 17 }],
        structuralGaps: hasGap ? [{ code: "missing_implementation", candidateEffectCueIds: ["cue"], assetIds: ["image"] }] : [] }]
    } as T;
    if (tool === "run_render_preflight") return { id: "preflight" } as T;
    assert.fail(`未预期的工具 ${tool}`);
  };
  await assert.rejects(submitAuthorDelivery(call, "project", ticket, 0), /R8.*beat.*scene.*cue.*image/u);
  assert.deepEqual(calls.slice(1), [{ tool: "read_quality_report", args: { project_id: "project", revision: 8 } }]);
  hasGap = false;
  assert.equal((await submitAuthorDelivery(call, "project", ticket, 0)).jobId, "preflight");
  assert.equal(calls.at(-1)?.args.revision, 8);
});

test("一张多场票被原作者未交回的票暂缓，其他作者照常领取", async () => {
  const scope = { kind: "objects", objectIds: ["scene-a", "scene-b"] };
  const author = "/root/creative";
  const batch = { ticket: "batch", agentId: author, responsibility: "creative_research", scope, inputRevision: 9, hostAction: "followup_task" };
  const next = { ...batch, ticket: "another-author", agentId: "/root/visual" };
  const running = { ...batch, ticket: "previous", inputRevision: 8 };
  const call: Call = async <T>(name: string) => {
    assert.equal(name, "coordinate_production");
    return { projectId: "project", runId: "run", runStatus: "running",
      dispatches: [batch, next], outstanding: [running], unavailable: [], jobReceipts: [], waiting: [],
      pendingReconciliations: [], pendingNotifications: [], pendingOrders: [] } as T;
  };
  const result = await driveProduction(call, {});
  assert.equal(result.status, "awaiting_host");
  assert.ok("dispatchDiagnostics" in result);
  assert.deepEqual(result.dispatches, [next]);
  assert.deepEqual(result.dispatchDiagnostics, { deferredCount: 1, deferredDispatches: [
    { ticket: batch.ticket, responsibility: batch.responsibility, scope, inputRevision: 9, blockingTicket: running.ticket }
  ] });
});
