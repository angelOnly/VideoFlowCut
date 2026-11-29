---
name: project-basics
description: 在任何 VideoFlowCut 项目读写前建立完整运行合同：发现 MCP、定位 Project/Timeline/Revision、理解对象边界、处理并发与结果未知，并把结构、预览、最终文件和交付状态分开。
---

# 项目定位与操作边界

任何 VideoFlowCut 项目读写前，发现当前实际 MCP 工具及 Schema，读取已连接 Runtime 版本；用 `list_projects`、`target_project`、`read_project` 定位真实项目、Revision、Timeline、目标对象、素材与未结束 Job。不凭名字猜 ID，不因用户只改局部就新建整片。

用户指定使用当前仓库、跳过已安装插件时，由本地 MCP 客户端在仓库根目录以 `node --import tsx apps/server/src/mcp.ts` 启动源码 MCP，并通过 stdio 连接。发现当前工具和 Schema，调用 `read_runtime_release` 核对 MCP 与 Runtime 版本及相应 Worker 状态，再定位项目、Revision 和 ProductionRun。分派登记、研究交接、导演采用、制作提交、导出和审核沿该项目接口执行。连接或版本核对失败时，记录具体失败环节，继续可独立开展的创作工作。

完整无真人口播解说新片在派发首份正式工作前走[制作派工](../production-coordinator/references/source-dispatch.md)。主任务按用户已确定的制作规格建立或恢复项目和 Run，首票由制作聊天启动或续接主导演子代理。专业作者凭主导演签发的票在同一聊天中独立接件。`read_project` 的 `projectRoot` 指向报告实际保存目录，`snapshot.project.rootPath` 指向快照的素材目录。协调入口在写 Run 前核对两处是否属于任务指定的项目目录。其他尚无项目的范围由导演提出建项参数。恢复原任务优先续接原项目、当前稿和既有负责人。视频创作从[协调入口](../production-coordinator/SKILL.md)调度。

不熟悉对象关系或本次操作涉及依赖、就绪、stale 时，读取 [项目模型](references/project-model.md) 对应章节；Project、Sequence/Timeline、Asset、Story、Script、Scene、Cue 与 ExportArtifact 不混用。当前代码存在的能力不等于本会话已发布能力。

实际提交或 Job 恢复时，主任务读取 [写入与恢复](../production-coordinator/references/project-writes.md)。带当前 `base_revision_id`，写后读回版本、目标与影响；异步任务按其真实合同排序。结果未知先对账，不简单换版本或幂等键重放。

剪辑项目通过本次选定并完成运行时核对的项目 MCP 或工作台持久化控件操作，实际操作者按主任务明确的范围和顺序执行，写后读回版本、目标及影响。素材与作品源码按各自受管方式处理，项目事实以正式接口保存的结果为准。暂时连接失败、服务停止与原因未知先只读诊断并按已有授权恢复；只有确认平台/服务自身 Bug 且阻断当前工作才报独立 Repair Ticket。需要修复平台时遵守根 AGENTS 的用户审核与授权边界。返回真实项目事实、输入版本、目标范围、可用与待处理事项；协作沿 [唯一交接约定](../_shared/PROJECT_REVISION_AND_HANDOFF.md)。
