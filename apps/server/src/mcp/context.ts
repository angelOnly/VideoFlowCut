import { createApplication } from "@videocut/application";
import { createDefaultAssetProviderRegistry } from "@videocut/acquisition";
import { DomainError } from "@videocut/domain";
import { readRuntimeConfig } from "@videocut/project-overview";
import { productionSkillsRoot } from "../production-briefs.js";

export function createMcpContext() {
  const runtimeConfig = readRuntimeConfig();

  const skillsRoot = productionSkillsRoot(runtimeConfig.runtime.distributionDirectory);

  const workspaceRoot = runtimeConfig.workspace.root;

  const webOrigin = runtimeConfig.http.webOrigin;

  const application = createApplication(workspaceRoot);

  const assetProviders = createDefaultAssetProviderRegistry();

  let targetProjectId: string | undefined;

  const projectIdFrom = (projectId?: string) => {
    const resolved = projectId ?? targetProjectId;
    if (!resolved) throw new DomainError("请先调用 target_project 或显式传入 project_id", "PROJECT_NOT_TARGETED");
    return resolved;
  };

  type RuntimeReleaseStatus = {
    status: "ready" | "stopping";
    runtimeId: string;
    releaseId: string;
    workers: { media: boolean; render: boolean };
  };

  /** Runtime 状态接口没有控制令牌；它只提供版本一致性所需的最小健康事实。 */
  async function readRuntimeReleaseStatus(): Promise<RuntimeReleaseStatus> {
    const endpoint = new URL("/api/runtime/status", `${webOrigin.replace(/\/$/u, "")}/`).toString();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3_000);
    try {
      const response = await fetch(endpoint, { signal: controller.signal });
      if (!response.ok) throw new DomainError(`Runtime 版本状态不可用（HTTP ${response.status}）`, "RUNTIME_RELEASE_UNAVAILABLE");
      const value = await response.json() as Partial<RuntimeReleaseStatus>;
      if ((value.status !== "ready" && value.status !== "stopping") || typeof value.runtimeId !== "string"
        || typeof value.releaseId !== "string" || typeof value.workers?.media !== "boolean"
        || typeof value.workers?.render !== "boolean") {
        throw new DomainError("Runtime 返回了无效的版本状态", "RUNTIME_RELEASE_STATUS_INVALID");
      }
      return value as RuntimeReleaseStatus;
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError(`无法连接 Runtime 版本状态：${error instanceof Error ? error.message : String(error)}`, "RUNTIME_RELEASE_UNAVAILABLE");
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * 真正改变工单部署状态前，MCP 与 Runtime 必须报告同一个发行摘要。
   * 这让旧会话即使还持有工具名，也不能为新版 Runtime 或候选版伪造“已部署”。
   */
  async function requireAlignedRuntimeRelease(): Promise<RuntimeReleaseStatus> {
    const runtime = await readRuntimeReleaseStatus();
    const mcpReleaseId = runtimeConfig.runtime.releaseId;
    if (runtime.releaseId !== mcpReleaseId) {
      throw new DomainError("当前 MCP 与 Runtime 不是同一发行版本；请重新部署并重新连接 MCP", "RUNTIME_RELEASE_MISMATCH");
    }
    if (runtime.status !== "ready" || !runtime.workers.media || !runtime.workers.render) {
      throw new DomainError("当前 Runtime 未完成 API、媒体 Worker 与渲染 Worker 健康检查", "RUNTIME_NOT_READY");
    }
    return runtime;
  }

  return { application, assetProviders, runtimeConfig, skillsRoot, workspaceRoot, webOrigin, projectIdFrom,
    readRuntimeReleaseStatus, requireAlignedRuntimeRelease,
    setTargetProject(projectId: string) { targetProjectId = projectId; }
  };
}

export type McpContext = ReturnType<typeof createMcpContext>;
