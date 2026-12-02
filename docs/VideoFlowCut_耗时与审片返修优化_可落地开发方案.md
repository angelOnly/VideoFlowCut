# VideoFlowCut 制作耗时、审片返修与渲染稳定性优化开发方案

- **基准仓库**：`angelOnly/VideoFlowCut`
- **分支/提交**：`main` / `a422667fa143c411fa6db1f9b18010ea423957d0`
- **证据包**：`deliveries/20261202-把工作交给AI之后-耗时证据包/`
- **目标**：保持本轮已验证满意的创意照排、真实素材组织、连续运动和场间接管，不以降低效果换速度。

## 1. 开发原则与职责边界

### 1.1 大模型与程序的职责

**所有创意和效果判断由大模型完成；程序只做确定性、重复、可验证的工作。**

| 工作                                                       | 负责人                   |
|:-----------------------------------------------------------|:-------------------------|
| 判断画面是否好看、节奏是否成立、素材是否有吸引力           | 大模型专业作者           |
| 参考选择、参考迁移、视觉关系取舍、返修方案                 | 创意作者/视觉作者/主导演 |
| 判断是否换料、是否接受降级画面、是否改变冻结模板           | 对应专业作者/主导演      |
| 帧范围、Revision、哈希、资源存在性、ID有效性、范围相交校验 | 程序                     |
| 派票、登记回件、跟踪Job、缓存、渲染、故障诊断              | 程序                     |

程序不得自动给画面打分、选择参考、决定删减视觉关系、判断图片是否”不重要”、自动换素材或替大模型作出返修决策。

### 1.2 不可突破的质量边界

- 继续由视觉作者直接编写 HTML/CSS/GSAP；工作台不接管动效制作。
- 不减少创意研究、完整参考照排、原片逐元素替换、真实素材验证、连续运动、场间接管和独立复核。
- 不把 HTML/GSAP 转换成传统时间线工程。
- 不新建第二套播放器、时间线、任务队列、局部渲染或质量报告系统。
- 不静默删图、删帧、冻结整帧或缩短时长。
- 整片连续声画最终审查优化按用户决定不纳入本轮。

## 2. 证据基线

本轮证据包记录总历时 **9小时45分04秒**；首校样至五场方案采用 **6小时27分50秒**；139条后台作业区间合并去重约 **1小时30分49秒**。共有21份正式原稿、15次动态对照、14次对照复核、7次退稿；32条派票/交件错误中13条与输入版本变化或过期有关。两次成功全长画面渲染约15分47秒、15分54秒。

机柜 `[706,731)` 的25帧局部校样约36.2秒，校样复用登记约0.7秒，证明现有局部范围能力可用。

图片错误为 Chromium 图片元素 `image.decode()` 的 `EncodingError`，有初始化阶段和第17帧失败；日志没有指出具体 IMG/slot。现有证据不能证明原始图片存储损坏，也不能证明视频素材损坏。R177/R186 视频绑定一致，f809隔离视频帧复查成功，最终通过调整图片图集/slot组织后完整渲染成功。

证据来源：

- `deliveries/20261202-把工作交给AI之后-耗时证据包/analysis.md`
- `logs/durations.json`、`logs/jobs.jsonl`、`logs/render/*.json`
- `evidence/technical-notes.md`
- `evidence/frame17-inputs.json`
- `evidence/cue-bindings.json`

注意：日志没有完整记录每位作者的活跃工时，因此不能把”总历时减后台Job时间”全部认定为等待。

## 3. 优化一：播放器分工与工作台定位

### 3.1 已有能力，优先复用

**工作台**

- `apps/server/src/mcp.ts`：`get_editor_url`、`focus_editor_object` 已支持固定Revision、frame、from_frame/to_frame、Scene/Item/EffectCue。
- `apps/web/src/App.tsx`：已读取定位参数并调用 Remotion Player `seekTo()`。
- `apps/web/src/TimelineEditor.tsx`：已有时间线拖动定位。
- `.agents/skills/web-editor-operator/SKILL.md`：已有定位确认、实际播放和证据记录要求。

