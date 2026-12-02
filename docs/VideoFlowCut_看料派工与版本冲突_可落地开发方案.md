# VideoFlowCut 看料派工与版本冲突开发方案

2026-12-02 · 待开发 · 适用于仓库源码 MCP 驱动的完整纯解说制作

## 1. 要解决的实际问题

导演在 R1 签的两张视觉看料票都是空素材单，检查项已填，目的是让视觉作者先领票，随后接收素材作者交来的原件。第一张多填了普通委托的 `body` 和 `expected`，被格式检查退回。第二张已经改对，文案、素材登记等工作也已推进了项目版本。现有派工逻辑按整个项目的版号退单，又在查询版本历史时遇到“未登记协调操作 list_revisions”，导演看到的是查询错误。后来导演在 R20 列出四份素材重新开票，才实际送达视觉作者。**待修的是两处不同的问题：空单或原料未变的单被挡住，以及真正的冲突说不清楚。**

本方案补充[耗时与审片返修优化方案](./VideoFlowCut_耗时与审片返修优化_可落地开发方案.md)中的派工部分。验收目标如下。

| 导演签的工作 | 项目在出票前发生的变化 | 应有结果 |
| --- | --- | --- |
| “先领看料单，等素材共享” | 项目从 R1 往前走了若干版 | 原单送达，初始素材清单为空。新素材按实际共享进展交作者 |
| “看 A 里转身是否完整” | 改了旁白、加了 B，A 仍是同一份可读原件 | 原单送达，记录签发版和核对版。视觉作者亲自看 A |
| 同一张指定 A 的单 | A 被替换、移除、未就绪，或文件打不开 | 指出 A 及具体原因。导演决定看新版、恢复原件、补材或先派其他工作 |
| “按这段旁白和冻结稿试剪第三场” | 票依赖的声音、场面或稿件发生变化 | 走正式试剪原有校验，导演看差异后决定续派 |

## 2. 谁做决定

| 责任人 | 在这条链上负责什么 | 实际交付 |
| --- | --- | --- |
| 主导演，大模型 | 决定何时签给谁、要看什么、检查哪些问题。读作者观察和原件，决定采用哪段、换料、补材、复看或按稿试剪 | `director_order`、续派或采用决定 |
| 视觉作者，大模型 | 亲自观看。判断动作是否完整、主体能否辨认、怎样取景、相邻素材能否接上 | 逐素材的 `materialObservation`，含实际源段、所见和具体缺口 |
| 素材作者、创意作者，大模型 | 素材作者取材并共享原件。导演认为某场有代表性实料时，独立创意作者可先做参考研究；场面作用、实料和项目帧段确定后另签正式照排 | 带素材编号及源区间的进展、创意研究或正式稿 |
| 协调程序及制作宿主 | 校验票型、版本、身份、文件可读性和授权范围，按导演签票投递，记录实际收件人，转交原件、技术事实和观察 | 票号、两个版号、素材路径及指纹、送达记录或具体错误 |

`checks:["readability","source_action"]` 表示导演请视觉作者判断的两个问题。程序可以报告“文件可读、登记为视频”，只有视觉作者看过才能写“人物转身后半段出画”。“可读”“已送达”“有四份素材”均不能触发程序自动采用、重剪、选创意参考或自动启动创意作者。沿用项目既有的导演签票和作者分工。

## 3. 确定哪些票可以跨版

先走现有票型校验。跨版放行只用于 `responsibility:"visual_design"`、`visualTask.kind:"inspect_material"`、检查项非空、显式填写 `assetIds` 的纯源素材看料票。不得混入 `body`、`expected`、正式交接、审片或交付文件字段。继续支持原分派、共同收件人及同批票序号。

