import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import test from "node:test";

const index = "production-coordinator/references/stage-loading.md";
const phases = [
  ["恢复制作", "production-director", ["source-dispatch.md", "task-routing.md"]],
  ["首轮派工", "production-director", ["task-routing.md"]],
  ["创意研究派工", "creative-sequence-design", ["task-routing.md", "source-dispatch.md"]],
  ["创意正式交件", "creative-reference-to-sequence", ["source-dispatch.md"]],
  ["视觉接件", "visual-treatment-planning", ["task-routing.md"]],
  ["正式制作", "visual-treatment-planning", ["project-writes.md"]]
] as const;

test("阶段加载清单与发行技能指纹一致", async t => {
  const check = async (path: string) => {
    const source = await readFile(`.agents/skills/${path}`);
    const published = await readFile(`plugins/videoflowcut/skills/${path}`);
    const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    assert.equal(hash(published), hash(source), path);
    return source.toString("utf8");
  };
  const rows = (await check(index)).split(/\r?\n/u);
  for (const [phase, role, expected] of phases) {
    const row = rows.find(line => line.startsWith(`| ${phase} |`));
    assert.ok(row, phase);
    const links = [...new Set([...row.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/gu)].map(match => match[1]!))];
    assert.deepEqual(links, [...expected]);
    const files = [`${role}/SKILL.md`, "project-basics/SKILL.md", "production-coordinator/SKILL.md",
      ...links.map(link => posix.join(posix.dirname(index), link))];
    await Promise.all(files.map(check));
    t.diagnostic(`${phase} — ${[index, ...files].join("、")}`);
  }
});
