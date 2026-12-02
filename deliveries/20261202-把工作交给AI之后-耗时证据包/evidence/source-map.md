# 证据来源与字段说明

以下文件从同一轮制作的项目作业档案、工程版本、制作 Run、主会话及本轮导演会话抽取。数字使用同一项目，跨午夜事件使用北京时间。故障报告的原始时间戳保留 UTC，尾缀为 `Z`。

| 包内文件 | 原始来源和筛选范围 |
| --- | --- |
| [milestones.jsonl](../logs/milestones.jsonl) | 主会话关键消息和派票、导演工具返回、作业提交与 Worker 时间、关键版本写入。会话的 `logOrdinal` 保留原日志事件序号。 |
| [durations.json](../logs/durations.json) | 上述节点的时间差及作业区间统计。时长单位为秒，排队与执行可分开读取。 |
| [jobs.jsonl](../logs/jobs.jsonl) | 项目作业档案 `jobs` 表，保留全部 139 条作业，提取其时序、结果、关键帧范围、重用和故障字段。 `diagnosticFile` 从包根目录解析。 |
| [revisions.jsonl](../logs/revisions.jsonl) | 项目档案 `revisions` 表，记录 205 个版本的写入时间与摘要。 |
| [dispatch-counts.json](../logs/dispatch-counts.json) · [dispatch-errors.jsonl](../logs/dispatch-errors.jsonl) · [selected-tickets.jsonl](../logs/selected-tickets.jsonl) | 宿主派票档案 `dispatches` 表。汇总涵盖 277 条，展开全部记录到的 32 条办理错误和代表性原票。派票错误原表缺独立失败时间，用输入版本定位。 |
| [unit-handoffs.jsonl](../logs/unit-handoffs.jsonl) | 制作 Run 的 68 条正式 `unitHandoffs`，含提交、退稿、动态对照、复核、接件。 `draftFileLastWriteAt` 是相关文件最后写入时间。 |
| [export-gates.jsonl](../logs/export-gates.jsonl) | 本轮导演会话收到的正式质量门与导出工具原文摘录。 |
| [故障报告索引](technical-notes.md) · [frame17-inputs.json](frame17-inputs.json) | 九份 Worker 诊断报告的可移植副本，及 R177、R186、R193 三个固定 Work 的图集和开场输入差异。 |
| [cue-bindings.json](cue-bindings.json) · [implementation-excerpts.md](implementation-excerpts.md) | R198、R203、R205 的相关快照字段与解释流程的源码摘录。 |
| [图片和视频](../media/README.md) | 复制自本轮实际产物。内容、帧段和对应作业见每个文件的说明。 |

## 时间口径

- `wallSeconds` 是选定里程碑的墙钟差。阶段内可有多个作者和作业并行。
- `queueSeconds` 为提交至首次实际尝试开始。`workerSpanSeconds` 为首次开始至最后一次结束，包含可能的尝试间隔。
- `loggedAttemptSeconds` 只累计起止完整的尝试。四条尝试缺结束时间，保留空值。两个去重指标分别使用各作业的外包络与有完整记录的尝试区间。
- `workerStagesUtc` 与渲染诊断里的时间保留原始 UTC。成片帧按 24 fps，区间 `[start,end)` 含开始帧。
- 包内保留可核查的编号、计时、错误与原因。宿主绝对地址、个人账户信息和整份会话原文未随包分发。日志中省略的路径只影响宿主定位，素材均可从本包的相对路径打开。