| 输入或范围 | 版本处理 |
| --- | --- |
| `scope.kind:"project"` 的看料票 | 本项目是作者的工作范围。实际要核的对象仅取 `visualTask.assetIds`。其中 `[]` 是合法的待料委托 |
| `scope.kind:"objects"`，每个范围对象都是本票点名的素材 ID | 按同一算法核对全部点名素材，再走既有范围和负责人检查 |
| 范围引用了场面、叙事节拍或成片帧段 | 保留现有版本检查。这类票还指定了叙事或时间线位置，仅凭源文件相同无法确认位置有效。对源片内动作的观察使用源毫秒 |
| 创意研究、正式照排、视觉试剪、编排、工程写入、阶段与最终审片 | 分别走现有合同。阶段审片可看指定旧版；正式交接已有冻结稿、相邻场面、声音、画布等核对；工程写入继续使用现有 `baseRevision` |

相邻实料检查由导演列出要比较的来源，或由素材作者按原票共享。程序不从全项目自动挑出“相邻镜头”。`inputRefs` 可继续作原件引用；看料票当前的专用 `read` 仅投递列入 `inputs.assets` 的素材和共享进展，外部示例路径不构成本票可报观察的素材 ID。

## 4. 程序改动

### 4.1 先修真正冲突的回执

1. 在 [apps/server/src/mcp.ts](../apps/server/src/mcp.ts) 的 `server.registerTool("list_revisions", …)` 处保存返回的工具句柄 `production_list_revisions`，在同文件 `productionTools` 增加 `list_revisions: production_list_revisions`。沿用同一输入 Schema、只读标记及 handler。调用参数为 `{project_id}`，返回数组的每项已有 `id、number、summary、createdAt、impact`。[SQLite 的 listRevisions](../packages/edit-application/src/persistence/sqlite-project-repository.ts) 已经只选历史摘要和影响字段。
2. 在 [scripts/production-coordination.ts](../scripts/production-coordination.ts) 的 `step → issue → data.inputRevision !== revision.number` 分支，先确定退单主因，包括来源票及交件序号、签发版、核对版和委托范围。再补充 `(签发版, 核对版]` 内登记的相交改动。沿用 `impact.changed/moved/stale`、`dirtyRanges` 和 [assignmentScopesOverlap](../packages/edit-application/src/production-coordination.ts)，列出具体对象或半开帧段。空结果写“版本记录中未找到与该范围相交的改动”，不据此放行。
3. 单独捕获**补充历史查询**的失败，保留主因并附“改动明细暂不可用”和该查询的错误。快照读取、实际出票和宿主连接错误沿用各自处理路径。示例回执为“导演票 T 的第 2 项签于 R8，出票时为 R12。委托范围是场面 S。R10 记录到相交帧段 [80,104)。请导演核对这一段，再决定是否续派。”文案由票的结构字段和已登记的改动生成。查询失败也应看得见 T、版本、范围和下一步。

删除“补充查询一旦抛错，整条退单原因被覆盖”的行为。直接复用已有工具注册表和 `orderErrors[deliveryIndex]` 字符串回执；不新增 MCP 工具或错误队列。[源码 MCP 进程适配器](../scripts/production-source-mcp.ts) 已能透传工具和回执，此处无需改动。

### 4.2 调整看料出票

开发入口均在 [scripts/production-coordination.ts](../scripts/production-coordination.ts)。用“导演原件校验 → 判断本票的版本依赖 → 准备输入 → 沿原流程出票”替换普通过期分支对所有看料票的一律退回。用一个局部函数收拢现有 `inspect_material` 分支组装素材的代码，删除后面重复的筛选和通用“包含不可读素材”报错。实施顺序如下。

