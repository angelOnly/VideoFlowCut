import { z } from "zod";

const identifier = z.string().trim().min(1);
const sourceMs = z.number().finite().nonnegative();
const frame = z.number().int().nonnegative();
const author = { assignmentId: identifier, inputRevision: z.number().int().positive() };
const rangeMs = z.object({ startMs: sourceMs, endMs: sourceMs }).strict();
const rangeFrames = z.object({ startFrame: frame, endFrame: frame }).strict();
export const legacyReferenceTemplateSchema = z.object({
  templateElements: z.array(z.object({
    elementId: identifier, kind: z.enum(["video_slot", "typography", "graphic", "background", "camera", "transition"]),
    sourceRange: rangeMs, visualDescription: identifier, layout: identifier, motion: identifier.optional(), required: z.boolean()
  }).strict()),
  substitutions: z.array(z.object({
    elementId: identifier, targetType: z.enum(["asset", "text", "retain"]),
    assetId: identifier.optional(), sourceRange: rangeMs.optional(), replacementText: identifier.optional(),
    adaptation: identifier.optional(), targetRange: rangeFrames
  }).strict()),
  deviations: z.array(z.object({
    elementId: identifier, original: identifier, reason: identifier, replacement: identifier, confirmed: z.boolean(),
    approvalProgressId: identifier, targetRange: rangeFrames
  }).strict()).optional()
}).strict();
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);

export const referenceRequirementSchema = z.enum(["visual", "original_speed"]);
export const referenceWatchModeSchema = z.enum(["sampled_frames", "original_speed"]);
export const playbackExcerptsSchema = z.array(z.object({ range: rangeMs, evidenceRef: identifier, observation: identifier }).strict());

const reverseAuditSchema = z.object({
  mode: referenceWatchModeSchema.optional(),
  playbackExcerpts: playbackExcerptsSchema.optional(),
  watchedRanges: z.array(rangeMs).min(1),
  observations: z.array(z.object({
    sourceMs, observation: identifier,
    relatedElementIds: z.array(identifier).optional(),
    relatedRelationIds: z.array(identifier).optional(),
    finding: z.enum(["new_element", "split_element", "timing_correction", "identity_correction", "relation_correction", "no_change"])
  }).strict()).min(1),
  evidenceRefs: z.array(identifier).min(1),
  reconciled: z.boolean()
}).strict();

const referenceResearchSchema = z.object({
  referenceId: identifier,
  sourceSha256: sha256,
  sourceRange: rangeMs,
  watchEvidence: z.object({
    mode: referenceWatchModeSchema,
    playbackExcerpts: playbackExcerptsSchema.optional(),
    watchedRanges: z.array(rangeMs).min(1),
    observations: z.array(z.object({
      sourceMs,
      observation: identifier
    }).strict()).min(1),
    evidenceRefs: z.array(identifier).min(1),
    // 历史冻结稿可按原样读回；新完整参考稿在正式提交时检查第二遍记录。
    reverseAudit: reverseAuditSchema.optional(),
    limitations: z.array(identifier).optional()
  }).strict(),
  researchConclusion: identifier
}).strict();

const templateStyleSchema = z.object({
  colors: z.array(z.object({
    role: identifier,
    value: identifier.optional(),
    usage: identifier
  }).strict()).optional(),
  typography: z.object({
    familyStyle: identifier.optional(),
    weight: identifier.optional(),
    sizeHierarchy: identifier.optional(),
    alignment: identifier.optional(),
    behavior: identifier.optional()
  }).strict().optional(),
  material: identifier.optional(),
  hierarchy: identifier.optional(),
  other: identifier.optional()
}).strict();

const motionEventSchema = z.object({
  eventId: identifier,
  type: z.enum(["enter", "move", "hold", "overlap", "takeover", "exit", "transform", "count"]),
  sourceRange: rangeMs,
  description: identifier,
  fromState: identifier.optional(),
  toState: identifier.optional(),
  relationNote: identifier.optional()
}).strict();

