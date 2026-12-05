/** 作者、提交校验与 Worker 共用的 HTML 合同；变更运行依赖必须升级作品身份。 */
export const HYPERFRAMES_DEPENDENCIES = { hyperframes: "0.8.1", gsap: "3.14.2" } as const;
export const MOTION_ENGINE_VERSION = "managed-hyperframes-5";
import { MOTION_SOURCE_MAX_LENGTH, IMAGE_SLOT_ATTRIBUTE, VIDEO_SLOT_ATTRIBUTE } from "../../contracts/src/authored-motion-manifest-v1.js";
export { MOTION_SOURCE_MAX_LENGTH, IMAGE_SLOT_ATTRIBUTE, VIDEO_SLOT_ATTRIBUTE };
export const hyperframesContract = {
  sourceFormat: "html", maxSourceLength: MOTION_SOURCE_MAX_LENGTH,
  dependencies: HYPERFRAMES_DEPENDENCIES,
  entry: "完整单页 HTML；CSS/JS 内联；不得携带外部脚本、样式或原生音视频。平台先加载绑定资源与字体，再执行普通内联脚本，最后启动 HyperFrames。不要依赖 DOMContentLoaded 回调。",
  composition: "一个根 data-composition-id，data-width/data-height/data-duration 与 work 一致（duration 单位秒），data-start=0；将暂停的 GSAP 主时间线按该 ID 注册到 window.__timelines，实际总时长与 work 一致。",
  startup: "window.vfc={props,config:{width,height,fps,durationInFrames},assets,fonts,geometry}；props.assets/props.fonts 保留平台字段；geometry 提供 fitSource/focusCover/sourcePoint/parentPoint/frameMapping/previewRange。",
  images: { attribute: IMAGE_SLOT_ATTRIBUTE, css: "--vfc-image-<slot>", usage: "img 或 SVG image 用槽属性；背景与遮罩使用 CSS var(--vfc-image-<slot>)；脚本可读 vfc.assets[slot]。" },
  videos: { attribute: VIDEO_SLOT_ATTRIBUTE, clock: "work_root", usage: "稳定且唯一 ID 的 img 使用视频槽。平台按 videoBindings 的作品根帧区间注入正常速度的静音源画面，区间外用 data-vfc-out-of-range 隐藏。作者通过 CSS 和 GSAP 控制取景、层级、变换和主动显隐。槽位的 src 与绑定范围由平台管理，多个元素共用一槽时使用同一源时刻。" },
  fonts: { css: "--vfc-font-<slot>", usage: "font-family:var(--vfc-font-title)；实际 family/weight/style 也见 vfc.fonts[slot]。所有字形测量在作者脚本执行时进行。" },
  events: "可选 window.getVfcMotionEvents() 返回原事件条目 {id,meaning,startFrame,endFrame?}；从动画共用时序计算，帧坐标以作品根时钟为准。",
  outputs: { compositing: ["opaque", "alpha"], opaque: "H.264/MP4", alpha: "FFV1/BGRA/Matroska", renderedAssetId: "仅采用已登记且 pixelKey 相同的正式作品；说明变化复用画面。" },
  rendering: "HyperFrames renderSeek 按根秒求值，再注入视频帧、检查实际 DOM、等待绘制；截图解码一次为 RGBA 并流式编码。frameHashes 使用 RGBA 像素 SHA256，少量观察证据另存 PNG。局部输出保留完整根时钟；声音与普通字幕沿外层正式链路。",
} as const;