1. **先认原票。** 保留 `step(issue)` 对现任导演原件、`source.ticket + deliveryIndex` 派工键及已出票复用的检查。格式仍逐项在 `issue` 报错。一张格式错误的票不应导致同一批合法的文案、素材票一起丢失。在 [scripts/production-author-deliveries.ts](../scripts/production-author-deliveries.ts) 的 `directorOrderSchema` 为 `inspect_material.assetIds/checks` 加字段说明，写明“显式数组，可空待料”和“至少选一项，由视觉作者实际观察”。在 `step(issue)` 的看料合同检查处按实际违规字段提示。例如第一张 R1 票应得到“看料票请删除 body、expected；已填的 assetIds 和 checks 可保留”。缺检查项时单独提示可选项。
2. **固定本次读取的版本。** 用现有 `read_project({project_id})` 取得最新快照，记其版本为 `checkedRevision`。同版复用这一份快照。跨版时拒绝超前版号，使用 `read_project({project_id,revision:inputRevision})` 读同项目签发快照。历史版本不存在要明确报错，空单也要通过版本存在性校验。后续比较引用这两份确定的快照。
3. **空单直接准备空输入。** 合法的 `assetIds:[]` 生成 `assets:[]`，照常登记派工。即便新版已新增素材，也不把它们塞进单子。同批需要向视觉共享时，在**素材作者的票**填 `shareWithOrderIndexes` 指向视觉票的下标；已有视觉分派则用 `shareWithAssignmentIds`。已在办的票通过 `progress → progressDispatches → progress_sent` 收到具体原件后再看片。
4. **具名素材逐一比对。** 在签发快照和核对快照按相同 `assetId` 查找。跨版时两侧均须为 `ready`、同一种可看类型（`image/video/actor_video`），且两侧非空的 `Asset.sourceHash` 一致。用核对快照的 `project.rootPath + managedPath` 打开受管普通文件，交付当前实际路径及对应元数据。旧版没有该 ID、新版已移除、指纹不同、不是可看类型、尚未就绪及打不开文件，要分别点明是哪份素材。即使另一份 ID 的内容相同，也由导演决定是否替换。名称、标签、路径或其他素材的变化本身不构成内容冲突。
5. **核对内容身份的成本有明确上限范围。** 跨版具名票只对点名且去重后的文件用现有的[流式 sha256File](../apps/server/src/media-hash.ts) 核对实际字节，防止受管路径被换成别的内容。每个路径每次首次出票最多读一遍，整张票按导演列出的顺序交付。所有文件通过后才成票，其中一份失败就返回涉及的 ID，不自行删掉失败项。缺少历史 `sourceHash` 时无法证明原件相同，告诉导演查当前原件后按现版签发；当前文件的哈希无法补作历史证据。同版仍按现行看料合同检查类型、就绪和可读性，可接收没有历史指纹的素材。复用[正式交接已有的身份比较方式](../packages/edit-application/src/production-unit-handoff.ts)，不把其冻结稿、帧位、参考审批规则搬入看料。
6. **写派工前短事务确认。** `HostDispatchLog` 写模式在构造时就执行 `BEGIN IMMEDIATE`。在 `advanceProduction` 的 `issue` 入口先用现有只读日志按来源票和序号定位导演原件及已出票记录。只为首次跨版具名票在写锁外准备实际核过的 `assetId/kind/sourceHash/path`，作为调用内参数交给 `step`。写事务内按原流程认导演、按原派工键查重并核对当前分派。若另一宿主已经出票，返回同一票。比较准备结果与最新快照时，只改了其他对象即可成票；目标被替换或消失就报具体冲突。如果原件仅挪了路径，或准备后票从同版变成了跨版，先退出事务，在锁外按新事实补核一次。仍持续变化就返回素材 ID 和两个版号让导演复核。把最终实际核过的快照版号作为 `checkedRevision`。业务签发只有原来的 `log.issue` 一个写入点。空单、同版票、等待作者、状态轮询及重复领票均无整文件哈希开销。
7. **保留两种版本的含义。** `hostOrder.revision`、`envelope.inputRevision` 和 `confirmed_host_assignment.assignment.input_revision` 仍取导演原签的 `data.inputRevision`。在既有 `hostOrder.context.inputs` 增加 `checkedRevision`，具名项带已有 `id/path/metadata` 及可取得的 `sourceHash`。原票 `read` 已专门返回 `revision` 和 `inputs`；导演可从 `notify.context.sourceTicket` 读回这两个版号。历史票据按已有字段如实展示。无需改 SQLite 表、改旧票、生成项目 Revision 或重建作者分派。

