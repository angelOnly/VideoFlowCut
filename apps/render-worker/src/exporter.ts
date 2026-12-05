import { motionMediaForCue, motionWorkForCue } from "@videocut/contracts";
import { createValidationContext, probeWithContext, type ValidationContext } from "./render-validation-context.js";
import { captureRenderEnvironmentIdentity } from "../../../packages/media-intelligence/src/render-environment.js";
import { compositeTimeline } from "./ffmpeg-compositor.js";
import { buildRenderPlan } from "../../../packages/edit-domain/src/render-plan.js";
import { MotionFrameCache } from "../../../packages/media-intelligence/src/motion-frames.js";
import { checkFrozenExplainerSourceDisplay } from "../../../packages/edit-application/src/source-display-checks.js";
import { inspectFinalAudio } from "../../../packages/media-intelligence/src/acoustics.js";
import { hashMediaFile } from "../../../packages/edit-application/src/media-intelligence.js";
import "../../../plugins/videoflowcut/scripts/background-processes.mjs";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, type ReadStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { bundle } from "@remotion/bundler";
import { openBrowser, renderFrames, renderMedia, renderStill, selectComposition } from "@remotion/renderer";
import { resolveRenderBrowser } from "../../../packages/remotion-runtime/src/browser.js";
export { resolveRenderBrowser } from "../../../packages/remotion-runtime/src/browser.js";
import { withRenderNavigationRecovery } from "./navigation-recovery.js";
import type { EditingApplication } from "@videocut/application";
import { EFFECT_TYPES, inspectEffectContentContract, type SourceManifest, type ExportArtifact, type ExportPurpose, type ExportTechnicalValidation, type JobRecord, type ProjectSnapshot, type RenderPreflight, type RenderPreflightCheck } from "@videocut/contracts";
import { createId, DomainError, resolveCompositionReachability } from "@videocut/domain";
import { readRuntimeConfig } from "@videocut/project-overview";
import { evaluateQualityWithBrowser, exportBlockingIssues } from "@videocut/quality";
import { probeMedia, runProcess, validateOutputFrameRate } from "@videocut/speech";
import { readMotionFontFile } from "../../../packages/motion-work/src/fonts.js";

const contentTypeByExtension: Record<string, string> = {
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp"
};

/**
 * Render Worker 由 Remotion 的独立 Webpack 进程打包，不会读取根 tsconfig 的 paths。
 * 显式复用工作区 Contracts 源码，确保正式 Render、Web Player 与 TypeScript 类型看到同一份内容合同。
 */
/**
 * 开发态的 Remotion webpack 直接读取源码；插件发行版则读取构建时生成的
 * render-entry.cjs，不能让安装缓存重新跳回 apps/ 或 packages/ 源目录。
 */
const moduleDirectory = typeof __dirname === "string"
  ? __dirname
  : readRuntimeConfig().runtime.renderSourceRoot ?? join(process.cwd(), "apps", "render-worker", "src");

/**
 * 发行 Runtime 的 Remotion webpack 从插件缓存启动，默认只会向缓存目录寻找包。
 * 启动器显式传入宿主仓库 node_modules，避免二次打包时把 zod 等运行依赖误判为缺失。
 */
function remotionResolveModules(existingModules: string[] | undefined): string[] | undefined {
  const runtimeNodeModules = readRuntimeConfig().runtime.nodeModules;
  if (!runtimeNodeModules) return existingModules;
  return [...new Set([runtimeNodeModules, ...(existingModules ?? [])])];
}

/**
 * 只有开发态的 TSX 入口需要让 Remotion webpack 回到 Contracts 源码。插件发行的
 * render-entry.cjs 已把本地 Contracts 打进入口；若仍设 source alias，安装缓存会
 * 错误依赖仓库的 packages/ 源目录。
 */
function remotionBundleAliasFor(entryPoint: string): Record<string, string> {
  const runtimeConfig = readRuntimeConfig();
  if (runtimeConfig.runtime.distributionDirectory || /\.cjs$/iu.test(entryPoint)) return {};
  return {
    "@videocut/contracts": runtimeConfig.runtime.remotionContractsEntry
      ?? join(moduleDirectory, "../../../packages/contracts/src/index.ts")
  };
}

function assertPathWithin(root: string, candidate: string): void {
  const relativePath = relative(root, candidate);
  if (relativePath.startsWith("..") || isAbsolute(relativePath)) {
    throw new DomainError("渲染媒体路径超出项目目录", "UNSAFE_MEDIA_PATH");
  }
}

function parseRange(range: string | undefined, size: number): { start: number; end: number } | undefined {
  if (!range) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/u.exec(range);
  if (!match) return undefined;
  const [, startText, endText] = match;
  if (!startText && !endText) return undefined;
  if (!startText) {
    const suffixLength = Math.min(size, Number(endText));
    return { start: size - suffixLength, end: size - 1 };
  }
  const start = Number(startText);
  const end = Math.min(size - 1, endText ? Number(endText) : size - 1);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) return undefined;
  return { start, end };
}

