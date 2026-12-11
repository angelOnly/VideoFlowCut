# VideoFlowCut 源码主任务、导演派工与 MCP 接续开发方案

2026-11-28 开发记录。当前源码把导演和作者作为同一制作聊天下的原生子代理运行。实际入口和投递方法见[制作聊天操作](../.agents/skills/production-coordinator/references/source-dispatch.md)，开发验证见第 9 节。第 1 至 8 节保留此前后台作者会话方案的设计与测试记录。

## 1. 从用户入口定义完成

用户提交一次制作请求。主程序建立或恢复同一项目和制作任务，接续一位主导演。主导演决定每轮派谁、办什么、接哪版、是否返修。创意作者交实际检索和观看形成的参考原件，视觉作者持续负责整片剪辑与美术。主程序执行已签发的委托和项目操作，直到从项目读回导演选定、经独立审片的正式文件。

| 当前实现 | 改完后的行为 | 拟替换的旧做法 |
| --- | --- | --- |
| `production:run` 每次处理一个操作，`next` 同时列出历史回件和当前待办 | 同一个入口持续处理当前任务。用户再次用同一任务启动时，可以续办或取回已完成结果 | 聊天逐条选择 `issue`、`reconcile`、`notify`，或者根据目录中的 MP4 自行收口 |
| 导演票能限定负责人，但看料意见、正式原稿和实际试剪都可以通过文字回复返回 | 看料意见作为阶段进展回导演。正式交接按对应原件、动态对照和项目写入回执推进 | 将“某作者已回复”解释成“该作者负责的作品已完成” |
| 项目、制作记录、作业和导出已有各自的身份 | 时间线和素材以 Project/Revision 为准，原件与采用以 ProductionRun 为准，投递以派工票为准，异步结果以 Job 为准，交付以 ExportArtifact 为准 | 再维护一份聊天里的当前版本、总时间线或最终文件清单 |

对外保留一个入口 `npm run production:run -- <任务文件>`。新建使用稳定的 `operationId`、用户原文、片型对应入口和已知规格。比如用户明确要求横屏，调用者填写现有 `brief.aspectRatio="16:9"`，程序用 `read_project` 核对实际画布。运行中的进展可以展示“等哪位作者、哪一个 Job、哪一场需判断”。对外的成片结果包含 `projectId、runId、finalRevision、artifactId、文件位置、文件哈希`，均从正式记录读回。

## 2. 程序逐文件改动

| 文件和修改位置 | 开发内容 | 完成标志 |
| --- | --- | --- |
| [scripts/run-explainer-production.ts](../scripts/run-explainer-production.ts) 的 CLI 主函数、`callProductionTool` | 将任务入口改成读取一次任务、建立一次源码 MCP 客户端、运行到完成或明确阻塞。连接从仓库根启动 `node --import tsx apps/server/src/mcp.ts`，传同一 `VIDEOCUT_WORKSPACE` 和 Runtime 地址。启动时发现工具并读 `read_runtime_release`。连接断开后重连、重读原任务 | 用户只传任务文件就能启动和恢复。stdout 最后只输出本次结果，进展和诊断走独立输出。原单步函数供协议测试调用 |
| [scripts/production-host.mjs](../scripts/production-host.mjs) 的 `productionStep` | 替换为后台启动整次运行的 `startProduction(taskFile)`。沿用 Windows 隐窗启动、输出和退出码处理，增加整次运行的取消句柄。移除第二个“本次操作 JSON”参数及逐步拉起子进程的用法 | 桌面宿主只启动一次。停止宿主保留可恢复记录，用户明确放弃制作才结束 Run |
| 拟新增 `scripts/production-driver.ts` | 实现办理循环，负责读待办、登记正式原件、出票、投递、送回导演、跟踪 Job 和读取最终文件。按同一作者会话顺序送票，不同会话可以并行。该文件不包含镜头规则或按岗位排列的流程表 | 即使所有作者的回件都在宿主离线期间到达，恢复后也能逐张办理 |
| 拟新增 `scripts/production-author-session.ts` | 封装本机 Codex 会话的启动、恢复、消息接受回执、历史查询和取消。固定工作目录、源码 MCP 配置、当前任务和票内本地 Skill 路径。复用仓库已验证的 app-server 协议交互，避免把 OpenDesign 制作服务变成所有作者的前置依赖 | 同一导演或作者可以跨进程继续；每次投递能指出真实 thread、turn 和票号 |
| [scripts/production-host-dispatch.ts](../scripts/production-host-dispatch.ts) 的 `HostTicket / HostDispatchLog` | 在现有派工 SQLite 保存票的目标 thread、已接受的 turn、工程操作结果和上次已通知的结果身份。为同一制作任务增加一个有期限的宿主占用，同一时刻由一个驱动办理。事务只用于认领和落回执，等待作者、网络、渲染期间释放事务 | 两次启动不会各派一套作者；重启可以区分待送、送达待回、已回待登记和已登记待通知 |
| [scripts/production-coordination.ts](../scripts/production-coordination.ts) 的 `taskSchema / productionRun / envelope / next / issue / notify / reconcile` | 启动时校验已知规格，重复打开已完成任务可读回原文件。增加投递前绑定会话的短操作。让 `next` 明确返回尚待对账、尚待通知的回件和未办的导演原件。工程拒绝随本票返回原因。正式创意原稿增加可签发的 `expectedHandoff="submit_draft"`，接件规则见第 4 节 | 程序根据持久事实就能办理下一步；读状态没有副作用；导演的回件不会触发给自己无限发通知 |
| [scripts/production-author-deliveries.ts](../scripts/production-author-deliveries.ts) 的 `directorOrderSchema / deliverySchema / submitAuthorDelivery` | 保留 `story / scene / research / handoff / director_order`。按第 4 节接入需要宿主执行的工程动作，以及只需核对的已办理回执。每项用原票号和交件序号确定操作身份，保存业务工具的真实返回 | 素材、研究、试剪、采用、制作和交付都能指向具体原件或对象；主程序无需从自由文字猜测应写什么 |
| [apps/server/src/mcp.ts](../apps/server/src/mcp.ts) 的 `productionTools`、两个协调工具和 [apps/server/src/motion-tools.ts](../apps/server/src/motion-tools.ts) 的相关注册 | 保持 `coordinate_production`、`post_production_author_return` 为短请求。为新增的有限工程动作取得已注册业务工具的句柄，沿原工具的输入 Schema、处理器和回读逻辑办理。修正工具说明中暗示“回件会自动送达”的措辞。宿主循环放在 MCP 进程之外 | 作者可以在主程序等待期间提交回件；多个 stdio 客户端看到同一份持久结果 |
| [apps/server/src/production-briefs.ts](../apps/server/src/production-briefs.ts) 的 `productionCoordinationView`、[packages/edit-application/src/production-progress.ts](../packages/edit-application/src/production-progress.ts) 的 `productionProgress` | 继续从正式项目推导作品缺项、原件、等待范围和完成条件。缺少独立审片材料时补齐票内的 Artifact、原片、对照和播放范围。保持已有的 completed 后才返回选定 exports 的行为 | “需要导演判断”有原件和范围可看，领域待办只供导演决策；只有签发过的委托进入投递列表 |

