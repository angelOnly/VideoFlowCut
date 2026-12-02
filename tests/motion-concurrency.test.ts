import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { runProcess } from "@videocut/speech";
import { readRuntimeConfig } from "@videocut/project-overview";
import { renderManagedMotion, verifyMotionPreviewFrames } from "../apps/render-worker/src/motion-renderer.js";
import { MotionDiagnostics } from "../apps/render-worker/src/motion-diagnostics.js";
import { hashMotionFile, prepareMotionVideos } from "../apps/render-worker/src/motion-video.js";
import { motionWorkForCue, type ProjectSnapshot } from "@videocut/contracts";
import { readMotionDefinition } from "../packages/edit-application/src/motion-definition.js";
import { prepareMotionFonts } from "../packages/motion-work/src/fonts.js";
import { prepareMotionImages } from "../apps/render-worker/src/motion-images.js";
import { motionFixture } from "./fixtures/managed-motion.js";
import { frameHtml, sizeMotionFixture } from "./fixtures/hyperframes.js";

async function decodedFrames(path: string, root: string, name: string, width: number, height: number) {
  const raw = join(root, `${name}.rgba`);
  await runProcess("ffmpeg", ["-y", "-v", "error", "-i", path, "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "rgba", raw]);
  const bytes = await readFile(raw), stride = width * height * 4;
  assert.equal(bytes.length % stride, 0);
  return Array.from({ length: bytes.length / stride }, (_, frame) => bytes.subarray(frame * stride, (frame + 1) * stride));
}

test("运行配置默认两路，部署可明确选择单路或四路", () => {
  const defaultMotion = readRuntimeConfig({ environment: {} }).motion;
  assert.equal(defaultMotion.renderConcurrency, 2);
  assert.equal(defaultMotion.renderConcurrencySource, "default");
  for (const value of ["1", "2", "4"]) {
    const configured = readRuntimeConfig({ environment: { VIDEOFLOWCUT_MOTION_RENDER_CONCURRENCY: value } }).motion;
    assert.equal(configured.renderConcurrency, Number(value));
    assert.equal(configured.renderConcurrencySource, "environment");
  }
  assert.throws(() => readRuntimeConfig({ environment: { VIDEOFLOWCUT_MOTION_RENDER_CONCURRENCY: "3" } }), /必须为 1、2 或 4/u);
});

test("1/2/4 路共享唯一视频 Provider，局部根时钟、透明像素、接点与完整事件一致", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "vfc-motion-concurrency-"));
  let provider: Awaited<ReturnType<typeof prepareMotionVideos>> | undefined;
  try {
    const path = join(root, "source.mp4");
    await runProcess("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x64:r=30:d=1", "-c:v", "libx264", path]);
    const binding = { assetId: "source", sourceStartMs: 0, sourceEndMs: 534, startFrame: 0, endFrame: 16 };
    const source = frameHtml('<img id="footage" data-vfc-video-slot="footage" style="position:absolute;left:0;top:0;width:64px;height:64px;opacity:.7"><div id="a" style="position:absolute;top:12px;width:12px;height:16px;background:#ffba25;opacity:.5"></div>', "document.querySelector('#a').style.left=(f*3)+'px';", "window.getVfcMotionEvents=()=>[{id:'crossing',meaning:'全作品根时钟事件',startFrame:7,endFrame:14}];");
    const work = sizeMotionFixture({ ...motionFixture, source, width: 64, height: 64, durationInFrames: 16, videoBindings: { footage: binding } });
    provider = await prepareMotionVideos(root, join(root, "decode"), work, [{ ...binding, slot: "footage", managedPath: "source.mp4", hash: await hashMotionFile(path) }]);
    let expected: string[] | undefined;
    for (const concurrency of [1, 2, 4] as const) {
      const directory = join(root, `render-${concurrency}`);
      const diagnostics = new MotionDiagnostics({});
      const result = await renderManagedMotion(work, directory, {}, provider, undefined, [], diagnostics, { startFrame: 3, endFrame: 16 }, undefined, { concurrency });
      const frames = await decodedFrames(result.output.path, root, `decoded-${concurrency}`, 64, 64);
      const hashes = frames.map(frame => createHash("sha256").update(frame).digest("hex"));
      assert.deepEqual(hashes, result.frameHashes, "拼接媒体逐帧等于实际截图，接点不丢不重");
      if (expected) assert.deepEqual(hashes, expected); else expected = hashes;
      assert.equal(hashes.length, 13);
      assert.equal(result.events?.length, 1, "事件表不得按分路重复追加");
      assert.equal(result.events?.[0]?.startFrame, 7);
      assert.equal(result.metrics?.concurrency, concurrency);
      assert.equal(result.metrics?.requestedConcurrency, concurrency);
      assert.equal(result.metrics?.concurrencySource, "job_override");
      assert.ok((result.metrics?.workerCpuMicros ?? 0) > 0);
      assert.equal(diagnostics.summary().completedFrames, 13);
      await verifyMotionPreviewFrames(result.previewPath, 13, 30);
      assert.equal((await readdir(directory)).some(name => name.startsWith(".motion-lanes-")), false);
      assert.ok((await provider.getFrame("footage", 5)).length > 0, "分路不能关闭共享 Provider");
    }
  } finally { await provider?.close(); await rm(root, { recursive: true, force: true }); }
});