/** 仅在本次 Render 生命周期暴露当前项目媒体，避免 Worker 依赖常驻 HTTP Server。 */
export async function startProjectMediaServer(snapshot: ProjectSnapshot): Promise<{ mediaBaseUrl: string; close: () => Promise<void> }> {
  const projectRoot = resolve(snapshot.project.rootPath);
  const expectedPrefix = `/media/${encodeURIComponent(snapshot.project.id)}/`;
  const activeStreams = new Set<ReadStream>();
  const motionFrames = new MotionFrameCache();
  let closing = false;
  const server = createServer(async (request, response) => {
    try {
      const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
      const frameMatch = /^\/motion-frame\/([^/]+)\/([^/]+)\/([a-f0-9]{64})\/(\d+)\.png$/u.exec(requestUrl.pathname);
      if (frameMatch) {
        const asset = snapshot.assets.find(entry => entry.id === decodeURIComponent(frameMatch[2]!));
        if (decodeURIComponent(frameMatch[1]!) !== snapshot.project.id || !asset) { response.writeHead(404).end(); return; }
        const bytes = await motionFrames.get(projectRoot, asset, frameMatch[3]!, Number(frameMatch[4]));
        response.writeHead(200, { "Content-Type": "image/png", "Content-Length": bytes.length }).end(bytes); return;
      }
      const fontMatch = /^\/api\/motion\/fonts\/([a-z][a-z0-9-]{0,79})\/file$/u.exec(requestUrl.pathname);
      if (fontMatch) {
        // 离线合成与工作台读取同一登记原件，固定 hash 不允许字体目录更新后偷偷换字形。
        const font = readMotionFontFile(fontMatch[1]!, requestUrl.searchParams.get("sha256") ?? "");
        response.writeHead(200, { "Content-Type": font.contentType, "Content-Length": font.bytes.length, "Access-Control-Allow-Origin": "*" }).end(font.bytes);
        return;
      }
      if (!requestUrl.pathname.startsWith(expectedPrefix)) {
        response.writeHead(404).end();
        return;
      }
      const encodedRelativePath = requestUrl.pathname.slice(expectedPrefix.length);
      const relativePath = encodedRelativePath.split("/").map((segment) => decodeURIComponent(segment)).join("/");
      const targetPath = resolve(projectRoot, relativePath);
      assertPathWithin(projectRoot, targetPath);
      if (!existsSync(targetPath)) {
        response.writeHead(404).end();
        return;
      }
      const info = await stat(targetPath);
      // stat 等待期间浏览器可能已取消或服务开始关闭，不能再创建无消费者的文件流。
      if (closing || response.destroyed) return;
      if (!info.isFile()) {
        response.writeHead(404).end();
        return;
      }
      const range = parseRange(request.headers.range, info.size);
      const headers = {
        "Content-Type": contentTypeByExtension[extname(targetPath).toLowerCase()] ?? "application/octet-stream",
        "Accept-Ranges": "bytes"
      };
      if (range) {
        response.writeHead(206, { ...headers, "Content-Range": `bytes ${range.start}-${range.end}/${info.size}`, "Content-Length": range.end - range.start + 1 });
      } else {
        response.writeHead(200, { ...headers, "Content-Length": info.size });
      }
      // pipeline 将响应取消和异步磁盘错误传回文件流，防止 seek 后句柄无限累积。
      const stream = createReadStream(targetPath, range);
      activeStreams.add(stream);
      try { await pipeline(stream, response); }
      finally { activeStreams.delete(stream); }
    } catch {
      if (!response.destroyed) {
        if (!response.headersSent) response.writeHead(500).end();
        else response.destroy();
      }
    }
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolvePromise();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    throw new DomainError("无法启动本地渲染媒体服务", "MEDIA_SERVER_FAILED");
  }
  return {
    mediaBaseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      closing = true;
      motionFrames.clear();
      // 不等待已暂停的 Range 消费者；Render 生命周期结束须收回全部连接和句柄。
      const closed = closeServer(server);
      const streams = [...activeStreams];
      const streamClosures = streams.map((stream) => stream.closed ? Promise.resolve() : new Promise<void>((done) => stream.once("close", done)));
      for (const stream of streams) stream.destroy();
      server.closeAllConnections();
      await Promise.all([closed, ...streamClosures]);
    }
  };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolvePromise, reject) => server.close((error) => error ? reject(error) : resolvePromise()));
}

function usedAssetIds(snapshot: ProjectSnapshot, range = { startFrame: 0, endFrame: snapshot.timeline.durationInFrames }): Set<string> {
  // 与 ProjectComposition 共用同一推导，避免 stale Scene/Cue 或隐藏轨道被预检、来源清单误算为成片依赖。
  return new Set([...resolveCompositionReachability(snapshot).assetIds, ...snapshot.effectCues.filter(cue => cue.status === "ready").flatMap(cue => { const media = motionMediaForCue(snapshot, cue, range); return media ? [media.id] : []; })]);
}

/** 文件身份直接由实际渲染引用核验，不依赖已删除的素材采用资格。 */
export async function verifySourceFiles(snapshot: ProjectSnapshot, hashes?: Map<string, string>, range?: { startFrame: number; endFrame: number }): Promise<void> {
  const used = usedAssetIds(snapshot, range);
  for (const asset of snapshot.assets.filter(entry => used.has(entry.id))) {
    const path = resolveManagedAssetPath(snapshot, asset.managedPath);
    let file;
    try { file = await stat(path); }
    catch { throw new DomainError(`素材“${asset.name}”文件缺失`, "MEDIA_SOURCE_MISSING"); }
    if (!file.isFile() || file.size <= 0) throw new DomainError(`素材“${asset.name}”文件为空或类型无效`, "MEDIA_SOURCE_INVALID");
    const actualHash = asset.sourceHash || hashes ? await hashMediaFile(path) : undefined;
    if (actualHash) hashes?.set(path, actualHash);
    if (asset.sourceHash && actualHash !== asset.sourceHash) throw new DomainError(`素材“${asset.name}”文件哈希与当前绑定不符`, "MEDIA_SOURCE_CHANGED");
  }
}

