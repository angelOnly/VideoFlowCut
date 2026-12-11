import { recordReferencePlayback } from "../packages/edit-application/src/reference-playback.js";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createApplication } from "@videocut/application";
import { loadCreativeIndex } from "../references/motion-cases/skillry/tools/creative-library.mjs";
import type { ProductionUnitDraft } from "@videocut/contracts";
import { fullReferenceDraftSections, isReferenceTemplateV2 } from "../packages/contracts/src/production-unit-handoff.js";
import { runProcess } from "@videocut/speech";
import { createScene } from "@videocut/domain";
import { createServer as createVideoServer } from "../apps/server/src/app.js";
import { coordinateProduction, postProductionAuthorReturn, runProduction, withProductionMcp } from "../scripts/run-explainer-production.js";
import { HostDispatchLog, type HostTicket } from "../apps/server/src/production/host-dispatch.js";
import { submitAuthorDelivery } from "../apps/server/src/production/author-deliveries.js";
import { driveProduction, type DriverCheckpoint, type DriverSync } from "../scripts/production-driver.js";
import { ProductionConnectionError } from "../scripts/production-source-mcp.js";
import { advanceProduction, commandSchema, type Call, type DispatchTicket } from "../apps/server/src/production/coordination.js";
import { resolveAssignmentOwnership, wholeFilmVisualLead } from "../packages/edit-application/src/production-coordination.js";
import { classifyOrderRevisionCompatibility } from "../apps/server/src/production/order-revision.js";
import { directorOrderSchema } from "../apps/server/src/production/author-deliveries.js";
import { startProduction, withSourceMcp } from "../scripts/production-host.mjs";

test("同项目写入串行，独立项目继续执行，失败后原队列可继续", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "vfc-project-queues-"));
  let intercept: ((reply: import("node:http").ServerResponse) => void) | undefined;
  const runtime = createServer((_, response) => {
    if (intercept) {
      const take = intercept;
      intercept = undefined;
      take(response);
      return;
    }
    response.end(JSON.stringify({ status: "ready", runtimeId: "isolated", releaseId: process.env.VIDEOFLOWCUT_RELEASE_ID ?? "manual",
      workers: { media: true, render: true } }));
  });
  try {
    await new Promise<void>(done => runtime.listen(0, "127.0.0.1", done));
    const address = runtime.address();
    assert.ok(address && typeof address !== "string");
    const base = { workspace, runtimeOrigin: `http://127.0.0.1:${address.port}`, authorInput: "隔离调度验证" };
    const first = { ...base, operationId: "queue-a", name: "项目甲" };
    const second = { ...base, operationId: "queue-b", name: "项目乙" };
    await withProductionMcp(first, async call => {
      const cmd = <T>(task: typeof first, command: Record<string, unknown>) => call<T>("coordinate_production", { task, command });
      const openedA = await cmd<{ dispatches: DispatchTicket[] }>(first, { action: "open" });
      const openedB = await cmd<{ dispatches: DispatchTicket[] }>(second, { action: "open" });
      const a = openedA.dispatches[0]!, b = openedB.dispatches[0]!;
      const send = (task: typeof first, item: DispatchTicket, agentId: string) => cmd(task, { action: "sent", ticket: item.ticket, agentId });
      const entered = new Promise<import("node:http").ServerResponse>(resolve => { intercept = resolve; });
      const fail = assert.rejects(send(first, a, "/root/a"), /503/);
      const held = await entered;
      let sameProjectFinished = false;
      const retry = send(first, a, "/root/a").then(() => { sameProjectFinished = true; });
      try {
        await send(second, b, "/root/b");
        assert.equal(sameProjectFinished, false);
      } finally { held.writeHead(503).end(); }
      await fail;
      await retry;
      const after = await cmd<{ cursor: string }>(first, { action: "next" });
      const same = await cmd<{ unchanged?: boolean }>(first, { action: "next", after: after.cursor });
      assert.equal(same.unchanged, true);
      const app = createApplication(workspace);
      try { app.repository.createJob({ projectId: a.projectId, kind: "preview", idempotencyKey: "cursor-change", payload: {} }); }
      finally { app.repository.close(); }
      const changed = await cmd<{ unchanged?: boolean; cursor: string }>(first, { action: "next", after: after.cursor });
      assert.equal(changed.unchanged, undefined);
      assert.notEqual(changed.cursor, after.cursor);
    });
  } finally {
    runtime.closeAllConnections();
    await new Promise<void>(done => runtime.close(() => done()));
    await rm(workspace, { recursive: true, force: true });
  }
});