const templateElementSchema = z.object({
  elementId: identifier,
  kind: z.enum(["image_slot", "video_slot", "typography", "graphic", "background", "camera", "transition"]),
  sourceRange: rangeMs,
  visualRole: identifier,
  visualDescription: identifier,
  layout: identifier,
  style: templateStyleSchema.optional(),
  motionEvents: z.array(motionEventSchema).optional(),
  motion: identifier.optional(),
  required: z.boolean()
}).strict();

const substitutionFields = {
  elementId: identifier,
  targetRange: rangeFrames,
  adaptation: identifier,
  preservedRole: identifier
};
const substitutionSchema = z.discriminatedUnion("targetType", [
  z.object({
    ...substitutionFields,
    targetType: z.literal("asset"),
    assetIds: z.array(identifier).min(1),
    sourceRanges: z.array(rangeMs.extend({ assetId: identifier }))
  }).strict(),
  z.object({
    ...substitutionFields,
    targetType: z.literal("text"),
    replacementText: identifier
  }).strict(),
  z.object({
    ...substitutionFields,
    targetType: z.literal("retain")
  }).strict()
]);

const templateRelationSchema = z.object({
  relationId: identifier,
  elementIds: z.array(identifier).min(2).refine(
    ids => new Set(ids).size === ids.length,
    "关系须引用不同元素且不得重复"
  ),
  relationType: z.enum(["enter", "hold", "overlap", "takeover", "move_together", "occlusion", "exit"]),
  sourceRange: rangeMs,
  targetRange: rangeFrames,
  description: identifier,
  sequence: z.number().int().nonnegative().optional()
}).strict();

const unresolvedElementSchema = z.object({
  elementId: identifier,
  reason: identifier,
  impact: identifier,
  nextAction: z.enum([
    "source_replacement", "source_range_change", "request_assets",
    "select_reference", "adaptation_request"
  ])
}).strict();
const trialEvidenceSchema = z.object({
  path: identifier,
  sha256,
  coveredRange: rangeFrames
}).strict();
const migrationReviewSchema = z.object({
  preservedElementIds: z.array(identifier),
  unresolvedElements: z.array(unresolvedElementSchema),
  trialEvidence: trialEvidenceSchema.optional(),
  authorConclusion: z.enum(["ready", "blocked", "adaptation_pending"]),
  conclusion: identifier
}).strict();

const templateDeviationSchema = z.object({
  elementId: identifier,
  original: identifier,
  reason: identifier,
  replacement: identifier,
  confirmed: z.boolean(),
  approvalProgressId: identifier,
  targetRange: rangeFrames
}).strict();

export const referenceTemplateSchema = z.object({
  schemaVersion: z.literal(2),
  research: referenceResearchSchema,
  templateElements: z.array(templateElementSchema).min(1),
  substitutions: z.array(substitutionSchema),
  relations: z.array(templateRelationSchema),
  migrationReview: migrationReviewSchema,
  deviations: z.array(templateDeviationSchema).optional()
}).strict();

export type LegacyReferenceTemplate = z.infer<typeof legacyReferenceTemplateSchema>;
export type ReferenceTemplateV2 = z.infer<typeof referenceTemplateSchema>;
export type StoredReferenceTemplate = LegacyReferenceTemplate | ReferenceTemplateV2;

export function parseStoredReferenceTemplate(value: unknown): StoredReferenceTemplate {
  if (value !== null && typeof value === "object" && Object.hasOwn(value, "schemaVersion")) {
    return referenceTemplateSchema.parse(value);
  }
  return legacyReferenceTemplateSchema.parse(value);
}

export function isReferenceTemplateV2(template: StoredReferenceTemplate): template is ReferenceTemplateV2 {
  return "schemaVersion" in template && template.schemaVersion === 2;
}

export const referenceMappingMetadataSchema = z.object({
  referenceId: z.string().min(1),
  referenceKind: z.enum(["creative", "motion"]),
  unitId: z.string().trim().min(1),
  use: z.enum(["primary", "support"]),
  researchDecisionId: z.string().min(1),
  startMs: z.number().finite().nonnegative(),
  endMs: z.number().finite().positive(),
  targetRole: z.string().min(1),
  treatment: z.string().min(1),
  preserveRelation: z.string().min(1),
  targetRange: z.object({
    startFrame: z.number().int().nonnegative(),
    endFrame: z.number().int().positive()
  }).strict()
}).strict().partial();