例如，`read` 返回 `revision: 8`、`inputs.checkedRevision: 12`、`inputs.assets: [A]`，含义是“导演在 R8 点名 A，出票时按 R12 的原件核过”。作者后来收到 R15 的素材 B，要按 B 的共享进展版本回复。R12 只证明当时核过的输入，无法代表作者看过作品。

### 4.3 从送达到回件的调用链

| 环节 | 复用的入口 | 本次处理及边界 |
| --- | --- | --- |
| 导演签发 | `post_production_author_return` → `deliveries[].director_order` | 导演写票并选收件人，程序按原件逐票 `issue` |
| 出票与实际投递 | [production-driver.ts](../scripts/production-driver.ts) 的 `driveProduction` → `issue` → [HostDispatchLog.issue](../scripts/production-host-dispatch.ts) → 宿主 `spawn_agent/followup_task` → `sent` | 保留 `digest([source.ticket, deliveryIndex])`、同作者占用检查、首派/续派和实际收件人登记。成功出票尚不等于已投递 |
| 共享与观察 | `coordinate_production(read/progress/progress_sent)` → `post_production_author_return` → `freezeAuthorReturn` | 素材进展按自己的 `revision` 查 `assetId` 是否就绪。看料回件只认票列素材及已实际送给本人的共享素材。`items` 和 `needs` 至少有一项内容。保留观察原话，拒收借看料票提交的工程写入 |
| 失败与续办 | `issue` 错误 → `reject_order` → `source.orderErrors` → `next.directorResults` → `resume_director` | 格式错指出要删/补的字段；真冲突指出版本、素材或场面；文件故障指出文件。原导演决定后，另签或续原作者。宿主连接中断走原重连及幂等流程 |
| 正式制作 | 原视觉分派 → `expectedHandoff:"submit_comparison"`、`draftId`、精确 `frames` → `currentTrialAction` | 冻结正文、素材、时间线和权限沿原合同处理。看料观察只供导演和作者采用，不能登记为已试剪或已接件 |

同批共享举例：素材委托在 `deliveries[0]`、视觉委托在 `deliveries[1]` 时，给第 0 项设 `shareWithOrderIndexes:[1]`。如果视觉票已退单，后来导演另签了新票，原批次下标仍指向原委托。此时把已到的素材 ID 直接列入新视觉票；后续素材委托通过实际视觉分派共享。已记入 `orderErrors` 的旧项保留退单记录，文件恢复后由导演用新委托续办。已有有效票因宿主断线而尚未确认送达，则恢复原票办理。

## 5. 技能维护源与可直接使用的目标文案

只调整下面三个维护源。两份 `SKILL.md` 的现有 YAML `name/description` 继续描述其现有职责，修改的是模型执行时读到的正文。每处引用块都是拟写入文件的完整替换段或新增段。派单 JSON 只在操作参考维护一份。

### 5.1 主导演怎样签票和处理退单

文件为 [.agents/skills/production-coordinator/SKILL.md](../.agents/skills/production-coordinator/SKILL.md)。在“签发首轮委托”中“文案与取材可并行”一段后新增下段，其余创意首派、分批交件和正式试剪段沿用原文。

> 签视觉看料票时，先决定这轮要看哪些源素材、要视觉作者核看什么。首批原件还在取材时，可先签待料票，并在素材作者的委托上把视觉作者列为共享收件人。有原件时点名素材编号。程序回传签发版本、核对版本和原件信息。只有目标原件变化、无法读取或本轮工作改变时，才需重新核对本票。请视觉作者亲自判断动作、取景和可辨细节。看过原件及作者回件后，由你决定采用、补材、换料或续派。要按旁白试剪时，另签引用冻结稿和具体帧段的票。