**创意库播放器**

- `references/motion-cases/skillry/reference-player.mjs`：已有播放/暂停、0.25/0.5/1倍速、循环选段、设置起止点、显示当前位置、复制选段链接。
- `references/motion-cases/skillry/tools/reference-preview.mjs`：链接已有 `startMs/endMs` 半开区间。
- `references/motion-cases/skillry/tools/creative-library.mjs`：已有 `frame_times_ms`、`clip_frame_times_ms`、`clip_source_offset_ms`。

### 3.2 职责

| 工具          | 职责                                          |
|:--------------|:----------------------------------------------|
| 普通MP4播放器 | 整片连续观看，快速发现问题                    |
| 工作台        | 本片固定Revision、帧/范围/对象/轨道定位       |
| 创意库播放器  | 原片参考播放、时间/帧定位、逐帧研究、循环选段 |
| 视觉作者      | 原工程直接制作和修改HTML/GSAP                 |

### 3.3 程序修改

**`references/motion-cases/skillry/reference-player.mjs`**

- 保留现有播放器。
- 增加输入毫秒/时间码跳转、已知源FPS时输入帧号跳转、前一帧/后一帧按钮。
- 帧步进使用源视频FPS；FPS未知时不得把项目FPS冒充源FPS。
- 完整原片/切片切换时保持原片绝对时间；切片本地时间需按offset换算。
- 保留 `source_sha256` 校验和选段链接，不新增自动选段或审美评分。

**`apps/server/src/mcp.ts`、`apps/web/src/App.tsx`**

- 不新增工作台定位工具，复用 `get_editor_url`/`focus_editor_object`。
- 确保审片链接固定Revision；新Revision只提示，不静默替换当前审片版本。
- 定位完成至少以URL参数、Timeline高亮、Inspector对象ID、当前帧中的两个信号确认。
- 过期seek结果不得覆盖最新目标；拖动时合并过期请求。
- 工作台卡顿时用普通MP4看整片，发现问题再打开工作台定位。

**`apps/web/src/TimelineEditor.tsx`**

- 只补定位/拖动请求节流和可访问定位，不重建时间线。
- 不将播放头每次移动都变成新的工程Revision或渲染Job。

### 3.4 技能修改

**`.agents/skills/web-editor-operator/SKILL.md`**：在”证据记录”前增加：

```markdown
## 审片工具分工与定位

整片连续观看优先使用当前版本的普通 MP4 播放器，快速从头到尾发现节奏、字幕、素材和场间问题。工作台不承担所有整片播放，也不是视觉作者编写 HTML/GSAP 的制作入口。

发现问题后记录当前 Revision、成片时间/项目帧号、实际现象和可能涉及的对象；不确定的对象标待定位。随后使用 get_editor_url 或 focus_editor_object 固定 Revision，传入已确认的 frame 或半开范围 from_frame/to_frame。打开后至少用两个信号确认定位正确，再播放问题前后范围。

原片参考使用创意库播放器。按原片时间/毫秒定位；源 FPS 已知时才按源帧号定位。切片本地时间必须换算回原片绝对时间。本片项目帧号与原片源帧号不得混用。

工作台只负责审片、定位和已有持久化控件支持的修改。HTML/GSAP 内部问题交回原视觉作者沿原工程修改。工作台卡顿时不要重复提交相同定位请求，先用MP4完成整片观看，再按具体问题打开单个固定范围。
```

**`.agents/skills/motion-case-library/SKILL.md`**：在原速观看说明后增加：

