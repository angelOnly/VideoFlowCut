# 动效源码

[decision.html](decision.html) 是本轮交付画面实际使用的 1365 帧 GSAP/HyperFrames 根源码。四个场面、文字、色卡、高亮、资料窗和切点都在其中。目录内的 V1–V4 为已有旧版。本地媒体用 [inputs.json](inputs.json) 定位，场内素材时值用 [bindings.json](bindings.json) 定位。图片和视频都在上一级交付目录的素材树。

[full-render.mts](full-render.mts) 源自当时全高清视觉渲染入口，归档版改用相对仓库导入和包内素材路径。在当前 VideoCut 仓库环境可用 Node、tsx 和既有渲染依赖运行，输出无声视觉母版。HTML 由渲染器注入 GSAP、图像和视频帧。旧版源码与试切脚本用于追溯，最终母版以 decision.html 与当前 bindings.json 为准。此处归档的有声交付版另合成了校正音轨与字幕。[最终视觉母版](../04_素材与视频/成片与预审/无声视觉母版.mp4)

```powershell
node --import tsx "./deliveries/把工作交给AI之后-本轮编排源码与复盘/03_动效源码/full-render.mts"
```
