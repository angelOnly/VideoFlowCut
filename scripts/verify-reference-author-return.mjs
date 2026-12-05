import "../plugins/videoflowcut/scripts/background-processes.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import puppeteer from "puppeteer-core";
import { runProcess } from "@videocut/speech";
import { fullReferenceDraftSections } from "../packages/contracts/src/production-unit-handoff.ts";
import { readOption } from "../plugins/videoflowcut/scripts/repo-root.mjs";

const args = process.argv.slice(2);
const plugin = readOption(args, "--plugin-root");
if (!plugin) throw new Error("请指定要验收的 --plugin-root 和候选运行参数");
const { runCandidateRuntime, resolveCandidateRuntimeOptions } = await import(
  pathToFileURL(resolve(plugin, "scripts/candidate-runtime.mjs")).href
);
const options = resolveCandidateRuntimeOptions(args);
const instance = await runCandidateRuntime("ensure", args);
const client = new Client({ name: "隔离原片交件回归", version: "1" });
const artifacts = await mkdtemp(join(options.workspaceRoot, "reference-return-"));
const report = { artifacts, cases: [], playbacks: [], technicalFixture: true };
const save = () => writeFile(join(artifacts, "result.json"), JSON.stringify(report, null, 2));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const rawCall = (name, input = {}) => client.callTool({ name, arguments: input });
async function call(name, input = {}) {
  const result = await rawCall(name, input);
  assert.notEqual(result.isError, true, result.content[0]?.text);
  return JSON.parse(result.content[0].text);
}

// 校验每页实际传输的图块和源时间，不将返回张数解释成作者已经看过。
async function sample(card, range, sampleFps, expectedCount, capture) {
  const start = performance.now();
  const rows = [];
  const pages = [];
  let jpegBytes = 0;
  let offset = 0;
  let fileHash;
  do {
    const response = await rawCall("inspect_motion_reference_frames", {
      id: card.id, source_sha256: card.source_sha256, range, sample_fps: sampleFps, offset, limit: 32,
      ...(capture ? { capture } : {})
    });
    assert.notEqual(response.isError, true, response.content[0]?.text);
    const page = JSON.parse(response.content[0].text);
    const images = response.content.filter(part => part.type === "image");
    assert.equal(page.offset, rows.length);
    assert.equal(page.frame_count, images.length);
    assert.equal(images.length, page.frame_times.length);
    assert.ok(images.length > 0);
    assert.deepEqual(page.range, range);
    assert.equal(page.source_sha256, card.source_sha256);
    assert.equal(page.total_frames, expectedCount);
    fileHash ??= page.source_hash;
    assert.equal(page.source_hash, fileHash);
    for (const [i, image] of images.entries()) {
      const data = Buffer.from(image.data, "base64");
      jpegBytes += data.byteLength;
      assert.equal(image.mimeType, "image/jpeg");
      assert.equal(data.readUInt16BE(0), 0xffd8);
      assert.equal(data.readUInt16BE(data.length - 2), 0xffd9);
      const time = page.frame_times[i];
      if (rows.length) assert.ok(time.source_frame > rows.at(-1).source_frame && time.source_ms > rows.at(-1).source_ms);
      assert.ok(time.source_ms < range.endMs);
      rows.push({ ...time, jpegSha256: digest(data) });
    }
    if (capture) assert.ok(page.page_ref, "正式取图须返回能读回的页引用");
    pages.push({ offset, count: images.length, next: page.next_offset, ref: page.page_ref });
    offset = page.next_offset;
    assert.ok(offset === null || offset === rows.length);
  } while (offset !== null);
  assert.equal(rows.length, expectedCount);
  if (sampleFps === undefined) assert.equal(rows.at(-1).source_frame - rows[0].source_frame + 1, rows.length);
  const item = { id: card.id, range, sampleFps: sampleFps ?? null, wallMs: Math.round(performance.now() - start),
    fileHash, sourceSha256: card.source_sha256, jpegBytes, pages, rows };
  report.cases.push(item);
  await save();
  return item;
}

