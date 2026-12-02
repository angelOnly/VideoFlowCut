import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decodeRasterImages } from "../../../packages/media-intelligence/src/raster-decode.js";
import { MotionDiagnostics } from "./motion-diagnostics.js";
import { closeMotionBrowser } from "./motion-renderer.js";

export interface MotionImageDecode {
  slot: string;
  sourceHash: string;
  decodedHash?: string;
  path?: string;
  mime: string;
  width: number;
  height: number;
  colorSpace?: "srgb";
  decoder: string;
}

/** JPEG 首次隐藏与缩小绘制可能采用不同解码精度；先固定全尺寸像素，作品只读取无损派生图。 */
export async function prepareMotionImages(images: Record<string, Buffer>, resourcesDirectory: string, signal?: AbortSignal, diagnostics = new MotionDiagnostics({})) {
  signal?.throwIfAborted();
  const imageData: Record<string, string> = {};
  const imageDecodes: MotionImageDecode[] = [];
  const decoded = await decodeRasterImages(images, signal, undefined, browser => closeMotionBrowser(browser, diagnostics), mime => mime === "image/jpeg");
  for (const [slot, item] of Object.entries(decoded)) {
    // PNG 和 WebP 保留源像素编码，只有 JPEG 沿用既有的无损规范化。
    const normalized = item.mime === "image/jpeg";
    const path = normalized ? `decoded/${slot}.png` : undefined;
    if (path) {
      await mkdir(join(resourcesDirectory, "decoded"), { recursive: true });
      await writeFile(join(resourcesDirectory, path), item.bytes);
    }
    imageData[slot] = `data:${normalized ? "image/png" : item.mime};base64,${item.bytes.toString("base64")}`;
    imageDecodes.push({ slot, sourceHash: createHash("sha256").update(images[slot]!).digest("hex"),
      ...(path ? { path, colorSpace: "srgb", decodedHash: createHash("sha256").update(item.bytes).digest("hex") } : {}),
      mime: item.mime, width: item.width, height: item.height, decoder: item.decoder });
  }
  return { imageData, imageDecodes };
}