test("非整秒 opaque 分路拼接保持帧序与尾帧，失败取消其他分路且不留下正式输出", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "vfc-motion-opaque-concurrency-"));
  try {
    const source = frameHtml('<div id="a" style="position:absolute;inset:0"></div>', "document.querySelector('#a').style.background='rgb('+(f*12)+',40,80)';");
    const work = sizeMotionFixture({ ...motionFixture, source, compositing: "opaque" as const, width: 64, height: 64, durationInFrames: 17 });
    const result = await renderManagedMotion(work, join(root, "opaque"), {}, undefined, undefined, [], undefined, undefined, undefined, { concurrency: 4 });
    const frames = await decodedFrames(result.output.path, root, "opaque-decoded", 64, 64);
    assert.equal(frames.length, 17);
    for (let frame = 0; frame < frames.length; frame++) assert.ok(Math.abs(frames[frame]![0]! - frame * 12) <= 4, `第 ${frame} 帧不得被接点重复或跳过`);
    const failure = join(root, "failure"), diagnostics = new MotionDiagnostics({});
    await assert.rejects(renderManagedMotion({ ...work, source: work.source.replace("document.querySelector('#a').style.background=", "document.querySelector('#a').style.opacity=f===12?'0.5':'1';document.querySelector('#a').style.background=") }, failure, {}, undefined, undefined, [], diagnostics, undefined, undefined, { concurrency: 4 }), /MOTION_OPACITY_MISMATCH: 第 12 帧/u);
    const names = await readdir(failure);
    assert.equal(names.includes("output.mp4"), false);
    assert.equal(names.some(name => name.startsWith(".motion-lanes-")), false);
    const lanes = diagnostics.summary().lanes as Record<string, unknown>[];
    assert.equal(lanes.length, 4);
    assert.ok(lanes.every(lane => lane.terminationRequestedBy), "所有已启动分路都完成退出处理");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("接点复算拒绝把首次访问帧当作动画起点的副作用，不静默退回单路", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "vfc-motion-stateful-lanes-"));
  try {
    const source = frameHtml('<div id="a" style="position:absolute;inset:0"></div>', "if(f>0&&origin===undefined)origin=f;document.querySelector('#a').style.background='rgb('+((origin??1)*15)+',40,80)';", "let origin;");
    const work = sizeMotionFixture({ ...motionFixture, source, width: 64, height: 64, durationInFrames: 17 });
    await renderManagedMotion(work, join(root, "single"), {}, undefined, undefined, [], undefined, undefined, undefined, { concurrency: 1 });
    const directory = join(root, "parallel");
    await assert.rejects(renderManagedMotion(work, directory, {}, undefined, undefined, [], undefined, undefined, undefined, { concurrency: 4 }), /MOTION_NONDETERMINISTIC/u);
    const report = JSON.parse(await readFile(join(directory, "diagnostics", "report.json"), "utf8"));
    assert.equal(report.status, "failed");
    assert.ok(report.differences.some((difference: { frame: number }) => difference.frame === 4));
    await readFile(join(directory, "diagnostics", report.differences[0].paths.diff));
    await assert.rejects(readFile(join(directory, "output.mkv")));
  } finally { await rm(root, { recursive: true, force: true }); }
});