### 5.2 导演、作者和宿主使用的准确合同

文件为 [.agents/skills/production-coordinator/references/source-dispatch.md](../.agents/skills/production-coordinator/references/source-dispatch.md)。在“导演和作者怎样交件”下，将从“主导演在自己的票用”到“迟加入的创意作者……”的混合段落，替换为下面三段和两个样例。这样导演照抄普通票时也能看到看料票的特殊写法。

> 主导演在自己的票用 `post_production_author_return` 提交 `deliveries`。专业委托共同填写 `kind:"director_order"` 和 `data` 内的 `responsibility、inputRevision、scope`。普通委托在 `data` 填 `body、expected`。续派用原 `assignmentId`，指定现任作者兼任相容岗位用 `recipientAgentId`，接替用 `replacementReason`。`inputRefs` 填可打开的原件或回执。创意和整片视觉由不同作者承担；迟加入的创意作者从新票的 `inputRefs` 领取已经取得的素材或进展。
>
> 首轮视觉看料用 `visualTask.kind:"inspect_material"`。显式填写 `assetIds`，从 `framing`（取景）、`readability`（可辨性）、`source_action`（源内动作）、`adjacent_material`（相邻实料）中选至少一项。省略 `body、expected、expectedHandoff`。首批素材未到可以填 `assetIds:[]`。同批签发时，素材作者票的 `shareWithOrderIndexes` 填视觉委托在同一 `deliveries` 数组中的下标，从 0 起。已有分派用 `shareWithAssignmentIds`。宿主实际把进展送给视觉作者后登记 `progressSent`。
>
> 视觉作者用 `coordinate_production(read)` 领取本票。票上 `revision` 是导演签发版，`inputs.checkedRevision` 是程序核对这批素材时的版本。初始清单为空时，按原票读取实际送达的共享进展；要回复同一原件，引用其 `progressId` 并用该进展的 `revision`。正式回件交 `materialObservation:{items,needs}`。每条观察写实际看的素材 ID、所见，视频可附源毫秒区间，取景小样可附 `viewPath`。只取得具体缺口时可交空 `items` 和具体 `needs`。试剪、编排和工程写入另签对应票。

以下两例均是可放入 `deliveries` 的**单个元素**。版号、素材 ID 和同批下标取本次真实值。

```json
{
  "kind": "director_order",
  "data": {
    "responsibility": "visual_design",
    "inputRevision": 1,
    "scope": { "kind": "project" },
    "visualTask": { "kind": "inspect_material", "assetIds": [], "checks": ["framing", "source_action"] }
  }
}
```

```json
{
  "kind": "director_order",
  "data": {
    "responsibility": "visual_design",
    "inputRevision": 8,
    "scope": { "kind": "project" },
    "visualTask": { "kind": "inspect_material", "assetIds": ["asset_A"], "checks": ["source_action"] }
  }
}
```

同文件“票据与版本要求”中，将“所有观察记录和对照必须关联当前冻结稿……”一句替换为下面的区分，避免把正式稿要求套在首轮观察上。

> 源素材看料记录关联本票指定的原件或实际收到的共享进展。按稿试剪、原创意复核和正式接件记录须关联同一冻结稿、该稿范围内的观察及同版动态对照。稿件更新时由导演续派原作者，回件注明新的稿号和对应版本。

### 5.3 视觉作者怎样看、怎样交

文件为 [.agents/skills/visual-treatment-planning/SKILL.md](../.agents/skills/visual-treatment-planning/SKILL.md)。在“先进入本次工作”下，替换以“先读本票的办理事项”开头的第一段。其后“正式试剪票给出稿号……”继续作为独立入口。

