import type { ProjectSnapshot, RevisionRecord } from "@videocut/contracts";

/** 已解码合成帧登记在预览任务上，可跨页读回。 */
export interface PreviewInspectionEvidence {
  revision: number;
  sourcePreviewJobId: string;
  sourceHash?: string;
  inspectedAt: string;
  frames: Array<{ frame: number; relativePath: string }>;
}

/** 当前 Revision 与其可编辑快照是仓储对应用层暴露的最小读取合同。 */
export interface ProjectState {
  revision: Omit<RevisionRecord, "snapshot">;
  snapshot: ProjectSnapshot;
  reviews: import("@videocut/contracts").ProjectReviews;
}

/** 调用方基于的 Revision 已经不是项目当前 Revision。 */
export class RevisionConflictError extends Error {
  constructor(public readonly expected: number, public readonly actual: number) {
    super(`Revision 已过期：请求基于 ${expected}，当前为 ${actual}`);
  }
}

/** 项目、Revision、任务或导出产物不存在。 */
export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
  }
}
