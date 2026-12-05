import { z } from "zod";
import { referenceReviewToolInputSchema, responsibilityReviewToolInputSchema } from "../../../../packages/contracts/src/editorial-inputs.js";

export const referenceReviewFromTool = (ref: z.infer<typeof referenceReviewToolInputSchema>) => ({
  productionRunId: ref.production_run_id, decisionId: ref.decision_id, sceneId: ref.scene_id, referenceKind: ref.reference_kind,
  referenceId: ref.reference_id, sourceSha256: ref.source_sha256, targetRole: ref.target_role, startMs: ref.start_ms, endMs: ref.end_ms,
  originalRelation: ref.original_relation, actualImplementation: ref.actual_implementation, difference: ref.difference,
  outcome: ref.outcome, impact: ref.impact, findingId: ref.finding_id
});

export const responsibilityReviewFromTool = (review: z.infer<typeof responsibilityReviewToolInputSchema>) => ({
  responsibility: review.responsibility, assignmentId: review.assignment_id, decisionIds: review.decision_ids,
  outcome: review.outcome, observation: review.observation, impact: review.impact, findingId: review.finding_id
});

export const productionCompletionScopeSchema = z.discriminatedUnion("kind", [z.object({ kind: z.literal("project") }), z.object({ kind: z.literal("beats"), beat_ids: z.array(z.string().min(1)).min(1) }), z.object({ kind: z.literal("objects"), object_ids: z.array(z.string().min(1)).min(1) }), z.object({ kind: z.literal("frames"), start_frame: z.number().int().nonnegative(), end_frame: z.number().int().positive() })]);

export const productionOperationIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/u);

export const applicationCompletionScope = (scope: z.infer<typeof productionCompletionScopeSchema>) => scope.kind === "beats" ? { kind: "beats" as const, beatIds: scope.beat_ids } : scope.kind === "objects" ? { kind: "objects" as const, objectIds: scope.object_ids } : scope.kind === "frames" ? { kind: "frames" as const, startFrame: scope.start_frame, endFrame: scope.end_frame } : { kind: "project" as const };

export const hostAssignmentReceipt = Symbol("hostAssignmentReceipt");