```markdown
### 原片定位与逐帧观察

创意参考原片使用资料库现有播放器。先按卡片原片范围打开，再通过时间/毫秒定位；源视频FPS明确时才使用源帧号及前后逐帧控制。切片本地时间必须换算回原片绝对时间，并在记录中同时保留两者。

逐帧用于确认入口、关键中途、结果和接管边界；判断连续运动仍须原速连续观看完整采用区间，不能用几张关键帧代替动态观察。
```

### 3.5 验收

- 创意库播放器能输入时间定位；源FPS明确时能输入帧号和逐帧前后移动。
- 切片/完整原片切换不产生时间偏移。
- 工作台能从问题记录打开固定Revision和目标帧范围。
- 整片观看不依赖工作台。
- 视觉作者仍直接修改HTML/GSAP。

## 4. 优化二：局部返修闭环

### 4.1 已有能力

- `apps/server/src/mcp.ts`：`render_preview_range`、`inspect_composed_frames`。
- `packages/edit-application/src/motion-range-replacement.ts`：
  - `motionRangeExpectation()`读取原Revision的Cue/作品范围；
  - `checkMotionRangeCompatibility()`检查画幅、FPS、完整时长、帧网格和素材覆盖；
  - `replaceMotionRange()`拆分前/替换/后段，检查声音事件并登记dirty range。
- `quality-verification/references/technical-delivery.md` 已说明工作台观察、局部预览和静态帧检查。

### 4.2 缺口

全长预览后才发现三处字幕叠印，修改后又跑了1618帧全长渲染。局部替换不是任意HTML源码编辑器，也不保证所有修改只影响局部；全局字体/样式/素材绑定/声音/时钟变化可能扩大脏区。

### 4.3 目标流程

```text
普通MP4整片观看
→ 大模型发现问题并记录时间/帧/现象
→ 工作台固定Revision定位Cue/Caption/轨道
→ 主导演交给原视觉作者
→ 视觉作者直接修改原HTML/CSS/GSAP
→ 程序按依赖计算dirty range
→ 复用render_preview_range生成局部预览
→ 专业作者判断效果是否成立
→ 检查修改范围和前后接点
→ 必要时扩大范围；最终版本再整片复核
```

### 4.4 程序修改

**`apps/server/src/mcp.ts`**

- 复用现有 `render_preview_range`，不新增局部渲染工具。
- 核对返回/读回是否能确认固定Revision、目标Work/Cue、半开帧范围、Job状态、输出路径/哈希和错误诊断。
- 已有字段不重复新增，只补调用方读回。

**`packages/edit-application/src/motion-range-replacement.ts`**

- 保留现有函数和兼容性检查。
- 增加测试：局部替换后总帧数不变；前后source时钟连续；跨替换范围的持续音效事件正确处理；前后接点纳入复核；新Revision不能继承旧版审查通过证据。

**`apps/render-worker/src/motion-job.ts`**

- 检查局部预览缓存键是否覆盖Work/definition hash、图片/视频/字体绑定哈希、帧范围、引擎版本、画幅/FPS和渲染参数。
- 缺项补齐；固定输入与范围相同才可复用，依赖变化必须重新生成。
- 不把工作台显示一帧当成预览文件已生成。

不新建脏区算法；优先复用现有 ImpactReport.dirtyRanges、motionRangeExpectation 和 replaceMotionRange。只有实测发现依赖漏追踪时才补对应依赖和测试。

### 4.5 技能修改

**`.agents/skills/visual-treatment-planning/SKILL.md`**：新增：

```markdown
## 局部返修：沿原工程修改，不重做整片

发现问题后核对当前采用稿、Work/definition hash、Revision和问题帧段。工作台用于定位实际Cue、素材、字幕、轨道及前后接点，不是HTML/GSAP的替代制作环境。

视觉作者判断问题属于参考理解、视觉设计还是实现偏差，并决定具体修改方案。涉及冻结参考关系时继续遵守“已采用创意模板的修改权限”。

HTML/CSS/GSAP内部问题沿原源码工程直接修改，保留原作品完整根时钟、总帧数、素材绑定和连续运动。不要为了局部修复把整场改成互不相关的片段。

提交新版本后，先对照原问题范围生成局部预览，再检查前后接点、相邻素材、字幕和声音。若影响全局样式、字体、素材绑定、作品时钟或跨场依赖，按实际影响扩大预览范围；不能为了省时强行限制在原问题几帧内。

记录原Finding、新旧Work版本、修改范围、实际预览范围和复核结果。程序只提供依赖和范围校验，不判断视觉是否成立。
```

