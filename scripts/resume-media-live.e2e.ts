import assert from "node:assert/strict";
import { readFile, writeFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createApplication } from "@videocut/application";
import { ComfyUIBridgeClient } from "@videocut/bridge";
import { readRuntimeConfig } from "@videocut/project-overview";
import { createMediaJobProcessor, runOneJob } from "../apps/job-worker/src/index.js";
import { resolveValidationRun } from "../plugins/videoflowcut/scripts/validation-paths.mjs";

assert.ok(process.argv[2], "请提供本次 ASR 验收生成的 evidence/report.json");
const reportPath = await realpath(resolve(process.argv[2]));
const run = await resolveValidationRun(dirname(dirname(reportPath)));
assert.equal(reportPath, join(run, "evidence", "report.json"), "只恢复本轮隔离验收报告的任务");
const prior = JSON.parse(await readFile(reportPath, "utf8"));
const app = createApplication(join(run, "workspace"));
try {
  const bridge = new ComfyUIBridgeClient(readRuntimeConfig().bridge.apiBaseUrl);
  let postCount = 0; const submit = bridge.createRunWithWorkflow.bind(bridge);
  bridge.createRunWithWorkflow = async (...args) => { postCount++; return submit(...args); };
  const before = app.readProject(prior.job.projectId).revision.number;
  const retry = app.intelligence.retry(prior.job.projectId, prior.job.id);
  await runOneJob(app, createMediaJobProcessor(app, bridge));
  const job = app.trackJob(retry.id), observations = app.intelligence.inspect(job.projectId, prior.job.payload.input);
  await writeFile(join(dirname(reportPath), "resume-report.json"), JSON.stringify({ job, observations, postCount, note: "仅重读已有 HTTP run 和原文，未重复推理提交；保留原始失败证据" }, null, 2));
  assert.equal(job.status, "succeeded", job.error); assert.equal(postCount, 0);
  assert.equal(app.readProject(job.projectId).revision.number, before);
  assert.ok(observations.observations.some((observation) => observation.speechEvidence && observation.facts.some((fact) => fact.modality === "speech" && fact.precision === "provider_timed")));
  console.log(`恢复通过，POST 数=${postCount}；${join(dirname(reportPath), "resume-report.json")}`);
} finally { app.repository.close(); }