/** 透明帧也是正式依赖，不能只验证审阅 MP4 存在就放行导出。 */
export async function verifyMotionFrameCaches(snapshot: ProjectSnapshot, probe: typeof probeMedia = probeMedia, range = { startFrame: 0, endFrame: snapshot.timeline.durationInFrames }): Promise<void> {
  const used = usedAssetIds(snapshot, range);
  const active = resolveCompositionReachability(snapshot);
  for (const cue of snapshot.effectCues.filter((cue) => active.effectCueIds.has(cue.id) && cue.type === "ManagedMotion" && cue.status === "ready" && cue.startFrame < range.endFrame && cue.endFrame > range.startFrame)) {
    const content = inspectEffectContentContract(cue, snapshot.assets, snapshot.timeline, snapshot.motionWorks);
    if (!content.ready) throw new DomainError(content.missing.join("；"), "MOTION_CONTENT_INVALID");
    if (!motionMediaForCue(snapshot, cue, range)) throw new DomainError(`作品 ${cue.workId} 尚无覆盖选段的派生媒体；按 workId 生成后固定最新版本导出`, "MOTION_MEDIA_REQUIRED");
  }
  const proxyItem = snapshot.timeline.items.find((item) => !item.disabled && snapshot.assets.some((asset) => asset.id === item.assetId && asset.motion));
  if (proxyItem) throw new DomainError("受管作品的审阅代理不能作为普通视频放入时间线，请使用 ManagedMotion EffectCue", "MOTION_PROXY_NOT_RENDERABLE");
  for (const asset of snapshot.assets.filter((entry) => entry.motion && used.has(entry.id))) {
    const motion = asset.motion!;
    if (motion.output) {
      if (motion.output.path !== asset.managedPath || motion.output.hash !== asset.sourceHash) throw new DomainError("正式媒体绑定不一致", "MOTION_CACHE_CORRUPT");
      // 正式登记已逐帧验收，verifySourceFiles 再核对相同字节；复用前不重复完整解码。
      const metadata = await probe(resolveManagedAssetPath(snapshot, motion.output.path));
      if (metadata.fps !== motion.fps || metadata.width !== motion.width || metadata.height !== motion.height
        || Math.abs(metadata.durationMs - motion.frameCount / motion.fps * 1000) > 1000 / motion.fps + 2
        || metadata.videoCodec !== motion.output.codec || metadata.pixelFormat !== motion.output.pixelFormat || metadata.hasAudio) {
        throw new DomainError("正式作品规格与已登记合同不符", "MOTION_CACHE_CORRUPT");
      }
      continue;
    }
    if (!motion.framesDirectory) throw new DomainError("作品没有正式媒体或历史帧目录", "MOTION_CACHE_CORRUPT");
    const manifestPath = resolveManagedAssetPath(snapshot, `${motion.framesDirectory}/../manifest.json`);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { version: string; engineVersion: string; frameHashes: string[] };
    if (manifest.version !== motion.version || manifest.engineVersion !== motion.engineVersion || !Array.isArray(manifest.frameHashes) || manifest.frameHashes.length !== motion.frameCount) throw new DomainError("作品帧缓存版本不一致", "MOTION_CACHE_CORRUPT");
    for (let frame = 0; frame < motion.frameCount; frame++) {
      const framePath = resolveManagedAssetPath(snapshot, `${motion.framesDirectory}/frame-${String(frame).padStart(5, "0")}.png`);
      const hash = createHash("sha256").update(await readFile(framePath)).digest("hex");
      if (hash !== manifest.frameHashes[frame]) throw new DomainError("作品透明帧缺失或已改变，不能用代理替代", "MOTION_CACHE_CORRUPT");
    }
  }
}

function addPreflightCheck(checks: RenderPreflightCheck[], status: RenderPreflightCheck["status"], code: string, message: string, objectId?: string): void {
  checks.push({ status, code, message, objectId });
}

function resolveManagedAssetPath(snapshot: ProjectSnapshot, managedPath: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(managedPath)) {
    throw new DomainError("正式渲染不能直接引用远程临时 URL", "REMOTE_RENDER_ASSET");
  }
  const projectRoot = resolve(snapshot.project.rootPath);
  const targetPath = resolve(projectRoot, managedPath);
  assertPathWithin(projectRoot, targetPath);
  return targetPath;
}

/** 以流式方式计算最终文件哈希，避免大文件验证耗尽 Worker 内存。 */
async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolvePromise, reject) => {
    const stream = createReadStream(path);
    stream.on("data", (chunk: string | Buffer) => { hash.update(chunk); });
    stream.once("error", reject);
    stream.once("end", resolvePromise);
  });
  return hash.digest("hex");
}

/**
 * 预检只验证当前 Revision 的实际引用和当前 Renderer 可确定的依赖。
 * 它不会假装已做完整声画审片；真正的 Remotion 渲染和 Artifact 复核仍是后续独立证据。
 */
