# VideoFlowCut 参考观察、阶段审片与原速观看派工开发方案

**基线**　效果要求以用户指定的 Git 标签 `创意照排成功1.0`（`c20213c`）为准。对照本机已安装的 VideoFlowCut 0.1.150 和本次修改前的仓库工作树（HEAD `527a7839`，含已有改动）。本文面向源码入口的完整横屏纯解说新片。第 4 节的行号用于在修订后的技能正文定位，第 5 节的行号对应本次核对的程序源码。

**交付状态**　技能正文、MCP 工具提示、派工与回件代码已在仓库实施。34 份制作技能的 YAML `description` 沿用 0.1.150。仓库发行副本已同步。下文记录前版基线、源码实现和验收范围。生产 Runtime 与已安装插件仍使用原发行版。

[派工票样与适用版本](#33-可复制的派工例子) · [技能原文与本轮修改](#4-技能原文对照与局部改法) · [MCP 与程序改法](#5-程序修改清单) · [已做验证与后续验收](#6-开发顺序与验收)

## 1. 要修的是哪一次交接

前次制作停下时，R75 已有 5 个叙事段，正式场景为 0，没有阶段审片票或最终独立审片票。创意作者播放了 `130-c01`，播放过程中只收到一张画面，另以每秒一帧观察了 11 帧。视觉作者在动效研究中播放 `043-m03` 的 8.200–10.950 秒，也只收到离散画面。素材已取得，旁白已做 ASR 和音频检测。协调器当时仍有可办事项，`blocked` 为空。

原任务明写“对选中的原段按原速连续观看”，因此上述两项不能凭截图宣布原速核验完成。失误发生在接下来的一步。作者有条件继续逐帧查对象关系、做实料试演，导演也可以先登记已能确定时序的场面、签发同单元的补核或其他就绪单元的票。制作却停在候选研究。后文的阶段审片和终审是代码中已存在的后续条件，R75 当时尚未走到。

| 现状 | 开发后的行为 | 删除或收窄的旧逻辑 |
| --- | --- | --- |
| 0.1.150 的检索工具要求“原速看原段”，视觉接件的 MCP 提示却只讲抽帧和短播。稿件缺观看方式时，有的程序分支当成原速，有的跳过独立核对 | 正式票由导演选定方式。常规原参考按时序取帧，明确指定的采用段按本票 1× 看。视觉作者独立观察同一原段 | 改两个工具提示，删除缺值时默认原速或跳过核对的分支。换料试演、正式试剪和整片审阅另有各自的作品判断 |
| 阶段票只支持可选的 `visual_only`。完整新片的全长阶段票漏填时，程序把 `deliveryObservation` 加进作者收件 | 导演显式选择“按帧核画面”或“按范围播放”。全长也可以只查遮挡。导出前全片声画由已有质量检查判定证据是否齐备 | 删除按帧段长度给阶段票追加交付观察的逻辑，以及派工说明中的无用途示例 |
| 宿主把“一个问题还看不准”当成整片没有下一步 | 作者按本票交所见、欠项和真实试演。导演决定续原作者、补材、换参考、批准改编或先做其他场。宿主送达、对账、继续取待办 | 去掉技能中把所有阶段返修都写成必须 1× 播放的笼统指令 |

上一轮建立的双作者帧页、真实试演和固定版本工作台可直接复用。[既有抽帧和双作者交接方案](原片抽帧观察与双作者交接实施方案.md) · [架构与实际入口](architecture.md)

## 2. 大模型、宿主和程序分别负责什么

| 责任人 | 本人必须作出的判断或动作 | 程序可核对的事实 |
| --- | --- | --- |
| 创意作者 | 决定整场怎么演，观众先看什么，已有对象怎样陪伴新对象出现，最后由谁接入下一场。选有吸引力的原段，用本轮素材连续试演，判断哪些看点保住了、哪些还缺材料 | 原片 ID、指纹、源时码、各遍帧页或播放范围、试演文件及可解码时长 |
| 承担动效研究的作者 | 观察谁先动、谁保持、其他对象何时响应、多层怎样共同运动及收稳。在本片素材上判断这个机制能否支撑已选的整场演法 | 机制卡号、原片或切片时码、本片对应范围和试演原件 |
| 原视觉作者 | 对从第一场到最后一场的观看效果负责。先完整兑现已采用的创意，再用素材主次、取景、构图排印、花字与素材的共同运动、运镜、动作时值和声画剪点引导视线。看片判断主体能否辨认、关键动作能否看全、上场末幅能否接到下场，并沿原工程把偏差修到成片 | 独立观察在读稿之前、观察者与稿号、校样、同版动态对照、时间映射与返修版本 |
| 主导演 | 判断各场怎样讲清内容、素材能否支撑和跨场是否接得上。参与首版整片连续声画审阅，决定采用、补材、主要改编和返修去向。签票时结合用户原话点明观看范围，安排可并行推进的场面 | 已签的职责、版本、范围、原件、收件人和仍可办理的事项 |
| 阶段审片者、最终独立审片者 | 对作品作独立判断。例如新窗接管时旧主体能否认回，数字能否在下一句前读清，旁白重音和画面落点是否构成一次变化。指出具体对象、时刻、对观众的影响，原审片者在新版判断问题是否解决。终审打开导演选定的 MP4 | 审片身份、Run、Revision、文件、帧段、实际登记的方法、观察编号、Finding 与新版复查的关联 |
| 宿主与源码程序 | 宿主执行原生投递、续接和恢复。程序解码、分页、跟踪 Job、登记事实、核对版本和范围、幂等重放以及执行既有导出条件 | 播放到片尾、音轨存在、帧页齐全、ASR 一致各有各的技术含义。程序保存作者给出的 `confirmed / issue / inconclusive` 等结论及依据 |

业务判断的依据写在技能和作者回件里。源码可以因“此页来自另一位作者”拒收，也可以因“本版缺一次全长声画记录”拒绝正式导出。选择参考、判断视觉效果、批准改编、认定节奏自然和解决问题的权力属于相应的大模型作者。禁止按关键词、固定抽帧密度、画面变化量、播放进度或累计分数自动作这些决定。

## 3. 派工与观察契约

### 3.1 原参考、试演和正式交接

1. **候选研究**可以先于正式场景。候选原段先按时序取帧，疑点加密，速度感、停顿或声音按需短播。研究者用本轮素材试演有竞争力的演法。创意与动效各自选定的原段如在用户点名范围内，按指定方式观看。导演根据实际配音确定一场边界后，用已有 `scene` 回件登记该场，按原分派签正式照排票。本票首遍和反查的正式帧页在受派后取得。
2. **正式照排**使用现有 `expectedHandoff:"submit_draft"` 和 `referenceRequirement`。导演在 `visual` 与 `original_speed` 中选择。普通新任务模板默认推荐 `visual`。用户要求“所有选中原段”时，即使开工时尚无卡号，也覆盖随后选定的每个相关原段。只点名一段时仅覆盖该段。不同要求的单元拆成现有的两张票，同一方式仍可批量签。候选动效和一般看料票继续使用原有正文与进展字段。
3. **创意交件**先留首遍 A，再收起记录独立反查，补回遗漏的对象、时序和关系，以修正的 A 编制 B 原片元素、C 本片替换、D 连续演出。两遍观察各自交本人帧页或整段原速回执及亲见过程。短播记实际 `playbackExcerpts`。交首稿前，创意作者原速看本轮换料试演，与原片采用段连续对看，写 E 迁移结论。说清哪个对象先吸引视线、接管时哪一层仍在动、结果能否读清、下一场接到什么。实料撑不住就补材或换参考，主要改编交导演决定。只收到截图时把本段的原速观察记待核，继续能做的试演或其他已就绪单元。
4. **视觉独立接稿与试剪**先 `read(view="original_only")`，按冻结稿指定的方式观察原段，记 `referenceCheck.outcome=observed`，再读同一稿核对 A–D。发现遗漏、合并或简化，用 `return_draft` 给出 `draftId、sourceMs、projectFrame、gap、impact`。确认后记 `confirmed`。原视觉作者在将继续制作的工程里按 B+C+D 逐元素替换并组织连续演出。按原速观看选用源段和实料试剪，保留前后场接点。先从同状态核对构图，再连看中途、落点和交接，判断观众能否跟上视线。正式试剪走 `prepare_unit_trial → render_unit_proof → render_reference_comparison → submit_comparison`。
5. **试剪复核**由原创意作者复用冻结 A 与时码，连续观看同版对照里本片对应的完整采用段。A 不足或和当前作品矛盾时，只回看原片对应区间。用 `review_comparison` 交逐元素、逐关系的亲见结果。实现偏差回原视觉重剪。原创意已确认、原视觉接件时仍发现实现偏差，用 `revise_comparison` 引用本稿、对照及复核号。稿件理解错误回原创意，主要改编由导演决定。确认后原视觉引用同版对照和复核号 `accept_draft`。诊断原片实际速度用原片时钟，核听重音用同版有声作品，正式并排文件的时钟和声轨见第 5.5 节。

### 3.2 阶段审片与整片看听

本机已安装 0.1.150 的两个阶段票入口（`workbench:true`、`previewJobId`）支持 `purpose:"visual_only"` 或省略用途。该版本需要实播时，在票正文写清版本、区间和问题，并在工作台保存本人结论。旧程序对部分全长阶段票会附加 `deliveryObservation`。

下表为当前仓库源码的签法。阶段审片由导演显式填 `visual_only` 或 `playback`。工作台沿用 `continuous_video`、`audio`、`audiovisual` 三种方法，由作者按实际收到的画面和声音记录。

| 导演要问的问题 | 签哪张票 | 作者怎样交，能够证明什么 |
| --- | --- | --- |
| 某场或全片哪些字挡住了主体，几个窗口是否仍共存 | `review`、`scope.kind="frames"`、`stageReview.purpose="visual_only"` | 固定 Revision，用本人本票帧页，按需加密或逐项目帧。在工作台写范围和结论。范围恰好从首帧到末帧也只回答这道画面问题 |
| 接管是否有停顿，句间是否突兀，重音和动作是否同步 | 同类阶段票，`purpose="playback"`，正文写清问题和需要的声画；范围含必要的进入与接点 | 审片者本人按 1× 检查实际范围，节奏看连续画面，听音用声音，声画同步用两者。回实际观察或 Finding |
| 首版整片效果与导出前看听 | 原视觉的 `visualTask:{kind:"follow_work",step:"inspect"}` 做全长职责确认。确需另派质量作者补看听时签全长 `playback` 票 | 原视觉作者从同版首帧连续看听到片尾，检查累积有无被剪断、落点是否合上旁白、前后场是否接住。主导演参与首版整片连续声画审阅，判断讲述和跨场组织。符合现有条件的同版全长记录可引用一次，保留实际观察者身份 |
| 最终文件的独立审片 | 导演先选实际 `artifactId`，再签 `responsibility:"review"`、`scope.kind="project"` 的文件票，沿用关联的 `review_only` Run | 独立于本片视觉制作的审片者打开该 MP4，从头到尾 1× 看听实际混音，按冻结 A 写逐项差异、范围和结论。新版文件重新选定、独立看听和复查 |

普通字幕的遮挡可用帧页。读完所需停留和声画同步按对应范围播放。旁白作者先听合成原件，本任务也要求审片者内部复核。旁白落轨且有有效项目帧段后，导演可签针对该段的听审票，正文写清要听的发音、停顿和句间衔接。当前版本省略阶段用途，新版才填 `playback`。遇到听觉输入受限，两位作者按用户约定自行用 ASR 与音频检测核对可判断项，标明实际方法，继续剪辑。旁白听审和最终混音的看听各有对应作品和范围。

### 3.3 可复制的派工例子

当前仓库源码可使用三个例子，第三个另附 0.1.150 写法。每个 JSON 块对应导演回件 `deliveries` 数组中的一项。示例假定 R12 全长 240 帧，区间结束值排他，实际运行使用真实编号和帧段。

**正式照排，纯视觉。** 若用户要求该采用段整段原速，导演将同一字段改为 `original_speed`，并在正文写明适用的原段。

```json
{
  "kind": "director_order",
  "data": {
    "responsibility": "creative_research",
    "assignmentId": "assignment_creative",
    "inputRevision": 12,
    "scope": {"kind": "objects", "objectIds": ["scene_A"]},
    "expectedHandoff": "submit_draft",
    "referenceRequirement": "visual",
    "draftUnits": [{"sceneId": "scene_A", "unitId": "unit_A", "startFrame": 0, "endFrame": 96, "assetIds": ["asset_A"]}],
    "body": "用本轮素材试演第一场。从前景文字引起注意演到后窗接管，连看旧层何时退出、接管后下一场接到什么。",
    "expected": "用实料试演说明观众能否跟上后窗接管，换料后保住了哪一处看点或哪里仍需调整。随冻结的 A–E 附两遍原片依据和可播试演。"
  }
}
```

**全长只核画面。** 这张票应直接给阶段审片者本人本票的抽帧入口。

```json
{
  "kind": "director_order",
  "data": {
    "responsibility": "review",
    "inputRevision": 12,
    "scope": {"kind": "frames", "startFrame": 0, "endFrame": 240},
    "stageReview": {"workbench": true, "purpose": "visual_only"},
    "body": "核对成片字幕与画内数字的遮挡，标出需要返修的对象和帧段。",
    "expected": "说明字幕出现后观众还能否辨认主体、读全数字。写明对象和帧段，附本人工作台观察编号，有问题时附问题编号。"
  }
}
```

**局部声画复查（新版程序样例）。** 0.1.150 签相同委托时，将下例的 `stageReview` 写成 `{"workbench":true,"findingIds":["finding_A"]}`，保留问题、区间和预期交件。审片者根据实播作品判断重音落在哪一步。

```json
{
  "kind": "director_order",
  "data": {
    "responsibility": "review",
    "assignmentId": "assignment_review",
    "inputRevision": 13,
    "scope": {"kind": "frames", "startFrame": 80, "endFrame": 120},
    "stageReview": {"workbench": true, "purpose": "playback", "findingIds": ["finding_A"]},
    "body": "从原问题进入本版复查，听看重音与画窗接管的先后，连看接管后的停留。",
    "expected": "说明重音落下时后窗走到了哪一步，观众能否在同一刻看见接管、听见重音，以及新版是否解决了原问题。附实际声画观察编号及仍待核的范围。"
  }
}
```

需要补整片声画时，沿第三个例子用实际版本和全长帧段，在正文写“从第一帧连续看听到片尾，保存一次全长声画观察”，初审省略 `findingIds`。正式 MP4 独立审片则使用项目范围和选定的 `artifactId`，省略整个 `stageReview`。

**今后普通新任务的原参考观看说明。** 只用于新任务模板的观看方法一处。场面创意、视觉效果、实料试演和成片审阅沿各自原任务正文执行。当前任务的 `authorInput` 保存用户指定整段原速的原话。

> 核对原参考里谁先出现、谁保持、哪些层共存或接管时，先按时序抽帧覆盖采用段，疑点局部加密或逐源帧。判断运动快慢、停顿、声音或同步时原速播放对应短段。明确要求整段 1× 的原段按指定范围连续观看。

## 4. 技能原文对照与局部改法

### 4.1 用原始标签判断有没有丢掉作品要求

先读 `创意照排成功1.0` 的源文件，再对照 0.1.150 同一职责的正文。复查历史原句可运行 `git show "创意照排成功1.0:.agents/skills/visual-treatment-planning/SKILL.md"`，其他条目换相应路径。标签中的行号与当前工作树各自列明。

| 原始标签中的原句和位置 | 查到的差别与本次处理 |
| --- | --- |
| 视觉作者第 3 行写“连续看片判断主体是否清楚、关键动作是否看得完整、上一场的末幅能否接进下一场，负责首版到成片的视觉返修。”同一句前面还有“确定素材主次、构图排印、运镜、动作时值和声画剪点” | 这三个判断逐字来自原标签。0.1.150 的摘要也完整保留。上一轮文档拟议的替换漏掉了判断，本轮保留实际摘要。正文另有真实退化，原标签第 169 行的“同版实际作品的连续观看结果”和第 240 行的“按原速观看并保留前后场接点”，在 0.1.150 写成“实际作品的观察”和“按帧核看”。本轮在现第 171、242 行恢复 |
| 创意案例库第 89 行写“交稿前，原速播放换料试用”。创意编排第 495 行要求复用冻结稿 A，“并原速连续观看本版校样或首版” | 0.1.150 前者变成“核看可播的本轮换料试用”，后者变成“抽帧核看本版校样或首版的对应区间”。本轮分别恢复创意作者看换料结果和复核当前作品。复核只看该作者采用段，原片疑点直接回已有 A 的相应时码 |
| 主导演第 98 行要求创意作者找出有吸引力的完整参考并“原速试用”，第 116 行写“按 B+C+D 逐元素替换并组织连续演出”，第 136 行写“首版返回后，主导演必须参与整片连续声画审阅。” | 换料试用在 0.1.150 已省掉速度要求，本轮在现第 98 行恢复。逐元素试剪与首版整片审阅在现第 116、150 行仍有原句。“做可编辑试剪”和可能被理解成抽看的是上一轮方案措辞。技能继续要求主导演参与首版整片审阅 |
| 质量核验第 90 行要求“从原问题前看到后一个接点，核对原差异是否消除及相邻画面、声音是否受到影响。” | 0.1.150 的返修段要求播放问题范围及接点并保存结果，省略了相邻画面和声音受影响的判断。现第 96 行明确写回这两个判断。纯视觉问题仍能按帧复查 |

对照全部 34 份发行制作技能的 YAML `description`，原标签到 0.1.150 有两处观察方式变化。创意案例库从“连续观看案例库原片”改为“按区间批量核看案例库原片”，创意编排从“连续观看选中的原段”改为“按区间抽帧核看选中的原段”。两处都保留用实料验证创意、完整组织场面和跨场接续的职责。其余 32 份摘要逐字相同。本轮所有摘要沿用 0.1.150。技术合同、教学案例定位和已有的批次派工沿各自用途维护。

### 4.2 写入技能正文和参考文件的文案

表中引号内是已经写入维护源的原句或连续短语。行号同时给出相关入口、交件和复核的改动，完整段落可打开对应源文件。第 4.3 节单列第 12 份文件的派工改法。

| 技能源文件与行号 | 改了什么 | 当前生效的操作句或作品判断 |
| --- | --- | --- |
| [创意案例库](../.agents/skills/creative-case-library/SKILL.md) 85、93 | 正式原片观察区分本票的帧页与原速回执。把交稿前“核看可播的”改回作者看过换料试用 | “本票明确要求整段原速时，在本人会话原速连续看原片采用段，引用本遍实际播放编号。”“交稿前，原速播放本轮换料试用，回到选片时看中的那段变化，核对本片是否也有完整经过和停留。” |
| [创意编排](../.agents/skills/creative-sequence-design/SKILL.md) 86、167、316、423、425、499 | 研究入口支持两种票。将观察、编稿、试演恢复为可验证的创作次序，原创意在校样和首版复核本版演出 | “按本票方式完成首遍 A 和独立反查，把更正写回 A，再编 B、C、D。用本片真实素材试演，与原片采用段连续对看后写 E。”“沿 A 定位并原速连看本片对应演出” |
| [完整参考迁移方法](../.agents/skills/creative-reference-to-sequence/references/full-reference-transfer.md) 17、61、67、97、99 | 常规两遍可取帧。密集处用相邻帧辨认遮挡或共存，回弹快慢、接管停顿按需短播。A1 按每遍实际方法记证据，D 保留中途，E 写真实试演 | “本票明确要求整段原速时，首遍和独立反查各自原速连续观看完整采用区间，记录本遍所见。”“交首稿前把本轮实料试演与原片采用段连续对看”。第 304 行原有的注意力、保持和结果判断及后面的双重对照继续适用 |
| [实料适配和动态复核](../.agents/skills/creative-reference-to-sequence/SKILL.md) 208、235、261 | 原片首遍与查漏按本票，复核本片演出的入口和正文指向同一做法。第 38 行原有的实料源动作、朝向、遮挡和可用时长判断继续适用 | “原速连续观看本片当前版本的对应采用段。疑点按帧定位，涉及声音时听同版实际混音。” |
| [动效案例库](../.agents/skills/motion-case-library/SKILL.md) 35 | 机制原片按有序帧核对谁先动、谁保持、落稳和接手。补入导演点名整段的分支 | “速度感或声音疑点可定位短播。任务明确要求整段原速时，连续观看指定原段。” |
| [主导演](../.agents/skills/production-director/SKILL.md) 98、116 | 导演给创意的要求重新写明试用要看出什么。视觉接件票引用本票观看方式，保留原有逐元素演出及两次对照 | “用本轮实料试演，原速看换料后能否保住看点。”“在自己的会话按本票写明的观看方式独立核看”。主导演的首版整片职责见第 150 行 |
| [视觉执行与整片美术](../.agents/skills/visual-treatment-planning/SKILL.md) 96、98、171、242、281、479、579、583、811、838、855、857、859 | 独立读原片时按本票，候选取景、位置、遮挡可以用帧。恢复可用源段的真动作、可继续剪的工程、带前后场接点的正式试剪、构图与连续过程双重对照，以及把观看差异写回导演稿 | “视觉完成必须以同版实际作品的连续观看结果为依据。”“按原速观看并保留前后场接点。”“连续播放原片完整采用段和本片对应完整演出。”“将实际差异、必须保留的关系、适配方式及证据写入同版视觉导演稿。”第 838 行交代并排中原片按本片时钟对齐及真实混音的核听入口 |
| [质量核验](../.agents/skills/quality-verification/SKILL.md) 94、96、98 | 纯视觉阶段问题按本票帧页复查。实际运动、停顿和声画要播问题范围及接点。原审片作者承担新版关闭判断 | “判断连续动作、节奏、声音或同步时，按 1× 播放问题范围及必要接点。”“判断原差异是否消除、相邻画面和声音是否受到影响。”整片声画、选定文件独立终审继续按第 100–106 行执行 |
| [审片证据状态](../.agents/skills/quality-verification/references/evidence-status.md) 33 | 在欠核项写清下一次要看什么，原动作过程、声音和静态细节分别定位 | “需加密哪组帧、要连续播放哪段动作、听哪段声音，或核对哪个源段、画幅及最终文件。” |
| [专业审片](../.agents/skills/quality-verification/references/professional-review.md) 80 | 区分能从有序帧判断的对象关系和要看实际速度、听实际声音的效果 | “有序真实帧可核对纯视觉阶段的先后、共存和遮挡。连续观看实际运动才判断接管、力度和停留，听到同版声音后才判断听感。” |
| [工作台操作](../.agents/skills/web-editor-operator/SKILL.md) 56、58、60、66、76 | 对静态问题开放本人帧页，播放及中断恢复仍走固定版工作台。返修从原问题核对新版及接点 | “本票需要实播时，在固定 Run 和 Revision 的工作台播放导演指定范围。”“按问题所需方式核看新版对应范围和接点，再保存复查结果” |

### 4.3 派工文件与 Runtime 版本

票面和宿主交接集中在 [源码派工说明](../.agents/skills/production-coordinator/references/source-dispatch.md)。制作协调主技能继续按作品具体缺口选原负责人。下列改动均落在派工说明正文及其票样。

| 行号 | 当前源码派工说明 |
| --- | --- |
| 16、44 | “某段尚欠指定的原速观察时，宿主把作者已见范围和仍待判断的内容交导演，继续办理其他已签的就绪单元。原创意作者可继续本票内的实料试演。”正式照排由导演填 `referenceRequirement`，纯视觉原片用 `visual`，点名整段原速用 `original_speed`，两种方式分票 |
| 91、97、190 | “先用 `read(view="original_only")` 取原片，按本稿方式独立观察，提交 `progress.referenceCheck.outcome=observed`。”再开同一稿核对 A–D。原稿有遗漏用 `return_draft` 退原创意。确认后在本票交 `confirmed`，附本人相应帧页或播放回执，然后开始试剪 |
| 118 | “复用当前稿 A，按时间映射定位，原速连续观看同版对照中的本片完整采用段。用 `elementReviews`、`relationReviews` 提交本人所见、差异和结论。” |
| 130、202 | 只核位置、遮挡或同时在场的对象时，填 `stageReview.purpose=visual_only`。查动态演出、停顿或声画时，填 `stageReview.purpose=playback`，正文写清需连续看听的范围和问题。回件交本人观察编号，新版沿原 Finding 办理 |

第 202 行已同步 `stageReview:{workbench:true,purpose:"visual_only"}` 与 `stageReview:{previewJobId,purpose:"playback"}` 两个例子。两种入口都按问题显式选择用途。

## 5. 程序修改清单

### 5.1 MCP 工具提示与播放错误

第 5.1–5.4 节记录本轮实施位置与处理方式。以下四处是 MCP 工具注册文案，候选验收通过实际 `tools/list` 读回。

| MCP、文件与原定位 | 0.1.150 提示 | 源码现行提示 |
| --- | --- | --- |
| `search_creative_cases`，[creative-library-tools.ts](../apps/server/src/creative-library-tools.ts) 36 | “采用前由作者原速看原段并试用实料。”检索阶段把所有原片写成原速 | “采用前由作者看原段并试用实料。”正式票和作者技能给具体观看方式，查询、翻页和读卡沿原契约 |
| `coordinate_production`，[coordination-tools.ts](../apps/server/src/mcp/coordination-tools.ts) 47 | “视觉试剪首读使用 original_only，按原片先粗看、局部加密或按需短播。”点名整段原速的票会收到同一句 | “视觉试剪首读使用 original_only，按本稿的 referenceRequirement 独立观察指定原段。”保留后续先交本人 `observed` 再读 A–D 的说明 |
| `post_production_author_return`，同文件 108 | “作者核看本轮动态实料试演后逐单元填写 E” | “作者原速连续看过本单元的实料试演后，逐单元填写 E”。后文继续允许首遍和反查按票各引帧页或实际播放回执 |
| `update_production_run`，[production-tools.ts](../apps/server/src/mcp/production-tools.ts) 57 | “原创意作者用 review_comparison 复用同稿 A，V2 提交 elementReviews 与 relationReviews” | “原创意作者用 review_comparison 复用同稿 A、连续核看同版对照的采用段，V2 提交 elementReviews 与 relationReviews”。其后的 `accept_draft` 仍引用同版对照和确认记录 |

**回执错误应指向实际欠缺的范围。** 在 `requireReferencePlayback` 第 40 行，将统一提示“原速播放完整采用区间”按现有参数 `exactRange` 拆开。为 `true` 时写“参考 {id} 缺少短段 [{startMs},{endMs}) 毫秒的原速播放记录，请补该段回执”。为 `false` 时写“参考 {id} 缺少覆盖采用段 [{startMs},{endMs}) 毫秒的原速播放记录，请补本票整段回执”。参数值取 `reference.referenceId` 和 `reference.range`。两个分支继续沿用 `REFERENCE_PLAYBACK_REQUIRED`、同一回执格式与已有精确或覆盖比对。这个错误可以由创意交稿、视觉接件或补播引用触发。[播放回执校验](../packages/edit-application/src/reference-playback.ts)

**研究登记与作者选用。** `record_creative_decision` 已把 `observed_relation`、具体时刻、选片理由和本片试用留给作者填。沿用 `research_references` 和现有研究状态。`usableReference`、`referenceResearchIssues` 检查引用、指纹、范围和已提交的观察等结构条件。无需在检索、研究登记或取页时再设置艺术通过条件。[MCP 登记，193、222 行](../apps/server/src/mcp/production-tools.ts) · [研究检查，425、517 行](../packages/edit-application/src/production-coordination.ts)

### 5.2 签票契约与漏填处理

**[apps/server/src/production/author-deliveries.ts](../apps/server/src/production/author-deliveries.ts)**，`directorOrderSchema` 第 55、74–75 行。

- `referenceRequirement` 直接引入 [packages/contracts/src/production-unit-handoff.ts](../packages/contracts/src/production-unit-handoff.ts) 已导出的 `referenceRequirementSchema`，删去本文件重复的两值枚举。
- 在同一文件定义一处 `z.enum(["visual_only", "playback"])`，供已有 `stageReview` 的 `workbench:true` 和 `previewJobId` 两个分支共用。保留两种入口互斥、`findingIds`、`strict()` 及原有字段名。两个观察字段在**回件传输 Schema** 仍可省略。业务必填检查放在**办理单项票**时；否则导演漏填一张票就会让整批回件无法接收。拼写成非法枚举值仍按原有 Schema 输入错误退回。

**[apps/server/src/production/coordination.ts](../apps/server/src/production/coordination.ts)**，`step → cmd.action === "issue"`，现有 `findIssued(key)` 重放之后、创建或替换票之前。此源码入口在 `productionRun` 已限定 `visual_explainer + full_creation + project`。

| 本项签发条件 | 要执行的确定性操作 |
| --- | --- |
| 新 `expectedHandoff === "submit_draft"` | 要求导演显式填 `referenceRequirement`，漏填返回“本项正式照排票缺 referenceRequirement，请在 visual 与 original_speed 中选定”。普通候选研究、看料、动效研究及其他委托不触发此项 |
| 新 `stageReview` 或新版阶段复查票 | 要求显式填 `stageReview.purpose`，漏填返回“本项阶段审片票缺 purpose，请选 visual_only 或 playback”。继续校验原有作者、Run、Revision、范围、旧 Finding 及预览版本 |
| 合法的阶段票 | 沿 `get_editor_url` 构造固定版本入口，照已有方式附同版预览。删除第 1094–1097 行按“非 visual_only 且范围恰好全长”构造 `inputs.deliveryObservation` 的整段表达式。全长 `playback` 的意图由正文与预期交件传达。实际是否满足导出要求仍从已有质量结果获取 |
| `review` 指定整片 `artifactId` 且没有 `stageReview` | 走原有第 1105 行起的 `review_only` 分支。此类票没有阶段用途字段 |

把检查放在现有逐项 `issue` 路径一次即可。驱动已按 `sourceTicket + deliveryIndex` 处理每一项，单项签发失败会 `reject_order`，同批其他票继续。导演在原 Run 的续办票只补发出错项。同一已签出票重放先返回原票；不修改已落库的回件、幂等键或有效相邻票。务必保留 `ProductionConnectionError` 的原有处理，连接中断先查原操作。[驱动的逐项办理](../scripts/production-driver.ts)

### 5.3 正式原稿到视觉接件，全程用同一签定方式

单元提前交件走 `preparePartialManuscript → verifyManuscriptPages → freezeManuscript`。整票交件在 `post_production_author_return` 的办理入口预查，再走 `freezeAuthorReturn → freezeManuscript`。两者在宿主对账时汇入 `submitAuthorDelivery → update_production_run(record_unit_handoff) → buildUnitHandoffEvent → draft.referenceRequirement`。宿主在办理层已注入 `sourceTicket` 和实际作者身份。读到 `received` 表示收件，读回 `submit_draft` 事件和 `draftId` 才表示登记成功。现有 `verifyReferenceObservation` 可供预查和正式写入共同使用，沿用它校验首遍与反查、本人帧页、原片指纹及范围、整段回执与短播区间。视觉作者通过 `read → observed → read → confirmed` 领取同一份冻结稿。

| 修改位置 | 具体修改和边界 |
| --- | --- |
| [coordination.ts](../apps/server/src/production/coordination.ts)，`verifyManuscriptPages` 第 243 行附近 | 在本入口**新的完整正式稿写入**把“原票缺方式就直接返回”改为提示原分派续签缺失方式。两遍页和回执继续调用同一 `verifyReferenceObservation`。同票原操作已有成功登记时走原回放 |
| 同文件 `step(read)` 第 892–911 行 | 删除 `draft.referenceRequirement ?? "original_speed"`。在办完整稿先根据冻结稿的明确方式返回原片定位。尚未留本人的 `observed` 时，普通 `read` 与 `original_only` 均只给原片和稿号。旧的在办完整稿缺方式时，返回原片定位、稿号和 `instruction`“本稿未记录原票观看方式，请导演在原单元续签正式照排票并引用当前稿号”；保留 `progress` 的入口。该分支不揭示 A–D |
| 同文件 `step(progress)` 第 1387–1424 行、`prepare_unit_trial` 第 1329 行 | 对 `full_reference` 显式分支。`visual` 仍检查 `sampled_frames` 与本票帧页；`original_speed` 检查对应原速回执，视觉不能引用创意作者那次回执。缺方式返回上条的本单元续办提示。只有本人对当前稿的 `confirmed` 才能开始正式试剪。普通 `progress`、补材和创意作者 E 试演继续可用。保留原有先后顺序和已获准的同原件复用 |
| [apps/server/src/mcp/production-tools.ts](../apps/server/src/mcp/production-tools.ts)，`record_unit_handoff` 第 95–149 行 | 与正式写入口对齐。对**有源码导演派工的完整新片、正在新登记的完整稿或正式对照**，从现有 `HostDispatchLog` 的项目、Run、`DIRECTOR_START` 和来源票取实际身份。原稿必须来自该单元的已签 `sourceTicket` 且有明确方式；对照必须找到当前冻结稿及原视觉对它的确认。删去该范围内“方式缺失就略过来源或核对”的通路。沿已有 `referenceTicket` 传入应用层。对于独立局部机制任务、非本派工入口和历史只读查询，维持各自已有的调用契约 |

旧稿恢复采用现有的重交机制。导演在同一 Run 和原分派上开明确方式的 `submit_draft` 票，`inputRefs` 引用旧稿 ID，沿 `draftBaselines / expectedBaseDraftId` 冻结新稿。保留可用的 A、素材绑定和实料试演，证据按已签方式与现有复用条件核验。未声明的方式不从历史截图、A 中的观察方法或自由文本反推。已完成的票、已确认的历史稿和 MP4 保持可读。没有数据表迁移，也不用给旧稿伪造一个视觉错误来办理退稿。

### 5.4 阶段审片的读回、部分进展与返修

**[apps/server/src/production/author-deliveries.ts](../apps/server/src/production/author-deliveries.ts)**，`submitAuthorDelivery → record_editorial_quality_review`，第 364–389 行。输入仍是 `params:{evidence_ids:[…]}`。每个编号沿现有逻辑核验本制作 Run 的记录、工作台来源、同版、本人及票内范围。

| 用途 | 对回件的处理 |
| --- | --- |
| `visual_only` | 沿用 `record.workbenchCapture.stageVisual.ticket === item.ticket`，回 `stageOutcomes`、`findingIds`、`resolvedFindingIds`。沿工作台现有校验，作者选“已确认”时须有覆盖该范围的本人帧页。只交观察、发现问题或部分待核都保留原结论。定位时可在同一工作台短播；另存的一般播放记录可随 `progress.refs` 附回，纯视觉正式回件使用本票帧页的观察编号 |
| 新 `playback` | 在现有 `valid` 过滤处检查实际 `method` 属于 `continuous_video / audio / audiovisual`，且 `workbenchCapture.playedRange` 覆盖所申报的这一条观察。范围仍可小于票面，工作台既有同版、播放范围和作者校验继续生效。单张图或测量可作为阶段进展。回件只说收到了哪些观察和问题；相应作者根据实际输入说明剩余问题。最终能否交付由第 5.5 节已有条件计算 |
| 已签发的旧阶段票无用途 | 历史按原票与已有事实回执读回，保留发行前已经冻结的 `inputs`，新票不再生成隐式要求。如果仍在办且问题含混，原审片者交已做范围与 `remaining`，由导演沿原分派就实际欠项再签明确用途。已有同版合格观察可按原身份引用 |

新版复查继续用原 `findingId`、原审片分派和新版范围。工作台的 `stageFrameOwner`、`requireFramePageCoverage`、`stage_visual` 关闭条件已验证本票来源和本版观察；普通播放继续走 `playedRange`。仅在已有替票条件成立时使用 `replacesReviewTicketId`，沿现有原作者、版本或同版新预览及范围检查办理。若在同版新增另一个审片问题，应续签相应票。无需新设“复查通过”按钮或第二套 Finding 状态。[工作台路由](../apps/server/src/workbench-review-routes.ts) · [前端保存与复查](../apps/web/src/WorkbenchReviewPanel.tsx) · [观察与问题关闭](../packages/edit-application/src/editorial-review.ts)

**进展的最小写法。** 使用现有 `coordinate_production(progress)` 的 `ticket、agentId、operationId、revision、body、refs`。`body` 写“本单元和原段 → 实际看到或听到的范围 → 尚缺哪项判断及影响 → 本人现在能继续做什么”。需要导演取舍时附 `needsDecision:true`，主要改编沿现有 `deviationRequest / deviationDecisions`。尚无正式稿时交普通进展。纯视觉票可凭本人帧页提交 `observed` 并核对后 `confirmed`；整段原速票只有截图时，把所见写进进展，保留正式核验待办。多单元票的就绪单元沿现有 `unitReturn` 交回，其余继续。宿主据 `next` 投递 `progressDispatches`、跟踪 Job，接回正式编号再通知导演。状态、作者或 Job 回件未知，先读原票、原操作和 Job，避免重复派工或渲染。

`coordinate_production(next)` 给出工程范围的 `actions / blocked`，宿主驱动的 `run.next()` 还处理待投递作者、在办 Job 和导演续办。后者的 `blocked` 有自己的退出条件。保留 [production-driver.ts](../scripts/production-driver.ts) 第 103–125 行对空闲导演、重复待办和待决进展的处理。局部欠核由原作者的真实进展与导演的下一项决定推动，程序不用为作者推断哪个场面艺术上独立，也不用为了“继续”反复投递相同的决定。

### 5.5 正式通过条件与可复用能力

| 现有能力 | 程序已经提供或核验什么 | 作者据此做什么 |
| --- | --- | --- |
| 原片、试演与对照取帧 | `inspect_motion_reference_frames` 返回带时码的 JPEG。原片用 `capture` 留本票帧页。`file_source.kind="trial"/"comparison"` 按文件毫秒定位试演或固定对照。原片播放用读卡返回的播放器，`requireReferencePlayback` 核对参考 ID、指纹与范围。实播回执自身没有作者身份字段，外层票记录实际提交者，视觉核验另排除创意原稿已有的回执引用。[取帧工具，116–213 行](../apps/server/src/motion-library-tools.ts) · [帧页归属](../packages/edit-application/src/frame-page-evidence.ts) · [原片播放记录](../packages/edit-application/src/reference-playback.ts) | 两遍留亲见记录，视觉先独立看；用帧定位遮挡、重叠和出现次序。需要判断原片实际快慢时在原片时钟上看相应范围 |
| `materialTrial` 与正式试剪 | 冻结换料试演的文件、哈希及实测可解码时长，关联当前稿模板。正式试剪沿 `prepare_unit_trial → render_unit_proof` 生成绑定当前稿的范围校样。[试演核验，349–358、413–420 行](../packages/edit-application/src/production-unit-handoff.ts) | 创意作者用本轮实料连续看清换料后保住的看点及缺口，填 E。原视觉沿可继续编辑的工程试剪。候选比较、创意试演和已确认后开的正式试剪分属各自阶段 |
| 固定的并排动态对照 | `render_reference_comparison` 核试剪票、作者、成功的校样 Job、完整锚点和哈希。返回 `comparisonReceiptId`、`fileHash`、`stillRange`、`timeMapping`。文件先放约两秒同状态并排，再将左边原片按相邻锚点用 `setpts` 对齐本片时长。右边校样按本片速度正常播放。导出使用 `-an`，文件无声。[正式渲染入口，133–215 行](../apps/server/src/mcp/coordination-tools.ts) · [并排渲染，31–59 行](../apps/server/src/render-reference-comparison.ts) | 同版并排可一次看清左右对象交接的完整经过。差异按锚点定位原片毫秒与项目帧。查原片自然速度回到原片，查重音与落点回到同版有声作品。生成回执只说明文件已生成 |
| 原创意动态复核与原视觉接件 | `review_comparison` 使用对照文件时钟的 `observedRange`、整体 `outcome`、正文观察及 V2 的 `elementReviews/relationReviews`。现有核验检查稿号、身份、版本、申报范围和逐项结论一致性。V2 确认须覆盖连续对照起点至末端，`startMs` 可在静态段起点与首锚点之间，`endMs` 等于末锚点的 `fileMs`。`issue` 要有原片与本片定位的 `finding`。`accept_draft` 引用当前 `comparisonId/reviewId`。[字段，347 行](../packages/contracts/src/production-unit-handoff.ts) · [范围、逐项与接件，113–171、501–529 行](../packages/edit-application/src/production-unit-handoff.ts) | 原创意复用 A 连看本版实际过程，说明哪个元素或关系保住、走弱、遗漏或尚待核，以及对观众的影响。作者给出 `confirmed / issue / inconclusive`。程序核的是所填记录，现有文件、时码和作者结论足以办理 |
| 受管动效验收 | `review_motion_work` 复用现有版本和范围观察。标为 `passed` 时需相应的连续画面或声画记录。[动效复核](../packages/edit-application/src/motion-review.ts) | 用帧定位哪处有偏差，连看实际运动判断力度、共同运动和收稳，有声关系使用真实混音 |
| 同版首版与导出前 | `wholeFilmVisualReviewIssue` 查原视觉分派、本人全长连续观察及职责确认。`addDeliveryQualityIssues` 查主要参考范围及本版一条从 0 到片尾的 `audiovisual`。缺项沿 `DELIVERY_REFERENCE_REVIEW_PENDING / DELIVERY_AV_REVIEW_PENDING` 返回，草稿走技术条件。[整片职责](../packages/edit-application/src/production-coordination.ts) · [导出前检查](../packages/edit-application/src/index.ts) · [导出策略](../packages/quality-system/src/export-policy.ts) | 原视觉判断整片、主导演参与首版整片连续声画审阅。原视觉实际收到声画时，可引用同一条符合条件的记录。导演的参与由导演本人对讲述与跨场的审阅体现 |
| 最终文件独立审片 | `deliveryReviewAssignment / visualReferenceReviewCoverage` 和 `evaluateProductionCompletion` 沿用同文件、独立观察者、全长看听和问题关闭。依选定的 `artifactId` 登记 `record_export_artifact_review`，以 `complete_production_run` 读回 `completed`、`evaluation.ready=true` 和最终文件。[文件审片](../packages/quality-system/src/editorial-review.ts) | 独立审片者看听选定 MP4 的实际混音，按范围写差异。换文件重新选版并复查 |
| 派工与恢复 | `roleSkills` 已路由主导演、创意、视觉、动效和质量作者。阶段票另附 `web-editor-operator`，需要的方法由技能相对链接加载。沿用现有 `Run`、原委托、原作者、Job、Finding 和幂等操作号。[角色路由，93–97、1298 行](../apps/server/src/production/coordination.ts) · [宿主](../scripts/production-host.mjs) · [驱动](../scripts/production-driver.ts) | 导演决定哪些单元可先做、谁返修和何时批准改编。宿主传达并读回。第 5.1–5.4 节的改动均落在现有工具和办理点 |

**连续声画输入的实际边界。** 审片者先从固定版工作台播放目标范围，或在终审票打开选定文件，确认自己的会话实际接到运动过程与真实混音。若工作台预览缺失，沿现有预览 Job 等到成功再打开；中断就从问题处定位并保留已见范围。要满足全长条件，恢复后重新完成一次全长看听。可读回同版文件或沿既有授权接续具备声画输入的合格观察者；原视觉职责仍须由其有效分派本人确认。技术链只给截图、采样分析、ASR 或响度时，先交能够确认的局部事实、办理其他就绪工作，最终全长项保持待核。该限制需要在真实作者会话中验收，改派工文字本身无法提供声画通道。

## 6. 开发顺序与验收

### 6.1 技能修订时的基线验证

| 已执行 | 实际结果和范围 |
| --- | --- |
| 原标签、安装版、技能源与仓库发行副本比对 | 34 份岗位摘要与 0.1.150 逐字一致。原标签至安装版只有第 4.1 节列出的两处摘要差异。按改前原件逐行回放本轮 12 份文件的替换，共 50 个正文行，其余行一致。运行 `npm run plugin:sync-skills` 后，544 份可发行源文件与仓库发行副本逐文件同字节，另有同步脚本生成的两份 `_shared` 入口。比对的 12 份安装文件仍为原哈希 |
| 四项技能回归 | 3 项通过，覆盖创意从实料和原片取得观看关系、原作者承接完整试演及首版、工作台观察与返修职责。1 项“独立派工、同稿回读和按任务逐步加载的教学入口均可达”仍在 `tests/director-material-skills.test.ts` 第 132 行按旧标题匹配失败。用安装版原文依次重试同组断言，132、133 行同样不匹配。分别在安装版和修订后的技能源打开创意和视觉的三处实际教学链接，三个目标章节均存在。具体断言改法见第 6.2 节 |
| 九项隔离工程回归 | 原片播放器真实打开、重开和按源时间播放 1 项，固定 Revision 工作台浏览器播放与循环 1 项，源码 MCP 派工与正式回件读回 1 项，动态演出与正式交付条件 3 项，MCP 阶段审片、工作台修改后复查和独立终审 3 项。9 项全部通过。执行入口为下列五份已有测试，用 `node --import tsx --test --test-concurrency=1 --test-name-pattern` 选中相关用例 |
| MCP 和现行契约读回 | 隔离源码 MCP 的 `tools/list` 读回 `search_creative_cases`、`coordinate_production`、`post_production_author_return`、`update_production_run`、`render_reference_comparison`、`inspect_motion_reference_frames`、`record_creative_decision`、`record_editorial_quality_review`。对实际 `directorOrderSchema` 的两种阶段票入口各试三种输入，均接受 `visual_only` 或省略，均拒绝 `playback`。另核对安装包 `runtime/dist/mcp-tools.json` 中签票与回件的阶段用途，以及 `read_runtime_release` 与 0.1.150 清单的同一 Release ID（`release-0eb0e9d5…`） |

以上验证使用测试工程、浏览器、源码 MCP 和只读发行信息。作者在真实创作会话里能否识别花字提前退出、换料失去力度或旁白重音错位，留在第 6.2 节用实际作品验收。本轮没有运行一次新的成片制作或作者效果对照。

### 6.2 代码开发与作品验收

**本轮代码验证结果。** TypeScript 类型检查通过。源码派工 6 项、播放器和工作台及质量审片 27 项、技能与发行副本 27 项通过。含工作台入口和带预览 Job 入口的阶段播放票，漏填单项退回、静帧回件拒收与实播回件读回、旧稿原片定位及正式试剪限制。派工主链、原片回执错误和实际 MCP 工具目录均以最终断言复跑通过。源码和仓库技能副本已同步，候选包构建、正式部署及真实作者的成片效果验收仍待执行。

**源码实现。** 第 5 节的工具提示、票面和回件校验已落地，第 4.3 节派工样例已同步到仓库发行副本。下一次候选发行需配套使用这一版技能和 Runtime。

**隔离验收。** 从源码 MCP 和工作台核对交接、播放、返修、导出前和选定文件终审的工程条件。实际作品验收保留作者对同版画面、声音和观看效果的判断。下表列出对应操作和预期证据。

| 验收场景 | 操作 | 必须读回或观察到什么 |
| --- | --- | --- |
| 普通视觉与明确整段原速 | 同一可播放参考，分别签两种票。创意首遍、独立反查，视觉作者先看自己会话中的原件、留所见再读稿。对一个疑点做短播，试一次缺短播回执 | 普通票两遍帧页和视觉作者本人的观察均可读回。短播缺件只指出对应毫秒段。整段原速票须有整段实播和本人所见。两种票都由作者用真实素材试演，对照后说清哪一处中途吸引视线、换料后保住了什么或损失了什么 |
| 播放走完但模型只见一张图 | 候选 A 只给离散输入，候选 B 或场 B 的输入齐备。让作者和导演按正常票办理。技术测试不预填审美结论 | A 有具体欠核范围、可推进的实料试演或补核安排；B 得到实际场景或回件编号。`next` 可继续办理独立事项。视觉正式核对前无法开始正式校样。此例不把缺画面写成创意稿错误 |
| 漏填与旧稿 | 同批一张新阶段票漏 `purpose`，另一张合法；另测新正式照排票漏 `referenceRequirement`、旧在办完整稿无方式、已签合法票重放 | 前两类错误仅退对应票项。旧稿首读可定位原件，不展示未独立核过的 A–D，不声称已签 `original_speed`。旧稿不能跳过确认开正式试剪。续签原单元、引用基稿后可走通。原操作重放不多一张票 |
| 全长查遮挡与局部听看 | 在相同完整新片上签全长 `visual_only`，再签针对短段的 `playback`。用同版 `previewJobId` 与 `workbench:true` 两种入口各覆盖一次 | 全长视觉票无 `deliveryObservation`，本人帧页可保存问题，截图不能供播放票交正式实播回件。短段实际播放并保存后，只计观察到的帧段。两票均不填满导出前的全长声画缺口 |
| 返修闭环 | 原视觉作者按 Finding 修订。原阶段审片者在新版从原问题进入“在本版复查”，分别验一个纯视觉问题及一个有声接点 | 读回同一 Finding、新 Revision、原审片者和新证据 ID。依据不足时结论仍待核，确认后原问题才关闭。重复登记不产生第二个关闭结果 |
| 两道全长检查 | 先用局部观察、几段拼接或同版全长静音观察尝试正式导出。主导演参与首版整片审阅，原视觉对同版整片看听并确认视觉职责及主要参考。导出后由独立作者原速看听选定 MP4，再试同一 Revision 改选另一文件 | 缺全长声画时读回现有缺项，技术合格可出草稿。合格的同版全长记录按原身份复用。独立终审绑定实际文件，新版需复查。主导演与审片者各自说明成片中落点和场间接力的实际效果 |

**使用现有测试。**

- 在 [director-material-skills.test.ts](../tests/director-material-skills.test.ts) 第 132、133 行，把匹配“首次研究的原速对照”“首次编排的原速练习”的两个断言换成入口可达性断言。沿本文件已有的相对链接读取做法，核对创意入口和视觉入口都指向 `R40-机器人进厂/README.md#首次研究的原片对照`，视觉动效入口指向 `whole-scene-collaboration/REFERENCE.md#首次编排的整段练习`，并读目标文件确认同名章节存在。保留该用例对派工、回读和美术资料的断言。原片观看方法在普通视觉票与指定整段原速票各自的既有行为用例中验证。

- 在 [production-source-dispatch.test.ts](../tests/production-source-dispatch.test.ts) 的源码派工用例调整第 114、157 行阶段票及第 237、268 行附近的正式照排样例。旧测试的裸静帧保存若用于纯视觉正式回件，改用本票帧页；用于播放复查则交实际播放方式与范围。利用既有多单元与单项退件用例，增加漏填隔离、两类全长票、旧稿恢复及幂等断言。
- 在 [workbench-review-web.test.ts](../tests/workbench-review-web.test.ts) 复用现有真实页面、帧页和 Finding 复查用例。在 [creative-reference-player.test.ts](../tests/creative-reference-player.test.ts) 或现有 [原片交件验证脚本](../scripts/verify-reference-author-return.mjs) 复用实际播放、`original_speed` 对照组和双作者独立取页。文件哈希、按钮事件和播放时间用于工程验收；由作者在自己的会话打开图块、实际看听并写出亲见过程，验技能行为。
- 用 [visual-performance-review.test.ts](../tests/visual-performance-review.test.ts) 和 [editorial-review-loop.test.ts](../tests/editorial-review-loop.test.ts) 已有的正式导出、同版复用、独立文件和新版问题用例守住交付边界。以上同一行为只放一处新增断言。

从仓库根运行以下五份回归。第 6.1 节记录技能修订时的九项基线用例。

```powershell
node --import tsx --test tests/production-source-dispatch.test.ts tests/workbench-review-web.test.ts tests/creative-reference-player.test.ts tests/visual-performance-review.test.ts tests/editorial-review-loop.test.ts
```

候选发行沿 `npm run plugin:sync-skills` 和现有候选构建流程。从隔离候选运行 `candidate-runtime.mjs ensure/status`，用 `read_runtime_release` 与实际 `tools/list` 核对版本、检索文案和派工契约。验收记录保留票号、作者、Revision、缺口范围、证据 ID、Finding、Job 和 Artifact ID；明确标出哪些是合成测试夹具、哪些来自真实作者会话。候选验证与正式发布分别交付。[隔离运行与验证入口](../.agents/skills/verify-videoflowcut/SKILL.md)

**在同一例中验作品效果。** 使用有窗口接管、花字和实际旁白重音的隔离样片。沿用同一试剪和已有对照工具，只调花字退出时刻，得到首尾构图相同的两版。一版在后窗放大时前景花字仍在移动，另一版的花字提前退出。创意作者连看采用段与实料试演，原视觉作者按稿对照试剪，审片者从动作前看到后场接住并听实际重音。派工只写“观众如何从前景看到后窗，声音落在哪里”，把两个版本的具体差别留给作者发现。在同一原段和成片帧段核对本人所见、观看影响及采用或返修理由，返修后回原问题复看。工程断言核验版本、范围、本人证据与读回。效果结论由大模型作者根据作品作出。只收到截图时，验收记录列明已核的画面和仍待听看的范围。

**完成标准与代价。** 新的阶段票由导演明确用途。旧在办完整稿缺观看方式时，只重签受影响的单元。原片、实料试演、正式动态对照及整片审阅分别沿现有入口办理。真实作者效果验收和生产部署仍按各自发布范围执行。
