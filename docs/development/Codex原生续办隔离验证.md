# Codex 原生续办隔离验证

2026 年 12 月 10 日，使用 Windows Codex 桌面 `26.1201.5006.0` 随附的 `codex-cli 0.174.0-alpha.17`。日常项目的 `multi_agent_v2` 和 `wake_on_agent_messages` 都读为 `false`。隔离 App Server 的配置显式启用两项功能，客户端只提交了最初的测试输入。

| 场景 | 实测结果 |
| --- | --- |
| 根聊天驻留，两位作者先后结束 | 两次子回合结束分别在 10:30:49.393 和 10:30:49.425，原根分别在 5 毫秒和 6 毫秒后开始新回合。按实际 `Started` 活动核对两位作者的路径与 UUID，两条终态消息均在原根记录中找到。 |
| 根聊天确实卸载 | 10:30:51.053 收到 `thread/closed`，加载列表也已移除原根。第一位作者在 10:30:51.091 正常结束，之后约 4.8 秒的观察窗口内没有原根新回合。两次独立卸载样本结果一致。 |
| 作者中途分场提醒 | 在该配置下，根聊天工具目录包含 `send_message`，两位子作者的目录均没有这一工具。向模拟模型提供带对应命名空间的调用后，内核也返回 `unsupported call`。分场票使用当前回合有界等待，按原票查收。 |
| 首响应和流中停顿 | 现有隔离模型夹具中，健康长流约 2.95 秒后完成。响应头后停流及首事件后停流均约 2.14 秒后失败。扣住响应头时，8.38 秒观察窗口末仍在运行。 |

以上子代理使用模拟模型，时间为本机 Asia/Shanghai。驻留样本只证明内核终态交回和自动开轮能力。日常桌面中正式交稿、新回合全量查票、现任导演读同稿并继续签发的整条链尚待取证。正式安装槽、项目开关和生产任务未变更。

### 代码与候选运行

- TypeScript 检查通过。钩子和部署验收 9 项通过，制作派工和续办 MCP 11 项通过。工作台浏览器实测通过，覆盖固定版本、范围播放、续办状态显示、保存观察及返修结果读回。
- 候选 `release-bf6fdbb18e1af3431348271a074be8091e77dd40afb7c9b1a60dd2ee6c3b29fd` 通过实际 MCP 启动器列出 183 个工具，媒体与渲染 Worker 均就绪。候选的真实 MCP 建立独立 Run，`next` 回执为全量查票，HTTP 只读视图返回同一张导演待发票和相同的 `hostWait=work`。本次候选 Runtime 已有序关闭。

### 复跑与验收输入

用 [隔离唤醒夹具](../../tests/fixtures/production-native-wake.mjs) 运行 `node tests/fixtures/production-native-wake.mjs <桌面内核绝对路径> resident` 或 `unloaded`。夹具保存临时目录中的 `evidence.json` 和原生会话记录。`unloaded` 在重现缺口时返回非零，保留卸载和作者终态的证据。

部署验收沿原 `--desktop-check`。原生样本额外提供 `wakeMode: "native"`、`scenario`（`resident`、`unloaded` 或 `partial`）和绝对 `evidencePath`。证据文件列出 `desktopVersion`、`cliVersion`、`installedRoot`、`releaseId`、`rootRollout`、`authorThreadId`、`authorRollout` 和 `directorRollout`。会话文件直接取该桌面内核生成的 JSONL。卸载样本附带 `notifications` 中的原根 `thread/closed` 事件。有新委托时，`downstream` 按 `ticket` 提供下一位作者的 `threadId` 和 `rollout`，核对实际领票。`partial` 对应在作者仍办余项时已能办妥第一项的正式样本。只有已实测分场提醒的安装才配置 `stageSignal: "send_message"`。
