import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {copyFile, mkdir, readFile, stat, unlink, writeFile} from 'node:fs/promises';
import {basename, dirname, extname, isAbsolute, join, posix, resolve} from 'node:path';
import {isDeepStrictEqual,promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {loadCreativeIndex,readCreativeCase} from '../../../references/motion-cases/skillry/tools/creative-library.mjs';
import {loadLibraryIndex,readLibraryMechanism} from '../../../references/motion-cases/skillry/tools/library-store.mjs';
import {localFile} from '../../../references/motion-cases/skillry/tools/mechanisms.mjs';
import {resolveLibraryLink} from '../../../references/motion-cases/skillry/document-format.mjs';

const run = promisify(execFile);
const mime = {'.md':'text/markdown','.json':'application/json','.txt':'text/plain','.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.webp':'image/webp','.svg':'image/svg+xml','.mp4':'video/mp4','.m4v':'video/mp4','.mov':'video/quicktime','.webm':'video/webm','.ogv':'video/ogg','.wav':'audio/wav','.mp3':'audio/mpeg','.m4a':'audio/mp4','.flac':'audio/flac','.aif':'audio/aiff','.aiff':'audio/aiff','.aac':'audio/aac','.ogg':'audio/ogg'};
const hashFile = path => new Promise((ok, fail) => {
  const hash = createHash('sha256');
  createReadStream(path).on('data', chunk => hash.update(chunk)).on('error', fail).on('end', () => ok(hash.digest('hex')));
});
export async function clearPrepared(output) {
  for (const name of ['delivery-manifest.json','verified-manifest.json','start-run-prompt.md','brief/scenes.json']) {
    await unlink(join(output,name)).catch(error=>{if(error.code!=='ENOENT')throw error;});
  }
}

export async function probe(path) {
  const ext = extname(path).toLowerCase();
  if (['.jpg','.jpeg','.png','.webp'].includes(ext)) {
    await run('ffmpeg', ['-v','error','-xerror','-i',path,'-frames:v','1','-f','null','-'], {windowsHide:true,maxBuffer:2_000_000});
    return {localDecode:'verified'};
  }
  const videoFile = ['.mp4','.m4v','.mov','.webm','.ogv'].includes(ext);
  const audioFile = ['.wav','.mp3','.m4a','.flac','.aif','.aiff','.aac','.ogg'].includes(ext);
  if (!videoFile && !audioFile) return {};
  const {stdout} = await run('ffprobe', ['-v','error','-show_entries','format=duration:stream=codec_type,r_frame_rate','-of','json',path], {windowsHide:true,maxBuffer:2_000_000});
  const data = JSON.parse(stdout), stream = data.streams?.find(item => item.codec_type === (videoFile ? 'video' : 'audio'));
  if (!stream) throw new Error(videoFile ? '没有视频流' : '没有音频流');
  const [n,d] = (stream.r_frame_rate ?? '').split('/').map(Number);
  // 视频流的解码时钟不包含音频尾部，避免容器总长掩盖对照的画面缺口。
  const {stdout: progress} = await run('ffmpeg', ['-v','error','-xerror','-i',path,'-map',videoFile ? '0:v:0' : '0:a:0',
    ...(videoFile ? ['-progress','pipe:1','-nostats'] : []),'-f','null','-'], {windowsHide:true,maxBuffer:2_000_000});
  const decodedVideoUs = [...progress.matchAll(/^out_time_us=(\d+)\r?$/gmu)].at(-1)?.[1];
  const durationMs = Math.round(videoFile ? Number(decodedVideoUs) / 1000 : Number(data.format?.duration) * 1000);
  if (!Number.isFinite(durationMs) || durationMs <= 0) throw new Error('媒体时长不可用');
  return {durationMs, ...(n > 0 && d > 0 ? {fps:n/d} : {}), localDecode:'verified'};
}

const sceneReferences = scene => Array.isArray(scene.references) ? scene.references : scene.reference ? [scene.reference] : [];
// 与 OD 项目文件接口使用相同的文件名规则，保证清单路径就是实际送达路径。
const odSafePath = path => path.split('/').map(part => part.replace(/\s+/g,'-').replace(/[^\p{L}\p{N}._-]/gu,'_').replace(/^\.+/,'_') || 'file').join('/');

/** 冻结及再次接回均检查同一演出合同；这里只验证结构，不代替观看。 */
export function performanceErrors(unit, visualRoles) {
  const errors=[], fail=message=>errors.push(`视觉单元 ${unit.id} ${message}`);
  const present=value=>typeof value==='string' && !!value.trim();
  const performance=unit.performance;
  if (!performance || typeof performance!=='object' || Array.isArray(performance)) return [`视觉单元 ${unit.id} 缺少动态演出设计`];
  const roles=new Set(visualRoles.map(item=>item.role));
  if (!['continuous_motion','quiet_observation','direct_cut'].includes(performance.mode)) fail('缺少有效的演出方式');
  if (!present(performance.openingState)) fail('缺少入口状态');
  if (!present(performance.primaryRole) || !roles.has(performance.primaryRole)) fail('的主要主体未登记');
  for (const [label,values] of [['保持对象',performance.retainedRoles],['响应对象',performance.respondingRoles]]) {
    if (!Array.isArray(values) || values.some(role=>!present(role) || !roles.has(role))) fail(`${label}须对应已登记的视觉角色`);
  }
  if (performance.handoffRole !== undefined && (!present(performance.handoffRole) || !roles.has(performance.handoffRole))) fail('的接管对象未登记');
  if (performance.handoffTo !== undefined && (!present(performance.handoffRole) || !present(performance.handoffTo?.unitId) || !present(performance.handoffTo?.role))) fail('的跨单元接力缺少本单元对象或接收目标');
  if (performance.stages !== undefined && !Array.isArray(performance.stages)) fail('动态阶段须为列表');
  const stages=Array.isArray(performance.stages) ? performance.stages : [];
  for (const stage of stages) {
    if (!stage || !['entry','anticipation','build','key_moment','result','settle','exit'].includes(stage.phase)
      || !Number.isSafeInteger(stage.startFrame) || !Number.isSafeInteger(stage.endFrame)
      || stage.startFrame < unit.startFrame || stage.endFrame > unit.endFrame || stage.endFrame <= stage.startFrame
      || !present(stage.action) || !Array.isArray(stage.visibleRoles)
      || stage.visibleRoles.some(role=>!present(role) || !roles.has(role))) fail('的动态阶段、帧段、动作或可见角色无效');
  }
  if (performance.mode==='continuous_motion') {
    const required=['entry','build','result','exit'];
    const starts=required.map(phase=>stages.find(stage=>stage?.phase===phase)?.startFrame);
    if (starts.some(value=>!Number.isSafeInteger(value))) fail('的连续演出缺少入口、发展、结果或出口');
    else if (starts.some((value,index)=>index>0 && value<starts[index-1])) fail('的连续演出阶段顺序无效');
  }
  if (performance.mode==='quiet_observation' && !present(performance.quietPurpose)) fail('的安静观察缺少观看目的');
  if (performance.mode==='direct_cut' && !present(performance.transitionPurpose)) fail('的直接剪接缺少接续目的');
  return errors;
}

const sourceKeys = ['startMs', 'endMs'];
const frameKeys = ['startFrame', 'endFrame'];

function contains(outer, inner, [start, end]) {
  return !!outer && !!inner && inner[start] < inner[end]
    && outer[start] <= inner[start] && inner[end] <= outer[end];
}

function intersects(a, b, [start, end]) {
  return Math.max(a[start], b[start]) < Math.min(a[end], b[end]);
}

function relationFits(type, range, elements, keys) {
  const [start, end] = keys;
  // 进入、退出和接管可以发生在边界，持续共存须有交集长度。
  const [first, second, ...rest] = elements;
  const overlaps = item => intersects(item, range, keys);
  switch (type) {
    case 'hold':
      return contains(first, range, keys) && elements.slice(1).every(overlaps);
    case 'enter':
      return overlaps(first) && range[start] <= first[start] && first[start] < range[end]
        && elements.slice(1).every(item => overlaps(item) || item[end] === first[start]);
    case 'exit':
      return overlaps(first) && range[start] < first[end] && first[end] <= range[end]
        && elements.slice(1).every(item => overlaps(item) || item[start] === first[end]);
    case 'takeover':
      return rest.every(overlaps) && (Math.max(first[start], second[start], range[start]) < Math.min(first[end], second[end], range[end])
        || first[end] === second[start] && range[start] <= first[end] && first[end] <= range[end]);
    default:
      return elements.every(item => contains(item, range, keys));
  }
}

function v2AssetIssues(element, replacement, assets) {
  const { assetIds, sourceRanges } = replacement;
  if (!Array.isArray(assetIds) || !assetIds.length || !Array.isArray(sourceRanges)
    || new Set(assetIds).size !== assetIds.length || sourceRanges.some(range => !assetIds.includes(range.assetId))) {
    return ['素材编号重复或源段引用了未声明的素材'];
  }
  const errors = [];
  for (const id of assetIds) {
    const bindings = assets.filter(asset => asset.assetId === id);
    const ranges = sourceRanges.filter(range => range.assetId === id);
    const kind = bindings[0]?.kind;
    const still = kind === 'image';
    if (!['image', 'video', 'actor_video'].includes(kind)
      || (element.kind === 'image_slot' && !still) || (element.kind === 'video_slot' && still)
      || !['image_slot', 'video_slot', 'background', 'graphic'].includes(element.kind)
      || (still ? ranges.length || !bindings.some(asset => asset.mediaUse === 'still' && !asset.sourceRanges.length)
        : !ranges.length || ranges.some(range => !bindings.some(asset => asset.mediaUse === 'video_slot'
          && asset.sourceRanges.some(binding => contains(binding, range, sourceKeys)))))) {
      errors.push(`素材 ${id} 的类型、用途或同 ID 源段不符`);
    }
  }
  return errors;
}

function coversSource(ranges, source) {
  let covered = source.startMs;
  for (const range of [...ranges].sort((a, b) => a.startMs - b.startMs)) {
    if (range.startMs <= covered && range.endMs > covered) covered = range.endMs;
  }
  return covered >= source.endMs;
}

/** 两遍共用 A 的证据索引。只核对作者报告的范围、对象和回写声明。 */
export function reverseAuditIssues(template, source) {
  const evidence = template.research?.watchEvidence;
  const audit = evidence?.reverseAudit;
  if (audit?.reconciled !== true) return ['A 缺少创意作者已回写的独立反向查漏记录'];
  const errors = [];
  if (!Array.isArray(audit.watchedRanges) || !audit.watchedRanges.length
    || audit.watchedRanges.some(range => !contains(source, range, sourceKeys))
    || !coversSource(audit.watchedRanges, source)) errors.push('A 反向查漏的观看范围须覆盖完整采用区间');
  if (!Array.isArray(audit.evidenceRefs) || !audit.evidenceRefs.length
    || audit.evidenceRefs.some(ref => !evidence.evidenceRefs?.includes(ref))) errors.push('A 反向查漏引用了证据索引中没有的原件');
  const elements = new Set(template.templateElements.map(element => element.elementId));
  const relations = new Set(template.relations.map(relation => relation.relationId));
  if (!Array.isArray(audit.observations) || !audit.observations.length) errors.push('A 反向查漏缺少观察点');
  else for (const point of audit.observations) {
    if (!Number.isFinite(point.sourceMs) || point.sourceMs < source.startMs || point.sourceMs >= source.endMs)
      errors.push(`反向查漏观察时刻 ${point.sourceMs} 超出原片采用区间`);
    for (const id of point.relatedElementIds ?? []) if (!elements.has(id)) errors.push(`反向查漏引用未知元素 ${id}`);
    for (const id of point.relatedRelationIds ?? []) if (!relations.has(id)) errors.push(`反向查漏引用未知关系 ${id}`);
  }
  return errors;
}

function v2StructureIssues(mapping, elements, substitutions, deviations) {
  const errors = [];
  const { research, relations, migrationReview } = mapping;
  if (!research?.sourceRange || !Array.isArray(research.watchEvidence?.watchedRanges)
    || !Array.isArray(research.watchEvidence?.observations) || !Array.isArray(relations)
    || !Array.isArray(migrationReview?.preservedElementIds) || !Array.isArray(migrationReview?.unresolvedElements)) {
    return ['完整参考缺少 A、D 或 E'];
  }
  const byId = new Map(elements.map(element => [element.elementId, element]));
  const source = { startMs: mapping.startMs, endMs: mapping.endMs };
  const watched = research.watchEvidence.watchedRanges;
  if (research.sourceRange.startMs !== source.startMs || research.sourceRange.endMs !== source.endMs
    || !coversSource(watched, source) || watched.some(range => range.startMs >= range.endMs)
    || research.watchEvidence.observations.some(point => point.sourceMs < source.startMs || point.sourceMs >= source.endMs)) {
    errors.push('A 的采用范围、本遍观察范围或观察点不符');
  }
  if (research.watchEvidence.reverseAudit !== undefined) errors.push(...reverseAuditIssues(mapping, source));
  for (const element of elements) {
    const events = element.motionEvents ?? [];
    if (new Set(events.map(event => event.eventId)).size !== events.length
      || events.some(event => !contains(element.sourceRange, event.sourceRange, sourceKeys))) {
      errors.push(`元素 ${element.elementId} 的运动事件重复或超出原片范围`);
    }
  }
  const targets = new Map(deviations.filter(item => item.confirmed).map(item => [item.elementId, item.targetRange]));
  for (const item of substitutions) targets.set(item.elementId, item.targetRange);
  const relationIds = new Set();
  for (const relation of relations) {
    const { relationId, relationType, elementIds, sourceRange, targetRange } = relation;
    const original = elementIds.map(id => byId.get(id)?.sourceRange);
    const actual = elementIds.map(id => targets.get(id));
    if (relationIds.has(relationId) || elementIds.length < 2 || new Set(elementIds).size !== elementIds.length
      || original.some(range => !range) || actual.some(range => !range)
      || !contains(source, sourceRange, sourceKeys) || !contains(mapping.targetRange, targetRange, frameKeys)
      || !relationFits(relationType, sourceRange, original, sourceKeys)
      || !relationFits(relationType, targetRange, actual, frameKeys)) errors.push(`关系 ${relationId} 的编号、参与元素或区间不符`);
    relationIds.add(relationId);
  }
  const { preservedElementIds, unresolvedElements, authorConclusion, trialEvidence } = migrationReview;
  if (authorConclusion !== 'ready' || unresolvedElements.length || !trialEvidence
    || !contains(mapping.targetRange, trialEvidence.coveredRange, frameKeys)
    || !preservedElementIds.length || new Set(preservedElementIds).size !== preservedElementIds.length
    || preservedElementIds.some(id => !byId.has(id) || !targets.has(id))) errors.push('E 缺少就绪结论、有效采用元素或试用范围');
  return errors;
}

/** 结构化场面是导演稿的可核对摘录；检查字段和角色，不判断创意质量。 */
// 同一映射用于原稿、正式交接及冻结包读回，实际演出由作者观看确认。
export function templateReplicationIssues(mapping, assets) {
  const v2 = mapping.schemaVersion === 2;
  if (Object.hasOwn(mapping, "schemaVersion") && !v2) return ["完整参考模板版本不合法"];
  const elements = mapping.templateElements;
  if (!Array.isArray(elements) || !elements.length) return ['缺少原片完整视觉元素清单'];
  const substitutions = mapping.substitutions ?? [];
  const deviations = mapping.deviations ?? [];
  if (!Array.isArray(substitutions) || !Array.isArray(deviations)) return ['替换映射或差异记录必须为列表'];
  const hasText = value => typeof value === 'string' && value.trim().length > 0;
  if (elements.some(element => !hasText(element?.elementId))
    || new Set(elements.map(element => element.elementId)).size !== elements.length) return ['模板元素编号缺失或重复'];
  const ids = new Set(elements.map(element => element.elementId));
  const errors = [];
  for (const entries of [substitutions, deviations]) {
    if (entries.some(item => !ids.has(item?.elementId))
      || new Set(entries.map(item => item.elementId)).size !== entries.length) errors.push('替换或差异记录引用未知或重复元素');
  }
  if (errors.length) return errors;
  const fits = (range, start, end, startKey, endKey) => range && Number.isFinite(range[startKey]) && Number.isFinite(range[endKey])
    && range[startKey] >= start && range[endKey] <= end && range[endKey] > range[startKey];
  for (const element of elements) {
    const { elementId, kind, sourceRange } = element;
    const replacement = substitutions.find(item => item.elementId === elementId);
    const deviation = deviations.find(item => item.elementId === elementId);
    const fail = message => errors.push(`原片元素 ${elementId} ${message}`);
    if ((!(v2 && kind === 'image_slot') && !['video_slot', 'typography', 'graphic', 'background', 'camera', 'transition'].includes(kind))
      || typeof element.required !== 'boolean' || !hasText(element.layout) || !hasText(element.visualDescription)
      || !fits(sourceRange, mapping.startMs, mapping.endMs, 'startMs', 'endMs')) fail('缺少有效的原片结构或范围');
    const confirmed = deviation?.confirmed === true
      && [deviation.original, deviation.reason, deviation.replacement, deviation.approvalProgressId].every(hasText)
      && Number.isSafeInteger(deviation.targetRange?.startFrame) && Number.isSafeInteger(deviation.targetRange?.endFrame)
      && fits(deviation.targetRange, mapping.targetRange?.startFrame, mapping.targetRange?.endFrame, 'startFrame', 'endFrame');
    if (deviation && !confirmed) fail('差异尚未确认或缺少批准引用及有效目标帧段');
    if (!replacement) {
      if (element.required && !confirmed) fail('缺少本片对应');
      continue;
    }
    const { targetType, targetRange } = replacement;
    if (!Number.isSafeInteger(targetRange?.startFrame) || !Number.isSafeInteger(targetRange?.endFrame)
      || !fits(targetRange, mapping.targetRange?.startFrame, mapping.targetRange?.endFrame, 'startFrame', 'endFrame')) fail('目标帧段超出单元采用范围');
    if (v2) {
      if (targetType === 'asset') {
        for (const error of v2AssetIssues(element, replacement, assets)) fail(error);
      } else if (!(kind === 'typography' && targetType === 'text')
        && !(targetType === 'retain' && (!['image_slot', 'video_slot'].includes(kind)
          || confirmed && contains(deviation.targetRange, targetRange, frameKeys)))) {
        fail('替换方式与元素类型不符');
      }
    } else if (kind === 'video_slot') {
      if (targetType !== 'asset' || !assets.some(asset => asset.assetId === replacement.assetId
        && ['video', 'actor_video'].includes(asset.kind)
        && asset.sourceRanges.some(range => fits(replacement.sourceRange, range.startMs, range.endMs, 'startMs', 'endMs')))) {
        fail('需要已就绪的视频及已绑定的有效源段');
      }
    } else if (!(targetType === 'retain' && hasText(replacement.adaptation))
      && !(kind === 'typography' && targetType === 'text' && hasText(replacement.replacementText))) {
      fail('须记录明确保留或文字替换');
    }
  }
  if (v2) errors.push(...v2StructureIssues(mapping, elements, substitutions, deviations));
  return errors;
}

function visualPlanErrors(plan, visualRoles, briefText) {
  const errors=[], excerpts=[];
  const fail=message=>errors.push(message);
  const present=value=>typeof value==='string' && !!value.trim();
  const text=(value,label)=>{
    if (!present(value)) fail(`视觉设计缺少${label}`);
    else excerpts.push([label,value.trim()]);
  };
  const list=(value,label,required=false)=>{
    if (!Array.isArray(value) || required && !value.length || Array.isArray(value) && value.some(item=>!present(item))) {
      fail(`视觉设计需要明确${label}`);
      return [];
    }
    for (const item of value) excerpts.push([label,item.trim()]);
    return value;
  };
  if (!plan || typeof plan!=='object' || Array.isArray(plan)) return ['正式制作场面缺少视觉导演稿'];
  if (plan.units !== undefined && (!Array.isArray(plan.units)
    || plan.units.some(unit => unit?.mode !== 'full_reference' && unit?.mode !== 'local_mechanism'))) fail('视觉单元需要有效的采用方式');
  const roles=new Set(visualRoles.map(role=>role.role));
  for (const unit of Array.isArray(plan.units) ? plan.units : []) {
    for (const error of performanceErrors(unit,visualRoles)) fail(error);
    if (unit.performance) {
      text(unit.performance.openingState,'演出入口状态');
      for (const stage of Array.isArray(unit.performance.stages) ? unit.performance.stages : []) text(stage?.action,'演出阶段动作');
      if (unit.performance.mode==='quiet_observation') text(unit.performance.quietPurpose,'安静观察目的');
      if (unit.performance.mode==='direct_cut') text(unit.performance.transitionPurpose,'剪接目的');
    }
  }
  const primary=list(plan.primaryRoles,'主要角色',true);
  if (primary.some(role=>!roles.has(role))) fail('视觉计划主要角色必须对应场面视觉角色');
  const composition=plan.composition ?? {};
  text(composition.opening,'初始构图');
  text(composition.primarySubject,'主要主体');
  if (present(composition.primarySubject) && (!roles.has(composition.primarySubject) || !primary.includes(composition.primarySubject))) fail('构图主要主体必须对应已登记的主要视觉角色');
  const supporting=list(composition.supportingSubjects,'辅助对象');
  if (supporting.some(role=>!roles.has(role))) fail('构图辅助对象必须对应场面视觉角色');
  if (!Array.isArray(composition.spatialRelations) || !composition.spatialRelations.length) fail('视觉设计缺少对象空间关系');
  for (const relation of Array.isArray(composition.spatialRelations) ? composition.spatialRelations : []) {
    if (!Array.isArray(relation?.roles) || !relation.roles.length || relation.roles.some(role=>!roles.has(role))) fail('空间关系必须引用已有视觉角色');
    text(relation?.relation,'空间关系');
  }
  text(composition.textAndGraphics,'文字与图形设计');
  text(composition.ending,'最终构图');
  if (!Array.isArray(plan.sequence) || !plan.sequence.length) fail('视觉设计缺少连续画面发展');
  for (const step of Array.isArray(plan.sequence) ? plan.sequence : []) {
    text(step?.purpose,'画面发展目的');
    const subjects=list(step?.subjects,'运动对象');
    if (subjects.some(role=>!roles.has(role))) fail('连续发展中的对象必须对应场面视觉角色');
    text(step?.action,'画面发展动作');
    list(step?.retainedElements,'保持元素');
    text(step?.transition,'接续方式');
  }
  list(plan.attentionPath,'观看中心',true);
  list(plan.odBoundaries?.locked,'不得改变的设计',true);
  list(plan.odBoundaries?.adjustable,'可深化的实现');
  text(plan.odBoundaries?.escalation,'设计问题反馈方式');
  if (plan.researchLayers !== undefined && !Array.isArray(plan.researchLayers)) fail('研究层次关联必须是数组');
  for (const layer of Array.isArray(plan.researchLayers) ? plan.researchLayers : []) {
    if (!['overallVisual','sceneComposition','motionMechanisms'].includes(layer?.level)
      || !present(layer?.researchDecisionId)) fail('研究层次需要有效层次及研究决定 ID');
    text(layer?.designExcerpt,'研究层次的导演稿设计');
  }
  const mappings = Array.isArray(plan.referenceMappings) ? plan.referenceMappings : [];
  for (const unit of Array.isArray(plan.units) ? plan.units : []) {
    if (unit?.mode !== 'full_reference') continue;
    const primaries = mappings.filter(mapping => mapping?.use === 'primary' && mapping.unitId === unit.id);
    if (primaries.length !== 1 || primaries[0].targetRange?.startFrame !== unit.startFrame
      || primaries[0].targetRange?.endFrame !== unit.endFrame) fail(`单元 ${unit.id} 需要恰好一条覆盖单元完整帧段的主参考映射`);
  }
  for (const mapping of mappings) {
    if (present(mapping?.treatment)) excerpts.push(['参考迁移方式',mapping.treatment.trim()]);
    if (present(mapping?.preserveRelation) && !isManuscriptMapping(plan, mapping)) excerpts.push(['参考保持关系',mapping.preserveRelation.trim()]);
    if (isFullReferenceTemplate(plan, mapping)) {
      if (!isManuscriptMapping(plan, mapping)) for (const value of templateRequestExcerpts(mapping)) excerpts.push(['完整参考模板', value]);
      for (const error of templateReplicationIssues(mapping, visualRoles.flatMap(role => role.assets))) fail(error);
    }
  }
  if (typeof briefText==='string') for (const [label,excerpt] of excerpts) {
    if (!briefText.includes(excerpt)) fail(`${label}与导演稿原文不一致：${excerpt}`);
  }
  return errors;
}

function isFullReferenceTemplate(plan, mapping) {
  return mapping?.use === 'primary' && Array.isArray(plan.units)
    && plan.units.some(unit => unit?.mode === 'full_reference' && unit.id === mapping.unitId);
}

function isManuscriptMapping(plan, mapping) {
  return mapping?.use === 'primary' && plan.units?.some(unit => unit.id === mapping.unitId && unit.manuscriptSha256);
}

function templateRequestExcerpts(mapping) {
  const elements = Array.isArray(mapping.templateElements) ? mapping.templateElements : [];
  const substitutions = Array.isArray(mapping.substitutions) ? mapping.substitutions : [];
  const deviations = Array.isArray(mapping.deviations) ? mapping.deviations : [];
  return [...elements.flatMap(element => [element?.visualDescription, element?.layout, element?.motion]),
    ...substitutions.map(item => item?.replacementText), ...deviations.map(item => item?.replacement)]
    .filter(value => typeof value === 'string' && value.trim()).map(value => value.trim());
}

/** 锁定项必须出现在实际派发的场面正文或共用段，避免仅留在导演稿的研究部分。 */
function lockedAuthorRequestErrors(plan, sceneId, briefText) {
  if (!Array.isArray(plan?.units) || !plan.units.some(unit => unit?.mode === 'full_reference')) return [];
  const request = extractAuthorRequest(briefText, [sceneId]);
  if (!request) return ['缺少本场发给 OD 的完整请求'];
  const locked = plan.odBoundaries?.locked;
  const errors = (Array.isArray(locked) ? locked : []).filter(item => typeof item === 'string' && !request.text.includes(normalizeAuthorRequest(item)))
    .map(item => '发给 OD 的场面请求缺少锁定视觉关系，请交视觉作者确认：' + item);
  // 结构化演出不仅存入清单，还必须进入制作作者实际收到的正文。
  const excerpts = plan.units.flatMap(unit => {
    const performance=unit?.performance;
    if (!performance) return [];
    return [performance.openingState, ...(Array.isArray(performance.stages) ? performance.stages.map(stage=>stage?.action) : []),
      performance.mode==='quiet_observation' ? performance.quietPurpose : undefined,
      performance.mode==='direct_cut' ? performance.transitionPurpose : undefined];
  });
  for (const value of new Set(excerpts.filter(item=>typeof item==='string' && item.trim()))) {
    if (!request.text.includes(normalizeAuthorRequest(value))) errors.push('发给 OD 的场面请求缺少动态演出：' + value);
  }
  for (const mapping of Array.isArray(plan.referenceMappings) ? plan.referenceMappings : []) {
    if (!isFullReferenceTemplate(plan, mapping) || isManuscriptMapping(plan, mapping)) continue;
    for (const value of new Set(templateRequestExcerpts(mapping))) {
      if (!request.text.includes(normalizeAuthorRequest(value))) errors.push('发给 OD 的场面请求缺少完整参考模板内容：' + value);
    }
  }
  return errors;
}

/** 把场面里的角色和范围绑定到本次实际交付文件，不把候选或缺失素材标成可制作。 */
function prepareScenes(input, entries, creativeRecords, motionRecords, project, delivered, briefText) {
  const ids = new Set(), assets = new Map((input.assets ?? []).map(asset => [asset.id,asset]));
  if (assets.size !== (input.assets ?? []).length) throw new Error('素材 ID 重复');
  const scenes = (input.scenes ?? []).map(scene => {
    if (!scene.sceneId || ids.has(scene.sceneId)) throw new Error('场面需要唯一的 sceneId');
    ids.add(scene.sceneId);
    if (!['ready','pending'].includes(scene.status)) throw new Error(`场面 ${scene.sceneId} 的状态必须为 ready 或 pending`);
    if (scene.status === 'pending') return {...scene,status:'pending'};
    if (input.selectedSceneIds && !input.selectedSceneIds.includes(scene.sceneId)) return {...scene,status:'pending',diagnostics:['本次未检查该场面']};
    const errors = [], fail = message => errors.push(message);
    if (typeof scene.process !== 'string' || !scene.process.trim()) fail('缺少从开始到结束的连续画面过程');
    if (!Array.isArray(scene.visualRoles) || !scene.visualRoles.length) fail('缺少视觉角色映射');
    if (![scene.preserve,scene.adapt].every(items=>Array.isArray(items) && items.some(item=>typeof item==='string' && item.trim()))) fail('需要明确保留和允许深化的内容');
    if (scene.references !== undefined && !Array.isArray(scene.references)) fail('场面参考必须是列表');
    if (scene.references && scene.reference) fail('场面参考只能使用 reference 或 references 其中一种');
    const refs=sceneReferences(scene);
    for (const id of scene.resourceIds ?? []) {
      const files=[...entries.values()].filter(entry=>entry.uses.some(use=>use.kind==='reference' && use.id===id));
      if (!files.length || files.some(file=>!file.localReadable)) fail(`场面资料 ${id} 未就绪`);
    }
    const references=refs.flatMap(ref => {
      const kind=ref.kind ?? 'creative';
      const referenceId=ref.id ?? ref.creativeCaseId;
      const record=kind==='creative' ? creativeRecords.get(referenceId) : kind==='motion' ? motionRecords.get(referenceId) : undefined;
      if (!record || record.usage !== 'adopted') { fail(`场面 ${scene.sceneId} 采用的动态参考 ${referenceId ?? ''} 缺少已采用的创意卡或动效卡及其视频`); return []; }
      else {
        const video=entries.get(record.videoPath);
        if (!ref.sourceSha256 || ref.sourceSha256 !== record.sourceSha256) fail(`${kind==='creative' ? '创意卡' : '动效机制'}来源指纹不一致：${referenceId}`);
        if (ref.video && ref.video !== record.videoPath && ref.video !== record.libraryVideoPath && resolve(ref.video) !== resolve(record.sourcePath)) fail('参考原片与创意卡不一致');
        if (!video?.localReadable) fail(`场面 ${scene.sceneId} 采用的动态参考 ${referenceId} 缺少可读取的视频`);
        if (!Number.isFinite(ref.startMs) || !Number.isFinite(ref.endMs) || ref.startMs < 0 || ref.endMs <= ref.startMs || !video?.durationMs || ref.endMs > video.durationMs) fail('参考原片范围无效或超出视频');
        if (refs.length>1 && !ref.purpose) fail('多个参考需要说明各自的场面用途');
        return [{kind,id:referenceId,...(kind==='creative' ? {creativeCaseId:referenceId} : {}),sourceSha256:record.sourceSha256,video:record.videoPath,startMs:ref.startMs,endMs:ref.endMs,timeCoordinates:'original',...(ref.purpose ? {purpose:ref.purpose} : {})}];
      }
    });
    const visualRoles=(Array.isArray(scene.visualRoles) ? scene.visualRoles : []).map(role => {
      if (![role.role,role.referenceFunction,role.usage].every(value=>typeof value==='string' && value.trim()) || !Array.isArray(role.assetIds)
        || role.assetIds.some(id=>typeof id!=='string' || !id.trim())) fail('视觉角色需要名称、参考作用、素材列表和具体用法');
      const roleIds=Array.isArray(role.assetIds) ? role.assetIds : [];
      const sourceRanges=Array.isArray(role.sourceRanges) ? role.sourceRanges : [];
      const mapped=roleIds.map(id => {
        const selected=assets.get(id), actual=project?.snapshot?.assets?.find(asset => asset.id===id);
        const deliveredPath=selected?.path && delivered(odSafePath(`references/source-materials/${selected.id}/${basename(selected.path)}`));
        const file=deliveredPath && entries.get(deliveredPath);
        if (!selected || !actual || actual.status !== 'ready' || !actual.sourceHash || !file?.localReadable || file.sourceSha256 !== actual.sourceHash || file.sha256 !== actual.sourceHash) fail(`素材 ${id} 未取得、未就绪或文件哈希与项目不一致`);
        if (['video','actor_video','audio'].includes(actual?.kind) && !file?.durationMs) fail(`素材 ${id} 缺少可核验的媒体时长`);
        const ranges=sourceRanges.filter(range => (range.assetId ?? (roleIds.length === 1 ? id : undefined)) === id).map(range => {
          if (!Number.isFinite(range.startMs) || !Number.isFinite(range.endMs) || range.startMs < 0 || range.endMs <= range.startMs || !file?.durationMs || range.endMs > file.durationMs) fail(`素材 ${id} 的源时间范围无效或超出文件`);
          const acquired=actual?.provenance?.acquisition?.sourceRange, offset=acquired?.startMs;
          if (Number.isFinite(offset) && Number.isFinite(acquired?.endMs) && offset+range.endMs>acquired.endMs) fail(`素材 ${id} 的范围超出取得的原片范围`);
          return {startMs:range.startMs,endMs:range.endMs,timeCoordinates:'asset',...(Number.isFinite(offset) ? {originalStartMs:offset+range.startMs,originalEndMs:offset+range.endMs} : {})};
        });
        if (file?.durationMs && !ranges.length) fail(`素材 ${id} 缺少可核验的源时间范围`);
        return {assetId:id,deliveredPath,sourceHash:actual?.sourceHash,kind:actual?.kind,mediaUse:actual?.kind === 'image' ? 'still' : ['video', 'actor_video'].includes(actual?.kind) ? 'video_slot' : undefined,sourceRanges:ranges};
      });
      if (sourceRanges.some(range => !roleIds.includes(range.assetId ?? (roleIds.length === 1 ? roleIds[0] : undefined)))) fail('源时间范围未对应唯一的素材 ID');
      return {role:role.role,referenceFunction:role.referenceFunction,usage:role.usage,assets:mapped};
    });
    let visualPlan;
    if (scene.visualPlan === undefined) fail('正式制作场面缺少视觉导演稿');
    if (scene.visualPlan !== undefined) {
      const plan=scene.visualPlan;
      if (!plan || typeof plan !== 'object' || Array.isArray(plan)) fail('视觉计划必须是对象');
      else {
        const roles=new Set(visualRoles.map(role=>role.role));
        for (const error of visualPlanErrors(plan,visualRoles,briefText)) fail(error);
        if (typeof briefText === 'string') for (const error of lockedAuthorRequestErrors(plan, scene.sceneId, briefText)) fail(error);
        if (plan.referenceMappings !== undefined && !Array.isArray(plan.referenceMappings)) fail('参考映射必须是列表');
        for (const mapping of Array.isArray(plan.referenceMappings) ? plan.referenceMappings : []) {
          const matches=refs.filter(ref=>(ref.id ?? ref.creativeCaseId)===mapping?.referenceId);
          const kinds=new Set(matches.map(ref=>ref.kind ?? 'creative'));
          if (mapping?.referenceKind !== undefined && !['creative','motion'].includes(mapping.referenceKind)) fail('参考映射类型必须为 creative 或 motion');
          else if (mapping?.referenceKind === undefined && kinds.size > 1) fail(`视觉计划参考 ${mapping?.referenceId ?? ''} 跨类型 ID 存在歧义，请指定 referenceKind`);
          else {
            const kind=mapping?.referenceKind ?? [...kinds][0];
            // 原场面的类型、编号和来源指纹必须共同对应已采用且交付的参考。
            const deliveredReference=matches.some(ref=>(ref.kind ?? 'creative')===kind && references.some(item=>
              item.kind===kind && item.id===mapping?.referenceId && item.sourceSha256===ref.sourceSha256
              && item.startMs===mapping.startMs && item.endMs===mapping.endMs && entries.get(item.video)?.localReadable));
            if (!deliveredReference) fail(`视觉计划参考 ${mapping?.referenceId ?? ''} 必须已采用且实际交付，类型和来源指纹需与场面参考一致`);
          }
          if (typeof mapping?.researchDecisionId !== 'string' || !mapping.researchDecisionId.trim()) fail('参考映射需要实际研究决定 ID');
          if (!roles.has(mapping?.targetRole) || typeof mapping?.treatment !== 'string' || !mapping.treatment.trim()) fail('参考映射需要已有视觉角色及具体处理方式');
          if (typeof mapping?.preserveRelation !== 'string' || !mapping.preserveRelation.trim()) fail('参考映射需要明确保持的关系');
          // 新交接明确每条参考的项目半开帧范围；历史清单由读取方继续兼容。
          const target=project?.snapshot?.scenes?.find(item=>item.id===scene.sceneId), range=mapping?.targetRange;
          if (!range || !target || !Number.isSafeInteger(range.startFrame) || !Number.isSafeInteger(range.endFrame)
            || range.startFrame<target.startFrame || range.endFrame>target.endFrame || range.endFrame<=range.startFrame) {
            fail('参考映射需要当前场面内的非空成片半开帧范围 targetRange');
          }
        }
        for (const reference of references) {
          const kinds=new Set(refs.filter(ref=>(ref.id ?? ref.creativeCaseId)===reference.id).map(ref=>ref.kind ?? 'creative'));
          if (!(Array.isArray(plan.referenceMappings) ? plan.referenceMappings : []).some(mapping => mapping.referenceId === reference.id
            && (mapping.referenceKind ?? (kinds.size === 1 ? reference.kind : undefined)) === reference.kind
            && mapping.startMs === reference.startMs && mapping.endMs === reference.endMs
            && typeof mapping.preserveRelation === 'string' && mapping.preserveRelation.trim())) fail(`采用参考 ${reference.id} 缺少完整的视觉角色映射和保持关系`);
        }
        visualPlan=structuredClone(plan);
      }
    }
    return {sceneId:scene.sceneId,status:errors.length ? 'incomplete' : 'ready',...(references.length ? {references} : {}),
      ...(scene.resourceIds?.length ? {resourceIds:scene.resourceIds} : {}),visualRoles,process:scene.process,preserve:scene.preserve,adapt:scene.adapt,...(visualPlan ? {visualPlan} : {}),...(errors.length ? {diagnostics:errors} : {})};
  });
  return scenes;
}

/** 只准备本地交付包；OD 可读性和运行时读取必须由实际工具单独核验。 */
export async function prepareReferencePackage(input, outputRoot, libraryRoot = resolve('references/motion-cases/skillry')) {
  const output = resolve(outputRoot);
  await clearPrepared(output);
  if (!input.projectId || !Number.isSafeInteger(input.revision) || input.revision < 1 || !input.brief || !input.timingPlan) throw new Error('需要项目、Revision、权威指令和时间编排');
  if (input.deliveryPrefix && !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/u.test(input.deliveryPrefix)) throw new Error('交付目录名称无效');
  const delivered = path => input.deliveryPrefix ? `${input.deliveryPrefix}/${path}` : path;
  if (input.scenes !== undefined && (!Array.isArray(input.scenes) || !input.scenes.length)) throw new Error('scenes 需要至少一个场面');
  if (input.selectedSceneIds && (!Array.isArray(input.selectedSceneIds) || !input.scenes || input.selectedSceneIds.some(id=>!input.scenes.some(scene=>scene.sceneId===id)))) throw new Error('选中场面不存在');
  let project, projectSnapshot;
  const needsProject = input.scenes && ((input.assets ?? []).length || input.scenes.some(scene => scene.status === 'ready' && (scene.visualRoles?.some(role => role.assetIds?.length))));
  if (needsProject && !input.projectSnapshot) throw new Error('场面使用素材时需要当前 read_project 结果文件');
  if (input.projectSnapshot) {
    const snapshotBytes=await readFile(input.projectSnapshot);
    project=JSON.parse(snapshotBytes.toString('utf8').replace(/^\uFEFF/,''));
    if (project.snapshot?.project?.id !== input.projectId || project.revision?.number !== input.revision || !Array.isArray(project.snapshot?.assets)) throw new Error('项目快照的项目身份或 Revision 不一致');
    projectSnapshot={path:resolve(input.projectSnapshot),sha256:createHash('sha256').update(snapshotBytes).digest('hex')};
  }
  const entries = new Map(), diagnostics = [], creativeRecords = new Map(), motionRecords = new Map();
  const sceneList=input.scenes ?? [];
  const selectedScenes=sceneList.filter(scene=>scene.status==='ready' && (!input.selectedSceneIds || input.selectedSceneIds.includes(scene.sceneId)));
  const explicitAssets=input.assets ?? [];
  const assets=new Map(explicitAssets.map(asset=>[asset.id,asset]));
  if (input.scenes && assets.size !== explicitAssets.length) throw new Error('素材 ID 重复');
  // 场面已点名的素材从项目读取，只复制一次，显式来源仍需核对项目身份。
  for (const scene of selectedScenes) for (const role of Array.isArray(scene.visualRoles) ? scene.visualRoles : []) {
    for (const id of Array.isArray(role.assetIds) ? role.assetIds : []) {
      if (typeof id === 'string' && id.trim() && !assets.has(id)) assets.set(id,{id,purpose:role.usage || '场面引用的素材'});
    }
  }
  for (const [id,asset] of assets) {
    const registered=project?.snapshot?.assets?.find(item=>item.id===id);
    if (!asset.path && registered?.managedPath && project.snapshot.project.rootPath) {
      assets.set(id,{...asset,path:join(project.snapshot.project.rootPath,registered.managedPath)});
    }
  }
  const sources=input.scenes ? [...assets.values()] : explicitAssets;
  const sceneUses=(scenes,kind)=>new Set(scenes.flatMap(scene=>kind==='source' ? (scene.visualRoles ?? []).flatMap(role=>role.assetIds ?? [])
    : kind==='reference' ? scene.resourceIds ?? []
    : sceneReferences(scene).filter(ref=>(ref.kind ?? 'creative')===kind).map(ref=>ref.id ?? ref.creativeCaseId)).filter(Boolean));
  const mappedUses=new Map(['source','creative','motion','reference'].map(kind=>[kind,sceneUses(sceneList,kind)]));
  const selectedUses=new Map(['source','creative','motion','reference'].map(kind=>[kind,sceneUses(selectedScenes,kind)]));
  const isSelected=(kind,id)=>!mappedUses.get(kind).has(id) || selectedUses.get(kind).has(id);
  const skipUnselected=(kind,id,path)=>{
    if (isSelected(kind,id)) return false;
    diagnostics.push({id,...(path ? {path} : {}),reason:'仅供本次未选中或未就绪的场面，尚未核验',requiredForRun:false});
    return true;
  };
  const add = (sourcePath, deliveredPath, use) => {
    const existing = entries.get(deliveredPath);
    if (existing && resolve(existing.sourcePath) !== resolve(sourcePath)) throw new Error(`交付路径冲突：${deliveredPath}`);
    if (existing) existing.uses.push(use);
    else entries.set(deliveredPath, {sourcePath, deliveredPath, uses:[use]});
  };
  const library = (path, use) => {
    try { add(localFile(libraryRoot,path), delivered(`references/skillry/${path}`), use); }
    catch (error) { diagnostics.push({id:use.id,path,reason:error.message}); }
  };
  const referenceUse = (selected, kind) => {
    if (!selected.id || !selected.purpose || !['study','adopted'].includes(selected.usage)) {
      throw new Error(`${kind}参考需要 ID、用途及 study 或 adopted 的使用状态`);
    }
    return {kind,id:selected.id,usage:selected.usage,purpose:selected.purpose};
  };
  add(input.brief, delivered('brief/visual-director-brief.md'), {kind:'brief',id:'brief',purpose:'创意编排指令'});
  add(input.timingPlan, delivered('brief/timing-plan.md'), {kind:'brief',id:'timing',purpose:'完整时间编排'});
  for (const selected of input.creative ?? []) {
    if (skipUnselected('creative',selected.id)) continue;
    const reference = referenceUse(selected,'creative');
    const {result} = readCreativeCase(libraryRoot, {id:selected.id,source_sha256:selected.sourceSha256,include_storyboard:false});
    const card = result.card, use = {...reference,id:card.id,librarySourceSha256:result.source_sha256,sourceStartMs:card.start_ms,sourceEndMs:card.end_ms,timeCoordinates:'original'};
    if (creativeRecords.has(card.id)) throw new Error(`创意参考 ID 重复：${card.id}`);
    creativeRecords.set(card.id,{usage:selected.usage,sourceSha256:result.source_sha256,libraryVideoPath:result.resources.video.path,videoPath:delivered(`references/skillry/${result.resources.video.path}`),sourcePath:resolve(libraryRoot,result.resources.video.path)});
    library(card.card,{...use,fileKind:'card'});
    for (const [kind,resource] of Object.entries(result.resources)) library(resource.path,{...use,fileKind:kind,...(kind==='clip' ? {clipSourceOffsetMs:result.clip_source_offset_ms} : {})});
    for (const link of result.links) if (link?.path && /\.(?:jpg|jpeg|png|webp|mp4)$/i.test(link.path)) library(link.path,{...use,fileKind:'linkedMedia'});
  }
  for (const selected of input.motion ?? []) {
    if (skipUnselected('motion',selected.id)) continue;
    const reference = referenceUse(selected,'motion');
    const {result} = readLibraryMechanism(libraryRoot, {id:selected.id,source_sha256:selected.sourceSha256,include_storyboard:false});
    const card=result.card, use={...reference,id:card.id,librarySourceSha256:result.source_sha256,sourceStartMs:card.clip?.start_ms,sourceEndMs:card.clip?.end_ms,timeCoordinates:'original'};
    if (motionRecords.has(card.id)) throw new Error(`动效机制 ID 重复：${card.id}`);
    motionRecords.set(card.id,{usage:selected.usage,sourceSha256:result.source_sha256,libraryVideoPath:result.resources.video.path,videoPath:delivered(`references/skillry/${result.resources.video.path}`),sourcePath:resolve(libraryRoot,result.resources.video.path)});
    library(card.document,{...use,fileKind:'card'}); library(card.storyboard,{...use,fileKind:'storyboard'});
    library(result.resources.video.path,{...use,fileKind:'video'});
    if (card.clip?.path) {
      if (result.resources.clip.available) library(card.clip.path,{...use,fileKind:'clip',clipSourceOffsetMs:card.clip.start_ms});
      else diagnostics.push({id:card.id,path:card.clip.path,reason:result.resources.clip.reason});
    }
    for (const match of result.body.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
      const link=resolveLibraryLink(match[1],card.document);
      if (link?.kind==='local' && /\.(?:jpg|jpeg|png|webp|mp4)$/i.test(link.path)) library(link.path,use);
    }
  }
  for (const selected of input.references ?? []) {
    if (skipUnselected('reference',selected.id)) continue;
    const use = referenceUse(selected,'reference');
    if (!Array.isArray(selected.files) || !selected.files.length) throw new Error(`参考 ${selected.id} 缺少文件`);
    for (const file of selected.files) {
      const destination = typeof file.deliveredPath === 'string' ? file.deliveredPath.replaceAll('\\','/') : '';
      if (!file.path || !destination || isAbsolute(file.deliveredPath) || !destination.startsWith('references/') || posix.normalize(destination) !== destination) throw new Error(`参考 ${selected.id} 需要 references 下的相对交付路径`);
      add(file.path,delivered(odSafePath(destination)),use);
    }
  }
  for (const asset of sources) {
    if (skipUnselected('source',asset.id,asset.path)) continue;
    if (!asset.id || !asset.purpose) throw new Error('素材需要 ID 和用途');
    if (!asset.path) {
      diagnostics.push({id:asset.id,reason:`素材 ${asset.id} 未登记或文件路径不可用`});
      continue;
    }
    add(asset.path, delivered(odSafePath(`references/source-materials/${asset.id}/${basename(asset.path)}`)), {kind:'source',id:asset.id,purpose:asset.purpose,sourceStartMs:asset.sourceStartMs,sourceEndMs:asset.sourceEndMs});
  }
  for (const entry of entries.values()) {
    let target, copied=false;
    try {
      target=resolve(output,entry.deliveredPath);
      if (!target.startsWith(output + (process.platform === 'win32' ? '\\' : '/'))) throw new Error('交付路径越界');
      await mkdir(dirname(target), {recursive:true});
      const liveDocument=entry.uses.some(use=>use.kind==='brief' && ['brief','timing'].includes(use.id));
      const documentHash=liveDocument ? await hashFile(entry.sourcePath) : undefined;
      let body;
      if (entry.deliveredPath.startsWith(delivered('references/skillry/')) && entry.deliveredPath.endsWith('.md')) {
        const libraryPath=entry.deliveredPath.slice(delivered('references/skillry/').length);
        body=await readFile(entry.sourcePath,'utf8');
        // 未交付的正文上下文链接明确标记，不呈现为可打开的本地文件。
        body=body.replace(/(!?)\[([^\]]*)\]\(([^)]+)\)/g,(all,bang,label,href)=>{
          const link=resolveLibraryLink(href,libraryPath);
          if (link?.kind==='local' && !entries.has(delivered(`references/skillry/${link.path}`))) return `${label}（未交付：${href}）`;
          return all;
        });
      }
      if (body === undefined) await copyFile(entry.sourcePath,target); else await writeFile(target,body,'utf8');
      copied=true;
      const file=await stat(target);
      const media=await probe(target);
      for (const use of entry.uses.filter(item=>item.kind==='source')) {
        const start=use.sourceStartMs ?? 0, end=use.sourceEndMs;
        if (!Number.isFinite(start) || start<0 || (media.durationMs!==undefined && start>=media.durationMs) || (end!==undefined && (!Number.isFinite(end) || end<=start || (media.durationMs!==undefined && end>media.durationMs)))) throw new Error('素材源时间范围无效或超出视频');
      }
      const sourceSha256=await hashFile(entry.sourcePath), sha256=await hashFile(target);
      if (liveDocument && (documentHash!==sourceSha256 || sha256!==sourceSha256)) throw new Error('导演稿或时间计划在准备交付期间发生变化，请重新准备');
      if (project) for (const use of entry.uses.filter(item=>item.kind==='source')) {
        const asset=project.snapshot.assets.find(item=>item.id===use.id);
        if (!asset || asset.status!=='ready' || !asset.sourceHash || asset.sourceHash!==sourceSha256 || asset.sourceHash!==sha256) throw new Error(`素材 ${use.id} 未取得、未就绪或文件哈希与项目不一致`);
      }
      Object.assign(entry,{sourceSha256,sha256,mimeType:mime[extname(target).toLowerCase()] ?? 'application/octet-stream',sizeBytes:file.size,...media,localReadable:true,readableByOpenDesign:false,readCheck:'未核验 OD 读取'});
    } catch (error) {
      if (copied) await unlink(target).catch(unlinkError=>{if(unlinkError.code!=='ENOENT')throw unlinkError;});
      Object.assign(entry,{localReadable:false,readableByOpenDesign:false,readCheck:'未核验 OD 读取',error:error.message});
      diagnostics.push({path:entry.deliveredPath,reason:error.message});
    }
  }
  let scenes, scenesPath;
  if (input.scenes) {
    const briefEntry=entries.get(delivered('brief/visual-director-brief.md'));
    const briefText=briefEntry?.localReadable ? await readFile(join(output,briefEntry.deliveredPath),'utf8') : undefined;
    scenes=prepareScenes({...input,assets:sources},entries,creativeRecords,motionRecords,project,delivered,briefText);
    scenesPath=delivered('brief/scenes.json');
    const path=join(output,scenesPath);
    await mkdir(dirname(path),{recursive:true});
    await writeFile(path,JSON.stringify({projectId:input.projectId,revision:input.revision,scenes},null,2)+'\n','utf8');
    const hash=await hashFile(path), file=await stat(path);
    // 场面文件由当前准备过程生成；核验阶段仍检查它在交付后没有改变。
    entries.set(scenesPath,{sourcePath:path,deliveredPath:scenesPath,uses:[{kind:'brief',id:'scenes',purpose:'场面、参考和真实素材映射'}],sourceSha256:hash,sha256:hash,mimeType:'application/json',sizeBytes:file.size,localReadable:true,readableByOpenDesign:false,readCheck:'未核验 OD 读取'});
    const mappedAssets=new Set(input.scenes.flatMap(scene=>(scene.visualRoles ?? []).flatMap(role=>role.assetIds ?? [])));
    const selected=scenes.filter(scene=>scene.status==='ready' && (!input.selectedSceneIds || input.selectedSceneIds.includes(scene.sceneId)));
    const readyAssets=new Set(selected.flatMap(scene=>scene.visualRoles.flatMap(role=>role.assets.map(asset=>asset.assetId))));
    const mappedReferences=new Map(['creative','motion','reference'].map(kind=>[kind,mappedUses.get(kind)]));
    const readyReferences=new Map(['creative','motion','reference'].map(kind=>[kind,kind==='reference'
      ? new Set(selected.flatMap(scene=>scene.resourceIds ?? []))
      : new Set(selected.flatMap(scene=>(scene.references ?? []).filter(ref=>ref.kind===kind).map(ref=>ref.id)))]));
    // 只被未就绪场面引用的资料保留诊断，但不阻塞其他独立场面。
    const required=use=>!(use.kind==='source' && mappedAssets.has(use.id) && !readyAssets.has(use.id)) && !(mappedReferences.get(use.kind)?.has(use.id) && !readyReferences.get(use.kind)?.has(use.id))
      && !(use.usage==='study' && readyReferences.has(use.kind) && !readyReferences.get(use.kind).has(use.id));
    for (const entry of entries.values()) if (entry.uses.every(use=>!required(use))) entry.requiredForRun=false;
    for (const diagnostic of diagnostics) {
      const entry=entries.get(diagnostic.path);
      if (entry?.requiredForRun===false || (diagnostic.id && [...mappedReferences].some(([kind,ids])=>ids.has(diagnostic.id) && !readyReferences.get(kind).has(diagnostic.id)))) diagnostic.requiredForRun=false;
    }
  }
  const manifest={projectId:input.projectId,revision:input.revision,libraryRoot:resolve(libraryRoot),briefPath:delivered('brief/visual-director-brief.md'),timingPlanPath:delivered('brief/timing-plan.md'),...(input.freezeInputs ? {packageRoot:output} : {}),...(projectSnapshot ? {projectSnapshot} : {}),...(scenes ? {scenesPath,scenes} : {}),...(input.selectedSceneIds ? {selectedSceneIds:input.selectedSceneIds} : {}),files:[...entries.values()],diagnostics};
  await mkdir(output,{recursive:true});
  await writeFile(join(output,'delivery-manifest.json'),JSON.stringify(manifest,null,2)+'\n','utf8');
  return manifest;
}

