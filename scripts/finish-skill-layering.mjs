import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { posix as path } from "node:path";
import assert from "node:assert/strict";

const ledger = "deliveries/skill-layering-migration-ledger.md";
const normalize = value => value.replaceAll("\r\n", "\n");
const hash = value => createHash("sha256").update(value).digest("hex");
const links = /\]\(([^)]+)\)/g;
const anchorId = heading => heading.toLowerCase().replace(/[^\p{L}\p{N}_\-\s]/gu, "").replace(/\s/g, "-");
const sections = value => {
  const starts = [...value.matchAll(/^#{1,6} .+$/gm)];
  return new Map(starts.map((match, index) => [match[0].trim(),
    value.slice(match.index, starts[index + 1]?.index).trimEnd()]));
};
const replacements = new Map(Object.entries({
  "## 签发首轮委托": "根据文案、真实素材与观看目标决定由谁解决什么、交回什么。创意和整片视觉由不同作者承担，互不依赖的委托可以并行。操作见[任务路由](references/task-routing.md#签发首轮委托)。",
  "## 批次委托与独立交件": "按场接回正式交件，已登记的单元可以先交下游。见[批次委托](references/task-routing.md#批次委托与独立交件)。",
  "## 从回件决定下游": "研究不足续接原创意作者。视觉接件须有正式稿、原片和实料，视觉作者先独立观察再读冻结稿。主导演决定采用和返修方向，并按缺材、原片理解或视觉实现的问题归属续接原作者。见[回件与下游](references/task-routing.md#从回件决定下游)。",
  "## 采用、制作与交付": "主导演决定采用哪版，视觉作者负责整片设计，审片由独立作者完成。回件交原视觉作者核看，采用参考交原创意作者复核。以本次正式交付和 Run 状态收口。见[制作与交付](references/project-writes.md#采用制作与交付)。",
  "## 六、创意原稿交付": "交付可执行的完整创意稿、原片依据、逐元素映射和真实素材试演。先完成首遍 A 和独立反查，由创意作者实际观看试演后填写 E。不能将未完成的设计交给视觉作者补做。见[完整参考正文合同](references/draft-delivery.md)。",
  "## 完整模板复刻与素材替换": "原片是完整视觉模板。逐项保留构图、层级、对象身份与连续关系，用真实素材完成替换及试演。素材缺口须补材、换参考或申请改编，主导演决定主要改编。按阶段读取[原片观察](references/full-reference-transfer.md#原片逐拍观察记录与填写样例)、[模板复刻与替换](references/full-reference-transfer.md#完整模板复刻与素材替换)或[动态复核](references/full-reference-transfer.md#六完整参考的动态复核与接件)。",
  "### 画内文字的设计与确认": "视觉作者对所有实际画内文字负责。按[画内文字的设计与确认](references/art-direction.md#画内文字的设计与确认)核准上屏原文并检查与主体的共同构图。"
}));

const text = normalize(await readFile(ledger, "utf8"));
const rows = text.trimEnd().split("\n");
const files = new Map();
async function load(file) {
  if (!files.has(file)) files.set(file, normalize(await readFile(file, "utf8")));
  return files.get(file);
}
const edits = new Map();
const changes = new Map();
for (const [index, row] of rows.entries()) {
  if (!row.startsWith("| .agents/")) continue;
  const fields = row.slice(2, -2).split(/(?<!\\) \| /);
  const [source, heading, destination] = fields;
  const skill = source.split("/")[2];
  const original = sections(await load(`deliveries/skill-layering-baseline/${skill}.md`)).get(heading);
  assert.ok(original, `${source}: ${heading}`);
  if (fields[9] === "否" && source !== destination) {
    const current = sections(await load(source)).get(heading);
    assert.equal(heading === "## 六、创意原稿交付"
      ? current.replace("\n\n正式正文的完整章节及提交要求见[完整参考正文合同](references/draft-delivery.md)。", "")
      : current, original);
    const moved = original.replace(links, (match, target) => {
      if (/^(?:[a-z]+:|#)/i.test(target)) return match;
      const [file, anchor] = target.split("#");
      const absolute = path.normalize(path.join(path.dirname(source), file));
      const relative = path.relative(path.dirname(destination), absolute);
      return `](${relative}${anchor ? "#" + anchor : ""})`;
    });
    const existing = changes.get(destination) ?? await load(destination);
    assert.ok(!sections(existing).has(heading), `目标标题已存在：${destination} ${heading}`);
    changes.set(destination, existing.trimEnd() + "\n\n" + moved + "\n");
    const replacementsForFile = edits.get(source) ?? [];
    replacementsForFile.push([current, replacements.has(heading) ? heading + "\n\n" + replacements.get(heading) : ""]);
    edits.set(source, replacementsForFile);
  }
  rows[index] = fields;
}
for (const [file, oldLink, newLink] of [
  [".agents/skills/creative-sequence-design/references/full-reference-design.md",
    "../../visual-treatment-planning/SKILL.md#逐场确认上屏原文",
    "../../visual-treatment-planning/references/art-direction.md#逐场确认上屏原文"],
  [".agents/skills/production-coordinator/references/task-routing.md",
    "../SKILL.md#四、正式制作准备", "project-writes.md#采用制作与交付"],
  ...["production-director/SKILL.md", "_shared/SCENE_DESIGN_HANDOFF.md"].map(file => [
    ".agents/skills/" + file, "../visual-treatment-planning/SKILL.md#全片禁用素材与制作说明",
    "../visual-treatment-planning/references/art-direction.md#全片禁用素材与制作说明"]),
  [".agents/skills/visual-treatment-planning/references/art-direction.md",
    "../SKILL.md#全片禁用素材与制作说明", "#全片禁用素材与制作说明"]
]) {
  const content = changes.get(file) ?? await load(file);
  if (content.includes(oldLink)) changes.set(file, content.replaceAll(oldLink, newLink));
}
for (const [destination, content] of changes) {
  files.set(destination, content);
}
for (const fields of rows.filter(Array.isArray)) {
  const [source, heading, destination] = fields;
  if (source === destination) continue;
  const target = sections(await load(destination)).get(heading);
  assert.ok(target, `${destination}: ${heading}`);
  const skill = source.split("/")[2];
  const original = sections(await load(`deliveries/skill-layering-baseline/${skill}.md`)).get(heading);
  assert.equal(target.replace(links, "]()"), original.replace(links, "]()"));
  for (const [, link] of target.matchAll(links)) {
    if (/^[a-z]+:/i.test(link)) continue;
    const [name, fragment] = link.split("#");
    const resolved = name ? path.join(path.dirname(destination), decodeURIComponent(name)) : destination;
    const body = await load(resolved);
    if (fragment && resolved.endsWith(".md")) {
      const anchors = [...sections(body).keys()].map(value => value.replace(/^#+ /, ""));
      assert.ok(anchors.some(value => value === decodeURIComponent(fragment) || anchorId(value) === decodeURIComponent(fragment)),
        `找不到章节链接：${destination} → ${link}`);
    }
  }
}
for (const [source, replacementsForFile] of edits) {
  let content = await load(source);
  for (const [original, replacement] of replacementsForFile) {
    assert.ok(content.includes(original));
    content = content.replace(original, replacement);
  }
  files.set(source, content);
}
for (const [index, fields] of rows.entries()) {
  if (!Array.isArray(fields)) continue;
  const [source, heading, destination] = fields;
  const target = sections(await load(destination)).get(heading);
  assert.ok(target, `${destination}: ${heading}`);
  const skill = source.split("/")[2];
  const original = sections(await load(`deliveries/skill-layering-baseline/${skill}.md`)).get(heading);
  if (source === destination) {
    for (const paragraph of original.split(/\n\n+/).slice(1))
      assert.ok((await load(source)).includes(paragraph), `常驻段落丢失：${source} ${heading}`);
  }
  fields[4] = source === destination ? "保留" : "完整迁移";
  fields[5] = hash(original);
  fields[6] = hash(target);
  fields[7] = [...original.matchAll(links)].map(match => match[1]).join("；") || "无";
  fields[8] = [...target.matchAll(links)].map(match => match[1]).join("；") || "无";
  fields[9] = "已逐段核对";
  rows[index] = "| " + fields.join(" | ") + " |";
}
rows[2] = "基准：64098f069924e71f8b2afc899ed9e2ec6329b174。原件备份见 skill-layering-baseline/。每行指标题到下一标题之前的原文；SHA256 统一使用 LF 且忽略章节尾空白。";
for (const [destination, content] of changes) {
  await writeFile(destination, content);
  assert.equal(await readFile(destination, "utf8"), content);
}
await writeFile(ledger, rows.join("\n") + "\n");
for (const source of edits.keys()) await writeFile(source, files.get(source));
