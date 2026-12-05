import { delimiter, join } from "node:path";

/**
 * 这是面向项目维护者的单一阅读入口：只保留配置、顶层流程、关键类名和 MCP 能力目录。
 * 具体的 HTTP、数据库、渲染和 Provider 实现仍留在各自模块，避免把内部细节重复维护一份。
 */

export const RUNTIME_CONFIG_DEFAULTS = {
  workspaceDirectoryName: "workspace", // 未设置工作区时，在当前目录下使用的子目录名。
  serverHost: "127.0.0.1", // 默认仅监听本机，避免开发服务意外暴露到局域网。
  serverPort: 3100, // Server 与本地 Runtime 默认使用的 API 端口。
  webOrigin: "http://127.0.0.1:5173", // Vite 开发工作台的默认来源地址。
  logLevel: "info", // 未配置日志级别时的 Fastify 日志详细程度。
  bridgeApiBaseUrl: "http://127.0.0.1:8188/comfyui-bridge/v2", // ComfyUI Bridge 的默认 HTTP API 根地址。
  maxAssetDownloadBytes: 512 * 1024 * 1024, // 普通素材下载的最大文件体积：512 MB。
  maxWikimediaDownloadBytes: 256 * 1024 * 1024, // Wikimedia Commons 素材下载的最大文件体积：256 MB。
  maxGeneratedVideoBytes: 512 * 1024 * 1024, // Bridge 生成视频下载的最大文件体积：512 MB。
  runtimeId: "manual", // 未由插件启动时，标识当前 Runtime 为手工启动实例。
  releaseId: "manual" // 未由插件发行启动时，标识 MCP 与 Runtime 未绑定正式发行物。
} as const;

export type RuntimeEnvironment = Record<string, string | undefined>;

/**
 * 运行时真正使用的 Node 配置。调用 readRuntimeConfig() 时才读取环境变量，
 * 因此测试或插件启动器在导入模块后修改环境变量仍保持原先的行为。
 */
export interface RuntimeConfig {
  /** 动效缓存限额是同时驻留量，不是作品累计处理量。 */
  motion: { frameCacheBytes: number; scratchBytes: number; diskReserveBytes: number; frameTimeoutMs: number; renderConcurrency: 1 | 2 | 4; renderConcurrencySource: "default" | "environment" };
  /** 项目文件、数据库、受管素材和导出产物的根目录。 */
  workspace: {
    /** 当前实际使用的工作区绝对路径。 */
    root: string;
  };
  /** HTTP Server 和 Web 工作台之间的连接配置。 */
  http: {
    /** Server 监听的网络地址。 */
    host: string;
    /** Server 监听的网络端口。 */
    port: number;
    /** 允许访问 Server 的 Web 工作台来源地址。 */
    webOrigin: string;
    /** 是否由 Server 直接托管已构建的 Web 静态文件。 */
    serveWeb: boolean;
    /** Fastify 日志级别。 */
    logLevel: string;
  };
  /** 与 ComfyUI Bridge 通信的入口配置。 */
  bridge: {
    /** Bridge HTTP API 根地址。 */
    apiBaseUrl: string;
  };
  /** 冻结到分析 Job 的外部 HTTP 配置；不管理模型进程。 */
  semantic: {
    videoWorkflowId: string;
    audioWorkflowId: string;
    imageWorkflowId: string;
    embeddingWorkflowId: string;
    modelRevision: string;
    embeddingRevision: string;
  };
  /** 第三方素材 Provider 的可选凭据；总览只显示是否已配置。 */
  providers: {
    /** 可选 yt-dlp 可执行路径；缺省使用 python -m yt_dlp。 */
    youtubeDownloaderPath?: string;
  };
  /** 下载外部或生成素材时的文件大小保护阈值。 */
  downloads: {
    /** 普通 Provider 素材的最大下载字节数。 */
    maxAssetBytes: number;
    /** Wikimedia Commons 素材的最大下载字节数。 */
    maxWikimediaBytes: number;
    /** Bridge 返回生成视频的最大下载字节数。 */
    maxGeneratedVideoBytes: number;
  };
  /** 本机音效库只允许通过这些受控根目录被 MCP 浏览和导入。 */
  localSoundEffects: {
    /** 由系统路径分隔符分隔的根目录；空数组表示未配置。 */
    roots: string[];
  };
  /** 插件发行版 Runtime 和 Remotion 渲染器的可选路径与实例信息。 */
  runtime: {
    /** 插件发行 Runtime 的根目录。 */
    distributionDirectory?: string;
    /** Runtime 内部控制令牌；只能以“是否已配置”对外展示。 */
    runtimeToken?: string;
    /** 用于识别当前 Runtime 实例的名称。 */
    runtimeId: string;
    /** 当前 Runtime / MCP 应共同持有的不可伪造发行版本标识。 */
    releaseId: string;
    /** 已构建 Web 静态文件的目录。 */
    webRoot?: string;
    /** 发行版 Remotion 渲染入口。 */
    remotionEntry?: string;
    /** Remotion 额外查找依赖的 node_modules 目录。 */
    nodeModules?: string;
    /** 切换前已准备并启动验证的浏览器，不从插件目录临时下载。 */
    browserExecutable?: string;
    /** 开发态 Render Worker 的源码根目录。 */
    renderSourceRoot?: string;
    /** 开发态 Remotion Contracts 的入口文件。 */
    remotionContractsEntry?: string;
  };
}