**`.agents/skills/quality-verification/SKILL.md`**：第5节问题定位后替换为：

```markdown
整片连续观看优先使用普通MP4。发现问题后记录Artifact/Work、Revision、成片时间、项目帧段、对象、实际所见和影响；需要定位工程对象/轨道时再打开固定Revision工作台。

HTML/GSAP内部问题交原视觉作者沿原工程修改。修改后使用现有render_preview_range生成受影响范围预览，播放问题范围和前后接点。全局样式、素材绑定、时钟、声音或跨场关系变化时，按真实依赖扩大复核范围。

新版复查必须关联原Finding、新Revision、实际预览/工作台观察证据和复核范围。旧版证据不能自动证明新版通过。
```

### 4.6 验收

局部返修能定位、修改、生成局部预览并复核接点；帧数/FPS/时钟不变；整片质量仍需专业作者判断，不因局部预览成功自动通过。

## 5. 优化三：图片完整性、解码诊断和受控恢复

### 5.1 已有实现与真实缺口

- `apps/render-worker/src/motion-job.ts`：读取绑定图片并核对SHA256。
- `apps/render-worker/src/motion-images.ts`：检查PNG/JPEG/WebP签名；JPEG额外规范化。
- `packages/media-intelligence/src/raster-decode.ts`：已有Chromium `decodeRasterImages()`。
- `apps/render-worker/src/motion-renderer.ts`：逐帧执行 `document.images.map(image => image.decode())`，任一失败会让该帧捕获失败。

缺口：PNG/WebP没有经过与JPEG相同的完整解码预检；渲染阶段错误没有准确指出IMG/slot。

### 5.2 图片类型

`boundImages` 是静态图片：照片、网页截图、报纸/文件、透明PNG、图集等。`boundVideos` 是真实视频，走 `prepareMotionVideos()`。不得把图片 `image.decode()` 错误描述成视频第17帧损坏。

### 5.3 程序修改

**`packages/media-intelligence/src/raster-decode.ts`**

- 复用 `decodeRasterImages()`，不另建解码器。
- PNG/JPEG/WebP均完整解码。
- 返回实际宽高、MIME、解码器版本；区分格式错误、像素预算、普通解码失败和超时。
- 保留EXIF/ICC和sRGB规范化；任何格式统一转换须通过透明通道和像素对照测试。

**`apps/render-worker/src/motion-images.ts`**

- 所有绑定图片进入完整解码预检，不只检查JPEG。
- 记录slot、sourceHash、decodedHash（若规范化）、MIME、宽高、decoder、派生路径。
- 文件读取后再次核对哈希。
- 预检失败返回具体slot和阶段，不允许把无效图片当正常imageData。

**`apps/render-worker/src/motion-renderer.ts`**

- 将一次性 `Promise.all(image.decode())` 改为逐元素诊断。
- 记录帧号、IMG稳定标识、slot、资源类别、complete、naturalWidth/Height、成功/失败和异常名。
- 不记录完整data URL/Base64。
- 使用结构化错误码，例如 `MOTION_IMAGE_DECODE_FAILED`、`MOTION_IMAGE_SLOT_UNKNOWN`、`MOTION_IMAGE_DECODE_TIMEOUT`。

### 5.4 故障恢复边界

**允许的自动恢复只限同一图片的确定性恢复：**