const referenceMappingV2TemplateSchema = referenceTemplateSchema
  .partial().required({ schemaVersion: true });
const referenceMappingLegacyTemplateSchema = legacyReferenceTemplateSchema.partial();

export const referenceMappingSchema = z.union([
  referenceMappingMetadataSchema,
  referenceMappingMetadataSchema.merge(referenceMappingV2TemplateSchema).strict(),
  referenceMappingMetadataSchema.merge(referenceMappingLegacyTemplateSchema).strict()
]);

export type ReferenceMappingInput = z.infer<typeof referenceMappingSchema>;
export type StoredPrimaryReferenceMapping = StoredReferenceTemplate & z.infer<typeof referenceMappingMetadataSchema> & {
  unitId: string;
  use: "primary";
};

export function parseIncomingTemplateProjection(
  mapping: ReferenceMappingInput,
  frozenTemplate: StoredReferenceTemplate
) {
  const supplied = Object.fromEntries(Object.entries(mapping).filter(
    ([key, value]) => !Object.hasOwn(referenceMappingMetadataSchema.shape, key)
      && (key === "schemaVersion" || value !== undefined)
  ));
  if (Object.keys(supplied).length === 0) return undefined;

  const schema = isReferenceTemplateV2(frozenTemplate)
    ? referenceMappingV2TemplateSchema
    : referenceMappingLegacyTemplateSchema;
  return schema.parse(supplied);
}

export function normalizeTemplateForComparison(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeTemplateForComparison);
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => [key, normalizeTemplateForComparison(item)]);
  return Object.fromEntries(entries);
}


export const deviationRequestSchema = z.object({
  sceneId: identifier, unitId: identifier,
  reference: rangeMs.extend({ kind: z.enum(["creative", "motion"]), id: identifier,
    sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u) }),
  elementId: identifier, original: identifier, replacement: identifier, targetRange: rangeFrames
}).strict().refine(item => item.reference.startMs < item.reference.endMs && item.targetRange.startFrame < item.targetRange.endFrame,
  "改编申请须有有效的原片与本片范围");

export const deviationDecisionSchema = z.object({
  progressId: identifier, outcome: z.enum(["approved", "rejected"]), reason: identifier
}).strict();

export type DeviationApproval = {
  request: z.infer<typeof deviationRequestSchema>;
  decision: z.infer<typeof deviationDecisionSchema>;
  projectId: string;
  runId: string;
  creativeAssignmentId: string;
  directorAssignmentId: string;
  directorAgentId: string;
  requestTicket: string;
  decisionTicket: string;
};

export const productionUnitModeSchema = z.enum(["full_reference", "local_mechanism"]);
export type ProductionUnitMode = z.infer<typeof productionUnitModeSchema>;

// 交接工具与作者使用同一组 Markdown 小节，正文仍按原文冻结。
export const legacyFullReferenceDraftSections = [
  "整片视觉研究", "原片完整表现", "本片素材与源范围", "本片完整演出",
  "必须保留的视觉特征", "替换与补偿", "场间接续"
] as const;
export const legacyFullReferenceObservationSections = [
  "完整模板覆盖", "同状态对照", "连续过程对照", "原片时间", "本片帧段",
  "视频窗口替换", "构图与排版保留", "运动与节奏保留", "实际差异", "删减判断"
] as const;

export const fullReferenceDraftSections = [...legacyFullReferenceDraftSections,
  "A. 原片研究记录", "B. 原片视觉元素清单", "C. 本片替换映射", "D. 连续演出关系", "E. 创意作者迁移结论"] as const;
export const fullReferenceObservationSections = [...legacyFullReferenceObservationSections,
  "逐元素与逐关系复核", "未通过项与修正要求"] as const;

const reviewItemFields = {
  sourceRange: rangeMs,
  targetRange: rangeFrames,
  originalPerformance: identifier,
  actualPerformance: identifier,
  outcome: z.enum(["confirmed", "weakened", "missing", "inconclusive"]),
  impact: identifier.optional(),
  correction: identifier.optional()
};
const elementReviewSchema = z.object({
  elementId: identifier,
  ...reviewItemFields
}).strict();
const relationReviewSchema = z.object({
  relationId: identifier,
  ...reviewItemFields
}).strict();