export interface ReadRuntimeConfigOptions {
  /** 供测试注入；生产默认读取 process.env。 */
  environment?: RuntimeEnvironment;
  /** 供测试注入；生产默认读取 process.cwd()。 */
  cwd?: string;
}

function configuredPathRoots(value: string | undefined): string[] {
  return value?.split(delimiter).map((entry) => entry.trim()).filter(Boolean) ?? [];
}

/** 集中读取所有 Node 端运行配置，不在这里校验 Provider 或启动外部服务。 */
export function readRuntimeConfig(options: ReadRuntimeConfigOptions = {}): RuntimeConfig {
  const environment = options.environment ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const motionLimit = (raw: string | undefined, key: string, fallback: number, multiplier = 1) => {
    const value = Number(raw ?? fallback);
    if (!Number.isSafeInteger(value) || value <= 0 || !Number.isSafeInteger(value * multiplier)) throw new Error(`动效配置 ${key} 必须为正安全整数`);
    return value * multiplier;
  };
  const renderConcurrency = Number(environment.VIDEOFLOWCUT_MOTION_RENDER_CONCURRENCY ?? 2);
  if (renderConcurrency !== 1 && renderConcurrency !== 2 && renderConcurrency !== 4) throw new Error("动效配置 VIDEOFLOWCUT_MOTION_RENDER_CONCURRENCY 必须为 1、2 或 4");
  return {
    motion: {
      frameCacheBytes: motionLimit(environment.VIDEOFLOWCUT_MOTION_FRAME_CACHE_MIB, "VIDEOFLOWCUT_MOTION_FRAME_CACHE_MIB", 256, 1024 * 1024),
      scratchBytes: motionLimit(environment.VIDEOFLOWCUT_MOTION_SCRATCH_MIB, "VIDEOFLOWCUT_MOTION_SCRATCH_MIB", 512, 1024 * 1024),
      diskReserveBytes: motionLimit(environment.VIDEOFLOWCUT_MOTION_DISK_RESERVE_MIB, "VIDEOFLOWCUT_MOTION_DISK_RESERVE_MIB", 1024, 1024 * 1024),
      frameTimeoutMs: motionLimit(environment.VIDEOFLOWCUT_MOTION_FRAME_TIMEOUT_MS, "VIDEOFLOWCUT_MOTION_FRAME_TIMEOUT_MS", 12000),
      renderConcurrency,
      renderConcurrencySource: environment.VIDEOFLOWCUT_MOTION_RENDER_CONCURRENCY === undefined ? "default" : "environment"
    },
    workspace: {
      root: environment.VIDEOCUT_WORKSPACE ?? join(cwd, RUNTIME_CONFIG_DEFAULTS.workspaceDirectoryName)
    },
    http: {
      host: environment.HOST ?? RUNTIME_CONFIG_DEFAULTS.serverHost,
      port: Number(environment.PORT ?? RUNTIME_CONFIG_DEFAULTS.serverPort),
      webOrigin: environment.WEB_ORIGIN ?? RUNTIME_CONFIG_DEFAULTS.webOrigin,
      serveWeb: environment.SERVE_WEB === "true",
      logLevel: environment.LOG_LEVEL ?? RUNTIME_CONFIG_DEFAULTS.logLevel
    },
    bridge: {
      apiBaseUrl: environment.COMFYUI_BRIDGE_URL ?? RUNTIME_CONFIG_DEFAULTS.bridgeApiBaseUrl
    },
    semantic: {
      videoWorkflowId: environment.VIDEOCUT_VIDEO_ANALYSIS_WORKFLOW_ID ?? "ee8e9c17-bd16-566f-ad2d-a7ec239bf4b8",
      audioWorkflowId: environment.VIDEOCUT_AUDIO_ANALYSIS_WORKFLOW_ID ?? "863d530d-8066-52b2-a59d-de4301f41013",
      imageWorkflowId: environment.VIDEOCUT_IMAGE_ANALYSIS_WORKFLOW_ID ?? "d8bc75ad-5737-5d68-b9fd-44739c4700df",
      embeddingWorkflowId: environment.VIDEOCUT_EMBEDDING_WORKFLOW_ID ?? "15904667-24ab-5e91-bc56-19ee2ad9eb4f",
      modelRevision: environment.VIDEOCUT_ANALYSIS_MODEL_REVISION ?? "073dbbc8c5bc0af2d789e1ce12e7c17a6be746e1",
      embeddingRevision: environment.VIDEOCUT_EMBEDDING_MODEL_REVISION ?? "97b0c614be4d77ee51c0cef4e5f07c00f9eb65b3"
    },
    providers: {
      youtubeDownloaderPath: environment.VIDEOCUT_YT_DLP_PATH?.trim() || undefined,
    },
    downloads: {
      maxAssetBytes: Number(environment.VIDEOCUT_MAX_ASSET_DOWNLOAD_BYTES ?? RUNTIME_CONFIG_DEFAULTS.maxAssetDownloadBytes),
      maxWikimediaBytes: Number(environment.VIDEOCUT_MAX_WIKIMEDIA_DOWNLOAD_BYTES ?? RUNTIME_CONFIG_DEFAULTS.maxWikimediaDownloadBytes),
      maxGeneratedVideoBytes: Number(environment.VIDEOCUT_MAX_GENERATED_VIDEO_BYTES ?? RUNTIME_CONFIG_DEFAULTS.maxGeneratedVideoBytes)
    },
    localSoundEffects: {
      roots: configuredPathRoots(environment.VIDEOFLOWCUT_SFX_ROOTS)
    },
    runtime: {
      distributionDirectory: environment.VIDEOFLOWCUT_RUNTIME_DIST,
      runtimeToken: environment.VIDEOFLOWCUT_RUNTIME_TOKEN,
      runtimeId: environment.VIDEOFLOWCUT_RUNTIME_ID ?? RUNTIME_CONFIG_DEFAULTS.runtimeId,
      releaseId: environment.VIDEOFLOWCUT_RELEASE_ID ?? RUNTIME_CONFIG_DEFAULTS.releaseId,
      webRoot: environment.VIDEOFLOWCUT_WEB_ROOT,
      remotionEntry: environment.VIDEOFLOWCUT_REMOTION_ENTRY,
      nodeModules: environment.VIDEOFLOWCUT_NODE_MODULES,
      browserExecutable: environment.VIDEOFLOWCUT_BROWSER_EXECUTABLE,
      renderSourceRoot: environment.VIDEOFLOWCUT_RENDER_SOURCE_ROOT,
      remotionContractsEntry: environment.VIDEOFLOWCUT_REMOTION_CONTRACTS_ENTRY
    }
  };
}