test("两个独立场面各派作者，照排新稿沿用无相交变化的签发版", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "vfc-scoped-drafts-"));
  const app = createApplication(workspace);
  const runtime = createServer((_, response) => response.end(JSON.stringify({ status: "ready", runtimeId: "isolated",
    releaseId: process.env.VIDEOFLOWCUT_RELEASE_ID ?? "manual", workers: { media: true, render: true } })));
  try {
    await new Promise<void>(done => runtime.listen(0, "127.0.0.1", done));
    const address = runtime.address();
    assert.ok(address && typeof address !== "string");
    const task = { workspace, runtimeOrigin: `http://127.0.0.1:${address.port}`, operationId: "scoped-draft", name: "场面照排",
      authorInput: "验证两个独立场面接件" };
    await withProductionMcp(task, async call => {
      const invoke = <T>(command: Record<string, unknown>) => call<T>("coordinate_production", { task, command });
      const { dispatches: [director] } = await invoke<{ dispatches: DispatchTicket[] }>({ action: "open" });
      const { projectId } = director!;
      const send = (ticket: string, agentId: string) => invoke({ action: "sent", ticket, agentId });
      const directorId = "/root/lead";
      await send(director!.ticket, directorId);
      const scenes = [0, 24].map((startFrame, index) => createScene({ type: "ExplainerScene", title: `${index + 1} 场`,
        purpose: "验证各场分派", startFrame, endFrame: startFrame + 24 }));
      const setup = app.repository.commit(projectId, 1, "建立两个场面", snapshot => { snapshot.scenes.push(...scenes); });
      const managedPath = "assets/source/reference.png";
      const file = join(app.getProjectRoot(projectId), managedPath);
      await mkdir(dirname(file), { recursive: true });
      const media = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nmZkAAAAASUVORK5CYII=", "base64");
      await writeFile(file, media);
      const asset = app.registerImportedAsset({ projectId, baseRevision: setup.revision.number, name: "实料",
        kind: "image", managedPath, sourceHash: createHash("sha256").update(media).digest("hex") }).asset;
      app.applyMediaAnalysis({ projectId, assetId: asset.id, metadata: { width: 1, height: 1, durationMs: 1000, hasAudio: false } });
      const signed = app.readProject(projectId).revision.number;
      const orders = scenes.map(scene => ({ kind: "director_order", data: { responsibility: "creative_research", inputRevision: signed,
        scope: { kind: "objects", objectIds: [scene.id] }, body: "按本场实料研究", expected: "原段观察" } }));
      const post = (ticket: string, agentId: string, deliveries?: unknown[]) => call("post_production_author_return", { ticket, agentId, reply: "本轮交件", deliveries });
      await post(director!.ticket, directorId, orders);
      const state = await driveProduction(call, task);
      assert.ok(state.status === "awaiting_host");
      assert.deepEqual(state.dispatches.map(item => item.scope), orders.map(order => order.data.scope));
      assert.equal(new Set(state.dispatches.map(item => item.assignmentId)).size, 2);
      for (const [index, item] of state.dispatches.entries()) await send(item.ticket, `/root/creative-${index}`);
      const pending = await invoke<{ outstanding: DispatchTicket[] }>({ action: "next" });
      assert.deepEqual(pending.outstanding.map(item => item.agentId), ["/root/creative-0", "/root/creative-1"]);
      for (const item of pending.outstanding) await post(item.ticket, item.agentId!);
      const resumed = await invoke<DispatchTicket>({ action: "resume_director", operationId: "sign-draft" });
      await send(resumed.ticket, directorId);
      const first = state.dispatches[0]!, [scene, other] = scenes;
      const draft = { ...orders[0]!.data, assignmentId: first.assignmentId, expectedHandoff: "submit_draft", referenceRequirement: "visual",
        draftUnits: [{ sceneId: scene!.id, unitId: "intro", startFrame: 0, endFrame: 24, assetIds: [asset.id] }] };
      const mixed = { ...orders[0]!.data, assignmentId: first.assignmentId, scope: { kind: "objects", objectIds: scenes.map(entry => entry.id) } };
      await post(resumed.ticket, directorId, [{ kind: "director_order", data: draft }, { kind: "director_order", data: draft },
        { kind: "director_order", data: mixed }, { kind: "director_order", data: draft }]);
      await assert.rejects(invoke({ action: "issue", sourceTicket: resumed.ticket, deliveryIndex: 2 }), /多个负责人/);
      const unrelated = app.repository.commit(projectId, signed, "只改另一场内部标题", (snapshot, impact) => {
        snapshot.scenes.find(entry => entry.id === other!.id)!.title = "后场新标题";
        impact.changed.push(other!.id);
        impact.dirtyRanges.push({ startFrame: 24, endFrame: 48, reason: "后场标题" });
      });
      const issue = { action: "issue", sourceTicket: resumed.ticket, deliveryIndex: 0 };
      const allowed = await invoke<DispatchTicket>(issue);
      assert.equal(allowed.inputRevision, signed);
      assert.deepEqual(await invoke(issue), allowed);
      const received = await invoke<{ context: { revisionCheck: { status: string; checkedRevision: number } } }>({ action: "read", ticket: allowed.ticket });
      assert.equal(received.context.revisionCheck.status, "safe_to_continue");
      assert.equal(received.context.revisionCheck.checkedRevision, unrelated.revision.number);
      const reportAtIssue = await app.readSkillExecutionReport({ projectId, runId: director!.runId });
      const reviewedReference = { id: "isolated-reference-decision", category: "visual" as const, decision: "核对原片", rationale: "已确定试演依据",
        objectIds: [scene!.id], evidence: [], inputRevision: signed, createdAt: new Date().toISOString(), researchReferences: [{ kind: "creative" as const,
          id: "002-c01", sourceSha256: loadCreativeIndex(resolve("references/motion-cases/skillry")).source_sha256, startMs: 100, endMs: 900 }] };
      const withReference = directorOrderSchema.parse({ kind: "director_order", data: { ...draft, inputRefs: [reviewedReference.id] } }).data;
      const before = app.readProject(projectId, signed);
      const reportWithReference = { ...reportAtIssue, creativeDecisions: [...reportAtIssue.creativeDecisions, reviewedReference] };
      const history = app.repository.listRevisions(projectId);
      const compatible = await classifyOrderRevisionCompatibility(withReference, before, unrelated, history, reportWithReference);
      assert.equal(compatible.status, "safe_to_continue");
      assert.deepEqual(compatible.affectedUnits, []);
      assert.ok(compatible.reusableInputs.includes(reviewedReference.id));
      assert.equal((await classifyOrderRevisionCompatibility(withReference, before, unrelated, [], reportWithReference)).status, "unknown");
      const assetChange = app.repository.commit(projectId, unrelated.revision.number, "素材指纹变化", snapshot => {
        snapshot.assets.find(entry => entry.id === asset.id)!.sourceHash = "a".repeat(64);
      });
      await assert.rejects(invoke({ ...issue, deliveryIndex: 1 }), /conflict.*素材/);
      app.repository.commit(projectId, assetChange.revision.number, "本场接点变化", snapshot => {
        snapshot.scenes.find(entry => entry.id === scene!.id)!.endFrame = 23;
      });
      await assert.rejects(invoke({ ...issue, deliveryIndex: 3 }), /conflict.*相邻接点/);

      const latest = app.readProject(projectId);
      const affected = await classifyOrderRevisionCompatibility(withReference, before, latest, app.repository.listRevisions(projectId), reportWithReference);
      assert.deepEqual(affected.affectedUnits, [{ sceneId: scene!.id, unitId: "intro" }]);
      assert.ok(affected.affectedDependencies.includes(other!.id));
      assert.ok(affected.reusableInputs.includes(reviewedReference.id));
      const signVisual = async (operationId: string, deliveries: unknown[]) => {
        const ticket = await invoke<DispatchTicket>({ action: "resume_director", operationId });
        await send(ticket.ticket, directorId);
        await post(ticket.ticket, directorId, deliveries);
        return Promise.all(deliveries.map((_, deliveryIndex) => invoke<DispatchTicket>({ action: "issue", sourceTicket: ticket.ticket, deliveryIndex })));
      };
      const look = { responsibility: "visual_design", inputRevision: latest.revision.number,
        visualTask: { kind: "inspect_material", assetIds: [], checks: ["framing"] } };
      const [lead] = await signVisual("whole-film-visual", [{ kind: "director_order", data: { ...look, scope: { kind: "project" } } }]);
      await send(lead!.ticket, "/root/visual-lead");
      await call("post_production_author_return", { ticket: lead!.ticket, agentId: "/root/visual-lead", reply: "整片看料结果",
        materialObservation: { items: [], needs: ["分别核对两个场面"] } });
      const localVisual = await signVisual("local-visuals", scenes.map(entry => ({ kind: "director_order", data: { ...look,
        assignmentId: lead!.assignmentId, replacementReason: "场面可独立试剪", scope: { kind: "objects", objectIds: [entry.id] } } })));
      for (const [index, item] of localVisual.entries()) await send(item.ticket, `/root/visual-${index}`);
      const report = await app.readSkillExecutionReport({ projectId, runId: director!.runId });
      assert.equal(wholeFilmVisualLead(latest.snapshot, report)?.assignmentId, lead!.assignmentId);
      for (const item of localVisual) {
        const owner = resolveAssignmentOwnership(latest.snapshot, report.assignments, "visual_design", item.scope);
        assert.equal(owner.status === "resolved" && owner.assignment.assignmentId, item.assignmentId);
      }
    });
  } finally {
    app.repository.close();
    runtime.closeAllConnections();
    await new Promise<void>(done => runtime.close(() => done()));
    await rm(workspace, { recursive: true, force: true });
  }
});

