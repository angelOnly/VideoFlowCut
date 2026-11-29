# 结构、文件与技术交付

## 确定性技术检查矩阵

| 域 | 需要检查的事实 | 典型负责人 |
|---|---|---|
| Project Graph | Story、Scene、Item、Cue、Caption、Speech、Actor 是否悬空 | Application / project-basics |
| 时间 | start/end、Scene 边界、局部时间、SpeechTiming 精度 | effect-timing / Application |
| Asset | 文件、Hash、元数据、可解码、Binding、来源 | asset-import / sourcing |
| 人物 | AudioMode、Mask、Speech/Script 版本 | avatar-performance |
| 字幕 | 文本一致、时序、越界、画幅 | captions |
| 受管画面与最终合成 | HTML、Props、Asset、字体、HyperFrames / Remotion Render | opendesign-video-production / export |
| 音频 | Dialogue 唯一、音轨、缺音、头尾 | audio-finishing / export |
| Artifact | Revision、时长、画幅、音轨、黑帧、哈希 | export |

Quality Skill 应读取这些结果，但不能把可由代码确定的错误全推给视觉模型。

## Review 的版本约束

音效与动效关联的检查分两层：结构上读 AudioCue.effectEvent、对应 Cue、localFrame、syncOffsetFrames、作品版本签名及实际 Item；听感上复核选中的动作是否正是需要强化的动作、攻击是否相合、尾音是否干扰下一句。纯平移自动跟随不代表混音仍成立，stale 声音被停用也不代表原声音需求已兑现。源文件、动作前后语境和完整混合声画需要分别检查；检测指标或外部模型描述只作为辅助证据，未实际完成相应感知输入时仍保留 inconclusive。

EditorialReview 只适用于它绑定的 Revision。新 Revision 即使只改一个 Cue，也至少需要重新检查 Dirty Range；如果改变 Style、主声音、Story、Scene 长度或音乐结构，还需要更大范围甚至整片。旧 Artifact 的 Review 不能自动用于新导出。

## 交接合同

输入是当前 Revision、结构、Preview、Artifact 和模式规则。输出是 Findings、负责人、必须修复项、通过/阻塞、复核范围和 Delivery 建议。辅助结论不控制 Export Gate，文件生成只受技术与用途条件限制。四级证据和五轮方法用于说明实际检查了什么。

## Draft 与 Delivery

Draft 用于内部审片、A/B 和调试，可以在完整 Editorial Review 前产生，但必须明确标记。Delivery 固定目标 Revision，检查技术条件和实际用途；AI 审片、五轮覆盖与 Findings 不构成额外导出门禁。声画复核尚未完成的文件作为候选或待审文件。用户定稿另行记录。Remotion 失败不能静默交付只有主轨的降级文件。

用户批准必须对应具体 ExportArtifact。后续项目继续编辑不会改变已批准文件；用户说“这个版本可以”时，应记录其看到的 Revision/Artifact，而不是模糊的“当前项目”。

## 当前调用与读回：预览

| 阶段 | 入口与关键输入 | 读回及下一步 |
|---|---|---|
| 工作台观察 | 制作回执的 `editorUrl`，或 `get_editor_url`、`focus_editor_object` 返回的入口 | 核对版本、对象和范围，直接播放实际合成，保存真实观察。 |
| 工作台修改与复查 | 已有持久化控件及“在本版复查” | 保存后读回新 Revision，播放修改范围及接点，记录结果。 |
| 按用途生成预览文件 | `render_preview_range` | 跟踪 Job，核对版本和范围，按文件用途检查。 |
| 静态问题定位 | `inspect_composed_frames` | 记录实际抽取帧和该时刻可确认的结论。 |

### 阶段审片、对账与恢复

`read_quality_report` 在现有只读入口返回 `productionReconciliation`、`editorial.openFindings` 和 `editorial.coverage`。对账从当前 Story、VisualTreatment、有效 Cue/Cutaway/Program 推导，不另存一份 Timeline。共用 Scene 的字幕/声音只作为场景内线索，不能推断已兑现每拍设计；缺少明确关联时先核实，不为消除提示强行改成留白。

`observations` 记录实际 `pass`、`source`、观察者、成片半开帧范围、`method` 和 `observation`。工作台观察使用 `source="workbench"`，文件观察引用实际 `preview_job_id`。方法按实际检查选择 frames、continuous_video、audio 或 audiovisual。服务端保存观察身份、版本、范围及对应资源依据。连续画面结论来自实际连续观看，声音结论来自实际听审。当前版本可继续使用的观察范围，通过应用层的依赖适用性结果读取。

先登记修后观察，再用 `resolutions=[{finding_id,evidence_ids,note}]` 关闭原问题；不能用空 findings 清空待修项。证据必须晚于原发现、属于当前 Revision 和对应 Pass，并覆盖原范围或新版本可定位对象的完整范围；跨版本无法定位对象时需全片复核。证据失效会恢复待审。辅助 Findings 的 blocking、major、inconclusive 严重程度如实保留，但不阻挡制作、修订或导出。first_viewer 需一份覆盖整片的连续声画观察，不能由多个短样片相加冒充。

## 技术导出与正式交付分离

技术导出负责生成真实 Artifact，并核验文件完整性、画幅、时长、音轨和目标 Revision。

技术导出不替代创意复刻审核、视觉质量审核和独立审片。

完整新制可以在审核未完成时生成候选 Artifact，供实际审阅和返修使用。

候选 Artifact 不得因为导出成功而标记为最终交付通过。

正式交付由 ProductionRun 完成条件控制，必须满足：

- 正式采用的完整参考复刻审核通过。
- 实际动态作品视觉审核通过。
- 最终 Artifact 独立审片通过。
- 所有必修 Finding 已关闭。
- 最终文件、Revision、Run 和审核证据属于同一交付版本。

技术导出成功只表示文件生成完成，不代表上述条件满足。