保留现有媒体、动态作品和渲染 Worker。它们消费 Job；作者会话消费主导演的票。Windows 后台启动继续复用仓库内已有的隐藏子进程辅助代码。运行时技能从源码树加载，发行副本仍由既有同步脚本在发行阶段生成。

## 3. 宿主与 MCP 怎样接续

### 3.1 三种消息各用自己的接口

| 谁向谁发 | 调用与关键字段 | 返回后谁继续 |
| --- | --- | --- |
| 主程序 → 源码 MCP | `coordinate_production({task, command:{action:"open"}})`。取得父制作的 `projectId、runId` 和导演启动票 | 宿主打开或恢复导演会话。重复启动先读终态 |
| 宿主 → 真实作者 | 本机 app-server 完成 `initialize / initialized`，调用 `thread/start` 或 `thread/resume`。获得 `thread.id` 后，拟新增 `bind_session(ticket,agentId)` 先落盘，再用 `turn/start` 送领票通知。消息带票号，`clientUserMessageId` 使用票的 UUID | 收到 turn 接受回执后，宿主用 `coordinate_production({task,command:{action:"sent",ticket,agentId,turnId}})` 登记。这里的 `turnId` 是拟补字段。真实 thread ID 作为会话身份 |
| 导演或作者 → 源码 MCP | `coordinate_production({task,command:{action:"read",ticket}})` 领原文和原件。用现有 `post_production_author_return({ticket,agentId,reply,attachments,remaining,deliveries})` 交回。后者顶层直接传回件，当前接口没有 `task` 或 `command` 外壳 | MCP 持久保存原件，主程序读回。同票重报同一份原件可对账，更正使用原作者的新票 |
| 主程序 → 项目与导演 | `reconcile(ticket)` 对账工程交件。专业作者的回件用 `notify(sourceTicket)` 取得导演通知票，再实际投递并登记 `sent`。导演原件里的委托用 `issue(sourceTicket,deliveryIndex)` 出票 | 导演得到作者原文、正式写入的对象和具体缺口。下游票引用同一组原件，宿主原样投递 |

真实会话凭 `read(ticket)` 取得导演原话、票内 `skills` 和上游原件。现有 `roleSkills` 已将创意研究对应到 `creative-sequence-design`、`creative-case-library`，整片视觉对应到 `visual-treatment-planning`、`creative-reference-to-sequence`，动效研究对应到 `motion-case-library`。拟在 `production-author-session.ts` 把每个票内技能 ID 解析到本仓库的 `.agents/skills/<id>/SKILL.md`，让收件人打开全文和其中指定的参考。导演签发试剪时，原视觉作者同时领到创意原稿、可播原段和本片实料，可直接据此动手剪。`sent` 只登记送达，实际效果在下游拿到的试剪和首版上核看。[源码岗位映射与领票](../scripts/production-coordination.ts)

源 MCP 客户端使用仓库 SDK 建立 stdio 连接。每个作者会话按同一工作区和 Runtime 注入源码 MCP；独立进程各自建立连接。领取消息应携带 workspace、父制作 projectId/runId、实际 assignmentRunId、assignmentId 和票号。独立审片票尤其需要这两个 Run 的区别。领票在父制作的派工账里查，审片写入票所属的 `review_only` Run。当前 `envelope` 应在一处装配这些字段，作者不从文本或目录猜 ID。

本机 Codex 0.144.4 的协议声明包含 `thread/read({threadId,includeTurns:true})`、`turn/start` 的 `clientUserMessageId` 以及返回的 `turn.id`。该消息 ID 用来关联回执。发生“发送后、写 sent 前”中断时，按已绑 thread 查历史中的票号和 turn，并检查原票是否已有作者回件；确认已接受就补登记，确认未接受才发送。历史暂不可读时保持“送达待核”。`turn/completed` 用于唤醒宿主，专业完成以该票上的真实原件为准。[仓库已有的本机会话实现](../components/open-design/apps/daemon/src/agent-protocol/codex-app-server/session.ts)

### 3.2 一次办理循环的次序

