import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { McpCapabilityGroup } from "@videocut/project-overview";

const groups = {
  overview: { name: "项目总览", description: "读取本文件汇总的配置、流程、关键入口和 MCP 目录。" },
  project: { name: "项目与协作", description: "创建和定位项目、读取 Revision 与故事、打开工作台、管理 Codex 工作单和平台修复交接。" },
  assets: { name: "素材与来源", description: "浏览、导入、检验、搜索、获取素材，并保留来源和需求事实。" },
  speech: { name: "转写、语音与声音", description: "处理转写、语义脚本、语音合成与对齐、字幕、对白和 BGM/SFX。" },
  presenter: { name: "人物口播主线", description: "组装 A-roll、人物场景和人物语音时间线。" },
  explainer: { name: "视觉解释片", description: "管理叙事地图、证据采集和 Explainer Scene 程序。" },
  vlog_multicam: { name: "Vlog 与多机位", description: "分析实拍事件、镜头选择与音乐节拍，并同步、验证和编译多机位节目。" },
  generation_actor: { name: "生成与人物能力", description: "提交音乐、视频与数字人物任务，并管理可验证的人物能力和表演记录。" },
  timeline_visuals: { name: "场景、视觉与时间线", description: "创建场景、管理视觉处理、Cutaway、效果和时间线位置，并请求轻量预览。" },
  production_quality: { name: "生产与质量", description: "记录创作决定，运行生产流程，读取技能交接、图结构和连续预览审片证据。" },
  delivery: { name: "交付与异步任务", description: "提交导出、执行渲染预检、读取和审核 Artifact、批准交付并跟踪任务。" }
} as const;

type GroupId = keyof typeof groups;
export type ToolRegistrar = Pick<McpServer, "registerTool">;
export type McpToolGroups = Record<GroupId, ToolRegistrar>;

export function createToolGroups(server: McpServer) {
  const names = new Set<string>();
  const catalog: McpCapabilityGroup[] = [];
  const registrations = {} as McpToolGroups;
  for (const id of Object.keys(groups) as GroupId[]) {
    const tools: string[] = [];
    catalog.push({ id, ...groups[id], tools });
    registrations[id] = {
      registerTool(name, config, handler) {
        if (names.has(name)) throw new Error(`MCP 工具重复注册：${name}`);
        const tool = server.registerTool(name, config, handler);
        names.add(name);
        tools.push(name);
        return tool;
      }
    };
  }
  return { registrations, catalog };
}
