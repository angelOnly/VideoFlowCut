import type { BigIntStats } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
import type { Asset, ProjectSnapshot } from "@videocut/contracts";
import { hashMediaFile, managedSourcePath } from "../../../../packages/edit-application/src/media-intelligence.js";
import { isSourceMaterialScope } from "../../../../packages/edit-application/src/production-coordination.js";
import type { MaterialOrder } from "./author-deliveries.js";

export type InspectionSnapshot = { revision: { number: number }; snapshot: ProjectSnapshot };
export type HashOpenedMedia = (file: FileHandle) => Promise<string>;
type CheckedFile = { path: string; state: BigIntStats; sha256?: string };
export type PreparedInspection = {
  signed: InspectionSnapshot; sourceOnly: boolean; files: Map<string, CheckedFile>;
};

export class MaterialInspectionError extends Error {}
// 预检依据在出票前又变了。调用方释放派工锁后可补核一次。
export class InspectionChanged extends MaterialInspectionError {}
export class MaterialFingerprintMismatch extends Error {}

function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function assetAt(state: InspectionSnapshot, id: string) {
  const asset = state.snapshot.assets.find(item => item.id === id);
  const revision = `R${state.revision.number}`;
  if (!asset) throw new Error(`${revision} 未登记该素材或已移除`);
  if (asset.status !== "ready") throw new Error(`${revision} 素材未就绪（${asset.status}）`);
  if (!["image", "video", "actor_video"].includes(asset.kind)) throw new Error(`${revision} 类型 ${asset.kind} 无法看料`);
  return asset;
}

function byteHash(asset: Asset, revision: number) {
  const hash = asset.sourceHash?.toLowerCase();
  if (!hash || !/^[0-9a-f]{64}$/u.test(hash)
    || asset.motion?.output && asset.motion.output.hash.toLowerCase() !== hash
    || asset.motion?.definitionHash?.toLowerCase() === hash && !asset.motion.output) {
    throw new Error(`R${revision} 缺少可核实的媒体字节指纹`);
  }
  return hash;
}

function targetAt(signed: InspectionSnapshot, current: InspectionSnapshot, id: string) {
  const original = assetAt(signed, id);
  const asset = current === signed ? original : assetAt(current, id);
  if (original.kind !== asset.kind) throw new Error(`类型从 ${original.kind} 变为 ${asset.kind}`);
  if (signed.revision.number === current.revision.number) return { asset };
  const expected = byteHash(original, signed.revision.number);
  if (expected !== byteHash(asset, current.revision.number)) throw new Error("两版登记的媒体字节指纹不同，原件已替换");
  return { asset, expected };
}

function materialError(id: string, signed: number, checked: number, error: unknown, managedPath?: string) {
  const code = (error as NodeJS.ErrnoException)?.code;
  const detail = code === "ENOENT" || code === "ENOTDIR" ? "受管文件或目录不存在"
    : code === "EACCES" || code === "EPERM" ? "没有权限打开受管文件"
    : error instanceof Error ? error.message : String(error);
  const file = managedPath === undefined ? "" : `（登记路径 ${managedPath}）`;
  const message = `看料素材 ${id}（签发 R${signed}，核对 R${checked}）${detail}${file}。请导演核对现版原件、恢复文件或续派补材。`;
  return error instanceof InspectionChanged ? new InspectionChanged(message) : new MaterialInspectionError(message);
}

async function locatedFile(root: string, managedPath: string) {
  const path = await managedSourcePath(root, managedPath);
  const state = await stat(path, { bigint: true });
  if (!state.isFile()) throw new Error("受管路径不是普通文件");
  return { path, state };
}