> 先读本票的办理事项。领到看料票，打开票列素材和实际送给你的共享原件，按检查项亲自看片。指出具体哪段动作完整、哪个细节难以辨认、可以怎样取景；需要时附源时间和取景小样。首批素材未到就等原票共享。有明确补材缺口可先回传，注明已经看到和仍待看到的部分。文件打不开时指出素材编号和打不开的位置。用本票交素材观察和补材需求。若需要按旁白排镜、跨句切换或扩展整片，向导演说明所需的单元和稿件，领取正式试剪票后再做。

现有 [production-director](../.agents/skills/production-director/SKILL.md) 已说明创意研究何时开始、正式照排需要哪些输入；[creative-sequence-design](../.agents/skills/creative-sequence-design/SKILL.md) 已负责参考选择。直接沿用。开发完成后运行 `npm run plugin:sync-skills`，由既有脚本生成 `plugins/videoflowcut/skills/` 下与上述三处同名、同相对路径的发行文件。逐文件对照源和发行字节；只纳入本方案对应的技能差异。

## 6. 开发顺序与验收

先交付 §4.1 的 MCP 登记和退单回执，再交付 §4.2 的看料判断，最后按 §5 同步文案。测试扩展 [tests/production-source-dispatch.test.ts](../tests/production-source-dispatch.test.ts) 现有的临时工作区、独立 SQLite 和端口 0 的 Runtime 夹具。主路径从导演原件经真实源码 MCP 走到作者读票和回件，不能仅用返回固定版本列表的假工具验证白名单。

| 验收场景 | 必须能读回的结果 |
| --- | --- |
| 复现 R1 空单。导演一批签文案、素材和视觉；出票前写入文案并登记 A | 无 `body/expected` 的空单实际送达，`read.revision` 是 R1，`inputs.checkedRevision` 是出票核对版，初始素材为空。素材作者共享 A 后，宿主登记实际送达，视觉可按该条进展的版本回 A；未在原票或已送达进展出现的素材被拒。重复 `issue`、宿主恢复仍是同一票 |
| 点名 A 后只加 B 或改旁白 | 正常交付 A，不混入 B。同一 ID、内容相同但受管路径更新时交新路径。下一轮重读原票仍见首次核对版 |
| 点名 A 后替换、移除、未就绪、缺旧指纹、文件消失或实际字节被换 | 用表驱动覆盖失败原因。返回 A、签发版、核对版及可执行的下一步；无半张成功票。等待文件读取期间，另一连接仍可登记已送达的其他作者。空单用不存在或超前版本也应失败 |
| 格式与权限边界 | 空单若多填 `body/expected` 仍得到字段级提示。同批合法的票继续投递。看料回件混入工程动作仍被拒。指定了成片帧段的旧版票仍走原校验 |
| 正式试剪的依赖确实变了 | 用现有冻结稿和试剪票夹具替换已绑定的旁白 `speechAsset` 或移动本场边界。分别命中既有的声音或场面检查，原票不得因新增看料规则而通过。保留已有的同版单元交接和固定版本审片回归 |
| 诊断主链和次要故障 | 用普通过期委托及相交对象或帧段，经真实 `coordinate_production(issue)` 触发历史工具。导演的续办结果含旧版、新版和实际改动，未登记工具错误消失。另用现有可注入的 `Call` 仅令历史查询失败，主因、范围和两个版号仍在 |

开发验收命令（在仓库根目录执行）：

```powershell
npm run typecheck
node --import tsx --test tests/production-source-dispatch.test.ts tests/production-progress.test.ts
npm run plugin:sync-skills
node --import tsx --test tests/director-material-skills.test.ts tests/skills-v5-integration.test.ts
```

交付时保存隔离测试中一张空单、一张成功跨版具名单和一张真实退单的读回结果。成本集中在跨版时的一次历史快照读取，以及具名素材首次派单的流式文件读取；按点名文件的字节数计，空单不读媒体。正式制作项目、既有派票与作者会话无需迁移。本方案交付物是开发设计，以上程序行为和命令结果在实施时验收。
