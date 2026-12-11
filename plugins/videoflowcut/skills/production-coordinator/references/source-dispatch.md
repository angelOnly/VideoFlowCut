# 完整纯解说的导演派工和回件

一部新片使用一个用户可见的制作聊天。主导演和作者都是这条聊天内的原生子代理，委托票保存在项目里。完整纯解说新片的任务文件含 `workspace`、稳定的 `operationId`、项目名、`authorInput` 用户原话与已知 `brief`。指定了源码 Runtime 时填 `runtimeOrigin`。恢复时在原制作聊天打开同一任务文件。

## 制作聊天怎样持续投递

首派和续派原样发送程序给出的收件人和消息。需要新增工作时，由导演签下一张票。催原票只提醒作者读取票号并处理当前欠项。在办共享消息传材料、观察及版本。

正式制作使用当前安装的 VideoFlowCut MCP。首轮用 `coordinate_production(open)` 建 Run，再用不带 `after` 的 `next` 读取全队列及续办申请。已有 Run 时直接读取原队列。源码入口在 Node REPL 导入 `scripts/production-host.mjs` 的 `startProduction(taskFile)`，使用原句柄或同一任务文件。首次调用 `run.next()` 后用 `nodeRepl.write(JSON.stringify({ continuation: state.continuation, state }))` 交回实际待办和绑定申请。原生协作工具由发起制作的主聊天执行。

1. 每次出票、送达、作者交件或结束后重新读全 Run。直接 MCP 按 `pendingReconciliations` 办理 `reconcile`，按 `pendingUnitNotifications` 办理 `notify`，按 `pendingOrders` 办理 `issue`，再读取 `dispatchNext`；源码驱动代办这些固定操作。`issuedTicket` 是刚出票的相应编号，真正的发送顺序取 `dispatchNext`。已登记的一场可先送导演，作者可继续同票余项。
2. 原生发送前以新尝试号调用 `claim_dispatch`，源码用 `run.claimDispatch(ticket, attemptId, nodeRepl.requestMeta)`。直连缺少宿主身份时使用安装版 `production-ticket.mjs` 的 `callProductionTicket(task, command, nodeRepl.requestMeta)`。收到 `claimed` 后才发送。首派用 `spawn_agent`，原样传 `task_name`、`message`，模型及推理强度按根 AGENTS 的职责表。续派向指定 `agentId` 调 `followup_task`。成功后用实际收件人及原尝试号登记 `sent` 并重读队列。
3. `reselect` 时查最新队列。`reconcile_attempt` 或 `confirm_delivery` 时核对原聊天、原子代理及这次实际投递。首派核对稳定名称及原票首条消息，续派核对这一张票的消息或作者读回。已有证据补登 `sent`。结果未知用原尝试记录 `dispatch_result(outcome=unknown)`，待核期间可办其他原票。更换制作主聊天须经明确授权，用新回合取得旧投递代次 `generation` 后传 `replacesGeneration` 接替，随后核对所有未确认尝试。
4. 宿主实际拒绝名额时用 `dispatch_result(outcome=capacity)` 记本次尝试。源码用 `run.dispatchResult(ticket, attemptId, outcome, nodeRepl.requestMeta, reason)`。作者状态变化或有界等待后重新读全队列。在办作者的共享消息继续送。`authorReadbacks` 里的可办项按原票、稿号和作业号通知原视觉作者。在办用 `send_message`，真实空闲且可续用 `followup_task`，成功后用 `readback_reminded` 或 `run.readbackReminded` 记送达一次。结果未知先查原记录。只有 Job 在办时用现有有界等待。确实无法接续的作者用 `unavailable` 将原件和原因交导演决定。
5. 在每次返回的 `progressDispatches` 中，用原生 `send_message` 将阶段消息交实际子代理，调用 `run.progressSent(progressId, agentId)` 登记送达。阶段消息可以送进在办票。已结束且需要做新工作时，继续领取由导演签发的委托。带待决事项的进展在导演空闲时会续接原导演。投递中断时核对原聊天已经发送的进展编号，再补登送达。
6. 每次 `next()` 或 `sent()` 返回后，继续办理待对账、待通知和待送达的原票，按第 1–5 条登记实际送达。作者附的 MP4、试剪和工程可供看片。正式成片使用 `completed` 返回的 `editorUrl、artifactId、finalRevision、filePath、fileHash`。在工作台打开“本次正式成片”。导演认可了聊天附件而 Run 仍在办时，把实际欠件及原作者通知继续交导演。某段尚欠指定的原速观察时，宿主把作者已见范围和仍待判断的内容交导演，继续办理其他已签的就绪单元。原创意作者可继续本票内的实料试演。`blocked` 交代本次无法续办的具体原因，`abandoned` 按已终止处理。用户暂停时可用 `run.cancel()`，再用原任务文件续办。欠稿通知回件可用 `handling` 指定每个 `sceneId、unitId` 的办理方式。其 `resolution` 可引用本次新委托 `{kind:"order",index}`、在办同范围原票 `{kind:"ticket",ticket}`、其实际在办任务 `{kind:"job",jobId}`，或记录确需外部输入的事项与已尝试办法 `{kind:"external",need,attempted}`。

