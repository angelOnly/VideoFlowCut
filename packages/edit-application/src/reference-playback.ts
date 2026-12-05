import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DomainError } from "@videocut/domain";

type ReferenceRange = { startMs: number; endMs: number };
type ReferencePlayback = {
  referenceId: string;
  sourceSha256: string;
  range: ReferenceRange;
};

const evidencePattern = /^reference_playback_[a-f0-9-]{36}$/u;

type BrowserPlayback = { playbackRate: 1; audioEnabled: boolean };

export async function recordReferencePlayback(workspaceRoot: string, playback: ReferencePlayback, browser?: BrowserPlayback) {
  const id = `reference_playback_${randomUUID()}`;
  const directory = join(workspaceRoot, "reference-playbacks");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${id}.json`), JSON.stringify({ ...playback, kind: "browser_playback", browser, recordedAt: new Date().toISOString() }), { flag: "wx" });
  return id;
}

export async function requireReferencePlayback(
  workspaceRoot: string,
  reference: ReferencePlayback,
  evidenceRefs: readonly string[], exactRange = false
) {
  for (const id of new Set(evidenceRefs)) {
    if (!evidencePattern.test(id)) continue;
    const entry = await readFile(join(workspaceRoot, "reference-playbacks", `${id}.json`), "utf8")
      .then(text => JSON.parse(text) as ReferencePlayback)
      .catch(error => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
    if (entry?.referenceId === reference.referenceId && entry.sourceSha256 === reference.sourceSha256
      && (exactRange ? entry.range.startMs === reference.range.startMs && entry.range.endMs === reference.range.endMs
        : entry.range.startMs <= reference.range.startMs && entry.range.endMs >= reference.range.endMs)) return id;
  }
  const { referenceId, range: { startMs, endMs } } = reference;
  const interval = `参考 ${referenceId} 缺少${exactRange ? "短段" : "覆盖采用段"} [${startMs},${endMs}) 毫秒的原速播放记录`;
  throw new DomainError(`${interval}，请补${exactRange ? "该段" : "本票整段"}回执`, "REFERENCE_PLAYBACK_REQUIRED");
}
