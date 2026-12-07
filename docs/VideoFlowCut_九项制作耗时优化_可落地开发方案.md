# VideoFlowCut 九项制作耗时优化方案（可直接开发版）

- 仓库：`angelOnly/VideoFlowCut`
- 分支：`main`
- 核对基准：`37f18899871e686d9142f5693b5e2b2f6705c4c6`
- 插件版本：`0.1.154`
- 适用范围：完整纯解说视频制作；源码 `.agents/skills` 与部署插件均需遵守同一职责和流程约束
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
| ProductionRun、Revision、assignment、scope | `packages/edit-application/src/production-coordination.ts` 及 contracts | 复用，不新建任务归属系统 |
| 范围相交、负责人解析、替代分派 | `assignmentScopesOverlap`、`resolveAssignmentOwnership`、`activeProductionAssignments` | 复用，补运行时使用和测试 |
| 派工票、回件、部分单元回件 | `HostDispatchLog`、`HostTicket.unitReturns` | 复用，不新建票据库 |
| cursor、after、unchanged、DriverCheckpoint | `coordination.ts`、`production-driver.ts` | 复用，修正服务端前置读取顺序 |
| productionQueue 与 queueWaitMs/executionMs | `apps/server/src/mcp/coordination-tools.ts` | 复用计时，补齐日志采集和安全并发边界 |
| 原片观察、reverseAudit、ABCDE、视觉独立接件 | `production-unit-handoff.ts`、对应 Skills/references | 不增加第三次自检；查现有方法为何漏项 |
| draftUnits、handoffUnits、unitReturns、draftId | 当前正式交件合同与 HostTicket | 复用，调整分批节奏和状态语义 |
| 原作者续接、进展共享、Job 跟踪 | `production-driver.ts`、`coordination.ts` | 复用，不重建全局队列 |

### 0.3 本轮证据基线和限制

本轮证据由两批组成：第一批包含 69 条派工票据、283 条派工/回件事件、五场冻结稿及首遍/反查帧页；第二批补齐第一、第二、第四场的原片片段与最早冻结稿试演、R64/R67/R68 Revision 快照及 R64–R68 变更历史、完整视觉作者 JSONL。派工及回件事件记录对应 218 次 `coordinate_production` 调用。任务在最后快照仍未完成，因此不能计算最终全片耗时；两批资料也没有最终全片 MP4。具体固定样本和测试方法见 11.1–11.5。

已经确认：
- 创意作者和视觉作者各只有一个项目级 assignment，五场工作集中在少数作者实例。
- 首轮五场稿均有 reverseAudit，观察记录约 4–5 条；不能说反查没有执行。
- 视觉核验仍发现第一、第二、第四场关键遗漏。
- `coordinate_production` 在 MCP 注册层通过一个 `productionQueue` 串行执行。
- `productionRun()` 每次先读项目和 Run，再进入具体 command 分支。
- Revision 诊断能报告“没有相交改动”，但没有旧 draft 的正式创意新稿仍可能被拒绝。
- 已有 `queueWaitMs` 和 `executionMs` 计时，但本轮交付没有包含完整服务端队列计时日志。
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
- `resolveAssignmentOwnership`、`assignmentScopesOverlap`、`activeProductionAssignments` 已能处理分派范围和负责人。
- 测试 `tests/creative-delegation.test.ts` 已覆盖增加 assignment、不同帧范围和范围归属。
- `production-driver.ts` 支持把不同作者的可投递委托放在同一批返回。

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

### A. `packages/edit-application/src/production-coordination.ts`

复用：
- `activeProductionAssignments()`
- `resolveAssignmentOwnership()`
- `assignmentScopesOverlap()`
- `assignmentCoversScope()`

修改：
- 不新增 assignment 模型。
- 核对 assignment 覆盖关系是否允许同一 responsibility 下多个互不相交 scene/object scope 并存。
- 如果现有范围解析已经支持，保持实现不变，只补充多 assignment 真实派工的集成测试。
- 若发现某分支错误地把同一场景内不相交对象当作冲突，只修该分支；不得放宽真实相交的冲突保护。

### B. `apps/server/src/production/coordination.ts`

在 `step(issue)` 的现有归属校验处复用 `resolveAssignmentOwnership`。

修改：
- 继续要求主导演票明确指定 `assignmentId`。
- 指定的 assignment 必须承担对应 responsibility。
- 票 scope 必须被该 assignment 及其有效祖先范围覆盖。
- 对混合负责人范围继续拒绝，并要求主导演拆票。
- 不允许程序自行判断场景是否“足够独立”；拆分由主导演根据内容和视觉依赖决定。

### C. `scripts/production-driver.ts`

当前已有批量派发逻辑。保持“不同作者可同时工作”的行为。

修改：
- 增加运行日志：每次返回的 dispatches 按 responsibility、assignmentId、agentId、scope 记录数量和延迟原因。
- 对同一批多个不同作者的 dispatch，确保不会因处理顺序错误而串行等待前一位作者完成。
- 不为每个场景创建新的全局任务系统。

## 1.4 主导演 Skill 修改

文件：`.agents/skills/production-director/SKILL.md`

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

`scripts/production-driver.ts` 已有同一作者单张在办票限制：

```ts
const busy = new Map(queue.outstanding.map(t => [t.agentId, t.ticket]));
```

并通过 `deferredDispatches` 暂缓同一作者的新票。这项保护不能直接删除。

本轮票据显示同一作者存在多张未结束票交错的情况，但目前还不能确认是：
- 部署插件没有始终经过当前 driver；
- `queue.outstanding` 把已交完、只待对账的票仍算作在办；
- 票据中的 `agentId`、`sentTo` 与实际子代理身份不一致；
- 恢复流程重建作者占用时使用了不准确的状态。

因此先修正“作者是否仍有工作”的判断，再决定是否需要调整调度限制。

## 2.2 优化目标

保留同一作者不同时承接多个未完成创作任务的保护，但不能把“票据尚未正式对账”误当成“作者仍在工作”。

具体规则：
1. 作者仍有未交单元或明确返修任务：继续占用作者，新任务暂缓。
2. 作者已完成本票全部作者工作，只剩程序登记、导演采用或正式对账：释放作者。
3. 批次只交了部分单元：仍占用作者，除非主导演已正式把剩余范围接替给其他作者。
4. 新任务与旧任务范围不同，不自动代表可以并行；是否让同一作者切换任务由主导演决定。
5. 程序只提供准确的在办、未交范围和待对账事实，不决定返修优先级。

## 2.3 具体文件和改法

### A. `apps/server/src/production/coordination.ts`

检查 `next` 生成 `outstanding` 的逻辑，当前有按 `sentTo && !reply` 判断在办票的路径。

修改：
- 不再把 `reply === false` 单独作为作者仍在工作的充分条件。
- 在构造 `next` 返回的 Queue 前调用问题 3 定义的统一派生函数。
- 只有派生结果为 `active` 或 `unknown` 的票据才进入现有 `outstanding`，供 driver 的 busy 逻辑使用。
- `released` 票据不再占作者席位，但仍进入 `pendingReconciliations`，不能因释放作者而丢掉正式对账待办。
- 状态无法可靠判断时保守归为 `unknown` 并占用作者，不能猜测作者已完成。

### B. `scripts/production-driver.ts`

保留现有 `busy = new Map(queue.outstanding...)` 和 `deferredDispatches` 机制，不在 driver 再实现一遍状态计算：

- driver 继续从 `queue.outstanding` 生成 busy；`outstanding` 是否包含该票，由 `coordination.ts` 中唯一的派生函数决定。
- 同一作者仍有未交工作时，票据保留在 `outstanding`，新票暂缓。
- 作者工作已完成、仅待对账时，票据从 `outstanding` 释放，但仍保留在 `pendingReconciliations`。
- 恢复任务时重新从同一套原始票据事实计算，不能出现恢复前后占用结果不同。

不增加另一套作者调度器，不取消单票保护。

### C. `apps/server/src/production/host-dispatch.ts`

优先复用现有 `HostTicket` 字段：`unitReturns`、`completion`、`reply`、`deliveryResults`、`sentTo`。

本项不预先增加 `authorWorkStatus`、`authorWorkPendingUnits` 等持久化字段。只有测试证明现有原始事件不足以判断作者是否完成时，才补充缺失的原始事实；不能把可派生状态重复写入数据库。

## 2.4 主导演 Skill 修改

文件：`.agents/skills/production-coordinator/references/task-routing.md`

在作者续派和在办票说明之后增加：

