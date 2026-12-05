import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DomainError } from "@videocut/domain";

export type FramePageOwner = {
  ticket: string; projectId: string; runId: string; revision: number; assignmentId: string; agentId: string;
  sceneId?: string; unitId?: string; draftId?: string; pass: "first" | "reverse" | "visual" | "stage";
};
type Range = { start: number; end: number };
export type FramePage = {
  owner: FramePageOwner; sourceId: string; sourceHash: string; sourceVersion?: string;
  range: Range; sampleFps: number | null; offset: number; total: number; frames: Array<{ frame: number; pts?: number }>;
};

export async function recordFramePage(workspace: string, page: FramePage) {
  const content = JSON.stringify(page);
  const id = "frame_page_" + createHash("sha256").update(content).digest("hex");
  const directory = join(workspace, "frame-page-evidence");
  await mkdir(directory, { recursive: true });
  const temp = join(directory, randomUUID() + ".tmp");
  const target = join(directory, id + ".json");
  try {
    await writeFile(temp, content);
    try { await rename(temp, target); }
    catch (error) { if (await readFile(target, "utf8").catch(() => undefined) !== content) throw error; }
  } finally { await rm(temp, { force: true }); }
  return id;
}

export async function requireFramePageCoverage(workspace: string, refs: readonly string[],
  owner: Partial<FramePageOwner>, source: Pick<FramePage, "sourceId" | "sourceVersion"> & { sourceHash?: string }, range?: Range,
  prior?: { refs: readonly string[]; owner: Partial<FramePageOwner> }) {
  const windows = new Map<string, { range: Range; total: number; pages: Range[] }>();
  let sourceHash = source.sourceHash;
  for (const ref of new Set(refs)) {
    if (!/^frame_page_[a-f0-9]{64}$/u.test(ref)) continue;
    const content = await readFile(join(workspace, "frame-page-evidence", ref + ".json"), "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    const page = content && ref === "frame_page_" + createHash("sha256").update(content).digest("hex")
      ? JSON.parse(content) as FramePage : undefined;
    const matchesOwner = (candidate: Partial<FramePageOwner>) => page && Object.entries(candidate).every(([key, value]) =>
      page.owner[key as keyof FramePageOwner] === value);
    if (!page || !matchesOwner(owner) && !(prior?.refs.includes(ref) && matchesOwner(Object.fromEntries(Object.entries(prior.owner).filter(([, value]) => value !== undefined))))
      || page.sourceId !== source.sourceId || page.sourceVersion !== source.sourceVersion
      || sourceHash !== undefined && page.sourceHash !== sourceHash)
      throw new DomainError(`帧页 ${ref} 与本票作者、遍次、版本或原件不符`, "FRAME_PAGE_MISMATCH");
    sourceHash = page.sourceHash;
    const key = JSON.stringify([page.range.start, page.range.end, page.sampleFps]);
    const group = windows.get(key) ?? { range: page.range, total: page.total, pages: [] };
    group.pages.push({ start: page.offset, end: page.offset + page.frames.length });
    windows.set(key, group);
  }
  const coveredEnd = (parts: Range[], start: number) => parts.sort((a, b) => a.start - b.start)
    .reduce((end, part) => part.start <= end ? Math.max(end, part.end) : end, start);
  // 完整粗看窗口可与局部加密页并存，局部漏页只影响该窗口的覆盖声明。
  const complete = [...windows.values()].filter(window => coveredEnd(window.pages, 0) >= window.total);
  if (!windows.size || range && coveredEnd(complete.map(window => window.range), range.start) < range.end) {
    const gaps = [...windows.values()].map(window => ({ range: window.range, offset: coveredEnd(window.pages, 0), total: window.total }));
    throw new DomainError(`本遍帧页未覆盖申报范围 ${JSON.stringify(range ?? {})}，已取窗口与续页 ${JSON.stringify(gaps)}`, "FRAME_PAGE_COVERAGE_REQUIRED");
  }
  return sourceHash!;
}
