# 语义检索调用链源码摘录

仅摘保留本次耗时归因所需的调用段。行号对应核验时的文件。

## VideoFlowCut · apps/job-worker/src/library-semantic.ts

逐查询读取现有文档缓存，收集未命中项，按8条串行编码并逐批写回。

```text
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
```

## VideoFlowCut · apps/job-worker/src/model-http.ts

同父Job检查点保存与提交结果对账、等待原 Bridge 运行。

```text
  34   restoreModelCheckpoints(app, job);
  35   const checkpoints = () => (app.trackJob(job.id).result?.externalRuns ?? {}) as Record<string, ExternalCheckpoint>;
  36   const save = (checkpoint: ExternalCheckpoint) => app.recordJobCheckpoint(job.id, { externalRuns: { ...checkpoints(), [key]: checkpoint } });
  37   const checkCancellation = () => { if (app.trackJob(job.id).status === "cancelled") throw new DomainError("分析已取消；停止后续提交，当前外部推理可能仍在运行", "MEDIA_ANALYSIS_CANCELLED"); };
  38   checkCancellation();
  39   let checkpoint: ExternalCheckpoint | undefined = checkpoints()[key];
  40   if (checkpoint && checkpoint.workflowId !== workflowId) throw new DomainError("恢复的工作流与原提交不一致", "MEDIA_RETRY_MISMATCH");
  41   if (checkpoint?.status === "succeeded" && checkpoint.text !== undefined) {
  42     const stale = requestIdentity !== undefined && checkpoint.requestIdentity !== requestIdentity;
  43     if (stale || checkpoint.outputRejection) {
  44       // 只在新的显式恢复任务里重算已知结束的运行；旧任务与坏输出继续保留。
  45       if (!job.payload.retryOfJobId || checkpoint.attemptJobId === job.id || checkpoint.outputRejection?.jobId === job.id) throw new DomainError("模型输出无效或观察版本已变化；需要显式恢复或新建分析，不能把旧响应标成新版", "MEDIA_MODEL_OUTPUT_RETRY_REQUIRED");
  46       checkpoint = undefined;
  47     } else if (!outputKind || checkpoint.outputKind === outputKind) return checkpoint;
  48   }
  49   if (checkpoint?.status === "submitting" && !checkpoint.runId) throw new DomainError("外部提交结果未知，不能重复创建任务", "EXTERNAL_RUN_OUTCOME_UNKNOWN");
  50   // 只有明确失败的外部任务可在显式重试中重新提交；超时/丢失仍保留原 run ID。
  51   if (checkpoint?.status === "failed" && job.payload.retryOfJobId) checkpoint = undefined;
  52   if (!checkpoint?.runId) {
  53     try {
  54       const submission = await bridge.createRunWithWorkflow(workflowId, async (schema) => {
  55         checkCancellation();
  56         const request = await build(schema);
  57         return request;
  58       }, { beforeSubmit: (pending) => {
  59         checkpoint = { status: "submitting", workflowId, schemaVersion: pending.workflow.schemaVersion, runId: pending.run.id, requestIdentity, attemptJobId: job.id };
  60         save(checkpoint);
  61       } });
  62       checkpoint = { status: "running", workflowId, schemaVersion: submission.workflow.schemaVersion, runId: submission.run.id, requestIdentity, attemptJobId: job.id };
  63       save(checkpoint);
  64     } catch (error) {
  65       if (checkpoint?.status === "submitting") {
  66         if (error instanceof BridgeError && (error.code === "BRIDGE_INPUT_UNREADABLE" || error.status && error.status >= 400 && error.status < 500)) save({ ...checkpoint, status: "failed" });
  67         else throw new DomainError("模型提交已发出但结果未知；保留提交检查点，必须先对账", "EXTERNAL_RUN_OUTCOME_UNKNOWN");
  68       }
  69       throw error;
  70     }
  71   }
  72   let run;
  73   try { run = await bridge.waitForRun(checkpoint.runId!, { timeoutMs: 30 * 60_000, intervalMs: 1000, onUpdate: checkCancellation }); }
  74   catch (error) {
  75     if (error instanceof BridgeError && ["BRIDGE_RUN_FAILED", "BRIDGE_RUN_CANCELLED"].includes(error.code ?? "")) save({ ...checkpoint, status: "failed" });
  76     throw error;
```