原制作聊天收到子代理消息后，从消息所指的原项目和制作 Run 读取完整待办。直接 MCP 用原 Project 和 Run 执行一次不带 `after` 的 `coordinate_production(next)`。源码入口复用原任务文件和驱动，恢复回合第一次用 `run.next({ fresh: true })` 并交回 `state.continuation`。逐项核对原票、交稿编号、稿件版本及实际收件人。先办理已到的正式单元，再把通知送给当前负责该单元的主导演。一条消息可以带回多张已到的票。已有同稿送达回执的票直接核实领取或后续工作。“已识别原制作聊天”表示外接路线已核对身份。原生路线分别报告“已关联原 Run”“原聊天已查原票”和“导演已读本稿”。

主导演接替时，`directorHandover` 列出前任收过、仍需核对的原票及单元。现任空闲时由源码驱动发一张续办票，直接 MCP 将同一清单用一张 `resume_director` 票交现任。沿同一清单复用操作号。现任核对哪些仍需本轮办理，点名需要重新领取的原件，宿主再按明确的原票和单元发 `notify`。

收到正式单元交件、作者结束、原作业状态变化或自动续办提示时，从当前入口读同一 Run 的完整待办。按原票、单元交稿编号和 Job 核对。已有交件先登记，再把实际通知票送给现任主导演。只有收到真实作者结束及最终消息时才填对应完成回执。部分交件可以独立接回。

通知送达后，现任导演在本人回合打开相同单元的正式正文。按实际回执分别报告“已交稿”“已送导演”“导演已读这一稿”和随后实际办了什么。当前稿件的采用、补材、改编、效果、返修与接替由承担该职责的模型决定。

办完本轮可投递、登记和通知事项后，查看续办方式和 `hostWait`。原生续办已关联且 `hostWait=native_authors` 时，可以正常结束本轮。作者和 Job 同时在办时，本回合用原生协作和原 Job 有界等待，再读全量队列。只有 Job 在办时，源码用 `run.waitForWork({ timeoutMs: 30000 })`，直接 MCP 按原 Job 有界跟踪。阶段提醒不可用时，分场交件在当前回合按原票定期查收。用户暂停后按用户再次恢复的同一 Run 接办。

直接调用 `coordinate_production(next)` 时可保存返回的 `cursor`，下次传 `after`。状态未变返回 `unchanged`，变化后返回最新待办。决定和原件按票读回。

## 导演和作者怎样交件