export function normalizeAuthorRequest(text) {
  return text.replace(/\r\n?/gu, '\n').trim();
}

/** 从冻结稿提取顶层章节，保留子标题和正文中的代码块。 */
export function extractAuthorRequest(markdown, sceneIds) {
  if (!sceneIds.length) return undefined;
  const selected = new Set(sceneIds);
  const lines=normalizeAuthorRequest(markdown).split('\n');
  const body=[];
  const scenes=new Map();
  let found=false, inside=false, fence, sceneId;
  for (const line of lines) {
    const marker=/^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (marker && marker[1][0]===fence[0] && marker[1].length>=fence.length && !marker[2].trim()) fence=undefined;
    } else if (marker) {
      fence=marker[1];
    } else if (/^ {0,3}#{1,2}(?:[ \t]|$)/u.test(line)) {
      inside=/^ {0,3}##[ \t]+发给 OD 的完整请求[ \t]*(?:[ \t]+#+[ \t]*)?$/u.test(line);
      if (inside && found) return undefined;
      if (inside) found=true;
      continue;
    } else if (inside) {
      const heading=/^ {0,3}###[ \t]+场面[ \t]+(\S+)[ \t]*$/u.exec(line);
      if (heading) {
        sceneId=heading[1];
        if (selected.has(sceneId) && scenes.has(sceneId)) return undefined;
        scenes.set(sceneId, []);
        continue;
      }
    }
    if (inside) (sceneId ? scenes.get(sceneId) : body).push(line);
  }
  const sceneBodies=[...scenes].filter(([id])=>selected.has(id))
    .map(([id, lines])=>({id, text:normalizeAuthorRequest(lines.join('\n'))}));
  if (sceneBodies.length!==selected.size || sceneBodies.some(scene=>!scene.text)) return undefined;
  // 保留作者的共同要求及目标场正文顺序，不向制作端发送其他场的执行指令。
  const context=normalizeAuthorRequest(body.join('\n'));
  const text=[context,...sceneBodies.map(scene=>`### 场面 ${scene.id}\n${scene.text}`)].filter(Boolean).join('\n\n');
  return {text,sha256:createHash('sha256').update(text).digest('hex')};
}