1. 按工作区和父 Run 取唯一宿主占用，新开工用稳定 `operationId` 推导同一 Run 身份。驱动运行时续约，接替者在占用到期后先核对原票、会话和作业。开工或恢复并读取 `next`，先处理真实回件。作者可能比 `sent` 回执更早交件，此时先对账真实收件人，保留原件。
2. 从现有票据派生拟新增的 `pendingReconciliations` 和 `pendingNotifications`。前者只含尚未办理的正式交件；后者按“来源票、现任导演分派、本次结果”去重。一次票含多项交件时保存逐项成功或错误，成功项重启后直接读回。纯看料回复也送导演，并附 `remaining`。
3. 办导演已签的 `pendingOrders`、已授权工程动作及未送的 `dispatches`。导演自己的工程写入产生了下游需要的对象，或出票被拒绝时，用 `resume_director(operationId)` 带回原票、结果和范围。操作身份由来源票、交件序号和本次已落盘结果确定。导演的回信本身不生成作者回件通知。相同错误只报一次，待输入变化或导演签发新的决定再办。
4. 有 Job 或作者在途就等待。原委托确实依赖某个 Job 时，主程序用 `update_production_run(action="watch_job",job_id,job_scope,required,next_action,…)` 登记。作业没有作者回信也能续办。比如 OpenDesign 已交首版，宿主按 `after_sequence` 读出 Work、冻结版本及场面范围，以“原 Job＋回执序号＋现任导演”产生一次 `resume_director`，落盘已办理的序号，导演据此续派原视觉作者核看。普通作业按原 Job 与实际终态办理。作者 turn 事件和有界轮询均可唤醒宿主；等待只占用该场依赖。若仍有领域缺项而该范围已无在途工作，仅在缺项或依据变化时将其交导演。
5. 会话已结束但票上没有原件时，先查持久记录，再续接同一作者补交原票。若原作者确实无法提交，带原因通知导演决定接替，其他可办范围继续。只有作品条件就绪且导演已明确签发交付，才办最终收口。可恢复断线重连原项目；服务故障保留任务、身份和最后回执。外部条件确实阻断时返回具体缺口和恢复入口。

现有 `productionQueue` 是进程内请求串行器。把长等待写进其处理器，会让同一进程中排在后面的作者回件无法办理。新的驱动在事务外等待，持久票据负责跨进程恢复。

## 4. 正式交件、工程操作与制作接口

### 4.1 用现有协议接通创意和视觉

下表以一组导演委托说明程序该接哪份作品、交给谁。作者按现行技能判断参考、镜头和剪辑效果。导演可先给视觉作者发看料委托，同时给素材作者发取材委托。有本片代表性实料后，导演发正式研究票。拟新增的 `expectedHandoff="submit_draft"` 归 `creative_research`，此时传场面、范围、用户文案和本片素材；`record_unit_handoff` 已支持提交原稿，`draftId` 在实际登记后产生。本次增加的是导演在委托上点明正式原稿的能力。修改 `issue` 原有“复核归创意、其余归视觉”的判断，显式对应正式原稿、试剪、创意复核和视觉接件四个动作。

| 阶段 | 作者怎样工作 | 宿主读回什么，下游用什么 |
| --- | --- | --- |
| 取得本片素材 | 素材作者提出或续接素材需求，用 `list_asset_providers → search_media_candidates` 比较真实视频候选，交候选 ID 和需要的动作。宿主办理下载，原作者看片并选源段 | 跟踪获取 Job，核对受管 Asset、来源、可剪源区间及实际动作。创意与视觉拿到可打开的文件；缺关键动作由导演续派补材 |
| 正式创意原稿 | 创意作者用 `search_creative_cases` 实际检索。若返回 Job，则 `track_job` 后依结果的 `readback.tool/arguments` 取候选页；比较候选，用 `read_creative_case` 取得原片并连续观看选段。写本片素材如何从入口经过关键动作抵达出口、下一场如何接 | 同票交 `research(creative_research)` 与 `handoff(submit_draft)`，复用现有 `researchIndex` 关联先登记的研究。读回 `creativeDecisionId、draftId`、参考资料库版本指纹、原片源毫秒、项目目标帧、本片 Asset 和源段 |
| 动态试剪 | 导演按 `draftId` 委托原视觉作者，`expectedHandoff="submit_comparison"`。视觉作者原速看原段，完整新制时用 `search_motion_mechanisms` 主动检索，用 `read_motion_mechanism` 读回候选并观看适用机制。作者决定如何用实料、镜头、运动和剪点把这一场接到下一场，剪出试样后用 `render_reference_comparison` 生成同状态和连续过程对照 | `submit_comparison` 返回 `comparisonId`，带对照视频、`stillRange` 和 `timeMapping`。单张截图和试剪建议保留为阶段材料 |
| 复核与正式接件 | 原创意作者在 `review_comparison` 逐段核对。若关键中途遗漏，交 `issue` 及原片时刻、本片帧和影响；导演按原因派原视觉重剪、原素材补材或原创意重选。通过后原视觉作者用 `accept_draft` 接同一版 | 每次新试剪有自己的 `comparisonId`。当前 `draftId、comparisonId、reviewId` 与接受者对应。视觉作者据此完成整片导演稿、时间计划和相邻场面的接续 |

从零制作时，将实际检索 Job 作为本次研究所引用的 `receipt` 一并交回，允许多个场面引用同一次有效检索。宿主按 Job 回读同项目的查询、库指纹和真实候选页，确认语义检索已完成，再将研究原文、采用卡和连续观看区间交下游。候选的适配理由和动态试剪的成败仍由作者判断。动效研究可由原视觉作者兼任。导演在视觉分派送达后使用现有 `recipientAgentId` 指定同一作者承接 `motion_research` 和该项技能，沿相应分派登记机制研究。创意与视觉保持独立。[职责和研究准入](../packages/edit-application/src/production-coordination.ts)

举一个退件例子。假设创意原稿要求小窗扩展时逐步露出下一场的主体，视觉作者交来的试剪却从小窗直接切到全屏。程序可以登记这条试剪和它的时间映射。原创意作者看对照后，以 `issue` 指出漏掉的中途、原片时刻和本片帧位。主导演据此续派原视觉作者。视觉作者重剪动作及下一场入口，交新版对照，原创意作者再看同一段。首版回到项目后，两位作者各自在实际作品上复看采用范围，导演据此决定返修或签发正式导出。

