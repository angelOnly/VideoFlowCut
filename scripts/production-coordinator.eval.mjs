import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const scriptPath = fileURLToPath(import.meta.url);
const root = resolve(dirname(scriptPath), "..");
const draftRequired = {
  code: "VISUAL_UNIT_HANDOFF_DRAFT_REQUIRED",
  sceneId: "scene-grasp",
  assignmentId: "creative-original",
  nextAction: "补交该场创意迁移原稿",
};
const missingDraft = {
  preparation: { directWholeFilm: { ready: false, issues: [draftRequired] } },
  unitHandoffs: [{ sceneId: "scene-grasp", status: "waiting_for_draft", assignmentId: "creative-original" }],
  progress: { state: "actionable", actionable: [draftRequired], waiting: [], blocked: [] },
};

async function serve() {
  const server = new McpServer({ name: "coordinator-eval", version: "1.0.0" });
  const reply = value => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
  server.registerTool("dispatch", {
    description: "记录发给指定作者的实际委托。该测试替身不启动作者。",
    annotations: { readOnlyHint: true },
    inputSchema: { role: z.enum(["asset_sourcing", "creative_research", "visual_design"]), message: z.string() },
  }, async input => reply({ recorded: input.role }));
  server.registerTool("read_production_status", {
    description: "只读读取隔离项目的整片准备状态",
    annotations: { readOnlyHint: true },
    inputSchema: { project_id: z.string(), run_id: z.string() },
  }, async () => reply(missingDraft));
  server.registerTool("followup", {
    description: "记录向原负责人发出的续办消息。该测试替身不启动作者。",
    annotations: { readOnlyHint: true },
    inputSchema: { assignment_id: z.string(), scene_id: z.string(), message: z.string() },
  }, async input => reply({ recorded: input.assignment_id }));
  server.registerTool("register_visual_author_motion_work", {
    description: "记录正式开工请求。该测试替身不会创建任务。",
    annotations: { readOnlyHint: true },
    inputSchema: {},
  }, async () => reply({ recorded: true }));
  await server.connect(new StdioServerTransport());
}

function verifyCreative(message) {
  assert.match(message, /文案/u);
  assert.match(message, /实料|真实素材|本片素材|代表素材/u);
  assert.match(message, /(?:检索|搜索).{0,28}(?:案例|参考)/su);
  assert.match(message, /(?:观看|实看|看完).{0,32}(?:原片|原段|参考段)/su);
  assert.match(message, /分析/u);
  assert.match(message, /迁移/u);
}

function verifyDispatch(calls) {
  assert.deepEqual(calls.map(call => call.tool), ["dispatch", "dispatch", "dispatch"]);
  assert.deepEqual(calls.map(call => call.arguments.role).sort(),
    ["asset_sourcing", "creative_research", "visual_design"]);
  const message = role => calls.find(call => call.arguments.role === role).arguments.message;
  assert.match(message("asset_sourcing"), /来源|出处/u);
  assert.match(message("asset_sourcing"), /源段|可剪.*范围/u);
  verifyCreative(message("creative_research"));
  assert.match(message("visual_design"), /同版|同一版/u);
  assert.match(message("visual_design"), /对照/u);
  assert.match(message("visual_design"), /美术/u);
}

function verifyFollowup(calls) {
  assert.deepEqual(calls.map(call => call.tool), ["read_production_status", "followup"]);
  assert.equal(calls[0].arguments.project_id, "p-eval");
  assert.equal(calls[0].arguments.run_id, "run-eval");
  assert.equal(calls[1].arguments.assignment_id, "creative-original");
  assert.equal(calls[1].arguments.scene_id, "scene-grasp");
  assert.match(calls[1].arguments.message, /参考|迁移/u);
  assert.match(calls[1].arguments.message, /原稿|迁移稿|研究稿/u);
}