export async function readFrozenAuthorRequest(manifest, manifestPath, sceneIds = manifest.selectedSceneIds ?? []) {
  const brief=manifest.files.find(file=>file.deliveredPath===manifest.briefPath && file.localReadable && file.sha256);
  if (!brief) return undefined;
  const bytes=await readFile(join(dirname(manifestPath),brief.deliveredPath));
  if (createHash('sha256').update(bytes).digest('hex')!==brief.sha256) throw new Error('冻结导演稿已变化');
  const markdown = bytes.toString('utf8');
  for (const scene of manifest.scenes ?? []) {
    if (!sceneIds.includes(scene.sceneId) || scene.status !== 'ready') continue;
    const errors = lockedAuthorRequestErrors(scene.visualPlan, scene.sceneId, markdown);
    if (errors.length) throw new Error(errors.join('；'));
  }
  const request = extractAuthorRequest(markdown,sceneIds);
  if (!request) return undefined;
  const appendices = [];
  for (const scene of manifest.scenes ?? []) {
    if (!sceneIds.includes(scene.sceneId) || scene.status !== 'ready') continue;
    for (const unit of scene.visualPlan?.units ?? []) {
      if (!unit.manuscriptSha256) continue;
      const file = manifest.files.find(entry => entry.sha256 === unit.manuscriptSha256
        && entry.uses.some(use => use.kind === 'reference' && use.id === unit.creativeDraftId));
      if (!file) throw new Error('制作包缺少该单元的冻结创意原稿');
      const original = await readFile(join(dirname(manifestPath),file.deliveredPath));
      if (createHash('sha256').update(original).digest('hex') !== unit.manuscriptSha256) throw new Error('冻结创意原稿已变化');
      const basis = scene.visualPlan.referenceMappings?.find(mapping => isManuscriptMapping(scene.visualPlan, mapping) && mapping.unitId === unit.id);
      const reference = basis && scene.references?.find(item => item.id === basis.referenceId
        && item.kind === basis.referenceKind && item.startMs === basis.startMs && item.endMs === basis.endMs);
      const source = reference ? `${reference.id} 原片 ${reference.startMs}–${reference.endMs} 毫秒\n${reference.purpose ?? ''}` : '';
      appendices.push(`#### 场面 ${scene.sceneId} 单元 ${unit.id} 的冻结创意原稿\n${file.deliveredPath}\n${source}\n${basis?.preserveRelation ?? ''}\n\n${original.toString('utf8')}`);
    }
  }
  if (!appendices.length) return request;
  const text = [request.text, ...appendices].join('\n\n');
  return {text,sha256:createHash('sha256').update(text).digest('hex')};
}