> ### 同一作者的返修与新任务
>
> 给同一作者续派前，先确认原票是否仍有需要本人完成的创作工作。若原票仍有未交单元或明确返修事项，先决定由原作者继续，还是把互不相交的剩余范围正式接替给另一位作者。不能仅因新场景已经准备好，就把新票与原返修同时压给同一作者。
>
> 如果作者已经交完全部单元，当前只剩程序登记、导演采用或正式对账，不要把这类票误认为作者仍在制作。查看单元回件和作者完成事实后，再安排新任务。
>
> 同一作者是否可以切换到不同任务，由主导演结合任务依赖和当前工作决定。程序只提供准确的在办、已交件、待对账和未交范围，不替主导演判断任务优先级或创作安排。

## 2.5 验收

- 作者仍有未交返修时，新票暂缓，并能指出阻塞它的原票和未交范围。
- 作者已交完全部工作、只剩 reconcile 时，可以领取新任务。
- 批次只交部分单元时，不错误释放作者。
- 宿主重启后，作者占用状态与重启前一致。
- 重复回件不会重复释放作者或重复派发新票。

---

# 三、问题 3：作者占用与部分交件状态不一致

本项与问题 2 共用同一套状态计算，不再设计第二套状态模型。问题 2 处理“调度如何使用状态”，本项定义“状态如何从现有票据事实计算”。

## 3.1 当前状态

已有原始数据：
- `HostTicket.unitReturns`
- `handoffUnits` / `draftUnits`
- `completion`
- `reply`
- `deliveryResults`
- `pendingReconciliations`
- `pendingUnitNotifications`

本轮出现过：批次票的各单元已经有 `unitReturns`，但整票 `reply` 仍为 false。当前流程容易把“作者工作是否完成”和“程序是否完成正式登记”混在一起。

## 3.2 统一设计：一套原始数据、一个派生函数、两个独立结果

只复用上述原始字段，不新增持久化状态字段，不增加第二套状态表。

在现有协调逻辑附近提供一个纯派生函数，例如：

```ts
deriveAuthorWorkState(ticket)
```

该函数只从原票的任务范围、单元回件和作者完成事实计算结果，返回一个运行时结果，至少区分：

| 派生结果 | 含义 | 对作者调度的影响 |
|---|---|---|
| `active` | 仍有明确的作者工作未完成 | 占用作者 |
| `released` | 作者工作已完成，只剩程序/导演后续处理 | 释放作者 |
| `unknown` | 原票范围或完成事实不足以可靠判断 | 保守占用，并说明原因 |

同时在同一个结果中提供正式对账状态，区分：
- `pending`：作者已交件，程序尚未完成登记。
- `complete`：正式登记已完成。
- `failed`：正式登记发生错误，等待程序或主导演处理。

这两个结果不是两套持久化状态：它们都由同一个函数从现有票据事实派生。未交单元 ID 也只是派生结果中的诊断信息，不单独保存一份可与状态冲突的数据。

## 3.3 派生规则

### 批次单元票

1. 以原票中的 `handoffUnits` 或 `draftUnits` 确定本票应交的单元集合。
2. 读取 `unitReturns`，按 `unitId` 对应已正式收到的单元回件。
3. 计算尚未收到有效回件的单元。
4. 仍有未交单元：作者状态为 `active`。
5. 所有约定单元均已回件，且没有其他明确要求作者继续办理的事项：作者状态为 `released`。
6. 正式登记是否完成，另根据现有 `deliveryResults`、`reply` 和 reconcile 结果判断；登记未完成不重新占用作者。

若原票没有可靠的预期单元集合、单元 ID 重复或回件无法对应，返回 `unknown`，不能因为当前已收到若干回件就推断作者完成。

### 非批次票

沿用现有作者最终回件和完成事件语义，以 `completion`、`reply` 及原票交件要求判断。不得把批次单元规则套到没有单元拆分的票上。

### 幂等与错误处理

- 同一 `unitReturn` 重放只算一次。
- 某个单元登记失败，不回滚其他已成功单元。
- 正式登记失败不把已完成作者工作重新变成 active。
- 只有明确存在作者补交/返修工作时才重新占用作者。
- 缺少必要事实时返回 unknown 并保守占用，不自动释放。

## 3.4 具体文件和改法

### A. `apps/server/src/production/coordination.ts`

在生成 `outstanding`、`pendingReconciliations` 和 `pendingUnitNotifications` 的现有逻辑附近实现唯一的 `deriveAuthorWorkState(ticket)`。

该函数集中计算：
- 本票预期单元集合。
- 已收到的有效单元回件。
- 未交单元。
- 作者是否还需继续工作。
- 正式登记是否完成。

不要在 `next`、`reconcile`、`production-driver.ts` 各自复制一套判断。

### B. `scripts/production-driver.ts`

保留现有 `busy` 计算方式，继续从 `queue.outstanding` 识别占用作者，不新增状态字段，也不复制状态计算逻辑。

`coordination.ts` 已经根据统一派生函数把 `active/unknown` 票据放入 `outstanding`，把作者已释放但尚未登记的票据放入 `pendingReconciliations`。driver 只按这两个现有列表分别办理派工和对账。

### C. `apps/server/src/production/host-dispatch.ts`

复用现有 SQLite dispatches 表和 HostTicket 原始字段。不新增 `authorWorkStatus`、`authorWorkPendingUnits`、`authorWorkTicket` 等重复持久化字段，也不新增状态表。

只有在回归测试证明现有票据没有记录某项必要的原始事实时，才补充那一项事实；派生结果仍由统一函数计算。

## 3.5 验收

- 3/3 单元均已回件、尚未 reconcile：作者释放，票据继续待对账。
- 2/3 单元已回件：作者仍占用，并明确列出未交单元。
- 非批次票沿用原有最终回件语义，不误套批次规则。
- 同一单元回件重放不重复计数。
- 一个单元登记失败不回滚其他已登记单元。
- 程序只判断交件事实，不自动把稿件标记为创意 ready 或视觉通过。

---

# 四、问题 4：Revision 无冲突仍触发重复签票

## 4.1 当前状态

`apps/server/src/production/coordination.ts` 已有：
- `staleOrderReason()`
- `list_revisions`
- `assignmentScopesOverlap()`
- Revision 的 changed/moved/stale/dirtyRanges 检查
- 已有 draft 的 `unitDraftMatchesSnapshot()` 及场景、旁白、画布/帧率依赖检查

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

### A. `apps/server/src/production/coordination.ts`

定位：
- `staleOrderReason()`
- `step(issue)` 中 `data.inputRevision !== revision.number` 分支
- `unitDraftMatchesSnapshot()` 的调用路径

修改：
1. 将过期票判断拆成三个结果：`safe_to_continue`、`conflict`、`unknown`。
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
`classifyOrderRevisionCompatibility({ order, signedSnapshot, latestSnapshot, revisions })`
只返回确定性事实分类，不做创意判断。

### B. `packages/edit-application/src/production-coordination.ts`

复用：
- `assignmentScopesOverlap`
- `assignmentCoversScope`

如果需要依赖比较函数，放在 edit-application 的版本/范围领域层；不把文件 IO、模型效果判断或主导演决策塞进此模块。

### C. `apps/server/src/production/author-deliveries.ts`

检查 `directorOrderSchema` 的输入依赖字段是否足够明确。

只补充程序无法从现有冻结票恢复的稳定输入引用；优先复用现有 `inputRefs`、`draftUnits`、`referenceRequirement` 和素材 ID，不重复复制整份素材对象。

### D. 测试

新增/扩展 `tests/production-source-dispatch.test.ts`：
- R10→R12，修改其他场景对象，当前票输入不变：安全接续。
- R10→R12，修改本场场景边界：冲突。
- R10→R12，修改旁白声音：冲突。
- R10→R12，素材 sourceHash 变化：冲突。
- Revision 历史读取失败：unknown，不能放行。
- 旧签发快照不可读：unknown，不能放行。
- 已有 draft 仍走现有依赖校验。
- 同一票重复 issue：幂等，不能产生重复新票。

## 4.4 主导演 Skill 修改

文件：`.agents/skills/production-coordinator/references/source-dispatch.md`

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
- `coordinate_production(reconcile)` 约 66.5 秒。
- `coordinate_production(sent)` 约 45.8 秒。
- `inspect_asset` 最长约 60.8 秒。
- `render_unit_proof` 约 30.7 秒。
- 其他读票、素材检查和校样调用也出现数十秒记录。

这些是工具调用墙钟时间，不等于 MCP 框架本身耗时。一个工具可能包含项目读取、Run 读取、文件 IO、哈希、媒体探测、Job 等待和正式登记。