export const productionUnitHandoffSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("submit_draft"), ...author,
    sceneId: identifier, unitId: identifier.regex(/^[^\r\n]+$/u), startFrame: frame, endFrame: frame,
    creativeDecisionId: identifier,
    mode: productionUnitModeSchema.describe("完整参考迁移或独立委托的局部机制；完整解说新片使用完整参考迁移"),
    body: z.string().min(1).describe(`创意作者的固定 Markdown 正文。完整参考使用带正文的小节：${fullReferenceDraftSections.join("、")}`),
    assets: z.array(z.object({ assetId: identifier,
      role: identifier.optional(), mediaUse: z.enum(["video_slot", "still"]).optional(),
      sourceRange: z.object({ startMs: sourceMs, endMs: sourceMs }).strict().optional()
    }).strict()).describe("本片实际使用的受管素材；视频填写源区间"),
    template: referenceTemplateSchema.optional(),
    expectedBaseDraftId: identifier.nullable().optional(),
    sourceTicket: identifier.optional(),
    adoptedRelation: identifier.optional(),
    materialTrial: z.object({ path: identifier, sha256: z.string().regex(/^[a-f0-9]{64}$/u), durationMs: z.number().positive() }).strict().optional(),
    reference: z.object({ researchDecisionId: identifier, kind: z.enum(["creative", "motion"]), id: identifier,
      sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u), startMs: sourceMs, endMs: sourceMs }).strict()
      .describe("实际观看并采用的连续原片范围；独立局部机制使用 motion 来源"),
  }).strict(),
  z.object({
    action: z.literal("submit_comparison"), ...author, draftId: identifier, comparisonPath: identifier,
    trialSource: z.object({ comparisonReceiptId: identifier, ticket: identifier, workId: identifier, definitionHash: identifier, proofJobId: identifier,
      previewHash: z.string().regex(/^[a-f0-9]{64}$/u),
      projectRange: rangeFrames.extend({ kind: z.literal("frames") }), rootRange: rangeFrames }).strict().optional(),
    stillRange: rangeMs,
    timeMapping: z.array(z.object({ fileMs: sourceMs, sourceMs, projectFrame: frame }).strict()).min(2)
  }).strict(),
  z.object({
    action: z.literal("review_comparison"), ...author, comparisonId: identifier,
    observedRange: rangeMs, outcome: z.enum(["confirmed", "issue", "inconclusive"]), observation: identifier,
    finding: z.object({ sourceMs, projectFrame: frame, gap: identifier, impact: identifier }).strict().optional(),
    elementReviews: z.array(elementReviewSchema).min(1).optional(),
    relationReviews: z.array(relationReviewSchema).optional()
  }).strict(),
  z.object({
    action: z.literal("accept_draft"), ...author, draftId: identifier, sourceMs,
    projectFrame: frame, comparisonId: identifier.optional(), reviewId: identifier.optional(),
    comparisonPath: identifier.optional().describe("仅局部机制直接传入对照文件"),
    observation: identifier.describe(`完整参考使用带正文的小节：${fullReferenceObservationSections.join("、")}；前两项标明对照视频内的时间位置`)
  }).strict(),
  z.object({
    action: z.literal("revise_comparison"), ...author, draftId: identifier,
    comparisonId: identifier, reviewId: identifier, sourceMs, projectFrame: frame,
    gap: identifier, impact: identifier
  }).strict(),
  z.object({
    action: z.literal("return_draft"), ...author, draftId: identifier, sourceMs,
    projectFrame: frame, gap: identifier, impact: identifier
  }).strict()
]).superRefine((input, ctx) => {
  if (input.action !== "submit_draft") return;
  if ((input.mode === "full_reference") !== !!input.template) {
    ctx.addIssue({ code: "custom", path: ["template"],
      message: input.mode === "full_reference" ? `完整参考 ${input.sceneId}/${input.unitId} 必须提交结构化模板` : "局部机制不提交完整参考模板" });
  }
});

export type ProductionUnitHandoffInput = z.infer<typeof productionUnitHandoffSchema>;