async function readFileIdentity(root: string, managedPath: string, expected: string | undefined,
  cache: Map<string, CheckedFile>, hash: HashOpenedMedia): Promise<CheckedFile> {
  const { path } = await locatedFile(root, managedPath);
  const file = await open(path, "r");
  try {
    const state = await file.stat({ bigint: true });
    const checkPath = async () => {
      const now = await locatedFile(root, managedPath).catch(error => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") throw new InspectionChanged("读取期间受管路径已移除");
        throw error;
      });
      if (now.path !== path || !sameFile(state, now.state)) throw new InspectionChanged("读取期间受管文件已变化");
    };
    // 先确认读句柄仍对应根内登记路径，再读取字节；结束时再核查原路径及句柄。
    await checkPath();
    const key = state.ino ? `${state.dev}/${state.ino}` : path;
    const cached = cache.get(key);
    let sha256: string | undefined;
    if (expected) {
      if (cached && !sameFile(cached.state, state)) throw new InspectionChanged("同一文件在本轮核验中已变化");
      sha256 = cached?.sha256 ?? await hash(file);
      if (!sameFile(state, await file.stat({ bigint: true }))) throw new InspectionChanged("流式读取期间文件已改写");
      await checkPath();
      if (sha256 !== expected) throw new MaterialFingerprintMismatch("受管文件实测 SHA-256 与登记指纹不同");
    }
    const checked = { path, state, sha256 };
    cache.set(key, checked);
    return checked;
  } finally { await file.close(); }
}

export async function verifyManagedMediaFingerprint(root: string, managedPath: string, expected: string) {
  return (await readFileIdentity(root, managedPath, expected, new Map(), hashMediaFile)).path;
}

/** 签发快照决定授权对象的类型。只有点名的源文件需要在派工写事务外读字节。 */
export async function prepareMaterialInspection(order: MaterialOrder, signed: InspectionSnapshot, latest: InspectionSnapshot,
  hash: HashOpenedMedia = hashMediaFile): Promise<PreparedInspection> {
  const scope = order.scope;
  const sourceOnly = isSourceMaterialScope(signed.snapshot, scope);
  const files = new Map<string, CheckedFile>();
  const cache = new Map<string, CheckedFile>();
  if (!sourceOnly && signed.revision.number !== latest.revision.number) return { signed, sourceOnly, files };
  for (const id of new Set(order.visualTask.assetIds)) {
    let managedPath: string | undefined;
    try {
      if (sourceOnly && scope.kind === "objects" && !scope.objectIds.includes(id)) throw new Error("超出导演授权的素材范围");
      const { asset, expected } = targetAt(signed, latest, id);
      managedPath = asset.managedPath;
      files.set(id, await readFileIdentity(latest.snapshot.project.rootPath, managedPath, expected, cache, hash));
    } catch (error) { throw materialError(id, signed.revision.number, latest.revision.number, error, managedPath); }
  }
  return { signed, sourceOnly, files };
}

/** 写事务只重读登记事实与文件身份，最终核对版跟随此次快照。 */
export async function confirmMaterialInspection(prepared: PreparedInspection, latest: InspectionSnapshot) {
  const assets = [];
  const { signed } = prepared;
  if (signed.revision.number > latest.revision.number)
    throw new MaterialInspectionError(`签发 R${signed.revision.number} 超前于核对 R${latest.revision.number}，请导演核对版本`);
  for (const [id, file] of prepared.files) {
    let managedPath: string | undefined;
    try {
      const { asset, expected } = targetAt(signed, latest, id);
      managedPath = asset.managedPath;
      const now = await locatedFile(latest.snapshot.project.rootPath, managedPath);
      if (now.path !== file.path || !sameFile(now.state, file.state) || expected !== file.sha256)
        throw new InspectionChanged("出票前路径、文件身份或核验所需指纹已变化");
      assets.push({ id, path: now.path, sourceHash: expected ?? asset.sourceHash, metadata: asset.metadata });
    } catch (error) { throw materialError(id, signed.revision.number, latest.revision.number, error, managedPath); }
  }
  return { checkedRevision: latest.revision.number, assets };
}