1.  同一 `slot + sourceHash` 已有成功验证的像素缓存，缓存哈希仍匹配，可复用。
2.  本次解码失败且无同源有效缓存，不允许程序换图、跳过图片或判断图片不重要。
3.  首次出现的图片解码失败，停止受影响渲染并保留诊断，交视觉作者判断修复/换料/重组图集。
4.  不删帧、不改变FPS/总时长、不冻结整帧。
5.  若后续增加同源缓存fallback，只能作用于该图片元素，其他动画继续；必须记录异常帧段并标记为降级预览，不能自动成为正式交付。
6.  降级预览需视觉作者复核异常帧及前后动作；程序不判断是否可接受。

先完成预检和诊断，再单独评估fallback，不一次性打开静默降级。

### 5.5 技能修改

**`.agents/skills/visual-treatment-planning/SKILL.md`**新增：

```markdown
## 图片素材故障处理

图片解码错误首先是技术故障，不等于原始图片已损坏，也不等于视频素材解码失败。先读取程序返回的图片slot、源文件哈希、尺寸、格式、失败帧和解码阶段。

确认原始图片文件及哈希有效后，再判断是图片规范化、HTML图片绑定、图集组织还是浏览器解码问题。不得仅凭一次EncodingError就删除素材或改编视觉关系。

同一图片已有哈希匹配的有效像素缓存时，程序可以按确定性规则复用，并将结果标记为降级预览。视觉作者必须检查异常帧及前后连续动作。没有可靠同源缓存时，程序停止受影响渲染并交回原视觉作者，由视觉作者决定修复图片、重组图集、换源素材或调整工程。

不得为了让渲染通过而静默删图、删帧、冻结整帧或用无关素材替换主体。涉及已采用参考的主体关系时，继续遵守冻结模板修改权限。
```

### 5.6 验收

损坏PNG/JPEG/WebP能在预检阶段定位；运行时能定位具体slot/IMG/帧；日志不含Base64；视频解码与图片解码分开；任何降级输出不能冒充正式成片。

## 6. 优化四：4路渲染测试

### 6.1 现状

`packages/project-overview/src/index.ts` 中 `VIDEOFLOWCUT_MOTION_RENDER_CONCURRENCY` 默认值是2，合法值1/2/4。`apps/render-worker/src/motion-renderer.ts` 已支持分lane渲染并检查帧数、事件表、接点和确定性。`tests/motion-concurrency.test.ts` 已有1/2/4路像素一致性测试。

### 6.2 实施

测试环境先设置4：

``` powershell
$env:VIDEOFLOWCUT_MOTION_RENDER_CONCURRENCY = "4"
```

不立即改源码默认值。用同一Work/Revision/绑定分别跑1、2、4路，记录总耗时、各阶段耗时、Worker峰值RSS、CPU、文件大小、帧数/FPS、frameHashes、determinism、lane接点和失败率。

修改位置：

- `packages/project-overview/src/index.ts`：默认仍为2；确保解析后值可诊断。
- `apps/render-worker/src/motion-renderer.ts`：记录请求并发、实际并发及来源（环境配置/任务覆盖）；已有metrics则只补缺项。
- `apps/render-worker/src/motion-job.ts`：把并发配置快照写入Job诊断。
- `tests/motion-concurrency.test.ts`：补真实作品基准测试入口，保留现有像素/接点测试。

只有4路在完整作品上更快、内存稳定、故障率不升、确定性通过，才另行将默认值改为4。不能凭5090显存推断Chromium多路一定更快。

## 7. 优化五：批次派工与Revision冲突

### 7.1 已有能力

- `scripts/production-author-deliveries.ts` 的 `directorOrderSchema` 已支持 `scope.kind:"objects"` 和 `draftUnits[]` 多单元范围。
- `assertAcceptedScenes()` 已逐场核对接件。
- `scripts/production-host-dispatch.ts` 已持久化HostTicket。
- `scripts/production-driver.ts` 当前有busy保护：同一作者一次只领取一张票。

