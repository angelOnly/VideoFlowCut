# 给 GPT Pro 的剪辑耗时分析证据包

本包针对 2026-12-03 由 VideoFlowCut 0.1.146 制作并交付的《AI 接过工作之后》，最终 R160，71.458 秒。

## 先读

1. [关键耗时、证据与待验证问题](analysis.md)
2. [时间与数量摘要](logs/summary.json) · [Job 时间表](logs/jobs.csv) · [票据送达时间表](logs/dispatch-wait.csv)
3. [媒体索引](evidence/media-index.md) · [正式成片](media/final-r160.mp4)

## 原始记录及程序摘录

| 资料 | 内容 |
| --- | --- |
| [jobs.jsonl](logs/jobs.jsonl) | 本项目 80 条 Job 的实际登记记录，含结果、失败、阶段、复用及渲染信息。 |
| [dispatches.jsonl](logs/dispatches.jsonl) | 同一父制作 Run 的 137 张票据，含子 Run 审片票。注意出票、实送、回件三种含义。 |
| [revisions.jsonl](logs/revisions.jsonl) | 本项目 R1–R160 的 Revision 时间、变更摘要与影响记录。 |
| [run-parent.json](logs/run-parent.json) / [run-review.json](logs/run-review.json) | 父制作 Run 和独立终审 Run 的正式记录。 |
| [unit-handoffs.jsonl](evidence/unit-handoffs.jsonl) | 逐场原稿、退稿、对照、复核及接件记录。 |
| [runtime-http-selected.jsonl](logs/runtime-http-selected.jsonl) | 大型运行日志的本轮摘录，从首个已定位的项目请求开始，按本项目、Run、Job、票据标识筛选，并带同进程请求号的成对响应。通用接口漏掉标识的请求可能未收入。 |
| [渲染与对照证据目录](evidence/) | 对照准备回执、文件时长实测、全长烘焙报告、预览和正式导出报告。 |
| [源码与技能摘录目录](source/) | 带原始行号的本地源码与技能节选，供解释行为。运行结论以发行版实际回执为准。 |

JSONL 是按项目摘录并重新序列化的记录。已清除主机、连接凭据和无关本机路径。已复制的媒体路径尽量映射为包内相对路径，未复制的中间输入以省略标记表示。机器日志保留 UTC；分析正文使用北京时间。核验文件见 [SHA256SUMS.txt](SHA256SUMS.txt)。
