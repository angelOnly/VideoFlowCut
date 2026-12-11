import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

export function pluginRootFromModule(metaUrl) {
  return resolve(dirname(fileURLToPath(metaUrl)), "..");
}

function isVideoFlowCutRepo(candidate) {
  const packagePath = join(candidate, "package.json");
  // 发行插件只需定位宿主依赖与工作区；不能再把任一 TypeScript 源文件当作运行前提。
  if (!existsSync(packagePath)) return false;
  try {
    return JSON.parse(readFileSync(packagePath, "utf8")).name === "video-cut";
  } catch {
    return false;
  }
}

export function readRepoPointer(pluginRoot) {
  const pointerPath = join(pluginRoot, "runtime", "repo-root.json");
  if (!existsSync(pointerPath)) return undefined;
  try {
    return JSON.parse(readFileSync(pointerPath, "utf8"));
  } catch {
    return undefined;
  }
}

export function resolveContinuationDataRoot(pluginRoot) {
  const configured = readRepoPointer(pluginRoot)?.continuationDataRoot;
  const supplied = process.env.PLUGIN_DATA?.trim();
  if (!configured && !supplied) throw new Error("缺少 VideoFlowCut 续办数据目录");
  if ((configured && !isAbsolute(configured)) || (supplied && !isAbsolute(supplied)))
    throw new Error("VideoFlowCut 续办数据目录必须为绝对路径");
  const canonical = path => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
  if (configured && supplied && canonical(configured) !== canonical(supplied))
    throw new Error(`VideoFlowCut 安装数据目录 ${configured} 与宿主数据目录 ${supplied} 不一致`);
  return resolve(configured ?? supplied);
}

// 旧安装沿用原外接设置。显式策略不可识别时只在当前回合办理。
function configuredWakeFeatures(path) {
  const features = {};
  try {
    let section = "";
    for (const raw of readFileSync(path, "utf8").split(/\r?\n/u)) {
      const line = raw.replace(/#.*$/u, "").trim();
      if (line.startsWith("[")) section = line;
      const match = section === "[features]" ? /^(wake_on_agent_messages|multi_agent_v2)\s*=\s*(true|false)$/u.exec(line)
        : section === "" ? /^features\.(wake_on_agent_messages|multi_agent_v2)\s*=\s*(true|false)$/u.exec(line) : undefined;
      if (match) features[match[1]] = match[2] === "true";
    }
  } catch { /* 无项目覆盖，继续使用安装策略。 */ }
  return features;
}

export function continuationPolicy(pluginRoot, cwd) {
  const pointer = readRepoPointer(pluginRoot);
  if (!pointer && existsSync(join(pluginRoot, "runtime", "repo-root.json"))) return { authorWake: "in_turn" };
  const control = pointer?.continuationControl;
  const project = cwd ?? pointer?.repoRoot;
  const features = { ...configuredWakeFeatures(join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml")),
    ...(project ? configuredWakeFeatures(join(project, ".codex", "config.toml")) : {}) };
  const nativeWakeReady = features.wake_on_agent_messages === true && features.multi_agent_v2 === true;
  if (control?.authorWake === "native") return { authorWake: "native", nativeWakeReady,
    stageSignal: control.stageSignal === "send_message" && nativeWakeReady };
  if (features.wake_on_agent_messages === true) return { authorWake: "in_turn" };
  if (control?.authorWake === undefined) return { authorWake: "external" };
  if (control.authorWake === "external" && control.nativeWakeDisabled === true) return { authorWake: "external" };
  return { authorWake: "in_turn" };
}

/**
 * 插件安装后会被复制到 Codex 缓存，不能从缓存相对路径猜测源码仓库。
 * 本机构建写入的指针优先，环境变量可供多仓库或自动化场景显式覆盖。
 */
export function resolveRepoRoot({ pluginRoot, explicitRoot } = {}) {
  const root = pluginRoot ?? pluginRootFromModule(import.meta.url);
  const candidates = [explicitRoot, process.env.VIDEOFLOWCUT_REPO_ROOT, readRepoPointer(root)?.repoRoot, resolve(root, "..", "..")]
    .filter((candidate) => typeof candidate === "string" && candidate.trim().length > 0);
  for (const candidate of candidates) {
    const resolved = resolve(candidate);
    if (isVideoFlowCutRepo(resolved)) return resolved;
  }
  throw new Error(
    "未找到 VideoFlowCut 仓库。请在仓库根目录执行 npm run plugin:build，或设置 VIDEOFLOWCUT_REPO_ROOT 为仓库绝对路径。"
  );
}

export function resolveWorkspaceRoot(repoRoot, explicitWorkspace) {
  return resolve(explicitWorkspace ?? process.env.VIDEOCUT_WORKSPACE ?? join(repoRoot, "workspace"));
}

function assertSupportedNodeRuntime() {
  const [major = 0, minor = 0] = process.versions.node.split(".").map((part) => Number(part));
  if (major < 22 || (major === 22 && minor < 5)) {
    throw new Error(`当前 Node ${process.versions.node} 不支持 VideoFlowCut 发行 Runtime 所需的 node:sqlite。请使用 Node >= 22.5.0。`);
  }
}

/** Release ID 是构建产物的 SHA-256 摘要，不接受人工写入的“latest”等可漂移名称。 */
function isReleaseId(value) {
  return typeof value === "string" && /^release-[a-f0-9]{64}$/u.test(value);
}

/** 启动前重新计算摘要，防止有人只改 manifest 的 Release ID 而未真正部署对应构建产物。 */
function releaseFiles(root, directory = root) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return releaseFiles(root, path);
    return relative(root, path).replace(/\\/gu, "/") === "manifest.json" ? [] : [path];
  }).sort((left, right) => relative(root, left).localeCompare(relative(root, right)));
}

