# 源码 MCP 的导演派工和回件

一部新片使用一个用户可见的制作聊天。主导演和作者都是这条聊天内的原生子代理，委托票保存在项目里。完整纯解说新片的任务文件含 `workspace`、稳定的 `operationId`、项目名、`authorInput` 用户原话与已知 `brief`。指定了源码 Runtime 时填 `runtimeOrigin`。恢复时在原制作聊天打开同一任务文件。

## 制作聊天怎样持续投递

首派和续派原样发送程序给出的收件人和消息。需要新增工作时，由导演签下一张票。催原票只提醒作者读取票号并处理当前欠项。在办共享消息传材料、观察及版本。

在 Node REPL 从仓库的 `scripts/production-host.mjs` 导入 `startProduction`，执行 `const run = startProduction(taskFile)` 和 `let state = await run.next()`。驱动后台连接源码 MCP，建立或恢复同一项目及 Run。单独运行 `npm run production:run -- <任务 JSON>` 会返回这一轮相同的待办或正式结果。原生协作工具由发起制作的聊天执行。

1. 在 `awaiting_host` 中读取 `state.dispatches`。第一张票交主导演。此后程序只按主导演的原件给专业作者出票。对每张 `hostAction=spawn_agent` 的票，宿主用原生 `spawn_agent`，把票的 `taskName` 原样传入 `task_name`，把 `message` 传入首条消息。不同作者可同时工作。同一委托首次消息随启动送出一次。
2. `hostAction=followup_task` 的票，用原生 `followup_task` 向票中 `agentId` 发送 `message`。确认原生调用成功后执行 `state = await run.sent(ticket, agentId)`，使用宿主工具实际返回的标识或已确认的完整子代理路径。一批独立委托逐票登记。
3. 宿主中断后先核对原聊天的派工记录和 `list_agents`。首派名称按原分派固定。已收到原票的子代理补登送达，尚未送出的才调用投递工具。`hostAction=confirm_delivery` 表示作者原件先于宿主回执到达，核对实际发送者和原票后补登 `sent`。续派须核对该票的实际投递记录，单凭作者存在不足以补登。
4. `waiting` 时查看 `outstanding` 中在办作者与 `waiting` 中的工程 Job。作者结束时先用 `run.next()` 接回正式原件；原票仍在办且作者已空闲时，用 `followup_task` 请本人在同一票补交。只有 Job 在运行时短暂等待后再取状态；作者与 Job 并行时也要定期取状态。名额暂满的票保留待投递，其余可办委托继续。确认某位作者无法接续后，用 `run.unavailable(ticket, reason)` 把实际原因交回导演决定接替。
5. 在每次返回的 `progressDispatches` 中，用原生 `send_message` 将阶段消息交实际子代理，调用 `run.progressSent(progressId, agentId)` 登记送达。阶段消息可以送进在办票。已结束且需要做新工作时，继续领取由导演签发的委托。带待决事项的进展在导演空闲时会续接原导演。投递中断时核对原聊天已经发送的进展编号，再补登送达。
6. 每次 `next()` 或 `sent()` 返回后，继续办理待对账、待通知和待送达的原票，按第 1–5 条登记实际送达。作者附的 MP4、试剪和工程可供看片。正式成片使用 `completed` 返回的 `editorUrl、artifactId、finalRevision、filePath、fileHash`。在工作台打开“本次正式成片”。导演认可了聊天附件而 Run 仍在办时，把实际欠件及原作者通知继续交导演。`blocked` 交代本次无法续办的具体原因，`abandoned` 按已终止处理。用户暂停时可用 `run.cancel()`，再用原任务文件续办。欠稿通知回件可用 `handling` 指定每个 `sceneId、unitId` 的办理方式。其 `resolution` 可引用本次新委托 `{kind:"order",index}`、在办同范围原票 `{kind:"ticket",ticket}`、其实际在办任务 `{kind:"job",jobId}`，或记录确需外部输入的事项与已尝试办法 `{kind:"external",need,attempted}`。

## 导演和作者怎样交件