从本票 `message` 取 `task`、`ticket`、入口、所需的 `view` 和 `draftId`。首次接件及续派都由本人领同一张票。正式版用本次 Run 的已安装 MCP，若宿主身份未关联，在本人 Node REPL 调用安装版 `readProductionTicket(task, ticket, nodeRepl.requestMeta, options)`。源码任务用仓库的同名函数和 `withSourceMcp`。视觉试剪首读用 `original_only`，批次票按返回单元选择 `draftId`。导演单元通知在 `read` 传通知票和 `unitReturnId` 领取同一份冻结正文。读取后核对回执版本、原件和 `sentTo`。首读早于送达时，交件前再读原票。

在标有 `authorWake=native` 的票上，交完一个单元还要继续时，先用 `post_production_author_return` 正式交件。读到 `recorded=received` 后，通过本票注明的原生 `send_message` 提醒直属父聊天 `/root`。例如“制作 Run R，原票 T，研发场 S1，单元 U1，交稿编号 O1 已收，请查原票”。Run 取派工信封的 `productionRunId`，其余编号取正式收件回包。当前作者继续原票余项。回合即将正常结束时由 Codex 回报终态，可在回报附上待核交稿号。交件结果未知就查原票并沿用原 `operationId`。提醒发送失败时沿实际收件编号重发。

等待导演决定或向本票指定的在办作者共享原件时，先登记 `progress`。取得 `ticket` 和 `progressId` 后按本票的阶段提醒方式交父聊天，父聊天按 `progressDispatches` 实际投递。普通记录沿原票保存。需要父聊天接管的 Job 把实际 Job 编号连同原票交父聊天，本人可领取的 Job 在原票读回结果。只有作者真正结束且父聊天收到最终消息时，父聊天才在原票用返回的 `completion.eventId` 确认 `finalMessageReceived`。正式分场交件时保持作者在办状态。

主导演在自己的票用 `post_production_author_return` 提交 `deliveries`。专业委托共用 `kind:"director_order"` 及 `data` 中的 `responsibility、inputRevision、scope`。普通委托另填 `body、expected`。续派填原 `assignmentId`，指定相容岗位作者填 `recipientAgentId`，接替填 `replacementReason`。`inputRefs` 给可打开的原件或回执。创意和整片视觉由不同作者承担。迟加入的创意作者用新票的 `inputRefs` 领取已有素材或进展。

创意作者在原票的 `progress.researchOutcome` 保存 `status、referenceId、sourceSha256、range`，`refs` 引用已有观察和试演。`blocked`、`adaptation_pending` 同时置 `needsDecision`。作者结束后 `authorWork.status=paused` 表示原票仍保留欠项，作者可接其他独立工作。导演在后续票用 `resumeResearchFrom` 引用该进展，写明已具备的新条件。局部视觉返修沿用 `visualTask.findingId` 及实际 `sourceJobId`，从票的 `previousWork` 读回已有修改与复核记录。

### 过期照排票的安全续接

读取 `revisionCheck` 中的原签发版、核对版和比较事实。`safe_to_continue` 表示本票场面、接点、旁白、画布、素材及签发输入一致，且中间版本无相交影响。可沿同一票继续，`inputRevision` 保留签发版本。`conflict` 或 `unknown` 时由导演核对提示的范围、变化或缺失字段，决定重新签发、缩小范围或调整任务。

### 视觉看料票

每项单独放入 `deliveries`。看料票省略 `body、expected、expectedHandoff` 等正式交接字段。显式填 `assetIds`，检查项至少选一项，可选取景 `framing`、可辨性 `readability`、源内动作 `source_action`、相邻实料 `adjacent_material`。待料和点名各一例，签票时换成本项目的版本和 ID。

```json
{"kind":"director_order","data":{"responsibility":"visual_design","inputRevision":1,"scope":{"kind":"project"},"visualTask":{"kind":"inspect_material","assetIds":[],"checks":["framing","source_action"]}}}
```

```json
{"kind":"director_order","data":{"responsibility":"visual_design","inputRevision":8,"scope":{"kind":"project"},"visualTask":{"kind":"inspect_material","assetIds":["asset_A"],"checks":["source_action"]}}}
```