// 只走播放器按钮；回执由实际页面播放后提交，绝不直接写入后端记录。
async function play(browser, card, times) {
  const page = await browser.newPage();
  const receipts = [];
  const selector = 'video[aria-label="' + card.id + ' 参考视频"]';
  let attempt;
  try {
    assert.equal(new URL(card.preview_url).origin, options.apiUrl);
    await page.goto(card.preview_url);
    await page.waitForSelector(selector);
    await page.waitForFunction(s => [...document.querySelector(s).closest("section").querySelectorAll("button")]
      .some(b => b.textContent === "原速播放选段"), {}, selector);
    for (let i = 0; i < times; i++) {
      const started = performance.now();
      attempt = { id: card.id, range: card.range, pass: i + 1 };
      const events = await page.$eval(selector, video => {
        const trace = [];
        for (const name of ["seeking", "seeked", "playing", "pause", "error", "ended"]) {
          video.addEventListener(name, () => trace.push([name, video.currentTime, video.readyState]));
        }
        video.__playbackTrace = trace;
        return { currentTime: video.currentTime, ready: video.readyState };
      });
      attempt.beforeClick = events;
      const [response] = await Promise.all([
        page.waitForResponse(r => new URL(r.url()).pathname.endsWith("/reference-playbacks"), { timeout: 30_000 }),
        page.$eval(selector, v => [...v.closest("section").querySelectorAll("button")].find(b => b.textContent === "原速播放选段").click())
      ]);
      assert.equal(response.status(), 200, await response.text());
      const { evidenceRef, kind, browser: browserSettings } = await response.json();
      assert.equal(kind, "browser_playback");
      assert.deepEqual(browserSettings, { playbackRate: 1, audioEnabled: false });
      assert.ok(evidenceRef && !receipts.includes(evidenceRef));
      const speed = await page.$eval(selector, video => video.playbackRate);
      assert.equal(speed, 1);
      receipts.push(evidenceRef);
      report.playbacks.push({ id: card.id, range: card.range, speed, evidenceRef, wallMs: Math.round(performance.now() - started) });
      attempt = undefined;
      await save();
    }
    return receipts;
  } catch (error) {
    const media = await page.$eval(selector, video => ({ time: video.currentTime, duration: video.duration,
      paused: video.paused, seeking: video.seeking, rate: video.playbackRate, ready: video.readyState,
      notice: video.closest("section").querySelector('[role="status"]')?.textContent, events: video.__playbackTrace })).catch(() => null);
    (report.playbackErrors ??= []).push({ ...attempt, media, message: String(error) });
    throw error;
  } finally { await page.close(); }
}