/**
 * 插件发行 Runtime 才需要补齐三条发行路径。集中在这里可让启动入口不再散落
 * process.env 读写；未设置时严格保持原来的“不覆盖调用方显式配置”行为。
 */
export function applyReleaseRuntimeDefaults(
  releaseDirectory?: string,
  environment: RuntimeEnvironment = process.env
): RuntimeConfig {
  const distributionDirectory = environment.VIDEOFLOWCUT_RUNTIME_DIST ?? releaseDirectory;
  if (distributionDirectory) {
    environment.VIDEOFLOWCUT_RUNTIME_DIST ??= distributionDirectory;
    environment.VIDEOFLOWCUT_WEB_ROOT ??= join(distributionDirectory, "web");
    environment.VIDEOFLOWCUT_REMOTION_ENTRY ??= join(distributionDirectory, "remotion", "render-entry.cjs");
  }
  return readRuntimeConfig({ environment });
}

/** Node 服务、Worker 与发行 Runtime 的环境变量目录；敏感值只展示“是否已配置”。 */
export const NODE_RUNTIME_CONFIGURATION_CATALOG = [
  {
    key: "VFC_FFMPEG", group: "参考对照", scope: "Server 进程",
    source: "apps/server/src/render-reference-comparison.ts", defaultValue: "ffmpeg", description: "参考对照渲染使用的 FFmpeg 命令。"
  },
  { key: "ATTENTION_INSTALLED_PLUGIN", group: "开发验收", description: "部署验收脚本显式指定的已安装插件目录" },
  { key: "VFC_TEST_RELEASE_DIR", group: "开发验收", description: "隔离发行测试使用的候选目录；不改变生产启动器的发行路径" },
  { key: "ATTENTION_VERIFY_EXISTING", group: "开发验收", description: "候选诊断脚本仅核验已有结果，不创建验收样本", defaultValue: "0" },
  // 工作区：所有项目级持久化数据的落盘位置。
  { key: "VIDEOCUT_WORKSPACE", group: "工作区", description: "项目数据库、素材与导出目录", defaultValue: "<cwd>/workspace" },
  // HTTP：本地 Server、Web 工作台与日志的连接配置。
  { key: "HOST", group: "HTTP", description: "Server 与 Runtime 监听地址", defaultValue: RUNTIME_CONFIG_DEFAULTS.serverHost },
  { key: "PORT", group: "HTTP", description: "Server 与 Runtime 监听端口", defaultValue: String(RUNTIME_CONFIG_DEFAULTS.serverPort) },
  { key: "WEB_ORIGIN", group: "HTTP", description: "开发态 Web 工作台地址", defaultValue: RUNTIME_CONFIG_DEFAULTS.webOrigin },
  { key: "VIDEOFLOWCUT_RUNTIME_ORIGIN", group: "HTTP", description: "插件启动器传入的实际 Runtime 地址，用于案例库播放链接" },
  { key: "SERVE_WEB", group: "HTTP", description: "Server 是否托管静态 Web 产物", defaultValue: "false" },
  { key: "LOG_LEVEL", group: "HTTP", description: "Fastify 日志级别", defaultValue: RUNTIME_CONFIG_DEFAULTS.logLevel },
  // Bridge：所有 ComfyUI Bridge HTTP 调用共用的地址。
  { key: "COMFYUI_BRIDGE_URL", group: "Bridge", description: "ComfyUI Bridge HTTP API 根地址", defaultValue: RUNTIME_CONFIG_DEFAULTS.bridgeApiBaseUrl },
  { key: "VIDEOCUT_VIDEO_ANALYSIS_WORKFLOW_ID", group: "素材理解", description: "外部视频原声理解工作流" },
  { key: "VIDEOCUT_AUDIO_ANALYSIS_WORKFLOW_ID", group: "素材理解", description: "外部原生音频理解工作流" },
  { key: "VIDEOCUT_IMAGE_ANALYSIS_WORKFLOW_ID", group: "素材理解", description: "外部图片及页面理解工作流" },
  { key: "VIDEOCUT_EMBEDDING_WORKFLOW_ID", group: "素材理解", description: "外部文本向量工作流" },
  { key: "VIDEOCUT_ANALYSIS_MODEL_REVISION", group: "素材理解", description: "观察模型版本，隔离分析缓存" },
  { key: "VIDEOCUT_EMBEDDING_MODEL_REVISION", group: "素材理解", description: "向量模型版本，隔离语义索引" },
  // Provider：第三方素材服务的凭据；密钥不会出现在项目总览响应中。
  { key: "HTTP_PROXY", group: "网络", description: "外部素材 HTTP 代理，可包含凭据", sensitive: true },
  { key: "HTTPS_PROXY", group: "网络", description: "外部素材 HTTPS 代理，可包含凭据", sensitive: true },
  { key: "NO_PROXY", group: "网络", description: "代理排除地址；本地 API 始终直连" },
  { key: "VIDEOCUT_YT_DLP_PATH", group: "Provider", description: "可选 yt-dlp 可执行文件路径；缺省使用 python -m yt_dlp，须安装 yt-dlp[default] 并提供 Node 与 FFmpeg" },
  { key: "PEXELS_API_KEY", group: "Provider", description: "Pexels 官方视频 API 密钥；配置后启用视频检索与下载", sensitive: true },
  // 下载限制：防止单个外部文件异常占满工作区磁盘。
  { key: "VIDEOFLOWCUT_MOTION_FRAME_CACHE_MIB", group: "动效资源", description: "视频帧内存缓存目标（MiB），不是进程总内存限额", defaultValue: "256" },
  { key: "VIDEOFLOWCUT_MOTION_SCRATCH_MIB", group: "动效资源", description: "可回收视频解码缓存驻留限额（MiB）", defaultValue: "512" },
  { key: "VIDEOFLOWCUT_MOTION_DISK_RESERVE_MIB", group: "动效资源", description: "动效任务磁盘安全余量（MiB）", defaultValue: "1024" },
  { key: "VIDEOFLOWCUT_MOTION_FRAME_TIMEOUT_MS", group: "动效资源", description: "单帧无完成超时（毫秒），不限制作品总时长", defaultValue: "12000" },
  { key: "VIDEOFLOWCUT_MOTION_RENDER_CONCURRENCY", group: "动效资源", description: "同一动效任务的浏览器分路数，支持 1、2、4；共用视频缓存与任务预算", defaultValue: "2" },
  { key: "VIDEOCUT_MAX_ASSET_DOWNLOAD_BYTES", group: "下载限制", description: "普通 Provider 素材下载上限", defaultValue: String(RUNTIME_CONFIG_DEFAULTS.maxAssetDownloadBytes) },
  { key: "VIDEOCUT_MAX_WIKIMEDIA_DOWNLOAD_BYTES", group: "下载限制", description: "Wikimedia Commons 下载上限", defaultValue: String(RUNTIME_CONFIG_DEFAULTS.maxWikimediaDownloadBytes) },
  { key: "VIDEOCUT_MAX_GENERATED_VIDEO_BYTES", group: "下载限制", description: "Bridge 生成视频下载上限", defaultValue: String(RUNTIME_CONFIG_DEFAULTS.maxGeneratedVideoBytes) },
  // 本地声音资产只接受白名单根目录；MCP 从不接收自由绝对路径来绕过该限制。
  { key: "VIDEOFLOWCUT_SFX_ROOTS", group: "本地音效", description: "本地音效根目录，多个目录用当前系统路径分隔符分开", defaultValue: "（未配置）" },
  // 发行 Runtime：插件打包版本定位 Web、Remotion 与开发回退路径所需的信息。
  { key: "PATH", group: "系统依赖", description: "实际FFmpeg等程序的搜索路径；只公开配置名，不输出环境值" },
  { key: "PATHEXT", group: "系统依赖", description: "Windows实际可执行文件扩展名解析；只公开配置名" },
  { key: "VIDEOFLOWCUT_RUNTIME_DIST", group: "发行 Runtime", description: "插件发行运行时目录；受管字体只从其中fonts目录读取，不读取系统目录或任意字体URL" },
  { key: "VIDEOFLOWCUT_WEB_ROOT", group: "发行 Runtime", description: "静态 Web 产物目录" },
  { key: "VIDEOFLOWCUT_REMOTION_ENTRY", group: "发行 Runtime", description: "发行版 Remotion 入口" },
  { key: "VIDEOFLOWCUT_NODE_MODULES", group: "发行 Runtime", description: "Remotion 打包时额外查找的 node_modules 目录" },
  { key: "VIDEOFLOWCUT_BROWSER_EXECUTABLE", group: "发行 Runtime", description: "部署前已准备并验证的渲染浏览器绝对路径" },
  { key: "VIDEOFLOWCUT_RENDER_SOURCE_ROOT", group: "发行 Runtime", description: "开发态 Render Worker 源码根目录" },
  { key: "VIDEOFLOWCUT_REMOTION_CONTRACTS_ENTRY", group: "发行 Runtime", description: "开发态 Remotion Contracts 入口" },
  { key: "VIDEOFLOWCUT_RUNTIME_TOKEN", group: "发行 Runtime", description: "Runtime 内部控制接口令牌", sensitive: true },
  { key: "VIDEOFLOWCUT_RUNTIME_ID", group: "发行 Runtime", description: "Runtime 实例标识", defaultValue: RUNTIME_CONFIG_DEFAULTS.runtimeId },
  { key: "VIDEOFLOWCUT_RELEASE_ID", group: "发行 Runtime", description: "Runtime 与 MCP 必须一致的发行版本标识", defaultValue: RUNTIME_CONFIG_DEFAULTS.releaseId }
] as const;