子代理从本票 `message` 取得 `task` 与 `ticket`。在 Node REPL 中从同一模块导入 `withSourceMcp`，用 `withSourceMcp(task, async client => { ... })` 访问本票的源码 MCP。可以用 `client.listTools()` 查实际 Schema，用 `client.callTool({name, arguments})` 取得完整工具回执和图片。用 `coordinate_production({task,command:{action:"read",ticket}})` 领原文、版本和输入，打开仓库 `.agents/skills/` 中票列技能和参考。交件身份取票上宿主确认的 `sentTo`；首读时该字段尚为空，可在交件前重读原票。

主导演在自己的票用 `post_production_author_return` 提交 `deliveries`。专业委托共用 `kind:"director_order"` 及 `data` 中的 `responsibility、inputRevision、scope`。普通委托另填 `body、expected`。续派填原 `assignmentId`，指定相容岗位作者填 `recipientAgentId`，接替填 `replacementReason`。`inputRefs` 给可打开的原件或回执。创意和整片视觉由不同作者承担。迟加入的创意作者用新票的 `inputRefs` 领取已有素材或进展。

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

### 视觉作者正式试剪票

视觉试剪票填写：

- `expectedHandoff:"submit_comparison"`
- 当前 `draftId`
- 当前视觉作者分派和帧范围。

正式试剪票通过 `draftId` 带出下列原件，`inputRefs` 可附补充依据：

- `draft.path` 指向的当前冻结稿正文及 `draft.sha256`。
- 原片观察记录 A。
- 原片文件和采用范围。
- 结构化 B、C、D、E。
- 本片真实素材和绑定。
- 创意作者实际试用。

视觉作者先使用 `coordinate_production(read)` 读取当前同一份 `context.inputs.draft`。

**视觉作者必须先完成独立制作前检查，不能直接开始 `prepare_unit_trial`。**

按[视觉作者的制作前独立核验](../../visual-treatment-planning/SKILL.md)记录检查结果。

检查通过后，用当前视觉票的 `coordinate_production(progress)` 记录通过结论，再开始：

1. `prepare_unit_trial`
2. `render_unit_proof`
3. `render_reference_comparison`
4. `submit_comparison`

准备试剪时提交 `ticket、agentId、operationId、rootStartFrame、work`。准备 Job 成功后用其 Job 输出范围校样。校样成功后，渲染对照时提交原票、作者、操作号、校样 Job 和对照锚点。正式回件的 `handoff.submit_comparison` 交 `draftId、comparisonReceiptId`。

发现创意原稿存在原片理解、对象遗漏或关系简化问题，在当前视觉票用 `post_production_author_return` 提交 `handoff.return_draft`，给出当前 `draftId`、原片时间、本片帧位和影响。回件附原片实际对象、当前稿对应位置和具体差异。

主导演根据退稿内容续派原创意作者修订，创意重交票在 `inputRefs` 引用当前被退回的稿号。

视觉作者不得自行补写或批准创意改编。

### 原创意作者复核票

原创意复核票填写：

- `expectedHandoff:"review_comparison"`
- 当前 `draftId`
- 当前 `comparisonId`

通过 `coordinate_production(read)` 领取当前 `draftId`、`draft.path`、`draft.sha256` 和同版对照，打开同一冻结稿的 A 原片观察记录。

复核优先使用 A，不重新完整研究原片。

按原片时间轴核对本片原速连续过程，使用现有 `elementReviews`、`relationReviews` 提交结论。

发现创意迁移缺口时，明确定位原片时间和本片帧段。

### 视觉作者正式接件票

原视觉作者接件票填写：

- `expectedHandoff:"accept_draft"`
- 当前 `draftId`
- 当前 `comparisonId`
- 当前 `reviewId`

确认创意复核和实际视觉对照属于同一冻结稿、同一版本。

原稿缺口继续退回原创意作者；实际实现偏差由原视觉作者修复。

### 票据与版本要求

视觉试剪、创意复核和正式接件票的 `scope` 均取该稿精确的 `frames`。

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

- A：原片研究与观看证据。
- B：原片独立视觉元素。
- C：本片替换映射。
- D：连续演出关系。
- E：迁移试用与作者结论。