export async function runRenderPreflight(application: EditingApplication, projectId: string, revisionNumber: number, purpose: ExportPurpose = "delivery", context?: ValidationContext): Promise<RenderPreflight> {
  const revision = application.repository.getRevision(projectId, revisionNumber);
  const snapshot = revision.snapshot;
  checkFrozenExplainerSourceDisplay(snapshot);
  const checks: RenderPreflightCheck[] = [];
  const hashes = new Map<string, string>();
  const probe = context ? (path: string) => probeWithContext(path, hashes, context) : probeMedia;
  try { await verifySourceFiles(snapshot, hashes); }
  catch (error) { addPreflightCheck(checks, "failed", error instanceof DomainError ? error.code : "MEDIA_SOURCE_INVALID", error instanceof Error ? error.message : String(error)); }
  try { await verifyMotionFrameCaches(snapshot, probe); }
  catch (error) { addPreflightCheck(checks, "failed", "MOTION_CACHE_CORRUPT", error instanceof Error ? error.message : String(error)); }
  const review = await application.readEditorialQualityReview({ projectId, revision: revisionNumber });
  const rawQuality = await evaluateQualityWithBrowser(snapshot, revisionNumber, review, application.repository.readReviews(projectId));
  const quality = purpose === "delivery" ? await application.addDeliveryQualityIssues(projectId, revisionNumber, rawQuality, review) : rawQuality;
  for (const issue of exportBlockingIssues(quality, purpose)) {
    addPreflightCheck(checks, "failed", `QUALITY_${issue.code}`, issue.message, issue.objectId);
  }

  const assetIds = usedAssetIds(snapshot);
  const assetsById = new Map(snapshot.assets.map((asset) => [asset.id, asset]));
  for (const assetId of assetIds) {
    const asset = assetsById.get(assetId);
    if (!asset) {
      addPreflightCheck(checks, "failed", "PREFLIGHT_ASSET_MISSING", "当前 Revision 引用了不存在的素材。", assetId);
      continue;
    }
    if (asset.status !== "ready") {
      addPreflightCheck(checks, "failed", "PREFLIGHT_ASSET_NOT_READY", `素材“${asset.name}”尚未处于 render-ready 状态。`, asset.id);
      continue;
    }
    let assetPath: string;
    try {
      assetPath = resolveManagedAssetPath(snapshot, asset.managedPath);
      const file = await stat(assetPath);
      if (!file.isFile() || file.size <= 0) {
        addPreflightCheck(checks, "failed", "PREFLIGHT_ASSET_FILE_INVALID", `素材“${asset.name}”不是可读取的非空文件。`, asset.id);
        continue;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      addPreflightCheck(checks, "failed", "PREFLIGHT_ASSET_FILE_MISSING", `素材“${asset.name}”当前不可被 Render Worker 读取：${message}`, asset.id);
      continue;
    }
    const requiresMediaProbe = ["image", "video", "audio", "actor_video", "speech"].includes(asset.kind)
      || Boolean(asset.metadata?.videoCodec || asset.metadata?.audioCodec);
    if (requiresMediaProbe) {
      try {
        const metadata = await probe(assetPath);
        if (asset.kind === "image") {
          if (!metadata.width || !metadata.height) throw new DomainError("图片尺寸无效", "INVALID_IMAGE_SIZE");
          await runProcess("ffmpeg", ["-v", "error", "-i", assetPath, "-frames:v", "1", "-f", "null", "-"], 30_000);
        } else if (metadata.durationMs <= 0) throw new DomainError("媒体时长无效", "INVALID_MEDIA_DURATION");
        addPreflightCheck(checks, "passed", "PREFLIGHT_MEDIA_DECODABLE", `素材“${asset.name}”已通过当前 Worker 的媒体探测。`, asset.id);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        addPreflightCheck(checks, "failed", "PREFLIGHT_MEDIA_UNDECODABLE", `素材“${asset.name}”无法被当前 Worker 解码：${message}`, asset.id);
      }
    } else {
      addPreflightCheck(checks, "passed", "PREFLIGHT_ASSET_BYTES_AVAILABLE", `素材“${asset.name}”的本地文件可读取。`, asset.id);
    }

  }

  for (const cue of snapshot.effectCues.filter((candidate) => candidate.status === "ready")) {
    if (!EFFECT_TYPES.includes(cue.type)) {
      addPreflightCheck(checks, "failed", "PREFLIGHT_EFFECT_COMPONENT_MISSING", `效果“${cue.type}”没有对应的 Remotion 组件。`, cue.id);
    }
  }
  if (!checks.some((check) => check.code === "PREFLIGHT_EFFECT_COMPONENT_MISSING")) {
    addPreflightCheck(checks, "passed", "PREFLIGHT_EFFECT_COMPONENTS_AVAILABLE", "当前 Revision 的已启用效果均可由现有 Remotion Registry 解析。");
  }
  // 第一版未开放项目级自定义字体；这里明确记录依赖边界，实际字体渲染仍由正式 Render 再验证。
  addPreflightCheck(checks, "passed", "PREFLIGHT_FONT_RUNTIME", "当前首版只使用 Remotion 运行时固定字体栈，不存在额外的项目级字体文件依赖。");

  return {
    id: createId("render_preflight"),
    projectId,
    revision: revisionNumber,
    purpose,
    status: checks.some((check) => check.status === "failed") ? "failed" : "passed",
    checks,
    checkedAt: new Date().toISOString()
  };
}

function buildSourceManifest(snapshot: ProjectSnapshot, artifactId: string): SourceManifest {
  const assetIds = usedAssetIds(snapshot);
  const entries = snapshot.assets
    .filter((asset) => assetIds.has(asset.id) && asset.provenance && asset.provenance.source !== "local_import")
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((asset) => ({
      assetId: asset.id,
      name: asset.name,
      sourceHash: asset.sourceHash,
      source: asset.provenance!.source,
      provider: asset.provenance!.provider,
      sourceUrl: asset.provenance!.sourceUrl,
      creator: asset.provenance!.creator,
      originalAssetId: asset.provenance!.originalAssetId,
      acquiredAt: asset.provenance!.acquiredAt,
    }));
  return {
    relativePath: join("manifests", "sources", `${artifactId}.json`),
    generatedAt: new Date().toISOString(),
    entries
  };
}

async function writeSourceManifest(snapshot: ProjectSnapshot, manifest: SourceManifest): Promise<void> {
  const targetPath = resolve(snapshot.project.rootPath, manifest.relativePath);
  assertPathWithin(resolve(snapshot.project.rootPath), targetPath);
  await mkdir(dirname(targetPath), { recursive: true });
  const temporaryPath = `${targetPath}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await rename(temporaryPath, targetPath);
}

export async function verifyRenderBrowserReady(): Promise<void> {
  const browserExecutable = await resolveRenderBrowser();
  const browser = await openBrowser("chrome", { browserExecutable, logLevel: "error" });
  await browser.close({ silent: true });
}

/** 队列仅提交不可变 Snapshot；渲染实现不负责数据库或 Job 状态。 */
export interface RevisionRenderEngine {
  render(snapshot: ProjectSnapshot, targetPath: string): Promise<void>;
  renderRange(snapshot: ProjectSnapshot, fromFrame: number, toFrame: number, targetPath: string): Promise<void>;
}

/** Bundle 在 Worker 内复用，每个 Job 独立提供其不可变 Revision 的媒体资源。 */
export class RevisionRenderer implements RevisionRenderEngine {
  private bundleLocation?: Promise<string>;
  private readonly entryPoint: string;
  private readonly concurrency: string | number | null;

  constructor(
    entryPoint = readRuntimeConfig().runtime.remotionEntry
      ?? join(moduleDirectory, "render-entry.tsx"),
    concurrency: string | number | null = "50%"
  ) {
    this.entryPoint = entryPoint;
    this.concurrency = concurrency;
  }

  /** 线程就绪不等于需要浏览器；具体依赖在首次使用时准备。 */
  async prepare(): Promise<void> {
    // 浏览器仅在特殊局部或字幕字形栅格化时初始化；纯媒体任务不预热。
  }

  private getBundle(): Promise<string> {
    this.bundleLocation ??= bundle(this.entryPoint, undefined, {
      webpackOverride: (configuration) => {
        const existingAlias = configuration.resolve?.alias;
        const remotionBundleAlias = remotionBundleAliasFor(this.entryPoint);
        return {
          ...configuration,
          resolve: {
            ...configuration.resolve,
            // 源码按 Node ESM 写 .js 导入；开发态由 Webpack 映射到同名 TS，发行态继续使用真实 JS。
            extensionAlias: { ...configuration.resolve?.extensionAlias, ".js": [".js", ".ts", ".tsx"] },
            // Remotion 支持对象或数组两种 alias 形式；当前项目只合并对象形式，数组配置由运行时保留。
            alias: {
              ...(Array.isArray(existingAlias) ? {} : existingAlias ?? {}),
              ...remotionBundleAlias
            },
            modules: remotionResolveModules(configuration.resolve?.modules)
          }
        };
      }
    });
    return this.bundleLocation;
  }

  async render(snapshot: ProjectSnapshot, targetPath: string): Promise<void> {
    return this.renderRange(snapshot, 0, snapshot.timeline.durationInFrames, targetPath);
  }

  /** 校样视频和普通字幕在工作台是两层；只合成这批请求帧，复用同一个播放器组件。 */
  async renderUnitProofFrames(snapshot: ProjectSnapshot, proof: { path: string; startFrame: number }, frames: number[]) {
    const server = await startProjectMediaServer(snapshot);
    try {
      const serveUrl = await this.getBundle(), browserExecutable = await resolveRenderBrowser();
      const mediaPath = proof.path.split("/").map(encodeURIComponent).join("/");
      const inputProps = { snapshot, mediaBaseUrl: server.mediaBaseUrl, startFrame: proof.startFrame,
        src: `${server.mediaBaseUrl}/media/${encodeURIComponent(snapshot.project.id)}/${mediaPath}` };
      const composition = await selectComposition({ serveUrl, id: "videocut-unit-proof", inputProps, browserExecutable, logLevel: "error" });
      const images = new Map<number, Buffer>();
      const local = frames.map(frame => frame - proof.startFrame);
      await renderFrames({ serveUrl, composition, inputProps, browserExecutable, frames: local, outputDir: null,
        scale: Math.min(1, 960 / snapshot.timeline.width), imageFormat: "jpeg", jpegQuality: 90,
        concurrency: Math.min(4, local.length), logLevel: "error", onStart() {}, onFrameUpdate() {},
        onFrameBuffer: (buffer, frame) => { images.set(frame, buffer); } });
      return local.map(frame => {
        const bytes = images.get(frame);
        if (!bytes?.length) throw new Error(`校样 F${proof.startFrame + frame} 合成失败`);
        return bytes;
      });
    } finally { await server.close(); }
  }

  async renderRange(snapshot: ProjectSnapshot, fromFrame: number, toFrame: number, targetPath: string): Promise<void> {
    const range = { startFrame: fromFrame, endFrame: toFrame };
    await verifySourceFiles(snapshot, undefined, range);
    await verifyMotionFrameCaches(snapshot, undefined, range);
    await compositeTimeline(snapshot, targetPath, {
      browserRange: (state, from, to, path) => withRenderNavigationRecovery(() => this.renderRangeOnce(state, from, to, path)),
      caption: (state, frame, path) => this.renderCaption(state, frame, path)
    }, fromFrame, toFrame);
  }

  private async renderCaption(snapshot: ProjectSnapshot, frame: number, path: string): Promise<void> {
    const mediaServer = await startProjectMediaServer(snapshot);
    try {
      const browserExecutable = await resolveRenderBrowser(), serveUrl = await this.getBundle();
      const inputProps = { snapshot, mediaBaseUrl: mediaServer.mediaBaseUrl, captionsOnly: true };
      const composition = await selectComposition({ serveUrl, id: "videocut-project", inputProps, browserExecutable, logLevel: "error" });
      await renderStill({ composition, serveUrl, browserExecutable, inputProps, frame, imageFormat: "png", output: path, logLevel: "error" });
    } finally { await mediaServer.close(); }
  }

  private async renderRangeOnce(snapshot: ProjectSnapshot, fromFrame: number, toFrame: number, targetPath: string): Promise<void> {
    const range = { startFrame: fromFrame, endFrame: toFrame };
    await verifySourceFiles(snapshot, undefined, range);
    await verifyMotionFrameCaches(snapshot, undefined, range);
    if (fromFrame < 0 || toFrame <= fromFrame || toFrame > snapshot.timeline.durationInFrames) {
      throw new DomainError("局部预览范围无效", "INVALID_PREVIEW_RANGE");
    }
    const mediaServer = await startProjectMediaServer(snapshot);
    try {
      const browserExecutable = await resolveRenderBrowser();
      const serveUrl = await this.getBundle();
      const inputProps = { snapshot, mediaBaseUrl: mediaServer.mediaBaseUrl, renderRange: range };
      const composition = await selectComposition({ serveUrl, id: "videocut-project", inputProps, browserExecutable, logLevel: "error" });
      await renderMedia({
        browserExecutable,
        composition,
        serveUrl,
        codec: "h264",
        inputProps,
        outputLocation: targetPath,
        overwrite: true,
        frameRange: [fromFrame, toFrame - 1],
        // 局部完整视觉段还会参加最终编码，使用 PNG 捕获与近无损 4:4:4 中间片。
        imageFormat: "png",
        crf: 1,
        pixelFormat: "yuv444p",
        x264Preset: "veryfast",
        audioCodec: "aac",
        muted: true,
        concurrency: this.concurrency,
        timeoutInMilliseconds: 30 * 60_000,
        logLevel: "error"
      });

    } finally {
      await mediaServer.close();
    }
  }
}

export interface ExportValidation extends ExportTechnicalValidation {}

/** 导出后解码、探测音轨并扫描持续黑帧；任何技术异常会阻止任务被标记成功。 */
export { validateOutputFrameRate } from "@videocut/speech";

export async function validateExport(targetPath: string, expectedDurationMs: number, target?: { fps: number; frameCount: number }): Promise<ExportValidation> {
  const metadata = await probeMedia(targetPath);
  if (metadata.durationMs <= 0 || !metadata.videoCodec || !metadata.hasAudio) {
    throw new DomainError("导出文件校验失败：缺少有效视频或音频", "INVALID_EXPORT");
  }
  if (Math.abs(metadata.durationMs - expectedDurationMs) > 1_000) {
    throw new DomainError(`导出时长异常：期望约 ${expectedDurationMs}ms，实际 ${metadata.durationMs}ms`, "EXPORT_DURATION_MISMATCH");
  }
  const frameRate = target ? await validateOutputFrameRate(targetPath, target.fps, target.frameCount) : undefined;
  await runProcess("ffmpeg", ["-v", "error", "-i", targetPath, "-map", "0:v:0", "-f", "null", "-"], 30 * 60_000);
  const blackDetectOutput = await runProcess("ffmpeg", ["-hide_banner", "-i", targetPath, "-vf", "blackdetect=d=0.25:pix_th=0.10", "-an", "-f", "null", "-"], 30 * 60_000);
  const blackSegments = [...blackDetectOutput.matchAll(/black_start:([^\s]+)\s+black_end:([^\s]+)\s+black_duration:([^\s]+)/gu)].map((match) => ({
    startSeconds: Number(match[1]),
    endSeconds: Number(match[2]),
    durationSeconds: Number(match[3])
  }));
  if (blackSegments.length > 0) {
    throw new DomainError(`导出包含持续黑帧：${blackSegments.map((segment) => `${segment.startSeconds.toFixed(2)}–${segment.endSeconds.toFixed(2)}s`).join("，")}`, "BLACK_FRAME_DETECTED");
  }
  const audio = await inspectFinalAudio(targetPath);
  return { durationMs: metadata.durationMs, hasAudio: metadata.hasAudio, blackSegments, audio, ...frameRate };
}

export async function runExportJob(
  application: EditingApplication,
  job: JobRecord,
  renderer: RevisionRenderEngine = new RevisionRenderer()
): Promise<Record<string, unknown>> {
  const revisionNumber = Number(job.payload.revision);
  // 旧 Job 没有 purpose 时按 delivery 处理，避免历史队列绕过新交付门禁。
  const purpose: ExportPurpose = job.payload.purpose === "draft" ? "draft" : "delivery";
  if (!Number.isInteger(revisionNumber) || revisionNumber <= 0) throw new DomainError("导出任务缺少有效 Revision", "INVALID_EXPORT_REVISION");
  const revision = application.repository.getRevision(job.projectId, revisionNumber);
  // Worker 在写入 Artifact 后、回写 Job 前意外中断时，重领同一 Job 必须复用既有文件，不能重新覆盖它。
  const existingArtifact = application.repository.getExportArtifactForJob(job.projectId, job.id);
  if (existingArtifact) {
    const existingPath = join(revision.snapshot.project.rootPath, existingArtifact.relativePath);
    const existingFile = await stat(existingPath).catch(() => undefined);
    if (!existingFile?.isFile() || existingFile.size !== existingArtifact.fileSizeBytes) {
      throw new DomainError("已登记的 ExportArtifact 文件缺失或已变化，不能把未知结果标记为成功", "EXPORT_ARTIFACT_CHANGED");
    }
    if (await sha256File(existingPath) !== existingArtifact.fileHash) {
      throw new DomainError("已登记的 ExportArtifact 文件哈希已变化，不能把未知结果标记为成功", "EXPORT_ARTIFACT_CHANGED");
    }
    return {
      artifactId: existingArtifact.id,
      revision: existingArtifact.revision,
      purpose: existingArtifact.purpose,
      path: existingPath,
      relativePath: existingArtifact.relativePath,
      renderer: existingArtifact.renderer,
      renderReportPath: existingArtifact.renderReportPath,
      preflight: existingArtifact.preflight,
      validation: existingArtifact.validation,
      sourceManifest: existingArtifact.sourceManifest,
      warnings: []
    };
  }
  let previous: ValidationContext | undefined;
  if (typeof job.payload.preflightJobId === "string") {
    try {
      const reference = application.trackJob(job.payload.preflightJobId);
      if (reference.projectId === job.projectId && reference.kind === "render_preflight" && reference.status === "succeeded"
        && reference.payload.revision === revisionNumber && (reference.payload.purpose ?? "delivery") === purpose) {
        previous = reference.result?.validationContext as ValidationContext | undefined;
      }
    } catch { /* 缺失的旧检查引用只影响复用，本次仍执行真实预检。 */ }
  }
  const validationContext = await createValidationContext(revision.snapshot, revisionNumber, purpose, previous);
  if (previous && validationContext.identity === previous.identity) validationContext.reusedFromJobId = String(job.payload.preflightJobId);
  const preflight = await runRenderPreflight(application, job.projectId, revisionNumber, purpose, validationContext);
  application.recordJobCheckpoint(job.id, { validationContext });
  if (preflight.status !== "passed") {
    const qualityFailures = preflight.checks.filter(check => check.status === "failed" && check.code.startsWith("QUALITY_"));
    if (qualityFailures.length) throw new DomainError(`技术/用途条件阻止导出：${qualityFailures.map(check => check.message).join("；")}`, "QUALITY_GATE_BLOCKED");
    const failures = preflight.checks.filter((check) => check.status === "failed").map((check) => check.message);
    throw new DomainError(`Render Preflight 未通过：${failures.join("；")}`, "RENDER_PREFLIGHT_FAILED");
  }
  const artifactId = createId("export_artifact");
  const relativePath = join("exports", `revision-${revisionNumber}`, `${purpose}-${artifactId}.mp4`);
  const targetPath = join(revision.snapshot.project.rootPath, relativePath);
  const temporaryPath = `${targetPath}.${job.id}.rendering.mp4`;
  await mkdir(dirname(targetPath), { recursive: true });
  try {
    await renderer.render(revision.snapshot, temporaryPath);
  } catch (renderError) {
    const reason = renderError instanceof Error ? renderError.message : String(renderError);
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    await rm(`${temporaryPath}.render-plan.json`, { force: true }).catch(() => undefined);
    // 正式交付必须完成整个执行计划；失败不能只交底层视频。
    throw new DomainError(`时间线正式导出失败，未生成可交付文件：${reason}`, "TIMELINE_EXPORT_FAILED");
  }
  try {
    const expectedDurationMs = Math.round((revision.snapshot.timeline.durationInFrames / revision.snapshot.timeline.fps) * 1000);
    const validation = await validateExport(temporaryPath, expectedDurationMs, { fps: revision.snapshot.timeline.fps, frameCount: revision.snapshot.timeline.durationInFrames });
    const target = revision.snapshot.audioOutputTarget;
    // 保留的 SpeechAsset 不代表实际启用；静音视觉草稿不能因此被误判缺音。
    const dialoguePlanned = revision.snapshot.timeline.items.some(item => !item.disabled && item.mediaAudioPolicy !== "mute"
      && revision.snapshot.timeline.tracks.some(track => track.id === item.trackId && track.name === "Dialogue" && !track.muted));
    const audiblePlanned = revision.snapshot.audioCues.some((cue) => cue.status === "ready" && revision.snapshot.timeline.items.some((item) => item.id === cue.timelineItemId && !item.disabled && !revision.snapshot.timeline.tracks.find((track) => track.id === item.trackId)?.muted)) || dialoguePlanned;
    if (audiblePlanned && validation.audio?.truePeakDbfs === null) throw new DomainError("成片计划有声音但实际混音无有效信号", "EXPORT_AUDIO_MISSING");
    if (purpose === "delivery" && target && (validation.audio?.integratedLufs == null || validation.audio.truePeakDbfs == null || Math.abs(validation.audio.integratedLufs - target.targetLufs) > target.toleranceLu || validation.audio.truePeakDbfs > target.maxTruePeakDbfs)) throw new DomainError("实际响度或 true peak 未达到当前项目输出目标；请在混音中调整并重新预览", "EXPORT_AUDIO_TARGET_FAILED");
    await rename(temporaryPath, targetPath);
    const reportPath = `${targetPath}.render-plan.json`;
    const hasReport = existsSync(`${temporaryPath}.render-plan.json`);
    if (hasReport) await rename(`${temporaryPath}.render-plan.json`, reportPath);
    const file = await stat(targetPath);
    const manifest = buildSourceManifest(revision.snapshot, artifactId);
    try {
      await writeSourceManifest(revision.snapshot, manifest);
      const artifact: ExportArtifact = {
        id: artifactId,
        projectId: job.projectId,
        revision: revisionNumber,
        jobId: job.id,
        purpose,
        relativePath,
        ...(hasReport ? { renderer: buildRenderPlan(revision.snapshot).renderer, renderReportPath: relative(revision.snapshot.project.rootPath, reportPath) } : {}),
        fileHash: await sha256File(targetPath),
        fileSizeBytes: file.size,
        preflight,
        validation,
        sourceManifest: manifest,
        createdAt: new Date().toISOString()
      };
      application.registerExportArtifact(artifact);
      return {
        artifactId: artifact.id,
        revision: revisionNumber,
        purpose,
        path: targetPath,
        relativePath,
        renderer: artifact.renderer,
        renderReportPath: artifact.renderReportPath,
        preflight,
        validation,
        sourceManifest: manifest,
        warnings: []
      };
    } catch (error) {
      // 路径带有新的 Artifact ID，清理失败提交的候选不会影响任何历史交付文件。
      await rm(targetPath, { force: true }).catch(() => undefined);
      await rm(`${targetPath}.render-plan.json`, { force: true }).catch(() => undefined);
      await rm(join(revision.snapshot.project.rootPath, manifest.relativePath), { force: true }).catch(() => undefined);
      throw error;
    }
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    await rm(`${temporaryPath}.render-plan.json`, { force: true }).catch(() => undefined);
    await rm(targetPath, { force: true }).catch(() => undefined);
    await rm(`${targetPath}.render-plan.json`, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** 预检 Job 完成表示“检查已执行”；status=failed 说明不应进入 Export，而不是 Job 本身异常。 */
export async function runRenderPreflightJob(application: EditingApplication, job: JobRecord): Promise<Record<string, unknown>> {
  const revisionNumber = Number(job.payload.revision);
  if (!Number.isInteger(revisionNumber) || revisionNumber <= 0) throw new DomainError("Render Preflight 任务缺少有效 Revision", "INVALID_PREFLIGHT_REVISION");
  const purpose = job.payload.purpose ?? "delivery";
  if (purpose !== "draft" && purpose !== "delivery") throw new DomainError("预检用途无效", "INVALID_PREFLIGHT_PURPOSE");
  const snapshot = application.repository.getRevision(job.projectId, revisionNumber).snapshot;
  const validationContext = await createValidationContext(snapshot, revisionNumber, purpose);
  const preflight = await runRenderPreflight(application, job.projectId, revisionNumber, purpose, validationContext);
  return { revision: revisionNumber, preflight, validationContext };
}

/** 预览任务只生成指定帧窗，供 Web/MCP 在结构修改后快速检查真实合成结果。 */
export async function runPreviewJob(
  application: EditingApplication,
  job: JobRecord,
  renderer: RevisionRenderEngine = new RevisionRenderer()
): Promise<Record<string, unknown>> {
  const revisionNumber = Number(job.payload.revision);
  const fromFrame = Number(job.payload.fromFrame);
  const toFrame = Number(job.payload.toFrame);
  if (!Number.isInteger(revisionNumber) || !Number.isInteger(fromFrame) || !Number.isInteger(toFrame)) {
    throw new DomainError("局部预览任务缺少有效 Revision 或帧范围", "INVALID_PREVIEW_RANGE");
  }
  const revision = application.repository.getRevision(job.projectId, revisionNumber);
  if (fromFrame < 0 || toFrame <= fromFrame || toFrame > revision.snapshot.timeline.durationInFrames) {
    throw new DomainError("局部预览范围超出指定 Revision", "INVALID_PREVIEW_RANGE");
  }
  // 在渲染副本上补媒体。版本、时间线和采用仍固定在原请求。
  const dependencies = (job.payload.motionDependencies ?? []) as Array<{
    jobId: string; workId: string; definitionHash: string; version: string; frameRange: { startFrame: number; endFrame: number };
  }>;
  const assetIds = new Set((job.payload.supplementalAssetIds ?? []) as string[]);
  const live = dependencies.length || assetIds.size ? application.readProject(job.projectId).snapshot : undefined;
  for (const dependency of dependencies) {
    const prerequisite = application.trackJob(dependency.jobId);
    const asset = live?.assets.find(entry => entry.id === prerequisite.result?.assetId);
    const media = asset?.motion;
    if (prerequisite.projectId !== job.projectId || prerequisite.status !== "succeeded" || !asset || asset.status !== "ready"
      || media?.workId !== dependency.workId || media.definitionHash !== dependency.definitionHash || media.version !== dependency.version
      || !media.output || (media.rootRange?.startFrame ?? 0) > dependency.frameRange.startFrame
      || (media.rootRange?.endFrame ?? media.frameCount) < dependency.frameRange.endFrame) {
      throw new DomainError(`预览依赖 ${dependency.jobId} 未提供固定作品的范围媒体，请检查原烘焙任务`, "MOTION_MEDIA_REQUIRED");
    }
    assetIds.add(asset.id);
  }
  for (const id of assetIds) {
    const asset = live?.assets.find(entry => entry.id === id);
    const output = asset?.motion?.output;
    if (!asset || asset.status !== "ready" || !output || await hashMediaFile(resolve(revision.snapshot.project.rootPath, output.path)) !== output.hash)
      throw new DomainError(`预览依赖媒体 ${id} 已变化`, "MOTION_MEDIA_REQUIRED");
    if (!revision.snapshot.assets.some(entry => entry.id === id)) revision.snapshot.assets.push(asset);
  }
  const relativePath = join("previews", `revision-${revisionNumber}-${fromFrame}-${toFrame}.mp4`);
  const targetPath = join(revision.snapshot.project.rootPath, relativePath);
  await mkdir(dirname(targetPath), { recursive: true });
  const expectedDurationMs = Math.round(((toFrame - fromFrame) / revision.snapshot.timeline.fps) * 1000);
  checkFrozenExplainerSourceDisplay(revision.snapshot);
  const environmentBefore = await captureRenderEnvironmentIdentity();
  // 所有预览都进入与 Export 相同的合成缓存，删除独占 Scene 的第二套缓存旁路。
  await renderer.renderRange(revision.snapshot, fromFrame, toFrame, targetPath);
  const metadata = await probeMedia(targetPath);
  if (metadata.durationMs <= 0 || !metadata.videoCodec || Math.abs(metadata.durationMs - expectedDurationMs) > 1_000) {
    throw new DomainError("局部预览文件不可读或时长异常", "INVALID_PREVIEW_OUTPUT");
  }
  const frameRate = await validateOutputFrameRate(targetPath, revision.snapshot.timeline.fps, toFrame - fromFrame);
  const environmentAfter = await captureRenderEnvironmentIdentity();
  const renderEnvironmentIdentity = environmentBefore && environmentAfter && environmentBefore.releaseId === environmentAfter.releaseId && environmentBefore.audio === environmentAfter.audio
    ? { releaseId: environmentAfter.releaseId, audio: environmentAfter.audio,
        ...(environmentBefore.visual && environmentBefore.visual === environmentAfter.visual ? { visual: environmentAfter.visual } : {}) }
    : undefined;
  const active = resolveCompositionReachability(revision.snapshot);
  return {
    revision: revisionNumber,
    renderEnvironmentIdentity,
    releaseId: readRuntimeConfig().runtime.releaseId,
    fromFrame,
    toFrame,
    motionDependencyJobIds: dependencies.map(entry => entry.jobId),
    path: targetPath,
    relativePath,
    motionCues: revision.snapshot.effectCues.filter(cue => active.effectCueIds.has(cue.id) && cue.startFrame < toFrame && fromFrame < cue.endFrame).flatMap(cue => {
      const work = motionWorkForCue(revision.snapshot, cue);
      return work ? [{ cueId: cue.id, workId: work.id, definitionHash: work.definitionHash,
        startFrame: Math.max(cue.startFrame, fromFrame), endFrame: Math.min(cue.endFrame, toFrame) }] : [];
    }),
    durationMs: metadata.durationMs,
    ...(existsSync(`${targetPath}.render-plan.json`) ? { renderer: buildRenderPlan(revision.snapshot, fromFrame, toFrame).renderer } : {}),
    ...(existsSync(`${targetPath}.render-plan.json`) ? { renderReportPath: `${relativePath}.render-plan.json` } : {}),
    ...frameRate,
    hasAudio: metadata.hasAudio,
    audio: metadata.hasAudio ? await inspectFinalAudio(targetPath) : undefined,
    sourceHash: await hashMediaFile(targetPath)
  };
}