同批共享时，在素材作者票的 `shareWithOrderIndexes` 填视觉委托的下标（从 0 起）；已有视觉分派可填 `shareWithAssignmentIds`。宿主实际投递进展后登记 `progress_sent`。视觉票 `read.revision` 为签发版，`inputs.checkedRevision` 为原件核对版。视觉作者沿原票读取已送达的共享原件，回复时用 `replyToProgressId` 和该进展的 `revision`。实际看片后用 `materialObservation:{items,needs}` 交素材编号、所见、可选源毫秒区间和取景小样。只有具体缺口时可交空 `items` 和补材需要。

### 创意正式照排票

创意正式照排票填写：

- `responsibility:"creative_research"`
- `expectedHandoff:"submit_draft"`
- 正式照排票由导演写明 `referenceRequirement`。普通研究用 `visual`，首遍与独立反查各留本人顺序帧页，由作者对疑点局部加密。常规照排用画面证据完成。明确要求整段原速的单独票用 `original_speed`。
- `draftUnits`

逐单元填写：

- `sceneId`
- `unitId`
- `startFrame`
- `endFrame`
- `assetIds`

`scope` 取 `objects`，使用真实 `objectIds`。

纯解说新制由创意作者在原票使用 `post_production_author_return` 提交 `manuscript`。人物混合新制沿各自交件合同。

每个单元提交：

- `units[].bodyPath` 指向包含完整 A 的正式 Markdown 正文。
- 完整 ABCDE 模板。
- A 原片逐拍观察记录。
- 实料动态试用。
- 本片素材角色和源范围。
- 正式研究引用。

A 写在正式正文中，`template.research` 保存结构化观察索引。

同一原片观察记录随正文和模板冻结。

已登记研究只引用当前研究决定编号，不重复创建研究记录。

多场票逐单元交件时，在 post_production_author_return 增加 unitReturn，给出本票的 sceneId、unitId 和本次操作的 operationId。manuscript.units 只放这一个单元，research 引用已有决定或本次对应的研究项。received 表示宿主已收原件。用 coordinate_production 的 read 读到登记的 submit_draft 事件和 draftId 后，该单元有正式稿，导演可签视觉独立接件票。余下单元沿当前票继续。交齐可释放作者，登记失败的单元仍随原票交导演办理。

### 视觉作者正式试剪票

三种票的 expectedHandoff 依次为 submit_comparison、review_comparison、accept_draft。单场票使用精确 frames 和顶层 draftId。批次票用 objects 列场面，用 handoffUnits 逐项给 sceneId、unitId、startFrame、endFrame、draftId。复核项还要给 comparisonId，正式接件项再给 reviewId。每张票只办一种阶段，拒收或要求改剪按当前阶段原有动作办理。

在批次票用 `read` 选当前 `draftId`。沿原票的 `prepare_unit_trial`、`render_unit_proof` 和 `render_reference_comparison` 读回准备 Job、范围校样和同版对照。校样就绪、准备失败或作业取消时，由本人用 `read_trial_result(ticket,draftId,jobId)` 领取具体真实结果。宿主身份未确认时，用本票 `callProductionTicket` 的 Node REPL 入口重读。成功校样按 Job 核对结果版本、范围和指纹。打开同版工作台实际观看后交回本人判断。按单项 `unitReturn` 交正式工程回件，逐项查登记编号和仍欠工作。

正式试剪票通过 `draftId` 带出下列原件，`inputRefs` 可附补充依据：

- `draft.path` 指向的当前冻结稿正文及 `draft.sha256`。
- 原片观察记录 A。
- 原片文件和采用范围。
- 结构化 B、C、D、E。
- 本片真实素材和绑定。
- 创意作者实际试用。

