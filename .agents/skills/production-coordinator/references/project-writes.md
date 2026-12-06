# 项目提交、读回与恢复

主导演确定操作内容、范围和采用版本。宿主依据委托与原件提交并读回。作者回件与工程正式写入使用 reconcile 对账，写入错误及对象结果分别交回现任导演。

主任务和受委派的工作台操作者，在执行对应正式操作前查本页。主任务安排写入范围和顺序，操作者按委派执行并交回保存结果。专业判断与完整交接沿[共同约定](../../_shared/PROJECT_REVISION_AND_HANDOFF.md)，各专项的具体字段以实时 MCP Schema和下方对应参考为准；这里不维护另一份完整工具清单。

## 一次提交的完整循环

先确认真实 Project、当前 Revision、目标对象与上下游依赖、未完成 Job，以及该修改是否已通过别处提交。对象选错时先查[项目模型](../../project-basics/references/project-model.md)，不把所有改动都塞进时间线。

主任务提交正式工具操作时，按原作者完整产物装配真实 ID 与参数。工作台操作者使用当前项目、版本和已确定目标完成获委派的调整，专业决定由原负责人负责。确定性项目写入携带当前 `base_revision_id`；异步接口按其真实合同使用 Asset、固定 revision 或幂等键，不能为形式一致虚构字段。新调用采用刚读回的版本，不能把新版本数字换进未重新确认的旧方案。