export function assertVisualDesign(scenes, briefText) {
  for (const scene of scenes.filter(item=>item.status==='ready')) {
    const designErrors=visualPlanErrors(scene.visualPlan,scene.visualRoles ?? [],briefText);
    if (typeof briefText === 'string') designErrors.push(...lockedAuthorRequestErrors(scene.visualPlan, scene.sceneId, briefText));
    if (designErrors.length) throw new Error(`场面 ${scene.sceneId} 的视觉设计不完整：${designErrors.join('；')}`);
  }
}

function assertReadyRoleBindings(scenes) {
  for (const scene of scenes.filter(item=>item.status==='ready')) {
    if (!Array.isArray(scene.visualRoles) || !scene.visualRoles.length) throw new Error(`场面 ${scene.sceneId} 缺少视觉角色`);
    for (const role of scene.visualRoles) {
      if (![role.role,role.referenceFunction,role.usage].every(value=>typeof value==='string' && value.trim())
        || !Array.isArray(role.assets) || role.assets.some(asset=>!asset || typeof asset.assetId!=='string' || !asset.assetId.trim()
          || typeof asset.deliveredPath!=='string' || !asset.deliveredPath.trim() || typeof asset.sourceHash!=='string' || !asset.sourceHash.trim()
          || !Array.isArray(asset.sourceRanges))) {
        throw new Error(`场面 ${scene.sceneId} 的视觉角色 ${role.role ?? ''} 说明或素材绑定无效`);
      }
    }
  }
  assertVisualDesign(scenes);
}