## 5.2 第一阶段：补齐内部耗时证据

先增加诊断，不先重写业务工具。下述原始基线主要来自 R154；R155 的实际采集缺口及当前代码状态另见本节 D、E，不把历史样本误写成当前实现。

### A. `apps/server/src/mcp/coordination-tools.ts`

当前 `enqueueProduction()` 调用 `traceProductionCall()`，已有结构化记录包含：
- `queueWaitMs`、`executionMs` 和未归类耗时。
- `operation`、`callId`、可获得的 projectId/runId/ticket/draftId。
- 成功或失败状态及错误类别。

保留并复用，不再新增一套外层队列计时。当前内部 `callId` 是服务端生成的 UUID，不能直接当作宿主外层 `exec-…` 标识。

修改：
- 确保现有结构化日志进入插件部署日志和本轮 deliveries，采集与校验合同见 D、E。
- 为外层调用与内部 `callId` 建立可验证关联；在实际链路不提供外层标识时明确标记缺失，不能凭时间或相近内容伪造映射。
- 错误路径也记录结束时间、错误类别和状态。
- 外层耗时继续区分队列等待与实际执行。

### B. `apps/server/src/production/coordination.ts`

在慢操作的真实调用链上记录阶段耗时，至少区分：
- `productionRun` 的 project read。
- `productionRun` 的 Run report read。
- `read_production_status`。
- Revision/history read。
- HostDispatchLog 读取和写入。
- manuscript freeze/validation。
- `submitPendingDeliveries`。
- 其他外部工具调用。

每条记录包含：
`callId、operation、phase、durationMs、status、projectId、runId、ticket、revision`。

### C. 素材检查和校样调用

先沿实际工具注册和调用链定位实现文件，再拆分计时，不凭工具名称猜测内部步骤。

素材检查至少区分：
- 输入解析。
- 项目/素材元数据读取。
- 受管路径解析和文件身份检查。
- 文件哈希。
- 媒体探测/解码。
- 结果组装。

校样至少区分：
- Job 创建/排队。
- 实际渲染。
- 文件写入。
- 回执读取。

复用现有 Job、track_job、文件身份和路径安全校验，不新建渲染任务系统。

### D. 日志来源、持久化与导出合同

**R155 实际教训：**R155 耗时档案筛选的三份旧 `server.log` 均未命中，但它们的文件修改时间早于本次制作，不能证明本轮没有日志。随后在本轮主聊天中找到一次实际的 `production_phase` 和 `production_queue` 记录；另在 Runtime 日志找到本项目部分 HTTP 请求。HTTP 请求记录不能代替 MCP 内部阶段记录，现有证据也不能恢复完整阶段耗时。参见 [R155 耗时分析](../deliveries/20261207-0.1.155-纯解说耗时分析/耗时分析.md)；此处记录补充核查，不能把历史缺口当作已修复。

**实际链路与责任：**当前 `diagnostics.ts` 将结构化计时写到 MCP 子进程 stderr，`mcp-launcher.mjs` 将子进程 stderr 转发至启动器 stderr；Runtime 的 `runtime.log` 是另一条 HTTP 服务日志。仅转发 stderr 不证明宿主会持久保存。实施时先核对实际部署入口及运行合同，明确一个负责落盘的组件、受管工作区中的日志目录和最终导出入口；不得只依赖聊天展示、终端缓冲区或旧 `server.log`。

- 在 MCP 进程或启动器中选定唯一持久化责任方，将计时事件写成逐行结构化日志，同时保留原有 stderr 诊断转发；不得将日志写入承载 MCP 协议的 stdout。记录来源类别、进程实例、进程启动时间和实际插件版本/release，使重启前后的文件可区分；并发进程不得互相覆盖或交错破坏单条记录。
- 记录大小受限的轮转和保留期限，并在交付导出前保存本 Run 覆盖的所有相关分段；运行中发生写入、轮转、截断或读取失败时，向可见的运行诊断状态报告缺失或不完整，不能静默标记采集成功。明确正常退出的刷新方式以及异常退出可能丢失的最后范围，不以日志失败阻断已授权的制作，除非既有运行合同明确要求。
- 每次制作导出按项目、Run 和时间范围选择相关事件及关联的跨进程记录，包含轮转分段；日志事件缺少项目或 Run 标识时，依靠可证明的调用/进程关联保留必要记录并标记归属证据，无法确认的记录不归入该 Run。交付清单记录来源类别、采集起止和时区、文件及字节数、记录数、筛选条件、覆盖/缺失范围、校验值和导出时刻；交付目录内文件相互引用使用相对路径。
- 空文件或零命中必须区分“确认该范围无事件”与“来源、时间覆盖或标识不足，无法确认”；文件不存在、日志采集失败、轮转丢失、未捕获的 stderr 和异常中断分别说明，不能一律写作无慢调用。R155 已缺失的记录只能按现存证据补充，不能由新版本日志反推。

### E. 调用关联、时间口径和最小字段

- 为每次可观察调用保存稳定的内部 `callId`；通过实际 MCP 请求上下文、可用的元数据或正式回执，将宿主外层调用标识与内部 `callId` 建立明确映射。先核对 SDK、启动器代理及宿主消费契约，不假设宿主 `exec-…` 可直接传入；若入口确实无法传递，记录该字段不可用及影响，并以已有 operationId、票据、Job 等已验证关系辅助定位，不把辅助条件冒充一对一映射。不得为此擅自更改已发布 MCP 输入输出合同。
- 事件至少包含 schema 版本、事件类型、UTC 时间、工具/operation、内部 `callId`、来源进程及 release、可获得的 projectId/runId/ticket/revision/jobId、状态和错误类别；外层标识不可用、目标尚未解析或调用中断时用明确的缺失状态。异常不能只记录一个耗时数字；避免在诊断日志中默认写入全文文案、素材内容、凭据或大块工具结果。
- 外层调用、队列等待、执行和 Job 排队/执行/回执读取分别计时并关联，不把 HTTP 请求响应时间或 Job 创建耗时当作端到端调用耗时。真实发生跨进程等待时，各进程记录自身的事件及可证明关联，跨进程时钟误差无法确认时明确标注。
- 保留 UTC 时间用于事件排序；同一进程的耗时采用单调时钟或明确标注现有墙钟计时的限制。阶段记录应能识别父子关系及起止/时长，区分包含子阶段的时间与可相加的独占时间；并行或重叠阶段不能直接累加。对账应报告已覆盖、未归类和重叠/不可归类的部分，不用截断为零掩盖重叠。
- 生成开始及结束/失败记录，或采用能识别未结束调用的等价机制；进程崩溃、超时或采集边界截断时，标记未闭合而非推断成功。该日志用于性能与故障定位，不替代 ProductionRun、Job、票据或人工审片结论。

## 5.3 第二阶段：按计时结果优化

拿到阶段数据后再决定改什么：

- 项目/Run 读取占比高：与问题 7 合并优化，按 command 懒读取。
- 同一文件被重复哈希：确认文件身份和失效条件后复用结果。
- 媒体探测/解码慢：针对实际媒体处理步骤优化。
- Job 排队慢：检查现有 Job worker 的并发和等待方式。
- 文件写入或回执慢：针对对应存储操作优化。

每次优化前后使用同一类任务、同一统计口径对比。没有计时证据的步骤不重写，不删除必要校验，不通过降低媒体检查或交件标准换速度。

## 5.4 验收

- 慢调用可以定位到内部阶段。
- 阶段耗时与外层 `executionMs` 可以对账，未归类时间明确标记。
- 通过实际插件部署入口采集并读回日志；能从外层调用定位内部阶段，无法建立关联时明确报告缺口。
- 验证日志轮转、重启、并发归属、异常退出和交付导出后的覆盖范围；缺失和零命中不得误报完整。
- 每项性能改动都有同口径前后对比。
- 不因追求速度跳过 Revision、文件身份、素材可读性或正式交件校验。

---

# 六、问题 6：协调器全局串行队列

## 6.1 当前状态

文件：`apps/server/src/mcp/coordination-tools.ts`。

当前有一个 MCP 注册实例级的 `productionQueue`，所有 `coordinate_production` 操作都进入同一条串行链。不同项目、不同票据以及只读和写操作可能互相等待。

已有 `queueWaitMs`、`executionMs` 计时，不需要重新开发队列观测。

## 6.2 第一版只采用项目级写入队列

不设计项目锁、票据锁、全局锁多层嵌套。第一版规则只有三条：

