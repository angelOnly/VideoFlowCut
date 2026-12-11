import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AssetRequest } from "@videocut/contracts";
import { MixkitMusicProvider, MixkitSoundProvider } from "../packages/asset-acquisition/src/mixkit.js";
import { MIXKIT_MUSIC_CATEGORIES, MIXKIT_SOUND_CATEGORIES } from "../packages/asset-acquisition/src/sound-catalog.js";
import { createValidationRun } from "../plugins/videoflowcut/scripts/validation-paths.mjs";

// 只核验已声明分类的公开页面；不下载试听、原文件或递归遍历链接。
const report: Array<Record<string, unknown>> = [];
const evidence = join(await createValidationRun("sound-sources-live"), "evidence");
await mkdir(evidence);
const output = join(evidence, "mixkit-catalog-live.json");
console.log(`验收报告：${output}`);
for (const music of [false, true]) {
  const provider = music ? new MixkitMusicProvider() : new MixkitSoundProvider();
  for (const query of music ? MIXKIT_MUSIC_CATEGORIES : MIXKIT_SOUND_CATEGORIES) {
    try {
      const rows = await provider.search({ request: { mediaKind: "audio", role: music ? "bgm" : "sfx" } as AssetRequest, query });
      report.push({ provider: provider.name, query, status: "passed", count: rows.length, sourceUrl: rows[0].sourceUrl, });
      console.log(`${provider.name}/${query}: ${rows.length}`);
    } catch (error) {
      const code = (error as { code?: string }).code;
      report.push({ provider: provider.name, query, status: "failed", code, error: String(error) });
      console.log(`${provider.name}/${query}: ${code ?? String(error)}`); process.exitCode = 1;
      if (code === "MIXKIT_RATE_LIMITED") { await writeFile(output, JSON.stringify(report, null, 2)); process.exit(1); }
    }
    await writeFile(output, JSON.stringify(report, null, 2));
  }
}