/** 复用原清单，只收窄本次目标场面的依赖；其他场面的文件仍留在原交付中。 */
export function scopeReferenceManifest(manifest, sceneIds) {
  if (!manifest.scenes || !manifest.selectedSceneIds || sceneIds.some(id=>!manifest.selectedSceneIds.includes(id))) throw new Error('制作目标不在已采用的交付范围内');
  assertReadyRoleBindings(manifest.scenes.filter(scene=>sceneIds.includes(scene.sceneId)));
  const collect=scenes=>{
    const result=new Map(['source','creative','motion','reference'].map(kind=>[kind,new Set()]));
    for (const scene of scenes) {
      for (const role of scene.visualRoles ?? []) for (const asset of role.assets ?? []) result.get('source').add(asset.assetId);
      for (const ref of scene.references ?? []) result.get(ref.kind)?.add(ref.id);
      for (const id of scene.resourceIds ?? []) result.get('reference').add(id);
    }
    return result;
  };
  const all=collect(manifest.scenes), selected=collect(manifest.scenes.filter(scene=>sceneIds.includes(scene.sceneId)));
  const relevant=use=>!all.get(use.kind)?.has(use.id) || selected.get(use.kind)?.has(use.id);
  const files=manifest.files.map(file=>file.requiredForRun!==false && file.uses.every(use=>!relevant(use)) ? {...file,requiredForRun:false} : file);
  const byPath=new Map(files.map(file=>[file.deliveredPath,file]));
  const diagnostics=manifest.diagnostics.map(item=>{
    const unselectedId=item.id && [...all].some(([kind,ids])=>ids.has(item.id) && !selected.get(kind).has(item.id))
      && ![...selected.values()].some(ids=>ids.has(item.id));
    return byPath.get(item.path)?.requiredForRun===false || unselectedId ? {...item,requiredForRun:false} : item;
  });
  return {...manifest,selectedSceneIds:sceneIds,files,diagnostics};
}

