# 本轮核对所用源码摘录

来自本轮结束后读取的工作树。代码块中的文件名为上游源码标识，仅用于标识原位置。数据库回执是实际运行行为的第一证据。

## 检索 Worker：各查询入口先读文档缓存，后逐批写回

上游文件 "apps/job-worker/src/library-semantic.ts"，原行 19–51。

~~~text
  19 export async function runLibrarySemanticSearch(app:EditingApplication,job:JobRecord,bridge:ComfyUIBridgeClient,adapter:Adapter):Promise<Record<string,unknown>> {
  20   const started=Date.now(),config=semanticConfig(job),store=app.intelligence.store;
  21   if(bridge.apiBaseUrl!==config.apiBaseUrl)bridge=new ComfyUIBridgeClient(config.apiBaseUrl);
  22   const schema=await bridge.getWorkflow(config.embeddingWorkflowId);
  23   // v2 的字段编号由工作流生成；按名称确认能力，实际提交使用返回的编号。
  24   if(!schema.fields.some(field=>field.label==="instruction"))throw new DomainError("向量工作流未提供任务指令字段","MOTION_INSTRUCTION_UNSUPPORTED");
  25   const version={...config,schema:schema.schemaVersion};
  26   let encoded=0,cacheHits=0;
  27   const documents=adapter.documents.map(entry=>{
  28     const key=adapter.cacheKey(entry.identity,version,"document"),vector=store.libraryCache<number[]>(key);
  29     if(vector)cacheHits++;
  30     return {...entry,key,vector};
  31   });
  32   const missing=documents.filter(entry=>!entry.vector);
  33   for(let i=0;i<missing.length;i+=8){
  34     const batch=missing.slice(i,i+8);
  35     const vectors=await embedBatch(app,job,bridge,batch.map(entry=>entry.text),"document",`${adapter.namespace}-doc:${digest(batch.map(entry=>entry.key))}`,adapter.instruction);
  36     batch.forEach((entry,j)=>{entry.vector=vectors[j];store.saveLibraryCache(entry.key,entry.vector);});
  37     encoded+=batch.length;
  38     app.recordJobCheckpoint(job.id,{[`${adapter.namespace}Index`]:{completed:cacheHits+encoded,total:documents.length,source_sha256:adapter.source}});
  39   }
  40   const pools:Record<string,Candidate[]>={};
  41   for(const query of adapter.queries){
  42     const key=adapter.cacheKey(query.trim().normalize("NFC"),version,"query");
  43     let vector=store.libraryCache<number[]>(key);
  44     if(vector)cacheHits++;
  45     else{[vector]=await embedBatch(app,job,bridge,[query],"query",key,adapter.instruction);store.saveLibraryCache(key,vector);encoded++;}
  46     const scores=new Map<string,number>();
  47     for(const entry of documents)scores.set(entry.id,Math.max(scores.get(entry.id)??-1,cosine(vector,entry.vector!)));
  48     pools[query]=[...scores].map(([id,score])=>({id,score})).sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id));
  49   }
  50   adapter.assertCurrent();
  51   return {...adapter.project(pools),diagnostics:{mode:adapter.namespace==="motion"?"hybrid":"semantic",semantic_used:true,model:config.embeddingRevision,workflow:config.embeddingWorkflowId,schema:schema.schemaVersion,instruction_version:adapter.instructionVersion,source_sha256:adapter.source,document_chunks:documents.length,cache_hits:cacheHits,encoded_texts:encoded,elapsed_ms:Date.now()-started}};
~~~

## 同作者票等待与占用

上游文件 "scripts/production-driver.ts"，原行 72–90。

