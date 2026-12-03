# VideoFlowCut 制作耗时证据包

对象为 69 秒纯解说《当 AI 开始写算子》，正式版本 R106。制作从北京时间 2026-12-02 22:36:06 开始，至 2026-12-03 03:49:45 结项，父制作记录精确历时 **5 小时 13 分 38.868 秒**。

本包供外部复核。解压后打开本页即可按相对路径访问全部随附材料。JSONL 每行是一条记录，CSV 可直接筛查和排序。日志为本轮记录的字段投影，保留 ID、时间和错误内容，不包含原项目数据库、向量或完整运行环境。

## 推荐阅读顺序

1. [关键耗时与此前的分析结论](analysis.md)
2. [给 GPT Pro 的复核任务说明](gpt-pro-review.md)
3. [46 个关键节点时间](logs/milestones.jsonl) · [统计口径与汇总](logs/run-summary.json)
4. [动效与创意检索分解](logs/search/README.md) · [逐场冻结稿、退稿和对照索引](evidence/scene-handoffs/README.md)
5. [离线媒体索引](media/README.md) · [正式成片 MP4](media/final-r106.mp4)

## 证据目录

| 材料 | 用途 |
| --- | --- |
| [全部 68 个作业 JSONL](logs/jobs.jsonl) · [CSV](logs/jobs.csv) | 排队、实际领取、执行起止、作业结果、失败、帧范围及渲染阶段。 |
| [159 条派工记录](logs/dispatches.jsonl) · [24 项出票与交件错误](logs/dispatch-errors.jsonl) | 作者、职责、票范围、创建和送达、回件结论、交件类型与精确错误。 |
| [106 个项目版本](logs/revisions.jsonl) · [父制作 MCP 操作](logs/run-commands.jsonl) | 复核写入的顺序与项目范围。 |
| [审片观察时点](logs/editorial-observation-timestamps.jsonl) · [整片与交付回执摘录](evidence/whole-film-and-delivery.json) | 叙事覆盖补写、字幕问题、实际审片范围和独立成片审核。 |
| [检索父作业回执](logs/search-job-receipts.jsonl) · [67 个 ComfyUI 子运行时间](logs/search/comfyui-run-timings.jsonl) · [134 条相关日志](logs/search/comfyui-log-excerpt.jsonl) | 对齐冷检索的索引批次、Provider 排队和执行。 |
| [整片派生渲染](logs/render/full-visual-bake.json) · [R101](logs/render/revision-101-0-1656.json) · [R102](logs/render/revision-102-0-1656.json) · [R106](logs/render/revision-106-0-1656.json) · [正式导出](logs/render/delivery-r106.json) | 区分逐帧烘焙、字幕合成与整片缓存。 |
| [HTTP 日志时间投影](logs/runtime-http.jsonl) | 保留源行号、时间、路由类型、响应状态和耗时。它是运行时辅助证据，不用于推算作者工时。 |
| [旧方案与实施状态](context/prior-optimizations.md) · [源码摘录](context/source-excerpts.md) · [整片编排](context/film-timeline.md) · [旁白时轴](context/narration-clock.json) | 对照优化目标、当前入口和实际四场的接续依赖。 |

## 使用限制

父制作是本次端到端统计口径。UTC 与北京时间在关键时间线中同列。若日志只记录到整秒，节点已标注。68 个作业的执行时间去重后，不能用端到端历时直接相减得出作者等待或活跃工时。两条并行 Job 及其 Provider 统计也不能重复计入端到端时间。正式成片与 R106 通过审核的预览字节相同，包中只保留一份长片。

正式媒体、原段和对照可直接离线打开。JSON 中原项目位置已省略或改为标识，缺失的旧附件只保留对象 ID 或指纹；包内可打开的媒体统一从媒体索引访问。