1. **同一项目的状态写操作串行。** 修改项目、Run、Revision、HostTicket 或正式交件状态的操作，按 projectId 进入同一条写入队列。
2. **不同项目互不因应用层队列而阻塞。** 项目 A 的慢操作不应让项目 B 的操作只能等 A 完成。
3. **确认安全的只读操作可以绕过写入队列。** 只有经过实际调用链审计，确认不会修改项目、Run、票据、cursor 或其他共享状态，并且能读取一致快照时，才允许绕过。无法证明安全的操作继续排队。

暂不增加票据级锁。因为同一项目的写操作已经串行，第一版没有必要再引入第二层互斥。

## 6.3 具体修改

文件：`apps/server/src/mcp/coordination-tools.ts`

将当前单一 `productionQueue` 改成按 projectId 组织的写入队列：

- 队列只保护同一项目的状态写操作。
- 不同 projectId 使用不同队列。
- 安全只读操作不进入写入队列。
- 队列尾部必须吞掉前一操作的 rejection，保证一次失败不会永久阻断该项目后续操作。
- 完成后清理不再使用的队列引用，避免项目数量增长导致队列 Map 无限保留。

不引入 Redis、消息总线或新的队列服务。

### command 分类

逐个核对真实调用链后再分类，不能只根据 action 名称猜测。

- `issue`、`sent`、`reconcile`、`returned`、`progress`、`progress_sent` 等只要会写入 Run/票据/项目状态，就进入项目级写入队列。
- `read` 只有在确认不更新读取状态或共享记录时，才可作为只读操作绕过。
- `next` 只有在确认状态摘要读取不写入共享状态、且能返回一致快照时，才可绕过。
- `open`、创建/恢复 Run 或任何会改变项目状态的操作，进入项目级写入队列。
- 未完成审计的操作一律保留在原串行路径，不为并发而冒险。

### SQLite 边界

应用层不同项目队列只代表不同项目的业务处理可以并行，不代表同一个 SQLite 文件的写事务能够同时提交。HostDispatchLog 等共享 SQLite 存储仍须使用短事务、正确的 busy/锁错误处理；不得把文件 IO、媒体分析等长操作包在数据库写事务中。

## 6.4 验收

- 项目 A 的慢写操作不阻塞项目 B 的独立操作。
- 同一项目两个状态写操作仍按顺序执行。
- 经审计的安全只读操作不必等待项目写队列。
- 未确认安全的 read/next 继续走保守路径。
- 一个项目操作失败不阻断该项目后续操作，也不影响其他项目。
- 不存在票据级锁或多层锁依赖。

---

# 七、问题 7：协调器重复读取项目和 Run 状态

## 7.1 当前状态

文件：`apps/server/src/production/coordination.ts`。

当前调用链为：
`advanceProduction → step → productionRun`。

`productionRun()` 在具体 command 分支执行前读取项目和 Run report。不同操作因此可能先读取完整项目快照和 Run，再读取自己真正需要的票据、状态或原件。

客户端已有 cursor、Checkpoint 和缓存，不代表服务端已经避免这些前置读取。

## 7.2 优化目标

按 command 的真实依赖读取最小必要状态。不是所有操作都先读取完整项目和 Run，也不能为了减少读取而让正式写入使用过期快照。

## 7.3 具体改法

### A. `apps/server/src/production/coordination.ts`

把当前 `productionRun()` 中的目标解析和完整数据读取拆开，优先使用局部 helper，不复制一套状态模型：

- `resolveProductionTarget()`：解析 workspace、projectId、runId 和 operationId。
- `readRunReport()`：需要 Run 状态、assignment 或正式交件状态时读取。
- `readProjectSnapshot()`：只有需要项目对象、Revision 或项目输入时读取。
- `readTicketContext()`：只读取指定票据和当前操作需要的原件。
- `readCoordinationSummary()`：复用现有协调摘要读取。

按 command 的实际依赖分配：

| command | 目标读取范围 |
|---|---|
| `next` | 优先读取轻量协调摘要和变化标记；需要核对 assignment/Run 状态时读取 Run 摘要，不默认展开完整项目 |
| `read` | 读取票据身份、指定票据和所需 draft 原件 |
| `progress` / `progress_sent` | 读取指定票据、收件人/作者归属和本次进展所需状态 |
| `sent` | 读取指定票据、实际收件人和 assignment 归属所需状态 |
| `issue` | 读取最新项目快照、Run、Revision、assignment、素材及本票依赖 |
| `reconcile` | 读取指定票据、待登记 delivery 和正式登记所需的最新项目状态 |
| `returned` | 读取指定票据、作者回件及正式回件所需场景/帧率/Revision |
| `open` | 创建或恢复时读取完整建项和运行基础 |

表格是目标读取范围，不是跳过校验的许可。若某 command 的真实下游函数依赖额外状态，必须明确记录原因并读取它。

### B. `next(after)` 的 unchanged 快速路径

当前 cursor/unchanged 判断发生在 `productionRun()` 读取之后，因此无法避免前置读取。

修改时先确认服务端是否有可廉价读取的权威变化标记，例如当前 Run/票据事件游标、项目 Revision 和 Job 状态标记。

- 只有能够证明 Run、票据事件、项目 Revision 以及需要跟踪的外部 Job 状态均未变化时，才返回 `unchanged`。
- 不能仅凭客户端 cursor 未变化就返回 unchanged。
- 外部 Job 状态沿用现有 track_jobs/Job 状态检查。
- 缓存失效、变化标记不可读或无法证明一致时，回退必要的状态读取。
- 不新增事件数据库，优先复用 ProductionRun、HostDispatchLog、现有 cursor 和 DriverCheckpoint。

### C. 写操作的版本边界

`issue`、`reconcile`、正式回件等操作，必须在实际写入前重新验证所需的最新 Revision 和依赖。不得使用客户端缓存绕过版本校验。

### D. `apps/server/src/production/host-dispatch.ts`

复用现有 SQLite dispatches 表和 list/read 能力。若指定票据或最新事件读取确实成为瓶颈，只增加必要索引或查询，不复制整张票据历史到新表。

## 7.4 验收

- `next` 的 unchanged 路径只有在权威变化标记可验证时才绕过完整 project/run 读取。
- `read` 只读取指定票据和必需原件。
- `progress`、`sent` 不再无条件读取完整项目快照。
- `issue`、`reconcile` 仍执行必要的最新版本校验。
- cursor 未变化但 Job/Run/票据事件变化时，不错误返回 unchanged。
- 缓存或变化标记无法确认时安全回退。
- 各 command 的读取次数可由问题 5 的阶段计时验证。

---

# 八、问题 8：创意首稿仍有漏项，部分问题发现较晚

## 8.1 当前状态：现有方法已存在，不能先假设 Skill 缺少要求

当前已有：
- `creative-sequence-design/SKILL.md`：创意职责、效果目标和阶段加载。
- `creative-reference-to-sequence/references/full-reference-transfer.md`：原片逐拍观察、对象身份追踪、独立反查，以及反查结果回写 A 后进入 B/C/D 的方法。
- `creative-sequence-design/references/draft-delivery.md`：ABCDE 交件、对象和关系映射、E 的作者判断。
- `creative-sequence-design/references/first-draft-review.md`：首版复核。
- `visual-treatment-planning/references/reference-handoff-review.md`：视觉作者独立接件的同状态与连续过程对照。
- `reverseAudit` schema、证据引用和冻结稿字段检查。

本轮五场均有 reverseAudit，约 4–5 条观察；第一、第二、第四场仍在视觉核验时发现关键遗漏。

因此不能把本项直接定为“再增加一段 Skill 流程要求”。特别是 `full-reference-transfer.md` 已经写有反查结果回写 A2/A3/A4、再进入 B/C/D 的要求，不能重复追加同义文案。

## 8.2 先做逐项根因追踪

以第一、第二、第四场的每个实际漏项为对象，建立一行一问题的证据链：

`原片实际演出 → 首遍观察 → reverseAudit → A/B → C/D → 本片试演 → 视觉作者独立核验`

每个漏项都回答：
1. 原片中该对象/关系实际出现在哪个 sourceMs，关键中途是什么？
2. 首遍观察是否记录？如果没有，是没看到，还是看到了但没写下来？
3. reverseAudit 是否发现？finding、证据页和相关 element/relation ID 是什么？
4. 发现是否真正回写到 A？如果回写，B 是否有对应独立对象？
5. C 是否给出本片真实素材、源范围和目标范围？
6. D 是否写出进入、保持、共存、遮挡、接管、退出及其先后关系？
7. 试演是否真实呈现该关系？还是只有静态对象、首尾状态或概念说明？
8. 视觉作者最终发现的是创意理解缺口，还是视觉实现偏差？