/**
 * 浏览器配置只在 Vite 构建或浏览器运行时读取。它列在总览中供维护者查看，
 * 但 project-overview 不会被 Web 打包入口导入，避免把 Node 依赖带进浏览器。
 */
export const WEB_CONFIGURATION_CATALOG = [
  // 浏览器向 Server 请求 API 的地址；开发、生产默认值不同。
  {
    key: "VITE_API_BASE",
    group: "Web API",
    scope: "浏览器构建时环境变量",
    source: "apps/web/src/api.ts",
    description: "Web 工作台请求 API 的基础地址；开发态默认 http://127.0.0.1:3100，生产态默认当前页面来源。"
  },
  // Vite 自带的构建环境标记，不是项目维护者手动设置的变量。
  {
    key: "DEV",
    group: "Web API",
    scope: "Vite 内置浏览器标记",
    source: "apps/web/src/api.ts",
    description: "判断当前是否为 Vite 开发态；它不是用户设置的环境变量。"
  },
  // 本地 Vite 工作台的固定监听地址，方便一眼查到开发访问入口。
  {
    key: "vite.server.host",
    group: "Vite 开发服务",
    scope: "固定开发配置",
    source: "apps/web/vite.config.ts",
    description: "Vite 开发服务监听地址；当前不是环境变量。",
    defaultValue: "127.0.0.1"
  },
  // 本地 Vite 工作台的固定监听端口。
  {
    key: "vite.server.port",
    group: "Vite 开发服务",
    scope: "固定开发配置",
    source: "apps/web/vite.config.ts",
    description: "Vite 开发服务监听端口；当前不是环境变量。",
    defaultValue: "5173"
  }
] as const;