~~~text
  72     }
  73     if (queue.pendingOrders.length || queue.pendingNotifications.length) continue;
  74     // 同一作者一次只领一张票。不同作者的可投递委托在同一批返回给原制作聊天。
  75     const busy = new Map(queue.outstanding.map(t => [t.agentId, t.ticket]));
  76     const deferredDispatches: Array<Pick<DispatchTicket, "ticket" | "responsibility" | "scope" | "inputRevision"> & { blockingTicket: string }> = [];
  77     const dispatches = queue.dispatches.filter(t => {
  78       if (t.hostAction === "confirm_delivery" || !t.agentId) return true;
  79       const blockingTicket = busy.get(t.agentId);
  80       if (blockingTicket) {
  81         deferredDispatches.push({ ticket: t.ticket, responsibility: t.responsibility, scope: t.scope, inputRevision: t.inputRevision, blockingTicket });
  82         return false;
  83       }
  84       busy.set(t.agentId, t.ticket);
  85       return true;
  86     });
  87     const progressDispatches = queue.progressDispatches ?? [];
  88     // 共享原件不占业务委托席位。待决事项才在导演空闲时续接一张决策票。
  89     const hostWork = { ...targetRun, dispatches, progressDispatches, outstanding: queue.outstanding, dispatchDiagnostics: { deferredCount: deferredDispatches.length, deferredDispatches }, waiting: [...jobs.values()] };
  90     const directorFailure = queue.unavailable.find(t => t.responsibility === "director"
~~~

## 同一项目回件的默认基线

上游文件 "scripts/production-author-deliveries.ts"，原行 197–206。

~~~text
 197   }
 198   if (entry.kind === "project_action") {
 199     const { action, params = {}, artifactId, revision = item.revision } = entry.data;
 200     if (item.responsibility !== actionRoles[action] && !(action === "apply_authored_script" && item.responsibility === "director"))
 201       throw new Error("工程交件与实际分派职责不符");
 202     if (item.responsibility === "visual_design") {
 203       const motionTarget = params.target as { action?: string; manifest_sha256?: string; supersedes_job_id?: string; on_success?: unknown } | undefined;
 204       const allowed = visual?.kind === "arrange" ? visual.step === action
 205         : visual?.kind === "produce" ? motionTarget?.action === "whole_film" && (visual.method === "direct"
 206           ? action === "register_visual_work" && motionTarget.manifest_sha256 === visual.manifestSha256
~~~

## 执行前读取质量报告

上游文件 "scripts/production-author-deliveries.ts"，原行 325–341。

~~~text
 325     if (action === "run_render_preflight" || action === "export_delivery") {
 326       const quality = await call<QualityReport>("read_quality_report", { ...target, revision });
 327       const gaps = quality.productionReconciliation?.flatMap(({ beatId, sceneIds, frameRanges, structuralGaps }) =>
 328         structuralGaps.map(gap => ({ beatId, sceneIds, frameRanges, ...gap }))) ?? [];
 329       if (gaps.length) throw new Error(`R${revision} 的全长渲染存在结构缺口，请原视觉作者补齐：${JSON.stringify(gaps)}`);
 330     }
 331     const tool = toolByAction[action as keyof typeof toolByAction] ?? action;
 332     const readback = await call<Record<string, unknown>>(tool, {
 333       ...params, ...target,
 334       ...(!["submit_voice_synthesis", "export_delivery", "run_render_preflight"].includes(action) ? { base_revision_id: revision } : {}),
 335       ...(!["asset_request", "apply_authored_script", "save_plan", "adopt_visual", "prepare_handoff"].includes(action) ? { idempotency_key: operationId } : {}),
 336       ...(["prepare_handoff", "register_visual_work", "start_visual_authoring"].includes(action) ? { production_run_id: item.runId } : {}),
 337       ...(action === "prepare_handoff" ? { operation_id: operationId } : {}),
 338       ...(action === "register_visual_work" ? { visual_author_assignment_id: item.assignmentId } : {}),
 339       ...(action === "save_plan" ? { action: "upsert" } : action === "adopt_visual" ? { action: "adopt" } : {}),
 340       ...(action === "export_delivery" || action === "run_render_preflight" ? { revision, purpose: "delivery" } : {})
 341     });
~~~

## 协调工具映射与未登记检查

上游文件 "apps/server/src/mcp.ts"，原行 3273–3337。

~~~text
3273 const productionTools = {
3274   ...productionMotionTools,
3275   list_revisions: production_list_revisions,
3276   get_editor_url: production_get_editor_url,
3277   record_editorial_quality_review: production_record_editorial_quality_review,
3278   inspect_asset: production_inspect_asset,
3279   manage_asset_requirements: production_manage_asset_requirements,
3280   acquire_media_asset: production_acquire_media_asset,
3281   read_asset_provenance: production_read_asset_provenance,
3282   generate_speech_captions: production_generate_speech_captions,
3283   apply_authored_script: production_apply_authored_script,
3284   read_speech_asset: production_read_speech_asset,
3285   read_speech_timing: production_read_speech_timing,
3286   submit_speech_placement: production_submit_speech_placement,
3287   submit_voice_synthesis: production_submit_voice_synthesis,
3288   manage_visual_treatment: production_manage_visual_treatment,
3289   submit_export: production_submit_export,
3290   run_render_preflight: production_run_render_preflight,
3291   track_export: production_track_export,
3292   read_export_artifact: production_read_export_artifact,
3293   read_project: production_read_project,
3294   start_production_run: production_start_production_run,
3295   read_skill_execution_report: production_read_skill_execution_report,
3296   read_production_status: production_read_production_status,
3297   complete_production_run: production_complete_production_run,
3298   update_production_run: production_update_production_run,
3299   manage_story: production_manage_story,
3300   read_story: production_read_story,
3301   record_creative_decision: production_record_creative_decision,
3302   create_scene: production_create_scene,
3303 };
3304 let productionQueue: Promise<unknown> = Promise.resolve();
3305 server.registerTool("coordinate_production", {
3306   title: "推进整片解说制作",
3307   description: "open 建立或恢复制作，next 查询派工及阶段消息待办，issue 按主导演原件出票，read 领取原票和共享进展。视觉和创意复核票从 context.inputs.draft 读取当前稿号、path、sha256、template 和 reference，由 path 打开同份正文及 A 节。progress 在原票记录在办原件与回复；视觉作者独立观看原片并核对 A、B、C、D 后，用原视觉票记录通过结论，再用 prepare_unit_trial 固定当前稿的试剪源码。发现原稿缺口时在当前视觉票提交 return_draft。progress_sent 登记阶段送达，sent 登记实际收件人，unavailable 记录无法接续的原因。render_unit_proof 输出指定范围校样。reconcile 办理正式回件登记，包括将 manuscript 交 submit_draft 冻结，notify 生成交回主导演的通知票。",
3308   inputSchema: { task: taskSchema, command: commandSchema.default({ action: "next" }) }
3309 }, async ({ task, command }, extra) => {
3310   const work = productionQueue.then(async () => {
3311     if (resolve(task.workspace) !== resolve(workspaceRoot)) throw new Error("任务工作区与当前 MCP 不一致");
3312     await requireAlignedRuntimeRelease();
3313     return advanceProduction({ ...task, workspace: workspaceRoot, runtimeOrigin: process.env.VIDEOFLOWCUT_RUNTIME_ORIGIN ?? task.runtimeOrigin, skillsRoot }, command, async <T>(name: string, args = {}, receiptKind?: "inspect_material") => {
3314       if (name === "register_trial_motion_work") {
3315         const input = args as { project_id: string; revision: number; key: string; work: Parameters<typeof application.registerMotionWork>[0]["work"] };
3316         return application.registerMotionWork({ projectId: input.project_id, baseRevision: input.revision,
3317           idempotencyKey: input.key, work: input.work }) as T;
3318       }
3319       if (name === "render_trial_motion_proof") {
3320         const input = args as { project_id: string; revision: number; key: string; workId: string; definitionHash: string;
3321           frameRange: { startFrame: number; endFrame: number } };
3322         return application.submitMotionBake({ projectId: input.project_id, baseRevision: input.revision,
3323           idempotencyKey: input.key, workId: input.workId, definitionHash: input.definitionHash,
3324           frameRange: input.frameRange, outputIntent: "proof" }) as T;
3325       }
3326       const confirmed = name === "confirmed_host_assignment";
3327       if (name === "create_production_project") {
3328         const parsed = await (production_create_project.inputSchema as z.ZodType).parseAsync(args);
3329         return application.createProject({ ...parsed, creation: {
3330           operationId: task.operationId!, inputHash: createHash("sha256").update(JSON.stringify([parsed, task.authorInput])).digest("hex")
3331         } }) as T;
3332       }
3333       const tool = confirmed ? production_update_production_run : name === "track_job" ? production_track_job : productionTools[name as keyof typeof productionTools];
3334       if (!tool || typeof tool.handler !== "function" || !tool.inputSchema) throw new Error(`未登记协调操作 ${name}`);
3335       const input = await (tool.inputSchema as z.ZodType).parseAsync(args);
3336       const result = await (tool.handler as import("@modelcontextprotocol/sdk/server/mcp.js").ToolCallback<z.ZodRawShape>)(input, confirmed ? Object.assign({}, extra, { [hostAssignmentReceipt]: receiptKind ?? true }) : extra);
3337       const item = result.content.find(entry => entry.type === "text");
~~~

## 出票时检查 Revision

上游文件 "scripts/production-coordination.ts"，原行 782–798。

~~~text
 782       || data.responsibility !== "visual_design" && data.visualTask) throw new Error("视觉票必须指定一种办理事项");
 783     if (Boolean(data.draftUnits) !== (data.expectedHandoff === "submit_draft")
 784       || !data.expectedHandoff && (data.draftId || data.comparisonId || data.reviewId)) throw new Error("正式交接字段与办理事项不符");
 785     const handoffOwner = data.expectedHandoff === "review_comparison" || data.expectedHandoff === "submit_draft" ? "creative_research" : "visual_design";
 786     if (data.expectedHandoff && data.responsibility !== handoffOwner) throw new Error("该交件动作与作者职责不符");
 787     if (data.scope.kind === "frames" && data.scope.endFrame <= data.scope.startFrame) throw new Error("委托帧段为空");
 788     if (!look && (!data.body || !data.expected)) throw new Error("委托须填写正文及交件要求");
 789     const latest = await project();
 790     const { revision, snapshot } = data.stageReview && data.inputRevision !== latest.revision.number
 791       ? await call<typeof latest>("read_project", { project_id: run.projectId, revision: data.inputRevision }) : latest;
 792     if (data.inputRevision !== revision.number && !inspection?.sourceOnly) {
 793       const draftEvent = run.unitHandoffs?.find(event => event.action === "submit_draft" && event.draft.id === data.draftId);
 794       if (!draftEvent || draftEvent.action !== "submit_draft" || !data.expectedHandoff || !unitDraftMatchesSnapshot(draftEvent.draft, snapshot)) {
 795         throw new Error(await staleOrderReason(call, run.projectId, source, cmd.deliveryIndex, data, latest));
 796       }
 797       const old = (await call<{ snapshot: typeof snapshot }>("read_project", { project_id: run.projectId, revision: data.inputRevision })).snapshot;
 798       const sceneId = draftEvent.draft.sceneId;
~~~

## 比较源锚点与项目帧的投影、成片输出范围

上游文件 "packages/edit-application/src/production-unit-handoff.ts"，原行 412–454。

~~~text
 412     if (submitted.mode !== "full_reference" || !videoComparison.test(extname(input.comparisonPath))) invalid("完整参考须提供视频对照");
 413     const { stillRange, timeMapping } = input;
 414     const first = timeMapping[0]!;
 415     const last = timeMapping.at(-1)!;
 416     const msPerFrame = 1000 / current.timeline.fps;
 417     // 文件时钟按本片帧率连续播放，原片变速由逐段锚点明确申报。
 418     if (stillRange.endMs <= stillRange.startMs || stillRange.endMs > first.fileMs
 419       || first.sourceMs !== source.startMs || last.sourceMs !== source.endMs
 420       || first.projectFrame !== submitted.startFrame || last.projectFrame !== submitted.endFrame
 421       || timeMapping.slice(1).some((point, index) => {
 422         const previous = timeMapping[index]!;
 423         return point.fileMs <= previous.fileMs || point.sourceMs <= previous.sourceMs || point.projectFrame <= previous.projectFrame
 424           || Math.abs(point.fileMs - first.fileMs - (point.projectFrame - first.projectFrame) * msPerFrame) > 1;
 425       })) invalid("连续对照的时间映射须按本片帧率覆盖两侧完整采用范围");
 426     const frameAt = (sourceMs: number) => {
 427       const index = timeMapping.findIndex(point => point.sourceMs >= sourceMs);
 428       const right = timeMapping[index]!;
 429       const left = timeMapping[Math.max(0, index - 1)]!;
 430       if (left === right) return right.projectFrame;
 431       return left.projectFrame + (right.projectFrame - left.projectFrame)
 432         * (sourceMs - left.sourceMs) / (right.sourceMs - left.sourceMs);
 433     };
 434     for (const element of submitted.template?.templateElements ?? []) {
 435       const replacement = submitted.template?.substitutions.find(item => item.elementId === element.elementId);
 436       if (replacement && !submitted.template?.deviations?.some(item => item.elementId === element.elementId && item.confirmed)
 437         && (Math.abs(frameAt(element.sourceRange.startMs) - replacement.targetRange.startFrame) >= 1
 438           || Math.abs(frameAt(element.sourceRange.endMs) - replacement.targetRange.endFrame) >= 1)) {
 439         invalid(`模板元素 ${element.elementId} 的替换帧段与连续对照时间映射不一致`);
 440       }
 441     }
 442     const id = `unit_comparison_${randomUUID()}`;
 443     const comparisonPath = join(directory, id + extname(input.comparisonPath));
 444     await mkdir(directory, { recursive: true });
 445     await copyFile(resolve(input.comparisonPath), comparisonPath).catch(() => invalid("无法冻结对照视频"));
 446     try {
 447       const media = await probe(comparisonPath).catch(() => invalid("对照视频无法完整解码"));
 448       if (media.durationMs === undefined || last.fileMs > media.durationMs + 1) invalid("连续对照区间超出视频时长");
 449       return { ...input, id, comparisonPath, comparisonSha256: await hashFile(comparisonPath) };
 450     } catch (error) {
 451       await unlink(comparisonPath).catch(() => undefined);
 452       throw error;
 453     }
 454   }
~~~

## 对照片段拼接与回执锚点

上游文件 "apps/server/src/render-reference-comparison.ts"，原行 23–58。

~~~text
  23 
  24   const frameSeconds = (frame: number) => (frame - first.projectFrame) / fps;
  25   const fit = "scale=960:540:force_original_aspect_ratio=decrease,pad=960:540:(ow-iw)/2:(oh-ih)/2,setsar=1";
  26   const half = (source: number, start: number, duration: number, speed: number, label: string) =>
  27     `[${source}:v]trim=start=${start},setpts=(PTS-STARTPTS)*${speed},fps=${fps},${fit},`
  28     + `tpad=stop_mode=clone:stop_duration=${1 / fps},trim=duration=${duration},setpts=PTS-STARTPTS[${label}]`;
  29   const stillFrames = Math.ceil(fps * 2);
  30   const stillEnd = stillFrames * 1000 / fps;
  31   const stillHalf = (source: number, start: number, label: string) =>
  32     `[${source}:v]trim=start=${start},setpts=PTS-STARTPTS,trim=end_frame=1,${fit},`
  33     + `tpad=stop_mode=clone:stop_duration=${stillEnd / 1000},fps=${fps},trim=end_frame=${stillFrames}[${label}]`;
  34   const graph = [
  35     stillHalf(0, still.sourceMs / 1000, "as"),
  36     stillHalf(1, frameSeconds(still.projectFrame), "bs"),
  37     "[as][bs]hstack[still]"
  38   ];
  39   for (const [index, start] of anchors.slice(0, -1).entries()) {
  40     const end = anchors[index + 1]!;
  41     const duration = frameSeconds(end.projectFrame) - frameSeconds(start.projectFrame);
  42     graph.push(half(0, start.sourceMs / 1000, duration, duration * 1000 / (end.sourceMs - start.sourceMs), `a${index}`),
  43       half(1, frameSeconds(start.projectFrame), duration, 1, `b${index}`), `[a${index}][b${index}]hstack[p${index}]`);
  44   }
  45   graph.push(`[still]${anchors.slice(1).map((_, index) => `[p${index}]`).join("")}concat=n=${anchors.length}:v=1:a=0[v]`);
  46   const child = spawn(process.env.VFC_FFMPEG ?? "ffmpeg", [
  47     "-nostdin", "-n", "-v", "error", "-i", input.reference, "-i", input.trial, "-filter_complex", graph.join(";"),
  48     "-map", "[v]", "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", input.output
  49   ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  50   let diagnostics = "";
  51   child.stderr.setEncoding("utf8").on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-4000); });
  52   await new Promise<void>((resolve, reject) => {
  53     child.once("error", reject);
  54     child.once("close", code => code === 0 ? resolve() : reject(new Error(`对照渲染失败（${code}） ${diagnostics}`)));
  55   });
  56   return { comparisonPath: input.output, stillRange: { startMs: 0, endMs: stillEnd },
  57     timeMapping: anchors.map(point => ({ ...point, fileMs: stillEnd + frameSeconds(point.projectFrame) * 1000 })) };
  58 }
~~~

## 整片直制场面目标

上游文件 "packages/edit-application/src/index.ts"，原行 1459–1467。

~~~text
1459 /** Editing Application 是唯一命令入口；HTTP、MCP 和 Worker 都委托这里。 */
1460 /** 根据场面计算整片同一根时钟的上轨目标。 */
1461 function wholeFilmSceneTargets(scenes: ProjectSnapshot["scenes"], rootStart = scenes[0]?.startFrame ?? 0): MotionAuthoringSceneTarget["target"][] {
1462   return scenes.map(scene => ({ action: "create_cue", sceneId: scene.id, layer: "fullscreen", audioPolicy: "rebind_unchanged_events",
1463     startFrame: scene.startFrame, endFrame: scene.endFrame,
1464     sourceStartFrame: scene.startFrame - rootStart, sourceEndFrame: scene.endFrame - rootStart }));
1465 }
1466 
1467 export class EditingApplication {
~~~

## 整片直制读取采用计划与注册 Work

上游文件 "packages/edit-application/src/index.ts"，原行 3543–3575。

~~~text
3543     }
3544     if (input.work.width !== state.snapshot.timeline.width || input.work.height !== state.snapshot.timeline.height
3545       || input.work.fps !== state.snapshot.timeline.fps || input.work.durationInFrames !== Math.max(scenes.at(-1)!.endFrame, state.snapshot.timeline.durationInFrames)) {
3546       throw new DomainError("整片源码画幅、帧率与时长须与项目一致", "MOTION_AUTHORING_WHOLE_FILM_INVALID");
3547     }
3548     const manifests = new Map<string, ReferenceManifest>();
3549     const continuations: FrozenMotionContinuation[] = [];
3550     for (const target of wholeFilmSceneTargets(scenes, 0)) {
3551       const scene = scenes.find(item => item.id === target.sceneId)!;
3552       validateMotionContinuation(state.snapshot, target);
3553       const ids = state.snapshot.visualTreatments.filter(treatment => {
3554         const ref = treatment.adoptedDecisionRef;
3555         const decision = ref?.productionRunId === report.id ? report.creativeDecisions.find(item => item.id === ref.decisionId && item.phase === "adoption") : undefined;
3556         return treatment.status === "ready" && decision?.deliveryRef?.manifestSha256 === input.manifestSha256
3557           && (treatment.sceneId === scene.id || !treatment.sceneId && treatment.narrativeBeatId && scene.narrativeBeatIds.includes(treatment.narrativeBeatId));
3558       }).map(treatment => treatment.id);
3559       if (!ids.length) throw new MotionAuthoringCoordinationError([{ code: "ADOPTION_PENDING", scope: { kind: "objects", objectIds: [scene.id] },
3560         relatedDecisionIds: [], relatedObjectIds: [scene.id], state: "missing", message: `场面 ${scene.title} 尚未采用画面方案`, nextAction: "续接主导演确认该场" }]);
3561       const authoringInputs = await this.resolveMotionAuthoringInputs({ projectId: input.projectId, productionRunId: report.id, visualTreatmentIds: ids, target }, state, manifests);
3562       this.assertMotionAuthoringInputsCurrent(state.snapshot, scene.id, authoringInputs, true, target);
3563       continuations.push({ request: target, authoringInputs, targetDependencyHash: motionTargetDependencyHash(state.snapshot, target, ids) });
3564     }
3565     const manifest = manifests.get(input.manifestSha256);
3566     if (!manifest || manifests.size !== 1) throw new DomainError("整片采用清单不一致", "MOTION_AUTHORING_DELIVERY_INVALID");
3567     const decisions = new Map(report.creativeDecisions.map(decision => [decision.id, decision]));
3568     const designs = new Map(continuations.map(entry => [(entry.request as Extract<MotionOnSuccess, { action: "create_cue" }>).sceneId,
3569       (entry.authoringInputs ?? []).flatMap(authoring => (decisions.get(authoring.adoptedDecisionRef.decisionId)?.inputDecisionIds ?? [])
3570         .flatMap(id => { const design = decisions.get(id); return design?.phase === "visual_design" && sameVisualDelivery(design.deliveryRef, authoring.deliveryRef) ? [design] : []; }))]));
3571     assertReferenceResearch(report, state.snapshot, manifest, [], scenes.map(scene => scene.id), undefined, undefined, designs);
3572     return this.submitManagedMotion({ ...input, outputIntent: "prepare", wholeFilmContinuations: continuations, directManifestSha256: input.manifestSha256 });
3573   }
3574 
3575   async registerVisualAuthorMotionWork(input: Parameters<EditingApplication["registerMotionWork"]>[0] & {
~~~

## 作品审核的多 Cue 范围投影

上游文件 "packages/edit-application/src/motion-review.ts"，原行 24–60。

~~~text
  24     const cues = snapshot.effectCues.filter(cue => active.effectCueIds.has(cue.id) && cue.workId === work.id
  25       && motionWorkForCue(snapshot, cue)?.definitionHash === work.definitionHash && cue.startFrame < input.endFrame && cue.endFrame > input.startFrame);
  26     const cue = cues[0];
  27     if (!cue) throw new DomainError("项目观察使用全局帧，范围必须与目标作品的有效 Cue 相交，通过时完整覆盖", "MOTION_REVIEW_CUE_MISMATCH");
  28     const [record] = await validateEditorialObservations(snapshot, revision, jobs, [{
  29       source: input.kind === "workbench" ? "workbench" : "preview", observer: input.observer, previewJobId: input.previewJobId,
  30       startFrame: input.startFrame, endFrame: input.endFrame, method: input.method,
  31       pass: input.method === "audio" ? "audio_only" : input.method === "audiovisual" ? "audiovisual" : "mute_visual", observation: "校验固定作品在项目范围的观察身份；具体判断保存在作品审阅说明。"
  32     }]);
  33     const rootRange = (start: number, end: number, offset: number) => ({
  34       start: Math.max(0, Math.floor((start + offset) * work.fps / snapshot.timeline.fps)),
  35       end: Math.min(work.frameCount, Math.ceil((end + offset) * work.fps / snapshot.timeline.fps))
  36     });
  37     let range = rootRange(Math.max(cue.startFrame, input.startFrame), Math.min(cue.endFrame, input.endFrame), (cue.sourceStartFrame ?? 0) - cue.startFrame);
  38     if (outcome === "passed" && !allowPartial) {
  39       // 只有项目时间与作品源时间同时连续，多个 Cue 才能证明一次完整顺播。
  40       const groups = new Map<number, Array<{ start: number; end: number }>>();
  41       for (const part of cues) {
  42         const offset = (part.sourceStartFrame ?? 0) - part.startFrame;
  43         const group = groups.get(offset) ?? [];
  44         group.push({ start: Math.max(part.startFrame, input.startFrame), end: Math.min(part.endFrame, input.endFrame) });
  45         groups.set(offset, group);
  46       }
  47       let complete = false;
  48       for (const [offset, group] of groups) {
  49         group.sort((left, right) => left.start - right.start || left.end - right.end);
  50         let start = group[0]!.start, end = group[0]!.end;
  51         for (let i = 1; i <= group.length; i++) {
  52           const next = group[i];
  53           if (next && next.start <= end) { end = Math.max(end, next.end); continue; }
  54           const candidate = rootRange(start, end, offset);
  55           if (candidate.start === 0 && candidate.end === work.frameCount) { range = candidate; complete = true; break; }
  56           if (next) { start = next.start; end = next.end; }
  57         }
  58         if (complete) break;
  59       }
  60       if (!complete) throw new DomainError("项目观察缺少完整覆盖作品的连续顺播范围", "MOTION_REVIEW_INCOMPLETE");
~~~