对每个问题标明证据来源和结论可信度。证据缺失就标“无法判断”，不能猜测作者没有执行。

## 8.3 根据漏项发生位置决定改什么

| 根因证据 | 应采取的措施 | 可能涉及的文件 |
|---|---|---|
| 原片观察阶段没有发现关键对象/中途 | 针对具体视觉现象补充观察方法或案例，不重写整套观察流程 | `creative-reference-to-sequence/references/full-reference-transfer.md` |
| 已观察/反查发现，但没有进入 A/B | 检查观察记录到正式对象清单的转化方法 | `creative-sequence-design/SKILL.md`、`references/draft-delivery.md` |
| A/B 已有对象，但 C/D 没设计完整关系 | 针对对象共存、连续变化、遮挡、接管和结果留读补充创意演出方法 | `creative-sequence-design/SKILL.md`、`creative-reference-to-sequence/SKILL.md` 或其现有 references |
| C/D 已明确，但实料试演没有体现 | 判断是素材角色选择、源范围、试演覆盖还是执行偏差；交由对应创意/视觉作者处理 | 对应创意方法或 `visual-treatment-planning` 现有制作方法 |
| 创意稿和试演都成立，视觉正式实现才简化 | 修改视觉作者的实现方法，不回头重复强化创意观察 | `visual-treatment-planning/SKILL.md` 或对应 reference |

上述文件只是根因成立后的候选修改位置，不代表本次都要改。

## 8.4 Skill 修改原则：诊断完成前不预写新增文案

本项当前不预先指定必须新增或替换哪段 Skill 文案。

完成 8.2 的逐项追踪后：
- 如果确认是方法缺口，才修改对应 Skill/reference。
- 修改必须指出唯一维护文件、具体插入/替换位置，并提供完整可直接写入的技能文案。
- 如果现有方法已经明确、问题来自加载或执行偏差，就修加载/派工/上下文，不重复加 Skill 要求。
- 如果创意作者已经正确交付、问题发生在视觉实现，就只调整视觉作者对应方法。
- 如果证据不足，保留问题和证据缺口，不做猜测性修改。

不新增第三次自检，不重复建设 reverseAudit，不把创意作者变成只填写 A/B/C/D 表格的流程执行者。创意作者仍对参考选择、视觉演出吸引力、连续关系和迁移效果负责。

## 8.5 程序边界

`packages/contracts/src/production-unit-handoff.ts` 和 `packages/edit-application/src/production-unit-handoff.ts` 继续只负责：
- 字段、结构、身份、引用和范围校验。
- 帧页覆盖和观察证据关联。
- 正式交件所需的固定合同检查。

禁止新增：
- 自动识别遗漏对象。
- 视觉关系自动评分。
- 根据 observation 条数、element 数量或 preservedElementIds 数量推断创意完整。
- 自动判定 E/ready 或替主导演决定采用、补材、换参考、改编。

原片是否看完整、对象是否重要、关系是否成立、素材是否有吸引力、首稿是否达到创意质量，全部由相应大模型作者判断。

## 8.6 验收

以本轮第一、第二、第四场作为根因回归材料：
- 第一场：追踪接管后蓝色读数的连续变化。
- 第二场：追踪独立结果组、标签遮挡和结果留读。
- 第四场：追踪斜楔、深色中带、细垂线的独立身份、共场和接管关系。

验收不是要求程序识别这些对象，而是：
- 能从证据链定位每个漏项发生在哪个环节。
- 针对已证实的根因修改对应方法或执行链。
- 创意/视觉作者在新首稿或早期接件中作出专业判断并提交依据。
- 程序只验证引用、身份、范围和结构，不替作者判断效果。
- 不把字段通过率当作创意质量通过率。

---

# 九、问题 9：创意、视觉分批交件与接续效率不足

## 9.1 当前状态

已有：
- `draftUnits`
- `handoffUnits`
- `unitReturns`
- `pendingUnitNotifications`
- `read(ticket,draftId)`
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

文件：`.agents/skills/production-director/SKILL.md`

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

### A. `apps/server/src/production/coordination.ts`

复用 `unitReturns`、`pendingUnitNotifications` 和 `deliveryStatus()`。

修改：
- 单元回件登记后只生成该单元通知，不要求整票 reply 完成。
- 通知中带 sceneId、unitId、draftId、revision、operationId 和正式文件引用。
- 主导演读取后可以签发该单元视觉接件票。
- 其他未交单元继续保留在原票，不重复签发已登记单元。
- 单元退回/重交时沿用同一单元的版本和替代关系，不影响其他已完成单元。

### B. `apps/server/src/production/author-deliveries.ts`

复用现有 manuscript、draftUnits、handoffUnits 校验。

修改：
- 校验每个 unitReturn 对应原票中唯一的 sceneId/unitId。
- 校验 draftId、Revision、范围和文件哈希。
- 只对已提交单元冻结和登记。
- 未提交单元继续保持 pending，不伪造为 ready。
- 不根据单元数量或字段完整自动决定创意是否可采用。

### C. `scripts/production-driver.ts`

- 及时处理 `pendingUnitNotifications`。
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

九项不同时开发。按依赖分阶段推进；每一阶段完成后，基于当时最新 main 重新核对后续文件和调用链。

## 阶段 A：先补观测证据，确认真实运行路径

涉及：
- `apps/server/src/mcp/coordination-tools.ts`
- `apps/server/src/production/coordination.ts`
- `scripts/production-driver.ts`
- `apps/server/src/production/host-dispatch.ts`
- 第一、第二、第四场的原始观察、反查、冻结稿和试演证据

任务：
1. 复用现有 `queueWaitMs`/`executionMs`，确认 MCP stderr 的实际持久化责任方、覆盖范围和交付导出链，按 5.2 D、E 记录缺失。
2. 增加 MCP 内部阶段计时和 callId 关联。
3. 记录真实派工入口、agentId、assignmentId、scope、blockingTicket 和延迟原因，查清插件是否始终经过当前 driver。
4. 对照 unitReturns、completion、reply、reconcile，确定作者工作与程序对账的真实状态变化。
5. 对第一、第二、第四场逐项追踪漏项发生位置；不先改 Skill。

交付：一份可核验的慢调用分解、实际派工路径和创意漏项根因表。

## 阶段 B：统一作者工作状态，修正分批交件接续

涉及：
- `apps/server/src/production/coordination.ts`
- `scripts/production-driver.ts`
- 必要时 `apps/server/src/production/host-dispatch.ts`

任务：
1. 实现唯一的 `deriveAuthorWorkState(ticket)` 派生逻辑。
2. 问题 2 的 busy/deferredDispatches 消费该结果。
3. 问题 3 的 outstanding、pendingReconciliations、pendingUnitNotifications 使用同一派生逻辑。
4. 问题 9 复用现有 unitReturns 和通知机制，让已完成单元及时交下游。
5. 不新增重复持久化状态字段，不改变正式交件质量要求。

## 阶段 C：修复 Revision 安全接续

涉及：
- `apps/server/src/production/coordination.ts`
- `packages/edit-application/src/production-coordination.ts`
- `apps/server/src/production/author-deliveries.ts`
- `tests/production-source-dispatch.test.ts`

任务：补齐无旧 draft 的正式创意委托安全接续；保留旧稿依赖检查、素材看料版本检查和冲突保护。

## 阶段 D：按需读取，再简化协调器队列

涉及：
- `apps/server/src/production/coordination.ts`
- `apps/server/src/mcp/coordination-tools.ts`
- 必要时 `apps/server/src/production/host-dispatch.ts`

顺序：
1. 按 command 拆分 project/run/ticket 的懒读取。
2. 验证 next 的权威变化标记；能证明 unchanged 才绕过完整读取。
3. 保证 issue/reconcile 等写操作仍使用最新 Revision。
4. 将全局队列简化为项目级写入队列。
5. 不同项目互不阻塞；同项目写操作串行。
6. 经过审计的安全只读操作可绕过写入队列。
7. 暂不实现票据级锁；无法证明安全的操作继续走保守队列。

## 阶段 E：小规模试运行场景级并行

复用现有 assignment/scope 和 driver。先用两个确实独立的场景验证：
- 不同作者能并行接单。
- 同作者未完成工作仍受单票限制。
- 作者已交完、仅待对账时能释放。
- 单元通知及时到达视觉作者。
- 跨场依赖仍由主导演控制。

验证稳定后再扩大到五场，不自动把所有场景拆成一场一个作者。

## 阶段 F：按证据修正创意 Skill