/** 插件启动器自己的配置不会传给浏览器，也不会改变 Server 的 HOST / PORT 含义。 */
export const PLUGIN_LAUNCHER_CONFIGURATION_CATALOG = [
  {
    key: "CODEX_HOME", group: "插件部署", scope: "部署脚本进程",
    source: "scripts/deploy-plugin.mjs", description: "定位用户配置；缺省使用当前用户的 .codex 目录。"
  },
  // 插件启动器需先定位宿主仓库，再启动相应 Runtime。
  {
    key: "VIDEOFLOWCUT_REPO_ROOT",
    group: "插件启动器",
    scope: "Node 启动器环境变量或 --repo-root 参数",
    source: "plugins/videoflowcut/scripts/runtime-launcher.mjs",
    description: "定位宿主仓库；未设置时依次尝试发行指针和插件相对目录。"
  },
  // 插件 Runtime 独立于 Vite 的对外服务端口。
  {
    key: "VIDEOFLOWCUT_PORT",
    group: "插件启动器",
    scope: "Node 启动器环境变量或 --port 参数",
    source: "plugins/videoflowcut/scripts/runtime-launcher.mjs",
    description: "插件 Runtime 端口，必须是 1024 到 65535 的整数。",
    defaultValue: "3100"
  },
  // Node 的依赖查找路径；启动器会在保留现有值的前提下追加项目依赖目录。
  {
    key: "NODE_PATH",
    group: "插件启动器",
    scope: "Node 继承环境变量",
    source: "plugins/videoflowcut/scripts/repo-root.mjs",
    description: "发行 Runtime 与 MCP 启动器用于定位宿主仓库 node_modules；会保留原有路径并追加仓库依赖路径。"
  },
  {
    key: "OD_DATA_DIR",
    group: "画面模块",
    scope: "画面模块数据目录环境变量",
    source: "plugins/videoflowcut/scripts/open-design-mcp-launcher.mjs",
    description: "指定画面模块的数据目录；未设置时优先使用插件登记的目录，否则使用画面模块自身的默认目录。"
  },
  {
    key: "VIDEOFLOWCUT_OD_NAMESPACE",
    group: "画面模块",
    scope: "画面模块启动与状态查询环境变量",
    source: "plugins/videoflowcut/scripts/open-design-mcp-launcher.mjs",
    description: "区分画面服务实例；隔离测试可使用不同标识。",
    defaultValue: "videoflowcut"
  }
] as const;

