# VideoFlowCut 九项制作耗时优化方案（可直接开发版）

- 仓库：\`angelOnly/VideoFlowCut\`
- 分支：\`main\`
- 核对基准：\`37f18899871e686d9142f5693b5e2b2f6705c4c6\`
- 插件版本：\`0.1.154\`
- 适用范围：完整纯解说视频制作；源码 \`.agents/skills\` 与部署插件均需遵守同一职责和流程约束
- 方案性质：只规定开发，不在本方案中修改业务源码
- 总目标：减少不必要排队、重复读取、重复签票和过晚返修；不降低原片观察、创意迁移、真实素材试演、视觉独立核验和最终审片标准

---

## 0. 执行摘要

本方案处理九项问题：

1. 场景工作集中，缺少同专业并行。
2. 同一作者的返修与新任务可能排队。
3. 作者占用与部分交件状态不一致。
4. Revision 无冲突仍触发重复签票。
5. MCP 业务调用存在慢调用。
6. 协调器全局串行队列。
7. 协调器重复读取项目和 Run 状态。
8. 创意首稿仍有漏项，部分问题发现较晚。
9. 创意、视觉分批交件与接续效率不足。

### 0.1 最重要的职责边界

| 工作 | 大模型角色 | 程序 |
|---|---|---|
| 判断参考是否有吸引力、创意是否成立 | 创意作者 | 不判断 |
| 判断原片对象、关系、时序是否完整 | 创意作者 | 只保存证据和校验字段、引用、身份、范围 |
| 判断素材能否承担原片视觉角色 | 创意作者、视觉作者 | 只检查素材存在、可读、哈希、源区间等客观事实 |
| 判断画面是否好看、节奏是否自然、运动是否连贯 | 视觉作者 | 不判断 |
| 判断是否采用、补材、换参考、批准改编或返修 | 主导演 | 提供事实、版本、范围和待办，不替导演决策 |
| 决定任务如何拆分、哪些场景可并行 | 主导演 | 按已签分派执行、校验归属和范围 |
| Revision 冲突、票据状态、交件完整性 | 主导演理解结果并决定下一步 | 计算相交、验证输入指纹、保存状态 |
| 工具计时、状态读取、文件读写、队列调度 | 无需模型判断 | 执行确定性任务 |

**禁止程序根据字段数量、关键词、对象数量、固定评分、规则组合或模型生成的 ready 字段，推断创意完整、视觉效果成立或应该采用哪种方案。**

程序可以拒绝结构不合法、来源不匹配、版本不安全、范围越权、引用不存在或正式交件缺少合同字段；不能据此判断作品好坏。

### 0.2 不重复建设：当前已有能力必须复用

| 现有能力 | 当前实现位置 | 本方案处理 |
|---|---|---|
| ProductionRun、Revision、assignment、scope | \`packages/edit-application/src/production-coordination.ts\` 及 contracts | 复用，不新建任务归属系统 |
| 范围相交、负责人解析、替代分派 | \`assignmentScopesOverlap\`、\`resolveAssignmentOwnership\`、\`activeProductionAssignments\` | 复用，补运行时使用和测试 |
| 派工票、回件、部分单元回件 | \`HostDispatchLog\`、\`HostTicket.unitReturns\` | 复用，不新建票据库 |
| cursor、after、unchanged、DriverCheckpoint | \`coordination.ts\`、\`production-driver.ts\` | 复用，修正服务端前置读取顺序 |
| productionQueue 与 queueWaitMs/executionMs | \`apps/server/src/mcp/coordination-tools.ts\` | 复用计时，补齐日志采集和安全并发边界 |
| 原片观察、reverseAudit、ABCDE、视觉独立接件 | \`production-unit-handoff.ts\`、对应 Skills/references | 不增加第三次自检；查现有方法为何漏项 |
| draftUnits、handoffUnits、unitReturns、draftId | 当前正式交件合同与 HostTicket | 复用，调整分批节奏和状态语义 |
| 原作者续接、进展共享、Job 跟踪 | \`production-driver.ts\`、\`coordination.ts\` | 复用，不重建全局队列 |

### 0.3 本轮证据基线和限制

本轮原始证据包括 69 条派工票据、283 条派工/回件事件，以及五场冻结稿和观察帧页。主聊天记录有 218 次 \`coordinate_production\` 调用。日志时间覆盖制作中途，任务在最后快照仍未完成，因此不能计算最终全片耗时。

已经确认：
- 创意作者和视觉作者各只有一个项目级 assignment，五场工作集中在少数作者实例。
- 首轮五场稿均有 reverseAudit，观察记录约 4–5 条；不能说反查没有执行。
- 视觉核验仍发现第一、第二、第四场关键遗漏。
- \`coordinate_production\` 在 MCP 注册层通过一个 \`productionQueue\` 串行执行。
- \`productionRun()\` 每次先读项目和 Run，再进入具体 command 分支。
- Revision 诊断能报告“没有相交改动”，但没有旧 draft 的正式创意新稿仍可能被拒绝。
- 已有 \`queueWaitMs\` 和 \`executionMs\` 计时，但本轮交付没有包含完整服务端队列计时日志。
- 多个票据/单元的部分回件、整票 reply、作者占用之间存在需要核对的状态语义问题。

不能确认：
- 每个作者真实等待分钟数及等待占比。
- 每次慢调用的服务端内部耗时分布。
- 本轮全局队列对总墙钟时间的净影响。
- 插件运行时为何出现与 driver 单票限制不一致的票据投递现象。
- 创意反查漏项的唯一根因；必须逐条对照原片、首遍观察、反查回写、冻结稿和试演。

---

# 一、问题 1：场景工作集中，缺少同专业并行

## 1.1 当前状态

已有能力：
- ProductionRun 支持多个 assignment。
- assignment 支持不同 scope。
- \`resolveAssignmentOwnership\`、\`assignmentScopesOverlap\`、\`activeProductionAssignments\` 已能处理分派范围和负责人。
- 测试 \`tests/creative-delegation.test.ts\` 已覆盖增加 assignment、不同帧范围和范围归属。
- \`production-driver.ts\` 支持把不同作者的可投递委托放在同一批返回。

本轮实际情况：
- 创意作者只有一个项目级 assignment。
- 视觉作者只有一个项目级 assignment。
- 创意首轮正式票一张覆盖五个单元。
- 多场工作集中到一个作者实例，未充分利用现有场景级分派。

因此缺口不是“程序不支持多实例”，而是主导演派工粒度没有把可独立工作单元拆出来。

## 1.2 修改目标

主导演根据场景依赖关系，把独立场景分配给同一专业的不同作者实例；同一场景内存在共享主体、素材、旁白接点或跨场关系时，不强行拆开。

推荐执行顺序：
1. 主导演确定旁白、场景边界、素材基线、画布规格和跨场约束。
2. 主导演识别可独立研究的场景组。
3. 对每个独立场景组，复用现有 assignment 能力创建对应专业作者分派。
4. 每个作者只领取自己 scope 内的正式票。
5. 创意作者按单元提交冻结稿；视觉作者按单元独立接件和试剪。
6. 视觉作者仍负责整片统一设计和场间接续；场景拆分不转移整片视觉责任。
7. 主导演决定采用、补材、改编和返修去向。

## 1.3 具体文件和改法

### A. \`packages/edit-application/src/production-coordination.ts\`

复用：
- \`activeProductionAssignments()\`
- \`resolveAssignmentOwnership()\`
- \`assignmentScopesOverlap()\`
- \`assignmentCoversScope()\`

修改：
- 不新增 assignment 模型。
- 核对 assignment 覆盖关系是否允许同一 responsibility 下多个互不相交 scene/object scope 并存。
- 如果现有范围解析已经支持，保持实现不变，只补充多 assignment 真实派工的集成测试。
- 若发现某分支错误地把同一场景内不相交对象当作冲突，只修该分支；不得放宽真实相交的冲突保护。

### B. \`apps/server/src/production/coordination.ts\`

在 \`step(issue)\` 的现有归属校验处复用 \`resolveAssignmentOwnership\`。

修改：
- 继续要求主导演票明确指定 \`assignmentId\`。
- 指定的 assignment 必须承担对应 responsibility。
- 票 scope 必须被该 assignment 及其有效祖先范围覆盖。
- 对混合负责人范围继续拒绝，并要求主导演拆票。
- 不允许程序自行判断场景是否“足够独立”；拆分由主导演根据内容和视觉依赖决定。

### C. \`scripts/production-driver.ts\`

当前已有批量派发逻辑。保持“不同作者可同时工作”的行为。

修改：
- 增加运行日志：每次返回的 dispatches 按 responsibility、assignmentId、agentId、scope 记录数量和延迟原因。
- 对同一批多个不同作者的 dispatch，确保不会因处理顺序错误而串行等待前一位作者完成。
- 不为每个场景创建新的全局任务系统。

## 1.4 主导演 Skill 修改

文件：\`.agents/skills/production-director/SKILL.md\`

修改位置：首轮派工、取得单元边界并准备正式照排票的说明之后，增加以下文案。

**新增技能原文：**

> ### 按独立场景拆分同专业工作
>
> 先确定旁白、场景边界、主要素材、画布规格和场间依赖，再判断哪些场景可以独立研究或试剪。不同场景的原片、素材和时间范围互不依赖时，可以给同一专业的不同作者实例分别分派场景级工作；不要把五场互不依赖的首轮研究默认集中到一张项目级票。
>
> 拆分时保留每场的完整工作范围、原片范围、素材输入、交件要求和前后接点。共享素材或共享观察记录必须通过原票引用或进展共享，不要求作者重复搜集。
>
> 如果两场共享同一主体、连续运动、同一段旁白或必须共同决定的接管关系，应合并为一个工作单元，或明确标注依赖后再分派。
>
> 场景拆分只改变专业工作的分派粒度，不改变创意作者对本场创意效果的责任，也不改变视觉作者对整片统一、场间接续和最终视觉效果的责任。你负责协调、采用、退回、补材和跨场取舍；不要代替创意作者设计演出，也不要代替视觉作者完成画面。

## 1.5 验收

- 一个 Run 内允许同一 responsibility 有多个互不相交 scope 的有效 assignment。
- 不同场景作者可同时收到首派，不必等待其他作者完成。
- 同场景重叠 scope 仍按现有归属冲突规则处理。
- 主导演仍能查看整片状态并作跨场决定。
- 不出现同一正式单元被两个作者同时拥有的未解决归属冲突。

---

# 二、问题 2：同一作者的返修与新任务可能排队

## 2.1 当前状态

\`scripts/production-driver.ts\` 已有：

\`\`\`ts
const busy = new Map(queue.outstanding.map(t => [t.agentId, t.ticket]));
\`\`\`

并用 \`deferredDispatches\` 暂缓同一作者的新票。

这是已有保护，不应直接删除。

本轮多个同作者票据出现交错，说明需要核实：
- 生产插件实际是否始终通过当前 driver 投递。
- \`queue.outstanding\` 是否完整反映未结束作者工作。
- 票据 \`agentId\`、\`sentTo\` 和实际子代理 ID 是否一致。
- 部分单元回件后是否仍被错误地视为整票在办。
- 宿主恢复时是否正确重建 busy 状态。

不能只凭票据创建时间认定排队分钟数，也不能直接取消单票限制。

## 2.2 目标调度规则

作者占用应以“作者是否仍在执行需要本人继续工作的事项”为依据，而不是简单看票据是否尚未完成正式对账。

规则：
1. 作者尚未完成当前工作，且该票仍需要本人继续创作/修订：占用该作者。
2. 作者已完成本票全部单元，后续只等待程序登记、导演采用或正式对账：不占用作者。
3. 作者在一张批次票中已交部分单元，但仍有未交单元：该作者仍被占用，除非主导演明确允许把剩余范围拆给另一个作者并完成接替。
4. 新任务与现有任务范围不同，不自动代表可以并行；仍须考虑作者上下文和当前回合是否真正结束。
5. 同一作者的返修优先级由主导演决定；程序不自动判断返修比新任务重要。

## 2.3 具体文件和改法

### A. \`scripts/production-driver.ts\`

修改 \`busy\` 计算逻辑，不再仅以 \`queue.outstanding\` 作为作者占用唯一来源。

新增一个明确的派工状态字段，建议由现有 Queue 摘要生成：

- \`authorWorkStatus: active | returned | awaiting_reconciliation | released\`
- \`authorWorkPendingUnits\`
- \`authorWorkTicket\`

注意：该字段是程序对票据/回件事实的确定性归纳，不是视觉质量判断。

\`busy\` 只纳入 \`authorWorkStatus === active\` 的票据。

如果现有状态字段足够表达上述语义，优先复用，不另建重复状态模型。

### B. \`apps/server/src/production/coordination.ts\`

检查 \`next\` 生成 \`outstanding\` 的逻辑。当前相关位置为：

\`\`\`ts
managed.filter(item => item.sentTo && !item.reply && !item.unavailableReason)
\`\`\`

修改：
- 区分“作者未交完”和“作者已交完但正式回件尚未对账”。
- 部分回件时，根据 \`unitReturns\` 与该票 \`handoffUnits/draftUnits\` 的确定性对应关系计算未交单元。
- 仅当还有明确未交作者工作时，才标记 active。
- 若所有单元都已回件，状态转为 awaiting_reconciliation；不再占作者工作席位。
- 对非批次整票，仍依据明确的作者最终回件/完成事件判断。
- 缺少足够字段无法判断时，保持保守占用并返回诊断原因，不猜测作者已完成。

### C. \`apps/server/src/production/host-dispatch.ts\`

复用现有 \`HostTicket\`、\`unitReturns\`、\`completion\`、\`reply\`、\`sentTo\`。

只有当现有字段无法区分作者完成与对账完成时，才增加最小字段；建议优先派生状态，不持久化重复数据。

如果确需持久化，增加：
- \`authorWorkCompletedAt\`
- \`authorWorkCompletionEventId\`

写入必须幂等，沿用当前票据的 operationId/eventId 规则。不得把程序的状态推断写成作者本人效果结论。

## 2.4 主导演 Skill 修改

文件：\`.agents/skills/production-coordinator/references/task-routing.md\`

修改位置：作者续派和在办票说明之后，增加：

> ### 同一作者的返修与新任务
>
> 给同一作者续派前，先确认原票还有没有需要本人完成的创作工作。若原票仍有未交单元或明确返修事项，先由主导演决定是让原作者继续，还是把互不相交的剩余范围正式接替给另一位作者。不能仅因新场景已经准备好，就把新票与原返修同时压给同一作者。
>
> 如果作者已经交完全部单元，当前只剩程序登记、导演采用或正式对账，不要把这类票误认为作者仍在制作。读取票据的单元回件状态和作者完成回执后，再安排新任务。
>
> 同一作者是否可以并行处理不同任务，由主导演结合任务依赖和作者当前工作决定。程序只提供准确的在办、已交件、待对账和未交范围，不替主导演判断任务优先级或创作安排。

## 2.5 验收

- 一个作者有未交返修时，新任务按规则暂缓。
- 所有单元已回件、仅等待 reconcile 时，作者可以领取新任务。
- 部分回件但仍有未交单元时，不错误释放作者。
- 宿主重启后能从持久票据恢复同样的占用状态。
- 同一票重复回件不会重复释放或重复派发。

---

# 三、问题 3：作者占用与部分交件状态不一致

本项与问题 2 相关，但不合并：问题 2 是调度行为，本项是票据状态模型和数据来源正确性。

## 3.1 当前状态

已有：
- \`HostTicket.unitReturns\`
- \`reply\`
- \`completion\`
- \`deliveryResults\`
- \`deliveryStatus()\`
- \`pendingReconciliations\`
- \`pendingUnitNotifications\`

当前 \`next\` 对整票 \`reply\` 与单元回件分别处理，但作者占用与正式对账的状态语义不够清晰。

## 3.2 目标状态

不新建票据系统，只在现有状态上建立明确的派生语义：

| 状态 | 含义 | 是否占作者工作席位 |
|---|---|---|
| pending_dispatch | 已签票，尚未送达 | 否 |
| active | 已送达，作者仍有未完成工作 | 是 |
| partially_returned | 已交部分单元，仍有未交单元 | 是 |
| author_completed | 作者确认所有本票工作已完成 | 否 |
| awaiting_reconciliation | 作者已交完，等待正式登记 | 否 |
| reconciled | 正式回件登记完成 | 否 |
| unavailable | 作者明确无法继续 | 否，交主导演决定接替 |

这些状态优先作为 Queue 运行时派生字段，不要在多个地方重复持久化同一事实。

## 3.3 具体程序修改

### A. \`apps/server/src/production/coordination.ts\`

定位：
- \`next\` 分支中 \`outstanding\` 的生成。
- \`pendingReconciliations\` 的生成。
- \`pendingUnitNotifications\` 的生成。
- \`unitReturns\` 与 \`deliveryStatus\` 的关联。

修改：
1. 为批次票计算已交单元集合、待交单元集合。
2. 只有明确完成本票全部作者工作时，才派生 author_completed。
3. 正式交件登记失败仍保持 awaiting_reconciliation，不回退为作者 active。
4. 单元回件缺失、重复、范围不一致时返回具体票据和单元 ID。
5. 单元交件的程序校验只检查 ID、范围、签名、operationId、draftId、输入 Revision 和必要文件是否存在；不检查视觉效果。

### B. \`apps/server/src/production/host-dispatch.ts\`

复用 SQLite dispatches 表，不新增表。

若派生状态需要提高性能，可增加索引或缓存，但必须以票据原件为准，缓存失效后能重算。

### C. \`scripts/production-driver.ts\`

\`busy\` 只读 authorWorkStatus，不以“整票 reply=false”作为唯一条件。

\`deferredDispatches\` 保留，诊断中增加：
- blockingTicket
- blockingStatus
- pendingUnitIds
- releaseReason

## 3.4 验收

- 批次中 3/3 单元回件但尚未 reconcile：作者已释放，票据仍待对账。
- 批次中 2/3 单元回件：作者仍占用，未交单元明确列出。
- 同一单元重复回件：幂等，不重复计数。
- 一个单元登记失败：只影响该单元，其他已成功单元不回滚。
- 程序不能因状态齐全自动把稿件标记为视觉通过或创意 ready。

---

# 四、问题 4：Revision 无冲突仍触发重复签票

## 4.1 当前状态

\`apps/server/src/production/coordination.ts\` 已有：
- \`staleOrderReason()\`
- \`list_revisions\`
- \`assignmentScopesOverlap()\`
- Revision 的 changed/moved/stale/dirtyRanges 检查
- 已有 draft 的 \`unitDraftMatchesSnapshot()\` 及场景、旁白、画布/帧率依赖检查

缺口：
- 对已经有正式 draft 的票，存在更细的依赖检查。
- 对尚无 draft 的新创意稿，若输入 Revision 过期，缺少安全接续路径。
- “未发现相交改动”当前主要用于诊断，不能自动证明所有实际输入不变。

## 4.2 目标

保留 Revision 保护，增加“新稿安全接续”路径。

安全接续必须满足：
1. 原票、原 deliveryIndex、assignmentId、responsibility、scope 均可验证。
2. 旧版和当前版均可读取。
3. 场景边界、相邻接点、旁白声音、画布尺寸、帧率等本任务真实依赖一致。
4. 票据引用的素材 ID、源哈希和相关文件身份未变化。
5. Revision 历史中不存在与本票 scope/依赖相交的变更。
6. 输入依赖字段不完整、历史不可读或无法比较时，不自动放行，交主导演确认。

“无相交改动”只是必要条件之一，不是充分条件。

## 4.3 具体文件和改法

### A. \`apps/server/src/production/coordination.ts\`

定位：
- \`staleOrderReason()\`
- \`step(issue)\` 中 \`data.inputRevision !== revision.number\` 分支
- \`unitDraftMatchesSnapshot()\` 的调用路径

修改：
1. 将过期票判断拆成三个结果：\`safe_to_continue\`、\`conflict\`、\`unknown\`。
2. 复用已有 Revision 历史相交检查。
3. 对已有 draft，继续复用当前场景/旁白/画布/帧率比较，不另造一套。
4. 对尚无 draft 的创意票，读取原票签发快照并比较本票依赖：
   - sceneIds、unitIds 和帧范围；
   - 本场及相邻接点；
   - speechAsset 身份及时间映射；
   - timeline fps、width、height；
   - draftUnits 中的 assetIds 及对应素材 sourceHash；
   - 原片 referenceId、sourceSha256、sourceRange；
   - 本票明确引用的其他输入。
5. 只在依赖全部可比较且相同、Revision impact 无相交时，允许继续沿原票出票。
6. conflict 时给出相交对象/帧段和实际变化字段。
7. unknown 时给出无法比较的字段，不把 unknown 当成无冲突。
8. 不自动修改票的 inputRevision；创建安全接续回执，保留原签发版、当前核对版和比较摘要，供追溯。

建议纯函数：
\`classifyOrderRevisionCompatibility({ order, signedSnapshot, latestSnapshot, revisions })\`
只返回确定性事实分类，不做创意判断。

### B. \`packages/edit-application/src/production-coordination.ts\`

复用：
- \`assignmentScopesOverlap\`
- \`assignmentCoversScope\`

如果需要依赖比较函数，放在 edit-application 的版本/范围领域层；不把文件 IO、模型效果判断或主导演决策塞进此模块。

### C. \`apps/server/src/production/author-deliveries.ts\`

检查 \`directorOrderSchema\` 的输入依赖字段是否足够明确。

只补充程序无法从现有冻结票恢复的稳定输入引用；优先复用现有 \`inputRefs\`、\`draftUnits\`、\`referenceRequirement\` 和素材 ID，不重复复制整份素材对象。

### D. 测试

新增/扩展 \`tests/production-source-dispatch.test.ts\`：
- R10→R12，修改其他场景对象，当前票输入不变：安全接续。
- R10→R12，修改本场场景边界：冲突。
- R10→R12，修改旁白声音：冲突。
- R10→R12，素材 sourceHash 变化：冲突。
- Revision 历史读取失败：unknown，不能放行。
- 旧签发快照不可读：unknown，不能放行。
- 已有 draft 仍走现有依赖校验。
- 同一票重复 issue：幂等，不能产生重复新票。

## 4.4 主导演 Skill 修改

文件：\`.agents/skills/production-coordinator/references/source-dispatch.md\`

在 Revision 过期和重新签票说明处增加：

> ### 过期票的安全续接
>
> 收到过期票时，先查看程序给出的原签发版、当前版、委托范围、相交改动和输入依赖比较结果。
>
> 如果程序明确返回输入一致且无相交变化，可以沿用原票继续办理，不必仅因项目其他场景推进了 Revision 就重新签发。
>
> 如果本场、相邻接点、旁白、画布、素材或本票引用输入发生变化，或程序无法读取旧版/无法比较依赖，必须由你核对后决定重新签发、缩小范围或调整任务。
>
> 不得为了减少重签而忽略版本冲突；也不得仅凭“历史记录没有相交改动”就认定所有输入一致。程序只提供版本与输入事实，你决定是否续办。

---

# 五、问题 5：MCP 业务调用存在慢调用

## 5.1 当前状态

本轮可见慢调用包括：
- \`coordinate_production(reconcile)\` 约 66.5 秒。
- \`coordinate_production(sent)\` 约 45.8 秒。
- \`reject_order\` 约 19.8–24 秒。
- 其他读票、素材检查、校样调用有数十秒记录。

这些时间是工具调用墙钟时间，不能直接等同于 MCP 框架开销。业务操作可能包含项目读取、媒体检查、文件 IO、校样渲染或其他内部调用。

## 5.2 目标

先定位具体慢在哪个内部步骤，再优化该步骤。禁止在没有分阶段数据前重写 MCP 或删除必要校验。

## 5.3 具体文件和改法

### A. \`apps/server/src/mcp/coordination-tools.ts\`

已有 \`enqueueProduction()\` 记录：
- \`queueWaitMs\`
- \`executionMs\`
- \`operation\`
- projectId/runId/ticket/draftId

保留现有计时，不新增第二套队列监控。

修改：
- 确保结构化日志进入插件部署日志和本轮 deliveries。
- 为每次调用增加稳定 \`callId\`。
- 将 \`queueWaitMs\` 与 \`executionMs\` 分开上报。
- 错误路径也必须输出结束时间、错误类别和 status。

### B. \`apps/server/src/production/coordination.ts\`

对慢操作增加阶段计时：
- productionRun.projectRead
- productionRun.runRead
- read_production_status
- ticketLog.read/list/save
- Revision/history read
- material inspection
- manuscript freeze/validation
- submitPendingDeliveries
- file read/hash
- job tracking

每个阶段记录：
\`callId, operation, phase, durationMs, status, projectId, runId, ticket, revision\`。

不得记录密码、token、完整正文或敏感媒体内容。

### C. \`apps/server/src/production/author-deliveries.ts\`

针对 \`inspect_asset\`、素材读取和交件预检，拆分：
- 输入解析
- 项目/素材元数据读取
- 受管路径 realpath
- 文件 stat
- 文件哈希
- 媒体探测/解码
- 结果组装

只对计时证明占用明显的步骤优化。已有哈希、文件身份和路径安全校验不能删除。

### D. \`render_unit_proof\` 与校样路径

先区分：
- Job 排队时间
- 实际渲染时间
- 文件写入时间
- 回执读取时间

复用现有 Job/track_job，不新建渲染任务系统。

## 5.4 验收

- 每次慢调用能定位到内部阶段。
- 计时总和与外层 executionMs 可对账，未归类时间明确标记。
- 计时日志在插件部署版本中可收集。
- 没有证据前不删除必要校验、不降低素材检查或正式交件标准。

---

# 六、问题 6：协调器全局串行队列

## 6.1 当前状态

文件：\`apps/server/src/mcp/coordination-tools.ts\`

当前有：

\`\`\`ts
let productionQueue: Promise<unknown> = Promise.resolve();

function enqueueProduction(...) {
  const work = productionQueue.then(async () => run());
  productionQueue = work.catch(() => undefined);
  return work;
}
\`\`\`

这使同一个 MCP 注册实例中的 \`coordinate_production\` 调用进入单一串行队列。不同项目、不同票、只读和写操作也可能互相等待。

已有 queueWaitMs/executionMs，当前不需要重新开发计时。

## 6.2 目标并发边界

不能把所有操作简单改成并发。按数据影响范围划分：

| 操作类型 | 并发策略 |
|---|---|
| 不同项目的只读状态查询 | 可以并行 |
| 同一项目的只读 read/next | 先确认快照一致性和 cursor 语义，再允许并行 |
| 同一项目的项目写入/Revision 变更 | 保持串行或使用项目级互斥 |
| 同一票据的状态更新 | 按 ticket 互斥，避免并发覆盖 |
| reconcile 与同票回件写入 | 同票串行 |
| 不同票的纯文件只读检查 | 可并行，但不得共享可变临时状态 |
| 渲染/媒体探测 | 复用现有 Job worker 并发控制，不占用协调器全局写锁 |

## 6.3 具体修改

文件：\`apps/server/src/mcp/coordination-tools.ts\`

将单一 \`productionQueue\` 拆成有明确边界的调度器：
- 项目级写入队列：key = projectId。
- 票据级互斥：key = projectId + runId + ticket。
- 不同项目的操作互不阻塞。
- 安全只读操作不排在项目写队列后面；但必须读取一致的快照。
- 同一项目中会修改 Revision/Run/票据的操作仍串行。

优先采用现有运行时的 Promise/队列工具，不引入 Redis、消息总线或新的队列服务。

并发调度前必须明确每个 command 的读写集合。无法证明安全的操作保持原串行路径。

文件：\`apps/server/src/production/coordination.ts\`

- command 分支明确声明 readSet/writeSet 或等价的内部操作分类。
- \`issue\`、\`sent\`、\`reconcile\`、\`returned\`、\`resume_director\` 等写操作按实际写集合进入互斥。
- \`next\` 和 \`read\` 只有在能使用一致快照时才允许并行。
- 不允许仅根据 action 名称推断安全；必须检查其内部是否写 HostDispatchLog、创建 Run、登记交件或推进 Revision。

## 6.4 并发安全测试

新增测试：
- 项目 A 的慢 read 不阻塞项目 B 的 issue。
- 项目 A 的只读 next 不阻塞项目 B 的 read。
- 同一项目两个 Revision 写入仍按序。
- 同一 ticket 的 sent/reconcile 不会并发覆盖。
- 不同 ticket 的只读素材检查可并行。
- 同一 ticket 重复 reconcile 幂等。
- 一个操作失败后，不阻断后续项目队列。
- 并发请求的 cursor/Revision 结果一致，不漏事件。

---

# 七、问题 7：协调器重复读取项目和 Run 状态

## 7.1 当前状态

文件：\`apps/server/src/production/coordination.ts\`

当前调用链：
\`advanceProduction → step → productionRun\`。

\`productionRun()\` 每次调用都会读取：
- \`read_project\`
- \`read_skill_execution_report\`

随后才根据 command 执行 \`next/read/sent/reconcile/issue\` 等分支。

因此客户端已有 cursor、Checkpoint 和缓存，并不代表服务端已经避免前置项目/Run 读取。

## 7.2 目标

按 command 的真实依赖读取最小状态，不是所有操作都先读取完整项目和 Run。

## 7.3 具体改法

### A. \`apps/server/src/production/coordination.ts\`

将当前 \`productionRun()\` 拆成最小读取函数，优先使用局部 helper，不要复制一套状态模型：

- \`resolveProductionTarget()\`：只解析 projectId/runId/operationId 指针。
- \`readRunReport()\`：需要 Run 时读取 Run。
- \`readProjectSnapshot()\`：需要项目快照时读取项目。
- \`readTicketContext()\`：需要票据时读取指定票据及相关原件。
- \`readCoordinationSummary()\`：调用现有 read_production_status 摘要。

按 command 分派读取：

| command | 最小读取 |
|---|---|
| next | projectId/runId 指针 + Run 状态 + 当前协调摘要；若摘要可提供所需数据，不额外读完整 project |
| read | Run/票据身份 + 指定票据 + 所需 draft 原件 |
| progress/progress_sent | 指定票据和作者/导演归属校验所需数据 |
| sent | 指定票据、实际收件人、当前 assignment 归属；只读必要快照 |
| issue | 最新项目快照、Run、Revision、assignment、素材和正式交件依赖 |
| reconcile | 指定票据、待登记 delivery、当前正式登记所需状态 |
| returned | 指定票据、作者回件、正式回件所需场景/帧率/Revision |
| open | 创建/恢复时读取完整建项和运行基础 |

以上是目标读取策略；若某 command 的实际下游函数需要额外状态，必须在代码中明确列出原因，不能为减少读取而遗漏安全校验。

### B. \`productionRun()\` 的调用路径

不要每次都先读取 project。先解析目标，再由 command handler 决定读取哪些状态。

正式写入和交件必须重新验证当前 Revision；不允许用客户端旧缓存绕过版本检查。

### C. \`next(after)\` 快速路径

当前 \`next\` 的 cursor/unchanged 检查在 \`productionRun()\` 之后，前置读取无法省略。

修改：
- 先从本地持久化指针、Run 状态版本或现有 checkpoint 找到当前快照标识。
- 若能证明状态未变化，返回现有 \`unchanged\`。
- 如果项目/Run Revision、票据事件或 Job 状态发生变化，再读取相应摘要。
- 不能仅凭 cursor 未变化认定外部 Job 没变化；外部 Job 状态检查沿用现有 track_jobs 策略。
- 缓存失效或版本无法确认时回退完整读取。

不要新增事件数据库；优先复用 ProductionRun、HostDispatchLog、现有 cursor 和文件指针。

### D. \`apps/server/src/production/host-dispatch.ts\`

复用现有 SQLite dispatches 表和 \`list/read\`。

如果需要高效获取指定票据/最新事件，增加必要索引或查询，不复制整张票据历史到新表。

## 7.4 验收

- next 的 unchanged 路径不调用完整 read_project/read_skill_execution_report，前提是可验证状态版本未变化。
- read 只读取指定票据及必需原件。
- sent/progress 不再无条件读取完整项目快照。
- issue/reconcile 仍执行必要的最新版本校验。
- 旧缓存、无效 cursor、外部状态变化时能安全回退。
- 每个 command 的内部读取次数可由计时日志验证。

---

# 八、问题 8：创意首稿仍有漏项，部分问题发现较晚

## 8.1 当前状态：已有方法已经执行，不能重复开发

当前已有：
- \`creative-sequence-design/SKILL.md\` 阶段加载与完整创意职责。
- \`creative-reference-to-sequence/references/full-reference-transfer.md\` 原片逐拍观察、对象身份追踪、独立反查和样例。
- \`creative-sequence-design/references/draft-delivery.md\` ABCDE 合同及 E 的职责边界。
- \`creative-sequence-design/references/first-draft-review.md\` 首版复核。
- \`visual-treatment-planning/references/reference-handoff-review.md\` 视觉作者独立接件的双重对照。
- \`reverseAudit\` schema、证据引用和冻结稿字段检查。

本轮五场均有 reverseAudit，约 4–5 条观察。第一、第二、第四场仍在视觉核验时发现关键遗漏。

因此本项不增加第三次自检，不重新建设观察记录、ABCDE、reverseAudit 或视觉独立核验。

## 8.2 真正要查明的原因

按每场建立证据对照：
1. 原片首遍观察的每个关键时刻。
2. reverseAudit 的观察时刻、finding、relatedElementIds、relatedRelationIds。
3. 反查是否将新增发现写回 A。
4. B 的对象清单是否覆盖原片独立对象。
5. C 是否为每个对象明确本片替换、源范围和目标范围。
6. D 是否记录对象进入、保持、共存、遮挡、接管、退出。
7. 试演是否覆盖这些关系。
8. 视觉独立核验最终发现什么。

重点检查：
- 反查只新增文字，却没有更新 A/B/C/D。
- 观察记录覆盖了某时刻，但没有追踪持续对象和运动中途。
- 多个对象被概念化合并。
- 同一对象的连续变化被拆成静态状态。
- 结构字段齐全，但创意作者未把原片发现落实为本片演出。
- 试演只覆盖首尾静帧，没有实际覆盖关系变化。
- E 的 ready 是作者判断，但作者判断依据没有针对真实试演。

## 8.3 Skill 修改一：创意作者首稿交付前核对

文件：\`.agents/skills/creative-sequence-design/references/first-draft-review.md\`

当前文件已有首版复核段。本次在该段之后增加以下完整文案：

> ## 首稿提交前的证据回写核对
>
> 首稿提交前，先打开本次原片首遍观察记录和独立反查记录，逐条核对反查是否真正改变了正式照排稿。反查记录本身不是完成证明；每条发现都必须明确落到 A 的对象/时序修正，并检查是否继续影响 B 的元素清单、C 的素材替换和 D 的连续关系。
>
> 按原片播放顺序重新走一遍关键状态，不按观察记录条数验收。每个关键中途都问：
> - 哪些对象此刻存在？
> - 哪些对象刚进入或即将退出？
> - 哪些旧对象仍然保持或继续运动？
> - 哪些对象共同出现、遮挡或接管？
> - 这个状态如何变化到下一状态？
> - 本片由哪份真实素材、哪段源范围和哪个目标帧段承担？
>
> 对多层共存、连续读数、短暂反馈、入口遮挡、结果组接管和结尾留读，必须明确写出对象身份和先后关系。不能把“出现过”当成“演出已经迁移”，不能把多个对象都列入 B 就当成关系成立。
>
> 实料试演后，再逐项对照 D：原片要求的对象是否在本片同一关系区间共存，旧层是否保持到正确时刻，运动中途是否真实发生，结果是否有足够留读时间。没有实际试演证据的部分标为未验证，不得写成已经成立。
>
> E 由创意作者本人根据原片、A–D 和实料试演作出判断。程序字段齐全、反查条数达到要求、元素 ID 全部存在，都不能替代本人的迁移判断。存在影响核心观看关系的缺口时，先补材、换参考或提交改编申请，不把缺口留给视觉作者自行补创意。

## 8.4 Skill 修改二：完整参考迁移方法

文件：\`.agents/skills/creative-reference-to-sequence/references/full-reference-transfer.md\`

在“独立反向查漏”小节末尾增加：

> ### 反查结果必须回写正式演出
>
> 反查结束后，不以新增 observation 数量作为完成标准。逐条把 finding 对应到正式对象 ID 和关系 ID：新增对象进入 A/B，身份拆分修正对象表，时序修正进入对象事件范围，关系修正进入 D。若某条反查发现没有改变正式稿，写明它为什么不改变，并确保原片时刻和证据引用可回看。
>
> 回写后重新按播放顺序检查 A 的状态链，再从 B/C/D 逐项走到本片实料试演。重点核对“对象是否存在”与“对象是否按原片关系演出”是两个不同问题。对象都在但进入顺序、保持区间、共同运动、遮挡、接管或退出错误，仍属于迁移未完成。
>
> 不用固定观察条数、截图数量或元素数量代替完整性判断。你对首稿的可执行性和迁移质量负责；程序只校验证据引用、结构字段和范围一致性。

## 8.5 视觉作者 Skill 是否修改

文件：\`.agents/skills/visual-treatment-planning/references/reference-handoff-review.md\`

当前已有同状态视觉对照、连续过程动态对照和接件结果规则，已经明确原片理解错误退创意、实现偏差由视觉作者返修。

本轮不再复制一套视觉核验流程。只在实施时根据第一、第二、第四场实际问题，检查作者是否按现有方法执行；若日志证明某个具体步骤未执行，再对该步骤补充文案，不先重写整个 Skill。

## 8.6 程序边界

\`packages/contracts/src/production-unit-handoff.ts\`：
- 保留 reverseAudit、观察证据、ABCDE 字段结构。
- 不增加“遗漏对象检测器”“视觉关系自动评分”“ready 自动判定”。

\`packages/edit-application/src/production-unit-handoff.ts\`：
- 只校验证据身份、引用有效性、帧页覆盖、字段和结构合同。
- 不根据 observations 条数推断反查质量。
- 不根据 templateElements 数量推断元素完整。
- 不根据 preservedElementIds 数量推断迁移通过。

## 8.7 验收

使用本轮第一、第二、第四场作为回归案例：
- 第一场连续蓝色读数变化是否由创意作者在首稿中写明，并在试演中落实。
- 第二场独立结果组、标签遮挡和留读是否在首稿中有对象、关系、时序和目标范围。
- 第四场斜楔、深色中带、细垂线是否分别记录，并在试演中表现其共场和接管。
- 以上判断由创意/视觉作者提交证据和结论；程序只检查证据引用和结构。
- 不允许把程序字段通过率作为创意首稿质量验收结果。

---

# 九、问题 9：创意、视觉分批交件与接续效率不足

## 9.1 当前状态

已有：
- \`draftUnits\`
- \`handoffUnits\`
- \`unitReturns\`
- \`pendingUnitNotifications\`
- \`read(ticket,draftId)\`
- 批次试剪和分单元对照

因此不需要重新开发分批交件能力。

本轮问题是：首轮五场集中冻结后，视觉核验按场推进，关键遗漏在后续才暴露。应检查现有分批回件是否被主导演及时接回、是否能让已就绪单元尽早进入视觉独立核验。

## 9.2 目标节奏

1. 主导演按单元确定首轮正式照排票。
2. 创意作者完成一个单元的 A–E、反查回写和真实素材试演后，先提交该单元回件。
3. 程序登记单元回件并通知主导演/指定视觉作者。
4. 视觉作者先独立观察原片，再读取该单元冻结稿，完成同状态和连续过程核验。
5. 发现创意理解缺口，退回原创意作者；发现实现偏差，交原视觉作者处理。
6. 一个单元核验通过后，视觉作者可开始该单元制作，不必等待其他所有场景。
7. 视觉作者仍需在相邻场景就绪后检查共同剪点和整片统一。
8. 主导演按依赖关系决定何时采用单元、何时等待跨场输入。

## 9.3 主导演 Skill 修改

文件：\`.agents/skills/production-director/SKILL.md\`

在当前“首轮提出每场要从素材看懂什么”及“取得该单元正式稿号”段落后，增加：

> ### 按单元接回，不等待整批完成
>
> 正式照排票可以包含多个单元，但要明确允许逐单元回件。创意作者完成某个单元的完整观察、反查回写、ABCDE 和实料试演后，先交该单元正式原稿及对应证据。不要为了等其他场而要求作者把已经完成的单元留在本地。
>
> 收到单元回件后，先核对其正式登记状态，再决定是否立即交视觉作者独立接件。视觉作者必须使用该单元的冻结稿号、原片和本片实料完成独立核验。该单元通过后，可以进入本场视觉制作；其他场仍由原创意作者继续完成。
>
> 只有存在明确跨场依赖时才等待，例如共享同一主体连续运动、必须共同确定的场间接管、旁白/场景边界尚未冻结。等待时写明依赖的单元、原因和解除条件。
>
> 分批交件不意味着降低单场完整度。每个单元仍须满足本场创意、素材替换、试演和视觉独立核验要求。你负责决定采用和跨场衔接，不代替专业作者判断画面效果。

## 9.4 程序修改

### A. \`apps/server/src/production/coordination.ts\`

复用 \`unitReturns\`、\`pendingUnitNotifications\` 和 \`deliveryStatus()\`。

修改：
- 单元回件登记后只生成该单元通知，不要求整票 reply 完成。
- 通知中带 sceneId、unitId、draftId、revision、operationId 和正式文件引用。
- 主导演读取后可以签发该单元视觉接件票。
- 其他未交单元继续保留在原票，不重复签发已登记单元。
- 单元退回/重交时沿用同一单元的版本和替代关系，不影响其他已完成单元。

### B. \`apps/server/src/production/author-deliveries.ts\`

复用现有 manuscript、draftUnits、handoffUnits 校验。

修改：
- 校验每个 unitReturn 对应原票中唯一的 sceneId/unitId。
- 校验 draftId、Revision、范围和文件哈希。
- 只对已提交单元冻结和登记。
- 未提交单元继续保持 pending，不伪造为 ready。
- 不根据单元数量或字段完整自动决定创意是否可采用。

### C. \`scripts/production-driver.ts\`

- 及时处理 \`pendingUnitNotifications\`。
- 单元通知与整票完成分开。
- 不重复派发已回件单元。
- 作者仍有未交单元时按问题 2 的规则保留占用。
- 已交完所有单元时释放作者，不等待整票 reconcile。

## 9.5 验收

- 五场任务中，首场完成后可立即进入视觉独立接件。
- 后续四场仍可由创意作者继续工作。
- 已交单元不会重复签票或重复冻结。
- 某场退回不阻断其他场已完成单元。
- 需要跨场共同决定的部分仍由主导演明确等待。
- 最终仍执行整片统一和独立审片，不以单场通过替代整片完成。

---

# 十、统一开发顺序与依赖

不建议九项同时开发。按下列顺序执行，前一阶段完成后用当前 main 重新核对下一阶段。

## 阶段 A：先补观测与确认真实运行路径

涉及：
- \`apps/server/src/mcp/coordination-tools.ts\`
- \`apps/server/src/production/coordination.ts\`
- \`scripts/production-driver.ts\`
- \`apps/server/src/production/host-dispatch.ts\`

任务：
1. 将现有 queueWaitMs/executionMs 结构化日志接入插件日志采集。
2. 补 callId 和内部阶段计时。
3. 记录每次 dispatch 的 assignmentId、agentId、scope、blockingTicket 和延迟原因。
4. 对照实际原生子代理投递记录，确认部署插件是否始终通过 production-driver。
5. 采集 authorWorkStatus、unitReturns、reply、reconcile 的状态变化。

交付：一份真实运行路径和耗时分解日志，不先调整并发。

## 阶段 B：修正作者占用与分批交件状态

涉及：
- \`apps/server/src/production/coordination.ts\`
- \`apps/server/src/production/host-dispatch.ts\`
- \`scripts/production-driver.ts\`

先统一作者完成、单元回件、整票对账语义，再实施问题 2、3、9。否则先增加多实例会把错误占用状态放大。

## 阶段 C：安全 Revision 接续

涉及：
- \`apps/server/src/production/coordination.ts\`
- \`packages/edit-application/src/production-coordination.ts\`
- \`apps/server/src/production/author-deliveries.ts\`
- \`tests/production-source-dispatch.test.ts\`

先补无旧 draft 的安全接续，不修改现有素材看料票和已存在 draft 的安全校验。

## 阶段 D：协调器读取优化和并发边界

涉及：
- \`apps/server/src/production/coordination.ts\`
- \`apps/server/src/mcp/coordination-tools.ts\`
- 必要时 \`apps/server/src/production/host-dispatch.ts\`

先按 command 建立读写集合和最小读取策略，再拆分全局队列。不要先并发、后补锁。

建议顺序：
1. 拆分 productionRun 的 project/run 读取。
2. 让 next unchanged 快速路径绕过完整读取。
3. 对 read/progress/sent 等按需读取。
4. 为同项目写操作建立项目级互斥。
5. 为同票写操作建立票据级互斥。
6. 允许不同项目操作和可证明安全的只读操作并行。

## 阶段 E：创意首稿质量修正

涉及：
- \`.agents/skills/creative-sequence-design/references/first-draft-review.md\`
- \`.agents/skills/creative-reference-to-sequence/references/full-reference-transfer.md\`
- 依据证据决定是否补充其他 Skill

不新增观察 API，不增加第三遍反查，不降低视觉独立核验。先用五场漏项逐项验证新增文案是否真正解决问题。

## 阶段 F：场景级并行试运行

复用现有 assignment/scope 和 driver。用 2 场独立任务开始，验证多作者并行、跨场依赖、单元通知、作者释放和 Revision 接续，再扩大到五场。

---

# 十一、测试与验收总表

| 编号 | 测试场景 | 预期结果 |
|---|---|---|
| A1 | 不同场景、同专业、不同作者 | 可并行投递 |
| A2 | 同场景重叠范围、不同 assignment | 按现有归属冲突规则拒绝或拆分 |
| B1 | 同作者仍有未交返修 | 新票暂缓并说明 blockingTicket |
| B2 | 作者已交完，只有 reconcile 待办 | 作者释放，可接新任务 |
| C1 | 批次 2/3 单元已交 | 保留一个未交单元和作者占用 |
| C2 | 批次 3/3 单元已交、未对账 | 不占作者席位，票据继续待对账 |
| C3 | 同一 unitReturn 重放 | 幂等，不重复登记 |
| D1 | Revision 变化仅在其他场景 | 新稿安全接续 |
| D2 | 本场边界/旁白/画布/素材变化 | 拒绝自动接续，交主导演 |
| D3 | 历史或旧版读取失败 | unknown，不放行 |
| E1 | 慢工具调用 | 能定位内部阶段耗时 |
| F1 | 不同项目慢调用并发 | 不互相阻塞 |
| F2 | 同项目两个写操作 | 仍保证 Revision 顺序 |
| F3 | 同票 sent/reconcile 并发 | 互斥且幂等 |
| G1 | next cursor 未变化 | 不读取完整项目和 Run（在状态版本可验证时） |
| G2 | cursor 变化或外部 Job 状态变化 | 读取必要摘要并更新 |
| H1 | 首稿反查有发现 | 发现必须回写 A，并检查 B/C/D 和试演 |
| H2 | 程序字段齐全但创意漏项 | 程序不得自动判定通过；由作者/视觉作者发现和决定 |
| I1 | 一个场景先交件 | 该场可先进入视觉独立接件 |
| I2 | 其他场仍未完成 | 不阻断已就绪场，除非有明确跨场依赖 |

---

# 十二、明确不做的事情

1. 不重建 ProductionRun、Revision、assignment、HostDispatchLog 或 Job 系统。
2. 不重建全局任务队列，不引入 Redis 或消息总线。
3. 不直接取消同作者单票限制；先修正作者工作完成状态，再评估是否需要按任务依赖细化。
4. 不放宽 Revision 保护；只补无冲突且依赖一致时的安全接续。
5. 不重建 Skill 分层加载；现有 stage-loading.md 和各技能 references 已有按需加载结构。
6. 不大规模删除 references，不以精简上下文为由移除创意方法和案例。
7. 不增加第三次创意自检，不重复建设 reverseAudit。
8. 不减少原片观察、实料试演、视觉独立核验和最终审片。
9. 不让程序判断创意完整性、视觉效果、节奏、素材吸引力或迁移质量。
10. 不以字段齐全、观察条数、元素数量、自动评分或模型输出 ready 替代专业作者判断。
11. 不把案例中的五场、场景 ID 或本轮 Revision 写死在程序逻辑；案例仅作为回归测试素材和复盘证据。
12. 不在没有阶段计时证据前重写 inspect_asset、render_unit_proof、reconcile 等业务流程。

---

# 十三、完成标准

只有同时满足以下条件，才算本方案完成：

- 多场独立任务能够使用现有 assignment/scope 真实并行。
- 同作者占用只反映仍需本人执行的工作，不被待对账票据错误占用。
- 部分单元交件可及时接续，且不丢失未交单元。
- 无相交改动且输入依赖一致的新稿可安全接续；无法比较时仍保护性阻断。
- 慢调用能拆分到服务端阶段，不再仅有外层工具时长。
- 不同项目及安全只读操作不被全局写队列无谓阻塞；同项目写操作和同票更新仍安全。
- next unchanged 路径不再无条件读取完整项目和 Run。
- 创意首稿方法补充后，首轮遗漏能在作者自检或早期视觉接件时被发现；不以程序评分代替。
- 已就绪场景可先接件和制作，跨场依赖仍由主导演管理。
- 源码 Skills 与部署插件 Skills 使用一致规则。
- 所有回归测试通过，插件实际运行日志能验证行为。
- 最终作品仍完成原片迁移、真实素材组织、连续运动、整片编排、独立审片和正式导出。

**最终原则：提速来自减少重复工作、无效等待、重复读取、重复签票和过晚返修；不能通过降低创意研究、视觉执行和作品审查质量来换取速度。**
