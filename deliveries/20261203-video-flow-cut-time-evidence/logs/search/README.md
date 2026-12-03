# 语义检索耗时和复核方法

本目录覆盖这次成片制作期间的四条动效检索和一条创意检索。共五条 VideoFlowCut 父 Job、67 条 ComfyUI 子运行。两个动效冷查同时运行，逐父耗时不能直接相加为项目历时。

| 检索 | Job 短号 | VideoFlowCut 排队秒 | Worker 运行秒 | 文档数 / 缓存命中数 | 文档批次 / 查询批次 | ComfyUI 排队秒 | ComfyUI 执行秒 | 批间与首尾秒 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 动效冷查 A | 0c25b60a | 0.139 | 925.702 | 177 / 0 | 23 / 1 | 590.051 | 245.128 | 90.523 |
| 动效冷查 B | fb4dcf40 | 0.372 | 931.512 | 177 / 0 | 23 / 1 | 588.135 | 250.091 | 93.286 |
| 动效热查 C | 9e71f11b | 925.923 | 11.290 | 177 / 177 | 0 / 1 | 4.700 | 1.963 | 4.627 |
| 创意冷查 | 2da6584b | 276.216 | 314.397 | 121 / 0 | 16 / 1 | 4.574 | 246.844 | 62.979 |
| 动效热查 D | a70f5f9e | 0.522 | 6.349 | 177 / 177 | 0 / 1 | 0.005 | 2.443 | 3.901 |

## 数据怎么来的

- [五个父 Job](search-parent-jobs.jsonl)每行一个 Job。来源为该制作工作区数据库的 `jobs` 表。从提交记录及 `result.execution.attempts` 取得领取与完成时间，用 `result.externalRuns` 对回实际子运行 ID。父级检索诊断保留文档数、缓存命中与编码数量。文件使用 UTC。
- [67 条子运行](comfyui-run-timings.jsonl)每行一条历史。按已知子运行 ID 读取 ComfyUI History，逐条提取 `prompt[3].create_time`、`execution_start`、`execution_success`。文件使用 UTC。`embeddingCount` 仅保留结果行数，未保存向量、查询文字或原始推理结果。
- [运行日志摘录](comfyui-log-excerpt.jsonl)仅保留能通过上述 67 个 ID 对上的提交和结束清理事件，均各有 67 行。`originalLine` 是原日志行号，`localTime` 按北京时间。该摘录可核对提交发生及清理确实完成。
- [源码摘录](search-source-excerpts.md)保留此次解释的数据和调度分支。下述拆分是实际历史时间，并非按源码等待常量推算。

## 复算口径

对每个父 Job，子运行按 `promptCreatedAt` 排序。下列差值均由同一毫秒精度时间基准计算。

- VideoFlowCut 排队等于 Worker 开始减父 Job 创建。Worker 运行等于 Worker 完成减 Worker 开始。
- ComfyUI 排队等于各子运行 `executionStartedAt - promptCreatedAt` 之和。
- ComfyUI 执行等于各子运行 `executionSucceededAt - executionStartedAt` 之和。
- 批间与首尾等于 Worker 开始至首个子运行提交、每个子运行成功至下个子运行提交、末子运行成功至 Worker 完成的间隔之和；JSONL 将这三项分别保存。
- 五行均满足 `Worker 运行毫秒 = ComfyUI 排队毫秒 + ComfyUI 执行毫秒 + 批间与首尾毫秒`，核算误差 0 毫秒。

## 证据支持的结论

两个动效冷查几乎同时被领取，同一参考库和指令各产生 23 批文档向量，分别重复编码了 177 份文档片段。各自约 15 分半的 Worker 运行中，ComfyUI 内排队约占 63%。两条热查的 177 份文档向量全部命中，只需要编码一条查询。创意冷查的本机推理执行约 247 秒，另在 VideoFlowCut Job 层排队约 276 秒，不能套用动效冷查的分配比例。

批间和首尾含 Bridge 轮询、结果处理、写检查点、后续提交等。日志证明各已知子运行结束后发生清理，无法进一步从现有数据区分模型装载、纯 GPU/CPU 推理、清理和网络在时长中的独立贡献，也不能将父 Job 处于运行中直接等同于阻塞剪辑关键路径。