test("源码 MCP 只按导演原件出票，状态查询与正式交件各自办理", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "vfc-director-orders-"));
  const app = createApplication(workspace);
  let reviewServer: Awaited<ReturnType<typeof createVideoServer>> | undefined;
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
      scope: { kind: "frames", startFrame: 0, endFrame: 24 }, stageReview: { workbench: true, purpose: "playback" },
      body: "在隔离工作台核对首帧范围", expected: "阶段观察与问题编号" } };
    await postProductionAuthorReturn(resume, { ticket: reviewDirector.ticket, agentId: directorAgent, reply: "签发阶段审片",
      deliveries: [{ ...reviewOrder, data: { ...reviewOrder.data, stageReview: { workbench: true } } }, reviewOrder] });
    await assert.rejects(invoke({ action: "issue", sourceTicket: reviewDirector.ticket, deliveryIndex: 0 }), /缺 purpose/u);
    await invoke({ action: "reject_order", sourceTicket: reviewDirector.ticket, deliveryIndex: 0, reason: "缺 purpose" });
    const reviewIssue = { action: "issue" as const, sourceTicket: reviewDirector.ticket, deliveryIndex: 1 };
    const reviewTicket = await invoke(reviewIssue);
    assert.deepEqual(await invoke(reviewIssue), reviewTicket);
    assert.ok("ticket" in reviewTicket && "runId" in reviewTicket);
    assert.equal(reviewTicket.runId, runId);
    const reviewer = "/root/quality";
    await invoke({ action: "sent", ticket: reviewTicket.ticket, agentId: reviewer });
    const stageInput = await invoke({ action: "read", ticket: reviewTicket.ticket });
    assert.ok("context" in stageInput);
    assert.doesNotMatch(JSON.stringify(stageInput.context), /deliveryObservation/u);
    const web = reviewServer = await createVideoServer({ workspaceRoot: workspace });
    const observationRoute = `/api/projects/${projectId}/workbench-observations`;
    const saveObservation = async (payload: Record<string, unknown>) => {
      const response = await web.app.inject({ method: "POST", url: observationRoute, payload: { runId, observer: reviewer, pass: "mute_visual", ...payload } });
      assert.equal(response.statusCode, 200, response.body);
      return response.json<{ evidenceId: string; findingIds: string[] }>();
    };
    const initialObservation = await saveObservation({ operationId: "stage-observation", revision: roughCut.revision.number,
      method: "continuous_video", startFrame: 0, endFrame: 1, playedRange: { startFrame: 0, endFrame: 2 },
      observation: "测试位置", finding: { severity: "minor", category: "typography",
        summary: "测试问题", impact: "测试读回", objectId: roughCut.snapshot.scenes[0]!.id } });
    const frameOnly = await saveObservation({ operationId: "stage-frame-only", revision: roughCut.revision.number,
      method: "frames", startFrame: 0, endFrame: 1, observation: "仅核对静态位置" });
    await postProductionAuthorReturn(resume, { ticket: reviewTicket.ticket, agentId: reviewer, reply: "登记隔离测试观察",
      deliveries: [frameOnly, initialObservation].map(({ evidenceId }) => ({ kind: "project_action",
        data: { action: "record_editorial_quality_review", params: { evidence_ids: [evidenceId] } } })) });
    const stage = await invoke({ action: "reconcile", ticket: reviewTicket.ticket });
    assert.ok("deliveries" in stage && Array.isArray(stage.deliveries));
    assert.match(JSON.stringify(stage.deliveries[0]), /实际播放所申报的范围/u);
    const delivery = stage.deliveries[1];
    assert.ok(delivery && "status" in delivery);
    assert.equal(delivery.status, "registered", JSON.stringify(stage.deliveries));
    const report = await app.readSkillExecutionReport({ projectId, runId });
    assert.equal(report.editorialReview?.evidenceRecords?.[0].observer, reviewer);
    const finding = report.editorialReview?.findings[0];
    assert.ok(finding);
    assert.ok(delivery.result?.objectIds.includes(finding.id));
    const repeatedStage = await invoke({ action: "reconcile", ticket: reviewTicket.ticket });
    assert.ok("deliveries" in repeatedStage && Array.isArray(repeatedStage.deliveries));
    assert.deepEqual(repeatedStage.deliveries[1], delivery);
    assert.match(JSON.stringify(repeatedStage.deliveries[0]), /实际播放所申报的范围/u);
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
        inputRevision: repaired.revision.number, stageReview: { ...reviewOrder.data.stageReview, findingIds: [finding.id] } } }] });
    const recheck = await invoke({ action: "issue", sourceTicket: reviewNotice.ticket, deliveryIndex: 0 });
    assert.ok("ticket" in recheck && "agentId" in recheck);
    assert.equal(recheck.agentId, reviewer);
    await invoke({ action: "sent", ticket: recheck.ticket, agentId: reviewer });
    const observation = await saveObservation({ operationId: "stage-recheck-evidence", revision: repaired.revision.number,
      method: "continuous_video", startFrame: 0, endFrame: 2, playedRange: { startFrame: 0, endFrame: 2 }, observation: "隔离数据模拟新版复查" });
    const resolved = await web.app.inject({ method: "POST", url: `/api/projects/${projectId}/editorial-resolutions`, payload: {
      runId, operationId: "stage-close", revision: repaired.revision.number, pass: "mute_visual",
      findingId: finding.id, evidenceIds: [observation.evidenceId], note: "复查确认" } });
    assert.equal(resolved.statusCode, 200, resolved.body);
    await web.app.close(); web.application.close();
    reviewServer = undefined;
    await postProductionAuthorReturn(resume, { ticket: recheck.ticket, agentId: reviewer, reply: "完成隔离回归复查",
      deliveries: [{ kind: "project_action", data: { action: "record_editorial_quality_review",
        params: { evidence_ids: [observation.evidenceId] } } }] });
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
    const previewJob = app.submitPreview({ projectId, revision: repaired.revision.number, fromFrame: 0, toFrame: 24,
      idempotencyKey: "stage-review-preview" });
    app.updateJob(previewJob.id, { status: "succeeded", result: { revision: repaired.revision.number, fromFrame: 0, toFrame: 24 } });
    await postProductionAuthorReturn(resume, { ticket: replacementDirector.ticket, agentId: directorAgent, reply: "以新版接替旧票",
      deliveries: [{ ...reviewOrder, data: { ...reviewOrder.data, assignmentId: reviewTicket.assignmentId,
        inputRevision: repaired.revision.number, replacesReviewTicketId: oldReview.ticket,
        stageReview: { previewJobId: previewJob.id, purpose: "playback" } } }] });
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
    const previewInput = await invoke({ action: "read", ticket: replacementReview.ticket });
    assert.ok("context" in previewInput);
    assert.equal((previewInput.context as { inputs: { previewJobId: string } }).inputs.previewJobId, previewJob.id);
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
    const draftOrder = { kind: "director_order", data: { responsibility: "creative_research", inputRevision: draftRevision,
        scope: { kind: "objects", objectIds: [sceneId] }, assignmentId: researchTicket.assignmentId, body: "用本片素材试演", expected: "两份正式稿",
        expectedHandoff: "submit_draft", draftUnits: units } };
    await postProductionAuthorReturn(resume, { ticket: draftDirector.ticket, agentId: directorAgent, reply: "要两段正式照排",
      deliveries: [draftOrder, { ...draftOrder, data: { ...draftOrder.data, referenceRequirement: "visual" } }] });
    await assert.rejects(invoke({ action: "issue", sourceTicket: draftDirector.ticket, deliveryIndex: 0 }), /缺 referenceRequirement/u);
    await invoke({ action: "reject_order", sourceTicket: draftDirector.ticket, deliveryIndex: 0, reason: "缺 referenceRequirement" });
    const draftTicket = await invoke({ action: "issue", sourceTicket: draftDirector.ticket, deliveryIndex: 1 });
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
          body: "按顺序帧核对画面变化，交两段完整照排", expected: "两份正式稿", expectedHandoff: "submit_draft", referenceRequirement: "visual", draftUnits: units } }] });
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
      const frameSource = { id: reference.id, source_sha256: reference.sourceSha256, range: sourceRange };
      const capture = { ticket: approvalDraft.ticket, agentId: creative, sceneId, unitId: unit.unitId };
      const researchPage = (unitId: string, pass: "first" | "reverse", sample_fps: number) =>
        call<{ page_ref: string; frame_count: number }>("inspect_motion_reference_frames", {
          ...frameSource, sample_fps, capture: { ...capture, unitId, pass }
        });
      const firstPage = await researchPage(unit.unitId, "first", 5);
      const reversePage = await researchPage(unit.unitId, "reverse", 12);
      assert.ok(firstPage.frame_count > 1 && reversePage.frame_count > firstPage.frame_count);
      assert.notEqual(firstPage.page_ref, reversePage.page_ref);
      const template = { schemaVersion: 2 as const, relations: [],
        research: { referenceId: reference.id, sourceSha256: reference.sourceSha256, sourceRange,
          watchEvidence: { mode: "sampled_frames" as const, watchedRanges: [sourceRange],
            observations: [{ sourceMs: 120, observation: "全幅暗色面" }], evidenceRefs: [firstPage.page_ref, reversePage.page_ref, "原片 120 ms"],
            reverseAudit: { mode: "sampled_frames" as const, watchedRanges: [sourceRange], evidenceRefs: [reversePage.page_ref], reconciled: true,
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
      const partial = { ...authorReturn, unitReturn: { sceneId, unitId: unit.unitId, operationId: "first-unit" },
        manuscript: { research, units: [manuscript.units[0]] } };
      const received = await post(partial);
      assert.deepEqual(await post(partial), received);
      const continuationServer = reviewServer = await createVideoServer({ workspaceRoot: workspace });
      const continuation = async () => {
        const response = await continuationServer.app.inject(`/api/projects/${projectId}/production-status?runId=${runId}&view=continuation`);
        assert.equal(response.statusCode, 200, response.body);
        return response.json() as { pending: Array<{ key: string; ticket?: string; unitReturnId?: string; step: string }>;
          receipts: Array<{ key: string; ticket?: string; agentId?: string; sentAt?: string; receivedAt?: string }> };
      };
      assert.ok((await continuation()).pending.some(item => item.ticket === approvalDraft.ticket
        && item.unitReturnId === "first-unit" && item.step === "register_return"));
      const partialQueue = await coordinate<{ outstanding: Array<{ ticket: string; authorWork?: { pendingUnits: Array<{ unitId: string }> } }> }>({ action: "next" });
      assert.deepEqual(partialQueue.outstanding.find(item => item.ticket === approvalDraft.ticket)?.authorWork?.pendingUnits.map(item => item.unitId), [second.unitId]);
      const ongoing = await coordinate<{ targetResults: Array<{ status: string }> }>({ action: "reconcile", ticket: approvalDraft.ticket });
      assert.deepEqual(ongoing.targetResults.map(row => row.status), ["fulfilled", "in_progress"], JSON.stringify(ongoing));
      const unitQueue = await coordinate<{ pendingUnitNotifications: Array<{ sourceTicket: string; unitReturnId: string; draftId: string; files: { manuscript: { sha256: string } } }> }>({ action: "next" });
      const earlyUnit = unitQueue.pendingUnitNotifications.find(item => item.sourceTicket === approvalDraft.ticket);
      assert.equal(earlyUnit?.unitReturnId, "first-unit");
      assert.match(earlyUnit!.draftId, /^unit_draft_/);
      assert.equal(earlyUnit!.files.manuscript.sha256, createHash("sha256").update(body).digest("hex"));
      const notified = await coordinate({ action: "notify", sourceTicket: approvalDraft.ticket, unitReturnId: earlyUnit!.unitReturnId });
      assert.deepEqual(await coordinate({ action: "notify", sourceTicket: approvalDraft.ticket, unitReturnId: earlyUnit!.unitReturnId }), notified);
      const waitingToDeliver = (await continuation()).pending.find(item => item.ticket === approvalDraft.ticket
        && item.unitReturnId === "first-unit" && item.step === "deliver_director");
      assert.ok(waitingToDeliver);
      assert.ok(!(await continuation()).receipts.some(item => item.ticket === notified.ticket));
      await coordinate({ action: "sent", ticket: notified.ticket, agentId: directorAgent });
      const delivered = await continuation();
      const receipt = delivered.receipts.find(item => item.ticket === notified.ticket && item.agentId === directorAgent);
      assert.ok(receipt);
      assert.ok(receipt.receivedAt && Number.isFinite(Date.parse(receipt.receivedAt)));
      assert.deepEqual({ ...receipt, sentAt: undefined, receivedAt: undefined }, { key: waitingToDeliver.key, ticket: notified.ticket,
        kind: "director_delivery", agentId: directorAgent, sourceTicket: approvalDraft.ticket, sourceAgentId: creative,
        unitReturnId: "first-unit", unitId: unit.unitId, sceneId, sentAt: undefined, receivedAt: undefined });
      assert.ok(receipt.sentAt && Number.isFinite(Date.parse(receipt.sentAt)));
      assert.ok(!delivered.pending.some(item => item.ticket === approvalDraft.ticket && item.unitReturnId === "first-unit"));
      assert.ok(delivered.pending.some(item => item.ticket === notified.ticket && item.step === "read_director"));
      const readDraft = { action: "read", ticket: notified.ticket, unitReturnId: "first-unit" };
      const draftWithoutIdentity = await coordinate<{ receiptStatus: string }>(readDraft);
      assert.equal(draftWithoutIdentity.receiptStatus, "unconfirmed");
      const readback = await call.fromHost("coordinate_production", { task: resume, command: readDraft }, {
        "x-codex-turn-metadata": { session_id: "fixture-main", thread_id: "director-thread",
          turn_id: "director-read", agent_path: directorAgent }
      }) as { receiptStatus: string; sourceDelivery: { manuscripts: Array<{ body: string }> } };
      assert.equal(readback.receiptStatus, "recorded");
      assert.equal(readback.sourceDelivery.manuscripts[0].body, body);
      assert.ok(!(await continuation()).pending.some(item => item.ticket === notified.ticket && item.step === "read_director"));
      const secondFirst = await researchPage(second.unitId, "first", 5);
      const secondReverse = await researchPage(second.unitId, "reverse", 12);
      const secondWatch = { ...failedTemplate.research.watchEvidence, evidenceRefs: [secondFirst.page_ref, secondReverse.page_ref],
        reverseAudit: { ...failedTemplate.research.watchEvidence.reverseAudit, evidenceRefs: [secondReverse.page_ref] } };
      const secondReturn = { ...authorReturn, unitReturn: { sceneId, unitId: second.unitId, operationId: "second-unit" },
        manuscript: { research: [], units: [{ ...manuscript.units[1], research: { decisionId: "not-needed-for-failing-proof" },
          template: { ...failedTemplate, research: { ...failedTemplate.research, watchEvidence: secondWatch } } }] } };
      await post(secondReturn);
      const released = await coordinate<{ outstanding: Array<{ ticket: string }>; pendingReconciliations: string[] }>({ action: "next" });
      assert.ok(!released.outstanding.some(item => item.ticket === approvalDraft.ticket));
      assert.ok(released.pendingReconciliations.includes(approvalDraft.ticket));
      const approved = await coordinate<{ targetResults: Array<{ status: string }> }>({ action: "reconcile", ticket: approvalDraft.ticket });
      assert.ok("targetResults" in approved);
      assert.deepEqual(approved.targetResults.map(row => row.status), ["fulfilled", "registration_failed"], JSON.stringify(approved));
      const approvalReport = await app.readSkillExecutionReport({ projectId, runId });
      const frozen = approvalReport.unitHandoffs?.find(event => event.action === "submit_draft" && event.draft.unitId === unit.unitId);
      assert.ok(frozen?.action === "submit_draft");
      assert.equal(frozen.draft.referenceRequirement, "visual");
      const frozenTrial = frozen.draft.materialTrial!;
      const trialPage = await call<{ source_hash: string; frame_count: number }>("inspect_motion_reference_frames", {
        file_source: { kind: "trial", ...capture, path: frozenTrial.path, sha256: frozenTrial.sha256 },
        range: { startMs: 100, endMs: 480 }, sample_fps: 12
      });
      assert.equal(trialPage.source_hash, trialSha);
      assert.ok(trialPage.frame_count > 1);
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
      await post(partial);
      const recovered = await coordinate<typeof approved>({ action: "reconcile", ticket: approvalDraft.ticket });
      assert.deepEqual(recovered, approved);
      await post(authorReturn);
      const reconciledReport = await app.readSkillExecutionReport({ projectId, runId });
      assert.equal(reconciledReport.unitHandoffs?.filter(event => event.operationId === frozen.operationId).length, 1);

      const visual = approvalReport.assignments.find(owner => owner.responsibilities.includes("visual_design"))!;
      const trialDirector = await coordinate({ action: "resume_director", operationId: "approved-trial" });
      await coordinate({ action: "sent", ticket: trialDirector.ticket, agentId: directorAgent });
      await post({ ticket: trialDirector.ticket, agentId: directorAgent, reply: "按审批后的原稿试剪",
        deliveries: [{ kind: "director_order", data: { responsibility: "visual_design", inputRevision: draftRevision,
          scope: { kind: "objects", objectIds: [sceneId] }, assignmentId: visual.assignmentId, body: "按本票冻结原稿试剪", expected: "动态对照",
          expectedHandoff: "submit_comparison", handoffUnits: [
            { sceneId, unitId: unit.unitId, draftId: frozen.draft.id, ...targetRange },
            { sceneId, unitId: second.unitId, draftId: "unavailable-unit", startFrame: second.startFrame, endFrame: second.endFrame }
          ] } }] });
      const trial = await coordinate({ action: "issue", sourceTicket: trialDirector.ticket, deliveryIndex: 0 });
      await coordinate({ action: "sent", ticket: trial.ticket, agentId: visual.agentId });
      const originalOnly = await coordinate<{ context: { referenceRequirement: string; inputs: { draft: { path?: string } } } }>(
        { action: "read", ticket: trial.ticket, draftId: frozen.draft.id });
      assert.equal(originalOnly.context.referenceRequirement, "visual");
      assert.equal(originalOnly.context.inputs.draft.path, undefined);
      const visualPage = await call<typeof firstPage>("inspect_motion_reference_frames", {
        ...frameSource, sample_fps: 5, capture: { ...capture, ticket: trial.ticket, agentId: visual.agentId, pass: "visual", draftId: frozen.draft.id }
      });
      assert.ok(visualPage.frame_count > 1);
      assert.notEqual(visualPage.page_ref, firstPage.page_ref);
      await coordinate({ action: "progress", ticket: trial.ticket, agentId: visual.agentId, revision: draftRevision,
        operationId: "visual-observed", body: "独立看过原片暗色面", refs: [visualPage.page_ref],
        referenceCheck: { draftId: frozen.draft.id, mode: "sampled_frames", outcome: "observed" } });
      const view = await coordinate<{ context: { inputs: { draft: ProductionUnitDraft } } }>({ action: "read", ticket: trial.ticket, draftId: frozen.draft.id });
      assert.equal(view.context.inputs.draft.id, frozen.draft.id);
      assert.equal(view.context.inputs.draft.path, frozen.draft.path);
      assert.equal(view.context.inputs.draft.sha256, frozen.draft.sha256);
      assert.deepEqual(view.context.inputs.draft.reference, frozen.draft.reference);
      assert.deepEqual(view.context.inputs.draft.template, frozen.draft.template);
      assert.deepEqual(view.context.inputs.draft.deviationApprovals, frozen.draft.deviationApprovals);
      await assert.rejects(coordinate({ action: "read", ticket: trial.ticket, draftId: "unavailable-unit" }), /尚未就绪/u);
      await post({ ticket: trial.ticket, agentId: visual.agentId, unitReturn: { sceneId, unitId: unit.unitId, operationId: "visual-return" }, reply: "独立核验发现原稿没有明确暗色面的持续范围",
        deliveries: [{ kind: "handoff", data: { action: "return_draft", draftId: frozen.draft.id, assignmentId: visual.assignmentId,
          inputRevision: draftRevision, sourceMs: 120, projectFrame: targetRange.startFrame,
          gap: "A3 未注明从入口保持到出口", impact: "无法核对背景持续范围" } }] });
      const returned = await coordinate<{ targetResults: Array<{ status: string }> }>({ action: "reconcile", ticket: trial.ticket });
      assert.equal(returned.targetResults[0]?.status, "returned", JSON.stringify(returned));
      const returnedEvent = (await app.readSkillExecutionReport({ projectId, runId })).unitHandoffs?.at(-1);
      assert.ok(returnedEvent?.action === "return_draft");
      assert.equal(returnedEvent.draftId, frozen.draft.id);
      assert.equal(returnedEvent.assignmentId, visual.assignmentId);
      await post({ ticket: trial.ticket, agentId: visual.agentId, reply: "本票已办，另一单元待补原稿。" });
      const amendedBody = body.replace(originalObservation, originalObservation.replace("暗色面持续保持", "暗色面从入口到出口保持全幅"));
      // 直接写入无原票方式的旧稿，用旧播放回执覆盖既有恢复分支。
      const playback = { referenceId: reference.id, sourceSha256: reference.sourceSha256, range: sourceRange };
      const [legacyFirst, legacyReverse] = await Promise.all([recordReferencePlayback(workspace, playback), recordReferencePlayback(workspace, playback)]);
      const amendedResearch = { ...template.research, watchEvidence: { ...template.research.watchEvidence,
        mode: "original_speed" as const, evidenceRefs: [legacyFirst, legacyReverse],
        reverseAudit: { ...template.research.watchEvidence.reverseAudit, mode: "original_speed" as const, evidenceRefs: [legacyReverse] },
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
      // 模拟旧在办稿没有记录原票方式，仍可定位原件和交普通进展。
      const amendedView = await coordinate<{ context: { instruction: string; referenceRequirement?: string;
        inputs: { draft: { id: string; path?: string } } } }>({ action: "read", ticket: amendedTrial.ticket });
      assert.equal(amendedView.context.inputs.draft.id, next.draft.id);
      assert.equal(amendedView.context.inputs.draft.path, undefined);
      assert.equal(amendedView.context.referenceRequirement, undefined);
      assert.match(amendedView.context.instruction, /原单元续签/u);
      const legacyProgress = { action: "progress", ticket: amendedTrial.ticket, agentId: visual.agentId,
        revision: draftRevision, operationId: "legacy-progress", body: "已定位原片，等待导演续签" };
      await coordinate(legacyProgress);
      await assert.rejects(coordinate({ ...legacyProgress, operationId: "legacy-observed",
        referenceCheck: { draftId: next.draft.id, mode: "original_speed", outcome: "observed" }, refs: [legacyFirst] }), /原单元续签/u);
      await assert.rejects(coordinate({ action: "prepare_unit_trial", ticket: amendedTrial.ticket, agentId: visual.agentId,
        operationId: "legacy-trial", rootStartFrame: 0, work: {} }), /原单元续签/u);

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
    if (reviewServer) {
      await reviewServer.app.close();
      reviewServer.application.close();
    }
    await new Promise<void>(done => runtime.close(() => done()));
    app.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("源码 MCP 统一同场局部接替的待办、出票、送达和回件", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "vfc-object-replacement-"));
  const app = createApplication(workspace);
  const runtime = createServer((_, res) => res.end(JSON.stringify({ status: "ready", runtimeId: "isolated",
    releaseId: process.env.VIDEOFLOWCUT_RELEASE_ID ?? "manual", workers: { media: true, render: true } })));
  try {
    await new Promise<void>(done => runtime.listen(0, "127.0.0.1", done));
    const address = runtime.address();
    assert.ok(address && typeof address !== "string");
    const task = { workspace, runtimeOrigin: `http://127.0.0.1:${address.port}`, name: "验证同场对象接替",
      operationId: "object-replacement", authorInput: "同场两个独立剪辑" };
    await withProductionMcp(task, async call => {
      const invoke = <T>(command: Record<string, unknown>) => call<T>("coordinate_production", { task, command });
      const opened = await invoke<{ projectId: string; runId: string; dispatches: DispatchTicket[] }>({ action: "open" });
      const { projectId, runId } = opened;
      const [director] = opened.dispatches;
      assert.ok(director);
      const directorId = "/root/director";
      const send = (ticket: DispatchTicket, agentId: string) => invoke({ action: "sent", ticket: ticket.ticket, agentId });
      const reply = (ticket: DispatchTicket, agentId: string, deliveries?: unknown[]) => call("post_production_author_return",
        { ticket: ticket.ticket, agentId, reply: "完成本票", deliveries });
      await send(director, directorId);

      const path = join(app.getProjectRoot(projectId), "assets", "source", "trial.png");
      await mkdir(dirname(path), { recursive: true });
      const pixels = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nmZkAAAAASUVORK5CYII=", "base64");
      await writeFile(path, pixels);
      const asset = app.registerImportedAsset({ projectId, baseRevision: app.readProject(projectId).revision.number,
        name: "隔离素材", kind: "image", managedPath: "assets/source/trial.png",
        sourceHash: createHash("sha256").update(pixels).digest("hex") }).asset;
      app.applyMediaAnalysis({ projectId, assetId: asset.id, metadata: { width: 1, height: 1, durationMs: 1000, hasAudio: false } });
      const { revision } = app.repository.commit(projectId, app.readProject(projectId).revision.number, "建立同场的片头和片尾", snapshot => {
        const scene = createScene({ type: "ExplainerScene", title: "同场独立剪辑", purpose: "范围检查", startFrame: 0, endFrame: 24 });
        snapshot.scenes.push(scene);
        const track = snapshot.timeline.tracks.find(item => item.kind === "video")!;
        for (const [id, startFrame, endFrame] of [["opening", 0, 12], ["ending", 12, 24]] as const)
          snapshot.timeline.items.push({ id, trackId: track.id, sceneId: scene.id, assetId: asset.id,
            startFrame, endFrame, sourceStartFrame: 0, sourceEndFrame: 12, disabled: false });
        snapshot.timeline.durationInFrames = 24;
      });
      const order = (scope: DispatchTicket["scope"], fields: Record<string, string> = {}) => ({ kind: "director_order",
        data: { responsibility: "creative_research", scope, inputRevision: revision.number, body: "研究当前对象", expected: "实际观察", ...fields } });
      const issue = (ticket: DispatchTicket, deliveryIndex = 0) => invoke<DispatchTicket>({ action: "issue", sourceTicket: ticket.ticket, deliveryIndex });
      const resume = async (operationId: string, ...deliveries: unknown[]) => {
        const ticket = await invoke<DispatchTicket>({ action: "resume_director", operationId });
        await send(ticket, directorId);
        await reply(ticket, directorId, deliveries);
        return ticket;
      };
      await reply(director, directorId, [order({ kind: "project" })]);
      const original = await issue(director);
      await send(original, "/root/original");
      await reply(original, "/root/original");

      const objects = (...objectIds: string[]) => ({ kind: "objects" as const, objectIds });
      const replacement = await issue(await resume("ending-replacement", order(objects("ending"), {
        assignmentId: original.assignmentId!, replacementReason: "仅接替片尾"
      })));
      await send(replacement, "/root/replacement");
      await reply(replacement, "/root/replacement");
      const signed = await resume("separate-review", order(objects("opening"), { assignmentId: original.assignmentId! }),
        order(objects("ending"), { assignmentId: replacement.assignmentId! }),
        order(objects("opening", "ending"), { assignmentId: original.assignmentId! }));

      const status = await call<{ actions: Array<{ code: string; assignmentId?: string }> }>("read_production_status", {
        project_id: projectId, run_id: runId, view: "coordination_summary", completion_scope: { kind: "objects", object_ids: ["opening"] }
      });
      assert.ok(status.actions.some(action => action.code === "RESEARCH_PENDING" && action.assignmentId === original.assignmentId));
      const first = await issue(signed);
      const last = await issue(signed, 1);
      assert.equal(first.agentId, "/root/original");
      assert.equal(last.agentId, "/root/replacement");
      await assert.rejects(issue(signed, 2), /多个负责人/u);
      await assert.rejects(send(first, "/root/replacement"), /收件人/u);
      await send(first, "/root/original");
      await reply(first, "/root/original", [{ kind: "receipt", data: { objectType: "asset", id: asset.id } }]);
      const reconciled = await invoke<{ deliveries: Array<{ status: string }> }>({ action: "reconcile", ticket: first.ticket });
      assert.equal(reconciled.deliveries[0]?.status, "registered");
      const read = await invoke<{ sentTo: string; returnedBy: string }>({ action: "read", ticket: first.ticket });
      assert.equal(read.sentTo, "/root/original");
      assert.equal(read.returnedBy, read.sentTo);
    });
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
    const key = createHash("sha256").update(JSON.stringify([cli.projectId, cli.runId])).digest("hex");
    const readCheckpoint = (): DriverCheckpoint => {
      const database = new DatabaseSync(join(workspace, "production-dispatch", `driver-state-${key}.sqlite`), { readOnly: true });
      try { return JSON.parse(String(database.prepare("SELECT state_value FROM driver_state WHERE state_key = 'next'").get()?.state_value)); }
      finally { database.close(); }
    };
    const checkpoint = readCheckpoint();
    assert.equal(checkpoint.runId, cli.runId);
    assert.equal(checkpoint.revision, 1);
    assert.match(checkpoint.cursor, /^[a-f0-9]{32}$/u);
    host = startProduction(file);
    const initial = await host.next();
    assert.equal(initial.status, "awaiting_host");
    const [director] = initial.dispatches;
    assert.equal(director.ticket, cli.dispatches[0].ticket);
    assert.deepEqual(readCheckpoint(), checkpoint, "重启读回原检查点，并从正式 Run 重新领取尚未送达的原票");
    assert.equal((await host.next()).continuation?.fullQueue, false);
    const fresh = await host.next({ fresh: true });
    assert.equal(fresh.status, "awaiting_host");
    assert.equal(fresh.continuation?.fullQueue, true, "新回合沿原驱动清除内存摘要，首次读不带游标");
    assert.equal(fresh.dispatches[0].ticket, director.ticket);
    assert.equal(director.hostAction, "spawn_agent");
    assert.equal(director.responsibility, "director");
    const hostMetaFor = (sessionId: string) => ({ "x-codex-turn-metadata": { session_id: sessionId, thread_id: sessionId, turn_id: "start" } });
    const mainMeta = hostMetaFor("fixture-main");
    const otherMeta = hostMetaFor("fixture-other");
    const starts = await withProductionMcp(task, async call => Promise.all([
      host!.claimDispatch(director.ticket, "shared-attempt", mainMeta),
      call.fromHost("coordinate_production", { task, command: { action: "claim_dispatch", ticket: director.ticket,
        attemptId: "other-attempt" } }, otherMeta)
    ])) as Array<{ result: string }>;
    assert.deepEqual(starts.map(value => value.result).sort(), ["claimed", "host_replaced"]);
    const hostMeta = starts[0].result === "claimed" ? mainMeta : otherMeta;
    const repeated = await host.claimDispatch(director.ticket, starts[0].result === "claimed" ? "shared-attempt" : "other-attempt", hostMeta) as { result: string };
    assert.equal(repeated.result, "reconcile_attempt");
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
    const rejected = await host.claimDispatch(visual.ticket, "later-first", hostMeta) as { result: string; dispatchNext: DispatchTicket };
    assert.equal(rejected.result, "reselect");
    assert.equal(rejected.dispatchNext.ticket, creative.ticket);
    const creativeId = `/root/${creative.taskName}`;
    const visualId = `/root/${visual.taskName}`;
    await host.claimDispatch(creative.ticket, "native-creative", hostMeta);
    await host.sent(creative.ticket, creativeId, "native-creative");
    await host.claimDispatch(visual.ticket, "native-visual", hostMeta);
    const working = await host.sent(visual.ticket, visualId, "native-visual");
    assert.equal(working.status, "waiting");
    assert.deepEqual(working.outstanding.map(t => t.agentId), [creativeId, visualId]);
    const waiting = await host.waitForWork({ timeoutMs: 0 });
    assert.equal(waiting.status, "waiting");
    assert.deepEqual(waiting.outstanding.map(t => t.agentId), [creativeId, visualId]);
    const sessionId = hostMeta["x-codex-turn-metadata"].session_id;
    const binding = { projectId: working.projectId, runId: working.runId, sessionId, generation: "native-test",
      authorWake: "native", stageSignal: true, dataRoot: workspace };
    const hookFolder = join(working.continuation!.eventDirectory!, "host");
    await mkdir(hookFolder, { recursive: true });
    await mkdir(join(workspace, "production-continuation"), { recursive: true });
    await writeFile(join(hookFolder, "status.json"), JSON.stringify(binding));
    await writeFile(join(workspace, "production-continuation", createHash("sha256").update(sessionId).digest("hex") + ".json"), JSON.stringify(binding));
    const authorOnly = await host.next({ fresh: true });
    assert.equal(authorOnly.status, "waiting");
    assert.equal(authorOnly.hostWait, "native_authors");
    const isolatedApp = createApplication(workspace);
    try {
      const report = await isolatedApp.readSkillExecutionReport({ projectId: working.projectId, runId: working.runId });
      const job = isolatedApp.repository.createJob({ projectId: working.projectId, kind: "motion_reference_analysis",
        idempotencyKey: "native-wait-mixed", payload: {} });
      await withProductionMcp(task, call => call("update_production_run", { action: "watch_job",
        project_id: working.projectId, run_id: working.runId, expected_audit_version: report.auditVersion,
        operation_id: "native-wait-mixed", job_id: job.id, job_scope: scope, required: false, next_action: "接回作业" }));
      const mixed = await host.next();
      assert.equal(mixed.status, "waiting");
      assert.equal(mixed.hostWait, "mixed");
      isolatedApp.updateJob(job.id, { status: "cancelled" });
    } finally { isolatedApp.repository.close(); }
    const commandForCompletion = { action: "agent_completed", ticket: creative.ticket, agentId: creativeId, eventId: "creative-completed" };
    const completed = await coordinateProduction(task, commandForCompletion);
    assert.ok("awaitingAuthorReturn" in completed && completed.awaitingAuthorReturn);
    assert.deepEqual(await coordinateProduction(task, commandForCompletion), completed);
    const eventQueue = await coordinateProduction(task, { action: "next" });
    assert.ok("pendingCompletionNotifications" in eventQueue);
    const [creativeCompletion] = eventQueue.pendingCompletionNotifications!;
    assert.equal(creativeCompletion.ticket, creative.ticket);
    assert.equal(creativeCompletion.hasAuthorReturn, false);
    assert.equal(creativeCompletion.finalMessageReceived, false);
    await assert.rejects(coordinateProduction(task, { ...commandForCompletion, agentId: visualId }), /原票收件人/);
    await assert.rejects(coordinateProduction(task, { ...commandForCompletion, eventId: "other" }), /另一完成事件/);
    const received = await coordinateProduction(task, { ...commandForCompletion, finalMessageReceived: true });
    assert.ok("completion" in received && received.completion?.finalMessageReceivedAt);
    assert.ok("awaitingAuthorReturn" in received && received.awaitingAuthorReturn);
    await withProductionMcp(task, async call => {
      await call("post_production_author_return", { ticket: creative.ticket, agentId: creativeId, reply: "已交观看动作" });
    });
    const back = await host.next();
    assert.equal(back.status, "awaiting_host");
    const completion = back.completionNotifications.find(event => event.ticket === creative.ticket);
    assert.ok(completion?.finalMessageReceived && completion.hasAuthorReturn);
    await host.completionNotified(completion);
    const acknowledged = await coordinateProduction(task, { action: "next" });
    assert.ok("pendingCompletionNotifications" in acknowledged && !acknowledged.pendingCompletionNotifications?.some(event => event.ticket === creative.ticket));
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
    const summary = await coordinateProduction(task, { action: "next" });
    assert.ok("progress" in summary && summary.progress?.some(entry => entry.id === posted.progressId));
    assert.doesNotMatch(JSON.stringify(summary.progress), /已完成首批试摆/);
    const same = await coordinateProduction(task, { action: "next", after: summary.cursor });
    assert.ok("unchanged" in same && same.unchanged);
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
    deliveries: [{ kind: "project_action", data: { action: "run_render_preflight", jobRequired: true } }]
  };
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  let hasGap = true;
  const call: Call = async <T>(tool: string, args = {}) => {
    calls.push({ tool, args });
    if (tool === "read_skill_execution_report") return {
      status: "running", assignments: [{ assignmentId: ticket.assignmentId, agentId: ticket.sentTo,
        scope: ticket.scope, responsibilities: ["director"] }]
    } as T;
    if (tool === "read_project") return { snapshot: {} } as T;
    if (tool === "read_quality_report") return {
      productionReconciliation: [{ beatId: "beat", sceneIds: ["scene"], frameRanges: [{ sceneId: "scene", startFrame: 4, endFrame: 17 }],
        structuralGaps: hasGap ? [{ code: "missing_implementation", candidateEffectCueIds: ["cue"], assetIds: ["image"] }] : [] }]
    } as T;
    if (tool === "run_render_preflight") return { id: "preflight" } as T;
    assert.fail(`未预期的工具 ${tool}`);
  };
  await assert.rejects(submitAuthorDelivery(call, "project", ticket, 0), /R8.*beat.*scene.*cue.*image/u);
  assert.deepEqual(calls.slice(2), [{ tool: "read_quality_report", args: { project_id: "project", revision: 8 } }]);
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
  const deferred = [{ ticket: batch.ticket, blockingTicket: running.ticket, reason: "同一作者仍有在办委托或待核投递" }];
  const call: Call = async <T>(name: string) => {
    assert.equal(name, "coordinate_production");
    return { projectId: "project", runId: "run", runStatus: "running",
      dispatches: [next], deferred, outstanding: [running], unavailable: [], jobReceipts: [], waiting: [],
      pendingReconciliations: [], pendingNotifications: [], pendingOrders: [] } as T;
  };
  const result = await driveProduction(call, {});
  assert.equal(result.status, "awaiting_host");
  assert.ok("dispatchDiagnostics" in result);
  assert.deepEqual(result.dispatches, [next]);
  assert.deepEqual(result.dispatchDiagnostics, { deferredCount: 1, deferredDispatches: deferred });
});

test("驱动只在成功处理后推进游标，重启先读取完整制作摘要", async () => {
  const full = { projectId: "project", runId: "run", revision: 7, cursor: "same", runStatus: "active",
    dispatches: [], outstanding: [], unavailable: [], jobReceipts: [], waiting: [], pendingReconciliations: [],
    pendingNotifications: [], pendingOrders: [], actions: [], blocked: [] };
  const commands: unknown[] = [];
  let fail = false;
  const call: Call = async <T>(name: string, args = {}) => {
    assert.equal(name, "coordinate_production");
    const command = (args as { command: { action: string; after?: string } }).command;
    commands.push(command);
    if (fail) throw new ProductionConnectionError("隔离断线");
    return (command.after ? { projectId: full.projectId, runId: full.runId, revision: full.revision,
      cursor: full.cursor, unchanged: true } : full) as T;
  };
  const saved: DriverCheckpoint[] = [];
  const session = (): DriverSync => ({ checkpoint: saved.at(-1), save: checkpoint => { saved.push(checkpoint); } });
  const sync = session();
  const first = await driveProduction(call, {}, undefined, sync);
  assert.deepEqual(await driveProduction(call, {}, undefined, sync), first);
  fail = true;
  await assert.rejects(driveProduction(call, {}, undefined, sync), /隔离断线/u);
  assert.deepEqual(saved.map(checkpoint => checkpoint.cursor), ["same"]);
  fail = false;
  assert.deepEqual(await driveProduction(call, {}, undefined, session()), first);
  assert.equal(saved.length, 1, "重启时恢复检查点，但仍以原票重建完整摘要");
  assert.deepEqual(commands, [{ action: "next" }, { action: "next", after: "same" },
    { action: "next", after: "same" }, { action: "next" }]);

  let reconciled = false;
  const resume: Call = async <T>(name: string, args = {}) => {
    assert.equal(name, "coordinate_production");
    const { command } = args as { command: { action: string; after?: string; ticket?: string } };
    if (command.action === "reconcile") {
      assert.equal(reconciled, false, "已有登记结果的原件不应重复对账");
      assert.equal(command.ticket, "original");
      reconciled = true;
      throw new ProductionConnectionError("回执已写入，连接在检查点更新前断开");
    }
    assert.deepEqual(command, { action: "next" });
    return { ...full, cursor: reconciled ? "registered" : "pending",
      pendingReconciliations: reconciled ? [] : ["original"] } as T;
  };
  await assert.rejects(driveProduction(resume, {}, undefined, session()), /检查点更新前断开/u);
  assert.equal(saved.at(-1)?.cursor, "same");
  await driveProduction(resume, {}, undefined, session());
  assert.deepEqual(saved.map(item => item.cursor), ["same", "registered"]);
});

test("可选作业从原票回件登记到 Run，旧交件保持必需", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "vfc-optional-job-"));
  const app = createApplication(workspace);
  const server = createServer((_, res) => res.end(JSON.stringify({ status: "ready", runtimeId: "isolated",
    releaseId: process.env.VIDEOFLOWCUT_RELEASE_ID ?? "manual", workers: { media: true, render: true } })));
  try {
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const task = { workspace, operationId: "optional-wait", name: "作业等待语义", authorInput: "隔离验证", runtimeOrigin: `http://127.0.0.1:${address.port}` };
    await withProductionMcp(task, async call => {
      const runCommand = <T>(command: Record<string, unknown>) => call<T>("coordinate_production", { task, command });
      const { projectId, runId, dispatches: [director] } = await runCommand<{
        projectId: string; runId: string; dispatches: Array<{ ticket: string }>
      }>({ action: "open" });
      const agentId = "/test/director";
      await runCommand({ action: "sent", ticket: director!.ticket, agentId });
      const jobs = [false, true].map(required => app.repository.createJob({
        projectId, kind: "render_preflight", idempotencyKey: String(required), payload: {}
      }));
      await call("post_production_author_return", { ticket: director!.ticket, agentId, reply: "登记两个隔离作业",
        deliveries: [{ kind: "project_action", data: { action: "run_render_preflight", jobRequired: false } },
          { kind: "project_action", data: { action: "run_render_preflight" } }] });
      // 用实际排队 Job 的 ID 模拟工程工具回执，后续登记完整走源码 MCP。
      const log = new HostDispatchLog(join(workspace, "production-dispatch"));
      try {
        const item = log.read(director!.ticket)!;
        item.deliveryResults = jobs.map(job => ({ jobId: job.id, objectIds: [job.id] }));
        log.save(item);
        log.commit();
      } finally { log.close(); }
      for (const job of jobs) await runCommand({ action: "watch_returned_job", ticket: director!.ticket, jobId: job.id });
      const report = await app.readSkillExecutionReport({ projectId, runId });
      assert.deepEqual(report.watchedJobs?.map(job => [job.jobId, job.required]), jobs.map((job, index) => [job.id, index === 1]));
      const queue = await runCommand<{ waiting: Array<{ jobId: string; required: boolean }> }>({ action: "next" });
      assert.deepEqual(queue.waiting.filter(job => jobs.some(entry => entry.id === job.jobId)).map(job => job.required), [false, true]);
      // 同一条 stdio 连接中同时排队，验证实际协调队列指标能区分等候与执行。
      await Promise.all([runCommand({ action: "next" }), runCommand({ action: "next" })]);
    });
  } finally {
    app.close();
    await new Promise<void>(done => server.close(() => done()));
    await rm(workspace, { recursive: true, force: true });
  }
});

