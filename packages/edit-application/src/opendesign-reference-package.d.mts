export interface ReferenceFile {
  sourcePath: string;
  deliveredPath: string;
  sourceSha256?: string;
  sha256?: string;
  localReadable?: boolean;
  localDecode?: "verified";
  mimeType?: string;
  requiredForRun?: boolean;
  uses: Array<{ kind: string; id: string; [key: string]: unknown }>;
}

export interface ReferenceScene {
  sceneId: string;
  status: "ready" | "pending" | "incomplete";
  diagnostics?: string[];
  references?: Array<{ kind: "creative" | "motion"; id: string; sourceSha256: string; startMs: number; endMs: number; purpose?: string; video?: string }>;
  resourceIds?: string[];
  visualRoles?: Array<{ role: string; referenceFunction: string; usage: string;
    assets: Array<{ assetId: string; deliveredPath: string; sourceHash: string; kind?: string; mediaUse?: "still" | "video_slot"; sourceRanges: Array<{ startMs: number; endMs: number }> }> }>;
  visualPlan?: {
    primaryRoles?: string[];
    units?: Array<{ id: string; title: string; startFrame: number; endFrame: number; creativeDecisionId?: string;
      mode: import("../../contracts/src/production-unit-handoff.js").ProductionUnitMode;
      creativeDraftId?: string; manuscriptSha256?: string; handoffReceiptId?: string; comparisonId?: string; reviewId?: string; restage?: { resourceId: string; sourceMs?: number; projectFrame: number };
      trialSource?: NonNullable<Extract<import("../../contracts/src/production-unit-handoff.js").ProductionUnitHandoffInput,
        { action: "submit_comparison" }>["trialSource"]> & { resourceId: string };
      performance?: VisualUnitPerformance }>;
    researchLayers?: Array<{ level: "overallVisual" | "sceneComposition" | "motionMechanisms"; researchDecisionId: string; designExcerpt: string }>;
    referenceMappings?: Array<import("../../contracts/src/production-unit-handoff.js").ReferenceMappingInput
      | import("../../contracts/src/production-unit-handoff.js").StoredPrimaryReferenceMapping>;
    composition?: { opening?: string; primarySubject?: string; supportingSubjects?: string[];
      spatialRelations?: Array<{ roles: string[]; relation: string }>; textAndGraphics?: string; ending?: string };
    sequence?: Array<{ unitId?: string; purpose?: string; subjects?: string[]; action?: string; retainedElements?: string[]; transition?: string }>;
    attentionPath?: string[];
    odBoundaries?: { locked?: string[]; adjustable?: string[]; escalation?: string };
  };
}

export interface VisualUnitPerformance {
  mode?: "continuous_motion" | "quiet_observation" | "direct_cut";
  openingState?: string; primaryRole?: string; retainedRoles?: string[]; respondingRoles?: string[]; handoffRole?: string;
  handoffTo?: { unitId: string; role: string };
  stages?: Array<{ phase: "entry" | "anticipation" | "build" | "key_moment" | "result" | "settle" | "exit";
    startFrame: number; endFrame: number; action: string; visibleRoles: string[] }>;
  quietPurpose?: string; transitionPurpose?: string;
}
export function performanceErrors(unit: NonNullable<NonNullable<ReferenceScene["visualPlan"]>["units"]>[number], roles: Array<{ role: string }>): string[];

export function scopeReferenceManifest(manifest: ReferenceManifest, sceneIds: string[]): ReferenceManifest;
export function assertVisualDesign(scenes: ReferenceScene[], briefText?: string): void;
export function extractAuthorRequest(markdown: string, sceneIds: readonly string[]): AuthorRequest | undefined;
export function readFrozenAuthorRequest(manifest: ReferenceManifest, manifestPath: string, sceneIds?: readonly string[]): Promise<AuthorRequest | undefined>;
export interface AuthorRequest { text: string; sha256: string }

export interface ReferenceManifest {
  projectId: string;
  revision: number;
  briefPath?: string;
  packageRoot?: string;
  projectSnapshot?: { path: string; sha256: string };
  selectedSceneIds?: string[];
  scenes?: ReferenceScene[];
  files: ReferenceFile[];
  diagnostics: Array<{ path?: string; reason: string; requiredForRun?: boolean }>;
  verificationErrors?: Array<{ path: string; reason: string }>;
  [key: string]: unknown;
}

export function prepareReferencePackage(input: Record<string, unknown>, outputRoot: string, libraryRoot?: string): Promise<ReferenceManifest>;
export function verifyReferenceDelivery(manifest: ReferenceManifest, listing: { files: Array<{ path: string; localPath?: string }> },
  revision: number, odProjectId: string, currentProject?: unknown): Promise<{ manifest: ReferenceManifest; prompt?: string }>;

export function probe(path: string): Promise<{ localDecode?: string; durationMs?: number; fps?: number }>;
export function reverseAuditIssues(template: import("../../contracts/src/production-unit-handoff.js").ReferenceTemplateV2,
  source: { startMs: number; endMs: number }): string[];
export function templateReplicationIssues(mapping: Partial<import("../../contracts/src/production-unit-handoff.js").StoredReferenceTemplate> & {
  startMs?: number; endMs?: number; targetRange?: { startFrame: number; endFrame: number };
}, assets: Array<{ assetId: string; kind?: string; mediaUse?: "still" | "video_slot"; sourceRanges: Array<{ startMs: number; endMs: number }> }>): string[];