只有阶段 A 已经定位到具体方法缺口，才进入本阶段。

交付必须包含：
- 漏项发生位置和原始证据。
- 已有 Skill 为什么没有解决该问题。
- 唯一需要修改的 Skill/reference 文件及具体位置。
- 可直接替换或新增的完整技能文案。
- 用本轮漏项和新样片验证修改是否有效。

若根因不是 Skill 缺口，则不修改 Skill，转而修正实际失效的加载、派工或执行环节。

# 十一、测试与验收总表

| 编号 | 测试场景 | 预期结果 |
|---|---|---|
| A1 | 不同场景、同专业、不同作者 | 使用现有 assignment/scope 并行投递 |
| A2 | 同场景重叠范围、不同 assignment | 按现有归属冲突规则拒绝或要求主导演拆分 |
| B1 | 同作者仍有未交返修 | 新票暂缓，并指出 blockingTicket/未交范围 |
| B2 | 作者已交完，只有 reconcile 待办 | 作者释放，票据仍保留待对账 |
| C1 | 批次 2/3 单元已交 | 作者仍占用，明确剩余单元 |
| C2 | 批次 3/3 单元已交、未对账 | 作者不占用，票据继续待对账 |
| C3 | 同一 unitReturn 重放 | 幂等，不重复登记 |
| D1 | Revision 变化仅在其他场景，输入依赖一致 | 新稿安全接续 |
| D2 | 本场边界/旁白/画布/素材发生依赖变化 | 不自动接续，交主导演处理 |
| D3 | 历史或旧版读取失败 | unknown，不放行 |
| E1 | 慢工具调用 | 能定位内部阶段，并有同口径前后对比 |
| F1 | 项目 A 慢写、项目 B 独立操作 | 不因应用层全局队列互相阻塞 |
| F2 | 同项目两个状态写操作 | 按项目级写入队列串行 |
| F3 | 经审计的安全只读操作 | 可绕过写入队列；无法证明安全则保守排队 |
| G1 | next cursor 未变化且权威变化标记未变化 | 不读取完整项目和 Run（仅在可证明安全时） |
| G2 | cursor 未变化但 Job/Run/票据事件变化 | 不错误返回 unchanged，读取必要状态 |
| H1 | 第一/二/四场的已知漏项 | 能追踪到观察、A/B、C/D、试演或视觉实现的具体环节 |
| H2 | 程序字段齐全但创意演出仍有漏项 | 程序不得自动判定通过，由创意/视觉作者判断 |
| I1 | 一个场景先交件 | 该场可先进入视觉独立接件 |
| I2 | 其他场仍未完成 | 不阻断已就绪场，除非主导演确认存在跨场依赖 |


## 11.1 固定回归数据集：R154 两批材料

本轮已有材料足够建立第一版回归集，不需要再制造一套 R154 假数据。所有程序测试都在临时项目副本中执行；原始 R154 项目、Revision 快照和视频一律只读。

项目：`project_ca896b5df8a857b5ff367f17559b2421`。

ProductionRun：`production_run_9ad006ca4b90b10a8153d7e3181d150a`。

| 数据 | 固定路径 | 实际内容与用途 |
|---|---|---|
| 第一批派工原始数据 | `deliveries/20261206-0.1.154-纯解说耗时分析/原始证据/派工/production-run.json`、`全部原始票据.jsonl`、`派工及回件事件.jsonl` | 69 条票据、283 条事件；用于作者占用、部分回件、派工顺序、Revision 和慢调用回放 |
| 创意稿与观察证据 | `deliveries/20261206-0.1.154-纯解说耗时分析/原始证据/创意稿/`、`帧页/first/`、`帧页/reverse/`、`帧页/索引.json` | 五场冻结稿、首遍与反查观察、对象/关系映射；用于创意首稿和独立查漏回归 |
| 第二批视频 | `deliveries/20261207-R154-回归测试第二批/视频/`、`清单.json` | 第一、第二、第四场各一段原片和最早冻结稿试演；六个视频均通过解码与帧数检查，清单记录源时钟、时长、帧率和 SHA-256 |
| Revision | `deliveries/20261207-R154-回归测试第二批/Revision/R64.json`、`R67.json`、`R68.json`、`R64-R68变更历史.json` | 用于无冲突接续、真实冲突和历史缺失三类测试 |
| 视觉作者原始会话 | `deliveries/20261207-R154-回归测试第二批/日志/视觉作者.jsonl` | 28,221,847 字节，源文件与副本 SHA-256 一致；按 ticket/operationId 抽取片段，不把整份 28 MB 日志塞入模型上下文 |

固定视频映射：

- 第一场：原片 `130-c01`，源时钟 0–10.5 秒；试演 13.791667 秒；冻结稿 `unit_draft_dbe23680-cbe0-47b4-a3fd-aa173419942a`。
- 第二场：原片 `125-c01`，源时钟 6.6–10.8 秒；试演 15.333333 秒；冻结稿 `unit_draft_420cfbf3-f380-41b4-bfc6-e6a2b4d29a6b`。
- 第四场：原片 `122-c01`，源时钟 10.4–17.2 秒；试演 12.5 秒；冻结稿 `unit_draft_e4fa1f4c-cd08-45de-9828-c4bbe99a1ae5`。

使用注意：原片片段按源时钟范围重新编码，片段 0 秒对应原片记录的起点，不能拿片段文件 SHA 与完整源视频 SHA 直接比较；应以 `清单.json` 中的源视频指纹、片段指纹和时间映射为准。第一场原片及三个试演没有音轨，第二、第四场原片片段有音轨；本批只支持视觉回归，不构成配音/音频回归样本。

R154 是未完成任务的中途证据，不含最终全片 MP4。它可以验证单次工具调用、派工/回件、首稿和视觉接件，不能作为最终全片完成耗时或最终成片质量的唯一基线。

## 11.2 程序回归：A–G、I

### A1/A2：同专业并行与范围冲突

**数据：**从 `production-run.json` 复制现有 assignment 和场景范围，使用第一场 `scene_afafaaf6-07fe-4f4c-8b3f-dfac0c66f562`、第二场 `scene_e90096e0-404b-4aab-a6c0-40287c920480` 作为两个独立单元。

- A1：在临时 Run 中创建两个不同 agentId、相同 responsibility、互不重叠的场景 scope；通过 barrier 同时发起派工。通过条件：两张票都能进入各自作者，不等待另一张票完成；每个正式单元只有一个有效 owner。
- A2：保持其他条件不变，让两个 assignment 覆盖同一 sceneId 或重叠帧段。通过条件：按现有归属冲突规则拒绝，或要求主导演明确拆分；不得静默双重派工。

现有 `tests/production-assignment-ownership.test.ts` 已覆盖部分接替后的范围归属，不重复写同义单测；在 `tests/production-source-dispatch.test.ts` 补一条真实出票/并发派工集成测试，验证 assignment 结果确实进入 driver。

### B1/B2、C1–C3：作者占用、部分回件与幂等

**真实票据：**

- `56d7d1eb-bcf0-4871-ab84-e09d8cb022ed`：创意作者的第二场返修票，预期单元为 `ai_control_scene_2`，有两条 unitReturn，但整票 `reply=false`，且登记出现时间映射冲突错误。
- `08c46412-c06e-4fba-af7d-f07715b1ea75`：同一创意作者后续收到的复核票，预期单元为第三、第五场，已有 2/2 unitReturns，但 `reply=false`，事件中没有该票的 reconcile 完成记录。
- `7edc928c-2c52-47c3-b4c2-6565ca842638`：视觉作者批次票，预期 3 个 handoffUnits，实际有 3 条 unitReturns，`reply=false`。
- `e3b5c398-6b34-4047-80bf-dca362493c4b`：创意作者五场批次票，预期 5 个 draftUnits，票内只有 4 条 unitReturns，整票 `reply=true`；第一场另有独立票 `99724dd3-e291-4467-bd68-7650e3a33fde`。该样本用于检查部分批次和跨票拆分是否有明确替代关系，不能仅凭 `reply=true` 推断五个单元都在本票完成。

执行：