### 4.2 程序怎样获得可执行的工程请求

当前可对账的正式交件涵盖叙事、场面、研究和单元交接。视觉作者选择哪种制作方式、导演选中哪个导出文件，仍需可执行的传递方式。建议仅扩展现有 `deliveries` 的两种原件，沿同一票据收发。

- 拟新增 `kind:"receipt"`。用于已在委托范围内通过正式工具办理的任务，例如获取的 Asset、配音 Job、字幕修订和独立审片观察。填写对象类型、真实 ID 和适用范围；审片还带 Artifact、审片 Run、assignment 和观察 ID。程序调用相应读取工具核对身份、范围和结果，将回读值送导演。已办理的写入只读回一次成果。
- 拟新增 `kind:"project_action"`。用于须由宿主正式办理的下表动作。票据给出固定的动作名及其业务参数；项目、作者、Run 和权限由当前票绑定。实现为有限的 TypeScript 判别联合。复用对应业务 MCP 的 Schema 和处理器。已有 `story/scene/research/handoff` 继续走原分支。外部操作的输入、结果和错误按“票号＋交件序号”保存。长稿和源码在接件时冻结或引用已有不可变副本；延后办理不会无声读入随后被改写的外部文件。

| 拟支持动作 | 由谁给原件 | 已有 MCP 和必须读回的结果 |
| --- | --- | --- |
| `asset_request / acquire_asset` | 素材作者给需求、候选及采用的下载选项 | `manage_asset_requirements` 返回真实需求，供素材作者搜索。宿主按选定的 `asset_candidate_id` 调 `acquire_media_asset`，从原 Job 读回 Asset，再用 `inspect_asset / read_asset_provenance` 读真实文件、时长和来源。给作者回的是新素材和所选源段 |
| 锁稿、配音、上轨与字幕 | 文案或声音作者给本次采用正文、SpeechSegment 和表演要求；用户锁稿保持原文 | 该组动作以既有工具名列入同一有限清单。用 `apply_authored_script` 写入选定正文，`submit_voice_synthesis` 取得 Job，`read_speech_asset / read_speech_timing` 回读实测声音。需要安排上轨、生成字幕时分别走 `submit_speech_placement / generate_speech_captions`，读回实际轨道和字幕。视觉作者据实测声轨定剪点 |
| `save_plan / prepare_handoff` | 视觉作者交候选视觉计划、整片导演稿、时间计划、场面和绑定 | `manage_visual_treatment(action="upsert")` 保存候选。用 `prepare_motion_handoff` 的 `brief_path、timing_plan_path、selected_scene_ids、scenes` 等真实字段固定资料，取回 `manifestPath、manifestSha256、selectedSceneIds`。视觉设计引用这份 `delivery_ref` |
| `adopt_visual` | 主导演签发，引用同版 `visual_design` 与清单 | 先沿现有 `research(phase="adoption")` 登记决定，取真实决定 ID，再 `manage_visual_treatment(action="adopt")`。读回采用的计划、素材和新 Revision；同一回件有依赖时先写前项再填真实 ID |
| `register_visual_work / start_visual_authoring` | 在已采用范围内，由持续负责的视觉作者选择直接制作或委托 OpenDesign | 直接制作用 `register_visual_author_motion_work`，传视觉分派、`work` 和 `target:{action:"whole_film",manifest_sha256}`，回执的 Job 标识是 `id`。委托制作用 `start_motion_authoring`，传 `visual_treatment_ids、opendesign_request、target:{action:"whole_film"}`，回执是 `jobId`。两者都带各自要求的 Run、Revision 和幂等键；分别通过 `track_job` 或 `wait_motion_authoring` 接回固定 Work、版本与范围。原视觉作者在工作台连续复看并办理实际返修 |
| `export_delivery` | 主导演根据已登记的同版首版观察签发 | 使用 `submit_export(project_id,revision,purpose="delivery",idempotency_key)`，按现有预检要求办理。`track_export(job_id)` 取回实际 Artifact，`read_export_artifact` 读取目标 Revision、文件哈希、技术校验和文件位置 |
| `select_artifact` | 主导演选定上述具体文件 | `update_production_run(action="select_delivery_artifact",artifact_id,expected_audit_version,operation_id,…)` 写入父 Run；读回 `deliveryArtifactId`。此后才能给独立审片作者出票 |
| `deliver` | 独立审片返回后，由主导演签发该 Artifact 的交付决定 | 主程序核对选定文件和当前观察，按实际条件办理关联审核任务及主任务收口。对主 Run 调 `complete_production_run(project_id,run_id,final_revision,completion_scope,operation_id)`，检查 `status="completed"`、`evaluation.ready` 并再次读回同一 Artifact。用受管项目根解析 `relativePath`，返回实际文件和 `fileHash`。`incomplete` 连同缺项回导演 |

一个最小例子。正式试剪票继续使用现有形状 `{kind:"director_order",data:{responsibility:"visual_design",assignmentId,inputRevision,scope,body,expected,expectedHandoff:"submit_comparison",draftId}}`。程序只在原稿、参考和本片实料齐备时出票。最终签发拟使用 `{kind:"project_action",data:{action:"deliver",artifactId,revision}}`。这两段是结构示意；变量均由本次任务读回。工作区根、项目目录、作者会话和文件夹名都不能替代上述对象身份。

