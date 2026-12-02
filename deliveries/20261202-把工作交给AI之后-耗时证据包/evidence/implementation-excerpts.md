# 本轮源码条款摘录

以下是用于解释日志现象的源代码片段。小标题下的文件名和行号是原仓库定位标签。需要阅读的内容都在本页。

## 岗位队列的单人串行

`production-driver.ts` 第 73–81 行。

```ts
    if (queue.pendingOrders.length || queue.pendingNotifications.length) continue;
    // 同一作者一次只领一张票。不同作者的可投递委托在同一批返回给原制作聊天。
    const busy = new Set(queue.outstanding.map(t => t.agentId));
    const dispatches = queue.dispatches.filter(t => {
      if (t.hostAction === "confirm_delivery" || !t.agentId) return true;
      if (busy.has(t.agentId)) return false;
      busy.add(t.agentId);
      return true;
    });
```

## 项目版本变化时的续派条件

`production-coordination.ts` 第 708–724 行。

```ts
    const latest = await project();
    const { revision, snapshot } = data.stageReview && data.inputRevision !== latest.revision.number
      ? await call<typeof latest>("read_project", { project_id: run.projectId, revision: data.inputRevision }) : latest;
    if (data.inputRevision !== revision.number) {
      const draftEvent = run.unitHandoffs?.find(event => event.action === "submit_draft" && event.draft.id === data.draftId);
      if (!draftEvent || draftEvent.action !== "submit_draft" || !data.expectedHandoff || !unitDraftMatchesSnapshot(draftEvent.draft, snapshot))
        throw new Error("输入版本已变化，请导演核对后重新签发");
      const old = (await call<{ snapshot: typeof snapshot }>("read_project", { project_id: run.projectId, revision: data.inputRevision })).snapshot;
      const sceneId = draftEvent.draft.sceneId;
      const scenes = (state: typeof snapshot) => {
        const mains = state.scenes.filter(s => s.type === "ExplainerScene").sort((a, b) => a.startFrame - b.startFrame);
        const index = mains.findIndex(s => s.id === sceneId);
        return index < 0 ? [] : mains.slice(Math.max(0, index - 1), index + 2);
      };
      if (!isDeepStrictEqual(scenes(old), scenes(snapshot)) || !isDeepStrictEqual(old.speechAsset, snapshot.speechAsset)
        || old.timeline.fps !== snapshot.timeline.fps || old.timeline.width !== snapshot.timeline.width || old.timeline.height !== snapshot.timeline.height)
        throw new Error("场面、相邻接点、声音或画布已有变化，请导演核对后重新签发");
```

## 全新非 Vlog 项目的完整参考范围模式

`production-unit-handoff.ts` 第 19–35 行。

```ts
export function requiresVisualReferenceUnits(report: SkillExecutionReport, snapshot: ProjectSnapshot): boolean {
  return report.intent === "full_creation" && snapshot.project.profile !== "vlog";
}

function missingMarkdownSections(body: string, headings: readonly string[]): string[] {
  const sections = new Map<string, string>();
  const markers = [...body.matchAll(/^#{1,6}[ \t]+(.+?)[ \t]*\r?$/gmu)];
  for (const [index, marker] of markers.entries()) {
    sections.set(marker[1]!, body.slice(marker.index + marker[0].length, markers[index + 1]?.index).trim());
  }
  return headings.filter(heading => !sections.get(heading));
}

function unitModeAllowed(report: SkillExecutionReport, snapshot: ProjectSnapshot, mode: unknown): boolean {
  return requiresVisualReferenceUnits(report, snapshot) ? mode === "full_reference"
    : report.intent === "local_edit" && mode === "local_mechanism";
}
```

## 逐帧图片解码

`motion-renderer.ts` 第 393–401 行。

```ts
            await page.evaluate(async (value) => {
              await (window as unknown as { __motionSeek: (frame: number) => Promise<void> }).__motionSeek(value);
              // 半透明变换图层的增删会复用不同的文字阴影绘制状态；每帧重建布局，保留作品状态以继续检出真实副作用。
              document.body.style.display = "none";
              void document.body.offsetHeight;
              document.body.style.removeProperty("display");
              void document.body.offsetHeight;
              await Promise.all(Array.from(document.images).map((image) => image.decode()));
            }, frame);
```

## 明确声明 Cue 的叙事覆盖

`editorial-review.ts` 第 108–114 行。

```ts
/** 显式覆盖声明优先；锚点只作为未声明覆盖时的内容关联。 */
export function cueCoversBeat(snapshot: ProjectSnapshot, cue: ProjectSnapshot["effectCues"][number], beatId: string): boolean {
  const declared = cue.coveredNarrativeBeatIds !== undefined
    ? cue.coveredNarrativeBeatIds.includes(beatId)
    : cue.semanticAnchor.type === "narrative_beat" && cue.semanticAnchor.targetId === beatId;
  return declared && effectBeatRanges(snapshot, beatId, cue.sceneId).some(range => rangesOverlap(range, cue));
}
```

## 正式导出与草稿的门槛

`export-policy.ts` 第 3–24 行。

```ts
/** 正式文件生成前检查可观察的作品，文件本身的独立审片仍在导出后进行。 */
export function exportDeliveryBlockingIssues(report: QualityReport, input: { referenceGaps: string[]; wholeFilmObserved: boolean }): QualityIssue[] {
  const issues: QualityIssue[] = [];
  const add = (code: string, message: string, objectId?: string) => issues.push({
    id: `${code}:${issues.length}`, level: "blocking", code, message, objectId, blockingPurposes: ["delivery"]
  });
  for (const entry of report.productionReconciliation ?? []) for (const gap of entry.structuralGaps) {
    add("DELIVERY_STRUCTURE_INCOMPLETE", gap.message, gap.objectIds[0]);
  }
  for (const gap of input.referenceGaps) add("DELIVERY_REFERENCE_REVIEW_PENDING", gap);
  if (!input.wholeFilmObserved) add("DELIVERY_AV_REVIEW_PENDING", "当前版本缺少一次从头到尾的连续声画观察。");
  for (const finding of report.editorial.openFindings ?? []) {
    if (["blocking", "major", "inconclusive"].includes(finding.severity)) add("DELIVERY_EDITORIAL_UNRESOLVED", `审片问题尚未复查关闭：${finding.summary}`, finding.id);
  }
  return issues;
}

/** 浏览器、MCP 和 Worker 共用用途门槛；草稿只检查技术条件。 */
export function exportBlockingIssues(report: Pick<QualityReport, "technical"> & Partial<Pick<QualityReport, "deliveryQualityIssues">>, purpose: ExportPurpose) {
  return [...report.technical.filter(entry => entry.level === "blocking" && (!entry.blockingPurposes || entry.blockingPurposes.includes(purpose))),
    ...(purpose === "delivery" ? report.deliveryQualityIssues ?? [] : [])];
}
```

## 整片连续声画记录必须属于当前版本

`index.ts` 第 10738–10742 行。

```ts
    const wholeFilmObserved = duration > 0 && (actualReview?.evidenceRecords ?? []).some(entry => entry.revision === revision
      && entry.method === "audiovisual" && entry.startFrame === 0 && entry.endFrame === duration
      && (!actualReview?.applicableEvidence || !missingReviewRanges(actualReview.applicableEvidence.filter(part =>
        part.evidenceId === entry.id && part.targetRevision === revision), 0, duration).length));
    const deliveryQualityIssues = exportDeliveryBlockingIssues(quality, { referenceGaps, wholeFilmObserved });
```