本轮13条版本相关错误说明需要减少重复交接，但**不能简单删除busy限制**，否则同一作者可能同时修改冲突工程。

### 7.2 技能修改

**`.agents/skills/production-director/SKILL.md`**新增：

```markdown
## 相关场景批次派工

签发委托前，检查是否有同一作者、同一职责、同一阶段、同一输入Revision下可一起办理的多个场景。相容任务优先签发一张多场景委托，在scope中列出目标场景，在draftUnits中逐场列出unitId、帧范围和素材ID。

合并的是派票和上下文交接，不是创作判断和验收。每场仍须独立原稿、参考映射、动态对照和接件状态。不同参考的场面不得为批次统一而套用同一演法；不同Revision、不同作者、不同阶段或有真实先后依赖的任务不得强行合并。

程序不得自动判断哪些场面创意相似或可以合并。批次由主导演决定，程序只校验票据范围、版本和回件完整性。
```

**`.agents/skills/production-coordinator/SKILL.md`**新增：

```markdown
## 批次委托与独立交件

同一作者的多个相容场景优先复用现有多对象scope和draftUnits在一张票中交接，减少重复派票。批次固定inputRevision，并逐场列出目标范围、素材和原件。

回件时逐场读回和核对；不因一张票而把多个场面的原稿、参考对照或接件结论合并成无法定位的结果。部分场面完成、部分待修时保留已完成场面的独立状态，只续办欠缺场面。
```

### 7.3 程序修改

**`scripts/production-driver.ts`**

- 保留busy保护。
- 增加诊断：因作者已有outstanding而暂缓的ticket数、职责、scope、inputRevision、对应outstanding ticket ID、创建至sent的等待时间。
- 不自动合并不同票。

**`scripts/production-author-deliveries.ts`**

- 复用现有 `scope.objects + draftUnits`。
- 补确定性校验：draftUnits.sceneId必须属于scope；unitId不重复；帧范围有效；assetIds来自正式输入/共享进展；逐单元回件。
- 现有检查已覆盖的部分不重复实现，只补测试。

**`scripts/production-coordination.ts`**

- 核对同票inputRevision固定。
- 多单元交件与原票draftUnits一一对应。
- 已接件单元只读复用。
- 返修只针对明确未通过单元。
- 不新增SQLite表/第二套队列。

Revision处理： 1. 多场作者票固定inputRevision。 2. 作者在票内完成相关稿件，减少逐场写入交接。 3. 正式写入仍使用当前baseRevision。 4. 程序用现有ImpactReport检查是否冲突。 5. 冲突时返回具体对象和范围，由主导演决定重核/重派。 6. 不绕过Revision、不把旧稿强行覆盖到新版本。

是否能批量事务写入多个回件，当前证据不足以确认；先核对Application/Repository是否已有批量事务入口。没有则不假设”共享写入”已存在，本轮先做批次票和有序回件。

### 7.4 验收

同一作者同一阶段多场可一票交接；每场独立验收；不删除busy限制；过期Revision能定位到具体对象/范围；已完成场面不因其他场失败而重做。

## 8. 优化六：Cue与叙事Beat关联前置

### 8.1 大白话定义

- Story Beat：文案中的叙事重点。
- Scene：视频场景。
- Cue：负责呈现画面的一段动效/视觉对象。
- `coveredNarrativeBeatIds`：由作者明确声明”这段Cue负责表达哪些Beat”。

R198五个Cue有Scene关联，但没有显式 `coveredNarrativeBeatIds`；其 `semanticAnchor` 指向Scene，不是Narrative Beat。程序无法仅凭Scene归属证明Cue覆盖对应Beat，之后R199–R203逐场补齐。

### 8.2 已有能力