审片沿现有实现。导演签 `responsibility:"review"`、父 Run 已选 `artifactId` 和整片范围。`issue` 建立关联的 `review_only` Run。独立作者实际观看最终文件，用 `record_export_artifact_review` 传子 Run、自己的 `assignment_id` 和与该分派一致的 `observer`，登记观察、范围及 Findings；父 Run 读取该文件的审片记录。发生返修时保留旧 Finding，重新导出并选定新 Artifact，独立作者在新版完成整片观看和原问题复查。用户明确认可时才有单独的人工批准动作。

## 5. 具体改哪份技能文件，写入哪段文案

以下文件位于仓库的 `.agents/skills/`。流程文字写入制作协调技能下的 `task-routing.md`、`source-dispatch.md`，以及导演和作者共用的 `PROJECT_REVISION_AND_HANDOFF.md`。第 5.4 节另列四份岗位简介。

四个岗位入口各修改一次第 3 行的 `description`。主导演、创意作者和视觉作者先写清对成片效果的职责，制作协调写清如何根据作品问题续派原作者。创意检索、美术、动效、运镜、试剪和审片仍按岗位正文执行。完整简介见第 5.4 节。

下面逐个给出文件位置和可直接复制的 Markdown。第 5.1、5.2 节每个框对应一处编辑，第 5.3 节给出一个短文件的完整成稿。第 2 至 4 节的程序和 MCP 接口接通并验证后，再把这些文字写入技能目录。

### 5.1 写进制作协调技能的任务分派说明

文件为 [.agents/skills/production-coordinator/references/task-routing.md](../.agents/skills/production-coordinator/references/task-routing.md)。共 5 处。

**① 第 9 行，替换“按用户实际范围分派”中的整段。** 原段写着“主任务依据 Run 待办向当前聊天的作者实际发送委托”。这一段改成下面四句。

```markdown
制作完整无真人口播解说新片时，在第一份正式派工前打开[制作派工入口](source-dispatch.md)。
主导演看当前文案、已有素材和作者交回的作品，决定这一轮由谁做哪一段、使用哪一版材料、交回什么，然后签发委托。
主程序把导演的原话和材料送给指定作者。作者会话确认收件后，程序登记实际收件人。
作者交回作品后，程序把原件和项目登记结果送回同一位主导演。主导演看过作品，再决定采用、补材、试剪或返修。
```

**② 第 232 行，在“名额不足时续接与接替”标题下插入一段。** 插在现有“分派前用 `list_agents` 核对实际列表”之前，写入下面三句。

```markdown
完整纯解说新片由主程序按原委托恢复同一位作者的会话，把当前作品、版本和剩余工作交回本人。
确认原作者无法继续时，程序把原因及已有原件送回主导演，由主导演决定是否换人、由谁接手。
下文的聊天名额检查适用于使用聊天工具派工的任务。
```

**③ 第 278 行，替换“每次回件后执行下一项”标题下的首段。** 原段从“作者回件后，根据当前 Run 登记实际原稿”开始。整段改为下面的文案。

```markdown
作者回件后，根据当前 Run 登记实际原稿、对照、复核或作品。
程序用 `reconcile` 登记工程原件，用 `notify` 取得导演通知票，再把票实际投递到现任主导演的会话。导演同时收到作者原文、可打开的原件、项目登记结果或退件原因。
主导演看过回件后签发下一项委托。缺创意原稿时续派原创意作者。要试剪时，把固定原稿、可播参考原段和本片实料交原视觉作者。试剪回来后，把同版动态对照交原创意作者复核。
阶段摘要、素材或校样仍按其实际状态办理。返修时一并传递同一参考、原问题位置和当前作品。每次回件读回同一 Run 并推进有实际输入的工作。
```

**④ 第 280 行，替换下一张表的表头。** 原表头为 `| 当前读回结果 | 主任务执行 |`。将这一行替换为下面一行，表内各状态对应的创作和审片要求照原表执行。

```markdown
| 当前读回结果 | 主导演据此决定的后续工作（程序按签发结果办理） |
```

**⑤ 第 299 行，替换“等待、续办与阻塞”中的等待说明。** 找到含有“只剩必要 Job 待回件时，在当前回合继续跟踪”的段落。整段写成下面这样。

```markdown
辅助分析超时后，按[参考辅助分析等待超时](project-writes.md#参考辅助分析等待超时)对账。
可从实际原片和试摆取得所需证据时，交相应作者继续核对，按实际观察方式登记。
只剩必要 Job 待回件时，主程序等待已登记的原 Job。用户暂停、宿主结束或服务不可用时，保存原 Run、Revision、Job 和下一项动作。
再次用同一任务文件启动时，程序读回原 Job 和已经登记的结果，从待办处继续。使用聊天派工的任务在当前回合继续跟踪。
```

### 5.2 写进导演与作者共同使用的项目交接说明

文件为 [.agents/skills/_shared/PROJECT_REVISION_AND_HANDOFF.md](../.agents/skills/_shared/PROJECT_REVISION_AND_HANDOFF.md)。以下 3 处都在“代理角色与交接”一节。

**① 第 15 行，在现有 OD 段落前插入一段。** 下框写在“视觉作者交导演稿、实际素材映射和时间计划”之前。原段紧跟其后，说明委托制作的实际交接。

```markdown
完整纯解说新片由视觉作者在整片设计冻结后选择直接制作或委托 OpenDesign（OD），并把选择写入同版导演稿。
直接制作时，程序登记视觉作者交回的受管作品，把可播版本和返修回执交回本人。
本页向 OD 送稿、续作和返修的步骤，适用于视觉作者选择委托 OD 的作品。
```

**② 第 19 行，替换派工工具所在的整段。** 旧段开头是“宿主按主导演签发的票调用 spawn_agent 或 followup_task”。下面是替换后的完整段落，含作者在工作台直接创作和保存观察的原有职责。

