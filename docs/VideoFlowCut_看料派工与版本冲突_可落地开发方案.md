# VideoFlowCut 看料派工与版本冲突开发方案

2026-12-02 · 原始问题分析及设计留档。实施与验收见[统一开发方案](./VideoFlowCut_看料派工与创意首稿_统一开发方案.md)。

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
| `scope.kind:"objects"`，范围中的对象在签发快照均为素材 | 检查每个点名 ID 都在授权对象之内，再只核对点名素材。授权 A、B 而本次只看 A 时，B 不参与内容比对。只授权 A 却点名 B 时，报范围错误 |
| 范围引用了场面、叙事节拍或成片帧段 | 保留现有版本检查。这类票还指定了叙事或时间线位置，仅凭源文件相同无法确认位置有效。对源片内动作的观察使用源毫秒 |
| 创意研究、正式照排、视觉试剪、编排、工程写入、阶段与最终审片 | 分别走现有合同。阶段审片可看指定旧版；正式交接已有冻结稿、相邻场面、声音、画布等核对；工程写入继续使用现有 `baseRevision` |

相邻实料检查由导演列出要比较的来源，或由素材作者按原票共享。程序不从全项目自动挑出“相邻镜头”。`inputRefs` 可继续作原件引用；看料票当前的专用 `read` 仅投递列入 `inputs.assets` 的素材和共享进展，外部示例路径不构成本票可报观察的素材 ID。

## 4. 程序改动

### 4.1 先修真正冲突的回执

1. 在 [apps/server/src/mcp.ts](../apps/server/src/mcp.ts) 的 `server.registerTool("list_revisions", …)` 处保存返回的工具句柄 `production_list_revisions`，在同文件 `productionTools` 增加 `list_revisions: production_list_revisions`。沿用同一输入 Schema、只读标记及 handler。调用参数为 `{project_id}`，返回数组的每项已有 `id、number、summary、createdAt、impact`。[SQLite 的 listRevisions](../packages/edit-application/src/persistence/sqlite-project-repository.ts) 已经只选历史摘要和影响字段。
2. 在 [scripts/production-coordination.ts](../scripts/production-coordination.ts) 的 `step → issue` 中先按 §3 确定票依赖哪些输入，再判断版本。普通委托走现有过期分支，先确定来源票、交件序号、签发版、核对版及范围，再从 `(签发版, 核对版]` 的 `impact.changed/moved/stale` 和 `dirtyRanges` 中找相交对象或半开帧段。沿用 [assignmentScopesOverlap](../packages/edit-application/src/production-coordination.ts)。任一侧为 `project` 时该函数直接返回 `true`，这符合整项目授权的含义。空结果只说明版本记录中未找到相交改动。
3. 单独捕获**补充历史查询**的失败，保留主因并附“改动明细暂不可用”和该查询的错误。快照读取、实际出票和宿主连接错误沿用各自处理路径。示例回执为“导演票 T 的第 2 项签于 R8，出票时为 R12。委托范围是场面 S。R10 记录到相交帧段 [80,104)。请导演核对这一段，再决定是否续派。”文案由票的结构字段和已登记的改动生成。查询失败也应看得见 T、版本、范围和下一步。

删除“补充查询一旦抛错，整条退单原因被覆盖”的行为。直接复用已有工具注册表和 `orderErrors[deliveryIndex]` 字符串回执；不新增 MCP 工具或错误队列。[源码 MCP 进程适配器](../scripts/production-source-mcp.ts) 已能透传工具和回执，此处无需改动。

**纯源素材看料票的诊断直接用 `visualTask.assetIds`。** `scope` 继续用于制作范围、作者权限、续派覆盖及待确认票的查重。具名票逐个核对 ID 在两个快照中的记录及当前实际文件，报出有问题的 ID 和具体事实。若补充历史对象明细，只取变更 ID 与点名 ID 的交集。只有帧段、没有对应素材 ID 的记录，不能推定源文件已变化。空单核实签发版本存在后跳过素材比对和素材历史查询。例如导演在项目范围内点名 A，期间增添 B、C，即使三者都在作者权限内，B、C 也不会被列成 A 的退单原因。

### 4.2 调整看料出票

派工主入口是 [scripts/production-coordination.ts](../scripts/production-coordination.ts) 的 `advanceProduction` 和 `step(issue)`。用“导演原件校验 → 判断本票的版本依赖 → 准备输入 → 沿原流程出票”替换普通过期分支对所有看料票的一律退回。用一个局部函数收拢现有 `inspect_material` 分支组装素材的代码，删除后面重复的筛选和通用“包含不可读素材”报错。字段约束和文件核验分别落在下列现有模块。

