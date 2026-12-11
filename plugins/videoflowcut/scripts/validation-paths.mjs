import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export function validationRoot(repoRoot = resolve(import.meta.dirname, "../../..")) {
  return join(repoRoot, "validation");
}

export async function createValidationRun(name, repoRoot) {
  const root = validationRoot(repoRoot);
  await mkdir(root, { recursive: true });
  const date = new Date().toISOString().slice(0, 10);
  return mkdtemp(join(root, `${name}-${date}-`));
}

// 续办只接回验证根下的任务，避免用验证命令打开其他工作区。
export async function resolveValidationRun(path, repoRoot) {
  const root = await realpath(validationRoot(repoRoot));
  const run = await realpath(path);
  if (dirname(run) !== root) throw new Error("请指定 validation/ 下的本次验证任务目录");
  return run;
}
