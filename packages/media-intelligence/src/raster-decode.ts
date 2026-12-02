import puppeteer, { type Browser } from "puppeteer-core";
import { resolveRenderBrowser } from "../../remotion-runtime/src/browser.js";

export function rasterMime(bytes: Buffer) {
  return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? "image/png"
    : bytes[0] === 255 && bytes[1] === 216 ? "image/jpeg"
    : bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP" ? "image/webp" : undefined;
}

/** 与受管图片共用原生解码：应用 EXIF/ICC，按原始尺寸固定为 sRGB PNG。 */
export async function decodeRasterImages(images: Record<string, Buffer>, signal?: AbortSignal, maxPixels?: number, closeBrowser?: (browser: Browser) => Promise<void>, normalize: (mime: string) => boolean = () => true) {
  signal?.throwIfAborted();
  for (const [slot, bytes] of Object.entries(images)) {
    if (!rasterMime(bytes)) throw Object.assign(new Error(`MOTION_IMAGE_FORMAT: ${slot}；支持 PNG、JPEG、WebP`), { code: "MOTION_IMAGE_FORMAT" });
  }
  if (!Object.keys(images).length) return {};
  const browser = await puppeteer.launch({ executablePath: await resolveRenderBrowser(), headless: true, pipe: true,
    args: ["--disable-background-networking", "--disable-component-update", "--disable-sync", "--no-first-run"], timeout: 30_000 });
  const abort = () => { browser.process()?.kill(); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    const decoder = await browser.version(), page = await browser.newPage();
    await page.setContent('<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; img-src data:">');
    const decoded: Record<string, { bytes: Buffer; width: number; height: number; decoder: string; mime: NonNullable<ReturnType<typeof rasterMime>> }> = {};
    for (const [slot, bytes] of Object.entries(images)) {
      signal?.throwIfAborted();
      const mime = rasterMime(bytes)!;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          page.evaluate(async ({ url, limit, convert }) => {
            const image = new Image(); image.src = url; await image.decode();
            if (limit && image.naturalWidth * image.naturalHeight > limit) throw new Error("MOTION_IMAGE_PIXEL_BUDGET");
            if (!convert) return { width: image.naturalWidth, height: image.naturalHeight };
            const canvas = document.createElement("canvas"); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
            const context = canvas.getContext("2d", { colorSpace: "srgb" });
            if (!context) throw new Error("无法创建 sRGB 图片画布");
            context.drawImage(image, 0, 0);
            const dataUrl = canvas.toDataURL("image/png");
            if (!dataUrl.startsWith("data:image/png;base64,")) throw new Error("无法编码完整 PNG 图片");
            return { dataUrl, width: canvas.width, height: canvas.height };
          }, { url: `data:${mime};base64,${bytes.toString("base64")}`, limit: maxPixels, convert: normalize(mime) }),
          new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(new Error("MOTION_IMAGE_DECODE_TIMEOUT")); abort(); }, 30_000); })
        ]);
        signal?.throwIfAborted();
        decoded[slot] = { bytes: result.dataUrl ? Buffer.from(result.dataUrl.split(",")[1]!, "base64") : bytes, width: result.width, height: result.height, decoder, mime };
      } catch (error) {
        signal?.throwIfAborted();
        const code = /MOTION_IMAGE_(?:DECODE_TIMEOUT|PIXEL_BUDGET)/u.exec(String(error))?.[0] ?? "MOTION_IMAGE_DECODE_FAILED";
        throw Object.assign(new Error(`${code}: slot=${slot}；阶段=预检；格式=${mime}`, { cause: error }), { code });
      } finally { clearTimeout(timer); }
    }
    return decoded;
  } finally {
    signal?.removeEventListener("abort", abort);
    if (closeBrowser) await closeBrowser(browser);
    else {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([browser.close(), new Promise<void>(resolve => { timer = setTimeout(() => { abort(); resolve(); }, 5000); })]); }
      catch { abort(); }
      finally { clearTimeout(timer); }
    }
  }
}