1. **先认原票并逐项校验。** 保留 `step(issue)` 对现任导演原件、`source.ticket + deliveryIndex` 派工键及已出票复用的检查。在 [scripts/production-author-deliveries.ts](../scripts/production-author-deliveries.ts) 中复用 `directorOrderSchema` 的素材 ID 类型与检查项枚举，定义单张看料票的严格字段约束。`assetIds` 必须显式传数组，可以为 `[]`。`checks` 必须传数组且至少一项。`body`、`expected` 必须省略。在办理每个下标时用这一份规则做 `safeParse`，按字段路径报错，保留原业务层的票型互斥、权限和实际输入校验。第一张 R1 票应提示“请删除 body、expected，保留已填的 assetIds 和 checks”。

   [客户端](../scripts/run-explainer-production.ts)和[源码 MCP](../apps/server/src/mcp.ts) 都会先用 `authorReturnSchema` 校验整个 `deliveries` 数组。传输层保留当前可接收“缺字段或混填”的形状，在 `directorOrderSchema` 用 `.describe()` 交代上述条件。仅在单票规则上设必填和 `.min(1)`。在 `freezeAuthorReturn` 现有按下标接件循环中校验看料项，保留原件及原下标，错误写入已有 `orderErrors[index]`。让 `deliveryStatus` 在首回执和重放回执上都呈现该项的 `needs_attention` 和字段原因。`next.pendingOrders` 已跳过有错误的下标，`next.directorResults` 对同一项只转告导演一次。`issue` 对已登记错误直接回传，处理旧票时也执行同一份单票校验。上述漏填或混填只影响这一张票。若整个请求连传输格式都不满足（如检查项传了非枚举值），沿用 MCP 的整批入参错误，导演可在尚未登记原件的票上修正后重交。
2. **固定本次读取的版本。** 用现有 `read_project({project_id})` 取得最新快照，记其版本为 `checkedRevision`。同版复用这一份快照。跨版时拒绝超前版号，使用 `read_project({project_id,revision:inputRevision})` 读同项目签发快照。历史版本不存在要明确报错，空单也要通过版本存在性校验。后续比较引用这两份确定的快照。
3. **空单直接准备空输入。** 合法的 `assetIds:[]` 生成 `assets:[]`，照常登记派工。即便新版已新增素材，也不把它们塞进单子。同批需要向视觉共享时，在**素材作者的票**填 `shareWithOrderIndexes` 指向视觉票的下标；已有视觉分派则用 `shareWithAssignmentIds`。已在办的票通过 `progress → progressDispatches → progress_sent` 收到具体原件后再看片。
4. **具名素材按受管媒体字节确认身份。** 在签发快照和核对快照中找同一 `assetId`，要求两侧均为 `ready` 并且是同一种可看类型（`image/video/actor_video`）。[Asset 合同](../packages/contracts/src/index.ts) 用 `sourceHash` 表示受管媒体字节。对截取后入库的片段，核的是实际保存的片段文件；对生成视频，核的是登记的输出文件。本地导入和下载登记已有实际字节哈希可复用。[导入入口](../apps/server/src/mcp.ts) · [素材获取](../apps/job-worker/src/index.ts)

   跨版须同时满足三项：两个版本记录的 `sourceHash` 都是完整的 64 位十六进制 SHA-256（验证后统一大小写），两者相等，当前受管文件的实际字节摘要也相等。只取快照中登记在该素材上的媒体摘要。参考卡摘要、作品定义摘要及从当前路径补算的历史值都不能提供签发时的媒体身份。缺失、占位字符串（如测试里的 `image-hash`）或来源明确属于另一种对象时，回报“素材 A 在 R8 缺少可核实的媒体字节指纹，请按现版确认”。同版沿用就绪、类型和可读性检查，旧素材无需为同版看料补哈希。
5. **在项目内打开同一份文件并流式核验。** 两类具名票都复用 [managedSourcePath 与 hashMediaFile](../packages/edit-application/src/media-intelligence.ts) 所在模块。先用 `managedSourcePath(project.rootPath, asset.managedPath)` 解析实际路径。该函数以项目根和目标的 `realpath` 做目录边界检查，绝对路径、含父目录的路径和 Windows 目录联接均须最终落在同一受管项目内。目标必须是可打开的普通文件。根外、缺失、权限错误、非普通文件分别返回相关素材 ID 及原因。[readObjectResourceSource](../packages/edit-application/src/object-resources.ts) 可供对照，其图片格式、大小和整文件读入规则仅用于静态图片。

   跨版对点名且去重的文件计算 SHA-256。给已有 `hashMediaFile(path)` 增加已打开的 `FileHandle` 输入，共用原流式摘要循环，保留现有路径调用。看料侧只读打开受管文件，在读取首个字节前复核真实路径仍在根内，并核对路径的 `stat` 与句柄的 `stat` 指向同一普通文件。沿同一句柄流式读取，读取前后用 `handle.stat({bigint:true})` 对比设备、文件编号、大小和修改/状态变更时间，结束时再核对真实路径与该句柄的文件身份。句柄由打开方在 `finally` 关闭。把实际路径、文件身份、登记摘要和实测摘要随本次预检传入短事务。文件在读取中被改写、删除或同名替换时，丢弃本次结果。每轮预检每个真实文件最多完整读取一次。所有点名素材通过才按导演列出的顺序交付，某份失败就点名退回。