async function testHandoff(card, imageSample, receipts, supportsCapture, originalOnly = false, excerpt) {
  const task = { workspace: options.workspaceRoot, runtimeOrigin: options.apiUrl, operationId: randomUUID(),
    name: "隔离抽帧交稿回归", authorInput: "用明确标注的技术夹具验证抽帧交正式稿及原速对照。" };
  const coordinate = command => call("coordinate_production", { task, command });
  const opened = await coordinate({ action: "open" });
  Object.assign(task, { projectId: opened.projectId, runId: opened.runId });
  const { projectId, runId } = task;
  const director = opened.dispatches[0].ticket;
  const directorAgent = "/fixture/director", creativeAgent = "/fixture/creative", visualAgent = "/fixture/visual";
  const handoff = { projectId, runId, director };
  if (originalOnly) report.originalControl = handoff;
  else report.handoff = handoff;
  const readProject = () => call("read_project", { project_id: projectId });
  const post = input => call("post_production_author_return", input);
  const sent = (ticket, agentId) => coordinate({ action: "sent", ticket, agentId });
  await sent(director, directorAgent);
  const trialPath = join(artifacts, `fixture-${projectId}.mp4`);
  await runProcess("ffmpeg", ["-v", "error", "-nostdin", "-f", "lavfi", "-i", "testsrc2=s=128x72:r=25:d=1", "-c:v", "libx264", trialPath]);
  const trialHash = digest(await readFile(trialPath));
  const imported = await call("import_media", { project_id: projectId, base_revision_id: (await readProject()).revision.number,
    file_path: trialPath, role: "b_roll" });
  const deadline = Date.now() + 60_000;
  while (true) {
    const job = await call("track_job", { job_id: imported.job.id });
    if (job.status === "succeeded") break;
    assert.ok(!["failed", "cancelled"].includes(job.status) && Date.now() < deadline, JSON.stringify(job));
    await new Promise(done => setTimeout(done, 250));
  }
  const assetId = imported.asset.id;
  const targetRange = { startFrame: 0, endFrame: 12 };
  const scene = await call("create_scene", { project_id: projectId, base_revision_id: (await readProject()).revision.number,
    type: "ExplainerScene", title: "接口对照场", purpose: "仅验证交接", start_frame: 0, end_frame: 12 });
  const sceneId = scene.result.objects.find(object => object.collection === "scenes").value.id;
  const revision = scene.revision;
  const unitId = "sample-probe";
  async function order(ticket, responsibility, agentId, fields) {
    await post({ ticket, agentId: directorAgent, reply: "签发本次接口测试委托", deliveries: [{ kind: "director_order",
      data: { responsibility, inputRevision: revision, scope: { kind: "objects", objectIds: [sceneId] }, ...fields } }] });
    const issued = await coordinate({ action: "issue", sourceTicket: ticket, deliveryIndex: 0 });
    await sent(issued.ticket, agentId);
    return issued;
  }
  const inspection = await order(director, "visual_design", visualAgent, { scope: { kind: "project" },
    visualTask: { kind: "inspect_material", assetIds: [assetId], checks: ["framing"] } });
  await post({ ticket: inspection.ticket, agentId: visualAgent, reply: "技术夹具素材已就绪",
    materialObservation: { items: [{ assetId, observation: "隔离测试图案" }], needs: [] } });
  await coordinate({ action: "reconcile", ticket: inspection.ticket });
  const draftDirector = await coordinate({ action: "resume_director", operationId: "creative-probe" });
  await sent(draftDirector.ticket, directorAgent);
  const creativeOrder = await order(draftDirector.ticket, "creative_research", creativeAgent, { body: "同一份测试稿比较观察依据",
    expected: "接口回执", expectedHandoff: "submit_draft", draftUnits: [{ sceneId, unitId, ...targetRange, assetIds: [assetId] }],
    ...(supportsCapture ? { referenceRequirement: originalOnly ? "original_speed" : "visual" } : {}) });
  const { ticket } = creativeOrder;
  handoff.creativeTicket = ticket;
  let creativeFrameRefs, reverseFrameRefs;
  const bodyPath = join(artifacts, "fixture.md");
  const body = fullReferenceDraftSections.map(title => "## " + title + "\n\n" + (title.startsWith("A.")
    ? "接口回归夹具。\n\n### A2. 原片独立对象清单\n\nslot：测试画面。\n\n### A3. 原片逐拍状态时间轴\n\n0 ms：测试开始。"
    : "本节为结构化接口夹具。")).join("\n\n");
  await writeFile(bodyPath, body);
  const range = card.range;
  const trialRange = { startMs: 0, endMs: 500 };
  const layer = { state: "covered", note: "技术夹具" };
  const research = [{ key: "card", study: { choice: "测试原段", why: "同一输入对照", sceneIds: [sceneId], outcome: "researched",
    sources: [{ id: card.id, sourceSha256: card.source_sha256, ...range, observation: "接口测试输入" }],
    layers: { overallVisual: layer, sceneComposition: layer, motionMechanisms: layer } } }];
  function submission(mode, refs, reverseRefs = [refs.at(-1)], playbackExcerpt = excerpt) {
    const template = { schemaVersion: 2, research: { referenceId: card.id, sourceSha256: card.source_sha256, sourceRange: range,
      watchEvidence: { mode, watchedRanges: [range],
        evidenceRefs: [...new Set([...refs, ...(playbackExcerpt ? [playbackExcerpt.evidenceRef] : [])])],
        observations: [{ sourceMs: range.startMs, observation: "接口夹具第一遍" }],
        ...(playbackExcerpt ? { playbackExcerpts: [playbackExcerpt] } : {}),
        reverseAudit: { watchedRanges: [range], evidenceRefs: reverseRefs, reconciled: true,
          ...(mode === "sampled_frames" && supportsCapture ? { mode } : {}),
          observations: [{ sourceMs: range.startMs, observation: "接口夹具第二遍", finding: "no_change" }] } }, researchConclusion: "结构对照" },
      templateElements: [{ elementId: "slot", kind: "video_slot", sourceRange: range, visualRole: "测试窗", visualDescription: "测试画面", layout: "全幅", required: true }],
      substitutions: [{ elementId: "slot", targetType: "asset", assetIds: [assetId], sourceRanges: [{ assetId, ...trialRange }],
        targetRange, adaptation: "测试片", preservedRole: "测试窗" }], relations: [],
      migrationReview: { authorConclusion: "ready", conclusion: "技术夹具字段", preservedElementIds: ["slot"], unresolvedElements: [],
        trialEvidence: { path: trialPath, sha256: trialHash, coveredRange: targetRange } } };
    return { ticket, agentId: creativeAgent, reply: "仅用于接口回归", manuscript: { research, units: [{ sceneId, unitId,
      research: { key: "card" }, primary: { referenceIndex: 0, ...range }, bodyPath, trialPath, template,
      assets: [{ assetId, role: "测试窗", mediaUse: "video_slot", sourceRange: trialRange }] }] } };
  }
  let registeredMode = "original_speed";
  if (!originalOnly) {
    // 旧版只返回图片，哈希仅定位真实输入。若发行提供正式取图，则必须使用服务端的两遍页引用。
    let refs = [imageSample.rows[0], imageSample.rows.at(-1)].map(row => "jpeg-sha256:" + row.jpegSha256);
    let reverseRefs = [refs.at(-1)];
    if (supportsCapture) {
      const context = { ticket, agentId: creativeAgent, sceneId, unitId };
      const first = await sample(card, range, 1, 11, { ...context, pass: "first" });
      const reverse = await sample(card, range, 1, 11, { ...context, pass: "reverse" });
      reverseRefs = reverse.pages.map(page => page.ref);
      refs = [...first.pages.map(page => page.ref), ...reverseRefs];
      assert.equal(new Set(refs).size, refs.length);
      creativeFrameRefs = refs;
      reverseFrameRefs = reverseRefs;
      const missing = await rawCall("post_production_author_return", submission("sampled_frames", refs, [refs[0]]));
      assert.equal(missing.isError, true, "同一页不得代替首遍与独立反查");
      if (excerpt) {
        const wrongRange = { ...excerpt, range: { ...excerpt.range, startMs: excerpt.range.startMs + 1 } };
        const wrong = await rawCall("post_production_author_return", submission("sampled_frames", refs, reverseRefs, wrongRange));
        assert.equal(wrong.isError, true, "局部回执须与声明区间精确一致");
        const shortOnly = await rawCall("post_production_author_return", submission("sampled_frames", [excerpt.evidenceRef], reverseRefs));
        assert.equal(shortOnly.isError, true, "局部播放不能补齐首遍帧页");
      }
      handoff.wrongPassRejected = true;
    }
    const candidate = await rawCall("post_production_author_return", submission("sampled_frames", refs, reverseRefs));
    handoff.sampled = { rejected: candidate.isError === true, response: candidate.content[0].text };
    await save();
    if (handoff.sampled.rejected && supportsCapture) throw new Error("抽帧正式交稿失败：" + handoff.sampled.response);
    if (handoff.sampled.rejected) {
      const before = await coordinate({ action: "read", ticket });
      handoff.afterRejected = before.targetResults;
      assert.ok(before.targetResults.every(item => item.status !== "fulfilled"));
    } else {
      assert.ok(supportsCapture, "仅凭客户端图片哈希已受理，须核验正式页依据");
      registeredMode = "sampled_frames";
    }
  }
  if (registeredMode === "original_speed") await post(submission("original_speed", receipts.slice(0, 2)));
  const result = await coordinate({ action: "reconcile", ticket });
  handoff.registeredMode = registeredMode;
  handoff.registration = result.targetResults;
  await save();
  assert.equal(result.targetResults[0]?.status, "fulfilled", JSON.stringify(result));
  const status = await call("read_skill_execution_report", { project_id: projectId, run_id: runId });
  const draft = status.unitHandoffs.find(item => item.action === "submit_draft" && item.draft.unitId === unitId).draft;
  const next = await coordinate({ action: "resume_director", operationId: "visual-control" });
  await sent(next.ticket, directorAgent);
  const visual = await order(next.ticket, "visual_design", visualAgent, { body: "读取同一固定稿", expected: "取回对照稿",
    scope: { kind: "frames", ...targetRange }, assignmentId: inspection.assignmentId, expectedHandoff: "submit_comparison", draftId: draft.id });
  if (supportsCapture) {
    const firstRead = await coordinate({ action: "read", ticket: visual.ticket, draftId: draft.id, view: "original_only" });
    assert.equal(firstRead.context.inputs.draft.id, draft.id);
    assert.equal(firstRead.context.inputs.draft.template, undefined);
    assert.equal(firstRead.context.inputs.draft.path, undefined);
    const early = await rawCall("coordinate_production", { task, command: { action: "prepare_unit_trial", ticket: visual.ticket,
      agentId: visualAgent, draftId: draft.id, operationId: "unconfirmed", rootStartFrame: 0, work: {} } });
    assert.equal(early.isError, true);
    assert.match(early.content[0].text, /独立核对结论/);
    const refs = registeredMode === "sampled_frames"
      ? (await sample(card, range, 1, 11, { ticket: visual.ticket, agentId: visualAgent, sceneId, unitId, pass: "visual", draftId: draft.id })).pages.map(page => page.ref)
      : [receipts[2]];
    for (const outcome of ["observed", "confirmed"]) {
      await coordinate({ action: "progress", ticket: visual.ticket, agentId: visualAgent, revision,
        operationId: outcome, body: "接口夹具。验证独立观察和接件字段。", refs,
        referenceCheck: { draftId: draft.id, mode: registeredMode, outcome } });
    }
    handoff.visualRefs = refs;
  }
  const received = (await coordinate({ action: "read", ticket: visual.ticket, draftId: draft.id })).context.inputs.draft;
  assert.equal(received.id, draft.id);
  assert.equal(received.sha256, digest(Buffer.from(body)));
  assert.equal(digest(await readFile(received.path)), received.sha256);
  assert.equal(received.template.research.watchEvidence.mode, registeredMode);
  Object.assign(handoff, { visualTicket: visual.ticket, draftId: received.id, bodySha256: received.sha256 });
  if (registeredMode === "sampled_frames") {
    await post({ ticket: visual.ticket, agentId: visualAgent, reply: "接口夹具的退稿回归",
      deliveries: [{ kind: "handoff", data: { action: "return_draft", draftId: draft.id, sourceMs: range.startMs + 500,
        projectFrame: 3, gap: "夹具：缺少中途对象", impact: "夹具：接管信息遗漏" } }] });
    const returned = await coordinate({ action: "reconcile", ticket: visual.ticket });
    assert.equal(returned.targetResults[0]?.status, "returned");
    handoff.returned = returned.targetResults[0];

    const repairDirector = await coordinate({ action: "resume_director", operationId: "repair-creative" });
    await sent(repairDirector.ticket, directorAgent);
    const repair = await order(repairDirector.ticket, "creative_research", creativeAgent, {
      body: "隔离夹具。修订原稿，本轮原片范围和文件版本相同。", expected: "修订原稿",
      assignmentId: creativeOrder.assignmentId, inputRefs: [draft.id], expectedHandoff: "submit_draft",
      draftUnits: [{ sceneId, unitId, ...targetRange, assetIds: [assetId] }], referenceRequirement: "visual"
    });
    const repairedText = body.replace("测试开始。", "测试开始，补记独立中途。");
    await writeFile(bodyPath, repairedText);
    await post({ ...submission("sampled_frames", creativeFrameRefs, reverseFrameRefs), ticket: repair.ticket });
    const repairResult = await coordinate({ action: "reconcile", ticket: repair.ticket });
    assert.equal(repairResult.targetResults[0]?.status, "fulfilled", JSON.stringify(repairResult));
    const repairedId = repairResult.targetResults[0].ids[0];
    assert.notEqual(repairedId, draft.id);
    const repairVisualDirector = await coordinate({ action: "resume_director", operationId: "repair-visual" });
    await sent(repairVisualDirector.ticket, directorAgent);
    const repairedVisual = await order(repairVisualDirector.ticket, "visual_design", visualAgent, {
      body: "重新核对修订冻结稿", expected: "本人复核新稿", scope: { kind: "frames", ...targetRange },
      assignmentId: inspection.assignmentId, expectedHandoff: "submit_comparison", draftId: repairedId
    });
    for (const outcome of ["observed", "confirmed"]) await coordinate({
      action: "progress", ticket: repairedVisual.ticket, agentId: visualAgent, revision, operationId: outcome,
      body: "接口夹具。原作者复用已看原段，重新核对修订稿。", refs: handoff.visualRefs,
      referenceCheck: { draftId: repairedId, mode: "sampled_frames", outcome }
    });
    const repairedRead = (await coordinate({ action: "read", ticket: repairedVisual.ticket, draftId: repairedId })).context.inputs.draft;
    assert.equal(repairedRead.sha256, digest(Buffer.from(repairedText)));
    handoff.repaired = { ticket: repair.ticket, draftId: repairedId, visualTicket: repairedVisual.ticket, sha256: repairedRead.sha256 };
  }
  return registeredMode;
}