- B1：回放 `56d7...` 的未完成状态，再尝试给同一作者派发 `08c464...`。通过条件：`56d7...` 仍有明确未完成作者工作/失败交件时，新票暂缓，并返回 blockingTicket 和未完成单元；不能因已有 unitReturns 就释放作者。
- B2：单独复制 `08c464...`，保留两个 handoffUnits 和两条 unitReturns，令正式 reconcile 尚未完成。通过条件：作者工作状态为 released，票据仍在 pendingReconciliations；不能因为程序对账未完成而继续占用作者。
- C1：复制 `7edc...`，保留三个 handoffUnits，只保留其中两条 unitReturns。通过条件：作者仍为 active，明确指出缺失的 unitId。
- C2：使用 `08c464...` 的 2/2 unitReturns、`reply=false` 状态。通过条件：作者释放，程序仍可继续对账和通知；不要求先等待整票 reply。
- C3：取 `08c464...` 中 operationId `creative-review-third-same-draft-r64`，用相同 payload 重放两次。通过条件：只产生一条有效 unitReturn 和一条对应通知；相同 operationId 携带不同 payload 时返回冲突，不覆盖原回件。

以上真实票据都先复制到临时 fixture。对于 `e3b5...`，若原票没有明确的单元替代/拆分关系，缺失单元必须继续表现为 active 或 unknown，不能由程序猜测另一张票已经替代它。

### D1–D3：Revision 安全接续

- D1 真实样本：使用 `R64-R68变更历史.json`、R64/R67/R68 快照，以及导演票 `5fab78ee-8c5b-4286-be0c-2682bdb608a1` 和 `db683712-a7ae-4642-8ed2-5fb010da98bc`。两张票都针对第二场 `scene_e90096e0-404b-4aab-a6c0-40287c920480` / `ai_control_scene_2`；本场引用素材为 `asset_f5db4f7c-fc4e-4168-b087-ef6f37752b04` 和 `asset_1eae7616-e609-46b4-8c57-a026549e8585`。R65–R67 只变更素材 `asset_a520f0bd-1f2b-40e9-8e7d-feb30261ac63`，R68 变更 `motion_work_69191b9ad27f0a85dc8649fee224036e45e7e91119b04d23c9d95e995b4d9a19`；这些都不在第二场 scope/素材依赖中。当前日志却在 R67、R68 拒绝原票续办，并报告历史中没有相交改动。通过条件：程序核实本票依赖一致且无相交变化后，允许沿原票安全接续，不要求主导演重复签票。
- D2：从 D1 临时副本出发，只改变本场一个输入，例如上述第二场素材的 sourceHash、场景边界或旁白身份。通过条件：返回 conflict，指出变化对象和依赖字段，不自动放行。
- D3：从 D1 临时副本删除必要的旧 Revision 历史，或令旧快照读取失败。通过条件：返回 unknown 并保守阻断，不能把缺少历史当成无冲突。

扩展现有 `tests/production-source-dispatch.test.ts` 的 Revision 用例，保留已有 `unitDraftMatchesSnapshot()` 和素材/旁白/画布依赖校验，不另造第二套版本比较逻辑。

### E1：慢 MCP 调用

**真实基线：**`派工及回件事件.jsonl` 有 283 条事件，其中 218 次 `coordinate_production` 调用；动作分布为 sent 67、issue 47、reconcile 27、notify 35、reject_order 8、progress_sent 34。

可直接回放的慢调用：

- `reconcile`，ticket `78d6be57-8c4f-403b-be5e-191b840b8d07`，外层调用 66,480 ms，外层调用 ID `exec-762853c2-279d-47c6-b152-c13d30daf8a4`。
- `sent`，ticket `3f6a1331-a13e-432a-9e37-c75564900dc5`，外层调用 45,788 ms，外层调用 ID `exec-deea0659-6063-48bb-8ff8-38c314cd4755`。
- `reject_order`，外层调用 23,992 ms，外层调用 ID `exec-d9ed328f-ba99-4321-82c6-c683e07360a2`。
- `sent`，ticket `ccb5dcdd-e04c-441e-8025-7cccb7f9ee66`，外层调用 22,444 ms，外层调用 ID `exec-7da32e1d-32cf-464c-9181-658c6f6d6978`。

这些是事件日志中的外层 MCP 调用时长，不是服务端内部执行时间。回归时重放相同 command 和 fixture，复用现有 `queueWaitMs`、`executionMs`，补齐外层调用与现有内部 callId 的关联，以及 5.2 节要求的内部 phase 计时。通过条件：每次慢调用能关联到队列等待、实际执行和内部阶段；错误路径也有结束记录；阶段合计与 executionMs 可对账，无法归类的时间明确保留，不能把外层时长直接归因于某个阶段。

**部署采集验收：**在隔离项目和队列中，经正式插件启动器调用成功、业务失败及涉及 Job 的代表性路径；从落盘日志和导出的交付目录分别读回，核对外层标识与内部 `callId`、阶段、状态及 Job 关联。再核验重启、轮转、异常中断和两个项目并行；检查 JSONL 单条完整性、来源及相对路径、时间覆盖、条数、校验值，并构造缺失/零命中样本验证不会误报完整。若实际宿主不提供外层标识，必须在结果中记录限制和可验证的替代关联，不能宣称外层逐调用关联已通过。

性能比较按同一 command、同一 fixture、同一运行环境统计 p50/p95、调用次数和读取次数；不能只比较平均值，也不能把这四次历史慢调用直接当成新版本的性能承诺。

### F1–F3：项目级写队列

R154 只有一个 projectId，不能验证跨项目隔离。必须用两个临时项目构造确定性测试，并在 `tests/production-coordination-queue.test.ts` 覆盖当前 `apps/server/src/mcp/coordination-tools.ts` 的 `productionQueue`：

- F1：项目 A 的写操作在测试 barrier 上暂停，项目 B 发起独立写操作。通过条件：B 能进入自己的业务处理，不等待 A 释放 barrier。
- F2：同一项目同时发起两个写操作。通过条件：最大并发写入数为 1，执行顺序稳定。
- F3：只允许经过调用链审计、明确不会写共享状态的只读 command 绕过写队列；未审计 command 仍排队。另验证 A 操作失败后，A 的后续操作和 B 的操作都能继续。

测试通过 barrier 和调用计数验证先后关系，不用固定 sleep 作为唯一通过条件。`tests/runtime-operation-lock.test.ts` 测的是工作区/部署互斥锁，不等于本项 MCP `productionQueue`，不能拿它替代。

### G1/G2：按需读取与 unchanged

R154 的 218 次 `coordinate_production` 记录中没有 `next` action，因此不能从这批日志计算 next 的重复读取基线；本项使用临时项目和 mock read counter。

- G1：先读取一次 next 得到 cursor，再用相同 cursor 连续调用。通过条件：权威变化标记未变化时，只读取轻量变化标记，不再无条件读取完整 project、Run 和状态摘要。
- G2：保持客户端 cursor 不变，分别改变 Job 状态、Run 状态和 HostTicket 事件。通过条件：权威标记变化后不返回 unchanged，而是读取必要状态；标记不可读时安全回退完整读取。

扩展 `tests/production-source-dispatch.test.ts` 已有的驱动游标测试，并对 project/run/ticket/job 的读取函数计数；不重复测试已有的游标推进规则。

### I1/I2：单元交件与场景接续

使用真实事件顺序：

- 五场创意批次票 `e3b5c398-6b34-4047-80bf-dca362493c4b` 先发出，范围包含五个单元。
- 第一场另有单元票 `99724dd3-e291-4467-bd68-7650e3a33fde`，只覆盖 `ai_control_scene_1`。
- 第一场两次 unitReturn 分别发生在 08:13:46.623Z、08:15:22.037Z；视觉接件票 `1ba99e7b-e801-4ffa-b5ec-7a13619491fc` 于 08:16:41.832Z 按帧范围 0–331 发给视觉作者。五场批次中其他单元的回件发生在 08:32:34.571Z 及 08:53:50–08:53:56Z，说明第一场确实先于其余场完成视觉接件。

执行：在临时 Run 中先提交第一场 unitReturn，不提交其他四场。通过条件：只生成第一场的 pendingUnitNotification，主导演可立即签发第一场视觉接件；其他四场继续保留在原票，不伪造为 ready，也不阻断第一场。再将第二场设置为返修/登记失败，确认它不会阻断第一场已经满足依赖的视觉工作。最终跨场剪点和整片采用仍由主导演决定。

## 11.3 Skill 与视觉质量回归：H1/H2

这两项不能用程序单测代替。使用第二批原片和试演作为固定视觉输入，创意作者与视觉作者在新的隔离 Run 中重新执行；作者上下文不得直接注入 R154 的旧稿、旧评语和返修答案。独立评审可以使用下面的历史证据作为核对标准。

### H1：首稿是否真正保留参考演出