6. **按只读预检、短事务出票、宿主投递三个阶段执行。** 改动 `advanceProduction` 的 `issue` 入口。目前它先构造可写的 [HostDispatchLog](../scripts/production-host-dispatch.ts)，构造函数立即执行 `BEGIN IMMEDIATE`，随后才运行 `step`。把哈希放在此时的 `step` 内，整个读文件过程都会占用派工写锁。按下表调整入口的执行顺序。

   | 阶段 | 实施位置与可验证的行为 |
   | --- | --- |
   | 只读预检 | 用只读日志定位本 Run、已送达的导演原件、`deliveryIndex` 和幂等键。读取所需记录后关闭只读连接。已出票走原票。读取签发与当前项目快照，首次跨版具名票在派工事务外完成第 4、5 点。只在本次调用内保存核验结果 |
   | 短事务出票 | 预检完成才构造可写日志。在**同一个** `BEGIN IMMEDIATE` 事务内重认现任导演、来源原件及范围，按 `digest([source.ticket,deliveryIndex])` 再查一次。另一宿主已出票就返回同一票。否则，紧邻写入重新读项目当前快照，逐一核对目标 ID、类型、就绪状态与登记摘要，并用实际路径及轻量文件状态核对预检读过的文件。只变了其他对象可沿用预检，记录本次复核的版号。确认后只走一次 `log.issue` 并提交。锁内不重读大文件 |
   | 实际投递 | 提交后沿 `driveProduction` 返回原生 `spawn_agent/followup_task` 待办。宿主实际投递成功后登记 `sent`。中断后按相同派工键恢复原票 |

   如果短事务发现预检依据被改动，先释放事务，丢弃失效结果，在锁外最多重新预检一次。原 ID 已移除、类型变化或登记指纹已不同，可以直接据新事实退单。身份仍相符但文件移了路径，要在新路径核验字节；持续变动则点名素材并带两个版号交导演。派工日志事务只锁 `host-dispatch.sqlite`。项目 Revision 存在独立的 `app.sqlite`，文件也可独立变化。`checkedRevision` 锚定最后实际复核的快照和当时的文件身份，出票后的变动属于之后的事实。
7. **保留两种版本的含义。** `hostOrder.revision`、`envelope.inputRevision` 和 `confirmed_host_assignment.assignment.input_revision` 仍取导演原签的 `data.inputRevision`。在既有 `hostOrder.context.inputs` 增加 `checkedRevision`，具名项带已有 `id/path/metadata` 及可取得的 `sourceHash`。原票 `read` 已专门返回 `revision` 和 `inputs`；导演可从 `notify.context.sourceTicket` 读回这两个版号。历史票据按已有字段如实展示。无需改 SQLite 表、改旧票、生成项目 Revision 或重建作者分派。

### 4.3 从送达到回件的调用链

| 字段或记录 | 由谁产生 | 能证明什么 |
| --- | --- | --- |
| `inputRevision`（原票 `read.revision`） | 导演签发 | 导演依据哪一版下达这张委托 |
| `inputs.checkedRevision` | 程序在出票前复核 | 按哪一版核过本票原件，或确认当时签的是空单 |
| 共享进展 `revision` | 提交进展的作者填写，程序查该版素材 | 这条进展引用的原件版本。宿主登记 `progress_sent` 才能证明已经送达对应收件人 |
| `materialObservation.items/needs` | 视觉作者实际看片、取景或发现缺口后提交 | 作者对所列素材、源段的实际所见和补材需求。空 `items` 只支持回报具体缺口 |

