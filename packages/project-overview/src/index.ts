import {
  readRuntimeConfig, type ReadRuntimeConfigOptions, RUNTIME_CONFIGURATION_CATALOG, NODE_RUNTIME_CONFIGURATION_CATALOG,
  WEB_CONFIGURATION_CATALOG, PLUGIN_LAUNCHER_CONFIGURATION_CATALOG, EVALUATION_CONFIGURATION_CATALOG
} from "./runtime-config.js";
export * from "./runtime-config.js";

export const CORE_PRODUCTION_FLOW = [
  // 第 1 步：把外部文件变成项目可追溯、可管理的素材记录。
  {
    step: 1,
    name: "素材读取",
    responsibility: "创建项目、导入受管素材、登记来源与媒体分析。",
    entryPoints: [
      { name: "EditingApplication", kind: "项目应用类" },
      { name: "AssetProviderRegistry", kind: "素材 Provider 类" },
      { name: "ProjectRepository", kind: "持久化类" }
    ]
  },
  // 第 2 步：从音视频中提取事实，不在此阶段替用户做创作判断。
  {
    step: 2,
    name: "理解视频",
    responsibility: "转写、素材审阅、Vlog 事件分析或多机位同步，形成可追溯事实。",
    entryPoints: [
      { name: "FunASRService", kind: "转写服务类" },
      { name: "EditingApplication", kind: "项目应用类" }
    ]
  },
  // 第 3 步：依据已确认的事实形成故事与视觉计划。
  {
    step: 3,
    name: "导演规划",
    responsibility: "由主工作流组织故事、场景、人物、视觉处理和素材需求。",
    entryPoints: [{ name: "EditingApplication", kind: "项目应用类" }]
  },
  // 第 4 步：把计划编译为实际时间线、声音和视觉内容。
  {
    step: 4,
    name: "成片生产",
    responsibility: "编译时间线、语音、字幕、音频、效果、人物或生成素材。",
    entryPoints: [
      { name: "EditingApplication", kind: "项目应用类" },
      { name: "OmniVoiceSegmentService", kind: "语音服务类" },
      { name: "ComfyUIBridgeClient", kind: "Bridge 客户端类" },
      { name: "RevisionRenderer", kind: "渲染器类" }
    ]
  },
  // 第 5 步：通过真实预览和门禁后，固定为可交付的导出文件。
  {
    step: 5,
    name: "预览与交付",
    responsibility: "真实预览、质量审查、渲染预检、导出 Artifact 与批准。",
    entryPoints: [
      { name: "EditingApplication", kind: "项目应用类" },
      { name: "evaluateQuality", kind: "质量函数" },
      { name: "RevisionRenderer", kind: "渲染器类" }
    ]
  }
] as const;

/** 只列真实公开类、函数或 SDK 入口，帮助阅读，不把用户带入内部文件或具体算法。 */
export const KEY_APPLICATION_ENTRIES = [
  { name: "EditingApplication", kind: "项目类", responsibility: "项目 Revision、创作对象和业务命令的统一门面", module: "@videocut/application" },
  { name: "ProjectRepository", kind: "持久化类", responsibility: "SQLite 项目、Revision、任务与导出记录的持久化", module: "@videocut/application" },
  { name: "AssetProviderRegistry", kind: "素材 Provider 类", responsibility: "素材搜索、候选审阅和受管下载 Provider 的目录", module: "@videocut/acquisition" },
  { name: "ComfyUIBridgeClient", kind: "Bridge 客户端类", responsibility: "动态读取 ComfyUI Workflow Schema 并提交 Bridge 任务", module: "@videocut/bridge" },
  { name: "FunASRService", kind: "转写服务类", responsibility: "转写与时间信息的服务边界", module: "@videocut/speech" },
  { name: "SourceCaptionAlignmentService", kind: "原声字幕服务类", responsibility: "使用 Provider 段级时间证据，自动生成一段一屏的默认字幕 Program；内部 token 仅用于校验和异常重分屏", module: "@videocut/speech" },
  { name: "OmniVoiceSegmentService", kind: "语音服务类", responsibility: "段级语音合成与真实音频时长校验", module: "@videocut/speech" },
  { name: "RevisionRenderer", kind: "渲染器类", responsibility: "Preview、Render Preflight 与导出渲染", module: "Render Worker" },
  { name: "evaluateQuality", kind: "函数", responsibility: "质量规则、审片结论与交付门禁", module: "@videocut/quality" },
  { name: "McpServer", kind: "SDK 类", responsibility: "为 Codex 注册工具的协议适配层", module: "@modelcontextprotocol/sdk/server/mcp.js" }
] as const;

