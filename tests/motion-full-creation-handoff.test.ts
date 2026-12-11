import { recordReferencePlayback } from "../packages/edit-application/src/reference-playback.js";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { probeMedia, runProcess } from "@videocut/speech";
import { createApplication } from "@videocut/application";
import { evaluateQuality } from "@videocut/quality";
import { processClaimedJob } from "@videocut/job-runtime";
import { readRuntimeConfig } from "@videocut/project-overview";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { registerMotionTools } from "../apps/server/src/motion-tools.js";
import { productionCoordinationView, productionSkillsRoot } from "../apps/server/src/production-briefs.js";
import { motionBundleHash } from "../packages/edit-application/src/motion-input.js";
import { HostDispatchLog } from "../apps/server/src/production/host-dispatch.js";
import { freezeManuscript, manuscriptSchema } from "../apps/server/src/production/manuscript.js";
import { withMcpClient } from "../scripts/production-source-mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { runMotionJob } from "../apps/render-worker/src/motion-job.js";
import { RevisionRenderer, runExportJob, runPreviewJob } from "../apps/render-worker/src/exporter.js";
import { runMotionAuthoringJob } from "../apps/runtime/src/motion-authoring.js";
import { loadCreativeIndex, readCreativeCase } from "../references/motion-cases/skillry/tools/creative-library.mjs";
import { readLibraryMechanism } from "../references/motion-cases/skillry/tools/library-store.mjs";
import { motionFixture } from "./fixtures/managed-motion.js";
import { motionHtml, sizeMotionFixture } from "./fixtures/hyperframes.js";
import { completeResearchCoverage, directorBrief, researchPlan } from "./fixtures/visual-plan.mjs";
import { fullReferenceDraftSections, fullReferenceObservationSections, legacyFullReferenceObservationSections, isReferenceTemplateV2, productionUnitHandoffSchema, type DeviationApproval, type ProductionUnitHandoffInput } from "../packages/contracts/src/production-unit-handoff.js";
import type { EditorialQualityReview, ProductionUnitDraft, ProductionUnitHandoffEvent } from "@videocut/contracts";