例如导演 R8 点名 A，程序按 R12 核过 A，素材作者又在 R15 共享 B。视觉作者回复 B 时引用那条进展和 R15。只有视觉作者实际交回对 A 或 B 的观察，导演才有相应看片结论。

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
> 视觉作者用 `coordinate_production(read)` 领取本票。票上 `revision` 是导演签发版，`inputs.checkedRevision` 记录程序核对这批素材时的项目版本。初始清单为空时，按原票读取实际送达的共享进展。回复同一原件时引用其 `progressId` 和该进展自带的 `revision`。实际看片后，用 `materialObservation:{items,needs}` 交回本人判断。每条观察写实际看的素材 ID、所见，视频可附源毫秒区间，取景小样可附 `viewPath`。只取得具体缺口时可交空 `items` 和具体 `needs`。试剪、编排和工程写入另签对应票。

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
| 复现 R1 空单 | 同批签文案、素材和视觉，先送达前两张。文案入库、登记 A 推进版本后，才对原批次的空视觉票调用 `issue`。该票实际送达，`read.revision` 是 R1，`inputs.checkedRevision` 是出票核对版，初始素材为空。之后共享 A 并实际送达，视觉可按进展版回 A。未获指派或共享的素材不能报观察。空单引用不存在或超前的签发版仍报错 |
| 在 `project` 范围内只看 A，期间只加 B 或改旁白 | 票中只有 A，冲突明细不出现 B 或无关帧段。在纯素材对象范围内，另验“授权 A、B 只看 A”可通过、“只授权 A 却点名 B”返回范围错误。A 同 ID、同字节但受管路径更新时交新路径。重读原票仍见首次核对版 |
| 素材身份或文件有问题 | 表驱动覆盖 A 被替换、删除、未就绪，签发版指纹缺失、写成 fixture 字符串、登记 SHA-256 与实测不符，以及文件消失或打不开。加入根外绝对路径、父目录越界和指向根外的目录联接样本，均在读取根外内容前退回。点名 A 和 B 的票有一项失败时不出票。每种错误均返回对应 ID、签发版、核对版和下一步 |
| 格式与权限边界 | 在同一版提交混合批次。看料票缺 `assetIds`、缺少/留空 `checks` 或混填 `body/expected` 时，首回执和重放回执都标出下标和字段，同批合法项可出票。另测非法字段类型或枚举被 MCP 整批拒绝，原回件未登记，纠正后可提交。看料回件混入写入动作仍被拒。成片帧段票继续走原校验 |
| 正式试剪的依赖确实变了 | 用现有冻结稿和试剪票夹具替换已绑定的旁白 `speechAsset` 或移动本场边界。分别命中既有的声音或场面检查，原票不得因新增看料规则而通过。保留已有的同版单元交接和固定版本审片回归 |
| 诊断主链和次要故障 | 用普通过期委托及相交对象或帧段，经真实 `coordinate_production(issue)` 触发历史工具。导演的续办结果含旧版、新版和实际改动，未登记工具错误消失。另用现有可注入的 `Call` 仅令历史查询失败，主因、范围和两个版号仍在 |

**并发验收用同一临时工作区的独立连接。** 源码 MCP 同进程的 `productionQueue` 会串行办理请求。用两个独立的 `withProductionMcp` 会话启动不同 stdio 进程，共用该临时工作区。需控制哈希时刻的用例可让第一端直接运行真实 `advanceProduction` 和 `HostDispatchLog`，用测试内的读取函数包住真实文件哈希，以“已到达／可继续”两个信号控制时序。第二端走独立 MCP 或独立项目库连接。超时只用于终止卡住的用例，通过条件取实际提交和读回结果。

| 交错顺序 | 验收断言 |
| --- | --- |
| 第一端开始流式核验 A，在读完前暂停。第二端在素材作者原票提交带 B 的 `progress` | 在放行 A 之前，第二端已返回 `progressId`，另一只读连接能查到 B 的进展。随后放行 A，原票正常出票。只成功查询一次 `next` 不足以证明派工库可写 |
| 第一端完成 A 的实际哈希、尚未取得派工写锁时暂停。第二端通过应用层在独立 `app.sqlite` 连接提交同一 ID 的替换或移除，然后放行第一端 | 第一端读到新提交，旧预检不能生成票；确认原件已变时回报 A 及两个版号，查日志无该键的新票。另用同版号、同路径的文件替换验证文件身份复核，用同字节迁到项目内新路径验证在锁外补核后只交新路径 |
| 两个宿主同时对同一导演原件及同一 `deliveryIndex` 执行 `coordinate_production(issue)` | 两端都取得同一 `ticket`，独立读取日志，在该 Run 和派工键下恰有一条记录。模拟宿主断线后再次领取仍返回这张票，只有实际 `sent` 后才出现送达登记 |

开发验收命令（在仓库根目录执行）：

```powershell
npm run typecheck
node --import tsx --test tests/production-source-dispatch.test.ts tests/production-progress.test.ts
npm run plugin:sync-skills
node --import tsx --test tests/director-material-skills.test.ts tests/skills-v5-integration.test.ts
```

交付时保存隔离测试中一张空单、一张成功跨版具名单、一张真实退单的读回结果，以及三项并发测试的断言结果。正常跨版具名出票的主要成本是读取历史快照及点名文件的字节。只有预检依据在出票前被改动才额外补核一次。空单不读媒体。本方案交付物是开发设计，以上程序行为和命令结果在实施时验收。
