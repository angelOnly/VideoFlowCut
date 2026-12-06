import { missingMarkdownSections } from "../../../../packages/edit-application/src/production-unit-handoff.js";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { extname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { fullReferenceDraftSections, referenceTemplateSchema } from "../../../../packages/contracts/src/production-unit-handoff.js";
import { probe, reverseAuditIssues } from "../../../../packages/edit-application/src/opendesign-reference-package.mjs";
import type { DirectorOrder } from "./author-deliveries.js";

const text = z.string().trim().min(1);
const ms = z.number().finite().nonnegative();
const index = z.number().int().nonnegative();
const range = z.object({ startMs: ms, endMs: ms }).strict();
const layer = z.discriminatedUnion("state", [
  z.object({ state: z.literal("covered"), note: text }).strict(),
  z.object({ state: z.literal("not_applicable"), reason: text }).strict(),
  z.object({ state: z.literal("pending") }).strict()
]).or(z.object({ state: z.literal("covered"), sourceIndexes: z.array(index).min(1) }).strict());
export const manuscriptSchema = z.object({
  research: z.array(z.object({
    key: text, study: z.object({
      choice: text, why: text, sceneIds: z.array(text).min(1),
      outcome: z.enum(["pending", "researched", "not_applicable"]),
      sources: z.array(range.extend({ id: text, sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u), observation: text })),
      layers: z.object({ overallVisual: layer, sceneComposition: layer, motionMechanisms: layer }).strict(),
      alternatives: z.array(text).optional(), evidence: z.array(text).optional(),
      blockingQuestions: z.array(text).optional(), inputDecisionIds: z.array(text).optional()
    }).strict()
  }).strict()),
  units: z.array(z.object({
    sceneId: text, unitId: text, research: z.object({ decisionId: text }).strict().or(z.object({ key: text }).strict()),
    primary: range.extend({ referenceIndex: index }), bodyPath: text, trialPath: text,
    template: referenceTemplateSchema, adoptedRelation: text.optional(),
    assets: z.array(z.object({ assetId: text, role: text, mediaUse: z.enum(["video_slot", "still"]), sourceRange: range.optional() }).strict()).min(1)
  }).strict()).min(1)
}).strict();