## VideoFlowCut · apps/job-worker/src/index.ts

现有通用媒体消费循环为两条。

```text
 313 export async function runWorkerForever(app: EditingApplication = getDefaultApplication(), signal?: AbortSignal, processor: JobProcessor = createMediaJobProcessor(app)): Promise<void> {
 314   let stopping = signal?.aborted ?? false;
 315   const stop = () => { stopping = true; };
 316   process.once("SIGINT", stop);
 317   process.once("SIGTERM", stop);
 318   signal?.addEventListener("abort", stop, { once: true });
 319   try {
 320     // 两条有界消费循环允许长时间外部分析等待时，另一条继续领取配音与素材任务。
 321     const consume = async () => {
 322       while (!stopping) {
 323         const worked = await runOneJob(app, processor);
 324         if (!worked) await new Promise((resolve) => setTimeout(resolve, 750));
 325       }
 326     };
 327     await Promise.all([consume(), consume()]);
 328   } finally {
 329     signal?.removeEventListener("abort", stop);
```

## ComfyUI · Comfyui-AppApi/local_semantic_nodes.py

本地向量工作流的模型装载与内部八条微批。

```text
 323     RETURN_TYPES = ("QWEN3_EMBEDDING_MODEL",)
 324     FUNCTION = "load_model"
 325     CATEGORY = "本地语义分析"
 326 
 327     def load_model(self):
 328         path = _model_path("text_encoders", "Qwen3-Embedding-0.6B")
 329         tokenizer = AutoTokenizer.from_pretrained(path, local_files_only=True, padding_side="left")
 330         model = AutoModel.from_pretrained(path, local_files_only=True, torch_dtype=torch.float32).eval()
 331         return ((model, tokenizer),)
 332 
 333 
 334 class Qwen3EmbedText:
 335     @classmethod
 336     def INPUT_TYPES(cls):
 337         return {"required": {
 338             "model": ("QWEN3_EMBEDDING_MODEL",),
 339             "texts_json": ("STRING", {"default": '["一只猫在草地上奔跑"]', "multiline": True}),
 340             "mode": (["document", "query"], {"default": "document"}),
 341             "instruction": ("STRING", {"default": "Given a video search query, retrieve relevant video descriptions.", "multiline": True}),
 342         }}
 343 
 344     RETURN_TYPES = ("STRING",)
 345     RETURN_NAMES = ("1024维向量 JSON",)
 346     FUNCTION = "embed"
 347     CATEGORY = "本地语义分析"
 348     OUTPUT_NODE = True
 349 
 350     def embed(self, model, texts_json, mode, instruction):
 351         texts = json.loads(texts_json)
 352         if not isinstance(texts, list) or not texts or not all(isinstance(t, str) and t.strip() for t in texts):
 353             raise ValueError("texts_json 必须是非空字符串数组")
 354         if mode not in ("document", "query"):
 355             raise ValueError("mode 必须是 document 或 query")
 356         if mode == "query":
 357             if not instruction.strip():
 358                 raise ValueError("查询模式的检索指令不能为空")
 359             texts = [f"Instruct: {instruction}\nQuery:{text}" for text in texts]
 360         encoder, tokenizer = model
 361         vectors = []
 362         # 小批编码避免大量文本一次填充占用内存；左填充保证最后一个 token 是正文。
 363         for start in range(0, len(texts), 8):
 364             tokens = tokenizer(texts[start:start + 8], padding=True, truncation=False, return_tensors="pt")
 365             if tokens.input_ids.shape[1] > 8192:
 366                 raise ValueError("单条文本超过 8192 token，请分段后编码")
 367             hidden = encoder(**tokens).last_hidden_state[:, -1]
 368             vectors.extend(F.normalize(hidden, p=2, dim=1).detach().cpu().tolist())
 369         result = json.dumps({"model": "Qwen3-Embedding-0.6B", "revision": QWEN_REVISION,
 370                              "dimensions": 1024, "normalized": True, "embeddings": vectors}, ensure_ascii=False)
 371         return {"ui": {"text": [result]}, "result": (result,)}
```
