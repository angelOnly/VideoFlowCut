import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

// 首次迁移前固定每个原章节；未核验的条目不应据此删除正文。
const plans = {
  "production-coordinator": [[12, "references/task-routing.md"], [44, "references/project-writes.md"]],
  "creative-sequence-design": [[64, "references/creative-research.md"], [123, "references/full-reference-design.md"],
    [316, "SKILL.md"], [320, "references/full-reference-design.md"], [419, "references/draft-delivery.md"],
    [461, "references/local-motion-mechanism.md"], [477, "SKILL.md"], [499, "references/first-draft-review.md"]],
  "creative-reference-to-sequence": [[46, "references/full-reference-transfer.md"], [328, "SKILL.md"]],
  "visual-treatment-planning": [[350, "references/whole-film-visual-planning.md"], [477, "references/visual-revision.md"],
    [517, "SKILL.md"], [527, "references/full-reference-replication.md"], [817, "references/reference-handoff-review.md"],
    [871, "SKILL.md"], [890, "references/art-direction.md"], [908, "SKILL.md"], [928, "references/opendesign-handoff.md"]]
};
const hash = text => createHash("sha256").update(text).digest("hex");
const backup = "deliveries/skill-layering-baseline";
await mkdir(backup, { recursive: true });
const rows = [];
for (const [name, ranges] of Object.entries(plans)) {
  const source = `.agents/skills/${name}/SKILL.md`;
  const text = await readFile(source, "utf8");
  await writeFile(join(backup, `${name}.md`), text, { flag: "wx" });
  const lines = text.split(/(?<=\n)/);
  const headings = lines.flatMap((line, index) => /^#{1,6} /.test(line) ? [{ index, heading: line.trim() }] : []);
  for (let i = 0; i < headings.length; i++) {
    const { index, heading } = headings[i];
    const body = lines.slice(index, headings[i + 1]?.index ?? lines.length).join("");
    const destination = ranges.filter(([start]) => start <= index + 1).at(-1)?.[1] ?? "SKILL.md";
    const links = [...body.matchAll(/\]\(([^)]+)\)/g)].map(match => match[1]);
    const cell = value => String(value).replaceAll("|", "\\|").replaceAll("\n", " ");
    rows.push([source, heading, `.agents/skills/${name}/${destination}`, heading,
      destination === "SKILL.md" ? "保留（待核）" : "计划迁移（待核）", hash(body), "待迁移", links.join("；") || "无", "待核", "否"].map(cell));
  }
}
const header = ["sourceFile", "sourceHeading", "destinationFile", "destinationHeading", "migrationType", "sourceContentHash", "destinationContentHash", "oldLinks", "newLinks", "verified"];
await writeFile("deliveries/skill-layering-migration-ledger.md", `# Skill 分层迁移台账\n\n基准：64098f069924e71f8b2afc899ed9e2ec6329b174。原件备份见 skill-layering-baseline/。每行指该标题到下一个标题之前的原文；子标题单独列项。待核项仍以原 SKILL 为准，不能删除。\n\n| ${header.join(" | ")} |\n| ${header.map(() => "---").join(" | ")} |\n${rows.map(row => `| ${row.join(" | ")} |`).join("\n")}\n`, { flag: "wx" });
console.log(`已固定 ${rows.length} 个章节，所有项目均待核验。`);