function calculateReleaseId(root, pluginVersion) {
  const hash = createHash("sha256");
  hash.update("plugin-version");
  hash.update("\u0000");
  hash.update(pluginVersion);
  hash.update("\u0000");
  for (const path of releaseFiles(root)) {
    hash.update(relative(root, path).replace(/\\/gu, "/"));
    hash.update("\u0000");
    hash.update(readFileSync(path));
    hash.update("\u0000");
  }
  return `release-${hash.digest("hex")}`;
}

/**
 * 发行插件只能执行自身 runtime/dist 的 CommonJS 入口。这里集中校验生成物，
 * 避免安装缓存悄悄退回到仓库的 TypeScript 源码或 tsx。
 */
export function resolveReleaseRuntime(pluginRoot, distributionDirectory) {
  assertSupportedNodeRuntime();
  const root = distributionDirectory ?? join(pluginRoot, "runtime", "dist");
  const release = {
    root,
    manifest: join(root, "manifest.json"),
    runtimeEntry: join(root, "runtime.cjs"),
    mcpEntry: join(root, "mcp.cjs"),
    remotionEntry: join(root, "remotion", "render-entry.cjs"),
    webEntry: join(root, "web", "index.html")
  };
  for (const [label, path] of Object.entries(release)) {
    if (label !== "root" && !existsSync(path)) {
      throw new Error(`插件发行物缺少 ${label}：${path}。请在 VideoFlowCut 仓库根目录执行 npm run plugin:build 后重新安装插件。`);
    }
  }
  try {
    const manifest = JSON.parse(readFileSync(release.manifest, "utf8"));
    const pluginManifest = JSON.parse(readFileSync(join(pluginRoot, ".codex-plugin", "plugin.json"), "utf8"));
    if (manifest?.schemaVersion !== 2 || manifest?.format !== "commonjs" || manifest?.nodeRuntime !== ">=22.5.0"
      || typeof manifest?.pluginVersion !== "string" || manifest.pluginVersion.trim().length === 0
      || manifest.pluginVersion !== pluginManifest?.version || !isReleaseId(manifest?.releaseId)) {
      throw new Error("manifest 内容不兼容");
    }
    if (manifest.releaseId !== calculateReleaseId(root, manifest.pluginVersion)) {
      throw new Error("manifest Release ID 与实际发行产物摘要不一致");
    }
    release.releaseId = manifest.releaseId;
  } catch (error) {
    throw new Error(`插件发行 Runtime manifest 无效：${error instanceof Error ? error.message : String(error)}。请重新执行 npm run plugin:build。`);
  }
  return release;
}

/**
 * 发行代码已打包为 CommonJS；第三方运行依赖仍复用当前仓库 npm install 的产物。
 * NODE_PATH 只补入本仓库 node_modules，不覆盖调用方原有的解析目录。
 */
export function releaseNodePath(repoRoot, inheritedNodePath = process.env.NODE_PATH) {
  const dependencies = join(repoRoot, "node_modules");
  if (!existsSync(dependencies)) {
    throw new Error("VideoFlowCut 运行依赖尚未安装。请先在仓库根目录执行 npm install。");
  }
  return [...new Set([dependencies, ...(inheritedNodePath ?? "").split(delimiter).filter(Boolean)])].join(delimiter);
}

export function readOption(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}