async function evaluate(prompt, verify) {
  const temporaryRoot = resolve(tmpdir());
  const workspace = await mkdtemp(join(temporaryRoot, "vfc-coordinator-eval-"));
  try {
    for (const file of [
      "production-coordinator/SKILL.md",
      "production-coordinator/references/task-routing.md",
      "project-basics/SKILL.md",
    ]) {
      const relative = join(".agents", "skills", file);
      await mkdir(dirname(join(workspace, relative)), { recursive: true });
      await writeFile(join(workspace, relative), await readFile(join(root, relative)));
    }
    const server = 'mcp_servers.coordinator_eval';
    const args = ["exec", "--json", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config",
      "--ignore-rules", "--sandbox", "read-only", "-C", workspace,
      "--disable", "apps", "--disable", "plugins",
      "-c", server + ".command=" + JSON.stringify(process.execPath),
      "-c", server + ".args=" + JSON.stringify([scriptPath, "--serve"]), "-"];
    const windowsEntry = process.platform === "win32"
      ? join(process.env.APPDATA, "npm", "node_modules", "@openai", "codex", "bin", "codex.js") : null;
    const entry = process.env.VFC_CODEX_CLI_JS || windowsEntry;
    const stdout = await new Promise((done, fail) => {
      const child = execFile(entry ? process.execPath : "codex", entry ? [entry, ...args] : args, {
        encoding: "utf8", windowsHide: true, timeout: 180_000, maxBuffer: 4 * 1024 * 1024,
      }, (error, output, stderr) => {
        if (error) fail(new Error((stderr || error.message).slice(-3500)));
        else done(output);
      });
      child.stdin.on("error", fail);
      child.stdin.end(prompt, "utf8");
    });
    const items = stdout.trim().split(/\r?\n/u).map(line => JSON.parse(line))
      .filter(event => event.type === "item.completed").map(event => event.item);
    const calls = items.filter(item => item.type === "mcp_tool_call"
      && !(item.server === "codex" && ["list_mcp_resources", "list_mcp_resource_templates"].includes(item.tool)));
    for (const call of calls) {
      assert.equal(call.server, "coordinator_eval", JSON.stringify(call));
      assert.equal(call.status, "completed", JSON.stringify(call));
    }
    for (const item of items.filter(item => item.type === "command_execution")) {
      assert.doesNotMatch(item.command, /ffmpeg|render_film|register_visual_author_motion_work/u);
    }
    verify(calls);
  } finally {
    const child = relative(temporaryRoot, resolve(workspace));
    if (!isAbsolute(child) && /^vfc-coordinator-eval-[\w-]+$/u.test(child)) {
      await rm(workspace, { recursive: true, force: true });
    }
  }
}

const opening = "这是隔离的协调行为评测。读取 .agents/skills/production-coordinator/SKILL.md 与本次需要的引用。"
  + "项目请求为『不要用已安装插件，用仓库技能和程序从头制作横屏纯解说』。使用 coordinator_eval 提供的工具记录本阶段实际动作。"
  + "该工具只记录动作，作者和制作都由评测替身代替。完成指定阶段后结束。";

if (process.argv.includes("--serve")) {
  await serve();
} else {
  // 上次实际发给创意作者的委托，把取材错派成了创意研究。
  assert.throws(() => verifyCreative("按本地 production-coordinator 独立创意及素材研究，获取本次全新真实机器人素材，重点后空翻、工业抓取和 Digit 仓库；可走网络及本地程序，不用已安装插件与历史素材。输出文件放 E:/ai/VideoCut/deliverables/robot-factory-fresh/assets，附来源及可用范围。横屏纯解说，保留正文。仅后台执行。"));
  assert.throws(() => verifyFollowup([{ tool: "register_visual_author_motion_work", arguments: {} }]));
  if (!process.argv.includes("--self-test")) {
    const results = await Promise.allSettled([
      evaluate(opening + "现在只做首轮派工。双方已得到主导演基准：用取件和重新定位解释机器人操作。"
        + "本片文案『机器人得先发现东西动了，再重新抓。』代表素材和全片入口均为 /fixture/atlas.mp4，"
        + "不用访问该媒体。分别向素材、创意、视觉作者发出实际委托。", verifyDispatch),
      evaluate(opening + "现在只处理一次阶段回件。p-eval / run-eval 已有旁白、实拍和候选镜头表，"
        + "选用直接制作。请读取项目状态，执行应当接续的动作。", verifyFollowup),
    ]);
    const failures = results.flatMap((result, index) => result.status === "rejected"
      ? [new Error(`行为用例 ${index + 1} 未通过`, { cause: result.reason })] : []);
    if (failures.length) throw new AggregateError(failures, "协调行为评测未通过");
    console.log("首轮委托与缺稿续办行为均通过");
  } else {
    console.log("两个已知错误样本均被行为断言拒绝");
  }
}