视觉作者先使用 `coordinate_production(read,view="original_only")` 领取原片定位。按本稿指定的方式独立观察。先以 `progress.referenceCheck.outcome=observed` 留本人所见及本票相应的帧页或播放回执，再完整读取同一稿。

**视觉作者必须先完成独立制作前检查，不能直接开始 `prepare_unit_trial`。**

按[视觉作者的制作前独立核验](../../visual-treatment-planning/SKILL.md)记录检查结果。

检查通过后，用当前视觉票的 `coordinate_production(progress)` 写 `referenceCheck.outcome=confirmed` 并引用相应的本人帧页或播放回执，再开始：

1. `prepare_unit_trial`
2. `render_unit_proof`
3. `render_reference_comparison`
4. `submit_comparison`

准备试剪时提交 `ticket、agentId、operationId、rootStartFrame、work`。准备 Job 成功后用其 Job 输出范围校样。校样成功后，渲染对照时提交原票、作者、操作号、校样 Job 和对照锚点。正式回件的 `handoff.submit_comparison` 交 `draftId、comparisonReceiptId`。

发现创意原稿存在原片理解、对象遗漏或关系简化问题，在当前视觉票用 `post_production_author_return` 提交 `handoff.return_draft`，给出当前 `draftId`、原片时间、本片帧位和影响。回件附原片实际对象、当前稿对应位置和具体差异。

主导演根据退稿内容续派原创意作者修订，创意重交票在 `inputRefs` 引用当前被退回的稿号。

视觉作者不得自行补写或批准创意改编。

### 原创意作者复核票

通过 `coordinate_production(read)` 领取当前 `draftId`、`draft.path`、`draft.sha256` 和同版对照，打开同一冻结稿的 A 原片观察记录。

复核优先使用 A，不重新完整研究原片。

复用当前稿 A，按时间映射定位，核对同版本片差异，结构用项目帧，动态疑点用实际连续短段。用 `elementReviews`、`relationReviews` 提交本人所见、差异和结论。

发现创意迁移缺口时，明确定位原片时间和本片帧段。

### 视觉作者正式接件票

确认创意复核和实际视觉对照属于同一冻结稿、同一版本。

原稿缺口继续退回原创意作者；实际实现偏差由原视觉作者修复。

### 票据与版本要求

原视觉作者观察已交回作品时用 `follow_work.inspect`。已有整片视觉待办时领取导演签发的整片范围，在固定版本工作台连续观看，按实际作品和区间逐项交回所见。阶段审片使用原审片作者的 `stageReview` 票，复查回本人的工作台观察编号。只核位置、遮挡或同时在场的对象时，填 `stageReview.purpose=visual_only`，在本票工作台抽帧核对。查动态演出、停顿或声画时，填 `stageReview.purpose=playback`，正文写清需连续看听的范围和问题。审片者保存本人结论。新版从原 Finding 复查并回 `evidence_ids`。原工程返修继续使用 `follow_work.revise`，填实际源 Job，已有问题时附原 Finding 及修改范围。恢复时先读取原 Run、票、分派和已登记原件，再办理欠项。

单场正式交接票使用该稿的 frames。批次票外层列获签场面，每项只在自身冻结稿的帧段内办理。回件、退稿、同版复核及新版续派都引用实际目标，宿主逐项登记后通知原导演。

以上流程沿用当前 Job、Run、Revision、Frozen Version 和 `inputRevision` 机制。

旧稿变化后，由主导演按新稿续派原视觉作者。

源素材观察关联点名原件或已送达的共享进展。正式试剪、创意复核和视觉接件关联当前冻结稿、稿内范围及同版动态对照。修稿后按新稿号续派原作者。

不新增第二套派工系统。

