# 专业作者交稿后，让原制作聊天自动接办

2026-12-10 · 开发实施方案 · 适用于 VideoFlowCut 完整纯解说新制及同一任务的续办

## 1. 用户会看到什么

拿“创意作者交研发场，接着做第二场”举例。第一场交进项目以后，原制作聊天应当自己开始办事，把这一版发给原主导演。主导演打开稿件，决定采用、补材或返修。如果签了视觉委托，原制作聊天继续派给视觉作者。用户可以切走做别的事，中间不用输入“继续”。一部片仍然有独立的主导演、创意、视觉和审片作者。

以前，VideoFlowCut 先把原票和交件存好，再通过外部控制连接找到那条桌面聊天，请求 Codex 开始下一轮。本机曾在建立连接时遇到 Windows `10061`。本方案把**原生子代理交件后的启动动作交给 Codex**。插件继续负责登记和投递，模型继续负责所有创作决定。要缩短的是“稿已经到了，下一位却还没接手”这段时间。[已有实现与本机记录](制作交接空档修复开发实施方案.md)

本机日常桌面为 `26.1201.5006.0`，内置 CLI 为 `0.174.0-alpha.17`。内置 CLI 在本项目的配置读回显示 `multi_agent_v2=false`、`wake_on_agent_messages=false`，一次性覆盖后两项均可读为 `true`。后者在此版仍属开发中。社区已在独立 App Server 跑通过连续两次唤醒，也有人在另一版 Windows 桌面复现过父聊天被卸载后收不到回报。**本机日常桌面的原生交接尚待验收。** 下文的字段、技能文案与程序变更均为拟实施内容。[两次自动唤醒实测](https://github.com/openai/codex/issues/46120#issuecomment-6617191426) · [Windows 卸载案例](https://github.com/openai/codex/issues/64410)

## 2. 谁做哪一步

| 办理人 | 本次工作 | 什么算办完 |
| --- | --- | --- |
| 专业作者子代理 | 用本票做创作、观看作品、写判断、逐场交件。中途仍有工作时，按第 4 节发送必要的交接提醒 | 项目返回本票的正式收件编号。最终交齐以票上实际范围为准 |
| Codex | 将子代理消息投到直属父聊天。在允许自动执行、原根回合正常结束且空闲时，尝试开启下一轮 | 同一根聊天出现实际新回合 |
| 原制作聊天 | 接到消息后查原制作任务，执行对账，把已签的通知或委托投给指定的人 | 原票有真实投递回执 |
| 主导演子代理 | 在本人回合打开同稿，决定采用、补材、改编、返修、交给谁或调整先后 | 有同稿已读记录及本人的实际决定或委托 |
| VideoFlowCut 程序 | 存稿、核对票号与版本、归并重复收件、列出可办事项、登记发送/领取、等待工程作业 | 每一步都能从原项目、原 Run、原票读回 |

原制作聊天是各专业子代理的直属父聊天。原生回信先送到这里。主导演也是独立子代理，由原制作聊天按导演票续接。判断画面好坏、是否符合参考、哪些镜头值得保留、要不要返修、能否交付，都归对应模型。程序按明确决定办理，不能用交稿数量、消息文本、超时长短或 Job 成功推断创作结论。[当前工作分工](../AGENTS.md) · [同版本 Codex 的根聊天唤醒条件](https://github.com/openai/codex/blob/rust-v0.174.0-alpha.17/codex-rs/core/src/session/turn_input.rs#L1029)

## 3. 先用两张票验证桌面能力

1. 用当前安装的桌面程序、独立 Codex 配置和测试目录启动候选。先在隔离配置中合并以下键。用商店版自带的 `app/resources/codex.exe` 在该工作目录执行 `features list`，记录版本和有效值。复用原有完全访问配置。正式项目的目标配置位置是 [项目 Codex 配置](../.codex/config.toml)。

   ```toml
   [features]
   multi_agent_v2 = true
   wake_on_agent_messages = true
   ```

2. 先做一个不加载 VideoFlowCut 的桌面能力测试。测试根聊天启动两位原生子代理，两人分开回报。第一人结束后，父聊天应自动开一轮并处理其结果。让该父回合也正常结束，第二人再回报。客户端只提交最初的测试指令，其余时间被动取证。父回合确实已经结束、两位子代理确实发了消息，才是有效样本。至少一次切到其他聊天，按第 7 节验证被卸载后的情形。
3. 再加载候选插件，走真实派工、真实存稿和原导演读稿。专门让其中一人**交第一场以后仍在同一回合做第二场**。先验证单独写入项目是否有对应的原生消息。如果没有，按第 4 节使用一次原生阶段提醒，在作者结束前验第一场能送达。采用一种已证实的发信方式即可。作者正常结束时 Codex 已内置最终回报。[同版本完成回报实现](https://github.com/openai/codex/blob/rust-v0.174.0-alpha.17/codex-rs/core/src/agent/control/completion.rs#L110)

## 4. 技能逐文件改稿

以下引用块是开发时写入的正式文案。运行时技能维护源为 `.agents/skills/`。派工票本就指向同一份操作说明，专业作者通过本票加载；各专业技能继续维护各自的创作方法。制作技能发行副本由现有 `npm run plugin:sync-skills` 生成。

### 4.1 制作协调技能的入口

文件为 [production-coordinator/SKILL.md](../.agents/skills/production-coordinator/SKILL.md)。最终 YAML 描述沿用原文：

```yaml
description: 供主导演依据场面目标和作品中的具体缺口签发、续接或退回委托，指明本轮所用的原稿、参考原段、素材或试剪。源素材缺动作时请素材作者补材，参考理解有误时请原创意作者复核，运镜或剪点走样时请原视觉作者重剪，再看新版是否解决了原问题。
```

将首段末句“完整纯解说新制按……”替换为以下 Markdown，链接相对这个 Skill 文件解析。

```markdown
完整纯解说新制及续办按[派工操作](references/source-dispatch.md)执行。原制作聊天负责接回原票并实际投递。主导演在本人回合打开同版原稿，决定下一项制作工作。
```

### 4.2 宿主等待、醒来、接回

文件为 [production-coordinator/references/source-dispatch.md](../.agents/skills/production-coordinator/references/source-dispatch.md)。在“制作聊天怎样持续投递”中，改写“在发起制作的原聊天恢复原 Run”一段及“只有 Job 在办时”一段。保留中间已有的主导演接替、单元对账和已读要求。在恢复段写入：

> 原制作聊天收到子代理消息后，从消息所指的原项目和制作 Run 读取完整待办。直接 MCP 用原 Project 和 Run 执行一次不带 after 的 coordinate_production(next)。源码入口复用原任务文件和现有驱动，恢复回合第一次用 run.next({ fresh: true })。逐项核对原票、交稿编号、稿件版本及实际收件人。先办理已到的正式单元，再把通知送给当前负责该单元的主导演。一条通知可以带回多张已到的票。已有同稿送达回执的票直接核实领取或后续工作。

在等待段写入：

> 办完本轮可投递、可登记和待通知事项后，查看宿主给出的续办方式和队列的等待原因。已启用本次原生续办，且确认只等已派的原生子代理回信时，可以正常结束本轮。仍有作者和工程作业同时在办时，在本回合有界等待并重读全队列。只有工程作业在办时，源码用 run.waitForWork({ timeoutMs: 30000 })，直接入口按原 Job 有界跟踪。原生方式尚未确认时，有作者在办就沿用原生协作等待，收到回件或等待结束后重读队列。用户主动暂停后，按用户再次恢复的同一 Run 接办。

这里的 `fresh` 是第 5 节拟增的源码驱动参数；两处随同一候选交付。将原文“已识别原制作聊天”的解释限定为外部控制路线的回执；原生路线分别报告“已关联原 Run”“收到消息后原聊天已查原票”“导演已读本稿”，对应证据见第 7 节。

### 4.3 作者在批次中途交一场

同一份 [source-dispatch.md](../.agents/skills/production-coordinator/references/source-dispatch.md)，在“从本票 message 取……”的作者通用领票段后插入以下文案。创意作者、视觉作者和补交作者均沿此处办理。

> 在已启用原生续办的本票上，交完一个单元还要继续下一项时，先用 post_production_author_return 正式交件。读到 recorded=received 后，取回包里的 ticket、unitReturnId、sceneId、unitId。按本票注明的阶段提醒方式，把父制作 Run 和这些编号通过原生 send_message 发给派本票的直属父聊天，然后继续当前票剩余工作。若本票注明宿主已从交件取得原生提醒，直接继续。当前回合即将正常结束时，沿用 Codex 的终态回报。交件结果未知就查原票、沿用原 operationId。父聊天凭编号找正式原稿。
>
> 正在等待导演批准，或本票已指定把材料交给另一位在办作者时，先登记原票 progress。取得 ticket 和 progressId 后，按同一方式提醒父聊天读取本次待决或共享事项。普通观察、写作过程和口头报进度沿票保存。父聊天按 progressDispatches 实际投递，导演按原票作决定。
>
> 本票新建的工程作业需要原制作聊天接管时，把实际返回的 Job 编号连同原票通知父聊天，由它按原作业跟踪。本人能在本票领取的作业，沿原入口读取真实结果后交件。

示例提醒为“制作 Run R，原票 T，研发场 S1，单元 U1，交稿编号 O1 已收，请查原票”。R 取派工信封的 `productionRunId`。正式回件仍写入本票所属 Run。此时的 `unitReturnId` 来源是作者本次 `operationId`，项目登记原稿后才有可供导演读取的 `draftId`。[现有派工、正式回件和单元通知实现](../apps/server/src/production/coordination.ts)

### 4.4 项目验收技能

文件为 [verify-videoflowcut/SKILL.md](../.agents/skills/verify-videoflowcut/SKILL.md)。最终 YAML 描述写为：

```yaml
description: 在独立工作区和队列启动 VideoCut，验证实际 MCP、创意参考播放器、工作台返修、候选发行，以及桌面原聊天能否自动接办专业作者交件。
```

把“改动原聊天续办时……”一段替换为下列文字。相邻段落中的原票归属、分批交件和固定版本看片要求继续适用。

> 改动原聊天续办时，使用独立数据、端口和队列，核对本次安装槽、桌面版本、项目配置和制作钩子的实际来源与信任状态。原生路线在原根回合正常结束后，被动观察子代理消息、同一根聊天的新回合和原票办理。记录用户最近一次输入、插件外部启动次数以及导演本人打开的同一份正式稿和下一项实际动作。分别验驻留、确实卸载和作者仍在办时分场交件。外部控制路线另验默认连接、原聊天和该插件发起的回合。源码和直接 MCP 都要沿原任务恢复。对照混合作业、纯 Job、重复消息、用户暂停和模型请求持续运行。涉及看片的票在固定 Revision 的工作台实际打开、播放并读回结果。正式任务有授权时先查原件，人工推动单独记入验收。

## 5. 程序与派工具体改哪里

### 5.1 配置与唤醒归属

Codex 项目配置的两个键决定宿主是否具备原生行为。插件还需要知道**自己是否有权从外部启动回合**。在既有安装指针 `runtime/repo-root.json` 的 `continuationControl` 下拟增单项 `authorWake`，值为 `native` 或 `external`。这是插件归属设置；它不会打开 Codex 功能。候选测试显式选 `native`。日常默认在第 7 节通过后随部署设置，用户无需逐个聊天配置。配置面向已验证的 VideoCut 工作目录和安装，不改其他项目的用户级 Codex 默认值。

| 改动位置 | 开发动作 |
| --- | --- |
| [configure-repo.mjs](../plugins/videoflowcut/scripts/configure-repo.mjs)、[repo-root.mjs](../plugins/videoflowcut/scripts/repo-root.mjs) | 配置脚本接受 `--author-wake`，复用原指针的原子写入与读取。原工作目录、续办数据目录和同一安装策略供命令钩子与续办 MCP 共用。旧指针缺字段时保留既有配置语义 |
| [build-plugin.mjs](../scripts/build-plugin.mjs)、[deploy-plugin.mjs](../scripts/deploy-plugin.mjs) | 沿现有构建参数把策略传到候选和安装槽，在部署回执保存当前桌面/内核版本、项目位置、策略、两项功能的读回及桌面验证结果。重新部署从同一回执或前一安装槽带入策略并读回。桌面版本或有效配置变化后，先做原生验收再允许无人值守 |
| [production-continuation.mjs](../plugins/videoflowcut/hooks/production-continuation.mjs) 的 `PostToolUse` | 原根真实工具回执建立现有 `sessionId / turnId / generation / projectId / runId` 绑定，并固定该代的唤醒归属。原生分支从本机绑定和当前制作回执报告“已关联原 Run”；绕过 `withCodexSession → verifyProductionThread`。外接分支继续验证原连接 |

切换时先让当前在办回合收尾、核实旧的投递尝试，按同一任务文件恢复原 Run 并建立新绑定代次。在 `PostToolUse` 复用绑定的条件中加入策略一致性，模式改变由原根下一次完整查票承接。旧回调发送前仍要核对代次。选择原生的绑定一律禁用插件外部 `turn/start`，包括启动时巡查及超时重试。配置有冲突或读不到实际策略时，走回合内的有界等待；只有已明确采用外接且已确认原生唤醒关闭时，才让插件主动开轮。开发测试先在隔离项目应用这两个设置，避免测试期两条路同时驱动正式任务。

### 5.2 用同一份派工事实决定能否结束本轮

在 [coordination.ts](../apps/server/src/production/coordination.ts) 拆出 `step(action="next")` 中已有的**只读队列计算**。让根聊天的完整 `next` 和 `readContinuationWork()` 的 HTTP 只读视图共用判定，拟增一个字段 `hostWait`。只读视图直接用同一 Run 的票据快照、指派及 Job 查询，不在 Stop 钩子里执行会消费事件的 `advanceProduction`。对旧票照常调用 `deriveAuthorWorkState`、现有派工队列和原通知键。

| `hostWait` 值（拟增） | 具体判定与办理 |
| --- | --- |
| `work` | 有可执行的登记、单元通知、签发或投递、作者结束待报、需办理的导演接替/决定、阶段共享或可领取校样。先处理 `pendingReconciliations / pendingUnitNotifications / pendingNotifications / pendingOrders / dispatchNext / progressDispatches / pendingCompletionNotifications / authorReadbacks` 中对应的实际待办，再读队列。已经办理的历史记录不算新待办 |
| `native_authors` | 至少一位本根聊天实际派到且仍在办的原生收件人；每项未完工作都能对应这样的作者，且本票中途需要父聊天办理的事项已有可用的发信方式。没有可办项、需跟踪的在办 Job、待核投递、名额重试或外部输入。已结束却缺正式回件、暂挂待决和身份未确认的票不能计入 |
| `jobs` 或 `mixed` | 只有工程 Job，或有作者也有需跟踪的 Job。沿现有有界跟踪办理。作者在休眠期间新建需父聊天接管的 Job 时，沿已验证的阶段提醒带回原票及 Job 编号；这类票尚未验证时留在回合内等待 |
| `other` | 包括等待名额、发送结果待核、外部输入、身份不明、没有实际收件人及状态不全。使用现有原因和阻塞/重试方式办理。已交付、已终止、用户中断优先走各自原有分支 |

对照 [现有进度汇总](../packages/edit-application/src/production-progress.ts) 与 [HTTP 续办视图](../apps/server/src/app.ts)。旧 `progress.waiting` 主要列 Job，不能据此判定作者在办。单看 `readContinuationWork().pending` 也会漏掉完整队列的 `progressDispatches`。源码 [production-driver.ts](../scripts/production-driver.ts) 让 `driveProduction` 优先办完已有的登记、作业读回和导演续单，再透传同一 `hostWait`；直接 MCP 的 `next` 输出同一字段。业务票、派工 SQLite 表和 Job 队列沿用现有实现。

在 [production-continuation.mjs](../plugins/videoflowcut/hooks/production-continuation.mjs) 的 `Stop`，先处理完成、中断、旧代次。原生绑定读 `readContinuationStatus(binding, timeout, "continuation")` 核对本根和最新队列，`hostWait=native_authors` 才对这次正常结束返回 `{}` 放行。此处取代旧的“只要 waiting 就先 block”分支。其他等待按上表办理；在办回合卡在模型请求时保留待办、已知时间与可观察状态，已有回合由 Codex 释放。缺少回执时沿现有有界的 Stop 处理，避免连续拦截形成空转。

### 5.3 派工、阶段提醒和恢复入口

| 文件与入口 | 改法与技术边界 |
| --- | --- |
| [coordination.ts](../apps/server/src/production/coordination.ts) 的 `envelope`，以及 [coordination-tools.ts](../apps/server/src/mcp/coordination-tools.ts) 的 `coordinate_production / post_production_author_return` | 信封保留原 `task_name`、职责、修订、实料、主制作 Run 和领票地址。给已启用原生的票附一句“按 source-dispatch 的原生阶段提醒办理”，注明实测采用的发信方式。策略从本次根绑定读回，通过现有票据读取结果也能取得，让重启前派出的原票可续用。正式收件沿 `freezeAuthorReturn` 原回包。条件满足时由当前作者调用宿主自带的 `send_message`。服务器只生成可核对的编号，不能冒充子代理向根发信 |
| 同文件 `dispatchQueue / claim_dispatch / sent / dispatch_result` | 沿导演现有签单流程。先用原尝试号领票，首派 `spawn_agent`，向原收件人续派用 `followup_task`，成功后登记实际收件人再读队列。模型及推理强度按根 AGENTS 的职责表。按原 `assignmentId` 及范围识别接替；等待名额按原记录重试。投递结果未知先查原尝试，再决定是否补发 |
| [production-host.mjs](../scripts/production-host.mjs)、[声明](../scripts/production-host.d.mts)、[run-explainer-production.ts](../scripts/run-explainer-production.ts) | 根聊天换回合但源码驱动仍在时，加可选 `run.next({ fresh: true })`。内部 IPC 消费该选项，清本次驱动内存 `sync.snapshot` 后进入现有 `driveProduction`，首读不带 `after`。向直接 MCP 传现有合法的 `{action:"next"}`。同一回合后续继续用游标，已有 `run.next()`、落盘检查点、原任务文件及单驱动锁均可复用。旧句柄已失效时只恢复同一任务文件 |
| 同一套通知与导演读票 | 正式单元按已有 `reconcile → notify → claim_dispatch → 实际投递 → sent` 办理。导演在自己的通知票中 `read(ticket, unitReturnId)` 读同一冻结稿，生成 `sourceRead`。一轮收到了多个提醒就查一次完整待办，逐票办。同一通知键、操作号、版本和收件人沿现有约束去重。单元交件仍在办时不能记整票 `agent_completed` |

派工信封和作者已领票后的查询需要同一份策略。在 `registerCoordinationTools` 现有制作上下文中取本 Run 的事件目录，从 `host/status.json` 读取与本项目、Run、原根及绑定代次相符的策略快照，传给 `envelope` 和原票的 `read`。直接入口和源码入口共用此实现。宿主取不到该快照就继续回合内等待。明确的中途发信场合只有会让其他人开工的单元、已签共享、待决定事项，以及须交由父聊天跟踪的 Job。若已登记却发信失败，保留正式编号，在子代理原回合按该编号重发提醒或在终态回报中列出待核编号；即使提醒重复也只办理一份原件。不得为补提醒再提交一份稿。

### 5.4 去掉原生路线中隐含的外连

1. [production-events.mjs](../plugins/videoflowcut/hooks/production-events.mjs) 的 `drainContinuation` 在两处 `withCodexSession` **之前**按绑定归属分流。现有空队列分支也会主动连桌面。原生绑定只观察原票、制作回执和真实钩子事件；复用 `acceptSubagentStop`、现有文件和锁，避免空巡查重复写回。外接模式仍走 `resolveDelivery / wakeProductionSession`。同一分流覆盖 [production-hook-mcp.mjs](../plugins/videoflowcut/hooks/production-hook-mcp.mjs) 的即时 `author_stopped` 与后台 `retryContinuations`。
2. 原生完成消息到达根聊天后，用实际子回合、原票和已登记收件人核对。复用 `agent_completed`、源码 `run.onAgentCompleted` 及已有完成事件编号；同一完成只登记一次。已记录时复用已有 `eventId`，首次关联以该次子回合的稳定事件键为依据。只有根实际收到最终消息才记 `finalMessageReceived`。同一子回合涉及多票且归属不明时，已有正式交件仍可按票办理，原票欠件保持待核。失败回报沿现有完成通知交主导演处置。
3. [production-ticket.mjs](../plugins/videoflowcut/scripts/production-ticket.mjs) 的 `productionReadMetadata` 在缺 `agent_path` 时会外查聊天。[正式 MCP 转发](../plugins/videoflowcut/scripts/mcp-launcher.mjs) 和源码读票都走这里。原生绑定直接用本次工具调用的可信 `session_id / thread_id / turn_id / agent_path`，由 `actualReader` 校验原根和原收件人；保留 `rememberAuthorTicketRead`。若票记的是路径而宿主只给 UUID，则从**同一次原生派工的宿主 Started 活动**核对父聊天、调用号、子线程 UUID 和路径，在原派工尝试上记关联。先验宿主实际提供这个活动和可读入口，再使用此分支。取不到可信关联就回 `unconfirmed`，不得计为导演已读。Codex 此版 `spawn_agent` 的模型可见回包主要给任务名，不能假定它带 UUID。[V2 启动活动及回包](https://github.com/openai/codex/blob/rust-v0.174.0-alpha.17/codex-rs/core/src/tools/handlers/multi_agents_v2/spawn.rs#L160)
4. 在 `reportContinuation` 写入的既有 `host/status.json` 和 [app.ts](../apps/server/src/app.ts) 的 `view=continuation` 白名单透传唤醒归属以及本次根回合的查票证据。同代内的后台巡查保留上一次可核验的根回合号、查票调用号和时间戳，换代按新绑定取证。工作台 [api.ts](../apps/web/src/api.ts) 与 [App.tsx](../apps/web/src/App.tsx) 使用相同含义。绑定时显示“已关联原制作任务”；正常结束只等作者时显示“等待作者回信”；原根新回合完成同一 Run 的全量查票后才显示“原聊天已查原票”。自动唤醒来源没有证据时仅报告查票事实。导演已读仍取 `director_read` 回执。原导演拿到原稿、下一项业务动作和成片交付分别有自己的记录。

## 6. 开发顺序与可回退边界

先跑第 3 节的桌面小实验，拿到本版的原生终态、阶段信号和卸载行为。再实现第 4、5 节中与实测路径有关的改动，用同一候选把“唤醒到导演办下一步”走通。若卸载后无新回合，能交付“回合内有界等待”及已验证的接回能力；日常无人值守默认仍待宿主问题解决。已经通过的驻留测试可以独立报告。

正常启动和重启在原 Run 做完整对账，优先办理已到原件。迟来的旧代次、已经送达的回执和重复消息都沿原票处理。用户主动停止后由用户恢复；不依靠超时强开一次外部回合。回退时在原部署流程恢复先前插件归属和项目开关值，重开桌面，用原聊天、原任务文件和原单元继续。既有原件、Job、派工库和已读证据均可复用。旧外接逻辑的移除范围仅限原生分支的探测、补身份外查和主动开轮；仍在使用的外接安装保留原有程序入口。

## 7. 开发验收与实测判据

### 7.1 验收程序怎样认出真唤醒

[verify-plugin-deployment.mjs](../scripts/verify-plugin-deployment.mjs) 的 `verifyDesktopContinuation` 现要求实际外部连接、`host.lastWake` 和插件合成的启动消息编号。在此函数按验收策略选择取证入口。沿用 [deploy-plugin.mjs](../scripts/deploy-plugin.mjs) 的 `--desktop-check` 输入，保留 `cwd/threadId/projectId/runId/sourceTicket/unitReturnId`，扩展白名单接收 `wakeMode`、测试场景及本机被动日志路径。复用 `readDirectorTicket` 的同稿、同人、下一步核验，拆出读取聊天证据的参数；原生分支从日常桌面的记录读，外接分支沿已有控制端读。

每次保存桌面及内核版本、安装槽、release、有效配置、父子聊天编号、原 Run 和原票，以及下列按时间关联的证据。验收器全程被动读取；测试配置使外部开轮被禁止并记录外部启动调用次数为零。只在开头出现用户输入，中途有人工补话、父回合实际一直在等、队列注入、自动化或其他启动来源的样本单列。

| 顺序 | 必须看见的事实 |
| --- | --- |
| ① | 指定根回合真实结束。作者晚于此时交件；分场场景另记第一场收件时间、作者仍在办的证据 |
| ② | 原生发送与接收能按同一 `communication_id` 对齐，发送方属于该根聊天；或取得同等明确的桌面原生事件。记录消息类型，区分中途提醒和作者终态 |
| ③ | 同一根聊天开始新的回合并执行原 Run 的全量查票。来自旧回合内的 `wait_agent` 返回另计。卸载样本还要在 ① 和交件之间看到实际 `thread/closed` 或同义的宿主卸载记录 |
| ④ | 同一 `sourceTicket + unitReturnId` 的送达回执、现任主导演本人同稿 `sourceRead`、随后引用同稿完成的决定或委托。若有新派工，再查下游实际领票 |

Codex 日志有消息发送方、接收方及关联编号。卸载测试先释放观察客户端订阅，再切到别的聊天，保持桌面服务运行。静等一分钟或把窗口最小化都不能证明卸载。日志无法确定触发来源时，记录“交件已办理，自动启动来源待证”。[消息日志定义](https://github.com/openai/codex/blob/rust-v0.174.0-alpha.17/codex-rs/core/src/agent_communication.rs#L75) · [同版本卸载配置](https://github.com/openai/codex/blob/rust-v0.174.0-alpha.17/codex-rs/core/config.schema.json#L9494)

### 7.2 最少要跑的用例

| 用例 | 通过条件 |
| --- | --- |
| 正常交稿，父聊天仍加载 | 两位独立子代理先后回件，各自交件前父回合已结束。两次走通 ①–④。同场重复提醒只产生一份同版送达和领取记录 |
| 第一场先交，第二场继续 | 创意或视觉批次票中，第一场在作者本回合结束前完成 ①–④，第二场仍属原作者、原票，到稿后也能办理。另验一条 `needsDecision`，作者能在本票收到导演的实际处置 |
| 切走聊天；桌面重开 | 确认卸载后原生消息能恢复同一根聊天并送到导演；记录实际等待时长。重启另做一次，从同 Run 找回旧稿，已读不重派。重启后人工打开历史只能证明恢复能力 |
| 混合或纯 Job；主动暂停；一直显示运行中 | 有作者和 Job 时两者都能被跟踪；只有 Job 时读到同一作业终态。主动中断后不自动派工。在隔离模型服务扣住首响应时，记录原回合是否释放及实际时长，保持原待办。这个用例不计入空闲唤醒通过数 |
| 先到消息、晚到钩子；发送/接收中断；外部端口拒绝 | 分别在根结束前后注入真实交件。已在旧回合办妥则去重；落在交界处的原件必须能由旧回合或新回合接走。断线沿原票对账。禁用外部控制连接后，正式 MCP 入口与源码入口各办通一次 ①–④，并核对导演真实身份 |

开发时给 [续办钩子测试](../tests/production-continuation-hook.test.mjs) 加原生只等作者放行、原生模式零外部开轮及中断边界；在 [制作派工测试](../tests/production-source-dispatch.test.ts) 复用已有单元交稿、通知幂等和导演已读工装，仅补纯作者/混合等待判定及新回合强制全量读取；在 [部署验收测试](../tests/plugin-deployment.test.mjs) 加原生证据成功与“只有手动新回合”的反例。现有 [桌面测试夹具](../tests/fixtures/production-continuation-desktop.mjs) 可复测请求挂起，最终桌面验收用上表的真实操作。测试命令从仓库根目录执行：

```powershell
node --test tests/production-continuation-hook.test.mjs tests/plugin-deployment.test.mjs
node --import tsx --test tests/production-source-dispatch.test.ts tests/production-continuation-mcp.test.ts
```

报告逐笔给出“正式交件 → 原根开始新回合 → 导演读取本稿 → 导演实际办理”的时间和耗时，记录无人输入区间、重复通知数和重复派工数。分别写清代码完成、隔离通过、日常桌面通过、正式启用四项；只有日常入口通过该场景，才能把该能力写入日常默认。验证正式旧任务时，沿原聊天和现有任务文件找第一张待办票，已到稿优先核对；拿旧稿人工启动一次，只签“原进度能恢复”。要验自动化，须在随后一次真实新交件中取得 ①–④。