- 第一场 `130-c01`：核对蓝色进度反馈在同一层级内的多次变化、短暂停留和再次推进。历史观察记录的源时钟重点为 5.233–6.310 秒，读数经历多次递进、短暂保持后再次上升；不能把它压成一个静态标签或只保留最终值。
- 第二场 `125-c01`：核对右侧结果组、左侧 23% 结果、分隔线和右侧实拍是否共同建立并留读。历史视觉复核记录 F683–688 右组仍空，F689 主字/栏目出现，F693 才完整，至 F698 仅剩 6 帧；新稿必须在完整出现后留出可读时间，不能把问题留到后期才发现。
- 第四场 `122-c01`：核对黄色斜楔、深色中带和细垂线是否作为独立视觉对象被记录，并说明它们的共存、遮挡、移动和接管。后续票 `145df048-8846-4f3b-9782-43de11cf6559` 已涉及第四场补件，应用它定位历史漏项，不把后续补件作为新作者的输入。

执行步骤：

1. 创意作者只拿对应原片、当前文案和本轮可用素材，按原速连续观看，独立形成完整参考观察、对象/关系映射、ABCDE 和真实素材试演。
2. 视觉作者独立拿原片、冻结稿和试演，按原速对照关键中途，检查对象身份、共存、接管、遮挡、退出和留读；不能只对比首尾帧或字段数量。
3. 评审者在作者交稿后，才使用上面三组历史漏项作盲核对，记录每个关键对象/关系是否进入首稿、是否在试演中成立、是否要到视觉返修才发现。

通过条件：三场已知关键漏项不再在首轮视觉接件时重复出现；每个关键对象/关系要么由真实素材和试演承担，要么明确提出补材/换参考，不得静默删减。创意/视觉效果由模型作者和独立评审判断，程序不得自动打分。

### H2：结构通过不等于创意通过

使用第二场视觉稿 `unit_draft_fdeb6a7e-4571-4a25-b2e7-2952fecf0d71` 及其视觉复核 `unit_review_e1a73613-b5fd-4292-89e5-71207c56ba94`。复核记录明确指出右侧结果组到 F693 才完整、至 F698 仅留六帧；即使对象和关系字段齐全，也不能据此自动判定视觉通过。第一版试演仍使用 H1 的 `unit_draft_420cfbf3-f380-41b4-bfc6-e6a2b4d29a6b`。

通过条件：合同测试只验证字段、身份、引用、范围和素材映射；不得因为 reverseAudit、element/relation 数量或字段齐全就自动标记创意 ready、视觉通过或允许采用。视觉质量结论必须由创意/视觉作者给出，主导演决定采用、退回或补材。

## 11.4 执行顺序与命令

按下面顺序执行，先确定性程序测试，再做模型质量测试，最后才部署插件试跑：

1. 在修改前运行现有测试，记录基线；将 R154 两批材料复制到临时测试目录，不写入原项目。
2. 先运行 A–D、I 的派工/状态/Revision/单元回件测试；再运行 F、G 的队列和读取计数测试。
3. 运行 E 的慢调用回放，确认 callId、queueWaitMs、executionMs 和内部阶段计时能对账。
4. 运行 H 的三场模型回归；固定模型版本、Skill 文件版本和输入素材，记录每场首稿、试演、独立核验和返修轮次。
5. 程序测试和模型回归都通过后，部署候选插件做三场小规模试跑；先验证日志与接续，不要求重新跑完整五小时任务或完成全片导出。
6. 最后运行完整测试和插件校验。

建议命令：

```bash
npx tsx --test tests/production-assignment-ownership.test.ts tests/production-source-dispatch.test.ts
npx tsx --test tests/production-manuscript.test.ts tests/reference-observation-reuse.test.ts
npx tsx --test tests/production-coordination-queue.test.ts
npm run typecheck
npm test
npm run plugin:verify
```

其中 `tests/production-coordination-queue.test.ts` 是本方案新增的测试文件；Revision、作者状态、unitReturns、next 读取计数优先扩展现有 `tests/production-source-dispatch.test.ts`，不要重复造测试框架。部署环境具备时，再执行现有 `npm run plugin:e2e` 做插件集成验证。

## 11.5 前后对比口径与测试记录

R154 未完成，不能用 15:00–20:00 作为五小时有效制作时间，也不能用它计算最终全片耗时。前后对比必须按同一输入、同一模型版本、同一插件环境和同一统计口径进行。

程序性能至少记录：每类 command 调用数、queueWaitMs 的 p50/p95、executionMs 的 p50/p95、内部 phase 时长、project/run/ticket/job 读取次数、重复 issue/reconcile 次数、失败/重试次数。外层 MCP duration 单独记录，不与服务端阶段耗时混为一谈。

作者调度至少记录：票据发出到作者开始、作者实际工作、返修等待、正式 reconcile、单元通知和下游接件的时间；没有事件时间戳的阶段标为缺失，不用总墙钟时间反推。

创意/视觉至少记录：每场首稿是否覆盖历史关键对象/关系、首轮视觉发现的关键漏项数、返修轮次、从首稿到视觉接件的时间，以及最终由谁作出效果判断。不能用字段通过率替代质量通过率。

每次回归结果写入本轮交付目录的 `回归测试结果.md`，至少包含：

- 代码 commit、插件版本、模型版本、Skill 文件版本/哈希。
- 测试编号、真实/合成 fixture 来源、ticket/unit/draft ID、视频/素材 SHA-256。
- 执行命令或模型输入、开始/结束时间、关键计时和读取次数。
- 预期结果、实际结果、通过/失败、失败日志与对应证据路径。
- 创意/视觉测试的原片时间段、目标帧段、对象/关系漏项和独立评审结论。

本轮现有资料足够开始第一轮回归；真正缺少的不是更多 R154 原始文件，而是优化完成后按上述口径产生的新版本测试结果和服务端阶段日志。
# 十二、明确不做的事情

1. 不重建 ProductionRun、Revision、assignment、HostDispatchLog 或 Job 系统。
2. 不重建全局任务队列，不引入 Redis 或消息总线。
3. 不直接取消同作者单票限制；先使用统一派生状态修正作者占用。
4. 不同时持久化 `authorWorkStatus`、`authorWorkPendingUnits` 等重复状态字段。
5. 不放宽 Revision 保护；只补无冲突且输入依赖一致时的安全接续。
6. 不重建 Skill 分层加载；现有 stage-loading.md 和各技能 references 已有按需加载结构。
7. 不大规模删除 references，不以精简上下文为由移除创意方法和案例。
8. 不增加第三次创意自检，不重复建设 reverseAudit。
9. 不预先向创意 Skill 追加重复的流程要求；先追踪漏项根因，再决定是否修改。
10. 不减少原片观察、实料试演、视觉独立核验和最终审片。
11. 不让程序判断创意完整性、视觉效果、节奏、素材吸引力或迁移质量。
12. 不以字段齐全、观察条数、元素数量、自动评分或模型输出 ready 替代专业作者判断。
13. 不把案例中的五场、场景 ID 或本轮 Revision 写死在程序逻辑；案例仅作为回归测试材料。
14. 不在没有阶段计时证据前重写 inspect_asset、render_unit_proof、reconcile 等业务流程。
15. 不在第一版并发实现中增加票据级锁；先使用项目级写入队列和经过审计的安全只读旁路。
16. 不把不同项目应用层并行误认为共享 SQLite 可以同时无限并发写入；存储层仍遵守事务和锁约束。

# 十三、完成标准

只有同时满足以下条件，才算本方案完成：

- 多场独立任务能够使用现有 assignment/scope 真实并行。
- 同作者占用由唯一派生函数计算，只反映仍需本人执行的工作。
- 作者工作完成与正式对账状态分开；待对账票据不会错误占用作者。
- 部分单元交件可及时接续，且不丢失未交单元。
- 无相交改动且输入依赖一致的新稿可安全接续；无法比较时仍保护性阻断。
- 慢调用能拆分到服务端阶段，并根据证据完成针对性优化。
- 不同项目不被应用层全局写队列无谓阻塞；同项目写操作仍串行；安全只读操作在一致性可证明时可并行。
- next unchanged 路径只在权威变化标记可验证时绕过完整读取。
- 创意首稿漏项能够定位到具体环节；只对已证实的方法缺口修改 Skill，不重复强化已有流程。
- 已就绪场景可先接件和制作，跨场依赖仍由主导演管理。
- 源码 Skills 与部署插件 Skills 使用一致规则。
- 所有回归测试通过，插件实际运行日志能验证行为。
- 最终作品仍完成原片迁移、真实素材组织、连续运动、整片编排、独立审片和正式导出。

**最终原则：提速来自减少重复工作、无效等待、重复读取、重复签票和过晚返修；不能通过降低创意研究、视觉执行和作品审查质量来换取速度。**