export interface McpCapabilityGroup {
  /** 稳定的分组标识，供测试和程序定位。 */
  id: string;
  /** 显示给用户的能力分组名称。 */
  name: string;
  /** 用一句话说明该分组解决的业务问题。 */
  description: string;
  /** 属于该分组的真实 MCP 工具名；由实际注册结果生成。 */
  tools: readonly string[];
}

/** MCP 的连接入口只保留协议和公开名称；业务工具的内部实现不在总览展开。 */
export const MCP_SERVER_DESCRIPTOR = {
  name: "video-editor-mcp", // Codex 配置中注册的 MCP Server 名称。
  transport: "stdio", // 当前通过标准输入输出与 Codex 通信，不开放额外网络端口。
  entry: "video-editor-mcp 模块", // 启动 MCP Server 的应用模块名称。
  overviewTool: "read_project_overview" // 用于读取本总览的只读 MCP 工具。
} as const;

/** 返回给 MCP 的安全总览：可读配置不泄漏密钥，且不会执行任何剪辑、转写或渲染。 */
export function getProjectOverview(options: ReadRuntimeConfigOptions = {}, mcpCapabilityGroups: readonly McpCapabilityGroup[] = []) {
  const config = readRuntimeConfig(options);
  return {
    title: "VideoFlowCut 项目总览", // MCP 返回对象的显示标题。
    configuration: {
      workspaceRoot: config.workspace.root, // 当前项目实际写入磁盘的根目录。
      http: config.http, // Server、Web 工作台和日志配置。
      bridge: config.bridge, // ComfyUI Bridge 的安全地址信息。
      semantic: config.semantic,
      downloads: config.downloads, // 外部素材和生成文件的下载上限。
      motion: config.motion, // 动效缓存驻留限额与磁盘安全余量。
      localSoundEffects: { roots: config.localSoundEffects.roots }, // 仅受控根目录可用于本地音效浏览和导入。
      providers: { requiresKey: false, sources: ["wikimedia-commons", "youtube", "mixkit", "mixkit_music", ...(process.env.PEXELS_API_KEY?.trim() ? ["pexels"] : [])], webResearch: "通过宿主浏览器使用公开网站搜索和阅读；选定网页、图片或 PDF 通过 acquire_source_material 取得" },
      runtime: {
        distributionDirectory: config.runtime.distributionDirectory, // 插件发行 Runtime 根目录。
        runtimeId: config.runtime.runtimeId, // 当前 Runtime 实例标识。
        releaseId: config.runtime.releaseId, // 当前 MCP/Runtime 应共同验证的发行版本。
        webRoot: config.runtime.webRoot, // 静态 Web 产物目录。
        remotionEntry: config.runtime.remotionEntry, // Remotion 渲染入口。
        nodeModulesConfigured: Boolean(config.runtime.nodeModules), // 仅提示是否配置额外依赖路径。
        renderSourceRoot: config.runtime.renderSourceRoot, // 开发态渲染源码目录。
        remotionContractsEntry: config.runtime.remotionContractsEntry, // 开发态渲染契约入口。
        runtimeTokenConfigured: Boolean(config.runtime.runtimeToken) // 仅提示内部令牌是否存在。
      }
    },
    configurationCatalog: {
      all: RUNTIME_CONFIGURATION_CATALOG, // 全部可见配置项的汇总目录。
      nodeRuntime: NODE_RUNTIME_CONFIGURATION_CATALOG, // Node Server、Worker、Runtime 的配置。
      web: WEB_CONFIGURATION_CATALOG, // 浏览器和 Vite 开发服务的配置。
      pluginLauncher: PLUGIN_LAUNCHER_CONFIGURATION_CATALOG, // 插件启动脚本的配置。
      evaluation: EVALUATION_CONFIGURATION_CATALOG // 仅测试脚本使用的配置。
    },
    coreProductionFlow: CORE_PRODUCTION_FLOW, // 用户只需按此顺序理解的五步生产链。
    keyApplicationEntries: KEY_APPLICATION_ENTRIES, // 每一步会接触到的真实公开入口。
    mcpServer: MCP_SERVER_DESCRIPTOR, // Codex 连接 MCP 时使用的协议入口。
    mcpCapabilityGroups // MCP 工具按业务能力归类后的目录。
  };
}