/** 真实服务不会读取该变量；它只用于手工触发阶段 1 live E2E 的隔离工作区。 */
export const EVALUATION_CONFIGURATION_CATALOG = [
  {
    key: "APPDATA", group: "Windows 开发验证", scope: "宿主环境",
    source: "scripts/production-coordinator.eval.mjs", description: "定位 Windows 用户级 Codex CLI 安装。"
  },
  {
    key: "VFC_CODEX_CLI_JS", group: "开发验证", scope: "评测脚本进程",
    source: "scripts/production-coordinator.eval.mjs", description: "显式指定评测所用的 Codex CLI 入口。"
  },
  {
    key: "VFC_TEST_RENAME_MARKER",
    group: "本地 E2E",
    scope: "plugins/videoflowcut/scripts/open-design-e2e.mjs",
    description: "隔离测试注入一次临时文件占用时使用的标记路径。"
  },
  {
    key: "VIDEOCUT_AUDIT_SOURCE_ENTRY",
    group: "渲染回归审计",
    scope: "scripts/render-snapshot-regression.e2e.ts",
    source: "scripts/render-snapshot-regression.e2e.ts",
    description: "仅手动回归脚本使用；值为 1 时验证源码入口，不改变正式 Runtime 配置。"
  },
  {
    key: "VIDEOCUT_AUDIT_CONCURRENCY",
    group: "渲染回归审计",
    scope: "scripts/render-snapshot-regression.e2e.ts",
    source: "scripts/render-snapshot-regression.e2e.ts",
    description: "仅控制手动渲染审计的并发，默认 1；不是生产 Worker 配置。"
  },
  // 该变量只影响手工 live E2E，不会改变普通项目的生产工作区。
  {
    key: "VIDEOCUT_LIVE_WORKSPACE",
    group: "本地 E2E",
    scope: "scripts/presenter-stage1-live.e2e.ts",
    source: "scripts/presenter-stage1-live.e2e.ts",
    description: "阶段 1 live E2E 的临时工作区；未设置时脚本自行创建临时目录。"
  }
] as const;

/**
 * 全仓库显式环境变量和固定 Web 配置的唯一可读目录。
 * 静态测试会将实际访问的 process.env / import.meta.env 名称与该目录逐项比对。
 */
export const RUNTIME_CONFIGURATION_CATALOG = [
  ...NODE_RUNTIME_CONFIGURATION_CATALOG,
  ...WEB_CONFIGURATION_CATALOG,
  ...PLUGIN_LAUNCHER_CONFIGURATION_CATALOG,
  ...EVALUATION_CONFIGURATION_CATALOG
] as const;

