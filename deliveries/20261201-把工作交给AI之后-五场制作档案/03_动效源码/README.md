# 动效源码

- [整片 HTML](film-prepared.html) 和 [整片 Work 参数](film-prepared.work.json) 是本轮视觉作者的整片组装预备稿，给出 1920×1080、24 fps、1341 帧与绑定。
- [第一场](scene-1.html) · [第二场](scene-2.html) · [第三场](scene-3.html) · [第四场](scene-4.html) · [第五场](scene-5.html)。各自的 Work JSON 保存图片 ID、视频 ID、源入出点和解码参数；[素材 ID 映射](素材ID映射.json) 把它们接到本包相对路径。
- HTML 依赖仓库的 Hyperframes 运行环境注入 GSAP、图片与视频绑定、时间控制。直接双击 HTML 不能代替仓库校样。
- [创意试切脚本](trial.py) 使用 Pillow、OpenCV 与 FFmpeg。[资产清单](assets.json) 改为包内相对路径，字体可通过 VIDEOCUT_TRIAL_FONT 指定。该脚本是创意试材，画面不是正式成片版本。
- 实际交付 MP4 由五段固定校样加等长重录总轨和 SRT 合成，逐场校样见[观看索引](../04_媒体/观看索引.md)。整片 Work 是可继续制作的源稿，未用它另出一份正式受管导出。

[实际入片固定源](实际入片固定源)按五个最终校样的渲染回执归档，含逐场 source JSON 与原 HTML。整片预备源码和实际入片固定源可分别查阅。
