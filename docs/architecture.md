# VideoCut 架构与修改边界

平台开发从根 [AGENTS.md](../AGENTS.md) 和 [dev-mode](../.agents/skills/dev-mode/SKILL.md) 开工。视频制作从 [项目基础](../.agents/skills/project-basics/SKILL.md) 和项目片型入口进入。业务方法各由主责 Skill 维护，正式选择、版本、异步状态和恢复信息保存在项目记录。

## 目录与职责

日常查找项目、交付、验证与归档，请看 [目录说明](目录说明.md)。

| 位置 | 职责与公开入口 |
| --- | --- |
| `apps/web/src/` | 工作台显示和交互。页面从 URL 定位项目、Run、对象和 Revision，通过 [api.ts](../apps/web/src/api.ts) 使用 HTTP。 |
| `apps/server/src/` | [HTTP 入口](../apps/server/src/app.ts) 与 [MCP 入口](../apps/server/src/mcp.ts) 组装应用、校验协议参数和返回回执。[MCP 注册](../apps/server/src/mcp/registry.ts) 按业务调用各模块的注册函数。 |
| `apps/server/src/production/` | 完整纯解说的 [导演派工与回件](../apps/server/src/production/coordination.ts)，按原 Run、票和作者读回原件，再执行获准操作。宿主由 `scripts/production-host.mjs` 接续实际收件人，`scripts/run-explainer-production.ts` 是源码客户端入口。 |
| `packages/edit-application/`、`edit-domain/`、`contracts/` | `EditingApplication` 提供业务公开方法，领域函数计算编辑规则，类型与校验描述共享对象。进入已采用状态须有主责人的明确决定，程序核对该决定指向的对象和版本。 |
| `packages/edit-application/src/persistence/` | SQLite 的 [表定义](../packages/edit-application/src/persistence/schema.ts)、连接、事务和查询写入。Project 保存当前版本，Revision 保存创作快照，Job 保存异步执行，Artifact 保存可核验的文件。开工幂等记录和项目首版在同一事务内写入。 |
| `apps/runtime/`、`apps/job-worker/`、`apps/render-worker/` | Runtime 启动 HTTP 与两个 Worker。任务先登记 Job，再由 Worker 领取、调用对应实现并写入结果。 |
| `packages/comfyui-bridge-client/`、`speech-services/`、`asset-acquisition/` | 按外部服务封装请求、回包和失败状态。Python 代码在 `integrations/comfyui-semantic/` 等具体集成内工作。 |
| `packages/project-overview/src/runtime-config.ts` | 实际应用配置入口与清单。当前环境的值由启动器传入，工作台的公开配置在 `apps/web`。 |
| `.agents/skills/`、`plugins/videoflowcut/` | 制作 Skill 的维护源与生成的发行副本。开发 Skill 由 Codex 在仓库读取。候选构建、启动、校验和正式部署通过现有插件脚本办理。 |

## 主要调用链

- **创意参考。** `search_creative_cases` 提交或读取检索 Job。Job 成功后用原查询读回候选，再用 `read_creative_case` 的 `preview_url` 打开带来源指纹和原片区间的播放器。播放器和取证接口随同一 Release 发行，视频仍由案例库提供。普通照排的正式 ABCDE 稿由两遍顺序帧页覆盖采用区间，关键中途难辨时局部加密。视觉作者先取本人帧页、写独立所见，再读冻结稿。明确整段原速的单独任务使用原有播放回执。作者交回实际判断，程序校验依据和范围。
- **阶段审片与返修。** 宿主按导演票打开固定版本工作台。审片人在“审阅与返修”保存实际观察，程序登记 Run、Revision、范围和观察编号。纯视觉票可凭本票帧页保存结论及复查 Finding，节奏和声音按实际区间播放。作品内部问题回到原作者的工程。新版从原 Finding 进入“在本版复查”。应用核对同版观察、实际范围和原问题。最终独立审片打开导演选定的 Artifact。
- **导出交付。** 通过渲染预检后提交导出 Job。读取成功 Job 的实际 Artifact，并比对同一次 Run 的最终 Revision 和文件校验信息。工作台“查看本次正式成片”从 `readRunDelivery` 获取本次正式文件。
- **中断恢复。** 定位原 Project、Run、委托、Job 或操作号并读回回执，从首个待办继续。输入过期时回到主责人核对现版。原生续办的宿主绑定固定唤醒归属，新回合首读全量队列。制作 MCP 和续办状态共用 `hostWait` 计算。阶段提醒及卸载后唤醒能力按实际内核验收。已提交、实际送达、导演读稿、后续办理和最终交付分别以各自回执为准。

## MCP 契约

固定版本工作台通过 `workbench-playback` 选择覆盖审阅范围的同版预览任务。文件就绪并核对身份后，播放器按预览文件的项目起帧映射画面与原声。首次生成时等待该任务，暂停定位回到对应源码帧。工作台播放和批量抽帧共用预览选择逻辑。

画面抽查从两个入口进入。`inspect_motion_reference_frames` 接收原片毫秒范围与抽帧率，按实际显示时间返回源帧及 PTS。`inspect_composed_frames` 接收项目帧范围与抽帧率，固定预览任务、导出 Artifact 或试剪票的单场校样。工作台“批量抽帧”和 MCP 共用同一取图实现。已合成文件按页一次解码，校样按请求帧合成原视频和同版字幕。覆盖所选范围的时间线预览首次缺失时，工作台提交区间预览并跟踪该任务。每页保留总数与续页位置，正式播放观察按实际方式记录。

