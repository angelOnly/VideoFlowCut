import { toolErrorResult } from "../tool-error.js";
import { registerSourceResearchTools } from "../source-research-tools.js";
import { registerSoundTools } from "../sound-tools.js";
import { z } from "zod";
import { DomainError } from "@videocut/domain";
import { EFFECT_QUALITY_RULES, EFFECT_TYPES } from "@videocut/contracts";
import { registerMotionTools } from "../motion-tools.js";
import { registerObjectResourceTools } from "../object-resource-tools.js";
import { registerMotionLibraryTools } from "../motion-library-tools.js";
import { registerCreativeLibraryTools } from "../creative-library-tools.js";
import { motionOnSuccessSchema } from "../../../../packages/contracts/src/motion-continuation.js";
import { registerMediaIntelligenceTools } from "../media-intelligence-tools.js";
import type { McpContext } from "./context.js";
import type { McpToolGroups } from "./tool-groups.js";
import { asText, asError } from "./results.js";

export function registerTimelineTools(groups: McpToolGroups, context: McpContext) {
  const { application, projectIdFrom } = context;

  groups.timeline_visuals.registerTool("browse_scene_types", {
    title: "浏览场景类型",
    description: "读取当前第一版可创建的统一 Scene 类型。",
    inputSchema: {},
    annotations: { readOnlyHint: true }
  }, async () => asText(["PresenterScene", "ExplainerScene", "VlogMontageScene", "CutawayScene", "EndCardScene"]));

  const production_create_scene = groups.timeline_visuals.registerTool("create_scene", {
    title: "创建场景",
    description: "基于明确时间范围创建 Scene，并通过 Revision 原子提交。",
    inputSchema: {
      project_id: z.string().optional(),
      base_revision_id: z.number().int().positive(),
      type: z.enum(["PresenterScene", "ExplainerScene", "VlogMontageScene", "CutawayScene", "EndCardScene"]),
      title: z.string().min(1),
      purpose: z.string().min(1),
      start_frame: z.number().int().nonnegative(),
      end_frame: z.number().int().positive(),
      scene_id: z.string().min(1).optional(),
      narrative_beat_ids: z.array(z.string().min(1)).optional(),
      asset_ids: z.array(z.string()).optional()
    }
  }, async (input) => {
    try {
      return asText(application.createScene({
        projectId: projectIdFrom(input.project_id),
        baseRevision: input.base_revision_id,
        type: input.type,
        title: input.title,
        purpose: input.purpose,
        startFrame: input.start_frame,
        endFrame: input.end_frame,
        sceneId: input.scene_id, narrativeBeatIds: input.narrative_beat_ids, assetIds: input.asset_ids
      }));
    } catch (error) { return asError(error); }
  });

  groups.timeline_visuals.registerTool("trim_scene", {
    title: "缩短场景终点",
    description: "在当前 Revision 中安全缩短已有 Scene；绑定内容超出新终点时拒绝提交。",
    inputSchema: {
      project_id: z.string().optional(),
      base_revision_id: z.number().int().positive(),
      scene_id: z.string().min(1),
      end_frame: z.number().int().positive()
    }
  }, async (input) => {
    try {
      return asText(application.trimScene({ projectId: projectIdFrom(input.project_id), baseRevision: input.base_revision_id, sceneId: input.scene_id, endFrame: input.end_frame }));
    } catch (error) { return asError(error); }
  });

  const production_manage_visual_treatment = groups.timeline_visuals.registerTool("manage_visual_treatment", {
    title: "管理视觉处理计划",
    description: "保存视觉计划；action=adopt 时将一次导演采用涉及的多个已有计划和素材在同一版本生效。候选设计登记不改变当前采用。",
    inputSchema: {
      project_id: z.string().optional(),
      base_revision_id: z.number().int().positive(),
      action: z.enum(["upsert", "remove", "adopt"]),
      operation_id: z.string().min(1).max(160).optional(),
      adoptions: z.array(z.object({ visual_treatment_id: z.string().min(1),
        adopted_decision_ref: z.object({ production_run_id: z.string().min(1), decision_id: z.string().min(1) }).strict(),
        rebind_cue_ids: z.array(z.string().min(1)).optional(),
        adopted_material_asset_ids: z.array(z.string().min(1)).optional().describe("本计划明确要求进入作品的展示素材；省略时沿用原清单，空数组表示清空。"), scene_id: z.string().min(1).nullable().optional(),
        narrative_beat_id: z.string().min(1).nullable().optional(), mode: z.enum(["keep_presenter", "quiet", "light_overlay", "remotion", "b_roll", "cutaway", "evidence"]).optional(),
        intensity: z.enum(["quiet", "low", "medium", "high"]).optional(), primary_attention: z.string().max(500).optional(),
        narrative_purpose: z.string().max(800).optional(), quiet_reason: z.string().max(800).nullable().optional(), fallback_plan: z.string().max(800).nullable().optional(),
        presenter_uses: z.array(z.object({ id: z.string().min(1), speech_asset_id: z.string().min(1), reference_image_asset_id: z.string().min(1),
          start_frame: z.number().int().nonnegative(), end_frame: z.number().int().positive(), performance_note: z.string().max(2000),
          timing_evidence: z.object({ kind: z.enum(["aligned", "audio_review"]), note: z.string().trim().min(1) }) }).strict()).optional() }).strict()).min(1).optional(),
      presenter_uses: z.array(z.object({
        id: z.string().min(1), speech_asset_id: z.string().min(1), reference_image_asset_id: z.string().min(1),
        start_frame: z.number().int().nonnegative(), end_frame: z.number().int().positive(), performance_note: z.string().max(2000),
        timing_evidence: z.object({ kind: z.enum(["aligned", "audio_review"]), note: z.string().trim().min(1) })
      }).strict()).optional(),
      adopted_material_asset_ids: z.array(z.string().min(1)).optional().describe("本计划明确要求进入作品的展示素材；按有效简报更新，不填候选、声音或人物参考照。"),
      adopted_decision_ref: z.object({ production_run_id: z.string().min(1), decision_id: z.string().min(1) }).strict().nullable().optional(),
      visual_treatment_id: z.string().min(1).optional(),
      narrative_beat_id: z.string().min(1).optional(),
      scene_id: z.string().min(1).optional(),
      mode: z.enum(["keep_presenter", "quiet", "light_overlay", "remotion", "b_roll", "cutaway", "evidence"]).optional(),
      primary_attention: z.string().max(500).optional(),
      narrative_purpose: z.string().max(800).optional(),
      intensity: z.enum(["quiet", "low", "medium", "high"]).optional(),
      quiet_reason: z.string().max(800).optional(),
      fallback_plan: z.string().max(800).optional()
    }
  }, async (input) => {
    try {
      if (input.action === "adopt") return asText(application.applyVisualAdoptions({ projectId: projectIdFrom(input.project_id),
        baseRevision: input.base_revision_id, adoptions: (input.adoptions ?? []).map(item => ({ visualTreatmentId: item.visual_treatment_id,
          adoptedDecisionRef: { productionRunId: item.adopted_decision_ref.production_run_id, decisionId: item.adopted_decision_ref.decision_id },
          adoptedMaterialAssetIds: item.adopted_material_asset_ids, rebindCueIds: item.rebind_cue_ids, sceneId: item.scene_id, narrativeBeatId: item.narrative_beat_id,
          mode: item.mode, intensity: item.intensity, primaryAttention: item.primary_attention, narrativePurpose: item.narrative_purpose,
          quietReason: item.quiet_reason, fallbackPlan: item.fallback_plan,
          presenterUses: item.presenter_uses?.map(u => ({ id: u.id, speechAssetId: u.speech_asset_id, referenceImageAssetId: u.reference_image_asset_id,
            startFrame: u.start_frame, endFrame: u.end_frame, performanceNote: u.performance_note, timingEvidence: u.timing_evidence })) })) }));
      return asText(application.manageVisualTreatment({
        projectId: projectIdFrom(input.project_id),
        baseRevision: input.base_revision_id,
        action: input.action,
        operationId: input.operation_id,
        presenterUses: input.presenter_uses?.map(u => ({ id: u.id, speechAssetId: u.speech_asset_id,
          referenceImageAssetId: u.reference_image_asset_id, startFrame: u.start_frame, endFrame: u.end_frame,
          performanceNote: u.performance_note, timingEvidence: u.timing_evidence })),
        adoptedMaterialAssetIds: input.adopted_material_asset_ids,
        adoptedDecisionRef: input.adopted_decision_ref === null ? null : input.adopted_decision_ref ? {
          productionRunId: input.adopted_decision_ref.production_run_id, decisionId: input.adopted_decision_ref.decision_id
        } : undefined,
        visualTreatmentId: input.visual_treatment_id,
        narrativeBeatId: input.narrative_beat_id,
        sceneId: input.scene_id,
        mode: input.mode,
        primaryAttention: input.primary_attention,
        narrativePurpose: input.narrative_purpose,
        intensity: input.intensity,
        quietReason: input.quiet_reason,
        fallbackPlan: input.fallback_plan
      }));
    } catch (error) { return input.action === "adopt" ? toolErrorResult(error, true) : asError(error); }
  });

  groups.timeline_visuals.registerTool("manage_cutaways", {
    title: "管理 Cutaway",
    description: "基于已就绪的本地视频创建、调整或移除 Fullscreen/PiP Cutaway，并同步维护 CutawayScene 与顶层 Timeline Item。",
    inputSchema: {
      project_id: z.string().optional(),
      base_revision_id: z.number().int().positive(),
      action: z.enum(["create", "update", "remove"]),
      cutaway_id: z.string().min(1).optional(),
      host_scene_id: z.string().min(1).optional(),
      asset_id: z.string().min(1).optional(),
      visual_treatment_id: z.string().min(1).optional(),
      title: z.string().max(160).optional(),
      mode: z.enum(["fullscreen", "pip"]).optional(),
      fit: z.enum(["cover", "contain"]).optional(),
      pip_anchor: z.enum(["top_left", "top_right", "middle_left", "middle_right", "bottom_left", "bottom_right", "center"]).optional(),
      pip_scale: z.number().min(0.2).max(0.6).optional(),
      audio_mode: z.enum(["continue_dialogue", "include_source_audio", "mute_source_audio"]).optional(),
      purpose: z.string().max(800).optional(),
      audience_task: z.string().max(800).optional(),
      source_start_frame: z.number().int().nonnegative().optional(),
      source_end_frame: z.number().int().positive().optional(),
      start_frame: z.number().int().nonnegative().optional(),
      end_frame: z.number().int().positive().optional()
    }
  }, async (input) => {
    try {
      return asText(application.manageCutaway({
        projectId: projectIdFrom(input.project_id),
        baseRevision: input.base_revision_id,
        action: input.action,
        cutawayId: input.cutaway_id,
        hostSceneId: input.host_scene_id,
        assetId: input.asset_id,
        visualTreatmentId: input.visual_treatment_id,
        title: input.title,
        mode: input.mode,
        fit: input.fit,
        pipAnchor: input.pip_anchor,
        pipScale: input.pip_scale,
        audioMode: input.audio_mode,
        purpose: input.purpose,
        audienceTask: input.audience_task,
        sourceStartFrame: input.source_start_frame,
        sourceEndFrame: input.source_end_frame,
        startFrame: input.start_frame,
        endFrame: input.end_frame
      }));
    } catch (error) { return asError(error); }
  });

  groups.timeline_visuals.registerTool("replace_scene_asset", {
    title: "替换 Cutaway 素材",
    description: "只替换一个 Cutaway 的已本地化视频与源范围，不改写其主场景、EffectCue 或其他 Timeline Item。",
    inputSchema: {
      project_id: z.string().optional(),
      base_revision_id: z.number().int().positive(),
      cutaway_id: z.string().min(1),
      asset_id: z.string().min(1),
      source_start_frame: z.number().int().nonnegative(),
      source_end_frame: z.number().int().positive()
    }
  }, async ({ project_id, base_revision_id, cutaway_id, asset_id, source_start_frame, source_end_frame }) => {
    try {
      return asText(application.replaceSceneAsset({
        projectId: projectIdFrom(project_id),
        baseRevision: base_revision_id,
        cutawayId: cutaway_id,
        assetId: asset_id,
        sourceStartFrame: source_start_frame,
        sourceEndFrame: source_end_frame
      }));
    } catch (error) { return asError(error); }
  });

  groups.timeline_visuals.registerTool("browse_effect_types", {
    title: "浏览效果类型",
    description: "读取当前 Remotion Effect Registry 中可用的效果类型。",
    inputSchema: {},
    annotations: { readOnlyHint: true }
  }, async () => asText(EFFECT_TYPES));

  const productionMotionTools = registerMotionTools(groups.timeline_visuals, application, projectIdFrom);

  registerObjectResourceTools(groups.assets, application);

  registerMotionLibraryTools(groups.timeline_visuals, undefined, application, projectIdFrom);

  registerCreativeLibraryTools(groups.timeline_visuals, undefined, application, projectIdFrom);

  registerMediaIntelligenceTools(groups.assets, application, projectIdFrom);

  registerSourceResearchTools(groups.assets, projectIdFrom);

  registerSoundTools(groups.speech, application, projectIdFrom);

  groups.timeline_visuals.registerTool("manage_effect_cues", {
    title: "管理视觉效果",
    description: "创建、按 cue_id 就地更新或移除单个 EffectCue，均须当前 Revision。范围必须满足 Scene.startFrame ≤ start_frame < end_frame ≤ Scene.endFrame；完整解说主要 Cue 由视觉作者通过 covered_narrative_beat_ids 声明实际覆盖的 Story Beat；ID 须存在并与 Cue 在所属 Scene 内相交。adopt_work通过work_id、target及idempotency_key排队采用已有正式作品，不重新生成；返回motion_adoption短Job。action 默认 create；update 保留 Cue ID 和未指定字段，不能更换 Scene/类型/层级；remove 只移除该 Cue，不删除作品或回退整片。visual_composition 仅用于 fullscreen ManagedMotion 主画面，显式列出被接管人物 Item；省略保持、null 清除，保留唯一原声与源时钟。ManagedMotion 保持固定源码、Props和画幅；source_start_frame/source_end_frame 按项目fps明确选择媒体源范围，长度等于目标范围。replace_range 提供 cue_id、replacement_work_id 与目标 start_frame/end_frame，在一次Revision中保留旧前后段并同步事件引用。正式局部素材来自 submit_motion_work(output_intent=asset)。所属Scene须承载全部目标范围。范围拒绝若返回 validation/none/correct_input，按实际 Scene 范围交回原作者修订后纠正一次，不原样重放。",
    inputSchema: {
      project_id: z.string().optional(),
      base_revision_id: z.number().int().positive(),
      action: z.enum(["create", "update", "remove", "replace_range", "adopt_work"]).default("create"),
      idempotency_key: z.string().min(1).optional(),
      work_id: z.string().min(1).optional(),
      target: motionOnSuccessSchema.optional(),
      cue_id: z.string().min(1).optional(),
      replacement_work_id: z.string().min(1).optional(),
      source_start_frame: z.number().int().nonnegative().optional(),
      source_end_frame: z.number().int().positive().optional(),
      scene_id: z.string().optional(),
      type: z.enum(["MetricBackdrop", "ProductFan", "GlowCTA", "PortfolioWall", "CommentCloud", "EvidenceCard", "CameraPunch", "FullScreenMeme", "DeviceShowcase", "ContentCarousel", "EndCard", "ManagedMotion"]).optional(),
      layer: z.enum(["rear", "actor", "front", "fullscreen"]).optional(),
      start_frame: z.number().int().nonnegative().optional(),
      end_frame: z.number().int().positive().optional(),
      anchor_target_id: z.string().optional(),
      note: z.string().optional(),
      narrative_purpose: z.string().max(800).optional(),
      audience_task: z.string().max(800).optional(),
      semantic_anchor: z.object({ type: z.enum(["speech_segment", "narrative_beat", "scene", "absolute"]), target_id: z.string().optional(), relation: z.enum(["anticipate", "land_on", "react_after", "hold_through"]) }).optional(),
      visual_composition: z.object({ role: z.literal("primary"), replaces_actor_item_ids: z.array(z.string().min(1)) }).nullable().optional(),
      covered_narrative_beat_ids: z.array(z.string().min(1)).max(64).optional(),
      spatial_anchor: z.enum(["top_left", "top_right", "middle_left", "middle_right", "bottom_left", "bottom_right", "center", "full_frame"]).optional(),
      asset_bindings: z.array(z.object({ slot: z.string().min(1).max(80), asset_id: z.string().min(1) })).max(12).optional(),
      props: z.record(z.unknown()).optional(),
      motion: z.object({ enter_preset: z.string().max(80).optional(), settle_preset: z.string().max(80).optional(), exit_preset: z.string().max(80).optional(), enter_frames: z.number().int().min(0).max(240).optional(), hold_frames: z.number().int().min(0).max(10_000).optional(), exit_frames: z.number().int().min(0).max(240).optional() }).optional(),
      style_pack_id: z.string().max(160).optional(),
      // 不接受无执行语义的自由文本；具体的创作理由请写入 note / narrative_purpose。
      quality_rules: z.array(z.enum(EFFECT_QUALITY_RULES)).max(EFFECT_QUALITY_RULES.length).optional()
    }
  }, async (input) => {
    try {
      const identity = { projectId: projectIdFrom(input.project_id), baseRevision: input.base_revision_id };
      if (input.action === "adopt_work") {
        if (!input.work_id || !input.target || !input.idempotency_key) throw new DomainError("采用需要work_id、target和幂等键", "MOTION_ADOPTION_INPUT_REQUIRED");
        return asText(application.submitMotionAdoption({ ...identity, workId: input.work_id, target: input.target, idempotencyKey: input.idempotency_key }));
      }
      if (input.action !== "create" && !input.cue_id) throw new Error("更新或移除效果必须提供 cue_id");
      if (input.action === "replace_range") {
        if (!input.replacement_work_id || input.start_frame === undefined || input.end_frame === undefined) throw new Error("局部替换需要 cue_id、replacement_work_id 及目标 start_frame/end_frame");
        if (Object.entries(input).some(([key,value])=>value !== undefined && !["project_id","base_revision_id","action","cue_id","replacement_work_id","start_frame","end_frame"].includes(key))) throw new Error("局部替换从原 Cue 继承编排，只接受明确替换范围与素材");
        return asText(application.replaceManagedMotionRange({ ...identity, cueId: input.cue_id!, workId: input.replacement_work_id, startFrame: input.start_frame, endFrame: input.end_frame }));
      }
      if (input.replacement_work_id !== undefined) throw new Error("replacement_work_id 只用于 replace_range");
      if (input.action === "remove") {
        if (Object.entries(input).some(([key, value]) => value !== undefined && !["project_id", "base_revision_id", "action", "cue_id"].includes(key))) throw new Error("移除效果只接受 cue_id 和版本，不接受被忽略的编辑字段");
        return asText(application.removeEffectCue({ ...identity, cueId: input.cue_id! }));
      }
      const details = {
        workId: input.work_id,
        sourceStartFrame: input.source_start_frame,
        sourceEndFrame: input.source_end_frame,
        note: input.note,
        narrativePurpose: input.narrative_purpose,
        audienceTask: input.audience_task,
        semanticAnchor: input.semantic_anchor ? { type: input.semantic_anchor.type, targetId: input.semantic_anchor.target_id, relation: input.semantic_anchor.relation } : undefined,
        visualComposition: input.visual_composition === null ? null : input.visual_composition ? { role: input.visual_composition.role, replacesActorItemIds: input.visual_composition.replaces_actor_item_ids } : undefined,
        coveredNarrativeBeatIds: input.covered_narrative_beat_ids,
        spatialAnchor: input.spatial_anchor,
        assetBindings: input.asset_bindings?.map((binding) => ({ slot: binding.slot, assetId: binding.asset_id })),
        props: input.props,
        motion: input.motion ? Object.fromEntries(Object.entries({
          enterPreset: input.motion.enter_preset,
          settlePreset: input.motion.settle_preset,
          exitPreset: input.motion.exit_preset,
          enterFrames: input.motion.enter_frames,
          holdFrames: input.motion.hold_frames,
          exitFrames: input.motion.exit_frames
        }).filter(([, value]) => value !== undefined)) : undefined,
        stylePackId: input.style_pack_id,
        qualityRules: input.quality_rules
      };
      if (input.action === "update") {
        if (input.scene_id !== undefined || input.type !== undefined || input.layer !== undefined || input.anchor_target_id !== undefined) throw new Error("更新不能更换 Scene/类型/层级；锚点请用 semantic_anchor");
        if (input.start_frame === undefined && input.end_frame === undefined && !Object.values(details).some((value) => value !== undefined)) throw new Error("更新效果至少需要一个明确字段");
        return asText(application.updateEffectCue({ ...identity, cueId: input.cue_id!, startFrame: input.start_frame, endFrame: input.end_frame, ...details }));
      }
      if (input.cue_id !== undefined || !input.scene_id || !input.type || !input.layer || input.start_frame === undefined || input.end_frame === undefined) throw new Error("创建效果须提供 scene_id、type、layer、start_frame、end_frame，且不能指定已有 cue_id");
      return asText(application.createEffectCue({ ...identity, sceneId: input.scene_id, type: input.type, layer: input.layer, startFrame: input.start_frame, endFrame: input.end_frame, anchorTargetId: input.anchor_target_id, ...details }));
    } catch (error) { return asError(error); }
  });

  groups.timeline_visuals.registerTool("move_item", {
    title: "移动时间线片段",
    description: "以明确 base_revision_id 移动一个 Item；可选择同轨 ripple，冲突会原子回滚。",
    inputSchema: {
      project_id: z.string().optional(),
      base_revision_id: z.number().int().positive(),
      item_id: z.string().min(1),
      start_frame: z.number().int().nonnegative(),
      ripple: z.boolean().optional()
    }
  }, async ({ project_id, base_revision_id, item_id, start_frame, ripple }) => {
    try {
      return asText(application.moveItem({
        projectId: projectIdFrom(project_id),
        baseRevision: base_revision_id,
        itemId: item_id,
        startFrame: start_frame,
        ripple
      }));
    } catch (error) { return asError(error); }
  });

  groups.timeline_visuals.registerTool("preview_timeline", {
    title: "读取时间线窗口",
    description: "读取同一 Revision 的多轨 Timeline、Scene、Caption 与 Cue 结构。",
    inputSchema: { project_id: z.string().optional(), from_frame: z.number().int().nonnegative().optional(), to_frame: z.number().int().positive().optional() },
    annotations: { readOnlyHint: true }
  }, async ({ project_id, from_frame, to_frame }) => {
    try {
      const state = application.readProject(projectIdFrom(project_id));
      const from = from_frame ?? 0;
      const to = to_frame ?? state.snapshot.timeline.durationInFrames;
      const overlaps = <T extends { startFrame: number; endFrame: number }>(entry: T) => entry.endFrame > from && entry.startFrame < to;
      return asText({
        revision: state.revision.number,
        timeline: { ...state.snapshot.timeline, items: state.snapshot.timeline.items.filter(overlaps), captions: state.snapshot.timeline.captions.filter(overlaps) },
        scenes: state.snapshot.scenes.filter(overlaps),
        effectCues: state.snapshot.effectCues.filter(overlaps),
        visualTreatments: state.snapshot.visualTreatments.filter((treatment) => !treatment.sceneId || state.snapshot.scenes.some((scene) => scene.id === treatment.sceneId && overlaps(scene))),
        cutaways: state.snapshot.cutaways.filter(overlaps)
      });
    } catch (error) { return asError(error); }
  });

  return {
    ...productionMotionTools,
    manage_visual_treatment: production_manage_visual_treatment,
    create_scene: production_create_scene
  };
}