```markdown
完整纯解说新片由主程序按主导演签发的委托投递或续接真实作者会话。其他使用聊天派工的任务，由宿主按导演委托调用 spawn_agent 或 followup_task。
已授权子代理按需读取相关 Skills 并直接创作，不递归分派，不为案例资料新增代理。
主导演决定正式操作的范围和顺序，宿主按确定参数提交。
受委派负责人可以通过工作台已有持久化控件完成明确范围的修改，并保存自己实际执行的观察、问题和复查结果。
素材登记、生成或渲染 Job、制作采用和生产收口由主任务提交。
```

**③ 第 21 行，替换分派登记所在的整段。** 旧句“视觉作者的同一分派登记三项职责及实际使用的方法，接回三项实际结果”会把独立创意作者的成果也记给视觉作者。下面是替换后的整段。

```markdown
每次委派写清专业职责、Skill、范围和交回对象；主任务使用宿主返回的 agentId，自行生成此次真实派发的 assignmentId，并保存实际 inputRevision。建项前探索的版本可为空；建项后交付真实项目版本。
完整纯解说新片由独立创意作者交可播参考原段、精确采用区间和用本片实料写成的创意原稿。原稿和对同版试剪的复核结果记在这位创意作者的分派下。
原视觉作者交用本片素材剪出的动态试剪、整片导演稿、实际首版和返修结果，持续负责构图、美术、运镜、动效、剪点与场间接续。
视觉作者兼任动效研究时，把实际检索、观察及采用的机制记在本人的动效研究分派下。其他范围按实际分工登记。
接回时核对实际发送者和当前负责人，审计字段只保存来源声明。
```

### 5.3 写进制作协调技能的源码派工操作说明

文件为 [.agents/skills/production-coordinator/references/source-dispatch.md](../.agents/skills/production-coordinator/references/source-dispatch.md)。它现在共有 9 行。原第 3 行说明怎样启动，第 5 行说明如何送达，第 6 行规定签哪种委托，第 8 行说明回件怎样送回导演，第 9 行规定何时交付。下面给出这 5 处修改合并后的**完整文件**，从标题到末句可整体复制。

```markdown
# 源码 MCP 的导演派工和回件

完整纯解说新片从仓库根目录运行 `npm run production:run -- <任务 JSON>`，创建或恢复同一项目和制作任务。
Windows 宿主可从 Node REPL 调用 `scripts/production-host.mjs` 的 `startProduction(taskFile)` 后台启动。
再次启动时传同一个任务文件。主程序负责连接源码 MCP，向 `coordinate_production` 发送 `task` 和 `command`，持续办理这次制作。
首次 `open` 的 `task` 填 `workspace`、稳定的 `operationId`、项目名、`authorInput` 用户原话和已知 `brief`。恢复时使用同一工作区、实际 `projectId` 和 `runId`。

1. `open` 建立或恢复制作，只启动或定位一名主导演。
   主程序创建或恢复收件人的本机会话，用 `bind_session` 将票绑定到真实 `agentId`，再用 `turn/start` 送出领票通知。会话接受消息后，用 `sent` 登记票号、`agentId` 及返回的 `turnId`。
   收件人用 `read` 领取票内原文 `prompt`、技能、版本、材料和预期交付，并打开本仓库 `.agents/skills/` 中票上所列的技能及其指定的参考。
2. 主导演通过 `post_production_author_return` 在自己的票下交 `deliveries`。专业委托写成 `{kind:"director_order",data:{responsibility,inputRevision,scope,body,expected}}`。
   续派填 `assignmentId`。委托现任作者兼任相容岗位时可填 `recipientAgentId`，指定接替时填 `replacementReason`。`inputRefs` 填真实对象、固定文件或回执引用。
   委托创意作者交正式原稿时填 `responsibility:"creative_research"` 和 `expectedHandoff:"submit_draft"`。创意作者同票交研究和原稿，登记后取得 `draftId`。
   签试剪票用 `expectedHandoff:"submit_comparison"` 并附 `draftId`。请原创意作者复核时用 `expectedHandoff:"review_comparison"`，附同版 `draftId` 和 `comparisonId`。请原视觉作者正式接件时用 `expectedHandoff:"accept_draft"`，再附 `reviewId`。
   独立审片票写明已选 `artifactId` 和整片范围。
3. 宿主以 `issue` 传 `sourceTicket` 与 `deliveryIndex`。程序校验现任导演及原件，保留正文逐字原样。重复出票返回原票。宿主通知只带领票信息。送达不明时核对宿主实际会话，确认未送达后记录 `unsent`。
4. 作者用原票交 `reply`、`attachments`、`remaining` 和正式 `deliveries`。长篇 `story`、`scene`、`research` 和 `handoff` 可用绝对路径 JSON。阶段决定用 `research.phase` 指定创意研究、动效研究、视觉设计或导演采用。
   在委托范围内已办妥的项目操作交 `receipt`，附正式对象 ID、版本及范围。须由宿主办理的操作交 `project_action`，附动作名和业务参数。
   程序核对真实收件人，用 `reconcile` 登记原件、读回已办对象或执行待办动作。用 `notify` 取得导演通知票，把作者原文、原件及办理结果或退件原因送进现任导演的会话。会话接受后登记 `sent`。
   同一次回件的相同结果对应同一张通知票。主导演据实际回件决定下一项委托。
5. `next` 读取状态、已签待送票、待出票原件、作者回件、工程缺项和 Job。没有新回件但确需导演判断时，用 `resume_director` 和本次稳定的 `operationId` 续接同一位导演，交回当前 Run 和待判断范围。
   独立审片作者看完已选 Artifact 并登记审片结果后，由主导演签发该文件的交付决定。
   程序调用 `complete_production_run`。只有 `status` 为 `completed` 且 `evaluation.ready` 为真，才用 `read_export_artifact` 读回同一文件的位置和哈希并交付。
   返回 `incomplete` 时，把具体缺项送回主导演。阶段作品、审片和正式交付分别保存回执。
```