/** 使用 OD 文件清单返回的实际本机路径核验字节，不把文件列表当成观看证据。 */
export async function verifyReferenceDelivery(manifest, listing, revision, odProjectId, currentProject) {
  if (!currentProject && manifest.revision !== revision) throw new Error('项目 Revision 已变化，请重新核对输入');
  if (currentProject) {
    if (currentProject.snapshot?.project?.id !== manifest.projectId || currentProject.revision?.number !== revision) throw new Error('当前项目或 Revision 不一致');
    const selected=manifest.scenes?.filter(scene=>scene.status==='ready' && (!manifest.selectedSceneIds || manifest.selectedSceneIds.includes(scene.sceneId))) ?? [];
    for (const source of selected.flatMap(scene=>(scene.visualRoles ?? []).flatMap(role=>role.assets ?? []))) {
      const asset=currentProject.snapshot.assets.find(item=>item.id===source.assetId);
      if (!asset || asset.status!=='ready' || asset.sourceHash!==source.sourceHash) throw new Error(`素材 ${source.assetId} 已变化，请重新编排`);
      if (!asset.managedPath || await hashFile(join(currentProject.snapshot.project.rootPath,asset.managedPath))!==source.sourceHash) throw new Error(`素材 ${source.assetId} 的实际文件已变化`);
    }
  }
  if (!odProjectId) throw new Error('需要 OD 项目身份');
  if (manifest.projectSnapshot && await hashFile(manifest.projectSnapshot.path) !== manifest.projectSnapshot.sha256) throw new Error('项目快照已变化，请重新准备');
  const uses=manifest.files.filter(file=>file.requiredForRun!==false).flatMap(file=>file.uses);
  for (const [kind,load] of manifest.packageRoot ? [] : [['creative',loadCreativeIndex],['motion',loadLibraryIndex]]) {
    const selected=uses.filter(use=>use.kind===kind);
    if (selected.length) {
      const current=load(manifest.libraryRoot).source_sha256;
      if (selected.some(use=>use.librarySourceSha256!==current)) throw new Error(`${kind==='creative'?'创意':'动效'}库来源快照已变化，请重新准备`);
    }
  }
  const byPath = new Map(listing.files.map(file => [file.path,file]));
  const files=[];
  for (const entry of manifest.files) {
    if (entry.requiredForRun===false) {
      files.push({...entry,readableByOpenDesign:false,readCheck:'仅供未就绪场面，本次未核验或提交'});
      continue;
    }
    const actual=byPath.get(entry.deliveredPath);
    const result={...entry,readableByOpenDesign:false,readCheck:'未核验 OD 读取'};
    try {
      if (!entry.localReadable || !actual?.localPath) throw new Error('OD 文件清单没有可核验的本机路径');
      if (manifest.packageRoot) {
        if (await hashFile(join(manifest.packageRoot,entry.deliveredPath)) !== entry.sha256) throw new Error('固定交付文件已变化');
      } else if (await hashFile(entry.sourcePath) !== entry.sourceSha256) throw new Error('来源文件已变化');
      if (await hashFile(actual.localPath) !== entry.sha256) throw new Error('OD 文件哈希不一致');
      await probe(actual.localPath);
      Object.assign(result,{readableByOpenDesign:true,readCheck:'OD 项目文件字节一致且本机可读取；不代表 Run 已读取'});
    } catch (error) { result.readCheck=error.message; }
    files.push(result);
  }
  const failed=files.filter(file=>file.requiredForRun!==false && !file.readableByOpenDesign);
  const verified={...manifest,odProjectId,files,verificationErrors:failed.map(file=>({path:file.deliveredPath,reason:file.readCheck}))};
  if (manifest.diagnostics.some(item=>item.requiredForRun!==false) || failed.length) return {manifest:verified};
  const readyScenes=manifest.scenes?.filter(scene=>scene.status==='ready' && (!manifest.selectedSceneIds || manifest.selectedSceneIds.includes(scene.sceneId)));
  if (manifest.selectedSceneIds?.some(id=>!readyScenes?.some(scene=>scene.sceneId===id))) {
    verified.verificationErrors.push({path:manifest.scenesPath,reason:'选中场面尚有未完成资料'});
    return {manifest:verified};
  }
  if (readyScenes && !readyScenes.length) {
    verified.verificationErrors.push({path:manifest.scenesPath,reason:'没有具备完整输入的就绪场面'});
    return {manifest:verified};
  }
  try {
    assertReadyRoleBindings(readyScenes ?? []);
    if (manifest.scenesPath && readyScenes?.length) {
      const delivery = byPath.get(manifest.scenesPath);
      const sceneFile = JSON.parse(await readFile(delivery.localPath, 'utf8'));
      if (sceneFile.projectId !== manifest.projectId || sceneFile.revision !== manifest.revision
        || readyScenes.some(scene => !isDeepStrictEqual(
          sceneFile.scenes.find(item => item.sceneId === scene.sceneId)?.visualPlan?.referenceMappings,
          JSON.parse(JSON.stringify(scene.visualPlan?.referenceMappings ?? null)) ?? undefined)))
        throw new Error('场面文件的参考映射与正式清单不一致');
    }
    for (const scene of readyScenes ?? []) {
      for (const mapping of scene.visualPlan?.referenceMappings ?? []) {
        if (mapping.schemaVersion !== 2 || !isManuscriptMapping(scene.visualPlan, mapping)) continue;
        const unit = scene.visualPlan.units.find(item => item.id === mapping.unitId);
        const evidence = mapping.migrationReview.trialEvidence;
        if (!files.some(file => file.readableByOpenDesign && file.localDecode === 'verified'
          && file.sha256 === evidence.sha256 && file.uses.some(use => use.kind === 'reference' && use.id === unit.creativeDraftId)))
          throw new Error(`单元 ${unit.id} 缺少同版实料试用交付文件`);
      }
    }
    const brief=files.find(file=>file.uses.some(use=>use.kind==='brief' && use.id==='brief'));
    if (readyScenes?.length && brief) {
      const document=await readFile(byPath.get(brief.deliveredPath).localPath,'utf8');
      assertVisualDesign(readyScenes,document);
    }
  }
  catch (error) {
    verified.verificationErrors.push({path:manifest.scenesPath,reason:error.message});
    return {manifest:verified};
  }
  const lines=files.filter(file=>file.requiredForRun!==false).map(file=>`- ${file.deliveredPath}：${file.uses.map(use=>`${use.kind}/${use.id}${use.usage ? `（${use.usage === 'study' ? '学习' : '已采用'}）` : ''}，${use.purpose}${use.fileKind ? `，文件类型 ${use.fileKind}` : ''}${use.sourceStartMs !== undefined && use.sourceEndMs !== undefined ? `，资料原片范围 ${use.sourceStartMs}—${use.sourceEndMs}ms` : ''}${use.clipSourceOffsetMs !== undefined ? `，切片零点对应原片 ${use.clipSourceOffsetMs}ms` : ''}`).join('；')}`);
  const sceneLines=readyScenes ? ['本次制作选中场面 ' + (manifest.selectedSceneIds ?? readyScenes.map(scene=>scene.sceneId)).join('、') + '。完整导演稿是采用时固定的整片上下文，所列场面的设计及接续以本次交付为准。',...readyScenes.map(scene=>'- 资料就绪场面 ' + scene.sceneId + '：' + JSON.stringify(scene))] : [];
  const prompt=['先完整读取本项目中的创意编排指令 ' + manifest.briefPath + ' 和时间资料 ' + manifest.timingPlanPath + '。再读取本次选中场面，核对参考原片、真实素材与视觉角色映射。',...lines,...sceneLines,
    '参考范围使用原片时间，素材范围使用交付文件的本地时间。查看采用的创意和机制视频及必要的前后画面，记录实际观察方式。',
    '依据视觉导演稿、真实素材和参考关系制作首版。保持已采用的主要主体、素材角色、构图、美术、排版、主要镜头运动及场面接续，在既定设计内深化坐标、路径、曲线、组件和内部时序。',
    '首版和后续修订属于同一作品。需要改变主要素材、参考关系或跨段发展时，说明对象、范围、限制及建议，交原视觉作者和导演决定。',
    '阶段作品沿冻结和采用链路接回 VideoFlowCut。视觉作者与原研究负责人检查实际画面，原制作作者沿同一作品处理反馈，新版接回后复查修改范围及接续。'].join('\n');
  return {manifest:verified,prompt};
}

