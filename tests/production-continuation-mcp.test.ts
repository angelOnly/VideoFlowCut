import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createApplication } from "@videocut/application";
import { probeMedia } from "@videocut/speech";
import { readProductionTicket } from "../scripts/production-host.mjs";
import { createServer as createVideoServer } from "../apps/server/src/app.js";

test("正式 MCP 能启用当前回合续办并按 Run 登记等待任务", async () => {
  const root = await mkdtemp(join(tmpdir(), "vfc-continuation-mcp-"));
  const app = createApplication(root);
  const candidate = process.env.VFC_CONTINUATION_CANDIDATE;
  const releaseId = candidate ? (JSON.parse(await readFile(join(candidate, "manifest.json"), "utf8")) as { releaseId: string }).releaseId : undefined;
  const runtime = createServer((_, response) => response.end(JSON.stringify({ status: "ready", runtimeId: "isolated",
    releaseId: releaseId ?? process.env.VIDEOFLOWCUT_RELEASE_ID ?? "manual", workers: { media: true, render: true } })));
  await new Promise<void>(done => runtime.listen(0, "127.0.0.1", done));
  const address = runtime.address();
  assert.ok(address && typeof address !== "string");
  const origin = process.env.VFC_CONTINUATION_ORIGIN ?? `http://127.0.0.1:${address.port}`;
  const transport = new StdioClientTransport({ command: process.execPath,
    args: candidate ? [join(candidate, "mcp.cjs")] : ["--import", "tsx", resolve("apps/server/src/mcp.ts")], cwd: resolve("."), stderr: "pipe",
    env: { ...process.env, VIDEOCUT_WORKSPACE: root, VIDEOFLOWCUT_RUNTIME_ORIGIN: origin,
      WEB_ORIGIN: origin, COMFYUI_BRIDGE_URL: "http://127.0.0.1:19187",
      ...(candidate ? { VIDEOFLOWCUT_REPO_ROOT: resolve("."), VIDEOFLOWCUT_RUNTIME_DIST: candidate,
        VIDEOFLOWCUT_RELEASE_ID: releaseId!, NODE_PATH: resolve("node_modules") } : {}) } });
  const client = new Client({ name: "isolated-test", version: "1" });
  try {
    const project = app.createProject({ name: "隔离 MCP", profile: "visual_explainer" });
    const projectId = project.snapshot.project.id;
    const run = await app.startProductionRun({ projectId, baseRevision: project.revision.number, intent: "full_creation",
      completionScope: { kind: "project" }, operationId: "mcp-test", loadedSkills: ["production-coordinator"] });
    const job = app.repository.createJob({ projectId, kind: "motion_reference_analysis", payload: {}, idempotencyKey: "reference" });
    await client.connect(transport);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      assert.notEqual(result.isError, true, JSON.stringify(result.content));
      return JSON.parse((result.content as Array<{ type: string; text: string }>).find(item => item.type === "text")!.text);
    };
    const tools = (await client.listTools()).tools.map(item => item.name);
    assert.ok(tools.includes("enable_production_continuation"));
    assert.ok(tools.includes("reconcile_media_job"));
    const release = await call("read_runtime_release", {});
    assert.equal(release.aligned, true);
    assert.deepEqual(release.runtime.workers, { media: true, render: true });
    const enabled = await call("enable_production_continuation", { project_id: projectId, run_id: run.id });
    assert.equal(enabled.runtimeOrigin, origin);
    assert.equal(enabled.status, "awaiting_trusted_hook");
    await call("update_production_run", { project_id: projectId, run_id: run.id, expected_audit_version: run.auditVersion,
      operation_id: "watch", action: "watch_job", job_id: job.id, job_scope: { kind: "project" }, required: true, next_action: "接回结果" });
    const status = await call("read_production_status", { project_id: projectId, run_id: run.id });
    assert.ok(status.progress.waiting.some((entry: { jobId: string }) => entry.jobId === job.id));
    const viewUrl = `/api/projects/${projectId}/production-status?runId=${run.id}&view=continuation`;
    const jobOnly = await createVideoServer({ workspaceRoot: root });
    try {
      const response = await jobOnly.app.inject(viewUrl);
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.json().hostWait, "jobs");
    } finally {
      await jobOnly.app.close();
      jobOnly.application.repository.close();
    }

    const task = { workspace: root, projectId, runId: run.id, authorInput: "按原票接回隔离回件" };
    const coordinate = (command: Record<string, unknown>) => call("coordinate_production", { task, command });
    const opened = await coordinate({ action: "open" });
    assert.equal(opened.continuation.eventDirectory, enabled.eventDirectory);
    const [director] = opened.dispatches;
    await mkdir(enabled.eventDirectory, { recursive: true });
    if (!candidate) {
      const identity = { session_id: "fixture-chat", thread_id: "director-r155", turn_id: "fixture-director-turn" };
      const delivery = await readProductionTicket({ ...task, runtimeOrigin: origin }, director.ticket, { "x-codex-turn-metadata": identity });
      assert.equal(delivery.isError, undefined, JSON.stringify(delivery.content));
      const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
      const directory = digest([identity.session_id, identity.thread_id, identity.turn_id]);
      const evidence = await readFile(join(enabled.eventDirectory, "deliveries", directory, digest(director.ticket) + ".json"), "utf8");
      const read = JSON.parse(evidence);
      assert.equal(read.ticket, director.ticket);
      assert.equal(read.childId, identity.thread_id);
      assert.equal(read.sessionId, identity.session_id);
      assert.equal(read.turnId, identity.turn_id);
      assert.ok(Number.isFinite(Date.parse(read.readAt)));
    }
    const hookEvent = { projectId, runId: run.id, agentId: "/root/director-r155", agentUuid: "director-r155",
      ticket: director.ticket, observedAt: new Date().toISOString() };
    for (const key of ["a".repeat(64), "b".repeat(64)])
      await writeFile(join(enabled.eventDirectory, `${key}.json`), JSON.stringify({ ...hookEvent, nativeEventKey: key }));
    const http = await createVideoServer({ workspaceRoot: root });
    try {
      const first = await http.app.inject(viewUrl);
      assert.equal(first.statusCode, 200, first.body);
      assert.equal(first.json().host, null);
      assert.ok(first.json().pending.some((item: { ticket?: string }) => item.ticket === director.ticket));
      assert.equal(first.json().receipts.length, 0);
      assert.ok(await readFile(join(enabled.eventDirectory, `${"a".repeat(64)}.json`), "utf8"), "只读接口不能消费作者事件");
      const other = app.createProject({ name: "另一个隔离项目", profile: "visual_explainer" });
      const foreign = await http.app.inject(viewUrl.replace(projectId, other.snapshot.project.id));
      assert.notEqual(foreign.statusCode, 200, foreign.body);
      app.updateJob(job.id, { status: "failed", error: "隔离用例" });
      const ready = (await http.app.inject(viewUrl)).json();
      assert.ok(ready.pending.some((item: { jobId?: string }) => item.jobId === job.id), "没有作者回调时也能识别原 Run 的终态 Job");
    } finally {
      await http.app.close();
      http.application.repository.close();
    }
    assert.equal((await coordinate({ action: "next" })).pendingCompletionNotifications.length, 0, "原票等待补登实际送达");
    await coordinate({ action: "sent", ticket: director.ticket, agentId: "director-r155" });
    const queue = await coordinate({ action: "next" });
    assert.deepEqual(queue.continuation, { ...enabled, fullQueue: true }, "原 Run 的第一次完整读取自动申请绑定并留下查票标记");
    const cursorRead = await coordinate({ action: "next", after: queue.cursor });
    assert.equal(cursorRead.continuation, undefined, "有游标的定期读取无需重复申请");
    assert.equal(queue.pendingCompletionNotifications.length, 1);
    const [completion] = queue.pendingCompletionNotifications;
    assert.equal(completion.ticket, director.ticket);
    assert.equal(completion.finalMessageReceived, false);
    assert.equal(completion.hasAuthorReturn, false);

    const draft = { responsibility: "creative_research", inputRevision: project.revision.number, scope: { kind: "project" },
      body: "研究一个可迁移的原片候选", expected: "交回已观察范围和结论" };
    const postOrder = (ticket: string, data: Record<string, unknown>) => call("post_production_author_return", {
      ticket, agentId: "director-r155", reply: "已签本轮研究", deliveries: [{ kind: "director_order", data }] });
    await postOrder(director.ticket, draft);
    const research = await coordinate({ action: "issue", sourceTicket: director.ticket, deliveryIndex: 0 });
    await coordinate({ action: "sent", ticket: research.ticket, agentId: "creative-r155" });

    const card = await call("read_creative_case", { id: "002-c01", include_storyboard: false });
    const range = { startMs: 101, endMs: 2101 };
    const blocked = await coordinate({ action: "progress", ticket: research.ticket, agentId: "creative-r155", operationId: "blocked",
      revision: project.revision.number, body: "已完成原片观察，等待动作素材", refs: ["实际观察及试演编号"], needsDecision: true,
      researchOutcome: { status: "blocked", referenceId: card.id, sourceSha256: card.source_sha256, range } });
    await coordinate({ action: "agent_completed", ticket: research.ticket, agentId: "creative-r155", eventId: "research-completed" });
    const waiting = await coordinate({ action: "next" });
    assert.equal(waiting.outstanding.find((entry: { ticket: string }) => entry.ticket === research.ticket).authorWork.status, "paused");
    const resumed = await coordinate({ action: "resume_director", operationId: "same-research" });
    await coordinate({ action: "sent", ticket: resumed.ticket, agentId: "director-r155" });
    await postOrder(resumed.ticket, { ...draft, assignmentId: research.assignmentId, resumeResearchFrom: blocked.progressId });
    const duplicate = await client.callTool({ name: "coordinate_production", arguments: { task,
      command: { action: "issue", sourceTicket: resumed.ticket, deliveryIndex: 0 } } });
    assert.ok(duplicate.isError && JSON.stringify(duplicate.content).includes(research.ticket));

    const mediaInput = { project_id: projectId, source: { kind: "reference", id: card.id, source_sha256: card.source_sha256 },
      range, mode: "audiovisual" };
    const media = await call("prepare_creative_media_input", mediaInput);
    assert.deepEqual(media.range, mediaInput.range);
    assert.deepEqual(media.mapping.derivedRangeMs, { startMs: 0, endMs: 2000 });
    assert.equal(media.mapping.audioClock, "shared_source_pts");
    assert.equal(media.authorInputStatus, "unconfirmed");
    const metadata = await probeMedia(media.filePath);
    assert.ok(metadata.hasAudio && metadata.videoCodec && metadata.durationMs >= 2000);
    assert.equal((await call("prepare_creative_media_input", mediaInput)).fileHash, media.fileHash);
    const audio = await client.callTool({ name: "prepare_creative_media_input", arguments: { ...mediaInput, mode: "audio" } });
    const pcm = (audio.content as Array<{ type: string; data?: string }>).find(block => block.type === "audio");
    assert.equal(Buffer.from(pcm!.data!, "base64").subarray(0, 4).toString(), "RIFF");
    const assisted = await call("prepare_creative_media_input", { ...mediaInput, auxiliary_questions: ["声音与动作落点在哪里？"] });
    assert.equal(assisted.auxiliaryAnalysis.channel, "backend_model");
    const observedJob = await call("track_job", { job_id: assisted.auxiliaryAnalysis.id });
    assert.equal(observedJob.kind, "motion_reference_analysis");
    assert.equal(observedJob.source_sha256, media.fileHash);
  } finally {
    await client.close();
    app.repository.close();
    runtime.closeAllConnections();
    await new Promise<void>(done => runtime.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
});