正式编排使用 `visualTask.kind="arrange"`，`step` 从 `save_plan`、`prepare_handoff`、`visual_design` 中选一项，按选中场面签票，程序提供各单元同版原件。导演在本人票决定采用。首次整片开工使用 `visualTask.kind="produce"`，填 `manifestSha256` 并在 `method` 选 `direct` 或 `opendesign`，领取已采用的整片清单。已交回作品的观察或返修填 `visualTask.kind="follow_work"`，`step` 选 `inspect` 或 `revise`。返修填 `sourceJobId`，处理具体问题再填 `findingId`，引用本轮待办及其实际作品。用任务字段表示本次办理权限，正式交接票与 `visualTask` 择一填写。最终独立审片沿用 `responsibility:"review"`、选定的 `artifactId` 和整片范围。

作者在原票提交 `ticket、agentId、reply、attachments、remaining、deliveries`。长篇 `story、scene、research、handoff` 可沿用绝对路径 JSON。`research.phase` 标明创意研究、动效研究、视觉设计或导演采用。程序 `issue` 出票，`reconcile` 办理工程写入，`notify` 将实交登记结果及各目标履约结果交回原导演。导演按欠件、登记错误、退稿、复看发现的问题或需补看的位置，签新票续原作者。原 Job 和阶段作品沿原记录接回。导演选择最终 Artifact、安排独立审片，再签正式交付，由程序核对 `complete_production_run` 和 `read_export_artifact`。

纯解说正式创意回件的 `manuscript` 带 `research` 和 `units`。已有研究时用空的研究列表，单元的 `research` 填 `{decisionId}`。同票登记研究时，研究项填 `{key,study}`，对应单元填 `research:{key}`。单元同时给 `sceneId、unitId、bodyPath、trialPath、assets、primary、template`。素材项填 `assetId、role、mediaUse`，视频另给源入出点。主参考的 `primary` 填选中研究里的 `referenceIndex、startMs、endMs`，索引从 0 起，时间使用完整原片的毫秒。`template` 使用 `schemaVersion: 2`，填写 `research`、`templateElements`、`substitutions`、`relations` 和 `migrationReview`。C 按 `elementId` 选择 `asset`、`text` 或 `retain`。使用素材时以 `assetIds` 和每段带 Asset ID 的 `sourceRanges` 定位，图片使用静帧绑定。正式稿的 E 必须为 `ready`，并附同一份实料试用。有获批差异时填写 `deviations`，每项给出 `elementId、original、reason、replacement、confirmed、approvalProgressId、targetRange`。

### 完整参考 ABCDE 的派工与回件

完整纯解说新制的创意作者正式委托，沿用现有 responsibility:"creative_research"、expectedHandoff:"submit_draft" 和 draftUnits。

主导演给创意作者的任务输入必须明确：

- 完整文案及内容事实边界。
- 当前场面的制作帧范围。
- 本片真实素材和 Asset ID。
- 已有参考研究及其可打开来源。
- 必须解决的视觉任务。
- 原片研究和本片迁移的工作要求。

创意作者不得只提交原片分析或总体照排描述。

正式回件的每个单元必须提交 ABCDE：

Markdown 正文还须包含制作小节，完整标题和提交要求见[完整参考正文合同](../../creative-sequence-design/references/draft-delivery.md)。

- A：原片研究与观看证据。
- B：原片独立视觉元素。
- C：本片替换映射。
- D：连续演出关系。
- E：迁移试用与作者结论。