### 5.4 四个岗位入口第 3 行的技能简介

以下 `description` 已写入相应的源码技能文件。

**主导演**　[production-director/SKILL.md](../.agents/skills/production-director/SKILL.md)

```yaml
description: 组织整片文案、事实和真实素材，确定每场要让观众看懂什么、前后场在内容上怎样承接，并据此签发专业委托。观看试剪和首版，判断素材能否支撑讲述、采用的创意和动效是否在画面中讲清了内容，决定采用、补材或返修。
```

**创意作者**　[creative-sequence-design/SKILL.md](../.agents/skills/creative-sequence-design/SKILL.md)

```yaml
description: 为完整解说新片、主要讲法重做或指定场面，结合文案和本片实料检索创意案例库，比较候选并连续观看选中的原段。给视觉作者可播的参考区间和能从入口演到出口的创意原稿，写清观众先看什么、关键变化由哪份素材承担、下一场怎样接。用同版试剪和首版复核这些观看关系。
```

其“六、创意原稿交付”还明确写着“向同一制作 Run 交可试剪的 full_reference 原稿、可播原段和精确采用区间，附窗口、层级、文字、镜头和运动的完整分析、本片新素材及可用源区间、保留项和实料试用后的补偿。”

**视觉作者**　[visual-treatment-planning/SKILL.md](../.agents/skills/visual-treatment-planning/SKILL.md)

```yaml
description: 负责完整新片或主要视觉重做的实际剪辑与整片美术。用本片素材对照创意原段试剪，主动研究适用的动效机制，确定素材主次、构图排印、运镜、动作时值和声画剪点。连续看片判断主体是否清楚、关键动作是否看得完整、上一场的末幅能否接进下一场，负责首版到成片的视觉返修。
```

其“场间”一段还明确写着“若更改一场的出口会影响下一场，在当前稿同时改两侧。”

**制作协调**　[production-coordinator/SKILL.md](../.agents/skills/production-coordinator/SKILL.md)

```yaml
description: 供主导演依据场面目标和作品中的具体缺口签发、续接或退回委托，指明本轮所用的原稿、参考原段、素材或试剪。源素材缺动作时请素材作者补材，参考理解有误时请原创意作者复核，运镜或剪点走样时请原视觉作者重剪，再看新版是否解决了原问题。
```

## 6. 恢复、版本冲突与交件退回

- **创建或冻结的回执丢失。** 现有建项先创建随机项目再写本地指针；`prepare_motion_handoff` 也先生成随机目录。给这两处补可查回的操作身份。建项由 [MCP](../apps/server/src/mcp.ts)、[应用层](../packages/edit-application/src/index.ts) 和 [SQLite 项目仓库](../packages/edit-application/src/persistence/sqlite-project-repository.ts) 在建项事务中绑定同一 `operation_id` 和输入身份；冻结交付以同票同项生成固定目录，在完整清单就绪后发布。断线后先读原项目或清单，再决定是否补办。已有作业直接使用原幂等键和 Job。
- **并行工作引起版本前进。** 先跑通单项目办理循环，再调整 `issue` 中 `inputRevision === 当前 Revision` 的全局判断。对可以定位的研究和试剪，比较原场面范围、所依赖素材哈希、原稿和对照身份、相关旁白／画布／接点。复用 [unitDraftMatchesSnapshot](../packages/edit-application/src/production-unit-handoff.ts) 及已有范围核对，另场导入素材时可按原委托继续。目标或接点已变，或原件不足以证明仍适用时，带实际差异请导演重签。正式写入仍使用核对过的当前版本，保留导演原签版本。
- **正式原稿或视觉接件缺项。** 完整参考原稿按 `fullReferenceDraftSections` 核对，视觉正式接件时的观察按 `fullReferenceObservationSections` 核对。两处 `missingMarkdownSections` 及现有参考、实料、动态对照与时间映射校验继续执行。比如原稿缺“场间接续”，程序将业务工具返回的缺项、原票和作者原文送回主导演，由导演续派原创意作者补稿。视觉接件缺“连续过程对照”时，退回原视觉作者补看同版试剪并提交观察。作品效果由相应作者看片判断。[交接合同](../packages/contracts/src/production-unit-handoff.ts) · [现行校验](../packages/edit-application/src/production-unit-handoff.ts)
- **区分待创作和平台故障。** 原料不合适或参考不成立，由导演安排补材、重选或重剪。超时及结果未知先按原票、原 Job 或原 Artifact 读回。已裁定失败的操作保留原因；重做进入新的有依据的委托。没有新输入的同一拒绝不会被轮询反复执行。
- **最终写入与回执之间中断。** 重放同一交付操作时，先查原 Run 和 Artifact。若原交付操作已成功，直接返回已登记的文件。若当时返回 `incomplete`，先让导演处理具体缺口；新证据齐备后使用新交付决定对应的操作号。现有 `completeProductionRun` 对重复操作会读回评估，原操作号本身不会再次把状态写成完成。

## 7. 开发顺序与验收

| 顺序 | 实际交付 | 通过条件 |
| --- | --- | --- |
| ① 接通一位真实导演和一位真实作者 | 完成单入口、源码 MCP 配置、会话登记、真实投递、回件、通知与恢复。先验证作者能领原票、带实际附件交回，再验证原导演能据回件签第二张票 | 从同一用户入口启动，中途停止宿主再恢复。导演和作者保持原身份，工程写入与通知各发生一次，测试程序不代叫 `notify` |
| ② 接通同一作品的制作与交付 | 实现第 4 节的工程动作，按第 5 节逐句接入三份流程说明。用新的两场横屏纯解说跑完整流程，由视觉作者直接制作。同一冻结稿用隔离用例核对 OpenDesign 的提交、接回和续修 | 隔离项目内能打开本次下载的视频及源段、创意作者实看的参考原段、视觉作者采用的运动机制与实际试剪、同版创意复核、可编辑作品、声音和正式 Artifact。空工程旁边放一个可播放 MP4，入口仍列出未办事项 |
| ③ 验证退件、真正的观看和正式收口 | 在两场交界设置一个可以从画面辨认的问题，例如主体扩至全屏时漏了中间动作。让导演收到实际差异并续派原作者；在作者交件后、导演收件前注入一次宿主中断 | 恢复后读回原票，由导演续签返修，原视觉作者沿同一作品重剪。连续播放新版能看到修正动作和下一场的接手。独立审片针对选定文件和音轨，原 Finding 有新版观察。父 Run 完成，用户收到的文件哈希与 Artifact 一致 |

