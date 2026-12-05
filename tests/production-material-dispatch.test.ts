import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createApplication } from "@videocut/application";
import { createMediaAsset } from "@videocut/domain";
import { hashMediaFile } from "../packages/edit-application/src/media-intelligence.js";
import { advanceProduction, type Call, type DispatchTicket } from "../apps/server/src/production/coordination.js";
import { HostDispatchLog } from "../apps/server/src/production/host-dispatch.js";
import { withProductionMcp } from "../scripts/run-explainer-production.js";

type LookRead = {
  revision: number; inputs: { checkedRevision: number; assets: Array<{ id: string; path: string; sourceHash: string }> };
  sharedProgress: Array<{ id: string; revision: number }>;
};
type Receipt = { deliveries: Array<{ index: number; status: string; error?: string }> };

test("源码看料从 R1 待料到具名复核，独立宿主可在核验期间写进展或推进版本", { timeout: 90_000 }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), "vfc-source-inspection-"));
  const app = createApplication(workspace);
  const runtime = createServer((_, res) => res.end(JSON.stringify({ status: "ready", runtimeId: "isolated",
    releaseId: process.env.VIDEOFLOWCUT_RELEASE_ID ?? "manual", workers: { media: true, render: true } })));
  try {
    await new Promise<void>(done => runtime.listen(0, "127.0.0.1", done));
    const address = runtime.address();
    assert.ok(address && typeof address !== "string");
    const start = { workspace, runtimeOrigin: `http://127.0.0.1:${address.port}`, operationId: "source-only",
      name: "看料隔离验收", authorInput: "依素材原件办理" };
    await withProductionMcp(start, async call => withProductionMcp(start, async peer => {
      const { projectId, runId, dispatches } = await call<{ projectId: string; runId: string; dispatches: DispatchTicket[] }>(
        "coordinate_production", { task: start, command: { action: "open" } });
      const task = { workspace, projectId, runId, runtimeOrigin: start.runtimeOrigin };
      const direct = { ...task, skillsRoot: resolve(".agents/skills") };
      const coordinate = <T = DispatchTicket>(command: Record<string, unknown>, client: Call = call) =>
        client<T>("coordinate_production", { task, command });
      const sent = (ticket: string, agentId: string) => coordinate({ action: "sent", ticket, agentId });
      const director = "/test/director", visual = "/test/visual", material = "/test/assets";
      let signer = dispatches[0]!.ticket;
      await sent(signer, director);
      const sign = (orders: unknown[], ticket = signer) => call<Receipt>("post_production_author_return", { ticket,
        agentId: director, reply: "隔离导演原件", deliveries: orders.map(data => ({ kind: "director_order", data })) });
      const scope = { kind: "project" };
      const look = (inputRevision: number, assetIds: string[]) => ({ responsibility: "visual_design", inputRevision, scope,
        visualTask: { kind: "inspect_material", assetIds, checks: ["readability"] } });
      const waiting = look(1, []);
      const issue = (index: number) => ({ action: "issue" as const, sourceTicket: signer, deliveryIndex: index });
      const inspect = (ticket: string) => coordinate<LookRead>({ action: "read", ticket });
      const regular = { responsibility: "narration", inputRevision: 1, scope, body: "先交文案", expected: "文案" };
      const frames = { kind: "frames", startFrame: 4, endFrame: 8 };
      await assert.rejects(sign([regular, { ...waiting, visualTask: { ...waiting.visualTask, checks: ["invalid"] } }]), /invalid|枚举/iu);
      const orders = [regular, { ...regular, responsibility: "asset_sourcing", shareWithOrderIndexes: [2] }, waiting,
        { ...waiting, body: "混填", expected: "混填" },
        { ...waiting, visualTask: { kind: "inspect_material", checks: ["framing"] } },
        { ...waiting, visualTask: { kind: "inspect_material", assetIds: [] } },
        { ...waiting, visualTask: { ...waiting.visualTask, checks: [] } },
        { ...regular, scope: frames }, { ...waiting, scope: frames }, look(999, []), { ...waiting, artifactId: "mixed" }];
      const receipt = await sign(orders);
      assert.deepEqual((await sign(orders)).deliveries, receipt.deliveries);
      for (const [index, reason] of [[3, /body.*expected/], [4, /assetIds/], [5, /checks/], [6, /checks/], [10, /artifactId/]] as const) {
        assert.equal(receipt.deliveries[index]?.status, "needs_attention");
        assert.match(receipt.deliveries[index]!.error!, reason);
        await assert.rejects(coordinate(issue(index)), reason);
      }
      const narrator = await coordinate(issue(0));
      const sourcing = await coordinate(issue(1));
      await sent(narrator.ticket, "/test/narration");
      await sent(sourcing.ticket, material);
      const projectRoot = app.getProjectRoot(projectId);
      const file = join(projectRoot, "A.png");
      const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nmZkAAAAASUVORK5CYII=", "base64");
      await writeFile(file, bytes);
      const sha = createHash("sha256").update(bytes).digest("hex");
      const asset = { ...createMediaAsset({ name: "A", kind: "image", managedPath: "A.png", sourceHash: sha }),
        status: "ready" as const, id: "A" };
      app.repository.commit(projectId, 1, "文案与首份原件入库", (snapshot, impact) => {
        snapshot.story.title = "首版文案";
        snapshot.assets.push(asset);
        impact.changed.push("A");
        impact.dirtyRanges.push({ startFrame: 7, endFrame: 10, reason: "文案落点" }, { startFrame: 8, endFrame: 12, reason: "相邻范围" });
      });
      const empty = await coordinate(issue(2));
      await sent(empty.ticket, visual);
      const initial = await inspect(empty.ticket);
      assert.equal(initial.revision, 1);
      assert.deepEqual(initial.inputs, { checkedRevision: 2, assets: [] });
      const run = await app.readSkillExecutionReport({ projectId, runId });
      assert.equal(run.assignments.find(item => item.assignmentId === empty.assignmentId)?.inputRevision, 1);
      const sharing = (id: string, revision: number) => coordinate<{ progressId: string }>({ action: "progress", ticket: sourcing.ticket,
        agentId: material, revision, assetId: id, operationId: id, body: "请核看原件 " + id }, peer);
      const progress = await sharing("A", 2);
      assert.deepEqual((await inspect(empty.ticket)).sharedProgress, []);
      const observation = (assetId: string) => call("post_production_author_return", { ticket: empty.ticket, agentId: visual,
        reply: "看片回件", materialObservation: { items: [{ assetId, observation: "实际测试原件可辨" }], needs: [] } });
      await assert.rejects(observation("A"), /共享进展/);
      await coordinate({ action: "progress_sent", progressId: progress.progressId, agentId: visual });
      assert.equal((await inspect(empty.ticket)).sharedProgress[0]?.revision, 2);
      await coordinate({ action: "progress", ticket: empty.ticket, agentId: visual, revision: 2, operationId: "ack",
        replyToProgressId: progress.progressId, body: "读到 A" });
      await assert.rejects(observation("B"), /共享进展/);
      await observation("A");
      await assert.rejects(coordinate(issue(9)), /签发 R999，核对 R2.*超前/);
      const stale = await coordinate(issue(7)).then(() => assert.fail("过期帧段应退回"), (e: Error) => e.message);
      assert.ok(stale.includes(signer) && stale.includes("R1") && stale.includes("R2 [7,10)") && !stale.includes("[8,12)"), stale);
      await assert.rejects(coordinate(issue(8)), /相交改动/);
      const lostHistory: Call = (name, args) => name === "list_revisions" ? Promise.reject(new Error("隔离历史查询故障")) : call(name, args);
      await assert.rejects(advanceProduction(direct, issue(7), lostHistory), /签于 R1.*R2.*frames.*改动明细暂不可用.*隔离历史查询故障/);
      const missingRevision: Call = (name, args) => name === "read_project" && args?.revision === 1
        ? Promise.reject(new Error("不存在 Revision 1")) : call(name, args);
      await assert.rejects(advanceProduction(direct, issue(8), missingRevision), /签发 R1，核对 R2.*不存在 Revision 1/);
      await coordinate({ action: "reject_order", sourceTicket: signer, deliveryIndex: 7, reason: stale });
      const queue = await coordinate<{ directorResults: Array<{ticket: string; result: { index: number; error?: string }}> }>({ action: "next" });
      assert.deepEqual(queue.directorResults.filter(row => row.ticket === signer && row.result.index === 7).map(row => row.result.error), [stale]);
      t.diagnostic(`空单 ${empty.ticket}：签发 R1，核对 R2，初始 0 项，共享 A 随 R2 实际送达。`);

      const second = { ...asset, id: "B" };
      app.repository.commit(projectId, 2, "新增 B", (snapshot, impact) => { snapshot.assets.push(second); impact.changed.push("B"); });
      signer = (await coordinate({ action: "resume_director", operationId: "named" })).ticket;
      await sent(signer, director);
      const named = { ...look(2, ["A"]), assignmentId: empty.assignmentId };
      const objects = { kind: "objects", objectIds: ["A", "B"] };
      await sign([named, { ...named, inputRevision: 3, scope: objects }, { ...named, inputRevision: 3, scope: { kind: "objects", objectIds: ["B"] } },
        named, named, named, named]);
      const rows = () => {
        const log = new HostDispatchLog(join(workspace, "production-dispatch"), true);
        try { return log.related(signer); } finally { log.close(); }
      };
      const countIssued = (index: number) => rows().filter(row => {
        const order = row.context as { sourceTicket?: string; deliveryIndex?: number } | undefined;
        return order?.sourceTicket === signer && order?.deliveryIndex === index;
      }).length;
      let hashCount = 0;
      const duringHash = await advanceProduction(direct, issue(0), call, async handle => {
        hashCount++;
        await handle.read(Buffer.alloc(1), 0, 1, 0);
        const added = await sharing("B", 3);
        assert.ok(rows().find(row => row.ticket === sourcing.ticket)?.progress?.some(p => p.id === added.progressId));
        return hashMediaFile(handle);
      });
      assert.ok("ticket" in duringHash && duringHash.ticket);
      assert.equal(hashCount, 1);
      const namedRead = await inspect(duringHash.ticket);
      assert.equal(namedRead.revision, 2);
      assert.deepEqual(namedRead.inputs, { checkedRevision: 3, assets: [{ id: "A", path: file, sourceHash: sha }] });
      await sent(duringHash.ticket, visual);
      t.diagnostic(`具名单 ${duringHash.ticket}：签发 R2，核对 R3，仅含 A，核验完成前第二宿主已写入并读回 B 的进展。`);
      // 另一次制作尚无视觉分派，直接验证首次登记收件人时采用的授权版本。
      const fresh = await call<{ runId: string; dispatches: DispatchTicket[] }>("coordinate_production", {
        task: { ...start, operationId: "first-object-assignment", projectId }, command: { action: "open" }
      });
      const onFreshRun = <T = DispatchTicket>(command: Record<string, unknown>) =>
        call<T>("coordinate_production", { task: { ...task, runId: fresh.runId }, command });
      const firstSigner = fresh.dispatches[0]!.ticket;
      await onFreshRun({ action: "sent", ticket: firstSigner, agentId: director });
      await sign([{ ...look(3, ["A"]), scope: objects }, { ...regular, inputRevision: 3, scope: objects }], firstSigner);
      const ordinary = await onFreshRun({ action: "issue", sourceTicket: firstSigner, deliveryIndex: 1 });
      app.repository.commit(projectId, 3, "移除未点名的 B", (snapshot, impact) => {
        snapshot.assets = snapshot.assets.filter(item => item.id !== "B");
        impact.changed.push("B");
      });
      const firstVisual = await onFreshRun({ action: "issue", sourceTicket: firstSigner, deliveryIndex: 0 });
      await onFreshRun({ action: "sent", ticket: firstVisual.ticket, agentId: visual });
      const firstRead = await onFreshRun<LookRead>({ action: "read", ticket: firstVisual.ticket });
      assert.equal(firstRead.inputs.checkedRevision, 4);
      assert.deepEqual(firstRead.inputs.assets.map(item => item.id), ["A"]);
      const firstReport = await app.readSkillExecutionReport({ projectId, runId: fresh.runId });
      const firstAssignment = firstReport.assignments.find(item => item.assignmentId === firstVisual.assignmentId);
      assert.equal(firstAssignment?.inputRevision, 3);
      assert.deepEqual(firstAssignment?.scope, objects);
      assert.equal(firstAssignment?.agentId, visual);
      await assert.rejects(onFreshRun({ action: "sent", ticket: ordinary.ticket, agentId: "/test/narration" }), /关联对象不存在.*B/);
      t.diagnostic(`首次对象分派 ${firstVisual.ticket}：R3 授权 A、B，仅点 A；R4 已移除 B，视觉作者实际接票。`);
      assert.equal((await inspect(duringHash.ticket)).inputs.checkedRevision, 3);
      const objectLook = await coordinate(issue(1));
      assert.deepEqual((await inspect(objectLook.ticket)).inputs.assets.map(item => item.id), ["A"]);
      await assert.rejects(coordinate(issue(2)), /素材 A.*超出.*范围/);

      const [one, two] = await Promise.all([coordinate(issue(3)), coordinate(issue(3), peer)]);
      assert.equal(one.ticket, two.ticket);
      assert.equal(countIssued(3), 1);
      assert.ok(!one.sent && !two.sent);
      assert.equal((await coordinate(issue(3), peer)).ticket, one.ticket);
      await sent(one.ticket, visual);
      assert.equal((await coordinate(issue(3), peer)).sent, true);

      // 真实摘要读完、写事务尚未打开时，由独立项目连接更改登记。
      const moved = join(projectRoot, "moved.png");
      await writeFile(moved, bytes);
      let reads = 0;
      const movedTicket = await advanceProduction(direct, issue(4), call, async handle => {
        const result = await hashMediaFile(handle);
        if (++reads === 1) app.repository.commit(projectId, 4, "同字节换受管路径", snapshot => { snapshot.assets[0]!.managedPath = "moved.png"; });
        return result;
      });
      assert.ok("ticket" in movedTicket && movedTicket.ticket);
      assert.equal(reads, 2);
      assert.deepEqual((await inspect(movedTicket.ticket)).inputs.assets.map(item => item.path), [moved]);
      // 在预检结束后的下一次项目读取前换掉同名文件，项目版本没有变。
      let hashFinished = false, swapped = false;
      const swapBeforeCommit: Call = async (name, args) => {
        if (hashFinished && !swapped && name === "read_project") {
          await rename(moved, join(projectRoot, "previous.png"));
          await writeFile(moved, "替换文件");
          swapped = true;
        }
        return call(name, args);
      };
      await assert.rejects(advanceProduction(direct, issue(5), swapBeforeCommit, async handle => {
        const result = await hashMediaFile(handle);
        hashFinished = true;
        return result;
      }), /素材 A.*实测 SHA-256/);
      assert.equal(countIssued(5), 0);
      await writeFile(moved, bytes);
      const failed = await advanceProduction(direct, issue(6), call, async handle => {
        const result = await hashMediaFile(handle);
        app.repository.commit(projectId, 5, "同 ID 替换", snapshot => { snapshot.assets[0]!.sourceHash = "e".repeat(64); });
        return result;
      }).then(() => assert.fail("旧预检不能给已替换素材出票"), (e: Error) => e.message);
      assert.match(failed, /素材 A（签发 R2，核对 R6）.*已替换/);
      assert.equal(countIssued(6), 0);
      t.diagnostic(`退单实录：${failed} 同键记录 0 条。同字节移位锁外二次核验，共读取 2 次；双宿主同键出票记录 1 条。`);
    }));
  } finally {
    await new Promise<void>(done => runtime.close(() => done()));
    app.close();
    await rm(workspace, { recursive: true, force: true });
  }
});
