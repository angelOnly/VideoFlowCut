import { readFile } from "node:fs/promises";
import { comparisonInputSchema, renderReferenceComparison } from "../apps/server/src/render-reference-comparison.js";

const specPath = process.argv[2];
if (!specPath) throw new Error("用法：node --import tsx scripts/render-reference-comparison.ts <任务 JSON>");
const input = comparisonInputSchema.parse(JSON.parse(await readFile(specPath, "utf8")));
console.log(JSON.stringify(await renderReferenceComparison(input)));
