import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { McpContext } from "./context.js";
import { createToolGroups } from "./tool-groups.js";
import { registerProjectTools } from "./project-tools.js";
import { registerAssetsTools } from "./assets-tools.js";
import { registerSpeechTools } from "./speech-tools.js";
import { registerCompositionTools } from "./composition-tools.js";
import { registerTimelineTools } from "./timeline-tools.js";
import { registerProductionTools } from "./production-tools.js";
import { registerReviewTools } from "./review-tools.js";
import { registerCoordinationTools } from "./coordination-tools.js";
import { registerJobsTools } from "./jobs-tools.js";

/** 源码和发行从同一入口注册。总览分组随真实登记生成。 */
export function registerMcpTools(server: McpServer, context: McpContext) {
  const { registrations, catalog } = createToolGroups(server);
  const { create_project, ...project } = registerProjectTools(registrations, context, catalog);
  const assets = registerAssetsTools(registrations, context);
  const speech = registerSpeechTools(registrations, context);
  registerCompositionTools(registrations, context);
  const timeline = registerTimelineTools(registrations, context);
  const production = registerProductionTools(registrations, context);
  const review = registerReviewTools(registrations, context);

  // 制作协调只收到各模块显式交出的可代办操作。
  registerCoordinationTools(registrations, context, { ...project, ...assets, ...speech, ...timeline, ...production, ...review },
    { createProject: create_project, trackJob: () => jobs.track_job });
  const jobs = registerJobsTools(registrations, context);
}