for (const scenario of ["direct", "takeover", "general", "whole_film", "zero_adoption", "direct_whole", "direct_whole_conflict"] as const) test({
  direct: "视觉作者独立登记固定作品并采用",
  takeover: "OD 失败保留回执并由原视觉作者接管",
  general: "完整新制从零作品准备参考、自动送件并接回同一冻结作品",
  whole_film: "整片首版一次送出两场并将跨场阶段回件接入同一作品",
  zero_adoption: "全片研究完成但无有效主参考映射时拒绝正式组包",
  direct_whole: "直接制作自动接回两场并复用原任务",
  direct_whole_conflict: "整片制作期间改稿保留作品且不部分上轨"
}[scenario], { timeout: 60_000 }, async () => {
  const zeroAdoption = scenario === "zero_adoption", directWhole = scenario === "direct_whole" || scenario === "direct_whole_conflict";
  const wholeFilm = scenario === "whole_film" || zeroAdoption || directWhole;
  const root = await mkdtemp(join(tmpdir(), "vfc-full-handoff-")), app = createApplication(root);
  const originalFetch = globalThis.fetch;
  let stopping = false;
  let worker: Promise<void> | undefined;
  let mcpClient: Client | undefined;
  let runtimeServer: Server | undefined;
  let returnedAuthoring: unknown;
  try {
    const projectId = app.createProject({ name: "完整新制隔离验证", ...(wholeFilm ? { profile: "visual_explainer" as const } : {}) }).snapshot.project.id;
    const rev = () => app.readProject(projectId).revision.number;
    app.repository.commit(projectId, rev(), "隔离画布", snapshot => Object.assign(snapshot.timeline, { width: 320, height: 320, fps: 25 }));
    const firstFrame = directWhole ? 0 : 100;
    const scene = app.createScene({ projectId, baseRevision: rev(), type: "ExplainerScene", title: "真实素材场面", purpose: "验证交接", startFrame: firstFrame, endFrame: firstFrame + 25 }).snapshot.scenes[0]!;
    const secondScene = wholeFilm ? app.createScene({ projectId, baseRevision: rev(), type: "ExplainerScene",
      title: "第二场真实素材", purpose: "验证跨场接回", startFrame: firstFrame + 25, endFrame: firstFrame + 50 }).snapshot.scenes.at(-1) : undefined;
    if (directWhole) app.repository.commit(projectId, rev(), "固定整片范围", snapshot => { snapshot.timeline.durationInFrames = 50; });
    const sceneIds = [scene.id, ...(secondScene ? [secondScene.id] : [])];
    const beatIds = wholeFilm ? app.updateStory({ projectId, baseRevision: rev(), beats: sceneIds.map((id, index) =>
      ({ title: `验证 Beat ${index + 1}`, purpose: "核对明确关联", sceneIds: [id] })) }).snapshot.story.beats.map(beat => beat.id) : [];
    const endFrame = secondScene?.endFrame ?? scene.endFrame;
    const workLength = endFrame - scene.startFrame;
    const projectRoot = app.getProjectRoot(projectId), assetRelative = "assets/source/真实 主体 (测试).png", assetPath = join(projectRoot, assetRelative);
    await mkdir(dirname(assetPath), { recursive: true });
    const imageBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nmZkAAAAASUVORK5CYII=", "base64");
    await writeFile(assetPath, imageBytes);
    const asset = app.registerImportedAsset({ projectId, baseRevision: rev(), name: "真实主体", kind: "image", managedPath: assetRelative,
      sourceHash: createHash("sha256").update(imageBytes).digest("hex") }).asset;
    app.applyMediaAnalysis({ projectId, assetId: asset.id, metadata: { durationMs: 1000, width: 1, height: 1, hasAudio: false } });
    if (wholeFilm) {
      const videoPath = join(projectRoot, "assets", "source", "辅助镜头.mp4");
      await runProcess("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=64x64:r=25:d=1", "-c:v", "libx264", videoPath]);
      const video = app.registerImportedAsset({ projectId, baseRevision: rev(), name: "辅助镜头", kind: "video", managedPath: "assets/source/辅助镜头.mp4",
        sourceHash: createHash("sha256").update(await readFile(videoPath)).digest("hex") }).asset;
      app.applyMediaAnalysis({ projectId, assetId: video.id, metadata: await probeMedia(videoPath) });
      for (const host of [scene, secondScene!]) app.manageCutaway({ projectId, baseRevision: rev(), action: "create", hostSceneId: host.id,
        assetId: video.id, mode: "fullscreen", fit: "contain", audioMode: "mute_source_audio", purpose: "素材验证", audienceTask: "观察素材",
        sourceStartFrame: 0, sourceEndFrame: 10, startFrame: host.startFrame, endFrame: host.startFrame + 10 });
    }
    assert.equal(app.readProject(projectId).snapshot.motionWorks?.length ?? 0, 0);

    const run = await app.startProductionRun({ projectId, baseRevision: rev(), intent: "full_creation", completionScope: { kind: "project" },
      operationId: "full-run", loadedSkills: ["production-coordinator"] });
    assert.throws(() => app.submitExport({ projectId, purpose: "delivery" }), { code: "EXPORT_AUTHORED_SCENES_INCOMPLETE" });
    assert.equal(app.submitExport({ projectId, purpose: "draft" }).kind, "export");
    const initial = await app.evaluateProductionCompletion({ projectId, runId: run.id, revision: rev(), completionScope: { kind: "project" } });
    assert.ok(initial.coordinationIssues.some(issue => issue.code === "MOTION_COVERAGE_MISSING"));
    if (wholeFilm) {
      const status = await app.readProductionStatus(projectId, { runId: run.id });
      assert.equal(status.unitHandoffs?.length, 2, "辅助镜头不生成独立的正式交件单元");
      assert.ok(!status.preparation?.directWholeFilm?.issues.some(issue => issue.code === "DIRECT_WHOLE_FILM_RANGE_INVALID"));
    }
    await app.updateProductionRun({ projectId, runId: run.id, expectedAuditVersion: run.auditVersion, operationId: "assign-authors", action: "add_assignment",
      assignment: { assignmentId: "authors", agentId: "/fixture/authors", responsibilities: ["director", "narration", "asset_sourcing", "visual_design", "motion_research"],
        skillIds: ["production-director", "narration-writing", "visual-asset-sourcing", "creative-sequence-design", "visual-treatment-planning", "creative-reference-to-sequence", "motion-case-library"],
        scope: { kind: "project" }, inputRevision: rev() } });
    await app.updateProductionRun({ projectId, runId: run.id, operationId: "assign-creative", action: "add_assignment",
      expectedAuditVersion: (await app.readSkillExecutionReport({ projectId, runId: run.id })).auditVersion,
      assignment: { assignmentId: "creative", agentId: "/fixture/creative", responsibilities: ["creative_research"],
        skillIds: ["creative-sequence-design", "creative-reference-to-sequence"], scope: { kind: "project" }, inputRevision: rev() } });
    const fingerprint = loadCreativeIndex(resolve("references/motion-cases/skillry")).source_sha256;
    const record = async (phase: "creative_research" | "motion_research" | "visual_design" | "adoption", extra: Record<string, unknown>, runId = run.id) =>
      (await app.recordCreativeDecision({ projectId, runId, operationId: randomUUID(), category: "visual", phase,
        assignmentId: phase === "creative_research" ? "creative" : "authors",
        inputRevision: rev(), objectIds: sceneIds, decision: "隔离场面", rationale: "依据测试参考和真实素材", ...extra })).creativeDecisions.at(-1)!;
    await assert.rejects(record("creative_research", { researchOutcome: "researched" }),
      { code: "PRODUCTION_RESEARCH_COVERAGE_INVALID" });
    await assert.rejects(record("creative_research", { researchOutcome: "researched",
      researchCoverage: { ...completeResearchCoverage, blockingQuestions: ["尚未看完采用范围"] } }),
      { code: "PRODUCTION_RESEARCH_INCOMPLETE" });
    const actualVideo = (readCreativeCase(resolve("references/motion-cases/skillry"), { id: "002-c01", include_storyboard: false }).result.resources as { video: { absolute_path: string } }).video.absolute_path;
    const fileHash = createHash("sha256").update(await readFile(actualVideo)).digest("hex");
    await assert.rejects(record("creative_research", { researchOutcome: "researched", researchCoverage: completeResearchCoverage, researchReferences: [{ kind: "creative", id: "002-c01", sourceSha256: fileHash }] }),
      /002-c01.*source_sha256.*顶层/u);
    const mechanism = readLibraryMechanism(resolve("references/motion-cases/skillry"), { id: "001-m03", include_storyboard: false }).result;
    const motionFingerprint = mechanism.source_sha256;
    assert.ok(typeof motionFingerprint === "string");
    const originalMotionHash = (mechanism.card as { clip: { source_sha256: string } }).clip.source_sha256;
    await assert.rejects(record("motion_research", { researchOutcome: "researched", researchReferences: [{ kind: "motion", id: "001-m03", sourceSha256: originalMotionHash }] }),
      /001-m03.*source_sha256.*顶层/u);
    const firstBeat = "满幅放射底上，先让【主体】缩进右下小窗，再从左侧滑入第一行白色粗体【白字】并留在原位。";
    const secondBeat = "【主体】继续在小窗里，白字【白字】仍在原位，橙黄大粗字【主读数值】随火形从下方弹入。";
    const research = await record("creative_research", { researchOutcome: "researched", researchCoverage: { ...completeResearchCoverage,
      motionMechanisms: "not_applicable", notApplicableReasons: { motionMechanisms: "完整主参考已经给出连续运动过程" } }, researchReferences: [
      { kind: "creative", id: "002-c01", sourceSha256: fingerprint, startMs: 100, endMs: 500, observedRelation: firstBeat },
      { kind: "creative", id: "002-c01", sourceSha256: fingerprint, startMs: 400, endMs: 900, observedRelation: secondBeat }
    ] });
    const motionSource = { kind: "motion" as const, id: "001-m03", sourceSha256: motionFingerprint, startMs: 3900, endMs: 4700 };
    const motion = await record("motion_research", { researchOutcome: "researched",
      researchReferences: [{ ...motionSource, observedRelation: "旁层进入时，继续保持可辨的素材主体和原布局" }] });
    const brief = join(root, "brief.md"), timing = join(root, "timing.md");
    const authorRequest = "主体建立，观察主体。让真实主体先占满画面，再退到小窗。\n\n保持主体与构图。保留主体与文字，接手比原片晚两拍，停稳后接续下一幅。";
    const sceneRequest = ["### 场面 " + scene.id + "\n" + authorRequest,
      ...(secondScene ? ["### 场面 " + secondScene.id + "\n主体建立，观察主体。保持主体与构图。第二场沿真实素材入口接手，保持花字层次直到落点。"] : [])].join("\n\n");
    const allScenes = [scene, ...(secondScene ? [secondScene] : [])];
    const forgedDraftPath = join(root, "creative.md"), imagePath = join(root, "restage.png"), restagePath = join(root, "restage.mp4");
    await writeFile(forgedDraftPath, "把素材和所有文字同时放上来。");
    await writeFile(imagePath, imageBytes);
    await runProcess("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x64:r=25:d=1.4", "-c:v", "libx264", restagePath]);
    await writeFile(timing, "成片 100–" + endFrame + " 帧，作品 0–" + workLength + " 帧。");

    const mcpServer = new McpServer({ name: "range-test", version: "1.0.0" });
    registerMotionTools(mcpServer, app, () => projectId);
    mcpClient = new Client({ name: "range-test-client", version: "1.0.0" });
    const candidateRelease = wholeFilm ? process.env.VFC_DIRECT_WHOLE_CANDIDATE : undefined;
    const sourceWhole = scenario === "direct_whole" && !candidateRelease;
    if (candidateRelease || sourceWhole) {
      const releaseId = candidateRelease ? (JSON.parse(await readFile(join(candidateRelease, "manifest.json"), "utf8")) as { releaseId: string }).releaseId : "manual";
      // 候选 MCP 在独立进程，使用隔离 HTTP 服务返回与内存测试相同的阶段回件。
      runtimeServer = createServer((request, response) => {
        if (!request.url?.startsWith(`/api/projects/${projectId}/motion-authoring/`) || !request.url.includes("/wait?")) {
          response.writeHead(404).end(); return;
        }
        response.writeHead(200, { "content-type": "application/json", "x-videoflowcut-release-id": releaseId });
        response.end(JSON.stringify({ authoring: returnedAuthoring }));
      });
      await new Promise<void>(resolveListen => runtimeServer!.listen(0, "127.0.0.1", resolveListen));
      const address = runtimeServer.address();
      assert.ok(address && typeof address !== "string");
      const args = candidateRelease ? [join(candidateRelease, "mcp.cjs")] : ["--import", "tsx", "apps/server/src/mcp.ts"];
      await mcpClient.connect(new StdioClientTransport({ command: process.execPath, args, cwd: process.cwd(),
        env: { ...process.env, VIDEOCUT_WORKSPACE: root, VIDEOFLOWCUT_REPO_ROOT: process.cwd(),
          ...(candidateRelease ? { VIDEOFLOWCUT_RUNTIME_DIST: candidateRelease } : {}),
          VIDEOFLOWCUT_RELEASE_ID: releaseId, WEB_ORIGIN: `http://127.0.0.1:${address.port}`,
          NODE_PATH: join(process.cwd(), "node_modules") } as Record<string, string>, stderr: "pipe" }));
    } else {
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await mcpServer.connect(serverTransport); await mcpClient.connect(clientTransport);
    }
    const sourceCall = async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
      const response = await mcpClient!.callTool({ name, arguments: args });
      const data = JSON.parse((response.content as Array<{ text: string }>)[0]!.text);
      if (response.isError) throw Object.assign(new Error(data.message ?? data.error), data);
      return data as T;
    };
    const drafts = new Map<string, { draft: ProductionUnitDraft; receipt: string }>();
    const handoff = async (input: ProductionUnitHandoffInput, runId = run.id, deviationApprovals?: readonly DeviationApproval[]) => {
      const current = await app.readSkillExecutionReport({ projectId, runId });
      const operationId = randomUUID();
      const updated = sourceWhole ? await sourceCall<typeof current>("update_production_run", {
        project_id: projectId, run_id: runId, expected_audit_version: current.auditVersion, operation_id: operationId,
        action: "record_unit_handoff", handoff: input
      }) : await app.updateProductionRun({ projectId, runId, expectedAuditVersion: current.auditVersion,
        operationId, action: "record_unit_handoff", handoff: input, deviationApprovals,
        referenceTicket: scenario === "whole_film" && input.action === "submit_draft" ? {
          requirement: "original_speed", owner: { ticket: "fixture-creative", projectId, runId, revision: input.inputRevision,
            assignmentId: "creative", agentId: "/fixture/creative", sceneId: input.sceneId, unitId: input.unitId }
        } : undefined });
      return updated.unitHandoffs!.at(-1)!;
    };
    type Submission = Extract<ProductionUnitHandoffInput, { action: "submit_draft" }>;
    const trialSha = createHash("sha256").update(await readFile(restagePath)).digest("hex");
    const sourceRange = { startMs: 100, endMs: 900 };
    const playback = { referenceId: "002-c01", sourceSha256: fingerprint, range: sourceRange };
    const [firstWatch, reverseWatch] = await Promise.all([recordReferencePlayback(root, playback), recordReferencePlayback(root, playback)]);
    const draftSubmission = (item: typeof scene, caption = "继续运行"): Submission => ({
      action: "submit_draft", assignmentId: "creative", inputRevision: rev(),
      sceneId: item.id, unitId: item.id, startFrame: item.startFrame, endFrame: item.endFrame, creativeDecisionId: research.id,
      mode: "full_reference",
      body: [
        "## 整片视觉研究\n保留暖白底与实拍主体。",
        "## 原片完整表现\n从全景进入读数并叠字。",
        "## 本片素材与源范围\n使用已绑定的静态实拍。",
        `## 本片完整演出\n从本片读数出现时开始观察，再让画面中的${caption}接力。\n先保留整幅实拍至局部可认，接手比原片晚两拍。`,
        "## 必须保留的视觉特征\n实拍连续留在中心。",
        "## 替换与补偿\n使用本片读数局部承接。",
        "## 场间接续\n结果停留后交给后场。",
        ...fullReferenceDraftSections.slice(7).map(section => section === "A. 原片研究记录"
          ? `## ${section}\n\n采用区间以原速观看。\n\n### A3. 原片逐拍状态时间轴\n\n200 ms：graphic 主体建立。`
          : `## ${section}\n同版观察与试用。`)
      ].join("\n\n") + "\n",
      assets: [{ assetId: asset.id, role: "主体", mediaUse: "still" }],
      template: { schemaVersion: 2,
        research: { referenceId: "002-c01", sourceSha256: fingerprint, sourceRange,
          watchEvidence: { mode: "original_speed", watchedRanges: [sourceRange],
            observations: [{ sourceMs: 200, observation: "主体建立" }], evidenceRefs: [firstWatch, reverseWatch],
            reverseAudit: { watchedRanges: [sourceRange], evidenceRefs: [reverseWatch], reconciled: true,
              observations: [{ sourceMs: 500, observation: "测试作者报告主体持续", finding: "no_change" }] } }, researchConclusion: "保持主体与层级" },
        relations: [], migrationReview: { authorConclusion: "ready", conclusion: "试用确认",
          preservedElementIds: ["graphic"], unresolvedElements: [], trialEvidence: {
            path: restagePath, sha256: trialSha, coveredRange: { startFrame: item.startFrame, endFrame: item.endFrame } } },
        templateElements: [{ elementId: "graphic", kind: "graphic", sourceRange: { startMs: 100, endMs: 900 },
          visualRole: "主体", visualDescription: "主体建立", layout: "保持主体与构图", required: true }],
        substitutions: [{ elementId: "graphic", adaptation: "保留原片层级与构图", preservedRole: "主体", targetType: "retain", targetRange: { startFrame: item.startFrame, endFrame: item.endFrame } }]
      },
      reference: { researchDecisionId: research.id, kind: "creative", id: "002-c01", sourceSha256: fingerprint, startMs: 100, endMs: 900 }
    });
    const addRelation = (input: Submission): Submission => {
      if (scenario !== "general") return input;
      const template = input.template!;
      const targetRange = { startFrame: input.startFrame, endFrame: input.endFrame };
      return { ...input, template: { ...template,
        templateElements: [...template.templateElements, { elementId: "photo", kind: "image_slot", sourceRange,
          visualRole: "本片主体", visualDescription: "静帧同层保持", layout: "主体", required: true }],
        substitutions: [...template.substitutions, { elementId: "photo", targetType: "asset", assetIds: [asset.id],
          sourceRanges: [], targetRange, adaptation: "保留实拍构图", preservedRole: "本片主体" }],
        relations: [{ relationId: "photo-with-graphic", elementIds: ["photo", "graphic"], relationType: "overlap",
          sourceRange, targetRange, description: "静帧和图形共同留在画面" }] } };
    };
    const freeze = async (input: Submission, item: typeof scene): Promise<Submission> => {
        const bodyPath = join(root, "原创意稿.md");
        await writeFile(bodyPath, input.body);
        const target = { sceneId: item.id, unitId: item.id, startFrame: item.startFrame, endFrame: item.endFrame, assetIds: [asset.id] };
        const report = await app.readSkillExecutionReport({ projectId, runId: run.id });
        const previous = [...(report.unitHandoffs ?? [])].reverse().find(event => event.action === "submit_draft" && event.draft.unitId === item.id);
        const [delivery] = await freezeManuscript(manuscriptSchema.parse({ research: [], units: [{
          sceneId: item.id, unitId: item.id, bodyPath, trialPath: restagePath, research: { decisionId: research.id },
          primary: { referenceIndex: 0, startMs: 100, endMs: 900 }, template: input.template,
          assets: [{ assetId: asset.id, role: "主体", mediaUse: "still" }]
        }] }), { responsibility: "creative_research", inputRevision: rev(), scope: { kind: "objects", objectIds: [item.id] },
          draftUnits: [target], draftBaselines: { [JSON.stringify([item.id, item.id])]: previous?.action === "submit_draft" ? previous.draft.id : null } },
        join(app.getProjectRoot(projectId), "reports", "unit-drafts", run.id, "material-trials"), "creative", 25);
        if (delivery?.kind !== "handoff" || !delivery.data.materialTrial) throw new Error("创意原稿未冻结");
        return { ...input, template: delivery.data.template, assets: delivery.data.assets, materialTrial: delivery.data.materialTrial,
          expectedBaseDraftId: delivery.data.expectedBaseDraftId };
    };
    const insertLegacyDraft = async (item: typeof scene): Promise<ProductionUnitDraft> => {
      const input = draftSubmission(item);
      const path = join(projectRoot, "reports", "legacy-original.md");
      await writeFile(path, input.body);
      const draft: ProductionUnitDraft = { id: "legacy-draft", sceneId: input.sceneId, unitId: input.unitId,
        startFrame: input.startFrame, endFrame: input.endFrame, assignmentId: input.assignmentId, inputRevision: input.inputRevision,
        creativeDecisionId: input.creativeDecisionId, mode: "full_reference", reference: input.reference, path,
        sha256: createHash("sha256").update(input.body).digest("hex"), assets: [{ assetId: asset.id, sourceHash: asset.sourceHash! }],
        template: { templateElements: [{ elementId: "graphic", kind: "graphic", sourceRange, visualDescription: "主体建立",
          layout: "保持主体与构图", required: true }],
          substitutions: [{ elementId: "graphic", targetType: "retain",
            targetRange: { startFrame: item.startFrame, endFrame: item.endFrame }, adaptation: "保留原片层级与构图" }] } };
      // 旧版事件从持久化审计进入，正式提交工具只接受 V2。
      const report = await app.readSkillExecutionReport({ projectId, runId: run.id });
      (report.unitHandoffs ??= []).push({ action: "submit_draft", draft, operationId: "legacy-register" });
      await writeFile(join(projectRoot, "reports", `production-run-${run.id}.json`), JSON.stringify(report));
      return draft;
    };
    const submit = async (item: typeof scene, caption = "继续运行") => {
      const input = await freeze(addRelation(draftSubmission(item, caption)), item);
      const result = await handoff(input);
      assert.equal(result.action, "submit_draft");
      assert.equal(result.draft.mode, input.mode);
      assert.equal(await readFile(result.draft.path, "utf8"), input.body);
      assert.deepEqual(result.draft.assets.map(binding => binding.assetId), [asset.id]);
      return result.draft;
    };
    const comparisonInput = (draft: ProductionUnitDraft, comparisonPath = restagePath) => ({
      action: "submit_comparison" as const, draftId: draft.id, assignmentId: "authors", inputRevision: rev(), comparisonPath,
      stillRange: { startMs: 0, endMs: 400 },
      timeMapping: [
        { fileMs: 400, sourceMs: draft.reference.startMs, projectFrame: draft.startFrame },
        { fileMs: 1400, sourceMs: draft.reference.endMs, projectFrame: draft.endFrame }
      ]
    });
    const withSourceTrial = async (draft: ProductionUnitDraft) => {
      const directory = join(root, "production-dispatch");
      await mkdir(directory, { recursive: true });
      const log = new HostDispatchLog(directory);
      const agentId = "/fixture/authors";
      log.issue(JSON.stringify([projectId, run.id]), { key: "fixture-director", code: "DIRECTOR_START",
        runId: run.id, revision: rev(), scope: { kind: "project" }, responsibility: "director",
        skills: ["production-director"], assignmentId: "authors", needsAssignment: false, prompt: "验证导演分派" });
      const ticket = log.issue(JSON.stringify([projectId, run.id]), {
        key: "fixture-trial", code: "DIRECTOR_ORDER", runId: run.id, revision: rev(), scope: {
          kind: "frames", startFrame: draft.startFrame, endFrame: draft.endFrame
        }, responsibility: "visual_design", skills: ["visual-treatment-planning"], assignmentId: "authors",
        needsAssignment: false, prompt: "按稿试剪", context: { expectedHandoff: "submit_comparison", draftId: draft.id }
      });
      ticket.sentTo = agentId;
      log.save(ticket);
      log.commit();
      log.close();
      const runtime = createServer((_, response) => response.end(JSON.stringify({
        status: "ready", runtimeId: "isolated", releaseId: process.env.VIDEOFLOWCUT_RELEASE_ID ?? "manual",
        workers: { media: true, render: true }
      })));
      await new Promise<void>(done => runtime.listen(0, "127.0.0.1", done));
      try {
        const address = runtime.address();
        assert.ok(address && typeof address !== "string");
        const task = { workspace: root, projectId, runId: run.id, runtimeOrigin: `http://127.0.0.1:${address.port}` };
        return await withMcpClient(task, async client => {
          const call = async (name: string, args: Record<string, unknown>) => {
            const response = await client.callTool({ name, arguments: args });
            assert.ok(Array.isArray(response.content));
            const first = response.content[0] as { text: string };
            assert.ok(!response.isError, first.text);
            return JSON.parse(first.text);
          };
          const coordinate = (action: string, parameters: Record<string, unknown>) => call("coordinate_production", {
            task, command: { action, agentId, ticket: ticket.ticket, ...parameters }
          });
          const originalOnly = await coordinate("read", {});
          assert.equal(originalOnly.context.inputs.draft.template, undefined);
          const reference = draft.reference;
          const proof = await recordReferencePlayback(root, { referenceId: reference.id, sourceSha256: reference.sourceSha256,
            range: { startMs: reference.startMs, endMs: reference.endMs } });
          const check = { draftId: draft.id, mode: "original_speed" };
          await coordinate("progress", { operationId: "fixture-observed", revision: ticket.revision, body: "本人已看采用原段",
            refs: [proof], referenceCheck: { ...check, outcome: "observed" } });
          const claimed = await coordinate("read", {});
          assert.equal(claimed.context.inputs.draft.id, draft.id);
          assert.equal(claimed.context.inputs.draft.sha256, draft.sha256);
          assert.deepEqual(claimed.context.inputs.draft.template, draft.template);
          assert.ok(claimed.context.inputs.original.path);
          await coordinate("progress", { operationId: "fixture-confirmed", revision: ticket.revision, body: "核对同版冻结稿及真实素材",
            refs: [proof], referenceCheck: { ...check, outcome: "confirmed" } });
          const unbound = await client.callTool({ name: "update_production_run", arguments: {
            project_id: projectId, run_id: run.id,
            expected_audit_version: (await app.readSkillExecutionReport({ projectId, runId: run.id })).auditVersion,
            operation_id: "try-independent-file", action: "record_unit_handoff", handoff: comparisonInput(draft)
          } });
          assert.equal(unbound.isError, true);
          assert.match(JSON.stringify(unbound.content), /正式对照须引用本票范围校样/u);
          const length = draft.endFrame - draft.startFrame;
          const work = sizeMotionFixture({ ...motionFixture, width: 320, height: 320, fps: 25, durationInFrames: length });
          const { prepareJobId } = await coordinate("prepare_unit_trial", { operationId: "source", rootStartFrame: 0, work });
          {
            const job = app.claimNextJob(["motion_generation"], 60_000);
            assert.ok(job && job.id === prepareJobId);
            await processClaimedJob(app, job, claimed => runMotionJob(app, claimed));
          }
          await assert.rejects(coordinate("render_unit_proof", { operationId: "outside", prepareJobId,
            proofRange: { startFrame: draft.startFrame, endFrame: draft.endFrame + 1 } }), /原票范围/u);
          let localProofJobId: string | undefined;
          if (draft.sceneId === scene.id) {
            const local = await coordinate("render_unit_proof", { operationId: "local-proof", prepareJobId,
              proofRange: { startFrame: draft.startFrame + 1, endFrame: draft.startFrame + 3 } });
            localProofJobId = local.proofJobId;
            const job = app.claimNextJob(["motion_generation"], 60_000);
            assert.ok(job && job.id === local.proofJobId);
            assert.deepEqual(job.payload.frameRange, { startFrame: 1, endFrame: 3 });
            await processClaimedJob(app, job, claimed => runMotionJob(app, claimed));
            assert.equal(app.trackJob(local.proofJobId).result?.frameCount, 2);
          }
          const { proofJobId } = await coordinate("render_unit_proof", { operationId: "proof", prepareJobId });
          {
            const job = app.claimNextJob(["motion_generation"], 60_000);
            assert.ok(job && job.id === proofJobId);
            await processClaimedJob(app, job, claimed => runMotionJob(app, claimed));
          }
          if (localProofJobId) {
            const { proofJobId: sameRangeProofId } = await coordinate("render_unit_proof", { operationId: "same-range-proof", prepareJobId });
            assert.notEqual(sameRangeProofId, proofJobId);
            const repeatedProof = app.claimNextJob(["motion_generation"], 60_000);
            assert.ok(repeatedProof && repeatedProof.id === sameRangeProofId);
            await processClaimedJob(app, repeatedProof, claimed => runMotionJob(app, claimed));
            assert.deepEqual(app.trackJob(sameRangeProofId).result?.frameRange, app.trackJob(proofJobId).result?.frameRange);
            const pending = await coordinate("next", { ticket: undefined, agentId: undefined });
            assert.deepEqual(new Set(pending.authorReadbacks.map((entry: { jobId: string }) => entry.jobId)),
              new Set([localProofJobId, proofJobId, sameRangeProofId]));
            const readResult = async (agentPath: string) => {
              const result = await client.callTool({ name: "coordinate_production", arguments: { task,
                command: { action: "read_trial_result", ticket: ticket.ticket, draftId: draft.id, jobId: sameRangeProofId } },
                _meta: { "x-codex-turn-metadata": { session_id: "fixture-main", thread_id: "visual", turn_id: "read-proof", agent_path: agentPath } }
              });
              assert.ok(!result.isError, JSON.stringify(result.content));
              const content = (result as CallToolResult).content.find(item => item.type === "text");
              assert.ok(content && content.type === "text");
              return JSON.parse(content.text);
            };
            assert.equal((await readResult("/fixture/other")).receiptStatus, "unconfirmed");
            const received = await readResult(agentId);
            assert.equal(received.receiptStatus, "recorded");
            assert.equal((await readResult(agentId)).readAt, received.readAt);
            const remaining = await coordinate("next", { ticket: undefined, agentId: undefined, after: pending.cursor });
            assert.deepEqual(new Set(remaining.authorReadbacks.map((entry: { jobId: string }) => entry.jobId)),
              new Set([localProofJobId, proofJobId]));
          }
          const anchors = comparisonInput(draft).timeMapping.map(({ sourceMs, projectFrame }) => ({ sourceMs, projectFrame }));
          const receipt = await call("render_reference_comparison", { ticket: ticket.ticket, agentId, operationId: "compare",
            proofJobId, anchors, still: anchors[0] });
          assert.equal(receipt.trialSource.proofJobId, proofJobId);
          assert.deepEqual(receipt.trialSource.rootRange, { startFrame: 0, endFrame: length });
          await call("post_production_author_return", { ticket: ticket.ticket, agentId, reply: "交范围试剪",
            deliveries: [{ kind: "handoff", data: { action: "submit_comparison", draftId: draft.id,
              comparisonReceiptId: receipt.comparisonReceiptId } }] });
          const reconciled = await coordinate("reconcile", { agentId: undefined });
          assert.equal(reconciled.targetResults[0].status, "fulfilled", JSON.stringify(reconciled));
          const original = await coordinate("read", {});
          return original.deliveryResults[0].readback as Extract<ProductionUnitHandoffEvent, { action: "submit_comparison" }>;
        });
      } finally {
        await new Promise<void>(done => runtime.close(() => done()));
      }
    };
    const accept = async (draft: ProductionUnitDraft, assertRouting = directWhole) => {
      if (assertRouting) {
        const status = await app.readProductionStatus(projectId, { runId: run.id });
        const progress = status.progress;
        assert.ok(progress?.actionable.some(action => action.code === "UNIT_WAITING_FOR_COMPARISON"
          && action.draftId === draft.id && action.assignmentId === "authors" && action.responsibility === "visual_design"));
        const view = await productionCoordinationView(status, await app.readSkillExecutionReport({ projectId, runId: run.id }),
          productionSkillsRoot(), app);
        const dispatch = view.actions.find(action => action.code === "UNIT_WAITING_FOR_COMPARISON" && action.draftId === draft.id);
        assert.equal(dispatch?.inputs.draft?.path, draft.path);
        assert.equal(dispatch?.inputs.draft?.sha256, draft.sha256);
        assert.deepEqual(dispatch?.inputs.draft?.template, draft.template);
        assert.equal(dispatch?.inputs.assets?.[0]?.assetId, asset.id);
        assert.equal(dispatch?.inputs.reference?.startMs, 100);
        assert.ok(dispatch?.inputs.original?.path);
      }
      const trialComparison = scenario === "whole_film" && draft.sceneId === scene.id
        ? await withSourceTrial(draft) : undefined;
      const comparison = trialComparison ?? await handoff(comparisonInput(draft));
      assert.equal(comparison.action, "submit_comparison");
      if (assertRouting) {
        const status = await app.readProductionStatus(projectId, { runId: run.id });
        const view = await productionCoordinationView(status, await app.readSkillExecutionReport({ projectId, runId: run.id }),
          productionSkillsRoot(), app);
        const dispatch = view.actions.find(action => action.code === "UNIT_WAITING_FOR_CREATIVE_REVIEW"
          && action.comparisonId === comparison.id && action.assignmentId === "creative" && action.responsibility === "creative_research");
        assert.ok(dispatch);
        assert.equal(dispatch.inputs.draft?.id, draft.id);
        assert.equal(dispatch.inputs.draft?.path, draft.path);
        assert.equal(dispatch.inputs.draft?.sha256, draft.sha256);
        assert.deepEqual(dispatch.inputs.draft?.template, draft.template);
        assert.deepEqual(dispatch.inputs.draft?.reference, draft.reference);
        assert.equal(dispatch.inputs.comparison?.draftId, draft.id);
        assert.match(await readFile(dispatch.inputs.draft!.path, "utf8"), /### A3\. 原片逐拍状态时间轴/u);
      }
      const template = draft.template;
      const v2 = template && isReferenceTemplateV2(template) ? template : undefined;
      const receiptInput = { action: "accept_draft" as const, draftId: draft.id, assignmentId: "authors", inputRevision: rev(),
        sourceMs: draft.reference.startMs, projectFrame: draft.startFrame, comparisonId: comparison.id,
        observation: (v2 ? fullReferenceObservationSections : legacyFullReferenceObservationSections).map(section => `## ${section}\n同版观察。`).join("\n\n") };
      if (!drafts.has(draft.unitId)) {
        await assert.rejects(handoff({ ...receiptInput, reviewId: "missing" }), /原创意作者确认/u);
      }
      const confirmed = { outcome: "confirmed" as const, originalPerformance: "原片主体建立", actualPerformance: "本片主体保持" };
      const reviewItems = v2 ? {
        elementReviews: v2.templateElements.map(item => ({ ...confirmed, elementId: item.elementId,
          sourceRange: item.sourceRange, targetRange: { startFrame: draft.startFrame, endFrame: draft.endFrame } })),
        relationReviews: v2.relations.map(item => ({ ...confirmed, relationId: item.relationId,
          sourceRange: item.sourceRange, targetRange: item.targetRange }))
      } : {};
      const reviewInput = { ...reviewItems, action: "review_comparison" as const, assignmentId: "creative", inputRevision: rev(),
        comparisonId: comparison.id, observedRange: { startMs: comparison.timeMapping[0]!.fileMs,
          endMs: comparison.timeMapping.at(-1)!.fileMs }, outcome: "confirmed" as const, observation: "完整观察入口、接管和出口" };
      let currentComparison = comparison;
      if (scenario === "general" && reviewItems.relationReviews?.length && !drafts.has(draft.unitId)) {
        await assert.rejects(handoff({ ...reviewInput, relationReviews: [] }), /缺少关系/u);
        const [relation] = reviewItems.relationReviews;
        await assert.rejects(handoff({ ...reviewInput, relationReviews: [{ ...relation!,
          targetRange: { ...relation!.targetRange, endFrame: relation!.targetRange.endFrame - 1 } }] }), /范围不符/u);
        const failed = await handoff({ ...reviewInput, outcome: "issue", relationReviews: [{
          ...relation!, outcome: "missing", impact: "两对象各自出现但未共存", correction: "恢复叠加停留"
        }], finding: { sourceMs: draft.reference.startMs, projectFrame: draft.startFrame, gap: "共存缺失", impact: "无法并看" } });
        assert.equal(failed.action, "review_comparison");
        await assert.rejects(handoff({ ...receiptInput, reviewId: failed.id }), /原创意作者确认/u);
        const updated = await handoff(comparisonInput(draft));
        assert.equal(updated.action, "submit_comparison");
        currentComparison = updated;
      }
      const review = await handoff({ ...reviewInput, comparisonId: currentComparison.id });
      assert.equal(review.action, "review_comparison");
      if (scenario === "general" && !drafts.has(draft.unitId)) {
        const path = join(projectRoot, "reports", `production-run-${run.id}.json`);
        const validReport = await readFile(path, "utf8");
        const corrupted = JSON.parse(validReport);
        corrupted.unitHandoffs.at(-1).relationReviews = [];
        await writeFile(path, JSON.stringify(corrupted));
        try {
          const invalidState = (await app.readProductionStatus(projectId, { runId: run.id })).unitHandoffs
            ?.find(item => item.draft?.id === draft.id);
          assert.equal(invalidState?.status, "waiting_for_creative_review");
          await assert.rejects(handoff({ ...receiptInput, comparisonId: currentComparison.id, reviewId: review.id }), /原创意作者确认/u);
        } finally { await writeFile(path, validReport); }
      }
      if (draft.materialTrial) {
        await assert.rejects(handoff({ ...receiptInput, comparisonId: currentComparison.id, reviewId: review.id, observation: "只有一句观察" }), /缺少 Markdown 小节/u);
      }
      let finalComparisonId = currentComparison.id;
      let finalReviewId = review.id;
      if (scenario === "general" && !drafts.has(draft.unitId)) {
        const revision = { action: "revise_comparison" as const, draftId: draft.id, assignmentId: "authors",
          inputRevision: rev(), comparisonId: currentComparison.id, reviewId: review.id, sourceMs: draft.reference.startMs,
          projectFrame: draft.startFrame, gap: "主窗退早", impact: "花字经过时缺少同场素材" };
        await handoff(revision);
        assert.equal((await app.readProductionStatus(projectId, { runId: run.id })).unitHandoffs?.find(item => item.draft?.id === draft.id)?.status, "waiting_for_comparison");
        await assert.rejects(handoff({ ...receiptInput, reviewId: review.id }), /原创意作者确认/u);
        const updated = await handoff(comparisonInput(draft));
        assert.equal(updated.action, "submit_comparison");
        const rereview = await handoff({ ...reviewItems, action: "review_comparison", assignmentId: "creative", inputRevision: rev(),
          comparisonId: updated.id, observedRange: { startMs: updated.timeMapping[0]!.fileMs, endMs: updated.timeMapping.at(-1)!.fileMs },
          outcome: "confirmed", observation: "新版主窗持续到花字穿过画面" });
        assert.equal(rereview.action, "review_comparison");
        finalComparisonId = updated.id;
        finalReviewId = rereview.id;
        await assert.rejects(handoff(revision), /当前待接件/u);
      }
      const result = await handoff({ ...receiptInput, comparisonId: finalComparisonId, reviewId: finalReviewId });
      assert.equal(result.action, "accept_draft");
      drafts.set(draft.unitId, { draft, receipt: result.id });
      return result;
    };
    const returnDraft = (draft: ProductionUnitDraft): Promise<ProductionUnitHandoffEvent> =>
      handoff({ action: "return_draft", draftId: draft.id, assignmentId: "authors", inputRevision: rev(), sourceMs: draft.reference.startMs,
        projectFrame: draft.startFrame, gap: "小窗缺少持续主体", impact: "后续文字接手时无法回认" });
    const input = await freeze(draftSubmission(scene), scene);
    assert.deepEqual(productionUnitHandoffSchema.parse(input), input);
    assert.equal(productionUnitHandoffSchema.safeParse({ ...input, reference: undefined }).success, false);
    assert.equal(productionUnitHandoffSchema.safeParse({ ...input, mode: "original" }).success, false);
    await assert.rejects(handoff({ ...input, reference: { ...input.reference, startMs: 50 } }), /50–100 ms/u);
    await assert.rejects(handoff({ ...input, body: "002-c01" }), /缺少 Markdown 小节/u);
    await assert.rejects(handoff({ ...input, assets: [] }), /真实素材/u);
    await assert.rejects(handoff({ ...input, mode: "local_mechanism", template: undefined, reference: { ...motionSource, researchDecisionId: motion.id } }),
      /主要单元须使用完整参考/u);
    const statusOnly = await record("creative_research", { researchOutcome: "researched", researchCoverage: completeResearchCoverage, evidence: ["写了研究正文"] });
    await assert.rejects(handoff({ ...input, creativeDecisionId: statusOnly.id, reference: { ...input.reference, researchDecisionId: statusOnly.id } }),
      /缺少实际原片观察/u);
    if (scenario === "general") {
      for (const materialTrial of [undefined, { path: restagePath, sha256: "a".repeat(64), durationMs: 1400 }]) {
        assert.equal(productionUnitHandoffSchema.safeParse({ ...input, template: undefined, materialTrial }).success, false);
      }
      assert.equal(productionUnitHandoffSchema.safeParse({ ...input, mode: "local_mechanism" }).success, false);
      await assert.rejects(handoff({ ...input, template: { ...input.template!, substitutions: [] } }), /缺少本片对应/u);
      const { researchDecisionId, ...reference } = input.reference;
      const targetRange = { startFrame: input.startFrame, endFrame: input.endFrame };
      const deviation = { elementId: "graphic", original: "完整色面", replacement: "局部色面", reason: "本片素材遮挡",
        confirmed: true, approvalProgressId: "decision-progress", targetRange };
      const deviated = { ...input, template: { ...input.template!, deviations: [deviation] } };
      const director = (await app.readSkillExecutionReport({ projectId, runId: run.id })).assignments.find(item =>
        item.responsibilities.includes("director"))!;
      const approval: DeviationApproval = { projectId, runId: run.id, creativeAssignmentId: input.assignmentId,
        directorAssignmentId: director.assignmentId, directorAgentId: director.agentId, requestTicket: "creative-ticket", decisionTicket: "director-ticket",
        decision: { progressId: deviation.approvalProgressId, reason: "保留可读区", outcome: "approved" },
        request: { sceneId: input.sceneId, unitId: deviated.unitId, reference, targetRange,
          elementId: deviation.elementId, original: deviation.original, replacement: deviation.replacement } };
      for (const receipts of [[], [{ ...approval, runId: "other-run" }],
        [{ ...approval, decision: { ...approval.decision, outcome: "rejected" as const } }],
        [{ ...approval, request: { ...approval.request, replacement: "另一个表现" } }]]) {
        await assert.rejects(handoff(deviated, run.id, receipts), /graphic.*导演批准/u);
      }
      const approved = await handoff(deviated, run.id, [approval]);
      assert.equal(approved.action, "submit_draft");
      assert.deepEqual(approved.draft.deviationApprovals, [approval]);
      await handoff({ action: "return_draft", draftId: approved.draft.id, assignmentId: "authors", inputRevision: rev(),
        sourceMs: reference.startMs, projectFrame: input.startFrame, gap: "独立测试稿停止制作", impact: "测试其它单元" });
    }
    const sceneDraft = scenario === "takeover" ? await insertLegacyDraft(scene) : await submit(scene);
    await assert.rejects(handoff(comparisonInput(sceneDraft, imagePath)), /视频对照/u);
    const tooShort = comparisonInput(sceneDraft);
    tooShort.timeMapping[1]!.fileMs = 520;
    await assert.rejects(handoff(tooShort), /完整采用范围/u);
    const initialReceipt = await accept(sceneDraft);
    if (scenario === "general") {
      await handoff(comparisonInput(sceneDraft));
      const { id: _id, comparisonPath: _path, comparisonSha256: _sha, operationId: _operationId, ...oldReceipt } = initialReceipt;
      await assert.rejects(handoff(oldReceipt), /原创意作者确认/u);
      assert.equal((await app.readProductionStatus(projectId, { runId: run.id })).unitHandoffs?.[0]?.status, "waiting_for_creative_review");
      await accept(sceneDraft);
    }
    if (scenario === "general") {
      const scope = { kind: "objects" as const, objectIds: [scene.id] };
      const local = await app.startProductionRun({ projectId, baseRevision: rev(), intent: "local_edit", completionScope: scope,
        operationId: "local-run", loadedSkills: ["production-coordinator"] });
      let current = local;
      for (const assignment of ["creative", "authors"]) {
        const owner = (await app.readSkillExecutionReport({ projectId, runId: run.id })).assignments.find(item => item.assignmentId === assignment)!;
        current = await app.updateProductionRun({ projectId, runId: local.id, expectedAuditVersion: current.auditVersion,
          operationId: randomUUID(), action: "add_assignment", assignment: { ...owner, scope } });
      }
      const localCreative = await record("creative_research", { researchOutcome: "not_applicable", evidence: ["沿用当前构图"] }, local.id);
      const localMotion = await record("motion_research", { researchOutcome: "researched",
        researchReferences: [{ ...motionSource, observedRelation: "辅层进入后保持主体" }] }, local.id);
      const submitted = await handoff({ ...input, startFrame: 102, endFrame: 112,
        mode: "local_mechanism", template: undefined, materialTrial: undefined, creativeDecisionId: localCreative.id, reference: { ...motionSource, researchDecisionId: localMotion.id } }, local.id);
      assert.equal(submitted.action, "submit_draft");
      await handoff({ action: "accept_draft", draftId: submitted.draft.id, assignmentId: "authors", inputRevision: rev(),
        sourceMs: 4000, projectFrame: 105, comparisonPath: imagePath, observation: "主体仍留在原布局" }, local.id);
      assert.equal((await app.readProductionStatus(projectId, { runId: local.id })).unitHandoffs?.[0]?.status, "accepted");
    }
    const plan = researchPlan("主体", research.id, ["overallVisual", "sceneComposition"]);
    const scenePlans = allScenes.map(item => ({ ...plan,
      units: [{ id: item.id, title: item.title, startFrame: item.startFrame, endFrame: item.endFrame,
        performance: { mode: "quiet_observation", openingState: "主体建立", primaryRole: "主体", retainedRoles: [], respondingRoles: [], quietPurpose: "观察主体" },
        mode: "full_reference", creativeDecisionId: research.id, creativeDraftId: "draft-" + item.id, handoffReceiptId: drafts.get(item.id)?.receipt,
        restage: { resourceId: "restage", sourceMs: 100, projectFrame: item.startFrame } }],
      referenceMappings: zeroAdoption ? [] : scenario === "whole_film" && item.id === scene.id
        ? [{ unitId: item.id, use: "primary", targetRole: "主体", treatment: "主体进入小窗" }]
        : [{ referenceId: "002-c01", referenceKind: "creative", researchDecisionId: research.id,
        startMs: 100, endMs: 900, unitId: item.id, use: "primary", targetRole: "主体", treatment: "主体进入小窗",
        preserveRelation: "主体接管", ...drafts.get(item.id)?.draft.template, targetRange: { startFrame: item.startFrame, endFrame: item.endFrame } }],
      sequence: plan.sequence.map((step: { purpose: string }) => ({ ...step, unitId: item.id }))
    }));
    const latestBrief = "最新版导演稿：\n" + directorBrief(...scenePlans) + "\n\n## 发给 OD 的完整请求\n\n"
      + sceneRequest + "\n\n## 交接附注\n这段附注不发送为请求正文。";
    await writeFile(brief, latestBrief);
    const payload = () => ({
      assets: [{ id: asset.id, path: assetPath, purpose: "真实主体" }],
      creative: zeroAdoption ? [] : [{ id: "002-c01", sourceSha256: fingerprint, usage: "adopted", purpose: "主体接管" }],
      references: [...allScenes.map(item => ({ id: "draft-" + item.id, usage: "adopted", purpose: "创意原稿",
        files: [{ path: drafts.get(item.id)?.draft.path ?? forgedDraftPath, deliveredPath: "references/" + item.id + ".md" }] })),
        { id: "restage", usage: "adopted", purpose: "视觉复摆", files: [{ path: restagePath, deliveredPath: "references/restage.mp4" }] }],
      scenes: allScenes.map((item, index) => ({ sceneId: item.id, status: "ready",
        references: zeroAdoption ? [] : [{ kind: "creative", id: "002-c01", sourceSha256: fingerprint, startMs: 100, endMs: 900, purpose: "主体进入小窗" }],
        resourceIds: ["draft-" + item.id, "restage"],
        visualRoles: [{ role: "主体", referenceFunction: "进入并接管", assetIds: [asset.id], usage: "真实主体" }],
        visualPlan: scenePlans[index], process: "主体建立、进入小窗并接续", preserve: ["主体接管"], adapt: ["文字排版"] }))
    });
    const prepare = async (selected = sceneIds, body = payload()) => {
      const response = await mcpClient!.callTool({ name: "prepare_motion_handoff",
        arguments: { project_id: projectId, production_run_id: run.id, base_revision_id: rev(), brief_path: brief,
          timing_plan_path: timing, selected_scene_ids: selected, ...body } });
      return JSON.parse((response.content as Array<{ text: string }>)[0]!.text);
    };
    if (!zeroAdoption && !secondScene) {
      const missingPerformance = structuredClone(payload());
      delete (missingPerformance.scenes[0]!.visualPlan.units[0] as { performance?: unknown }).performance;
      assert.match((await prepare(sceneIds, missingPerformance)).issues[0].message, /缺少动态演出设计/u);
      const badRole = structuredClone(payload());
      badRole.scenes[0]!.visualPlan.units[0]!.performance.primaryRole = "未登记主体";
      assert.match((await prepare(sceneIds, badRole)).issues[0].message, /主要主体未登记/u);
      const badStages = structuredClone(payload());
      (badStages.scenes[0]!.visualPlan.units[0] as { performance: unknown }).performance = {
        mode: "continuous_motion", openingState: "主体建立", primaryRole: "主体", retainedRoles: [], respondingRoles: [],
        stages: ["entry", "build", "result", "exit"].map(phase => ({ phase, startFrame: scene.startFrame, endFrame: scene.endFrame + 1,
          action: "主体建立", visibleRoles: ["主体"] }))
      };
      assert.match((await prepare(sceneIds, badStages)).issues[0].message, /帧段、动作或可见角色无效/u);
    }
    if (zeroAdoption) {
      const prepared = await prepare([scene.id]);
      assert.equal(prepared.issues[0].code, "VISUAL_UNIT_PRIMARY_REFERENCE_MISSING");
      assert.equal(prepared.authorRequest, undefined);
      return;
    }
    if (secondScene) {
      assert.equal((await prepare()).issues[0].code, "VISUAL_UNIT_HANDOFF_DRAFT_REQUIRED");
      assert.deepEqual((await prepare([scene.id])).authorRequest?.sceneIds, [scene.id]);
      const firstDraft = await submit(secondScene);
      assert.equal((await prepare()).issues[0].code, "VISUAL_UNIT_HANDOFF_REVIEW_REQUIRED");
      await returnDraft(firstDraft);
      assert.equal((await prepare()).issues[0].code, "VISUAL_UNIT_HANDOFF_RETURNED");
      await assert.rejects(accept(firstDraft, false), { code: "PRODUCTION_UNIT_HANDOFF_INVALID" });
      await accept(await submit(secondScene, "第二场继续运行"));
      scenePlans[1]!.units[0]!.handoffReceiptId = drafts.get(secondScene.id)!.receipt;
      const forged = structuredClone(payload());
      forged.scenes[1]!.visualPlan.units[0]!.handoffReceiptId = "stale-receipt";
      assert.equal((await prepare(sceneIds, forged)).issues[0].code, "VISUAL_UNIT_HANDOFF_MISMATCH");
    } else {
      const mapping = scenePlans[0]!.referenceMappings[0]!;
      if (!("researchDecisionId" in mapping) || !mapping.targetRange) throw new Error("旧映射测试缺少输入");
      mapping.targetRange.endFrame--;
      assert.match((await prepare()).issues[0].message, /目标帧段与当前接件不一致/u);
      mapping.targetRange.endFrame++;
      const duplicate = structuredClone(payload());
      duplicate.scenes[0]!.visualPlan.referenceMappings.push(mapping);
      assert.equal((await prepare(sceneIds, duplicate)).issues[0].code, "VISUAL_UNIT_PRIMARY_REFERENCE_MISSING");
      const researchDecisionId = mapping.researchDecisionId;
      mapping.researchDecisionId = "missing-research";
      assert.equal((await prepare()).issues[0].code, "VISUAL_UNIT_REFERENCE_MAPPING_MISMATCH");
      mapping.researchDecisionId = researchDecisionId;
      await writeFile(brief, latestBrief.replace(sceneRequest, sceneRequest.replace("保持主体与构图。", "")));
      assert.match((await prepare()).issues[0].message, /缺少锁定视觉关系/u);
      await writeFile(brief, latestBrief.replace(sceneRequest, sceneRequest.replace("观察主体", "")));
      assert.match((await prepare()).issues[0].message, /缺少动态演出/u);
      await writeFile(brief, latestBrief);
    }
    if (scenario === "general" || scenario === "takeover") {
      const incompatible = structuredClone(payload());
      const mapping = incompatible.scenes[0]!.visualPlan.referenceMappings[0]!;
      const templateKeys = new Set(["schemaVersion", "research", "templateElements", "substitutions", "relations", "migrationReview", "deviations"]);
      const meta = Object.fromEntries(Object.entries(mapping).filter(([key]) => !templateKeys.has(key)));
      const template = drafts.get(scene.id)!.draft.template!;
      const { visualRole: _role, ...legacyElement } = input.template!.templateElements[0]!;
      incompatible.scenes[0]!.visualPlan.referenceMappings[0] = { ...meta,
        ...(isReferenceTemplateV2(template) ? {
          templateElements: [legacyElement],
          substitutions: [{ elementId: "graphic", targetType: "retain", adaptation: "保留原片层级与构图",
            targetRange: { startFrame: scene.startFrame, endFrame: scene.endFrame } }]
        } : input.template) } as typeof mapping;
      assert.equal((await prepare(sceneIds, incompatible)).issues[0].code, "VISUAL_UNIT_TEMPLATE_MISMATCH");
      if (isReferenceTemplateV2(template)) {
        const changed = structuredClone(payload());
        Object.assign(changed.scenes[0]!.visualPlan.referenceMappings[0], {
          migrationReview: { ...template.migrationReview, conclusion: "另一次试用结论" }
        });
        assert.equal((await prepare(sceneIds, changed)).issues[0].code, "VISUAL_UNIT_TEMPLATE_MISMATCH");
      }
    }
    const prepared = await prepare();
    assert.deepEqual(prepared.authorRequest?.sceneIds, sceneIds, JSON.stringify(prepared));
    const { manifestPath, manifestSha256 } = prepared;
    const delivered = JSON.parse(await readFile(manifestPath, "utf8"));
    const scenesFile = JSON.parse(await readFile(join(dirname(manifestPath), delivered.scenesPath), "utf8"));
    assert.deepEqual(scenesFile.scenes, delivered.scenes);
    for (const { visualPlan } of delivered.scenes.filter((item: { status: string }) => item.status === "ready")) {
      for (const unit of visualPlan.units) {
        const { draft } = drafts.get(unit.id)!;
        const primary = visualPlan.referenceMappings.filter((item: { unitId: string; use: string }) => item.unitId === unit.id && item.use === "primary");
        assert.equal(primary.length, 1);
        assert.equal(unit.creativeDraftId, draft.id);
        assert.equal(unit.manuscriptSha256, draft.sha256);
        assert.deepEqual(primary[0].templateElements, draft.template?.templateElements);
        assert.deepEqual(primary[0].substitutions, draft.template?.substitutions);
        if (draft.template && isReferenceTemplateV2(draft.template)) {
          const { schemaVersion, research, templateElements, substitutions, relations, migrationReview, deviations } = primary[0];
          assert.equal(schemaVersion, 2);
          assert.deepEqual({ schemaVersion, research, templateElements, substitutions, relations, migrationReview, deviations },
            { ...draft.template, deviations: draft.template.deviations });
        } else {
          assert.ok(!Object.hasOwn(primary[0], "schemaVersion"));
        }
      }
    }
    await assert.rejects(record("visual_design", { inputDecisionIds: [motion.id], deliveryRef: { manifestPath, manifestSha256, sceneIds } }),
      (error: unknown) => (error as { issues?: Array<{ code: string }> }).issues?.[0]?.code === "REFERENCE_RESEARCH_UNLINKED");

    const recordPackageDecision = async (phase: "visual_design" | "adoption", inputDecisionIds: string[]) => {
      if (!sourceWhole) return record(phase, { inputDecisionIds, deliveryRef: { manifestPath, manifestSha256, sceneIds } });
      const updated = await sourceCall<Awaited<ReturnType<typeof app.readSkillExecutionReport>>>("record_creative_decision", {
        project_id: projectId, run_id: run.id, operation_id: randomUUID(), phase, category: "visual",
        decision: "采用同版实际素材", rationale: "验证源码 MCP 正式交付", object_ids: sceneIds, assignment_id: "authors",
        input_revision: rev(), input_decision_ids: inputDecisionIds,
        delivery_ref: { manifest_path: manifestPath, manifest_sha256: manifestSha256, scene_ids: sceneIds }
      });
      return updated.creativeDecisions.at(-1)!;
    };
    const design = await recordPackageDecision("visual_design", [research.id, motion.id]);
    const candidate = await app.readProductionStatus(projectId, { runId: run.id, referenceDecisionId: design.id });
    assert.ok("authorRequest" in candidate && candidate.authorRequest?.text.startsWith(sceneRequest + "\n\n"));
    if (wholeFilm) {
      assert.ok("referenceUnitCoverage" in candidate);
      assert.deepEqual(candidate.referenceUnitCoverage?.map(unit => [unit.mode, unit.ready]), [["full_reference", true], ["full_reference", true]]);
      const deliveredDraft = candidate.referenceUnitCoverage?.[0]?.creativeDraftPath;
      assert.ok(deliveredDraft);
      assert.equal(await readFile(deliveredDraft, "utf8"), draftSubmission(scene).body);
      assert.match(candidate.authorRequest!.text, /接手比原片晚两拍/u);
    }
    const comparison = candidate.referenceComparisons![0]!;
    assert.deepEqual(comparison.observations.map(item => [item.startMs, item.endMs, item.observedRelation]),
      [[100, 500, firstBeat], [400, 900, secondBeat]]);
    assert.ok(comparison.preserveRelation?.includes(firstBeat));
    assert.equal(comparison.purpose, "主体进入小窗");
    assert.deepEqual(comparison.performance, scenePlans[0]!.units[0]!.performance);
    assert.deepEqual(comparison.sequence, scenePlans[0]?.sequence);
    const adoption = await recordPackageDecision("adoption", [design.id]);
    const treatment = app.manageVisualTreatment({ projectId, baseRevision: rev(), action: "upsert", sceneId: scene.id, narrativeBeatId: beatIds[0], mode: "b_roll", intensity: "medium",
      primaryAttention: "主体", narrativePurpose: "说明", adoptedMaterialAssetIds: [asset.id], adoptedDecisionRef: { productionRunId: run.id, decisionId: adoption.id } }).snapshot.visualTreatments[0]!;
    if (directWhole) {
      const preparation = await app.readDirectWholeFilmPreparation(projectId, run.id);
      assert.equal(preparation.ready, false);
      assert.ok(preparation.issues.some(issue => issue.relatedObjectIds.includes(secondScene!.id)));
      const rejected = await mcpClient!.callTool({ name: "register_visual_author_motion_work", arguments: {
        project_id: projectId, base_revision_id: rev(), idempotency_key: "missing-scene", production_run_id: run.id,
        visual_author_assignment_id: "authors", work: { ...motionFixture, width: 320, height: 320, fps: 25, durationInFrames: 50 },
        target: { action: "whole_film", manifest_sha256: manifestSha256 }
      } });
      assert.equal(rejected.isError, true);
      const diagnostic = JSON.parse((rejected.content as Array<{ text: string }>)[0]!.text);
      assert.equal(diagnostic.sideEffects, "none");
      assert.ok(diagnostic.issues.some((issue: { relatedObjectIds: string[] }) => issue.relatedObjectIds.includes(secondScene!.id)));
      assert.equal(app.repository.listJobs(projectId).filter(job => job.kind === "motion_generation").length, 0);
    }
    const secondTreatment = secondScene ? app.manageVisualTreatment({ projectId, baseRevision: rev(), action: "upsert", sceneId: secondScene.id, narrativeBeatId: beatIds[1], mode: "b_roll", intensity: "medium",
      primaryAttention: "主体", narrativePurpose: "说明", adoptedMaterialAssetIds: [asset.id], adoptedDecisionRef: { productionRunId: run.id, decisionId: adoption.id } }).snapshot.visualTreatments.at(-1) : undefined;
    if (directWhole) {
      const preparation = await app.readDirectWholeFilmPreparation(projectId, run.id);
      assert.equal(preparation.ready, true, JSON.stringify({ issues: preparation.issues, timeline: app.readProject(projectId).snapshot.timeline, scenes: app.readProject(projectId).snapshot.scenes }));
      const readyStatus = await app.readProductionStatus(projectId, { runId: run.id });
      assert.ok(readyStatus.progress?.actionable.some(action => action.code === "COLLECT_WHOLE_FILM_WORK"
        && action.responsibility === "visual_design" && action.assignmentId === "authors" && action.manifestSha256 === manifestSha256));
      if (!candidateRelease) {
        const view = await productionCoordinationView(readyStatus, await app.readSkillExecutionReport({ projectId, runId: run.id }),
          resolve(".agents/skills"), app);
        const firstCut = view.actions.find(action => action.code === "COLLECT_WHOLE_FILM_WORK");
        const units = firstCut?.inputs.referenceUnits?.filter(unit => unit.draft);
        assert.equal(units?.length, 2);
        for (const unit of units ?? []) {
          assert.equal(unit.reference.identity.startMs, 100);
          await Promise.all([unit.original.path, unit.draft?.path, unit.comparison?.comparisonPath, unit.assets?.[0]?.path]
            .map(path => { assert.ok(path); return readFile(path); }));
        }
      }
      const work = { ...motionFixture, source: motionHtml('<div style="position:absolute;inset:0;background:#e02020"></div><img data-vfc-image-slot="subject">', "", { width: 320, height: 320, fps: 25, durationInFrames: 50 }),
        width: 320, height: 320, fps: 25, durationInFrames: 50, imageBindings: { subject: asset.id } };
      const registration = { project_id: projectId, base_revision_id: rev(), idempotency_key: "whole-direct", work,
        production_run_id: run.id, visual_author_assignment_id: "authors", target: { action: "whole_film", manifest_sha256: manifestSha256 } };
      const response = await mcpClient!.callTool({ name: "register_visual_author_motion_work", arguments: registration });
      assert.notEqual(response.isError, true, JSON.stringify(response.content));
      const job = JSON.parse((response.content as Array<{ text: string }>)[0]!.text);
      const productionStatus = await app.readProductionStatus(projectId, { runId: run.id });
      assert.equal(productionStatus.preparation?.directWholeFilm?.delivery?.manifestSha256, manifestSha256);
      assert.ok(productionStatus.work.direct?.some(item => item.jobId === job.id && item.idempotencyKey === "whole-direct"));
      if (candidateRelease) {
        const response = await mcpClient!.callTool({ name: "read_production_status", arguments: { project_id: projectId, run_id: run.id } });
        assert.notEqual(response.isError, true, JSON.stringify(response.content));
        const status = JSON.parse((response.content as Array<{ text: string }>)[0]!.text);
        assert.equal(status.preparation.directWholeFilm.delivery.manifestSha256, manifestSha256);
        assert.ok(status.work.direct.some((item: { jobId: string; idempotencyKey: string }) => item.jobId === job.id && item.idempotencyKey === "whole-direct"));
      }
      const retry = await mcpClient!.callTool({ name: "register_visual_author_motion_work", arguments: registration });
      assert.equal(JSON.parse((retry.content as Array<{ text: string }>)[0]!.text).id, job.id);
      const changedRequest = await mcpClient!.callTool({ name: "register_visual_author_motion_work", arguments: {
        ...registration, target: { action: "whole_film", manifest_sha256: "f".repeat(64) }
      } });
      assert.equal(changedRequest.isError, true);
      assert.equal(JSON.parse((changedRequest.content as Array<{ text: string }>)[0]!.text).code, "MOTION_IDEMPOTENCY_CONFLICT");
      if (scenario === "direct_whole_conflict") {
        const currentDraft = drafts.get(secondScene!.id)!.draft;
        const nextInput = await freeze(draftSubmission(secondScene!, "第二场继续运行"), secondScene!);
        nextInput.template!.templateElements[0]!.visualDescription = "同正文的新模板";
        const nextDraft = await handoff(nextInput);
        assert.equal(nextDraft.action, "submit_draft");
        assert.equal(nextDraft.draft.sha256, currentDraft.sha256);
        assert.notEqual(nextDraft.draft.id, currentDraft.id);
        await assert.rejects(handoff(comparisonInput(currentDraft)), { code: "PRODUCTION_UNIT_HANDOFF_INVALID" });
        await assert.rejects(record("adoption", { inputDecisionIds: [design.id], deliveryRef: { manifestPath, manifestSha256, sceneIds } }),
          (error: unknown) => (error as { issues?: Array<{ code: string }> }).issues?.some(issue => issue.code === "VISUAL_UNIT_HANDOFF_REVIEW_REQUIRED") === true);
        const stale = await mcpClient!.callTool({ name: "register_visual_author_motion_work", arguments: {
          ...registration, idempotency_key: "stale-manifest" } });
        assert.equal(stale.isError, true);
        assert.match(JSON.stringify(stale.content), /VISUAL_UNIT_HANDOFF_REVIEW_REQUIRED/u);
        app.repository.commit(projectId, rev(), "调整第二场", snapshot => { snapshot.scenes.find(item => item.id === secondScene!.id)!.title = "修改的第二场"; });
      }
      const output = await runMotionJob(app, app.trackJob(job.id));
      app.updateJob(job.id, { status: "succeeded", result: { ...app.trackJob(job.id).result, ...output } });
      const result = app.trackJob(job.id).result!.continuation as { status: string; conflicts?: Array<{ objectId: string }> };
      const snapshot = app.readProject(projectId).snapshot;
      assert.equal(snapshot.motionWorks?.length, 1);
      if (scenario === "direct_whole_conflict") {
        assert.equal(result.status, "needs_reconfirmation");
        assert.equal(result.conflicts?.[0]?.objectId, secondScene!.id);
        assert.equal(snapshot.effectCues.length, 0);
      } else {
        assert.equal(result.status, "applied");
        assert.deepEqual(snapshot.effectCues.map(cue => [cue.startFrame, cue.endFrame, cue.sourceStartFrame, cue.sourceEndFrame]), [[0, 25, 0, 25], [25, 50, 25, 50]]);
        assert.deepEqual(snapshot.effectCues.map(cue => cue.coveredNarrativeBeatIds), beatIds.map(id => [id]));
        assert.equal((await app.readProductionStatus(projectId, { runId: run.id })).cutawayOverlaps.length, 2);
        const workId = snapshot.motionWorks![0]!.id;
        const bake = app.submitMotionBake({ projectId, baseRevision: rev(), idempotencyKey: "whole-bake", workId, outputIntent: "asset" });
        const baked = await runMotionJob(app, bake);
        app.updateJob(bake.id, { status: "succeeded", result: baked });
        const audioPath = join(projectRoot, "assets", "fixture-narration.wav");
        await runProcess("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2", "-c:a", "pcm_s16le", audioPath]);
        const audioBytes = await readFile(audioPath);
        const audio = app.registerImportedAsset({ projectId, baseRevision: rev(), name: "测试旁白", kind: "audio", managedPath: "assets/fixture-narration.wav",
          sourceHash: createHash("sha256").update(audioBytes).digest("hex") }).asset;
        app.applyMediaAnalysis({ projectId, assetId: audio.id, metadata: await probeMedia(audioPath) });
        app.placeNarration({ projectId, baseRevision: rev(), assetId: audio.id, startFrame: 0, sourceStartFrame: 0, sourceEndFrame: 50 });
        app.importSrtCaptions({ projectId, baseRevision: rev(), srtText: "1\n00:00:00,000 --> 00:00:01,000\n第一场字幕\n\n2\n00:00:01,000 --> 00:00:02,000\n第二场字幕\n",
          sourceName: "测试字幕.srt", targetRange: { startFrame: 0, endFrame: 50 }, writePolicy: "reject_conflicts", idempotencyKey: "whole-captions" });
        const preview = app.submitPreview({ projectId, revision: rev(), fromFrame: 0, toFrame: 50 });
        const rendered = await runPreviewJob(app, preview, new RevisionRenderer(undefined, 1));
        assert.equal(rendered.frameCount, 50);
        assert.equal((await probeMedia(String(rendered.path))).hasAudio, true);
        const exported = await runExportJob(app, app.submitExport({ projectId, revision: rev(), purpose: "draft" }), new RevisionRenderer(undefined, 1));
        const artifact = app.readExportArtifact({ projectId, artifactId: String(exported.artifactId) });
        const outputPath = join(projectRoot, artifact.relativePath);
        const metadata = await probeMedia(outputPath);
        assert.equal(metadata.hasAudio, true);
        assert.ok(Math.abs(metadata.durationMs - 2000) < 100);
        const rawPath = join(root, "whole-caption-frames.rgba");
        await runProcess("ffmpeg", ["-y", "-v", "error", "-i", outputPath, "-vf", "select=eq(n\\,5)+eq(n\\,12)+eq(n\\,37)", "-vsync", "0", "-f", "rawvideo", "-pix_fmt", "rgba", rawPath]);
        const frames = await readFile(rawPath), frameSize = 320 * 320 * 4;
        assert.equal(frames.length, frameSize * 3);
        const pixel = (frame: number) => frames.subarray(frame * frameSize + (100 * 320 + 100) * 4, frame * frameSize + (100 * 320 + 100) * 4 + 3);
        assert.ok(pixel(0)[2]! > pixel(0)[0]! + 80, "保留的全屏辅助镜头可见");
        assert.ok(pixel(1)[0]! > pixel(1)[2]! + 80, "辅助镜头结束后正式主视觉可见");
        assert.notDeepEqual(frames.subarray(frameSize, frameSize * 2), frames.subarray(frameSize * 2), "静态画面的两场字幕实际进入导出");
        assert.equal(app.readProject(projectId).snapshot.timeline.captions.length, 2);
        const work = snapshot.motionWorks![0]!;
        for (const item of allScenes) await app.reviewSourceMotionWork({ projectId, baseRevision: rev(), workId: work.id,
          definitionHash: work.definitionHash, productionRunId: run.id, assignmentId: "authors", outcome: "passed",
          note: "隔离测试：记录单场作品的连续观察", evidence: { kind: "workbench", observer: "/fixture/authors",
            startFrame: item.startFrame, endFrame: item.endFrame, method: "continuous_video" } });
        assert.equal((await app.readProductionStatus(projectId, { runId: run.id })).production?.visualAuthorReview, "pending");
        await app.recordEditorialQualityReview({ projectId, runId: run.id, operationId: "visual-whole-review", revision: rev(),
          passes: ["audiovisual"], previewEvidence: [], findings: [], observations: [{ pass: "audiovisual",
            source: "workbench", observer: "/fixture/authors", method: "audiovisual", startFrame: 0, endFrame: 50,
            observation: "隔离测试：记录整片连续声画与场间接续",
            responsibilityReviews: [{ responsibility: "visual_design", assignmentId: "authors", decisionIds: [design.id],
              outcome: "confirmed", observation: "当前全片连续演出已确认" }] }] });
        assert.equal((await app.readProductionStatus(projectId, { runId: run.id })).production?.visualAuthorReview, "confirmed");
        await app.recordEditorialQualityReview({ projectId, runId: run.id, operationId: "reference-repair-routing", revision: rev(),
          passes: ["audiovisual"], previewEvidence: [], findings: [], observations: [{ pass: "audiovisual",
            source: "workbench", observer: "/fixture/creative", method: "audiovisual", startFrame: 0, endFrame: 25,
            observation: "隔离测试：第一场参考接管时机有偏差", referenceReviews: [{
              ...comparison.identity, decisionId: adoption.id, originalRelation: "主体接管", actualImplementation: "提前切出",
              difference: "主体尚未接管", impact: "接续关系丢失", outcome: "issue"
            }] }] });
        const repairActions = async () => (await app.readProductionStatus(projectId, { runId: run.id }))
          .completion?.nextActions?.filter(action => action.code === "FINDING_PENDING") ?? [];
        assert.deepEqual((await repairActions()).map(action => action.assignmentId), ["authors"]);
        app.updateStory({ projectId, baseRevision: rev(), summary: "仅调整摘要" });
        assert.deepEqual((await repairActions()).map(action => action.assignmentId), ["authors"], "普通 Revision 增长不能触发新版参考复核");
        await handoff(comparisonInput(drafts.get(secondScene!.id)!.draft));
        const waiting = await app.readProductionStatus(projectId, { runId: run.id });
        assert.equal(waiting.unitHandoffs?.find(item => item.sceneId === secondScene!.id)?.status, "waiting_for_creative_review");
        assert.ok(waiting.progress?.actionable.some(item => item.code === "UNIT_WAITING_FOR_CREATIVE_REVIEW" && item.assignmentId === "creative"));
        assert.equal(waiting.preparation?.directWholeFilm?.ready, false);
        assert.ok(waiting.preparation?.directWholeFilm?.issues.some(issue => issue.code === "VISUAL_UNIT_HANDOFF_REVIEW_REQUIRED"
          && issue.relatedObjectIds.includes(secondScene!.id)));
      }
      return;
    }
    const request = { projectId, baseRevision: rev(), productionRunId: run.id, visualTreatmentIds: [treatment.id, ...(secondTreatment ? [secondTreatment.id] : [])], idempotencyKey: "first",
      target: wholeFilm ? { action: "whole_film" as const } : { action: "create_cue" as const, sceneId: scene.id, layer: "fullscreen" as const, startFrame: 100, endFrame: 125,
        sourceStartFrame: 0, sourceEndFrame: 25, audioPolicy: "rebind_unchanged_events" as const }, openDesignRequest: { project: "isolated-od" } };
    if (wholeFilm) {
      await assert.rejects(app.startMotionAuthoring({ ...request, idempotencyKey: "single-scene-bypass",
        visualTreatmentIds: [treatment.id], target: { action: "create_cue", sceneId: scene.id, layer: "fullscreen",
          startFrame: scene.startFrame, endFrame: scene.endFrame, sourceStartFrame: 0, sourceEndFrame: 25,
          audioPolicy: "rebind_unchanged_events" } }),
      (error: unknown) => (error as { issues?: Array<{ code: string }> }).issues?.[0]?.code === "MOTION_AUTHORING_WHOLE_FILM_REQUIRED");
    }
    await writeFile(brief, "视觉作者更新的导演稿");
    await assert.rejects(record("adoption", { inputDecisionIds: [design.id], deliveryRef: { manifestPath, manifestSha256, sceneIds } }),
      { code: "PRODUCTION_ADOPTION_DELIVERY_INVALID" });
    await writeFile(brief, latestBrief);
    const adoptedManifest = await readFile(manifestPath);
    await writeFile(manifestPath, Buffer.concat([adoptedManifest, Buffer.from(" ")]));
    await assert.rejects(app.startMotionAuthoring(request), (error: any) => error.issues?.some((issue: { code: string }) => issue.code === "DELIVERY_INVALID"),
      "清单变化后不能冒用原采用哈希");
    await writeFile(manifestPath, adoptedManifest);
    await assert.rejects(app.startMotionAuthoring({ ...request, openDesignRequest: { ...request.openDesignRequest, prompt: "主体退到小窗" } }),
      { code: "MOTION_AUTHORING_REQUEST_MISMATCH" });
    assert.equal(app.repository.listJobs(projectId).filter(item => item.kind === "motion_authoring").length, 0);
    const updateMaterials = (assetIds: string[]) => app.manageVisualTreatment({ projectId, baseRevision: rev(), action: "upsert", visualTreatmentId: treatment.id,
      sceneId: scene.id, narrativeBeatId: beatIds[0], mode: "b_roll", intensity: "medium", primaryAttention: "主体", narrativePurpose: "说明", adoptedMaterialAssetIds: assetIds,
      adoptedDecisionRef: { productionRunId: run.id, decisionId: adoption.id } });
    if (scenario === "direct" || scenario === "takeover") {
      const failed = scenario === "takeover" ? await app.startMotionAuthoring({ ...request, baseRevision: rev() }) : undefined;
      if (failed) {
        app.updateJob(failed.id, { status: "failed", error: "隔离委托失败" });
        const status = await app.readProductionStatus(projectId, { runId: run.id });
        assert.equal(status.production?.status, "failed");
        assert.ok(status.completion?.coordinationIssues.some(issue =>
          issue.code === "MOTION_COMMISSION_UNFINISHED" && issue.assignmentId === "authors"));
      }
      const target = request.target;
      assert.equal(target.action, "create_cue");
      const work = { ...motionFixture, source: motionHtml('<img data-vfc-image-slot="subject">', "",
        { width: 320, height: 320, fps: 25, durationInFrames: workLength }), fps: 25,
        durationInFrames: workLength, imageBindings: { subject: asset.id } };
      const registration = { project_id: projectId, base_revision_id: rev(), idempotency_key: "direct-work",
        work, production_run_id: run.id, visual_author_assignment_id: "authors",
        target: { action: "range", on_success: target, visual_treatment_ids: [treatment.id], ...(failed ? { supersedes_job_id: failed.id } : {}) } };
      const response = await mcpClient.callTool({ name: "register_visual_author_motion_work", arguments: registration });
      assert.notEqual(response.isError, true, JSON.stringify(response.content));
      const jobId = JSON.parse((response.content as Array<{ text: string }>)[0]!.text).id;
      if (scenario === "direct") {
        const rendered = await runMotionJob(app, app.trackJob(jobId));
        app.updateJob(jobId, { status: "succeeded", result: rendered });
      } else app.completeSourceMotionWork(projectId, jobId);
      const registered = app.readProject(projectId).snapshot.motionWorks![0]!;
      const retry = await mcpClient.callTool({ name: "register_visual_author_motion_work", arguments: registration });
      assert.notEqual(retry.isError, true, JSON.stringify(retry.content));
      assert.equal(JSON.parse((retry.content as Array<{ text: string }>)[0]!.text).id, jobId);
      assert.equal(registered.productionOrigin?.assignmentId, "authors");
      const status = await app.readProductionStatus(projectId, { runId: run.id });
      assert.equal(status.production?.method, "visual_author");
      assert.equal(status.production?.status, "ready", JSON.stringify(status.completion?.coordinationIssues));
      assert.equal(status.production?.visualAuthorReview, "pending");
      assert.equal(status.work.commissions?.length, failed ? 1 : 0);
      if (scenario === "direct") {
        const bake = app.submitMotionBake({ projectId, baseRevision: rev(), idempotencyKey: "bake-direct",
          workId: registered.id, definitionHash: registered.definitionHash, outputIntent: "asset" });
        const baked = await runMotionJob(app, bake);
        app.updateJob(bake.id, { status: "succeeded", result: baked });
        const preview = app.submitPreview({ projectId, revision: rev(), fromFrame: scene.startFrame, toFrame: scene.endFrame });
        const rendered = await runPreviewJob(app, preview);
        assert.equal(rendered.frameCount, workLength);
        assert.match(String(rendered.sourceHash), /^[a-f0-9]{64}$/u);
      }
      const review = { projectId, baseRevision: rev(), workId: registered.id, definitionHash: registered.definitionHash,
        productionRunId: run.id, assignmentId: "authors", outcome: "passed" as const,
        note: "隔离测试声明：核验作品观察范围与视觉作者分派。",
        evidence: { kind: "workbench" as const, observer: "/fixture/authors", startFrame: scene.startFrame, endFrame: scene.endFrame,
          method: "continuous_video" as const } };
      await assert.rejects(app.reviewSourceMotionWork({ ...review, evidence: { ...review.evidence, observer: "/fixture/creative" } }),
        { code: "PRODUCTION_ASSIGNMENT_INVALID" });
      await assert.rejects(app.reviewSourceMotionWork({ ...review, evidence: { ...review.evidence, method: "frames" } }),
        { code: "MOTION_REVIEW_INCOMPLETE" });
      await app.reviewSourceMotionWork(review);
      assert.equal((await app.readProductionStatus(projectId, { runId: run.id })).production?.visualAuthorReview, "pending");
      if (scenario === "direct") {
        const state = app.readProject(projectId), duration = state.snapshot.timeline.durationInFrames;
        // 合约夹具模拟已核验的整片观察，验证冻结采用、范围和交付策略能共同放行。
        const observation = { id: "verified", revision: rev(), source: "workbench" as const, pass: "audiovisual" as const,
          method: "audiovisual" as const, startFrame: 0, endFrame: duration, observation: "合约测试观察声明", recordedAt: new Date().toISOString(),
          referenceReviews: [{ ...comparison.identity, decisionId: adoption.id, originalRelation: "主体接管", actualImplementation: "主体进入小窗",
            difference: "保持主体", outcome: "confirmed" as const }] };
        const review: EditorialQualityReview = { revision: rev(), passes: ["audiovisual"], previewEvidence: [], findings: [], reviewedAt: observation.recordedAt,
          evidenceRecords: [observation], applicableEvidence: [{ evidenceId: observation.id, targetRevision: rev(), startFrame: 0, endFrame: duration }] };
        const quality = evaluateQuality(state.snapshot, rev(), review);
        assert.deepEqual((await app.addDeliveryQualityIssues(projectId, rev(), quality, review)).deliveryQualityIssues, []);
      }
      if (failed) {
        assert.equal(app.trackJob(failed.id).status, "failed");
        assert.ok(!status.completion?.completionBlockers.some(blocker => blocker.includes(failed.id)),
          "接管已覆盖目标，旧委托只保留审计");
      }
      assert.equal(app.submitExport({ projectId, purpose: "delivery" }).kind, "export");
      return;
    }
    updateMaterials([]);
    const extraDelivery = await app.startMotionAuthoring({ ...request, baseRevision: rev(), idempotencyKey: "extra-delivery" });
    assert.ok(extraDelivery.id, "交付中包含其他资料时仍可开始制作");
    app.updateJob(extraDelivery.id, { status: "failed", result: {} });
    updateMaterials([asset.id]);
    request.baseRevision = rev();
    const submission = await mcpClient.callTool({ name: "start_motion_authoring", arguments: {
      project_id: projectId, base_revision_id: request.baseRevision, production_run_id: run.id,
      visual_treatment_ids: request.visualTreatmentIds, target: request.target,
      opendesign_request: request.openDesignRequest, idempotency_key: request.idempotencyKey
    } });
    assert.notEqual(submission.isError, true, JSON.stringify(submission.content));
    const job = app.trackJob(JSON.parse((submission.content as Array<{ text: string }>)[0]!.text).jobId);
    assert.equal((await app.startMotionAuthoring(request)).id, job.id);

    const source = motionHtml('<img data-vfc-image-slot="subject" style="width:32px;height:32px">', "", { width: 320, height: 320, fps: 25, durationInFrames: workLength });
    const { source: _unused, ...work } = { ...motionFixture, source, fps: 25, durationInFrames: workLength, imageBindings: { subject: asset.id } };
    const sourceBytes = Buffer.from(source), sha = (value: Buffer) => createHash("sha256").update(value).digest("hex");
    const manifestBytes = Buffer.from(JSON.stringify({ authorSubmissionId: "first-stage", sourceFile: "film.html", sourceSha256: sha(sourceBytes), work,
      readyRanges: [{ startFrame: 0, endFrame: 25 }], changedRanges: [] }));
    const sourcePart = { sha256: sha(sourceBytes), bytes: sourceBytes.length }, manifestPart = { sha256: sha(manifestBytes), bytes: manifestBytes.length };
    const bundleHash = motionBundleHash(sourcePart, manifestPart), frozenVersion = `run-one_${bundleHash}`;
    const receipt = { project: "isolated-od", run_id: "run-one", frozen_version: frozenVersion, bundle_sha256: bundleHash, source: sourcePart, manifest: manifestPart };
    const bundle = { receipt, source_base64: sourceBytes.toString("base64"), manifest_base64: manifestBytes.toString("base64") };
    const revisedBytes = Buffer.from(source.replace("</body>", "<!-- 修改主体进入画面 -->\n</body>"));
    const revisedManifest = Buffer.from(JSON.stringify({ authorSubmissionId: "revised-stage", sourceFile: "film.html", sourceSha256: sha(revisedBytes), work,
      readyRanges: [{ startFrame: 0, endFrame: workLength }], changedRanges: [{ startFrame: 5, endFrame: 10, reason: "调整主体进入" }] }));
    const revisedSourcePart = { sha256: sha(revisedBytes), bytes: revisedBytes.length }, revisedManifestPart = { sha256: sha(revisedManifest), bytes: revisedManifest.length };
    const revisedBundleHash = motionBundleHash(revisedSourcePart, revisedManifestPart), revisedVersion = `run-one_${revisedBundleHash}`;
    const revisedReceipt = { project: "isolated-od", run_id: "run-one", frozen_version: revisedVersion, bundle_sha256: revisedBundleHash,
      source: revisedSourcePart, manifest: revisedManifestPart };
    const revisedBundle = { receipt: revisedReceipt, source_base64: revisedBytes.toString("base64"), manifest_base64: revisedManifest.toString("base64") };
    const odRoot = join(root, "fake-od"), files = new Map<string, string>();
    let starts = 0, prompt = "", feedback: Record<string, unknown> | undefined;
    globalThis.fetch = (async (url, options) => {
      const endpoint = new URL(String(url));
      if (endpoint.pathname === `/api/projects/${projectId}/motion-authoring/${job.id}/wait`) {
        return Response.json({ authoring: returnedAuthoring }, { headers: { "x-videoflowcut-release-id": readRuntimeConfig().runtime.releaseId } });
      }
      if (endpoint.pathname === "/api/projects/isolated-od/files" && (!options?.method || options.method === "GET")) {
        return Response.json({ files: [...files].map(([path, localPath]) => ({ path, localPath })) });
      }
      if (["/api/projects/isolated-od/files", "/api/projects/isolated-od/upload"].includes(endpoint.pathname) && options?.method === "POST") {
        const form = options.body as FormData;
        const file = (form.get("file") ?? form.get("files")) as File;
        const path = form.get("name")?.toString() ?? [form.get("dir"), file.name].filter(Boolean).join("/");
        const localPath = join(odRoot, path);
        await mkdir(dirname(localPath), { recursive: true }); await writeFile(localPath, Buffer.from(await file.arrayBuffer()));
        files.set(path, localPath);
        return Response.json({ file: { path } });
      }
      if (endpoint.pathname === "/api/runs" && options?.method === "POST") {
        starts++; prompt = JSON.parse(String(options.body)).message; return Response.json({ runId: "run-one" });
      }
      if (endpoint.pathname === "/api/runs/run-one/steer" && options?.method === "POST") {
        feedback = JSON.parse(String(options.body)) as Record<string, unknown>;
        return Response.json({ accepted: true });
      }
      if (endpoint.pathname.endsWith("/events")) {
        const after = Number(endpoint.searchParams.get("after"));
        const body = after < 1 ? `id: 1\nevent: frozen_work\ndata: ${JSON.stringify(receipt)}\n\n`
          : feedback && after < 2 ? `id: 2\nevent: frozen_work\ndata: ${JSON.stringify(revisedReceipt)}\n\n` : "";
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      if (endpoint.pathname.includes("/frozen-work/")) return Response.json(endpoint.pathname.endsWith(revisedVersion) ? revisedBundle : bundle);
      if (endpoint.pathname === "/api/runs/run-one") return Response.json({ status: feedback ? "succeeded" : "running" });
      return new Response("missing", { status: 404 });
    }) as typeof fetch;
    // 此处模拟作品初始化，仍走真实的冻结登记、采用和阶段回执；不声称做过浏览器渲染。
    worker = (async () => {
      while (!stopping) {
        const child = app.claimNextJob(["motion_generation", "motion_adoption"], 60_000);
        if (!child) { await new Promise(resolveWait => setTimeout(resolveWait, 20)); continue; }
        await processClaimedJob(app, child, async item => {
          if (item.kind === "motion_adoption") return app.completeMotionAdoption(item.id);
          const registered = app.completeSourceMotionWork(item.projectId, item.id);
          return { workId: registered.id, definitionHash: registered.definitionHash };
        });
      }
    })();
    const authoring = runMotionAuthoringJob(app, job, AbortSignal.timeout(30_000), { url: "http://isolated-od.invalid" });
    let authoringError: unknown;
    void authoring.catch(error => { authoringError = error; });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (authoringError) throw authoringError;
      returnedAuthoring = app.trackJob(job.id).result?.authoring;
      if ((returnedAuthoring as { receipts?: unknown[] } | undefined)?.receipts?.length) break;
      await new Promise(resolveWait => setTimeout(resolveWait, 20));
    }
    assert.ok((returnedAuthoring as { receipts?: unknown[] } | undefined)?.receipts?.length, "未接回首版阶段");
    const argumentsFor = (project_range: { startFrame: number; endFrame: number }) => ({ project_id: projectId, job_id: job.id, timeout_ms: 0,
      range_request: { run_id: "run-one", frozen_version: frozenVersion, project_range } });
    const mapped = await mcpClient.callTool({ name: "wait_motion_authoring", arguments: argumentsFor({ startFrame: 105, endFrame: 110 }) });
    assert.notEqual(mapped.isError, true, JSON.stringify(mapped.content));
    const response = JSON.parse((mapped.content as Array<{ type: string; text: string }>)[0]!.text);
    assert.deepEqual(response.requestedRangeMapping, { runId: "run-one", frozenVersion, projectRange: { startFrame: 105, endFrame: 110 },
      workRootRange: { startFrame: 5, endFrame: 10 } });
    assert.equal(response.referenceComparisons[0].identity.decisionId, adoption.id);
    const outside = await mcpClient.callTool({ name: "wait_motion_authoring", arguments: argumentsFor({ startFrame: 99, endFrame: 110 }) });
    assert.equal(outside.isError, true);
    const submitted = await fetch("http://isolated-od.invalid/api/runs/run-one/steer", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ frozenVersion, range: response.requestedRangeMapping.workRootRange, text: "请修正主体的进入" }) });
    assert.equal(submitted.status, 200);
    const result = await authoring as any;
    returnedAuthoring = result.authoring;
    app.updateJob(job.id, { status: "succeeded", result });
    assert.equal(result.authoring.status, "succeeded", JSON.stringify(result.authoring));
    assert.deepEqual(feedback?.range, { startFrame: 5, endFrame: 10 });
    assert.equal(feedback?.frozenVersion, frozenVersion);
    assert.equal(starts, 1);
    assert.ok(prompt.startsWith(sceneRequest + "\n\n"), "实际送件首段保留本场冻结正文");
    if (scenario === "whole_film") assert.ok(prompt.includes(draftSubmission(scene).body), "制作端收到同一份创意原文");
    assert.equal(prompt.includes("这段附注不发送为请求正文。"), false);
    assert.match(prompt, /002-c01/);
    assert.match(prompt, /真实主体/);
    const schemaPrefix = "阶段清单 videoflowcut.authored-motion-manifest.v1 的输入 Schema：";
    const schemaLine = prompt.split("\n").find(line => line.startsWith(schemaPrefix));
    assert.ok(schemaLine, "制作端未收到阶段清单合同");
    const schema = JSON.parse(schemaLine.slice(schemaPrefix.length));
    assert.ok(["work", "readyRanges", "changedRanges"].every(field => schema.required.includes(field)));
    assert.ok(schema.properties.work.properties.videoBindings, "制作端未收到视频素材绑定字段");
    assert.equal(schema.properties.work.properties.videoBindings.propertyNames.pattern, "^[a-z][A-Za-z0-9_]{0,39}$");
    assert.match(prompt, /<img data-vfc-video-slot=/, "制作端未收到受管视频槽用法");
    assert.ok([...files.keys()].some(path => path.endsWith("visual-director-brief.md")));
    assert.ok([...files.keys()].some(path => path.endsWith("timing-plan.md")));
    assert.ok([...files.keys()].some(path => path.endsWith("video.mp4")));
    assert.ok([...files.keys()].some(path => path.endsWith("真实-主体-_测试_.png")));
    const uploadedBrief = [...files].find(([path]) => path.endsWith("visual-director-brief.md"))!;
    const uploadedScene = [...files].find(([path]) => path.endsWith("brief/scenes.json"))!;
    assert.equal(await readFile(uploadedBrief[1], "utf8"), latestBrief);
    const deliveredScene = JSON.parse(await readFile(uploadedScene[1], "utf8")).scenes[0];
    assert.equal(deliveredScene.references[0].timeCoordinates, "original");
    assert.equal("kind" in deliveredScene.visualRoles[0], false);
    assert.equal(deliveredScene.visualRoles[0].assets[0].assetId, asset.id);
    assert.equal(deliveredScene.visualPlan.referenceMappings[0].researchDecisionId, research.id);
    assert.match(prompt, new RegExp(asset.id));
    assert.deepEqual(result.authoring.receipts[0].rangeMappings, [{ projectRange: { startFrame: 100, endFrame: 125 }, workRootRange: { startFrame: 0, endFrame: 25 } }]);
    assert.equal(result.authoring.receipts.length, 2);
    assert.equal(result.authoring.receipts[0].workId, result.authoring.receipts[1].workId);
    assert.notEqual(result.authoring.receipts[0].definitionHash, result.authoring.receipts[1].definitionHash);
    assert.equal(result.authoring.receipts[1].frozenVersion, revisedVersion);
    assert.equal(app.readProject(projectId).snapshot.motionWorks?.length, scenario === "whole_film" ? 2 : 1);
    if (scenario === "whole_film") assert.ok(deliveredScene.visualPlan.units[0].trialSource?.proofJobId);
    if (secondScene) {
      assert.deepEqual(result.authoring.receipts[1].rangeMappings, [
        { projectRange: { startFrame: 100, endFrame: 125 }, workRootRange: { startFrame: 0, endFrame: 25 } },
        { projectRange: { startFrame: 125, endFrame: 150 }, workRootRange: { startFrame: 25, endFrame: 50 } }
      ]);
      const cues = app.readProject(projectId).snapshot.effectCues;
      assert.deepEqual(cues.map(cue => [cue.sceneId, cue.authoringInputs?.map(input => input.visualTreatmentId)]),
        [[scene.id, [treatment.id]], [secondScene.id, [secondTreatment!.id]]]);
      assert.deepEqual(cues.map(cue => cue.coveredNarrativeBeatIds), beatIds.map(id => [id]));
      assert.ok(prompt.includes(secondScene.id));
      const secondRange = await mcpClient.callTool({ name: "wait_motion_authoring", arguments: {
        project_id: projectId, job_id: job.id, timeout_ms: 0,
        range_request: { run_id: "run-one", frozen_version: revisedVersion, project_range: { startFrame: 120, endFrame: 135 } }
      } });
      assert.notEqual(secondRange.isError, true, JSON.stringify(secondRange.content));
      const crossScene = JSON.parse((secondRange.content as Array<{ text: string }>)[0]!.text);
      assert.deepEqual(crossScene.requestedRangeMapping.workRootRange, { startFrame: 20, endFrame: 35 });
      assert.deepEqual(crossScene.referenceComparisons.map((comparison: { identity: { sceneId: string } }) => comparison.identity.sceneId),
        [scene.id, secondScene.id], "跨场回件同时返回两场各自采用的来源");
    }

    app.repository.commit(projectId, rev(), "核对完整解说导出门禁", snapshot => { snapshot.project.profile = "visual_explainer"; });
    assert.equal(app.submitExport({ projectId }).kind, "export", "采用对应的冻结作品允许正式导出");
    const wrongReceipt = structuredClone(result);
    wrongReceipt.authoring.receipts.at(-1).frozenVersion = "different-frozen-version";
    app.updateJob(job.id, { status: "succeeded", result: wrongReceipt });
    assert.throws(() => app.submitExport({ projectId }), { code: "EXPORT_AUTHORED_SCENES_INCOMPLETE" });
    app.updateJob(job.id, { status: "succeeded", result });
    if (secondScene) {
      await handoff(comparisonInput(drafts.get(secondScene.id)!.draft));
      const notReady = await prepare();
      assert.ok(notReady.issues.some((issue: { code: string; relatedObjectIds: string[] }) =>
        issue.code === "VISUAL_UNIT_HANDOFF_REVIEW_REQUIRED" && issue.relatedObjectIds.includes(secondScene.id)));
      const current = app.readProject(projectId).snapshot;
      const targets = job.payload.sceneTargets as import("../packages/contracts/src/motion-authoring.js").MotionAuthoringSceneTarget[];
      assert.throws(() => app.assertMotionAuthoringInputsCurrent(current, secondScene.id, targets[1]!.authoringInputs, true),
        { code: "MOTION_AUTHORING_COORDINATION_BLOCKED" });
      await returnDraft(drafts.get(secondScene.id)!.draft);
      app.assertMotionAuthoringInputsCurrent(current, scene.id, targets[0]!.authoringInputs, true);
      assert.throws(() => app.assertMotionAuthoringInputsCurrent(current, secondScene.id, targets[1]!.authoringInputs, true),
        { code: "MOTION_AUTHORING_COORDINATION_BLOCKED" });
      const readback = await app.readProductionStatus(projectId, { runId: run.id, referenceDecisionId: design.id });
      assert.equal(readback.unitHandoffs?.find(item => item.sceneId === secondScene.id)?.status, "returned");
      assert.equal("authorRequest" in readback, false, "已被退回的冻结设计仅保留对照");
      assert.throws(() => app.submitExport({ projectId }), { code: "EXPORT_AUTHORED_SCENES_INCOMPLETE" });
      await assert.rejects(record("adoption", { inputDecisionIds: [design.id], deliveryRef: { manifestPath, manifestSha256, sceneIds } }),
        (error: unknown) => !!(error as { issues?: Array<{ code: string }> }).issues?.some(issue => issue.code === "VISUAL_UNIT_HANDOFF_RETURNED"));
    }
    app.repository.commit(projectId, rev(), "模拟只有临时合成", snapshot => {
      for (const cue of snapshot.effectCues) delete cue.authoringInputs;
    });
    assert.throws(() => app.submitExport({ projectId }), { code: "EXPORT_AUTHORED_SCENES_INCOMPLETE" });
    assert.equal(app.submitExport({ projectId, purpose: "draft" }).kind, "export");
  } finally {
    stopping = true;
    if (worker) await worker;
    await mcpClient?.close();
    if (runtimeServer) await new Promise<void>((resolveClose, reject) => runtimeServer!.close(error => error ? reject(error) : resolveClose()));
    globalThis.fetch = originalFetch;
    app.close(); await rm(root, { recursive: true, force: true });
  }
});
