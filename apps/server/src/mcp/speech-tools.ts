import { captionTextShadowSchema, captionPlacementSchema, captionDisplaySchema } from "../../../../packages/contracts/src/caption-presentation.js";
import { sourceCaptionTextReviewSchema } from "../../../../packages/contracts/src/editorial-inputs.js";
import { audioDesignSchema } from "../../../../packages/edit-application/src/sound-design.js";
import { z } from "zod";
import { DomainError } from "@videocut/domain";
import type { McpContext } from "./context.js";
import type { McpToolGroups } from "./tool-groups.js";
import { asText, asError } from "./results.js";

export function registerSpeechTools(groups: McpToolGroups, context: McpContext) {
  const { application, projectIdFrom } = context;

  groups.speech.registerTool("submit_transcription", {
    title: "提交 FunASR 转写",
    description: "使用动态读取 Schema 的 ComfyUI Bridge 工作流提交音频转写。",
    inputSchema: { project_id: z.string().optional(), asset_id: z.string().min(1), idempotency_key: z.string().optional() }
  }, async ({ project_id, asset_id, idempotency_key }) => {
    try { return asText(application.submitTranscription({ projectId: projectIdFrom(project_id), assetId: asset_id, idempotencyKey: idempotency_key })); } catch (error) { return asError(error); }
  });

  groups.speech.registerTool("generate_source_audio_captions", {
    title: "生成原声 A-roll 字幕",
    description: "为已登记 use_source_audio 的 A-roll 提交 FunASR 段级对齐。Provider 返回的每个 segment 会自动生成一屏带真实原声时间的字幕；不生成旁白、不改 Script，也不需要手工逐条提交字幕 Program。",
    inputSchema: {
      project_id: z.string().optional(),
      base_revision_id: z.number().int().positive(),
      timeline_item_id: z.string().min(1),
      idempotency_key: z.string().min(1).max(240).optional()
    }
  }, async ({ project_id, base_revision_id, timeline_item_id, idempotency_key }) => {
    try {
      return asText(application.generateSourceAudioCaptions({
        projectId: projectIdFrom(project_id),
        baseRevision: base_revision_id,
        timelineItemId: timeline_item_id,
        idempotencyKey: idempotency_key
      }));
    } catch (error) { return asError(error); }
  });

  const production_generate_speech_captions = groups.speech.registerTool("generate_speech_captions", {
    title: "从最终旁白生成真实分屏字幕",
    description: "对当前已就绪 SpeechAsset 的完整 Dialogue 音频使用 FunASR 生成真实时间字幕段，原子替换未人工改写的整段默认卡。保留 Script、自然语音段、声音、Scene 与动效；不伪装原声 A-roll，不按字符估时。完成后用 read_source_audio_alignment、read_captions 核查；有可靠 token 时间时才可用 apply_source_caption_program 重分溢出卡。",
    inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(), idempotency_key: z.string().min(1).max(240).optional() }
  }, async ({ project_id, base_revision_id, idempotency_key }) => {
    try {
      return asText(application.generateSpeechCaptions({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, idempotencyKey: idempotency_key }));
    } catch (error) { return asError(error); }
  });

  groups.speech.registerTool("read_source_audio_alignment", {
    title: "读取原声字幕段对齐",
    description: "读取指定音频使用的 Provider 字幕段、内部 token 时间证据和 Bridge 审计；speechSource 明确标注最终旁白版本，缺省为原声 A-roll。正常生成已自动完成；仅在排版溢出、错分段或回听纠错时用于诊断，不执行项目写入。",
    inputSchema: {
      project_id: z.string().optional(),
      alignment_id: z.string().min(1).optional(),
      timeline_item_id: z.string().min(1).optional()
    },
    annotations: { readOnlyHint: true }
  }, async ({ project_id, alignment_id, timeline_item_id }) => {
    try {
      return asText({ sourceAudioAlignments: application.readSourceAudioAlignment({
        projectId: projectIdFrom(project_id),
        alignmentId: alignment_id,
        timelineItemId: timeline_item_id
      }) });
    } catch (error) { return asError(error); }
  });

  groups.speech.registerTool("apply_source_caption_program", {
    title: "覆盖原声字幕分屏",
    description: "仅在 Provider 单段实际超过两行、分段明显破坏语义、已回听确认错字或用户明确要求重新分屏时使用。根据已读取的内部时间证据原子替换当前默认 Program；不能手填时间、删词、补词或伪造时间。",
    inputSchema: {
      project_id: z.string().optional(),
      base_revision_id: z.number().int().positive(),
      alignment_id: z.string().min(1),
      cards: z.array(z.object({
        token_start_index: z.number().int().min(0),
        token_end_index: z.number().int().positive(),
        display_text: z.string().trim().min(1).max(2_000).optional(),
        rationale: z.string().trim().min(1).max(240)
      })).min(1).max(300)
    }
  }, async ({ project_id, base_revision_id, alignment_id, cards }) => {
    try {
      return asText(application.applySourceCaptionProgram({
        projectId: projectIdFrom(project_id),
        baseRevision: base_revision_id,
        alignmentId: alignment_id,
        cards: cards.map((card) => ({
          tokenStartIndex: card.token_start_index,
          tokenEndIndex: card.token_end_index,
          displayText: card.display_text,
          rationale: card.rationale
        }))
      }));
    } catch (error) { return asError(error); }
  });

  groups.speech.registerTool("apply_manual_transcript", {
    title: "写入人工校正转写",
    description: "在 FunASR 不可用、结果需要修正或用户提供文稿时，基于明确 Revision 写入全文和候选句；不会伪造词级时间。",
    inputSchema: {
      project_id: z.string().optional(),
      base_revision_id: z.number().int().positive(),
      asset_id: z.string().min(1),
      text: z.string().trim().min(1).max(20_000)
    }
  }, async ({ project_id, base_revision_id, asset_id, text }) => {
    try {
      return asText(application.applyTranscript({
        projectId: projectIdFrom(project_id),
        baseRevision: base_revision_id,
        assetId: asset_id,
        text,
        source: "manual"
      }));
    } catch (error) { return asError(error); }
  });

  groups.speech.registerTool("read_script", {
    title: "读取最终 Script",
    description: "读取转写候选、经语义判断的 SemanticUnit、最终 Script 和 SpeechSegment；不把标点候选伪装成语义或词级时序。",
    inputSchema: { project_id: z.string().optional() },
    annotations: { readOnlyHint: true }
  }, async ({ project_id }) => {
    try {
      const snapshot = application.readProject(projectIdFrom(project_id)).snapshot;
      return asText({ transcriptSentenceCandidates: snapshot.transcriptSentenceCandidates, semanticUnits: snapshot.semanticUnits, script: snapshot.script, speechSegments: snapshot.speechSegments });
    } catch (error) { return asError(error); }
  });

  groups.speech.registerTool("apply_semantic_units", {
    title: "应用语义单元判断",
    description: "由 semantic-continuity 根据上下文将转写候选编译为完整 SemanticUnit，并明确停顿理由；这一步才会生成 SpeechSegment。",
    inputSchema: {
      project_id: z.string().optional(),
      base_revision_id: z.number().int().positive(),
      units: z.array(z.object({
        candidate_ids: z.array(z.string()).min(1),
        text: z.string().min(1).max(2_000),
        kind: z.enum(["statement", "question", "answer", "cause", "conclusion", "contrast", "list_item", "setup", "payoff", "retake", "intentional_repetition"]),
        dependencies: z.array(z.string()).optional(),
        preceding_context: z.string().max(2_000).optional(),
        following_context: z.string().max(2_000).optional(),
        retake_group_id: z.string().optional(),
        confidence: z.number().min(0).max(1).optional(),
        pause_before: z.object({ duration_ms: z.number().int().min(0).max(10_000), reason: z.enum(["sentence", "contrast", "emotion", "breath", "chapter"]) }).optional()
      })).max(200)
    }
  }, async (input) => {
    try {
      return asText(application.applySemanticUnits({
        projectId: projectIdFrom(input.project_id),
        baseRevision: input.base_revision_id,
        units: input.units.map((unit) => ({
          candidateIds: unit.candidate_ids,
          text: unit.text,
          kind: unit.kind,
          dependencies: unit.dependencies,
          precedingContext: unit.preceding_context,
          followingContext: unit.following_context,
          retakeGroupId: unit.retake_group_id,
          confidence: unit.confidence,
          pauseBefore: unit.pause_before ? { durationMs: unit.pause_before.duration_ms, reason: unit.pause_before.reason } : undefined
        }))
      }));
    } catch (error) { return asError(error); }
  });

  const production_apply_authored_script = groups.speech.registerTool("apply_authored_script", {
    title: "应用原创新稿",
    description: "将已经过语义审阅的原创新稿整体替换为当前 Script，生成无时间估算的 SpeechSegment。填写 source_note 说明来源；不需要也不允许把新稿绑定到音色素材或转写候选。不是局部追加：旧旁白、字幕和声音包装会按既有 Script 规则失效，写后读取 Revision、Script 与 Impact，再用 VoiceReference 合成真实旁白。",
    inputSchema: {
      project_id: z.string().optional(),
      base_revision_id: z.number().int().positive(),
      source_note: z.string().trim().min(1).max(2_000),
      units: z.array(z.object({
        text: z.string().trim().min(1).max(2_000),
        kind: z.enum(["statement", "question", "answer", "cause", "conclusion", "contrast", "list_item", "setup", "payoff", "retake", "intentional_repetition"]),
        dependencies: z.array(z.string()).optional(),
        preceding_context: z.string().max(2_000).optional(),
        following_context: z.string().max(2_000).optional(),
        confidence: z.number().min(0).max(1).optional(),
        pause_before: z.object({ duration_ms: z.number().int().min(0).max(10_000), reason: z.enum(["sentence", "contrast", "emotion", "breath", "chapter"]) }).optional()
      }).strict()).min(1).max(200)
    }
  }, async (input) => {
    try {
      return asText(application.applyAuthoredScript({
        projectId: projectIdFrom(input.project_id), baseRevision: input.base_revision_id, sourceNote: input.source_note,
        units: input.units.map((unit) => ({
          text: unit.text, kind: unit.kind, dependencies: unit.dependencies,
          precedingContext: unit.preceding_context, followingContext: unit.following_context, confidence: unit.confidence,
          pauseBefore: unit.pause_before ? { durationMs: unit.pause_before.duration_ms, reason: unit.pause_before.reason } : undefined
        }))
      }));
    } catch (error) { return asError(error); }
  });

  groups.speech.registerTool("apply_script", {
    title: "应用语义 Script",
    description: "按完整语义单元更新最终 Script，并返回新 Revision 与 ImpactReport。",
    inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive(), semantic_unit_ids: z.array(z.string()) }
  }, async ({ project_id, base_revision_id, semantic_unit_ids }) => {
    try { return asText(application.applyScript({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, semanticUnitIds: semantic_unit_ids })); } catch (error) { return asError(error); }
  });

  const production_read_speech_asset = groups.speech.registerTool("read_speech_asset", {
    title: "读取语音资产",
    description: "读取 SpeechSegment、SegmentAsset、最终 SpeechAsset、可选真实词级对齐与本地 VoiceReference；不会伪造远端 Voice ID。",
    inputSchema: { project_id: z.string().optional() },
    annotations: { readOnlyHint: true }
  }, async ({ project_id }) => {
    try {
      const snapshot = application.readProject(projectIdFrom(project_id)).snapshot;
      return asText({
        scriptRevision: snapshot.script.revision,
        voiceReferences: snapshot.voiceReferences,
        speechSegments: snapshot.speechSegments,
        speechSegmentAssets: snapshot.speechSegmentAssets,
        speechAsset: snapshot.speechAsset,
        speechAlignment: snapshot.speechAlignment
      });
    } catch (error) { return asError(error); }
  });

  groups.speech.registerTool("manage_voice_references", {
    title: "登记 VoiceReference",
    description: "将已就绪本地音频 Asset 作为 VoiceReference 登记；不会创建远端 Voice ID。",
    inputSchema: z.object({
      project_id: z.string().optional(),
      base_revision_id: z.number().int().positive(),
      asset_id: z.string().min(1),
      label: z.string().max(160).optional(),
      usage_note: z.string().max(500).optional()
    }).strict()
  }, async ({ project_id, base_revision_id, asset_id, label, usage_note }) => {
    try {
      return asText(application.registerVoiceReference({
        projectId: projectIdFrom(project_id),
        baseRevision: base_revision_id,
        assetId: asset_id,
        label,
        usageNote: usage_note
      }));
    } catch (error) { return asError(error); }
  });

  const production_read_speech_timing = groups.speech.registerTool("read_speech_timing", {
    title: "读取语音时序",
    description: "读取 SpeechTiming 的当前精度、段级范围和可选真实词级对齐摘要；没有对齐审计时不会描述成词级时序。",
    inputSchema: { project_id: z.string().optional() },
    annotations: { readOnlyHint: true }
  }, async ({ project_id }) => {
    try {
      const snapshot = application.readProject(projectIdFrom(project_id)).snapshot;
      return asText(snapshot.speechAsset
        ? { scriptRevision: snapshot.speechAsset.scriptRevision, timing: snapshot.speechAsset.timing, speechAlignment: snapshot.speechAlignment }
        : { timing: undefined, speechAlignment: undefined, reason: "尚未组装 SpeechAsset" });
    } catch (error) { return asError(error); }
  });

  groups.speech.registerTool("submit_speech_alignment", {
    title: "提交真实词级强制对齐",
    description: "对当前 SpeechAsset 以明确 Bridge workflow 提交强制对齐。Worker 会动态读取 Schema、上传本地音频和当前 Script，只接收明确 JSON 时间戳；run_id 丢失时不会自动重复提交。",
    inputSchema: {
      project_id: z.string().optional(),
      base_revision_id: z.number().int().positive(),
      workflow_id: z.string().min(1).max(240),
      speech_asset_id: z.string().min(1).optional(),
      idempotency_key: z.string().min(1).max(240).optional()
    }
  }, async (input) => {
    try {
      return asText(application.submitSpeechAlignment({
        projectId: projectIdFrom(input.project_id),
        baseRevision: input.base_revision_id,
        workflowId: input.workflow_id,
        speechAssetId: input.speech_asset_id,
        idempotencyKey: input.idempotency_key
      }));
    } catch (error) { return asError(error); }
  });

  groups.speech.registerTool("read_speech_alignment", {
    title: "读取真实词级对齐",
    description: "读取当前 Revision 绑定的词/字时间戳、SpeechAsset、Script Revision 和 Bridge 审计；没有结果时返回空，不把段级时间升级为词级。",
    inputSchema: { project_id: z.string().optional() },
    annotations: { readOnlyHint: true }
  }, async ({ project_id }) => {
    try { return asText({ speechAlignment: application.readSpeechAlignment(projectIdFrom(project_id)) }); } catch (error) { return asError(error); }
  });

  groups.speech.registerTool("rebuild_speech_timeline", {
    title: "修复 SpeechAsset 时间线",
    description: "为旧 Revision 将已就绪 SpeechAsset 重新写入 Dialogue 轨并恢复稳定字幕；不重新调用 OmniVoice。",
    inputSchema: { project_id: z.string().optional(), base_revision_id: z.number().int().positive() }
  }, async ({ project_id, base_revision_id }) => {
    try {
      return asText(application.rebuildSpeechAssetTimeline({
        projectId: projectIdFrom(project_id),
        baseRevision: base_revision_id
      }));
    } catch (error) { return asError(error); }
  });

  const production_submit_speech_placement = groups.speech.registerTool("submit_speech_placement", {
    title: "按帧编排已生成旁白",
    description: "按 Script 顺序给全部已就绪 SpeechSegment 指定起始帧；可给 duration_frames 为末段后补静音，令总轨覆盖完整场景。媒体 Worker 复用段音频并插入静音，完成后在同一 Revision 更新 Dialogue 总轨、SpeechTiming 和字幕；不重新合成声音。",
    inputSchema: {
      project_id: z.string().optional(),
      base_revision_id: z.number().int().positive(),
      placements: z.array(z.object({ speech_segment_id: z.string().min(1), start_frame: z.number().int().nonnegative() })).min(1),
      duration_frames: z.number().int().positive().optional(),
      idempotency_key: z.string().trim().min(1)
    }
  }, async ({ project_id, base_revision_id, placements, duration_frames, idempotency_key }) => {
    try {
      return asText(application.submitSpeechPlacement({
        projectId: projectIdFrom(project_id), baseRevision: base_revision_id,
        placements: placements.map((placement) => ({ speechSegmentId: placement.speech_segment_id, startFrame: placement.start_frame })),
        durationFrames: duration_frames,
        idempotencyKey: idempotency_key
      }));
    } catch (error) { return asError(error); }
  });

  const production_submit_voice_synthesis = groups.speech.registerTool("submit_voice_synthesis", {
    title: "提交段级声音合成",
    description: "按当前 SpeechSegment 文本调用 OmniVoice；省略参考参数时由服务端使用已配置的本地音色，不必向用户索要音频路径。指定 VoiceReference 时上传该参考覆盖默认音色。返回可跟踪 Job；默认音色工作流未配置时明确报错。",
    inputSchema: {
      project_id: z.string().optional(),
      voice_reference_id: z.string().min(1).optional(),
      voice_reference_asset_id: z.string().min(1).optional(),
      speech_segment_ids: z.array(z.string()).optional(),
      idempotency_key: z.string().optional()
    }
  }, async ({ project_id, voice_reference_id, voice_reference_asset_id, speech_segment_ids, idempotency_key }) => {
    try {
      return asText(application.submitVoiceSynthesis({
        projectId: projectIdFrom(project_id),
        voiceReferenceId: voice_reference_id,
        voiceReferenceAssetId: voice_reference_asset_id,
        speechSegmentIds: speech_segment_ids,
        idempotencyKey: idempotency_key
      }));
    } catch (error) { return asError(error); }
  });

  groups.speech.registerTool("submit_dialogue_processing", {
    title: "生成对白处理试听候选",
    description: "仅处理当前完整 SpeechAsset。必须先通过真实复听明确噪声、低频、齿音、响度或峰值问题并说明依据；Worker 生成原声、最小处理和强处理的对比候选，但不会自动替换当前 Dialogue。",
    inputSchema: {
      project_id: z.string().optional(),
      base_revision_id: z.number().int().positive(),
      issue_types: z.array(z.enum(["noise", "low_frequency", "sibilance", "loudness", "true_peak"])).min(1).max(5),
      evidence_note: z.string().trim().min(1).max(2_000),
      idempotency_key: z.string().trim().min(1).max(240).optional()
    }
  }, async ({ project_id, base_revision_id, issue_types, evidence_note, idempotency_key }) => {
    try {
      return asText(application.submitDialogueProcessing({
        projectId: projectIdFrom(project_id),
        baseRevision: base_revision_id,
        issueTypes: issue_types,
        evidenceNote: evidence_note,
        idempotencyKey: idempotency_key
      }));
    } catch (error) { return asError(error); }
  });

  groups.speech.registerTool("select_dialogue_processing_variant", {
    title: "选择当前对白处理候选",
    description: "在完整试听原声、最小处理和强处理版本后，显式选择要写入 Dialogue 轨的版本。此操作创建新 Revision，并会要求重新复核词级对齐和生成型人物口型。",
    inputSchema: {
      project_id: z.string().optional(),
      base_revision_id: z.number().int().positive(),
      profile: z.enum(["original", "minimal", "strong"])
    }
  }, async ({ project_id, base_revision_id, profile }) => {
    try {
      return asText(application.selectDialogueProcessingVariant({
        projectId: projectIdFrom(project_id),
        baseRevision: base_revision_id,
        profile
      }));
    } catch (error) { return asError(error); }
  });

  groups.speech.registerTool("read_captions", {
    title: "读取字幕卡",
    description: "读取当前 Revision、普通字幕样式归属、全片 captionFormat 和字幕卡；卡片保留语音来源文字与真实时序精度。",
    inputSchema: { project_id: z.string().optional() },
    annotations: { readOnlyHint: true }
  }, async ({ project_id }) => {
    try {
      const { snapshot, revision } = application.readProject(projectIdFrom(project_id));
      return asText({ projectId: snapshot.project.id, revision: revision.number, presentation: snapshot.timeline.captionFormat ? "global" : "legacy_per_card", captionFormat: snapshot.timeline.captionFormat, captions: snapshot.timeline.captions, captionImports: snapshot.timeline.captionImports ?? [] });
    } catch (error) { return asError(error); }
  });

  groups.speech.registerTool("manage_captions", {
    title: "导入用户原 SRT 字幕",
    description: "import_srt 沿原生字幕管线原子导入用户 SRT 正文。必须提供真实来源名称、时间线半开目标范围、写入策略和幂等键。局部 SRT 默认 offset_ms=0，不根据目标起点二次平移；只使用显式偏移。保留原文和毫秒，以项目帧率最近帧量化，单边误差最多半帧；空范围、越界、重叠或损坏块全部拒绝，不部分写入。replace_range 替换范围内整卡，涉及原声 Program 须覆盖整组。subtitle_exact 只表示原文件段时间，不冒称 ASR 或词级对齐；统一样式仍由 edit_captions 管理。",
    inputSchema: {
      project_id: z.string().optional(),
      base_revision_id: z.number().int().positive(),
      action: z.literal("import_srt"),
      srt_text: z.string().min(1).max(2_000_000),
      source_name: z.string().trim().min(1).max(500),
      offset_ms: z.number().int().safe().optional(),
      target_range: z.object({ start_frame: z.number().int().nonnegative(), end_frame: z.number().int().positive() }).strict(),
      write_policy: z.enum(["reject_conflicts", "replace_range"]),
      idempotency_key: z.string().trim().min(1).max(240)
    }
  }, async ({ project_id, base_revision_id, srt_text, source_name, offset_ms, target_range, write_policy, idempotency_key }) => {
    try {
      return asText(application.importSrtCaptions({ projectId: projectIdFrom(project_id), baseRevision: base_revision_id, srtText: srt_text,
        sourceName: source_name, offsetMs: offset_ms, targetRange: { startFrame: target_range.start_frame, endFrame: target_range.end_frame },
        writePolicy: write_policy, idempotencyKey: idempotency_key }));
    } catch (error) { return asError(error); }
  });

  groups.speech.registerTool("edit_captions", {
    title: "编辑普通字幕与全片样式",
    description: "set_global_format 只传 format，统一全片普通字幕并由后续新卡继承。font_id 使用 read_motion_capabilities 的登记字体，max_lines 为行数上限，底板随实际行数向上增高、底部固定。统一后 update/reset 只改正文、纠错和显示范围，禁止单卡样式和强调。未切换的旧项目保留历史局部编辑与 bulk_source_format；不改声音和真实时间。",
    inputSchema: {
      project_id: z.string().optional(),
      base_revision_id: z.number().int().positive(),
      caption_id: z.string().min(1).optional(),
      caption_ids: z.array(z.string().min(1)).min(1).max(200).optional(),
      action: z.enum(["update", "reset", "bulk_source_format", "set_global_format"]),
      text: z.string().max(80).optional(),
      display: captionDisplaySchema.nullable().optional().describe("仅改变显示。shown 可指定本卡内的时间线绝对帧半开 ranges；hidden 隐藏整卡；null 恢复整卡显示。"),
      source_text_review: sourceCaptionTextReviewSchema.optional().describe("显示纠错依据：listening 实际回听（兼容仅 note）；confirmed_script 须提供 scriptRevision 和 speechSegmentIds 并核验当前配音关系；user_instruction 须提供 instruction 与 source。只改显示，不改变原音频或时间"),
      format: z.object({
        font_id: z.string().regex(/^[a-z][a-z0-9-]{0,79}$/u).optional(),
        line_height: z.number().min(1).max(2).optional(),
        max_lines: z.union([z.literal(1), z.literal(2)]).optional(),
        padding_horizontal: z.number().min(0).max(72).optional(),
        padding_vertical: z.number().min(0).max(72).optional(),
        border_radius: z.number().min(0).max(72).optional(),
        box_width: z.enum(["content", "full"]).optional(),
        text_shadow: captionTextShadowSchema.nullable().optional().describe("null 关闭字幕阴影；对象指定偏移、模糊、颜色与透明度；省略保留当前外观，旧卡缺省沿用黑影"),
        placement: captionPlacementSchema.nullable().optional(),
        font_size: z.number().int().min(16).max(72).optional(),
        font_weight: z.number().int().min(400).max(900).optional(),
        color: z.string().regex(/^#[0-9a-f]{6}$/iu, "颜色必须是 #RRGGBB").optional(),
        background_color: z.string().regex(/^#[0-9a-f]{6}$/iu, "颜色必须是 #RRGGBB").nullable().optional(),
        background_opacity: z.number().min(0.1).max(1).nullable().optional().describe("背景透明度0.1–1；取消背景使用background_color:null并省略本字段，不能传0"),
        bottom_percent: z.number().min(0).max(95).optional(),
        horizontal_inset_percent: z.number().min(0).max(45).optional(),
        text_align: z.enum(["left", "center", "right"]).optional()
      }).strict().optional(),
      emphasis: z.object({
        text: z.string().min(1).max(40),
        occurrence: z.number().int().nonnegative(),
        color: z.string().regex(/^#[0-9a-f]{6}$/iu, "颜色必须是 #RRGGBB").optional(),
        background_color: z.string().regex(/^#[0-9a-f]{6}$/iu, "颜色必须是 #RRGGBB").optional(),
        font_weight: z.number().int().min(400).max(900).optional(),
        scale: z.number().min(0.8).max(1.35).optional()
      }).strict().nullable().optional()
    }
  }, async ({ project_id, base_revision_id, caption_id, caption_ids, action, text, format, emphasis, source_text_review, display }) => {
    try {
      return asText(application.editCaptions({
        projectId: projectIdFrom(project_id),
        baseRevision: base_revision_id,
        captionId: caption_id,
        captionIds: caption_ids,
        sourceTextReview: source_text_review,
        display,
        action,
        text,
        format: format === undefined ? undefined : {
          fontId: format.font_id,
          lineHeight: format.line_height,
          maxLines: format.max_lines,
          paddingHorizontal: format.padding_horizontal,
          paddingVertical: format.padding_vertical,
          borderRadius: format.border_radius,
          boxWidth: format.box_width,
          textShadow: format.text_shadow,
          placement: format.placement,
          fontSize: format.font_size,
          fontWeight: format.font_weight,
          color: format.color,
          backgroundColor: format.background_color,
          backgroundOpacity: format.background_opacity,
          bottomPercent: format.bottom_percent,
          horizontalInsetPercent: format.horizontal_inset_percent,
          textAlign: format.text_align
        },
        emphasis: emphasis === undefined || emphasis === null ? emphasis : {
          text: emphasis.text,
          occurrence: emphasis.occurrence,
          color: emphasis.color,
          backgroundColor: emphasis.background_color,
          fontWeight: emphasis.font_weight,
          scale: emphasis.scale
        }
      }));
    } catch (error) { return asError(error); }
  });

  groups.speech.registerTool("place_narration", {
    title: "放置已有旁白原音",
    description: "把已登记的原音频放到 Dialogue 轨，按真实源帧范围原速播放，不重新合成、循环或拉伸。目标终点由源长度计算且不能超出可播放视觉主线；有效已放置 ManagedMotion 可作为主线，空 Scene、失效 Cue 和声音自身不能。返回新 Revision；结果未知先读回原项目与 Item，不能重复创建。修改已有原音时传 timeline_item_id，不覆盖合成语音 Item。",
    inputSchema: {
      project_id: z.string().optional(),
      base_revision_id: z.number().int().positive(),
      asset_id: z.string().min(1),
      start_frame: z.number().int().nonnegative(),
      source_start_frame: z.number().int().nonnegative().optional(),
      source_end_frame: z.number().int().positive().optional(),
      timeline_item_id: z.string().min(1).optional(),
      gain_db: z.number().min(-48).max(12).optional()
    }
  }, async (input) => {
    try {
      return asText(application.placeNarration({ projectId: projectIdFrom(input.project_id), baseRevision: input.base_revision_id,
        assetId: input.asset_id, startFrame: input.start_frame, sourceStartFrame: input.source_start_frame,
        sourceEndFrame: input.source_end_frame, timelineItemId: input.timeline_item_id, gainDb: input.gain_db }));
      } catch (error) {
        // 本入口的这些检查均发生于事务提交前；未知异常和版本冲突保留原恢复合同。
        if (error instanceof DomainError && ["NARRATION_ITEM_NOT_FOUND", "NARRATION_SYNTHESIZED_ITEM", "NARRATION_OUT_OF_PROGRAM",
          "INVALID_AUDIO_SOURCE_RANGE", "INVALID_AUDIO_FRAME", "INVALID_AUDIO_GAIN", "AUDIO_PROGRAM_NOT_READY", "AUDIO_ASSET_NOT_READY", "TRACK_OVERLAP", "TRACK_LOCKED", "ASSET_NOT_FOUND"].includes(error.code)) {
          return { ...asText({ error: error.message, message: error.message, code: error.code, stage: "validation", sideEffects: "none", safeToRetry: true, recovery: "correct_input" }), isError: true };
        }
        return asError(error);
      }
  });

  groups.speech.registerTool("manage_audio", {
    title: "管理 BGM 与 SFX",
    description: "将已就绪的本地音频作为 BGM 或 SFX 写入专用轨。BGM 用 start_frame/end_frame 指定主线内范围，支持有限淡入淡出、循环和 Dialogue Duck；SFX 用 event_frame/onset_offset_frames 定位，不能用 BGM 范围参数代替。空 Scene、未放置或失效作品不构成主线，声音不能延长视觉；已有旁白用 place_narration。SFX 的 event_frame 是计划同步的事件，onset_offset_frames 是所选源范围内的偏移；检测候选或尚未复听时用 onset_review.status=inconclusive（缺省也是待审）并说明依据，允许草稿混合，待听结论作为质量待办记录，不自动阻挡导出。只有实际复听所选原文件范围后才能写 confirmed，仍不代表成片混合声画通过。",
    inputSchema: {
      project_id: z.string().optional(),
      base_revision_id: z.number().int().positive(),
      action: z.enum(["create", "update", "remove"]),
      audio_cue_id: z.string().min(1).optional(),
      kind: z.enum(["bgm", "sfx"]).optional(),
      design: audioDesignSchema.optional(),
      asset_id: z.string().min(1).optional(),
      purpose: z.string().max(800).optional(),
      start_frame: z.number().int().nonnegative().optional(),
      end_frame: z.number().int().positive().optional(),
      source_start_frame: z.number().int().nonnegative().optional(),
      source_end_frame: z.number().int().positive().optional(),
      loop: z.boolean().optional(),
      gain_db: z.number().min(-48).max(12).optional(),
      fade_in_frames: z.number().int().min(0).max(480).optional(),
      fade_out_frames: z.number().int().min(0).max(480).optional(),
      event_frame: z.number().int().nonnegative().optional(),
      onset_offset_frames: z.number().int().nonnegative().optional(),
      onset_review: z.object({ status: z.enum(["confirmed", "inconclusive"]), note: z.string().min(16).max(2400) }).strict().optional(),
      effect_event: z.object({
        effect_cue_id: z.string().min(1),
        event_name: z.string().trim().min(1).max(160),
        local_frame: z.number().int().nonnegative(),
        end_local_frame: z.number().int().positive().optional(),
        event_id: z.string().optional(),
        work_version: z.string().optional(),
        sync_offset_frames: z.number().int().optional()
      }).strict().nullable().optional(),
      ducking: z.object({
        enabled: z.boolean().optional(),
        reduction_db: z.number().min(-36).max(-1).optional(),
        attack_frames: z.number().int().min(0).max(240).optional(),
        release_frames: z.number().int().min(0).max(240).optional(),
        hold_frames: z.number().int().min(0).max(240).optional()
      }).strict().optional()
    }
  }, async (input) => {
    try {
      return asText(application.manageAudio({
        projectId: projectIdFrom(input.project_id),
        baseRevision: input.base_revision_id,
        action: input.action,
        audioCueId: input.audio_cue_id,
        kind: input.kind,
        design: input.design,
        assetId: input.asset_id,
        purpose: input.purpose,
        startFrame: input.start_frame,
        endFrame: input.end_frame,
        sourceStartFrame: input.source_start_frame,
        sourceEndFrame: input.source_end_frame,
        loop: input.loop,
        gainDb: input.gain_db,
        fadeInFrames: input.fade_in_frames,
        fadeOutFrames: input.fade_out_frames,
        eventFrame: input.event_frame,
        onsetOffsetFrames: input.onset_offset_frames,
        onsetReview: input.onset_review,
        effectEvent: input.effect_event === null ? null : input.effect_event ? {
          effectCueId: input.effect_event.effect_cue_id,
          eventName: input.effect_event.event_name,
          localFrame: input.effect_event.local_frame,
          endLocalFrame: input.effect_event.end_local_frame,
          eventId: input.effect_event.event_id,
          workVersion: input.effect_event.work_version,
          syncOffsetFrames: input.effect_event.sync_offset_frames
        } : undefined,
        ducking: input.ducking === undefined ? undefined : {
          enabled: input.ducking.enabled,
          reductionDb: input.ducking.reduction_db,
          attackFrames: input.ducking.attack_frames,
          releaseFrames: input.ducking.release_frames,
          holdFrames: input.ducking.hold_frames
        }
      }));
    } catch (error) { return asError(error); }
  });

  return {
    generate_speech_captions: production_generate_speech_captions,
    apply_authored_script: production_apply_authored_script,
    read_speech_asset: production_read_speech_asset,
    read_speech_timing: production_read_speech_timing,
    submit_speech_placement: production_submit_speech_placement,
    submit_voice_synthesis: production_submit_voice_synthesis
  };
}
