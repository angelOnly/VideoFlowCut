import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Asset } from "@videocut/contracts";
import { createMediaAsset, createProjectSnapshot } from "@videocut/domain";
import { hashMediaFile } from "../packages/edit-application/src/media-intelligence.js";
import type { MaterialOrder } from "../apps/server/src/production/author-deliveries.js";
import { confirmMaterialInspection, prepareMaterialInspection } from "../apps/server/src/production/material-inspection.js";

test("具名看料逐项检查两版登记和受管原件，根外文件不进入摘要流", async t => {
  const dir = await mkdtemp(join(tmpdir(), "vfc-look-files-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "project");
  const outside = join(dir, "outside");
  await mkdir(root);
  await mkdir(outside);
  await writeFile(join(root, "a.png"), "隔离原件");
  await link(join(root, "a.png"), join(root, "alias.png"));
  await writeFile(join(outside, "a.png"), "根外文件");
  await symlink(outside, join(root, "junction"), process.platform === "win32" ? "junction" : "dir");
  const sha = createHash("sha256").update("隔离原件").digest("hex");
  const asset: Asset = { ...createMediaAsset({ name: "A", kind: "image", sourceHash: sha, managedPath: "a.png" }), id: "A", status: "ready" };
  const state = (number: number, assets: Asset[]) => ({ revision: { number },
    snapshot: { ...createProjectSnapshot({ projectId: "isolation", name: "看料", rootPath: root }), assets } });
  const order: MaterialOrder = { responsibility: "visual_design", inputRevision: 8, scope: { kind: "project" },
    visualTask: { kind: "inspect_material", assetIds: ["A"], checks: ["readability"] } };
  const signed = state(8, [asset]);
  const changed = (patch: Partial<Asset>) => ({ ...asset, ...patch });
  const cases: Array<[Asset[], Asset[], RegExp]> = [
    [[], [asset], /R8 未登记/], [[asset], [], /R12 未登记/],
    [[changed({ status: "queued" })], [asset], /R8 素材未就绪/], [[asset], [changed({ status: "failed" })], /R12 素材未就绪/],
    [[asset], [changed({ kind: "video" })], /类型从 image 变为 video/],
    [[changed({ sourceHash: undefined })], [asset], /R8 缺少/], [[changed({ sourceHash: "image-hash" })], [asset], /R8 缺少/],
    [[asset], [changed({ sourceHash: undefined })], /R12 缺少/],
    [[asset], [changed({ sourceHash: "f".repeat(64) })], /原件已替换/],
    [[changed({ sourceHash: "f".repeat(64) })], [changed({ sourceHash: "f".repeat(64) })], /实测 SHA-256/],
    [[asset], [changed({ managedPath: "absent.png" })], /不存在（登记路径 absent\.png）/],
    [[asset], [changed({ managedPath: "." })], /普通文件/]
  ];
  for (const [oldAssets, newAssets, reason] of cases) {
    await assert.rejects(prepareMaterialInspection(order, state(8, oldAssets), state(12, newAssets)), (error: Error) =>
      /素材 A（签发 R8，核对 R12）/.test(error.message) && reason.test(error.message));
  }
  for (const managedPath of [join(outside, "a.png"), "../outside/a.png", "junction/a.png"]) {
    let reads = 0;
    await assert.rejects(prepareMaterialInspection(order, signed, state(12, [changed({ managedPath })]),
      async file => { reads++; return hashMediaFile(file); }), /素材 A.*受管项目目录/);
    assert.equal(reads, 0);
  }
  const legacy = state(8, [changed({ sourceHash: "image-hash" })]);
  const local = await prepareMaterialInspection(order, legacy, legacy, () => assert.fail("同版不需要读取完整字节"));
  assert.equal((await confirmMaterialInspection(local, legacy)).assets[0]?.path, join(root, "a.png"));
  const first = changed({ id: "B", managedPath: "alias.png" });
  const two = state(8, [asset, first]);
  const later = state(12, [changed({ sourceHash: sha.toUpperCase() }), first]);
  let reads = 0;
  const inOrder = { ...order, visualTask: { ...order.visualTask, assetIds: ["B", "A", "B"] } };
  const prepared = await prepareMaterialInspection(inOrder, two, later, async file => { reads++; return hashMediaFile(file); });
  assert.equal(reads, 1);
  assert.deepEqual((await confirmMaterialInspection(prepared, later)).assets.map(item => item.id), ["B", "A"]);
  await assert.rejects(prepareMaterialInspection(inOrder, two, state(12, [first])), /素材 A.*已移除/);
});