**声画输入是第一步就要实测的依赖。** 本机 app-server 的 `turn/start` 普通输入类型为 text、image、localImage、skill、mention。源码 `read_creative_case` 能交原片入口和分镜；`get_editor_url / focus_editor_object` 能定位作品。开发时用真实作者会话打开一个未在文字中透露动作和声音落点的小样，回报可核对的中间变化和声音位置。播放地址、播放器进度和图集只能证明各自的事实。

具体接线由 `production-briefs.ts` 提供已有的 `inputs.original / comparison / playback / artifact`。参考按原片毫秒、试剪按对照文件时间映射、审片按选定 Artifact 的项目帧定位。`production-author-session.ts` 将这一目标交给可实际取得原速视频及音轨的作者观察端，返回真实会话、目标版本、实际观看区间、听到的范围和观察原文。参考观察写入 `research_references`，首版写入 `record_editorial_quality_review`，最终文件写入 `record_export_artifact_review`。现有 `analyze_media / read_media_observations` 根据实际采样方式记辅助证据。本次核对了协议，观察端能否在这台机器上提供完整连续声画，须由隔离实测确定；只有文本或抽帧的会话在该项报告能力缺口。

测试以行为为准。保留 [production-source-dispatch.test.ts](../tests/production-source-dispatch.test.ts) 的单步与幂等测试；拟新增 `tests/production-driver.test.ts`，使用真实协调 MCP 和可注入中断的会话传输测试自动续办；[production-progress.test.ts](../tests/production-progress.test.ts) 验证独立场面能继续；[motion-full-creation-handoff.test.ts](../tests/motion-full-creation-handoff.test.ts) 验证缺动态原件仍会退件。同步调整 [director-material-skills.test.ts](../tests/director-material-skills.test.ts) 和 [skills-v5-integration.test.ts](../tests/skills-v5-integration.test.ts) 中强制要求源码指引出现聊天派工工具名的旧断言。类型检查与针对性测试通过后，再用隔离目录、端口、项目和 Worker 队列，从 `npm run production:run -- <隔离任务文件>` 做一次真实制作验收。验收方注入中断、核对项目及成片，不代导演出票或代宿主推进。原有模拟派工评测继续用于检查委托质量。

这套改造的实际代价主要在真实作者会话、视频获取、连续观看和返修耗时。验收关注这些工作是否发生、是否改变同一版作品，以及中断后能否继续。审阅稿完成后，代码实现、隔离测试、真实成片验收和发行部署分别记录。

## 8. 本轮实施与验证记录

- 源码入口支持一次启动和按同一任务文件恢复。单独的 SQLite 占用限制同一 Run 只由一个驱动办理，宿主退出时释放。作者回件使用既有派工库。
- 新增本地会话传输、票绑定、接受回执、缺件补交和工程动作。MCP 复用现有业务工具，制作阶段与最终文件沿原 Job、Revision、Artifact 读回。四个岗位简介与三份源码流程说明已写入。
- 类型检查通过。源码协调、注入中断后恢复、两场作品登记、OpenDesign 接回、主场并行和参考交件门槛均通过隔离测试。真实 Codex 会话已通过源码工具领取导演票并持久保存回件。此次烟测在后续续办阶段达到 95 秒测试上限。
- 本机 Windows 采用已安装的 Codex CLI 0.144.4。当前桌面附带的 app-server 在实测中拒绝列出历史轮次。可用 `VIDEOCUTFLOW_CODEX_EXECUTABLE` 指定另一份支持相同协议的可执行文件。
- 两场实拍素材的新片仍需从新入口完成连续声画观察与独立审片的实测。当前程序把可播原片、项目范围和审片文件交给作者会话，作品质量以实际观察和正式审片为准。发行部署尚未进行。

## 9. 同一制作聊天中的原生子代理

宿主通过 `startProduction(taskFile)` 启动项目驱动。程序办理导演签发的委托、工程交件和原 Job，在有待投递票时一次交给制作聊天。制作聊天用 `spawn_agent` 首派，用 `followup_task` 续接，工具确认后用 `sent(ticket, agentId)` 登记实际收件人。仓库移除了专门给每位作者开普通 Codex 聊天的客户端。子代理使用 `withSourceMcp` 从票上的工作区领取原件、查询业务工具并提交回件。

隔离验收在同一聊天中实际启动了主导演、创意和视觉三个子代理。导演同时签发两份委托，视觉作者交回十格构图，创意作者交回翻卡动作。导演续签原创意分派，原作者将第四张卡的落定时间与同屏停留补入原稿，最后由同一导演读回确认。该验收使用隔离项目、真实源码 MCP 和独立的 Runtime 健康响应，验证范围为派工和回件。自动测试另行验证宿主在子代理已交稿、送达尚未登记时退出后，能恢复同一原票，拒绝错误收件人并继续派工。

类型检查和 56 项相关回归测试通过。单独运行 `npm run production:run` 取得一张待宿主投递的导演票。桌面近期聊天列表核查中没有出现这次验收导演或作者的独立聊天条目。仓库内技能发行副本已同步，本次验证直接使用源码。