工具注册从 [registry.ts](../apps/server/src/mcp/registry.ts) 进入一次。所属模块声明工具名、说明、Zod Schema 和处理方法。项目总览由同一次登记生成，发行清单来自候选 MCP 的实际 `tools/list`。制作协调只可调用各模块明确交给它的操作。

字段以真实下游所需的对象、版本、范围和动作决定。分页注明当前范围和继续方式，回包保留需立即执行或判断的内容和可打开的原件。异步回执包含可查询 Job。验证读取真实目录、调用成功和失败用例，再检查宿主实际交给下游的内容。影响模型选择的工具说明、返回范围和默认行为属于公开契约。

## 修改边界

| 可在本次授权内实施 | 需先商定实际影响与验收 |
| --- | --- |
| 模块内实现、适配层拆分、已有表的业务查询、测试与说明 | 模块职责迁移范围、制作主责、片型与正文权限、参考播放器和工作台的必经步骤 |
| 同一公开行为下去掉重复内部路径或手抄清单 | MCP、HTTP 和关键工作台交互的公开契约，数据含义、表结构、迁移和已确认的配置默认值 |
| 本机隔离验证与候选构建 | 改动生产项目、修改外部依赖和正式部署 |

每批写清旧调用、采用方式、迁完后清理的位置和实际回归。依赖、外部服务、配置或 Schema 发生变化时，列受影响的调用方、已有数据和恢复方式。回执失败时读回原编号后再决定如何继续。判断规则由专家使用 Skill，确定性的版本、范围与写入约束落在程序边界。

## 验证入口

开发验证统一使用仓库内的 `validation/<任务名>-<日期>-<编号>/`，该目录不提交。验证脚本通过 [validation-paths.mjs](../plugins/videoflowcut/scripts/validation-paths.mjs) 分配任务目录。

| 位置 | 用途 |
| --- | --- |
| `validation/<任务>/workspace/` | 本次测试数据库、队列、临时素材和 Runtime 状态。候选命令显式传入该路径，使用独立端口和队列。 |
| `validation/<任务>/build/` | 仅用于本次测试的 Web 产物、测试组件和插件快照。 |
| `validation/<任务>/evidence/` | 需要读回或复查的报告、截图、日志和样片。脚本输出实际位置。 |

续办验证使用原任务目录或原报告。ASR 验收用 `scripts/resume-media-live.e2e.ts <任务>/evidence/report.json`。人物声音链验收通过 `--motion-work` 指定所选案例同次生成的 `evidence/selected-cases/product-fan/motion/work.json`，之后用 `--resume <任务>` 接回。需要证明插件可在仓库外独立安装的专门用例，保留它的系统临时安装槽。

脚本路径整理限于开发验证输入、输出及其调用方。正式工作区、插件安装、发行目录、运行配置默认值和制作流程沿现有入口管理。验证通过并停止本次实例后，保留需要查阅的证据及其原件，清理不再需要的测试数据和构建。中断或结果未知时先保留任务目录和回执，再从原编号恢复。

正式部署完成并读回新版发行 ID、通过部署验收后，保留当前正式版和上一份可回退版，再清理 `plugins/videoflowcut/runtime/candidates/` 内已被替代的旧候选包。清理前逐项核对运行实例、未完成的部署与验收记录所需的发行物，只删除确认无引用的包，保留回执和验证证据。部署失败或结果未知时，保留旧包并沿原部署回执恢复。清理范围限于候选发行目录，正式安装槽、项目数据和作品产物由各自主责流程管理。

| 检查 | 实际入口与证据 |
| --- | --- |
| 配置、SQLite 与 MCP 目录 | `node --import tsx --test tests/project-overview.test.ts`。对照真实 MCP 目录、项目总览、创作表结构与运行配置。 |
| 创意案例检索到原片 | `node --import tsx --test tests/creative-library.test.ts tests/creative-reference-player.test.ts`。对照 Job、分页、实际播放、原片时间、库指纹和观看编号。 |
| 审片、返修、续办 | `node --import tsx --test tests/workbench-review-web.test.ts tests/editorial-review-loop.test.ts tests/production-source-dispatch.test.ts`。从浏览器实际保存，读回对照、原问题、新版观察与派工。 |
| 候选发行 | 待部署的候选沿用 `plugins/videoflowcut/runtime/candidates/`。仅用于本次验证时，用 `npm run build:web -- --outDir <任务>/build/web` 构建 Web。在 `<任务>/build/plugin` 准备插件快照，包含启动脚本、清单、钩子及所需的制作 Skill。设置 `VIDEOFLOWCUT_REPO_ROOT` 为源码的绝对路径，执行 `node <快照>/scripts/build-runtime.mjs --web-dir <任务>/build/web --out-dir <快照>/runtime/dist`。按 [项目验证 Skill](../.agents/skills/verify-videoflowcut/SKILL.md) 启动。 |

正常使用验证保留原请求、实际加载的版本和引用、输入位置、工具调用、复查时间码、真实文件及未验证范围。工程回归核对确定结果。创作对照给前后版本相同请求和素材，由独立评审按对应委托的观察方式核对并记录行为与作品差异。