let browser;
try {
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(options.pluginRoot, "scripts/mcp-launcher.mjs")],
    cwd: options.repoRoot, stderr: "pipe", env: { ...process.env, VIDEOFLOWCUT_REPO_ROOT: options.repoRoot,
      VIDEOCUT_WORKSPACE: options.workspaceRoot, VIDEOFLOWCUT_PORT: String(options.port), COMFYUI_BRIDGE_URL: options.bridgeUrl } });
  transport.stderr?.resume();
  await client.connect(transport);
  const catalog = await client.listTools();
  const supportsCapture = Boolean(catalog.tools.find(tool => tool.name === "inspect_motion_reference_frames")?.inputSchema.properties?.capture);
  for (const name of ["read_runtime_release", "read_creative_case", "inspect_motion_reference_frames", "coordinate_production", "post_production_author_return"]) {
    assert.ok(catalog.tools.some(tool => tool.name === name), name);
  }
  const current = await call("read_runtime_release");
  assert.equal(current.aligned, true);
  assert.equal(current.mcpReleaseId, instance.releaseId);
  assert.ok(current.runtime.workers.media && current.runtime.workers.render);
  report.releaseId = current.mcpReleaseId;
  report.toolCount = catalog.tools.length;
  const cards = [];
  for (const [id, startMs, endMs, coarseCount, firstFrame, lastFrame] of [
    ["130-c01", 0, 10500, 11, 0, 314], ["134-c02", 18600, 28400, 10, 446, 681]
  ]) {
    const range = { startMs, endMs };
    const card = await call("read_creative_case", { id, range, include_storyboard: false });
    cards.push(card);
    const coarse = await sample(card, range, 1, coarseCount);
    const all = await sample(card, range, undefined, lastFrame - firstFrame + 1);
    assert.deepEqual([all.rows[0].source_frame, all.rows.at(-1).source_frame], [firstFrame, lastFrame]);
    const byFrame = new Map(all.rows.map(row => [row.source_frame, row.jpegSha256]));
    for (const row of coarse.rows) assert.equal(row.jpegSha256, byFrame.get(row.source_frame));
  }
  const detail = await sample(cards[0], { startMs: 1901, endMs: 2799 }, 7.5, 7);
  assert.deepEqual(detail.rows.map(row => row.source_frame), [57, 61, 65, 69, 73, 77, 81]);
  const firstCardNative = report.cases[1];
  for (const row of detail.rows) assert.equal(row.jpegSha256, firstCardNative.rows[row.source_frame].jpegSha256);
  const state = JSON.parse(await readFile(join(options.workspaceRoot, ".videoflowcut-runtime", "runtime-" + options.port + ".json"), "utf8"));
  browser = await puppeteer.launch({ executablePath: state.browserExecutable, headless: true, pipe: true, args: ["--autoplay-policy=no-user-gesture-required"] });
  report.hasCaptureInput = supportsCapture;
  const registeredMode = await testHandoff(cards[0], report.cases[1], supportsCapture ? [] : await play(browser, cards[0], 2), supportsCapture);
  if (registeredMode === "sampled_frames") {
    assert.equal(report.playbacks.length, 0);
    const candidates = await call("search_creative_cases", { limit: 20 });
    const shortlist = [];
    for (const candidate of candidates.cards) {
      const card = await call("read_creative_case", { id: candidate.id, source_sha256: candidates.source_sha256, include_storyboard: false });
      const { startMs, endMs } = card.range;
      try {
        shortlist.push(await sample(card, card.range, 1, Math.ceil((endMs - startMs) / 1000)));
      } catch (error) {
        // 目录时长可能含超出视频流的尾部，保留实际缺口并改看下一候选。
        if (!String(error.message).includes("MOTION_REFERENCE_VIDEO_COVERAGE_MISSING")) throw error;
        (report.unavailableCandidates ??= []).push({ id: card.id, range: card.range, message: error.message });
      }
      if (shortlist.length === 10) break;
    }
    assert.equal(shortlist.length, 10);
    report.shortlist = shortlist.map(({ id, range, wallMs, jpegBytes, pages, rows }) =>
      ({ id, range, wallMs, jpegBytes, requests: pages.length, frames: rows.length }));
    assert.equal(report.playbacks.length, 0, "候选粗看无需整段播放");
    const excerpt = await call("read_creative_case", { id: cards[0].id, source_sha256: cards[0].source_sha256,
      range: { startMs: 4800, endMs: 5800 }, include_storyboard: false });
    const [evidenceRef] = await play(browser, excerpt, 1);
    await testHandoff(cards[0], report.cases[1], [], supportsCapture, false,
      { range: excerpt.range, evidenceRef, observation: "隔离夹具浏览器短播" });
    await testHandoff(cards[0], report.cases[1], await play(browser, cards[0], 3), supportsCapture, true);
    const motion = await call("read_motion_mechanism", { id: "001-m03", include_storyboard: false });
    await play(browser, motion, 1);
    report.outcome = "technical_round_trip_passed";
  } else {
    report.outcome = "sampled_formal_return_rejected";
    process.exitCode = 1;
  }
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
  console.error(report.error);
  process.exitCode = 2;
} finally {
  await save();
  console.log(JSON.stringify({ report: join(artifacts, "result.json"), outcome: report.outcome, error: report.error }));
  await browser?.close();
  await client.close();
  if (!instance.reused) await runCandidateRuntime("stop", args);
}
