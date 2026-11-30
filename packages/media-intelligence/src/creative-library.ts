import { digest } from "./index.js";

export const CREATIVE_TEXT_VERSION = "creative-expression-v2";
export const CREATIVE_INSTRUCTION_VERSION = "creative-query-v3";
export const CREATIVE_QUERY_INSTRUCTION = "检索能够用当前素材照演的完整视觉场面。优先匹配画面的构图和发展、素材与文字怎样共同运动、视觉重心怎样转移、节奏与出口怎样形成。人物、数字、资料和现场影像提供对象线索，允许跨题材和不同源内动作。以整段的视觉编排与查询接近程度排序。";

/** 语义检索使用原片观察、设计价值及适用条件，核对日志仍留在读卡正文。 */
export function creativeSearchText(card: {title:string;summary:string;use_when:string;body:string}): string {
  const sections = [...card.body.replace(/\r\n?/gu,"\n")
    .matchAll(/^## (?:原画面具体怎样设计|为什么这样设计，好在哪里)[ \t]*\n([\s\S]*?)(?=^## |^### 后续核对记录[ \t]*$|(?![\s\S]))/gmu)]
    .map(match => match[1]);
  return [card.title,card.summary,card.use_when,...sections].join("\n")
    .replace(/!\[[^\]]*\]\([^)]*\)/gu,"").replace(/\[([^\]]+)\]\([^)]*\)/gu,"$1")
    .replace(/以上为作品分析，不代表作者自述或已测量的观众反应。|以上为依据画面的分析，非作者自述；预期观看效果未经观众测试。/gu,"")
    .replace(/\b\d{1,2}:\d{2}(?:\.\d+)?/gu,"").trim();
}
// 不带整库快照：单卡变更仅重算该卡；模型、工作流及任务说明仍参与身份。
export const creativeCacheKey = (identity:unknown,config:unknown,mode:string, snapshot = {textVersion:CREATIVE_TEXT_VERSION,instructionVersion:CREATIVE_INSTRUCTION_VERSION,instruction:CREATIVE_QUERY_INSTRUCTION}) =>
  `creative:${digest([identity,config,1024,mode,snapshot.textVersion,snapshot.instructionVersion,snapshot.instruction])}`;