异步 Job 的依赖和后续动作按实时接口执行。OD 阶段制作由主任务通过 `start_motion_authoring` 预先委托明确目标，连接器核对依赖、自动登记及采用可用范围，沿[生产入口](../../opendesign-video-production/SKILL.md#调用与续接)接回固定版本；无需逐步搬运。独立作品生成仍可使用已明确目标的 `on_success`。主任务消费回执，通过工作台检查结果，只有需要文件时才明确提交预览。相关依赖变化交原负责人处理，不只替换版本号。互不依赖的研究、设计和生成继续并行。

整片直接制作先读取 `read_production_status` 的 `preparation.directWholeFilm`，按其缺口续接原负责人。以当前 Revision、Run、视觉作者分派、清单摘要、完整源码和稳定幂等键提交 `register_visual_author_motion_work` 的 `whole_film` 目标。通过 `track_job` 读取固定作品和各场接回结果；结果未知时按 Run 和幂等键读取原 Job。若返回采用冲突，保留固定作品和回执，将具体场面交回原作者核对，不换键盲目重提。

完整无真人口播解说选择 OD 制作首版时，在导演采用后使用 `start_motion_authoring` 的 `target: { action: "whole_film" }`，提交当前 Revision、ProductionRun、全部已采用的视觉计划 ID、制作项目和稳定幂等键。正文从同一份整片交付清单读取。用原 Job 的 `wait_motion_authoring` 回执接回各场实际可用帧段，跨场反馈使用该冻结版连续覆盖的项目帧范围。

写后读回对象与 ImpactReport，核对改变、重算、stale、冲突和需要重做的范围；不能只看 success。取得对应版本的真实预览或声音后回原作者，跨段影响交导演。作品生成、独立作品观察、合成观察和整片交付是不同结论；技术检查与实际观看不可互相替代。明确参数的局部修改只核对受影响范围，不重跑整片创意。

## 失败与不确定结果

先检查 `isError`，保存完整原始文本，再按实际内容解析 JSON。协议层拒绝可能只有文字，解析失败不能覆盖原始错误。以下情况分开处理：

辅助读取只有部分结果时保留已得结果和诊断，只恢复失败的读取，不自动改变素材、用途或其他项目对象。

| 状态 | 下一步 |
|---|---|
| Revision 冲突 | 重读项目、对象与 Impact，把实际差异交原作者确认；不自动替换版本重发 |
| 超时、断连、提交结果未知 | 查询原 Job、Revision、Asset与已有输出对账；不换幂等键重放，也不把未收到响应当成未执行 |
| 明确参数拒绝 | 只有 `stage=validation`、`sideEffects=none`、`safeToRetry=true`、`recovery=correct_input` 且有字段纠正依据，才按实时 Schema修订后提交一次；不原样重放，重复失败先核对原因，确认平台 Bug 阻断后才报障 |
| 协议层文本拒绝 | 核对实时 Schema和当前 Revision，确认未进入业务执行后才纠正；未知结果不获得重试许可 |
| 已创建或已失败的下载、生成 Job | 读取原任务及诊断，只走当前 MCP明确支持的恢复分支；不套用提交前参数纠正规则 |
| 服务未启动、连接失败或原因未知 | 先只读诊断并执行已有授权的恢复；没有证据不能认定平台 Bug |
| 普通素材不合适、搜索无结果、创意不成立 | 回原作者调整策略，不报平台故障；只暂停受影响依赖 |

素材搜索的窄例外：正式错误同时提供 `sideEffects="none"`、`safeToRetry=true` 和恢复依据，才按服务目录纠正参数或等待 `retryAfterMs` 后再搜索一次；重复失败先核对原因，确认平台 Bug 阻断后才报障，不扩展到下载、生成和未知写入。详细诊断查[参数拒绝与未知结果](../../known-errors/references/submission-errors.md)。

只有确认平台或服务自身 Bug 导致无法继续，才调用 `report_editing_blocker`，沿已有同根因工单补充证据；工单独立存储，不写入视频快照或新建视频 Revision，报障不授权自动修复。向用户说明问题并取得授权后才开展平台修复，修复结果交用户审核，部署按用户已授权范围执行，不能通过另建或委派修复任务绕过。项目操作使用已发布 MCP 或工作台持久化控件，平台修复沿根 AGENTS.md 的授权边界执行。其他无依赖工作继续；ComfyUI 的状态检查和指定启动方式沿根 AGENTS.md 的已有授权执行。

需要新版修复时，获授权的修复任务在隔离项目、目录、端口和队列中验证，发行物放在 `plugins/videoflowcut/runtime/dist/`，不手改已安装缓存；未验证构建不称为已部署。正式部署后，原剪辑任务重新连接 MCP，核对 `read_runtime_release` 的 Runtime/MCP releaseId、API 与 Worker 健康，再读当前 Project/Revision并调用 `acknowledge_repair_deployment`。旧会话不能确认新版。候选验证和部署细节见 `docs/development/motion-runtime.md`，剪辑任务不读取该开发流程代替正式工具。

### 参考辅助分析等待超时

收到 `BRIDGE_RUN_TIMEOUT` 时，用 `track_jobs` 读取原 Job 的实际尝试，再从 `track_job` 取得诊断和恢复回执。记录原 Job、已知 Bridge Run ID、受影响场面和需要补的证据。调用 `reconcile_media_job` 读取原参考分析的外部状态。

- 返回 `waiting` 时保留原身份并继续其他工作。可从实际原片和试摆取得所需证据时，交原作者继续核对。
- 返回 `resuming` 时跟踪返回的 `resumedJobId`，接回原运行结果并核对参考来源、分析范围和实际覆盖。重复对账沿同一个恢复子任务。
- 返回 `failed` 时按原任务错误恢复或调整参考研究。返回 `unknown` 时恢复连接后继续对账原运行。

辅助分析的等待记录对应具体场面和证据缺口。逐场接收使用实际取得的观察及对照文件。抽帧、解码检查和模型抽样各自按实际方法登记。

## 按这次操作查对应资料

只读当前相关行，不要求全员预读全部参考。

| 本次操作 | 详细方法与合同 |
|---|---|
| 字体未收录、受管作品提交与完整范围放置 | [作品提交与恢复](../../opendesign-video-production/references/submission-and-recovery.md)：原视觉作者按该文件的字体可用性方法修订，主任务核验并提交；范围或源码拒绝回原作者 |
| 搜索、下载、采用与源范围观察 | [素材取得](../../visual-asset-sourcing/references/acquisition-operations.md)、[源素材审阅](../../visual-asset-sourcing/references/source-review.md) |
| 原创文稿、原话剪辑与配音 | [文稿操作](../../semantic-continuity/references/script-operations.md)、[配音放置](../../voice-production/references/synthesis-and-placement.md) |
| 字幕生成与显示修改 | [字幕操作](../../captions/references/caption-operations.md) |
| 视觉计划、场面与辅助镜头 | [场面写入](../../scene-planning/references/scene-operations.md#当前项目写入)、[辅助镜头](../../cutaway-planning/SKILL.md)；从已明确设计映射字段，计划保存不代替实际放置 |
| 声音候选、轨道与混音 | [声音取得](../../sound-asset-sourcing/references/acquisition-and-analysis.md)、[声音操作](../../audio-finishing/references/audio-operations.md) |
| 人物主线与人物生成 | [人物时间线](../../presenter-motion-director/references/timeline-operations.md)、[人物表演](../../avatar-performance/SKILL.md)、[人物操作](../../avatar-performance/references/actor-operations.md) |
| 项目帧率 | [项目模型的帧率变更](../../project-basics/references/project-model.md#改帧率时才读) |
| 预览、导出与文件核验 | [技术交付](../../quality-verification/references/technical-delivery.md)、[导出](../../export/SKILL.md) |

## 保存审计时才读

ProductionRun与SkillExecutionReport记录实际工作过程，不参与动画编译，不是第二份成片状态。记录实际用到的能力、决定、对象、证据及未完成项，不能用已加载Skill或工作单代替真实宿主调用。

`start_production_run` 使用实际 `base_revision_id`、任务 `intent`、目标 `completion_scope` 和稳定 `operation_id`；`frames` 范围的 `start_frame` 包含、`end_frame` 不包含。宿主分派后通过 `update_production_run` 登记真实 agent_id、协调者生成的 assignment_id、职责、技能、范围和输入版本；创作职责以实际负责的 project、beats 或 objects 分派，帧范围用于观察。更新携带当前 `expected_audit_version`。同一操作重试复用 operation_id，读回可能包含后续追加的记录。

使用 `record_creative_decision` 登记真实 `assignment_id`、`input_revision`、`object_ids`、`operation_id`。创意与机制分别用 `creative_research` 和 `motion_research`。`research_references` 的每个采用依据写参考类型、编号、`source_sha256`、原片 `start_ms`、`end_ms` 和 `observed_relation`。`evidence` 写明实际观察方式、范围与出处。观察不足可保留 `pending`，其中已确证的具体关系仍可被本场使用。关键关系缺乏依据时退给研究负责人。`researched` 说明该研究范围已完成，`not_applicable` 需要实际考察和放弃理由。仅供学习的候选不算作本片采用。

整场创意研究完成时传 `research_coverage` 的 `overall_visual`、`scene_composition`、`motion_mechanisms` 和 `blocking_questions`。不适用层次填 `not_applicable_reasons`。实际观看的原段及其观察写入对应决定的 `research_references`。本片完整演出、保留项与补偿随固定原稿交付。独立或辅助机制按实际范围另记；无需补机制时说明理由。

采用范围、覆盖结论和未完成项使用原作者实际交付内容。登记只补齐真实身份、版本及明确参数。遇到缺少专业判断或正文不一致时，按协调入口交回原作者处理后提交。

### 逐场交件的正式写入

沿用同一 ProductionRun、实际 Scene ID、单元和作者输入版本，帧范围采用含起点、不含终点。先读回当前 `auditVersion`，以 `update_production_run` 的 `record_unit_handoff` 处理当前单元，外层项目、操作标识和期望版本按实时工具合同填写。只登记原作者实做的研究、交稿与接收结果。

完整迁移时，主任务用 `record_creative_decision` 登记参考来源、指纹和采用区间。在 `research_references[].observed_relation` 按源时刻保存作者亲自看到的变化，在 `evidence` 关联原帧与标注。本片如何调整取景、时长或接手顺序，写在作者的本片稿。研究仅关联早期旁白或无法定位本场时，将补看的实际场段关联回原决定。

依导演稿的实际时间计划建立 Scene，使用当前输入版本和同一单元的半开根帧。仅做指令、真实旁白尚未取得时标为工作时钟。正式首版前以锁定旁白校时并更新受影响的交件。

- 提交 submit_draft 填 assignmentId、inputRevision、sceneId、unitId、startFrame、endFrame、creativeDecisionId、mode、body 和 assets。body 是原作者的本片 Markdown 原文。assets 每项给 assetId，视频另填 sourceRange。普通解说新片用 `full_reference`，独立局部机制任务使用 `local_mechanism`。两种模式均填写 `reference` 的 researchDecisionId、kind、id、sourceSha256、startMs 和 endMs。原片观察范围和决定性变化另登记在研究决定中。

- 完整纯解说新制以 manuscript 回件冻结创意原文及素材试用。组包沿视觉接件回执自动补主参考身份、范围、观察和原稿。视觉作者补主参考的目标角色、当版实现及辅助机制。人物混合新制按其既有模板合同办理。
- 视觉作者以 `submit_comparison` 提交 draftId、comparisonPath、stillRange 和 timeMapping。timeMapping 每个锚点填写 fileMs、sourceMs、projectFrame，首末覆盖完整采用区间。原创意作者以 `review_comparison` 提交 comparisonId、observedRange、outcome 和 observation。issue 另填 finding，含 sourceMs、projectFrame、gap 和 impact。
- 用 `accept_draft` 提交当前 draftId、projectFrame、sourceMs、observation 及作者和输入版本。完整参考引用 comparisonId、reviewId，独立机制提供 comparisonPath。原稿缺口用 `return_draft` 填稿件、位置、gap 和 impact。

接收观察写出实际看了什么与该证据能证明什么。完整迁移以同一次变化的原片时刻和本片帧位为准。依赖持续、遮挡或交叠的判断附可连续复看的区间。

按 read_production_status 的 unitHandoffs 读同版 draft.id、draft.path、采用方式及接收回执。将正文和实际对照文件通过 prepare_motion_handoff 的 references 下的 files 以及场面 resourceIds 随包交付。在 visualPlan.units 填 mode、creativeDecisionId、creativeDraftId、handoffReceiptId、restage 和 performance。restage 关联同一证据资源和接收帧，接件均注明原片毫秒。`full_reference` 使用覆盖单元的 `primary`，其他已采用参考使用 `support` 并标具体帧段。sequence 的 unitId 及 subjects 对应制作步骤和所用素材。performance 的模式、角色、阶段和跨单元接收按[动态演出交接](../../_shared/SCENE_DESIGN_HANDOFF.md#动态演出与制作包)填写，并在制作请求正文保留实际演出；不完整时交回视觉作者。

冻结前逐个核对画面角色、正式资源文件、视频源范围与对应的本片制作帧。检查完整参考的对照视频先呈现同状态、再呈现连续过程，接件 observation 记录两个部分的时间及源、目标位置。只看过的候选留在研究中。图形角色可以没有视频绑定，实际要出镜的素材角色要对应自己的可用源段。

在 `prepare_motion_handoff` 顶层用 `creative[]` 和 `motion[]` 分别列入本片选中的库项目，每项填 `id`、`sourceSha256`、`usage`、`purpose`。实际采用填 `adopted`。通用 `references[].files[]` 随包冻结创意稿和复摆等资料。每个真正使用原段的场面在 `scenes[].references` 写同类身份、指纹和原段毫秒，在 `scenes[].visualPlan.referenceMappings` 写对应研究决定、单元、角色、本片帧段、处理和保留关系。素材角色及其可用源段进入 `scenes[].visualRoles`，对应演出进入本场 `visualPlan.sequence`。仅作研究的来源照实保留为 `study`。

按[早期叙事记录与正式画面采用](../../production-director/SKILL.md#早期叙事记录与正式画面采用)登记各阶段决定。视觉 `input_decision_ids` 引用实际消费的研究。用 `prepare_motion_handoff` 固定就绪场面后，以 `visual_design` 登记 `delivery_ref` 和对应 `input_revision`。视觉作者确认制作稿、主导演确认素材主体、实际采用与范围规格后，引用同版 `visual_design` 及同一 `delivery_ref` 记录 `adoption`。完整解说新片在整片正式采用与首次开工前，均按该冻结稿核对逐单元完整参考及实际采用的辅助映射。再用 `manage_visual_treatment` 的 `action=adopt` 将同次计划、素材和采用写入同一版本。项目或审计记录冲突时读回当前状态，只重新提交受影响的本场。涉及主要演出或必要素材的变化时，续接对应作者并取得当前版本的接件确认。

对应 `visualPlan.referenceMappings[]` 用 `researchDecisionId` 指向研究决定，`startMs` 和 `endMs` 选中该决定里实际采用的原片区间；每条就绪映射的 `targetRange` 单独写明本片场面内的非空项目半开帧范围。按类型、编号、来源指纹、原片区间核对场面参考、研究条目与保留关系。一份研究可以支撑多个场面和区间，同一卡分段使用可复用同一决定。切片时间先折算为原片时间。导演的 `adoption` 引用该 `visual_design` 与同一份冻结清单的 `manifest_path`、`manifest_sha256`、`scene_ids`。

导演完成主要采用判断后，主任务以 `manage_visual_treatment.adopted_decision_ref` 关联本次 ProductionRun 和决定，并写入本场实际采用素材。用当前版本和 `visual_treatment_ids` 启动制作。状态读回与续修按受影响范围处理，当前采用改变后核对 stale 和声音未完成项。

这些字段不能认证真实宿主调用，也不证明当前负责人已接任或实际看过媒体；接替与迟到结果按共同交接约定核对。旧报告作为审计资料读取，后续范围由新 Run 承接。

## 采用、制作与交付

查看同版创意原稿、动态对照、整片视觉稿及时间计划，确认内容、主要参考迁移、制作范围和规格。视觉作者定稿并选择直接制作或委托 OpenDesign。你决定采用哪版。宿主依据采用办理[正式写入](project-writes.md)，程序跟踪原 Job、固定 Work、实际覆盖范围及结果。选用 OpenDesign 时，委托引用视觉作者的制作正文及冻结清单。回件交原视觉作者核看，采用参考交原创意作者复核。

粗剪或首版需要阶段审片时，你指定待审版本、可播放范围和要判断的问题。主任务将同版作品与委托交质量作者，质量作者按[质量核验](../../quality-verification/SKILL.md)审阅并登记。主任务把结果和问题编号交回你，按你的决定续接原作者返修，再将新版交质量作者复查。

选定本次最终 Artifact，签发独立审片委托。审片作者实际连续观看该文件，记录声画、参考及问题。返修引用原 Finding 和帧段，新版复查对应位置。正式交付须核对完整参考接件、同版整片动态观察、最终文件独立审片、必修问题关闭及完成后的 Run。用户只委托部分流程时，以该范围实际完成物收口。

用户收片以原父制作完成后读回的正式结果为准。导演认可阶段文件时，回到仍在办的单元继续安排。样片按其真实范围和版本交供看片。