// 输入是固定 Revision 的只读快照和目标 Cue；仅复制该作品实际绑定的媒体。
const benchmarkInput = process.env.VIDEOCUT_MOTION_BENCHMARK_INPUT;
test("真实作品完整根范围 1/2/4 路基准", { skip: !benchmarkInput, timeout: 3_600_000 }, async () => {
  const { snapshot, revision, cueId, outputRoot, repetitions = 1, concurrencies = [1, 2, 4] } = JSON.parse(await readFile(benchmarkInput!, "utf8")) as {
    snapshot: ProjectSnapshot; revision: number; cueId: string; outputRoot: string; repetitions?: number; concurrencies?: Array<1 | 2 | 4>;
  };
  assert.ok(Number.isSafeInteger(revision) && revision > 0);
  assert.ok(Number.isSafeInteger(repetitions) && repetitions > 0);
  assert.ok(concurrencies.length > 0 && new Set(concurrencies).size === concurrencies.length && concurrencies.every(value => [1, 2, 4].includes(value)));
  const cue = snapshot.effectCues.find(entry => entry.id === cueId);
  const fixedWork = cue && motionWorkForCue(snapshot, cue);
  assert.ok(fixedWork);
  const sourceRoot = snapshot.project.rootPath;
  const definition = readMotionDefinition(sourceRoot, fixedWork);
  const { work, boundImages, boundVideos, boundFonts, sourceDisplay } = definition;
  await mkdir(outputRoot, { recursive: true });
  const directory = await mkdtemp(join(resolve(outputRoot), "motion-benchmark-"));
  const inputs = join(directory, "inputs");
  for (const binding of new Map([...boundImages, ...boundVideos].map(item => [item.managedPath, item])).values()) {
    const path = join(inputs, binding.managedPath);
    await mkdir(dirname(path), { recursive: true });
    await copyFile(join(sourceRoot, binding.managedPath), path);
    assert.equal(await hashMotionFile(path), binding.hash);
  }
  const attempts: Array<Record<string, unknown>> = [];
  const failures: unknown[] = [];
  let expected: string[] | undefined;
  console.log(`真实作品基准证据目录：${directory}`);
  for (let iteration = 0; iteration < repetitions; iteration++) {
    for (const concurrency of concurrencies) {
      const output = join(directory, `run-${iteration + 1}-${concurrency}`);
      const diagnostics = new MotionDiagnostics({ revision, cueId, workId: fixedWork.id, definitionHash: fixedWork.definitionHash, concurrency });
      const started = performance.now(), startedCpu = process.cpuUsage();
      let peakWorkerRssBytes = process.memoryUsage().rss;
      const sampler = setInterval(() => { peakWorkerRssBytes = Math.max(peakWorkerRssBytes, process.memoryUsage().rss); }, 250);
      try {
        diagnostics.stage("font_preparation");
        const fonts = prepareMotionFonts(work, boundFonts);
        diagnostics.stage("image_preparation");
        const images = Object.fromEntries(await Promise.all(boundImages.map(async item => [item.slot, await readFile(join(inputs, item.managedPath))])));
        const { imageData } = await prepareMotionImages(images, join(output, "resources"));
        diagnostics.stage("video_preparation");
        const provider = await prepareMotionVideos(inputs, output, work, boundVideos, undefined, undefined, join(inputs, ".cache", `run-${iteration + 1}-${concurrency}`));
        let result: Awaited<ReturnType<typeof renderManagedMotion>>;
        try {
          result = await renderManagedMotion(work, output, imageData, provider, undefined, fonts, diagnostics, undefined, sourceDisplay, { concurrency });
          await provider.verifySources();
          await verifyMotionPreviewFrames(result.previewPath, work.durationInFrames, work.fps);
        } finally { await provider.close(); }
        assert.equal(result.frameHashes.length, work.durationInFrames);
        assert.equal(result.determinism?.status, "exact");
        if (expected) assert.deepEqual(result.frameHashes, expected);
        else expected = result.frameHashes;
        diagnostics.stage("completed");
        attempts.push({ iteration, concurrency, status: "succeeded", wallMs: performance.now() - started, diagnostics: diagnostics.summary(),
          metrics: result.metrics, frameHashes: result.frameHashes, determinism: result.determinism });
      } catch (error) {
        failures.push(error);
        attempts.push({ iteration, concurrency, status: "failed", wallMs: performance.now() - started, diagnostics: diagnostics.summary(), error: String(error) });
      } finally {
        clearInterval(sampler);
        attempts.at(-1)!.processUsage = { peakWorkerRssBytes: Math.max(peakWorkerRssBytes, process.memoryUsage().rss), cpuMicros: process.cpuUsage(startedCpu) };
      }
      const failureRates = concurrencies.map(lanes => {
        const runs = attempts.filter(attempt => attempt.concurrency === lanes);
        return { concurrency: lanes, completed: runs.length, failed: runs.filter(attempt => attempt.status === "failed").length };
      });
      await writeFile(join(directory, "benchmark.json"), JSON.stringify({ revision, cueId, workId: fixedWork.id,
        definitionHash: fixedWork.definitionHash, width: work.width, height: work.height, frameCount: work.durationInFrames, fps: work.fps, attempts, failureRates }, null, 2));
    }
  }
  if (failures.length) throw new AggregateError(failures, `真实作品基准存在失败，详见 ${directory}`);
});
