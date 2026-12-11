import { HostDispatchLog } from "../apps/server/src/production/host-dispatch.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import puppeteer from "puppeteer-core";
import { createServer as createViteServer } from "vite";
import { createServer } from "../apps/server/src/app.js";
import { resolveRenderBrowser } from "../packages/remotion-runtime/src/browser.js";
import { runProcess } from "@videocut/speech";
import { assignVisualResponsibilities } from "./fixtures/production-run.js";
import { runPreviewJob } from "../apps/render-worker/src/exporter.js";

test("工作台固定版本、按范围循环时不创建预览文件或切换新版本", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "vfc-workbench-review-"));
  const previousApi = process.env.VITE_API_BASE;
  const { app: server, application } = await createServer({ workspaceRoot: root });
  let vite: Awaited<ReturnType<typeof createViteServer>> | undefined;
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
  try {
    const created = application.createProject({ name: "工作台范围审阅", profile: "visual_explainer" });
    const projectId = created.snapshot.project.id;
    const mediaPath = join(created.snapshot.project.rootPath, "assets/source/review.mp4");
    await mkdir(dirname(mediaPath), { recursive: true });
    await runProcess("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=64x64:r=24:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", mediaPath]);
    const asset = application.registerImportedAsset({ projectId, baseRevision: created.revision.number, name: "review.mp4", kind: "video", managedPath: "assets/source/review.mp4" });
    application.applyMediaAnalysis({ projectId, assetId: asset.asset.id, metadata: { durationMs: 2000, width: 64, height: 64, fps: 24, hasAudio: false, videoCodec: "h264" } });
    const timeline = application.buildPresenterTimeline({ projectId, baseRevision: application.readProject(projectId).revision.number, assetIds: [asset.asset.id] });
    const sceneState = application.createScene({ projectId, baseRevision: timeline.revision.number, type: "ExplainerScene", title: "参考场面", purpose: "连续展示", startFrame: 0, endFrame: 24 });
    const sceneId = sceneState.snapshot.scenes[0]!.id;
    const run = await application.startProductionRun({ operationId: globalThis.crypto.randomUUID(), intent: "local_edit", completionScope: { kind: "project" }, projectId, baseRevision: sceneState.revision.number, loadedSkills: ["web-editor-operator"] });
    await application.updateProductionRun({ projectId, runId: run.id, expectedAuditVersion: run.auditVersion, operationId: "assign-review-director", action: "add_assignment",
      assignment: { assignmentId: "review-director", agentId: "/fixture/director", responsibilities: ["director"], skillIds: ["production-director"],
        scope: { kind: "project" }, inputRevision: sceneState.revision.number } });
    const sourceSha256 = "a".repeat(64);
    const manifestPath = join(created.snapshot.project.rootPath, "delivery-manifest.json");
    const manifest = JSON.stringify({ projectId, revision: sceneState.revision.number, selectedSceneIds: [sceneId], files: [
      { deliveredPath: "assets/source/review.mp4", localReadable: true }
    ], scenes: [{ sceneId, references: [{ kind: "creative", id: "fixture-reference", sourceSha256, video: "assets/source/review.mp4", startMs: 100, endMs: 900,
      purpose: "局部借用" }], visualPlan: { referenceMappings: [{ referenceId: "fixture-reference", referenceKind: "creative", startMs: 100, endMs: 900,
        targetRole: "主体", preserveRelation: "窗口接管时保留文字", targetRange: { startFrame: 5, endFrame: 12 } }] } }] });
    await writeFile(manifestPath, manifest);
    const adoption = (await application.recordCreativeDecision({ projectId, runId: run.id, operationId: "reference-adoption", category: "visual",
      phase: "adoption", assignmentId: "review-director", inputRevision: sceneState.revision.number, objectIds: [sceneId], decision: "测试参考", rationale: "验证工作台逐项审阅",
      deliveryRef: { manifestPath, manifestSha256: createHash("sha256").update(manifest).digest("hex"), sceneIds: [sceneId] } })).creativeDecisions.at(-1)!;
    const timed = application.repository.commit(projectId, sceneState.revision.number, "登记测试采用", snapshot => {
      const date = new Date().toISOString();
      snapshot.visualTreatments.push({ id: "fixture-treatment", sceneId, mode: "b_roll", intensity: "medium",
        primaryAttention: "主体", narrativePurpose: "连续展示", status: "ready", createdAt: date, updatedAt: date,
        adoptedDecisionRef: { productionRunId: run.id, decisionId: adoption.id } });
    });
    await assignVisualResponsibilities(application, projectId, run.id, { kind: "project" }, [projectId]);
    application.updateStory({ projectId, baseRevision: timed.revision.number, title: "更新后的版本" });
    const apiUrl = await server.listen({ host: "127.0.0.1", port: 0 });
    process.env.VITE_API_BASE = apiUrl;
    vite = await createViteServer({ configFile: resolve("apps/web/vite.config.ts"), server: { host: "127.0.0.1", port: 0 }, logLevel: "silent" });
    await vite.listen();
    const port = (vite.httpServer!.address() as { port: number }).port;
    browser = await puppeteer.launch({ executablePath: await resolveRenderBrowser(), headless: true, pipe: true });
    const page = await browser.newPage();
    await page.evaluateOnNewDocument((runId, decisionId, sceneId) => {
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const response = await originalFetch(...args);
        if (String(args[0]).includes("view=continuation")) {
          const now = new Date().toISOString();
          return Response.json({ runState: "active", hostWait: "work", host: { controlStatus: "associated", authorWake: "native",
              checkedAt: now, turnId: "native-turn", queueRead: { readAt: now, callId: "next-original", turnId: "native-turn" } },
            pending: [...Array.from({ length: 6 }, (_, index) => ({
              key: `old-${index}`, ticket: `old-${index}`, step: "deliver_order", since: "2020-01-01T00:00:00Z"
            })), { key: "new-draft", ticket: "same-original-ticket", sceneId, unitId: "scene-unit",
              unitReturnId: "稿件-当前", step: "deliver_director", since: new Date().toISOString() }],
            receipts: [{ key: "delivered-draft", ticket: "notice", sourceTicket: "earlier-source",
              agentId: "/root/director", sceneId, unitReturnId: "稿件-已送达", sentAt: new Date().toISOString() },
            { key: "proof-read", kind: "trial_read", ticket: "visual", sceneId, jobId: "具体校样号",
              agentId: "/root/visual", readAt: new Date().toISOString() }]
          });
        }
        if (String(args[0]).includes("/production-status") && response.ok) {
          const body = await response.clone().json();
          body.completion.coordinationIssues.push({ code: "REFERENCE_REVIEW_PENDING", scope: { kind: "frames", startFrame: 5, endFrame: 12 },
            referenceReview: { productionRunId: runId, decisionId, sceneId: "fixture-scene", referenceKind: "creative", referenceId: "fixture-reference",
              sourceSha256: "a".repeat(64), targetRole: "主体", startMs: 100, endMs: 900 } });
          return new Response(JSON.stringify(body), { status: response.status, headers: response.headers });
        }
        return response;
      };
    }, run.id, adoption.id, sceneId);
    await page.setViewport({ width: 1440, height: 900 });
    const errors: string[] = [];
    const projectReads: string[] = [];
    page.on("pageerror", error => errors.push(String(error)));
    page.on("response", response => { if (response.request().method() === "GET" && response.url().includes(`/api/projects/${projectId}`)) projectReads.push(`${response.status()} ${response.url()}`); });
    const itemId = timed.snapshot.timeline.items[0]!.id;
    await page.goto(`http://127.0.0.1:${port}/?projectId=${encodeURIComponent(projectId)}&productionRunId=${encodeURIComponent(run.id)}&revision=${timed.revision.number}&itemId=${encodeURIComponent(itemId)}&fromFrame=5&toFrame=12`, { waitUntil: "networkidle2" });
    await page.waitForSelector('[data-testid="workbench"]');
    await page.waitForFunction(() => document.querySelector("#production-delivery")?.textContent?.includes("稿件-当前"));
    assert.match(await page.$eval("#production-delivery", element => element.textContent ?? ""), /已关联原制作任务.*原聊天已查原票/u);
    const latestReturn = await page.$eval("#production-delivery > ul li:first-child", el => el.textContent ?? "");
    assert.match(latestReturn, /稿件-当前/u);
    const receipts = await page.$$eval('#production-delivery [aria-label="最近接件回执"] li', rows => rows.map(row => row.textContent));
    assert.ok(receipts.some(row => row?.includes("稿件-已送达") && row.includes("已送达导演")));
    assert.ok(receipts.some(row => row?.includes("具体校样号") && row.includes("原作者已读作业")));
    await page.click("#production-delivery details summary");
    assert.equal(await page.$eval("#production-delivery details", el => (el as HTMLDetailsElement).open), true);
    assert.equal(await page.$eval('[data-testid="revision"]', el => el.textContent), `R${timed.revision.number}`);
    assert.equal(await page.$eval(`[data-testid="timeline-item-${itemId}"]`, el => el.classList.contains("selected")), true);
    await page.waitForFunction(() => document.querySelector(".preview-toolbar span:last-child")?.textContent?.endsWith("F5"));
    assert.equal(await page.$eval('[aria-label="审阅起帧"]', el => (el as HTMLInputElement).value), "5");
    assert.equal(await page.$eval('[aria-label="审阅结束帧"]', el => (el as HTMLInputElement).value), "12");
    await page.$$eval("button", buttons => buttons.find(button => button.textContent === "播放范围")!.click());
    await page.waitForFunction(() => {
      const text = document.querySelector(".preview-toolbar span:last-child")?.textContent ?? "";
      const match = /F(\d+)/u.exec(text);
      return Boolean(match && Number(match[1]) > 5 && Number(match[1]) < 12);
    });
    const observed = await page.evaluate(() => new Promise<number[]>(resolve => {
      const frames: number[] = [];
      const element = document.querySelector(".preview-toolbar span:last-child")!;
      const observer = new MutationObserver(() => { const match = /F(\d+)/u.exec(element.textContent ?? ""); if (match) frames.push(Number(match[1])); });
      observer.observe(element, { childList: true, characterData: true, subtree: true });
      setTimeout(() => { observer.disconnect(); resolve(frames); }, 800);
    }));
    assert.ok(new Set(observed).size >= 2, "范围播放必须真的推进而非只完成一次定位");
    assert.ok(observed.every(frame => frame >= 5 && frame < 12), `范围播放越界：${observed.join(",")}`);
    application.updateStory({ projectId, baseRevision: application.readProject(projectId).revision.number, title: "播放期间的新版本" });
    await page.waitForSelector('[data-testid="show-latest-revision"]');
    assert.equal(await page.$eval('[data-testid="revision"]', el => el.textContent), `R${timed.revision.number}`);

    // 从历史版提出问题后，工作单应保留观察版本，修改版还要由人明确复查。
    await page.click('[data-testid="workbench-review"] summary');
    await page.type('[aria-label="观察者"]', "审片者");
    await page.waitForFunction(() => document.body.textContent?.includes("已对照 fixture-reference"));
    await page.$$eval('[data-testid="workbench-review"] details summary', items => items.find(item => item.textContent?.includes("fixture-reference"))!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    assert.equal(await page.$eval('a[href*="#t=0.1,0.9"]', link => link.textContent), "原片原速");
    await page.evaluate(() => {
      const label = [...document.querySelectorAll("label")].find(item => item.textContent?.includes("已对照 fixture-reference"));
      label?.querySelector("input")?.click();
    });
    await page.select('[aria-label="观察方式"]', "continuous_video");
    await page.type('[aria-label="实际观察"]', "连续观看参考与本片");
    await page.$$eval('[data-testid="workbench-review"] button', buttons => buttons.find(button => button.textContent === "保存参考审阅")!.click());
    await page.waitForFunction(() => document.querySelector('[data-testid="workbench-review"] [role="status"]')?.textContent?.includes("请逐条填写"));
    await page.type('[aria-label="原片关系 fixture-reference"]', "主体与文字共同变化");
    await page.type('[aria-label="本片实现 fixture-reference"]', "主体接管时文字随之移动");
    await page.type('[aria-label="缺失或偏差 fixture-reference"]', "无");
    await page.select('[aria-label="审阅结论 fixture-reference"]', "confirmed");
    for (const role of ["创意", "动效机制", "美术视觉"]) {
      const selector = `[aria-label="${role}复核依据"]`;
      await page.waitForFunction(target => (document.querySelector(target) as HTMLSelectElement | null)?.options.length === 2, {}, selector);
      const value = await page.$eval(selector, element => (element as HTMLSelectElement).options[1]!.value);
      await page.select(selector, value);
      await page.type(`[aria-label="${role}实际观察"]`, `${role}已检查`);
      await page.select(`[aria-label="${role}复核结论"]`, "confirmed");
    }
    await page.$$eval('[data-testid="workbench-review"] button', buttons => buttons.find(button => button.textContent === "保存参考审阅")!.click());
    await page.waitForFunction(() => document.querySelector('[data-testid="workbench-review"] [role="status"]')?.textContent?.includes("已保存实际观察"));
    const referenceEvidence = (await application.readEditorialQualityReview({ projectId, revision: timed.revision.number }))!.evidenceRecords![0];
    assert.deepEqual(referenceEvidence.responsibilityReviews?.map(item => item.responsibility), ["creative_research", "motion_research", "visual_design"]);
    assert.deepEqual(referenceEvidence.referenceReviews?.[0], { productionRunId: run.id, decisionId: adoption.id, sceneId,
      referenceKind: "creative", referenceId: "fixture-reference", sourceSha256: "a".repeat(64), targetRole: "主体", startMs: 100, endMs: 900,
      originalRelation: "主体与文字共同变化", actualImplementation: "主体接管时文字随之移动", difference: "无", outcome: "confirmed" });
    await page.evaluate(() => [...document.querySelectorAll("label")].find(item => item.textContent?.includes("已对照 fixture-reference"))?.querySelector("input")?.click());
    await page.type('[aria-label="实际观察"]', "窗口没有接管");
    await page.type('[aria-label="原片关系 fixture-reference"]', "窗口放大接管");
    await page.type('[aria-label="本片实现 fixture-reference"]', "窗口保持原大小");
    await page.type('[aria-label="缺失或偏差 fixture-reference"]', "缺少窗口接管");
    await page.select('[aria-label="审阅结论 fixture-reference"]', "issue");
    await page.type('[aria-label="问题影响 fixture-reference"]', "参考的核心关系缺失");
    await page.$$eval('[data-testid="workbench-review"] button', buttons => buttons.find(button => button.textContent === "保存参考审阅")!.click());
    await page.waitForFunction(() => document.querySelector('[data-testid="workbench-review"] [role="status"]')?.textContent?.includes("登记必修问题"));
    const referenceIssue = (await application.readEditorialQualityReview({ projectId, revision: timed.revision.number }))!.findings[0];
    assert.equal(referenceIssue.severity, "major");
    assert.equal(referenceIssue.referenceReview?.referenceId, "fixture-reference");
    await page.$eval('[data-testid="workbench-review"] .workbench-finding', article => [...article.querySelectorAll("button")].find(button => button.textContent === "在本版复查")!.click());
    await page.waitForSelector('[aria-label="审阅结论 fixture-reference"]');
    await page.$$eval("button", buttons => buttons.find(button => button.textContent === "播放范围")!.click());
    await page.waitForFunction(() => document.querySelector(".preview-toolbar span:last-child")?.textContent?.endsWith("F11"));
    await page.type('[aria-label="实际观察"]', "复查窗口已接管");
    await page.type('[aria-label="本片实现 fixture-reference"]', "窗口放大接管");
    await page.type('[aria-label="缺失或偏差 fixture-reference"]', "已修复");
    await page.select('[aria-label="审阅结论 fixture-reference"]', "confirmed");
    await page.$$eval('[data-testid="workbench-review"] button', buttons => buttons.find(button => button.textContent === "保存观察并关闭已解决问题")!.click());
    await page.waitForFunction(() => document.querySelector('[data-testid="workbench-review"] [role="status"]')?.textContent?.includes("已保存观察并复查该问题"));
    await page.type('[aria-label="实际观察"]', "第 5 至 11 帧文字被遮挡");
    await page.type('[aria-label="问题影响"]', "影响阅读");
    await page.select('[aria-label="严重程度"]', "major");
    await page.evaluate(() => {
      const originalFetch = window.fetch.bind(window);
      let dropped = false;
      window.fetch = async (...args) => {
        const response = await originalFetch(...args);
        if (!dropped && String(args[0]).includes("/workbench-observations")) {
          dropped = true;
          throw new Error("模拟响应丢失");
        }
        return response;
      };
    });
    await page.$$eval('[data-testid="workbench-review"] button', buttons => buttons.find(button => button.textContent === "记录问题")!.click());
    await page.waitForFunction(() => document.querySelector('[data-testid="workbench-review"] [role="status"]')?.textContent?.includes("模拟响应丢失"));
    await page.$$eval('[data-testid="workbench-review"] button', buttons => buttons.find(button => button.textContent === "记录问题")!.click());
    await page.waitForFunction(() => document.querySelector('[data-testid="workbench-review"] [role="status"]')?.textContent?.includes("已记录问题"));
    const reviewAfterRetry = await application.readEditorialQualityReview({ projectId, revision: timed.revision.number });
    assert.equal(reviewAfterRetry?.findings.length, 2);
    assert.equal(reviewAfterRetry?.evidenceRecords?.length, 4);
    await page.$$eval('[data-testid="workbench-review"] button', buttons => buttons.find(button => button.textContent === "准备返修")!.click());
    await page.waitForSelector('[data-testid="create-agent-work-order"]');
    await page.click('[data-testid="create-agent-work-order"]');
    await page.waitForFunction(() => document.body.textContent?.includes("返修工作单已创建"));
    const createdOrderState = application.readProject(projectId);
    const order = createdOrderState.snapshot.agentWorkOrders.at(-1)!;
    assert.equal(order.reviewContext?.revision, timed.revision.number);
    assert.deepEqual(order.reviewContext?.frameRange, { startFrame: 5, endFrame: 12 });
    assert.equal(order.reviewContext?.findingIds?.length, 1);
    assert.deepEqual(order.relatedObjectIds, [itemId]);
    assert.equal(await page.$eval('[data-testid="revision"]', el => el.textContent), `R${timed.revision.number}`);
    const agentId = "隔离测试接手者";
    const claimed = application.claimAgentWorkOrder({ projectId, baseRevision: createdOrderState.revision.number, workOrderId: order.id, agentId });
    await page.click('[data-testid="show-latest-revision"]');
    await page.waitForFunction(revision => document.querySelector('[data-testid="revision"]')?.textContent === `R${revision}`, {}, claimed.state.revision.number);
    await page.$$eval('[data-testid="inspector"] button', buttons => buttons.find(button => button.textContent === "后移 1 帧")!.click());
    await page.waitForFunction(revision => Number(document.querySelector('[data-testid="revision"]')?.textContent?.slice(1)) > revision, {}, claimed.state.revision.number);
    const edited = application.readProject(projectId);
    assert.equal(edited.snapshot.timeline.items.find(item => item.id === itemId)!.startFrame, 1);
    const latest = application.completeAgentWorkOrder({ projectId, baseRevision: edited.revision.number, workOrderId: order.id, agentId, completionKind: "edited", completionSummary: "测试将片段移动一帧。" }).state;
    const beforeRecheck = await application.readEditorialQualityReview({ projectId, revision: latest.revision.number });
    assert.ok(!beforeRecheck?.resolutions?.some(item => item.findingId === order.reviewContext?.findingIds?.[0]), "完成工作单不能自动关闭审阅问题");
    await page.reload({ waitUntil: "networkidle2" });
    assert.equal(new URL(page.url()).searchParams.get("productionRunId"), run.id);
    await page.click('[data-testid="workbench-review"] summary');
    await page.type('[aria-label="观察者"]', "审片者");
    await page.waitForFunction(revision => document.querySelector('[data-testid="revision"]')?.textContent === `R${revision}`, { timeout: 5000 }, latest.revision.number).catch(async error => {
      throw new Error(`切换到 R${latest.revision.number} 失败：${await page.$eval('[data-testid="revision"]', el => el.textContent)}；${page.url()}；${await page.$eval('.preview-controls .message', el => el.textContent)}；${projectReads.join("\n")}；${error}`);
    });
    await page.waitForFunction(() => document.querySelectorAll('[aria-label="复查问题"] option').length > 1);
    await page.$$eval('[data-testid="workbench-review"] .workbench-finding', articles => {
      const finding = articles.find(article => article.textContent?.includes("第 5 至 11 帧文字被遮挡"));
      [...finding!.querySelectorAll("button")].find(button => button.textContent === "在本版复查")!.click();
    });
    await page.waitForFunction(() => (document.querySelector('[aria-label="审阅起帧"]') as HTMLInputElement)?.value === "5" && (document.querySelector('[aria-label="审阅结束帧"]') as HTMLInputElement)?.value === "14", { timeout: 5000 }).catch(async error => {
      throw new Error(`复查范围不符：${await page.$eval('[aria-label="审阅起帧"]', el => (el as HTMLInputElement).value)}–${await page.$eval('[aria-label="审阅结束帧"]', el => (el as HTMLInputElement).value)}；${await page.$eval('[data-testid="workbench-review"]', el => el.textContent)}；${error}`);
    });
    assert.equal(await page.$eval('[aria-label="观察方式"]', el => (el as HTMLSelectElement).value), "continuous_video");
    await page.$$eval("button", buttons => buttons.find(button => button.textContent === "播放范围")!.click());
    await page.waitForFunction(() => {
      const match = /F(\d+)/u.exec(document.querySelector(".preview-toolbar span:last-child")?.textContent ?? "");
      return Boolean(match && Number(match[1]) > 5 && Number(match[1]) < 14);
    });
    await page.waitForFunction(() => document.querySelector(".preview-toolbar span:last-child")?.textContent?.endsWith("F13"));
    await page.type('[aria-label="实际观察"]', "本轮连续复查，遮挡仍在");
    await page.$$eval('[data-testid="workbench-review"] button', buttons => buttons.find(button => button.textContent === "保存观察")!.click());
    await page.waitForFunction(() => document.querySelector('[data-testid="workbench-review"] [role="status"]')?.textContent?.includes("已保存实际观察"));
    const initialRecheck = await application.readEditorialQualityReview({ projectId, revision: latest.revision.number });
    assert.ok(!initialRecheck?.resolutions?.some(item => item.findingId === order.reviewContext?.findingIds?.[0]));

    const secondRevision = application.repository.commit(projectId, latest.revision.number, "原工作单的第二轮返修", snapshot => {
      snapshot.scenes[0]!.title = "第二轮已修";
    }).revision.number;
    const reopened = new URL(page.url());
    reopened.searchParams.set("revision", String(secondRevision));
    await page.evaluateOnNewDocument(() => {
      // 模拟显示刷新慢于项目帧率，播放器按原速推进时会跳过部分显示帧。
      window.requestAnimationFrame = callback => window.setTimeout(() => callback(performance.now()), 88);
      window.cancelAnimationFrame = id => window.clearTimeout(id);
    });
    await page.goto(reopened.href, { waitUntil: "networkidle2" });
    await page.click('[data-testid="workbench-review"] summary');
    await page.type('[aria-label="观察者"]', "审片者");
    await page.waitForSelector('[data-testid="workbench-review"] .workbench-finding');
    await page.$$eval('[data-testid="workbench-review"] .workbench-finding', articles => {
      const finding = articles.find(article => article.textContent?.includes("第 5 至 11 帧文字被遮挡"));
      [...finding!.querySelectorAll("button")].find(button => button.textContent === "在本版复查")!.click();
    });
    await page.waitForFunction(() => (document.querySelector('[aria-label="审阅结束帧"]') as HTMLInputElement)?.value === "14");
    await page.type('[aria-label="实际观察"]', "连续复查该范围及运动，遮挡已消失");
    await page.$$eval('[data-testid="workbench-review"] button', buttons => buttons.find(button => button.textContent === "保存观察并关闭已解决问题")!.click());
    await page.waitForFunction(() => document.querySelector('[data-testid="workbench-review"] [role="status"]')?.textContent?.includes("请在当前版本播放"));
    const playbackFrames = await page.evaluateHandle(() => {
      const timecode = document.querySelector(".preview-toolbar span:last-child")!;
      const frames = [Number(timecode.textContent?.split("F").at(-1))];
      new MutationObserver(() => frames.push(Number(timecode.textContent?.split("F").at(-1))))
        .observe(timecode, { childList: true, subtree: true, characterData: true });
      return frames;
    });
    await page.$$eval("button", buttons => buttons.find(button => button.textContent === "播放范围")!.click());
    await page.waitForFunction(frames => frames.some((frame, index) => frame === 5 && frames[index - 1]! > frame), { timeout: 5000 }, playbackFrames);
    const observedFrames = await playbackFrames.jsonValue();
    await playbackFrames.dispose();
    assert.ok(observedFrames.some((frame, index) => frame > observedFrames[index - 1]! + 1), "复查覆盖浏览器跳过个别显示帧的情况");
    await page.$$eval('[data-testid="workbench-review"] button', buttons => buttons.find(button => button.textContent === "保存观察并关闭已解决问题")!.click());
    await page.waitForFunction(() => document.querySelector('[data-testid="workbench-review"] [role="status"]')?.textContent?.includes("已保存观察并复查该问题"), { timeout: 5000 }).catch(async error => {
      throw new Error(`复查失败：${await page.$eval('[data-testid="workbench-review"] [role="status"]', el => el.textContent)}；${error}`);
    });
    const review = await application.readEditorialQualityReview({ projectId, revision: secondRevision });
    assert.equal(review?.findings?.find(item => item.id === order.reviewContext?.findingIds?.[0])?.severity, "major");
    assert.ok((await application.readSkillExecutionReport({ projectId, runId: run.id })).editorialReviewHistory?.length);
    assert.ok(review?.resolutions?.some(item => item.findingId === order.reviewContext?.findingIds?.[0]));
    assert.equal(application.listJobs(projectId).filter(job => job.kind === "preview" || job.kind === "export").length, 0);
    assert.deepEqual(errors, []);

    const exportJob = application.repository.createJob({ projectId, kind: "export",
      payload: { revision: timed.revision.number }, idempotencyKey: "historical-reference-export" });
    const bytes = await readFile(mediaPath);
    const artifact = application.registerExportArtifact({ id: "historical-reference-export", projectId, revision: timed.revision.number,
      jobId: exportJob.id, purpose: "delivery", relativePath: "assets/source/review.mp4", fileHash: createHash("sha256").update(bytes).digest("hex"),
      fileSizeBytes: bytes.length, preflight: {} as never, sourceManifest: {} as never, createdAt: new Date().toISOString(),
      validation: { durationMs: 2000, fps: 24, frameCount: 48, hasAudio: false, blackSegments: [] } });
    const current = application.repository.commit(projectId, secondRevision, "后续取消原采用", snapshot => {
      snapshot.visualTreatments[0]!.adoptedDecisionRef = undefined;
    });
    assert.deepEqual(await application.readRevisionReferenceComparisons(projectId, current.revision.number, { startFrame: 5, endFrame: 12 }), []);
    const historical = await application.readProductionStatus(projectId, { referenceArtifactId: artifact.id });
    assert.equal(historical.referenceArtifact?.revision, timed.revision.number);
    assert.equal(historical.referenceComparisons?.[0]?.identity.decisionId, adoption.id);
    const referenceReview = referenceEvidence.referenceReviews![0]!;
    const artifactReview = { projectId, artifactId: artifact.id, operationId: "artifact-reference-review", observer: "测试审阅者",
      observations: [{ check: "reference" as const, required: true, method: "continuous_video" as const, outcome: "confirmed" as const,
        startFrame: 5, endFrame: 12, note: "对照成片与导出版本的参考", referenceReviews: [referenceReview] }] };
    await assert.rejects(application.recordExportArtifactReview({ ...artifactReview,
      observations: [{ ...artifactReview.observations[0]!, startFrame: 13, endFrame: 20 }] }), { code: "EDITORIAL_ADOPTION_INVALID" });
    const saved = await application.recordExportArtifactReview(artifactReview);
    assert.equal(saved.artifactReview?.observations?.[0]?.referenceReviews?.[0]?.decisionId, adoption.id);
    const captioned = application.importSrtCaptions({ projectId, baseRevision: current.revision.number,
      srtText: "1\n00:00:00,130 --> 00:00:00,650\n同版校样字幕\n", sourceName: "校样字幕.srt",
      targetRange: { startFrame: 0, endFrame: 24 }, writePolicy: "reject_conflicts", idempotencyKey: "proof-caption" });
    const proof = application.repository.createJob({ projectId, kind: "motion_generation", payload: {}, idempotencyKey: "workbench-proof" });
    application.repository.updateJob(proof.id, { status: "succeeded", result: { kind: "motion_proof", revision: captioned.revision.number,
      frameRange: { startFrame: 0, endFrame: 7 }, previewPath: "assets/source/review.mp4",
      previewHash: createHash("sha256").update(bytes).digest("hex") } });
    await mkdir(join(root, "production-dispatch"), { recursive: true });
    const log = new HostDispatchLog(join(root, "production-dispatch"));
    const ticket = log.issue(JSON.stringify([projectId, run.id]), { key: "proof", code: "DIRECTOR_ORDER", runId: run.id,
      revision: captioned.revision.number, scope: { kind: "frames", startFrame: 5, endFrame: 12 },
      responsibility: "visual_design", skills: [], needsAssignment: false, prompt: "单场校样" });
    log.save({ ...ticket, trialProofs: { [proof.id]: "prepare" },
      trialPreparations: { prepare: { rootStartFrame: 0, startFrame: 5, endFrame: 12 } } });
    log.commit();
    log.close();
    await page.goto(`http://127.0.0.1:${port}/?projectId=${projectId}&productionRunId=${run.id}&revision=${captioned.revision.number}&unitProofJobId=${proof.id}&unitProofTicket=${ticket.ticket}`);
    const proofPanel = '[aria-label="单场范围校样"]';
    await page.waitForFunction(selector => document.querySelector(selector)?.textContent?.includes("同版校样字幕"), {}, proofPanel);
    await page.waitForSelector(`${proofPanel} video`);
    await page.$eval(`${proofPanel} button`, button => (button as HTMLButtonElement).click());
    await page.waitForFunction(selector => Number(document.querySelector<HTMLVideoElement>(`${selector} video`)?.currentTime) > 0, {}, proofPanel);
    assert.equal(application.readProject(projectId).revision.number, captioned.revision.number);
    const trialSampler = `${proofPanel} .frame-sampler`;
    // 在矮窗口实点校样按钮，确保预览面板可滚动到控件，底部时间线不会截走点击。
    await page.setViewport({ width: 1060, height: 600 });
    await page.click(`${trialSampler} summary`);
    await page.$eval(`${trialSampler} input`, input => (input as HTMLInputElement).select());
    await page.type(`${trialSampler} input`, "24");
    await page.click(`${trialSampler} .workbench-review-actions button`);
    await page.waitForFunction(selector => document.querySelectorAll(`${selector} .sampled-frame-grid img`).length === 7, { timeout: 30000 }, trialSampler)
      .catch(async reason => { throw new Error(`${reason}：${await page.$eval(trialSampler, el => el.textContent)}`); });
    assert.deepEqual(await page.$$eval(`${trialSampler} figcaption`, els => els.map(el => el.textContent?.split(" ")[0])),
      ["F5", "F6", "F7", "F8", "F9", "F10", "F11"]);
    assert.equal(application.listJobs(projectId).filter(job => job.kind === "preview").length, 0);
    await page.setViewport({ width: 1440, height: 900 });

    // 从工作台实点取图，首次渲染同版时间线，翻页复用该文件；后续修订不得替换所选版。
    const sampled = application.repository.commit(projectId, captioned.revision.number, "缩小隔离抽帧画幅", snapshot => {
      Object.assign(snapshot.timeline, { width: 320, height: 180 });
      Object.assign(snapshot.timeline.captionFormat!, { fontSize: 18 });
    });
    const version = sampled.revision.number;
    await page.goto(`http://127.0.0.1:${port}/?projectId=${projectId}&revision=${version}&fromFrame=4&toFrame=23`);
    await page.waitForSelector(".frame-sampler summary");
    await page.click(".frame-sampler summary");
    await page.$eval('.frame-sampler input', input => (input as HTMLInputElement).select());
    await page.type('.frame-sampler input', '48');
    await page.$$eval(".frame-sampler button", buttons => buttons.find(button => button.textContent === "抽取当前范围")!.click());
    await page.waitForFunction(() => document.querySelector(".frame-sampler")?.textContent?.includes("完成后自动取图"));
    const frameJob = application.listJobs(projectId).find(job => job.kind === "preview" && job.payload.revision === version)!;
    assert.deepEqual([frameJob.payload.fromFrame, frameJob.payload.toFrame], [4, 23]);
    application.updateStory({ projectId, baseRevision: version, title: "抽帧期间修订" });
    application.updateJob(frameJob.id, { status: "succeeded", result: await runPreviewJob(application, frameJob) });
    await page.waitForFunction(() => document.querySelectorAll(".sampled-frame-grid img").length === 12);
    const firstSrc = await page.$eval(".sampled-frame-grid img", img => (img as HTMLImageElement).src);
    await page.$$eval(".frame-sampler button", buttons => buttons.find(button => button.textContent === "下一页")!.click());
    await page.waitForFunction(() => document.querySelectorAll(".sampled-frame-grid img").length === 7);
    const lastSrc = await page.$$eval(".sampled-frame-grid img", imgs => (imgs.at(-1) as HTMLImageElement).src);
    const white = await page.evaluate(async (urls: string[]) => Promise.all(urls.map(async url => {
      const bitmap = await createImageBitmap(await (await fetch(url)).blob());
      const canvas = document.createElement("canvas"); canvas.width = bitmap.width; canvas.height = bitmap.height;
      const ctx = canvas.getContext("2d")!; ctx.drawImage(bitmap, 0, 0);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let count = 0;
      for (let i = 0; i < data.length; i += 4) if (Math.min(data[i]!, data[i+1]!, data[i+2]!) > 185) count++;
      return count;
    })), [firstSrc, lastSrc]);
    assert.ok(white[0]! > white[1]! + 10, `同版字幕在 F4 可见，F22 已退出：${white}`);
    const savedFrames = application.trackJob(frameJob.id).result!.inspection as { frames: { frame: number }[] };
    assert.deepEqual(savedFrames.frames.map(entry => entry.frame), Array.from({ length: 19 }, (_, i) => i + 4));
    assert.equal(await page.$eval('[data-testid="revision"]', el => el.textContent), `R${version}`);

    const stageAuthor = "/fixture/stage-visual";
    const stageRun = await application.startProductionRun({ operationId: "frame-review-run", intent: "review_only",
      completionScope: { kind: "frames", startFrame: 4, endFrame: 23 }, projectId, baseRevision: version, loadedSkills: ["web-editor-operator"] });
    const issueStage = (revision: number, startFrame: number, endFrame: number, findingIds?: string[]) => {
      const log = new HostDispatchLog(join(root, "production-dispatch"));
      try {
        const issued = log.issue(JSON.stringify([projectId, stageRun.id]), { key: "stage-" + revision, code: "DIRECTOR_ORDER", runId: stageRun.id,
          revision, scope: { kind: "frames", startFrame, endFrame }, responsibility: "review", assignmentId: "stage-author",
          skills: [], needsAssignment: false, prompt: "核对画面层级",
          context: { stageReview: { workbench: true, purpose: "visual_only", findingIds } } });
        log.save({ ...issued, sentTo: stageAuthor });
        log.commit();
        return issued.ticket;
      } finally { log.close(); }
    };
    const openStage = async (revision: number, ticket: string, startFrame: number, endFrame: number) => {
      const params = new URLSearchParams({ projectId, productionRunId: stageRun.id, revision: String(revision),
        fromFrame: String(startFrame), toFrame: String(endFrame), itemId, stageTicket: ticket, stageAuthor });
      await page.goto(`http://127.0.0.1:${port}/?${params}`);
      await page.waitForSelector(".frame-sampler summary");
      await page.click(".frame-sampler summary");
      await page.$$eval(".frame-sampler button", buttons => buttons.find(button => button.textContent === "抽取当前范围")!.click());
      await page.waitForSelector(".sampled-frame-grid img", { timeout: 30_000 });
      await page.click('[data-testid="workbench-review"] > summary');
    };
    await openStage(version, issueStage(version, 4, 23), 4, 23);
    await page.type('[aria-label="实际观察"]', "隔离夹具。F4 的白色字幕占住主体底部。");
    await page.type('[aria-label="问题影响"]', "底部画面被遮住。");
    await page.$$eval("button", buttons => buttons.find(button => button.textContent === "记录问题")!.click());
    await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="workbench-review"] [role="status"]')?.textContent));
    assert.match(await page.$eval('[data-testid="workbench-review"] [role="status"]', el => el.textContent ?? ""), /已记录问题/);
    const firstStage = await application.readSkillExecutionReport({ projectId, runId: stageRun.id });
    const finding = firstStage.editorialReview?.findings.at(-1);
    assert.ok(finding?.workbenchEvidenceId);
    assert.equal(firstStage.editorialReview?.evidenceRecords?.at(-1)?.workbenchCapture?.stageVisual?.outcome, "issue");
    const audioIssue = await application.recordEditorialQualityReview({
      projectId, runId: stageRun.id, revision: version, operationId: "stage-audio-finding",
      passes: ["mute_visual", "audiovisual"], previewEvidence: ["隔离夹具"], findings: [
        { pass: "mute_visual", category: "audio", severity: "major", summary: "声音问题", evidence: "需复听", impact: "落点不清", frameRange: { startFrame: 4, endFrame: 23 } },
        { pass: "audiovisual", category: "pacing", severity: "major", summary: "声画问题", evidence: "需复看", impact: "接续不清", frameRange: { startFrame: 4, endFrame: 23 } }
      ]
    });

    const repaired = application.repository.commit(projectId, application.readProject(projectId).revision.number, "移除夹具字幕遮挡", snapshot => {
      snapshot.timeline.captions = [];
    }).revision.number;
    const repairedJob = application.submitPreview({ projectId, revision: repaired, fromFrame: 3, toFrame: 24 });
    application.updateJob(repairedJob.id, { status: "succeeded", result: await runPreviewJob(application, repairedJob) });
    await openStage(repaired, issueStage(repaired, 3, 24, [finding.id]), 3, 24);
    await page.waitForFunction(summary => [...document.querySelectorAll(".workbench-finding")].some(row => row.textContent?.includes(summary)), {}, finding.summary);
    await page.$$eval(".workbench-finding", (rows, summary) => {
      const row = rows.find(element => element.textContent?.includes(summary))!;
      [...row.querySelectorAll("button")].find(button => button.textContent === "在本版复查")!.click();
    }, finding.summary);
    await page.waitForFunction(id => (document.querySelector('[aria-label="复查问题"]') as HTMLSelectElement)?.value === id, {}, finding.id);
    await page.type('[aria-label="实际观察"]', "新版 F4 到 F22 的主体底部都可见。");
    await page.$$eval("button", buttons => buttons.find(button => button.textContent === "保存观察并关闭已解决问题")!.click());
    await page.waitForFunction(() => document.querySelector('[data-testid="workbench-review"] [role="status"]')?.textContent?.includes("仍待核对"));
    assert.equal((await application.readSkillExecutionReport({ projectId, runId: stageRun.id })).editorialReview?.resolutions?.length ?? 0, 0);
    await page.select('[aria-label="画面结论"]', "confirmed");
    await page.$$eval("button", buttons => buttons.find(button => button.textContent === "保存观察")!.click());
    await page.waitForFunction(() => document.querySelector('[data-testid="workbench-review"] [role="status"]')?.textContent?.includes("已保存实际观察"));
    const savedObservation = (await application.readSkillExecutionReport({ projectId, runId: stageRun.id })).editorialReview!.evidenceRecords!.at(-1)!;
    await page.reload();
    await page.waitForSelector('[data-testid="workbench-review"] > summary');
    await page.click('[data-testid="workbench-review"] > summary');
    await page.waitForFunction(summary => [...document.querySelectorAll(".workbench-finding")].some(row => row.textContent?.includes(summary)), {}, finding.summary);
    await page.$$eval(".workbench-finding", (rows, summary) => {
      const row = rows.find(element => element.textContent?.includes(summary))!;
      [...row.querySelectorAll("button")].find(button => button.textContent === "在本版复查")!.click();
    }, finding.summary);
    await page.waitForFunction(() => [...document.querySelectorAll("button")].some(button => button.textContent === "使用此观察关闭问题"));
    await page.select('[aria-label="画面结论"]', "confirmed");
    await page.$$eval("button", buttons => buttons.find(button => button.textContent === "使用此观察关闭问题")!.click());
    await page.waitForFunction(() => document.querySelector('[data-testid="workbench-review"] [role="status"]')?.textContent?.includes("已保存观察并复查该问题"));
    assert.match(await page.$eval('[data-testid="workbench-review"] [role="status"]', el => el.textContent ?? ""), /已保存观察并复查该问题/);
    const secondStage = await application.readSkillExecutionReport({ projectId, runId: stageRun.id });
    assert.equal(secondStage.editorialReview?.resolutions?.at(-1)?.findingId, finding.id);
    assert.equal(secondStage.editorialReview?.resolutions?.at(-1)?.scope, "stage_visual");
    assert.deepEqual(secondStage.editorialReview?.resolutions?.at(-1)?.evidenceIds, [savedObservation.id]);
    for (const issue of audioIssue.editorialReview!.findings.slice(-2)) {
      await assert.rejects(application.recordEditorialQualityReview({
        projectId, runId: stageRun.id, revision: repaired, operationId: `stage-reject-${issue.id}`,
        passes: [issue.pass], previewEvidence: [], findings: [],
        resolutions: [{ findingId: issue.id, evidenceIds: secondStage.editorialReview!.resolutions!.at(-1)!.evidenceIds,
          scope: "stage_visual", note: "仅有阶段帧页" }]
      }), { code: "EDITORIAL_RESOLUTION_EVIDENCE_REQUIRED" });
    }

  } finally {
    await browser?.close();
    await vite?.close();
    await server.close(); application.close();
    if (previousApi === undefined) delete process.env.VITE_API_BASE; else process.env.VITE_API_BASE = previousApi;
    await rm(root, { recursive: true, force: true });
  }
});