- `packages/contracts/src/index.ts`：已有 `EffectCue.coveredNarrativeBeatIds`。
- `apps/server/src/mcp.ts`、`apps/server/src/app.ts`：创建/更新Cue已支持该字段。
- `packages/quality-system/src/editorial-review.ts`：已有 `cueCoversBeat()`、`productionReconciliation()`、`completionReconciliationBlockers()`。
- `read_quality_report` 已返回 `productionReconciliation`。

不新建关系表、不新建第二份Timeline。

### 8.3 技能修改

**`.agents/skills/visual-treatment-planning/SKILL.md`**新增：

```markdown
## 视觉实现与叙事Beat映射

提交正式视觉计划和受管Cue时，明确指出每个主要视觉实现承担哪些Story Beat。使用coveredNarrativeBeatIds提交真实覆盖的Beat ID。一个Cue可以覆盖多个Beat，多个Cue也可以共同承担一个Beat。

映射由视觉作者根据已采用创意模板、实际画面演出和本片叙事决定。不能按最近Scene或时间碰巧重叠自动猜测，也不能为了通过程序校验把所有Beat全部填入。

如果Cue只承担某个Beat的一部分，按真实帧范围说明；如果一个Beat由多个视觉对象共同表达，分别提交各对象真实承担的关系。无法确认时标明缺口并交主导演协调。

程序只检查Beat ID是否存在、Cue与Beat是否属于有效Scene、帧范围是否相交、是否存在未被有效视觉实现覆盖的结构缺口。程序不判断画面是否讲清楚、是否有吸引力或参考迁移是否成立。
```

**`.agents/skills/production-director/SKILL.md`**在正式采用前新增：

```markdown
正式全长渲染前，读取当前Revision的read_quality_report.productionReconciliation。若存在结构缺项，按返回的Beat、Scene、Cue和帧范围交原视觉作者补齐结构映射或实现记录。导演不替视觉作者填写语义关系，程序不得根据时间邻近自动推断。结构检查通过只表示数据关系完整，不表示视觉效果通过。
```

### 8.4 程序修改

**`packages/quality-system/src/editorial-review.ts`**

- 保留现有 `cueCoversBeat()` 和 `productionReconciliation()`。
- 确认结构缺口可读出Beat、Cue、Scene、Asset和说明；已有字段不重复增加。

**`apps/server/src/mcp.ts`、`apps/server/src/app.ts`**

- 不新增字段；现有接口已支持。
- 更新工具描述，明确完整解说主要Cue应提交真实Beat关联。
- 确保MCP→Application映射不丢字段。
- 无效Beat ID返回明确错误；不自动由Scene推断Beat。

**全长渲染前：**

- 主导演流程调用现有 `read_quality_report`。
- 有结构缺项时暂停全长渲染派工，交视觉作者补齐。
- 无结构缺项才进入全长渲染。
- 该检查只校验数据关系，不判断审美。
- 正式导出门禁继续保留。
- 不把结构检查塞进Chromium逐帧渲染。

### 8.5 验收

Cue可提交Beat ID；无效ID/无交集范围可发现；结构缺口在全长渲染前暴露；程序不自动填语义关系；结构通过不等于视觉通过。

## 9. 技能修改清单

| 文件                                                | 修改内容                                        |
|:----------------------------------------------------|:------------------------------------------------|
| `.agents/skills/web-editor-operator/SKILL.md`       | MP4整片观看、工作台定位、固定Revision、卡顿处理 |
| `.agents/skills/motion-case-library/SKILL.md`       | 原片时间/帧定位、逐帧、切片时间换算             |
| `.agents/skills/visual-treatment-planning/SKILL.md` | HTML/GSAP局部返修、图片故障、Beat映射           |
| `.agents/skills/quality-verification/SKILL.md`      | 问题定位到局部预览和接点复核                    |
| `.agents/skills/production-director/SKILL.md`       | 多场批次派工、结构前检                          |
| `.agents/skills/production-coordinator/SKILL.md`    | 多单元票与逐场独立回件                          |