export async function freezeManuscript(manuscript: z.infer<typeof manuscriptSchema>,
  order: DirectorOrder & { draftBaselines?: Record<string, string | null> }, directory: string, assignmentId: string, fps: number) {
  const keys = manuscript.research.map(item => item.key);
  const unitKeys = manuscript.units.map(unit => JSON.stringify([unit.sceneId, unit.unitId]));
  if (new Set(keys).size !== keys.length || new Set(unitKeys).size !== unitKeys.length) throw new Error("原稿研究键或单元重复");
  const research = manuscript.research.map(({ study }) => {
    const layers = { overall_visual: study.layers.overallVisual, scene_composition: study.layers.sceneComposition,
      motion_mechanisms: study.layers.motionMechanisms };
    const layerNotes: Record<string, string> = {};
    const reasons: Record<string, string> = {};
    for (const [name, entry] of Object.entries(layers)) {
      if (entry.state === "not_applicable") reasons[name] = entry.reason;
      if (entry.state === "covered") {
        layerNotes[name] = "note" in entry ? entry.note : entry.sourceIndexes.map(i => {
          const source = study.sources[i];
          if (!source) throw new Error("研究层引用了不存在的原片观察");
          return source.observation;
        }).join("\n");
      }
    }
    return { kind: "research" as const, phase: "creative_research" as const, data: {
      decision: study.choice, rationale: study.why, object_ids: study.sceneIds, alternatives: study.alternatives,
      evidence: study.evidence, input_decision_ids: study.inputDecisionIds, research_outcome: study.outcome,
      research_coverage: { overall_visual: layers.overall_visual.state, scene_composition: layers.scene_composition.state,
        motion_mechanisms: layers.motion_mechanisms.state, layer_notes: layerNotes, not_applicable_reasons: reasons,
        blocking_questions: study.blockingQuestions ?? [] },
      research_references: study.sources.map(source => ({ kind: "creative", id: source.id, source_sha256: source.sourceSha256,
        start_ms: source.startMs, end_ms: source.endMs, observed_relation: source.observation }))
    } };
  });
  const units = await Promise.all(manuscript.units.map(async (unit, i) => {
    const target = order.draftUnits?.find(target => target.sceneId === unit.sceneId && target.unitId === unit.unitId);
    const researchIndex = "key" in unit.research ? keys.indexOf(unit.research.key) : undefined;
    try {
      if (!target || researchIndex === -1 || !isAbsolute(unit.bodyPath) || !isAbsolute(unit.trialPath)) {
        throw new Error(`原稿 ${unit.sceneId}/${unit.unitId} 需要当前票的目标、研究及原件绝对路径`);
      }
      const { authorConclusion, preservedElementIds, unresolvedElements, trialEvidence } = unit.template.migrationReview;
      if (authorConclusion !== "ready" || unresolvedElements.length || !preservedElementIds.length || !trialEvidence)
        throw new Error("E 尚未就绪，请在原票提交阶段进展");
      const study = researchIndex === undefined ? undefined : manuscript.research[researchIndex]?.study;
      if (study && (study.outcome !== "researched" || (study.blockingQuestions?.length ?? 0) > 0))
        throw new Error("E 为 ready 时，本单元关联的研究须为 researched 且不能有 blockingQuestions；请由作者处理阻断问题");
      const auditIssues = reverseAuditIssues(unit.template, unit.primary);
      if (auditIssues.length) throw new Error(auditIssues.join("。"));
      if (unit.assets.some(asset => !target.assetIds.includes(asset.assetId))) throw new Error("原稿引用了本票未授权的素材");
      const { startFrame, endFrame } = trialEvidence.coveredRange;
      if (startFrame < target.startFrame || endFrame > target.endFrame || endFrame <= startFrame)
        throw new Error("E 的试用范围超出本票帧段");
      if (!isAbsolute(trialEvidence.path) || await realpath(trialEvidence.path) !== await realpath(unit.trialPath))
        throw new Error("E 与 trialPath 须引用同一份试用");
      const body = await readFile(unit.bodyPath, "utf8");
      if (!body.trim()) throw new Error("正文为空");
      const missing = missingMarkdownSections(body, fullReferenceDraftSections);
      if (missing.length) throw new Error("完整参考原稿缺少 Markdown 小节或正文：" + missing.join("、"));
      const substitutions = new Map(unit.template.substitutions.map(item => [item.elementId, item]));
      const deviations = new Set(unit.template.deviations?.filter(item => item.confirmed).map(item => item.elementId));
      const points = unit.template.templateElements.flatMap(element => {
        const replacement = substitutions.get(element.elementId);
        if (!replacement || deviations.has(element.elementId)) return [];
        return [
          { id: element.elementId, ms: element.sourceRange.startMs, frame: replacement.targetRange.startFrame },
          { id: element.elementId, ms: element.sourceRange.endMs, frame: replacement.targetRange.endFrame }
        ];
      }).sort((left, right) => left.ms - right.ms || right.frame - left.frame);
      // 正式对照允许小于一帧的插值偏差，只有无法满足该容差时提前退件。
      let highest = points[0];
      for (const point of points) {
        if (highest && highest.frame - point.frame >= 2) {
          throw new Error(`替换映射时序冲突：${highest.id} ${highest.ms}ms → F${highest.frame}，${point.id} ${point.ms}ms → F${point.frame}`);
        }
        if (!highest || point.frame > highest.frame) highest = point;
      }
      const extension = extname(unit.trialPath).toLowerCase();
      if (![".mp4", ".mov", ".webm", ".m4v"].includes(extension)) throw new Error("缺少可播放试用");
      const original = await readFile(unit.trialPath);
      const sha256 = createHash("sha256").update(original).digest("hex");
      if (sha256 !== trialEvidence.sha256) throw new Error("试用 SHA256 与 E 不符");
      const scope = createHash("sha256").update(JSON.stringify([assignmentId, unit.sceneId, unit.unitId])).digest("hex");
      const folder = join(directory, scope);
      await mkdir(folder, { recursive: true });
      const file = join(folder, sha256 + extension);
      const staging = join(folder, randomUUID() + extension);
      // 先探测完整文件，再发布固定路径，供对账或重试读取。
      try {
        await writeFile(staging, original, { flag: "wx" });
        const { durationMs, localDecode } = await probe(staging);
        if (!durationMs || localDecode !== "verified") throw new Error("试用无法解码");
        if (durationMs + 1 < (endFrame - startFrame) * 1000 / fps) throw new Error("试用时长不足以覆盖 E 的帧段");
        await link(staging, file).catch(error => {
          if (error.code !== "EEXIST") throw error;
        });
        if (createHash("sha256").update(await readFile(file)).digest("hex") !== sha256)
          throw new Error("受管试用指纹不符");
        const template = { ...unit.template, migrationReview: { ...unit.template.migrationReview,
          trialEvidence: { ...trialEvidence, path: file, sha256 } } };
        return { kind: "handoff" as const, researchIndex, data: {
          action: "submit_draft", mode: "full_reference", sceneId: target.sceneId, unitId: target.unitId,
          startFrame: target.startFrame, endFrame: target.endFrame, body, assets: unit.assets, template,
          creativeDecisionId: "decisionId" in unit.research ? unit.research.decisionId : undefined,
          manuscriptPrimary: unit.primary, materialTrial: { path: file, sha256, durationMs },
          adoptedRelation: unit.adoptedRelation,
          expectedBaseDraftId: order.draftBaselines?.[unitKeys[i]!]
        } };
      } finally {
        await rm(staging, { force: true });
      }
    } catch (error) {
      return { kind: "handoff" as const, data: { action: "submit_draft", sceneId: unit.sceneId, unitId: unit.unitId,
        manuscriptError: `原稿 ${unit.sceneId}/${unit.unitId} 无法冻结：${error instanceof Error ? error.message : String(error)}` } };
    }
  }));
  return [...research, ...units];
}
