import { z } from "zod";

const identifier = z.string().trim().min(1);
const sourceMs = z.number().finite().nonnegative();
const frame = z.number().int().nonnegative();
const author = { assignmentId: identifier, inputRevision: z.number().int().positive() };
const rangeMs = z.object({ startMs: sourceMs, endMs: sourceMs }).strict();
const rangeFrames = z.object({ startFrame: frame, endFrame: frame }).strict();
export const referenceTemplateSchema = z.object({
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
export type ReferenceTemplate = z.infer<typeof referenceTemplateSchema>;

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
export const fullReferenceDraftSections = [
  "整片视觉研究", "原片完整表现", "本片素材与源范围", "本片完整演出",
  "必须保留的视觉特征", "替换与补偿", "场间接续"
] as const;
export const fullReferenceObservationSections = [
  "完整模板覆盖", "同状态对照", "连续过程对照", "原片时间", "本片帧段",
  "视频窗口替换", "构图与排版保留", "运动与节奏保留", "实际差异", "删减判断"
] as const;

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
    finding: z.object({ sourceMs, projectFrame: frame, gap: identifier, impact: identifier }).strict().optional()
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