test("局部视觉计划批次按真实 Revision 接续，固定版本照原票校验并重放已提交回执", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "vfc-local-revisions-"));
  const app = createApplication(workspace);
  try {
    const created = app.createProject({ name: "隔离批次", profile: "visual_explainer" });
    const projectId = created.snapshot.project.id;
    const addScene = (title: string, startFrame: number) => app.createScene({ projectId, baseRevision: app.readProject(projectId).revision.number,
      type: "ExplainerScene", title, purpose: "检查独立写入", startFrame, endFrame: startFrame + 10 }).snapshot.scenes.at(-1)!.id;
    const sceneIds = [addScene("甲", 0), addScene("乙", 10), addScene("丙", 20)];
    const signed = app.readProject(projectId).revision.number;
    const directory = join(workspace, "production-dispatch");
    await mkdir(directory);
    const runId = "local-run", assignmentId = "local-assignment", author = "/test/visual";
    const log = new HostDispatchLog(directory);
    let ticket: string;
    try {
      const item = log.issue(JSON.stringify([projectId, runId]), { runId, assignmentId, code: "DIRECTOR_ORDER",
        key: "local-batch", revision: signed, scope: { kind: "objects", objectIds: sceneIds },
        responsibility: "visual_design", skills: [], needsAssignment: false, prompt: "逐场保存计划",
        context: { visualTask: { kind: "arrange", step: "save_plan" } } });
      ticket = item.ticket;
      item.sentTo = author;
      item.reply = "三项回件";
      item.deliveryInputs = sceneIds.map((sceneId, index) => ({ kind: "project_action", data: { action: "save_plan", jobRequired: true,
        params: { scene_id: sceneId, mode: "b_roll", intensity: "medium" }, ...(index === 2 ? { revision: signed } : {}) } }));
      item.deliveryInputs.push({ kind: "scene", path: join(directory, "missing-a.json") },
        { kind: "scene", path: join(directory, "missing-b.json") });
      log.save(item);
      log.commit();
    } finally { log.close(); }
    let disconnect = true;
    const bases: number[] = [];
    const written: Parameters<typeof app.manageVisualTreatment>[0][] = [];
    const call: Call = async <T>(tool: string, args: Record<string, unknown> = {}) => {
      if (tool === "read_project") return { ...app.readProject(projectId), projectRoot: app.getProjectRoot(projectId) } as T;
      if (tool === "list_revisions") return app.readRevisions(projectId) as T;
      if (tool === "read_skill_execution_report") return { id: runId, projectId, status: "active", intent: "full_creation",
        completionScope: { kind: "project" }, assignments: [{ assignmentId, agentId: author, responsibilities: ["visual_design"],
          scope: { kind: "project" } }] } as T;
      if (tool === "read_production_status") return { sceneHandoffs: sceneIds.map(sceneId => ({ sceneId, units: [], missingAcceptanceRanges: [] })) } as T;
      if (tool === "manage_visual_treatment") {
        const baseRevision = Number(args.base_revision_id);
        bases.push(baseRevision);
        const input = { projectId, baseRevision, action: "upsert" as const, operationId: String(args.operation_id),
          sceneId: String(args.scene_id), primaryAttention: "主体", narrativePurpose: "说明", mode: "b_roll" as const, intensity: "medium" as const };
        written.push(input);
        if (bases.length === 1) {
          const saved = new HostDispatchLog(directory, true);
          try {
            assert.match(saved.read(ticket)!.deliveryErrors?.[3] ?? "", /missing-a/);
            assert.match(saved.read(ticket)!.deliveryErrors?.[4] ?? "", /missing-b/);
          } finally { saved.close(); }
        }
        const result = app.manageVisualTreatment(input);
        if (baseRevision === signed + 1 && disconnect) {
          disconnect = false;
          throw new ProductionConnectionError("隔离回执断线");
        }
        return result as T;
      }
      assert.fail(`意外工具 ${tool}`);
    };
    const task = { workspace, projectId, runId, skillsRoot: resolve(".agents/skills") };
    const reconcile = () => advanceProduction(task, commandSchema.parse({ action: "reconcile", ticket }), call);
    await assert.rejects(reconcile(), /隔离回执断线/u);
    assert.equal(app.readProject(projectId).revision.number, signed + 2);
    const result = await reconcile();
    assert.ok("deliveries" in result && result.deliveries);
    assert.deepEqual(result.deliveries.map(entry => "status" in entry ? entry.status : undefined),
      ["registered", "registered", "needs_attention", "needs_attention", "needs_attention"]);
    assert.deepEqual(bases, [signed, signed + 1, signed + 1, signed]);
    assert.equal(app.readProject(projectId).revision.number, signed + 2);
    await reconcile();
    assert.equal(bases.length, 4);
    assert.equal(app.manageVisualTreatment(written[0]!).revision.number, signed + 1);
    assert.equal(app.readProject(projectId).revision.number, signed + 2);
  } finally {
    app.close();
    await rm(workspace, { recursive: true, force: true });
  }
});