不修改 `.agents/skills/creative-sequence-design/SKILL.md` 和 `.agents/skills/creative-reference-to-sequence/SKILL.md` 的完整参考研究、照排和迁移规则；这些能力已验证有效，不得弱化。

## 10. 程序文件清单

| 文件                                                        | 改动                                 |
|:------------------------------------------------------------|:-------------------------------------|
| `references/motion-cases/skillry/reference-player.mjs`      | 增加时间/帧输入与逐帧控制            |
| `apps/server/src/mcp.ts`                                    | 复用工作台定位/局部预览，完善读回    |
| `apps/web/src/App.tsx`                                      | 固定审片Revision、定位和过期seek保护 |
| `apps/web/src/TimelineEditor.tsx`                           | 定位/拖动节流，不重建时间线          |
| `packages/edit-application/src/motion-range-replacement.ts` | 补局部替换和接点测试                 |
| `apps/render-worker/src/motion-job.ts`                      | 局部预览缓存键、并发诊断             |
| `packages/media-intelligence/src/raster-decode.ts`          | PNG/JPEG/WebP完整解码                |
| `apps/render-worker/src/motion-images.ts`                   | 全格式预检、slot哈希/尺寸            |
| `apps/render-worker/src/motion-renderer.ts`                 | 逐IMG诊断、同源恢复、并发来源        |
| `packages/project-overview/src/index.ts`                    | 并发配置来源诊断，默认仍2            |
| `tests/motion-concurrency.test.ts`                          | 真实作品1/2/4基准                    |
| `scripts/production-driver.ts`                              | 记录busy暂缓和等待时间               |
| `scripts/production-author-deliveries.ts`                   | 多单元票逐场校验                     |
| `scripts/production-coordination.ts`                        | 固定版本、多单元回件                 |
| `packages/quality-system/src/editorial-review.ts`           | 复用Beat/Cue结构对账                 |
| `apps/server/src/app.ts`                                    | 保留Cue Beat字段传递                 |

若某文件当前已完整实现，不为满足清单而重复修改；在开发记录中标注”复用，无需修改”。

## 11. 实施顺序

1.  **第一阶段：** 创意库帧定位、工作台固定版本定位、MP4→工作台→视觉作者返修→局部预览闭环。
2.  **第二阶段：** PNG/JPEG/WebP完整预检、逐IMG诊断；先不打开自动fallback。
3.  **第三阶段：** 同一作品1/2/4路性能测试；根据数据决定是否把默认值改为4。
4.  **第四阶段：** 多场批次票、Revision冲突诊断、Beat结构检查前移。

## 12. 全局验收

- 创意研究、完整照排、原片逐元素替换不减少。
- 真实素材组织、多素材接管、连续运动、花字和场间衔接不退化。
- 视觉作者仍直接编写HTML/GSAP。
- 局部返修不改变完整帧数、FPS和作品时钟。
- 1/2/4路输出帧哈希和接点一致。
- 图片故障可追溯到具体slot/IMG/帧。
- 降级预览不得冒充正式成片。
- 派工减少重复交接，但不删除Revision保护和独立验收。
- Beat映射由大模型作者给出，程序只校验。
- 程序不做审美打分、参考选择或视觉决策。

## 13. 实施前需确认的证据边界

1.  创意库每个参考视频的源FPS是否稳定可读；未知时只能先做毫秒定位，不得伪造帧号。
2.  工作台固定Revision需跑真实浏览器验证，MCP参数存在不等于UI行为已完全正确。
3.  `render_preview_range` 对不同ManagedMotion返修类型的实际范围和缓存复用需逐类验证。
4.  当前证据证明多单元票结构存在，不证明多个Revision写入已有原子批量事务；先查Application/Repository。
5.  第17帧EncodingError的具体IMG尚未从旧日志中定位；本方案增加诊断后再查根因。
6.  4路真实作品的耗时和内存收益尚未测量，不提前承诺提速倍数。

遇到未证实事项先补验证，不用猜测补代码。