创意作者在正式稿的 `template.research.watchEvidence.reverseAudit` 填第二遍原片观察及回写记录，字段与样例见[反向查漏](../../creative-reference-to-sequence/references/full-reference-transfer.md#独立反向查漏)。E 取创意作者依据同版试演顺序帧核对完整视觉过程后的原话，随稿交可播放的实料试演。交稿脚本只传递作者已填写的值。E 为 `blocked` 或 `adaptation_pending` 时，用原票 `progress` 提交阶段原件及下一步。只有 `ready` 稿使用 Manuscript 正式回件和 `submit_draft`。主导演确认正式原稿、参考、素材、试用及批准均与当前票对应，再交视觉作者。

视觉作者的制作票必须能够取得：

- 冻结 Markdown 正文。
- ABCDE 结构化模板。
- 原片来源及采用区间。
- 本片素材及源范围。
- 换料试用。
- 已批准的差异。

视觉作者独立核验原片及 A、B、C、D 并在原票登记通过后，按 B+C+D 制作。E 用于核对已完成的迁移、实料试用及处理依据。

原创意作者复核票必须引用同一份冻结稿和同一版动态对照。

新版复核回件同时提交 `elementReviews` 与 `relationReviews`，按必审范围和整体结论办理。

#### 视觉试剪派工正文

> 本票对应冻结稿 `{draftId}`，制作范围为 `{startFrame}` 至 `{endFrame}`。先用 `read(view="original_only")` 取原片，按本稿方式独立观察，提交 `progress.referenceCheck.outcome=observed`。再用完整 `read` 打开 `draft.path` 正文，核对 `draft.sha256`、参考身份、帧段、模板、素材及审批，对照 A、B、C、D。通过时在原视觉票登记 `progress.referenceCheck.outcome=confirmed`、本人依据和稿号，再开始 `prepare_unit_trial`；发现原片理解或创意迁移缺项，附原片时间、稿件位置和差异，用 `return_draft` 退回当前稿。试剪按 B+C+D 完成，用 `submit_comparison` 交同版动态对照。视觉实现偏差由原视觉作者修复，主要视觉改编由主导演审批。

主导演按冻结原稿签发试剪票，保留独立元素的身份、范围和关系。原稿缺项时先由原创意作者修订，正式制作采用修订后冻结的当前稿。新稿生效后以新票、当前素材绑定及对应复核结果为准。

原创意作者在本 Run 原票用 `coordinate_production(progress)` 交 `needsDecision:true` 和 `deviationRequest:{sceneId,unitId,reference:{kind,id,sourceSha256,startMs,endMs},elementId,original,replacement,targetRange:{startFrame,endFrame}}`。进展正文交代补材、取景、观看损失和相邻接点。主导演在本人原票回件填写 `decidedProgressIds:[progressId]` 和 `deviationDecisions:[{progressId,outcome:"approved",reason}]`，拒绝使用 `outcome:"rejected"`。获批后原创意作者用 `approvalProgressId` 引用该进展提交新稿，再办理同版对照、复核与接件。确认返修的是本版视觉实现时，用 `revise_comparison` 引用当前稿、对照及创意复看回执，并写问题位置和影响，待导演续原视觉试剪票。

## 在办进展与阶段审片

导演更换在办阶段审片票时，在新版导演委托中填 `replacesReviewTicketId`，指向同一原审片分派的旧票，并带上新版复查范围及原问题编号。程序接替旧票后仍由宿主实际投递新版并登记收件。迟到的旧版结论随旧票保存。

主导演在委托的 `shareWithAssignmentIds` 写本轮共同收件人的现任分派编号。同一份导演回件里新派的作者用 `shareWithOrderIndexes` 引用其委托在 `deliveries` 中的位置，从 0 开始。程序在对方收到委托并登记分派后送达已有进展。导演在正文写清共同看片要解决的问题和原范围内可以提出的补充请求。作者用 `coordinate_production` 的 `progress` 在原票提交 `ticket、agentId、operationId、revision、body`，用 `refs` 附可打开的受管原件、源区间或同版预览。素材尚待取得时，素材作者可在原票填写 `acquisition: { candidateId, sourceRangeMs? }` 让程序提交任务。用原 Job 查结果，取得可用素材后以新阶段编号交 `assetId`、真实版本和可播放范围。导演收到全部在办进展。其他作者按票收到阶段消息，使用各自的在办委托，以 `replyToProgressId` 引用同一份原件并提交意见。要请导演作取舍时填 `needsDecision: true`。主导演在正式回件中用 `decidedProgressIds` 关联本次已处理的待决进展。已登记的问题可以附 `findingId`。用 `read` 读回 `sharedProgress` 和实际送达情况。阶段进展提交后继续原工作，结束时使用正式回件。

阶段审片由主导演签发 `responsibility: review` 的帧段票，指定 `inputRevision` 和 `stageReview: { workbench: true, purpose: "visual_only" }`。本票的 `inputs.editorUrl` 打开父制作 Run 的固定版本工作台。使用 `stageReview: { previewJobId, purpose: "playback" }` 可额外带上同版预览。两种入口都由导演按审片问题显式选 `visual_only` 或 `playback`。复查票用 `stageReview.findingIds` 指定原问题。复查票指定原问题的审片分派和实际收件人。用新版所需帧段核对导演签发的范围，跨场接点可用帧段定位。票过窄或原作者暂不可续接时，把原问题、所需范围及原因交导演处理。回件分别列本人已保存的观察编号和从本次 Run 读回的已关闭问题编号，仍待核实的原问题继续保留。审片作者依[工作台操作](../../web-editor-operator/SKILL.md)在页面使用票上实际收件人作为观察者，按本票问题取帧或实际播放，保存观察或登记问题。复查在新版工作台从原问题进入“在本版复查”，核对新版问题及前后接点，记录实际结果。回件填写 `project_action` 的 `record_editorial_quality_review`，`params: { evidence_ids: [实际工作台观察编号] }`。程序从父 Run 读回同版、同范围的观察、问题与复查结果。最终独立审片使用导演选定的 Artifact。

## 工程交件格式

纯解说完整照排的 `manuscript.units[].adoptedRelation` 可引用单元正文中说明本片必须保留什么的原话。组包使用该原话标出本片采用要求，并继续随包交付完整原稿。

已办理的操作用 `{kind:"receipt",data:{objectType:"job",id:"实际 Job ID"}}`。素材和配音资产分别使用 `asset`、`speech_asset`。独立审片使用 `export_artifact_review`，`id` 填实际观察 ID，并给出本票选定的 `artifactId`。

由程序办理的操作用 `{kind:"project_action",data:{action,revision,params}}`。参数沿对应的业务 MCP 工具。项目、制作 Run、分派与幂等编号从票据确定。写入依赖前一项的实际对象时，等导演或原作者收到读回，再引用真实 ID。

| 动作 | 工具或提交字段 |
| --- | --- |
| `asset_request`、`acquire_asset` | `manage_asset_requirements`、`acquire_media_asset` |
| `apply_authored_script`、`submit_voice_synthesis`、`submit_speech_placement`、`generate_speech_captions` | 使用同名工具的业务参数 |
| `save_plan`、`prepare_handoff`、`adopt_visual` | `manage_visual_treatment` 保存候选、`prepare_motion_handoff` 固定同版稿和实料、`manage_visual_treatment` 写入导演采用 |
| `register_visual_work`、`start_visual_authoring` | `register_visual_author_motion_work`、`start_motion_authoring`。视觉作者按同版导演稿的制作方式提交 |
| `run_render_preflight`、`export_delivery` | `run_render_preflight`、`submit_export`。预检 Job 通过后把真实 `preflight_job_id` 交给正式导出 |
| `select_artifact`、`deliver` | 放在 `data` 中的 `artifactId` 和 `revision` 指向同一文件。主导演先选文件，独立审片回件后再签交付 |

创意原段、动态试剪和成片审核都记录实际观察方式与范围。作者能打开工作台及可播文件时按专业技能核看。只获得文本、分镜或抽帧时，如实交回该范围的实际证据及待核项。

## 部分接替后的派工与续接

从当前 Run 核对原分派、实际接替范围和剩余范围。剩余工作沿用原作者的 `assignmentId`，已完成且仍有效的原件随票接续。接替票写明当前职责、具体范围、被接替分派与原因，由宿主实际送达后登记新作者。委托跨多个负责人时退回导演拆票；发生负责人或范围错误时读回原票与现版分派。