创意作者在正式稿的 `template.research.watchEvidence.reverseAudit` 填第二遍原片观察及回写记录，字段与样例见[反向查漏](../../creative-reference-to-sequence/references/full-reference-transfer.md#独立反向查漏)。E 取创意作者逐单元连续观看实料试演后的原话，交稿脚本只传递已填写的值。E 为 `blocked` 或 `adaptation_pending` 时，用原票 `progress` 提交阶段原件及下一步。只有 `ready` 稿使用 Manuscript 正式回件和 `submit_draft`。主导演确认正式原稿、参考、素材、试用及批准均与当前票对应，再交视觉作者。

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

> 本票对应冻结稿 `{draftId}`，制作范围为 `{startFrame}` 至 `{endFrame}`。用 `coordinate_production(read)` 领取当前稿，从 `draft.path` 打开正文 A，核对 `draft.sha256`、参考身份、帧段、模板、素材及审批。独立原速观看完整采用区间，对照 A、B、C、D。通过时在原视觉票登记检查记录，再开始 `prepare_unit_trial`；发现原片理解或创意迁移缺项，附原片时间、稿件位置和差异，用 `return_draft` 退回当前稿。试剪按 B+C+D 完成，用 `submit_comparison` 交同版动态对照。视觉实现偏差由原视觉作者修复，主要视觉改编由主导演审批。

主导演按冻结原稿签发试剪票，保留独立元素的身份、范围和关系。原稿缺项时先由原创意作者修订，正式制作采用修订后冻结的当前稿。新稿生效后以新票、当前素材绑定及对应复核结果为准。

原创意作者在本 Run 原票用 `coordinate_production(progress)` 交 `needsDecision:true` 和 `deviationRequest:{sceneId,unitId,reference:{kind,id,sourceSha256,startMs,endMs},elementId,original,replacement,targetRange:{startFrame,endFrame}}`。进展正文交代补材、取景、观看损失和相邻接点。主导演在本人原票回件填写 `decidedProgressIds:[progressId]` 和 `deviationDecisions:[{progressId,outcome:"approved",reason}]`，拒绝使用 `outcome:"rejected"`。获批后原创意作者用 `approvalProgressId` 引用该进展提交新稿，再办理同版对照、复核与接件。确认返修的是本版视觉实现时，用 `revise_comparison` 引用当前稿、对照及创意复看回执，并写问题位置和影响，待导演续原视觉试剪票。

## 在办进展与阶段审片

导演更换在办阶段审片票时，在新版导演委托中填 `replacesReviewTicketId`，指向同一原审片分派的旧票，并带上新版复查范围及原问题编号。程序接替旧票后仍由宿主实际投递新版并登记收件。迟到的旧版结论随旧票保存。

主导演在委托的 `shareWithAssignmentIds` 写本轮共同收件人的现任分派编号。同一份导演回件里新派的作者用 `shareWithOrderIndexes` 引用其委托在 `deliveries` 中的位置，从 0 开始。程序在对方收到委托并登记分派后送达已有进展。导演在正文写清共同看片要解决的问题和原范围内可以提出的补充请求。作者用 `coordinate_production` 的 `progress` 在原票提交 `ticket、agentId、operationId、revision、body`，用 `refs` 附可打开的受管原件、源区间或同版预览。素材尚待取得时，素材作者可在原票填写 `acquisition: { candidateId, sourceRangeMs? }` 让程序提交任务。用原 Job 查结果，取得可用素材后以新阶段编号交 `assetId`、真实版本和可播放范围。导演收到全部在办进展。其他作者按票收到阶段消息，使用各自的在办委托，以 `replyToProgressId` 引用同一份原件并提交意见。要请导演作取舍时填 `needsDecision: true`。主导演在正式回件中用 `decidedProgressIds` 关联本次已处理的待决进展。已登记的问题可以附 `findingId`。用 `read` 读回 `sharedProgress` 和实际送达情况。阶段进展提交后继续原工作，结束时使用正式回件。

阶段审片由主导演签发 `responsibility: review` 的帧段票，指定 `inputRevision` 和 `stageReview: { workbench: true }` 或 `stageReview: { previewJobId }`。程序在父制作 Run 内提供固定版本的工作台入口或已就绪预览。复查票在 `stageReview.findingIds` 指定原问题。审片作者依质量核验技能观看，以 `project_action` 的 `record_editorial_quality_review` 交观察和问题。程序绑定真实作者、版本及票上媒体，回读 `evidenceIds` 和 `findingIds` 交导演。复查时先用质量工具登记新版的实际观察，观察者填本票实际收件人。正式回件的 `resolutions` 引用这些证据编号和本票指定的原问题。最终独立审片继续使用导演选定的 Artifact。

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
