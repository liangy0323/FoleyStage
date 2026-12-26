import { isStageNote, matchScriptLine, productionText } from '@foleystage/shared';
import type { BookPlanPart, WorkDefaultMode } from '@foleystage/shared';
import type { ManuscriptPart, ParsedManuscript } from '@/types';

/**
 * 识别独立章节标题（支持中文数字、阿拉伯数字及 Markdown 标题），完整保留原字符串与换行位置。
 */
const CHAPTER_HEADING =
  /^[ \t\u3000]*(?:#{1,6}[ \t]+)?第[ \t]*[零〇一二三四五六七八九十百千万两\d]+[ \t]*([章节集回卷])(?:[ \t\u3000·:：、—-][^\r\n]*|(?<=章)[^。；\r\n]{1,36}。?)?[ \t]*\r?$/gmu;

/** 部分 TXT 每章前都有同一种分隔线。先核对目录规律，再接纳卷名前缀、错别字标题与番外。 */
const separatedChapters = (body: string): ManuscriptPart[] => {
  const pattern = /^(-{6,}|={6,})[ \t]*\r?\n(?:[ \t]*\r?\n){0,3}[ \t\u3000]*([^\r\n]{1,110})\r?$/gm;
  const marks: ManuscriptPart[] = [];
  let separator = '';
  let recognized = 0;
  for (const match of body.matchAll(pattern)) {
    const title = match[2].trim();
    if (!title || (!marks.length && /^(正文|目录|正文卷)$/.test(title))) continue;
    separator ||= match[1];
    if (match[1] !== separator) return [];
    if (/^(?:[\p{L}\d·]{1,16}[ \t\u3000]+)?第[ \t]*[零〇一二三四五六七八九十百千万两\d]+[ \t]*[章节集回]/u.test(title))
      recognized++;
    const previous = marks.at(-1);
    if (previous) previous.end = match.index;
    marks.push({ start: previous ? match.index : 0, end: body.length, title });
  }
  return recognized >= 3 && recognized >= marks.length * 0.8 ? marks : [];
};

/**
 * 在本地解析粘贴或导入的原稿，输出连续无重叠的建议分集区间（不调用模型，不改写原文）。
 */
export const readManuscript = (body: string): ParsedManuscript => {
  const separated = separatedChapters(body);
  if (separated.length) return { body, parts: separated };
  const headings = [...body.matchAll(CHAPTER_HEADING)];
  // 章与卷并存时，卷名保留在原文中不单独成集；仅有卷时按卷切分。
  const chapters = headings.filter((match) => match[1] !== '卷');
  const marks = chapters.length > 0 ? chapters : headings;
  const parts: ManuscriptPart[] = marks.map((match, index) => ({
    start: index === 0 ? 0 : (match.index ?? 0),
    end: marks[index + 1]?.index ?? body.length,
    title: match[0].trim().replace(/^#+\s*/, ''),
  }));
  if (parts.length === 0 && body.trim()) {
    parts.push({ start: 0, end: body.length, title: '未命名' });
  }
  return { body, parts };
};

/**
 * 将解析后的建议分集转换为可勾选编辑的 BookPlanPart 列表。
 */
export const toBookPlanParts = (parsed: ParsedManuscript): BookPlanPart[] =>
  parsed.parts.map((part) => ({
    startOffset: part.start,
    endOffset: part.end,
    title: part.title || '未命名',
    excluded: false,
    episodeId: null,
  }));

/**
 * 将浏览器 textarea 的 LF 光标偏移还原为保留 CRLF 的原始字符串 UTF-16 偏移，并规避代理对（表情符号）中间切分。
 */
export const mapTextareaCursorToRawOffset = (segmentText: string, selectionStart: number): number => {
  let raw = 0;
  for (let i = 0; i < selectionStart && raw < segmentText.length; i++) {
    raw += segmentText.startsWith('\r\n', raw) ? 2 : 1;
  }
  // 严禁在 UTF-16 高低代理对（如常见 Emoji）中间切开
  if (raw > 0 && raw < segmentText.length) {
    const prevCode = segmentText.charCodeAt(raw - 1);
    const curCode = segmentText.charCodeAt(raw);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff && curCode >= 0xdc00 && curCode <= 0xdfff) {
      raw += 1;
    }
  }
  return raw;
};

/**
 * 按原始 UTF-16 偏移将指定分集一分为二（确保两段均含非空内容、不损坏代理对与 CRLF，拼回与原文完全一致）。
 */
export const splitBookPlanPart = (
  body: string,
  parts: readonly BookPlanPart[],
  index: number,
  absoluteSplitOffset: number
): BookPlanPart[] | null => {
  const current = parts[index];
  if (!current || current.episodeId) return null;

  let splitAt = absoluteSplitOffset;
  if (splitAt > current.startOffset && splitAt < current.endOffset) {
    const prevCode = body.charCodeAt(splitAt - 1);
    const curCode = body.charCodeAt(splitAt);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff && curCode >= 0xdc00 && curCode <= 0xdfff) {
      splitAt += 1;
    }
  }

  if (splitAt <= current.startOffset || splitAt >= current.endOffset) return null;
  const leftText = body.slice(current.startOffset, splitAt);
  const rightText = body.slice(splitAt, current.endOffset);
  if (!leftText.trim() || !rightText.trim()) return null;

  const rightFirstLine = rightText
    .trim()
    .split(/\r?\n/)[0]
    ?.trim()
    .replace(/^#+\s*/, '')
    .slice(0, 40);
  const nextTitle =
    rightFirstLine && /^第[\s零〇一二三四五六七八九十百千万两\d]+[章节集回卷]/u.test(rightFirstLine)
      ? rightFirstLine
      : `${current.title}（续）`;

  const leftPart: BookPlanPart = {
    ...current,
    endOffset: splitAt,
  };
  const rightPart: BookPlanPart = {
    startOffset: splitAt,
    endOffset: current.endOffset,
    title: nextTitle,
    excluded: current.excluded,
    episodeId: null,
  };

  return [...parts.slice(0, index), leftPart, rightPart, ...parts.slice(index + 1)];
};

/**
 * 合并当前分集与紧邻的下一分集（两者均未建集且连续时允许合并，原文字节无损）。
 */
export const mergeBookPlanParts = (parts: readonly BookPlanPart[], index: number): BookPlanPart[] | null => {
  const current = parts[index];
  const next = parts[index + 1];
  if (!current || !next || current.episodeId || next.episodeId) return null;
  if (current.endOffset !== next.startOffset) return null;

  const merged: BookPlanPart = {
    ...current,
    endOffset: next.endOffset,
  };
  return [...parts.slice(0, index), merged, ...parts.slice(index + 2)];
};

/**
 * 整本选角采样规则（S7.9 / B06）：仅从当前已勾选分集中取前 3 集，每集最多截取开头 4,000 字。
 */
export const collectBookRoleExcerpts = (body: string, parts: readonly BookPlanPart[]): string[] =>
  parts
    .filter((p) => !p.excluded)
    .slice(0, 3)
    .map((p) => body.slice(p.startOffset, Math.min(p.endOffset, p.startOffset + 4000)))
    .filter((text) => text.trim().length > 0);

/**
 * 去除建议集名中重复的“第 N 章/节/集/回/卷”前缀，去除后为空则保留原题。
 */
export const suggestedEpisodeTitle = (title: string): string =>
  title.replace(/^第[\s零〇一二三四五六七八九十百千万两\d]+[章节集回卷][\s·:：、—-]*/u, '').trim() || title;

/**
 * 明确的旁白或带演法的署名优先。其余原稿按正文署名行占比判断，避免零星冒号把小说切换成剧本。
 */
export const detectWorkDefaultMode = (body: string): WorkDefaultMode => {
  const sample = productionText(body.slice(0, 12000)).replace(CHAPTER_HEADING, '');
  let lines = 0;
  let signed = 0;
  for (const raw of sample.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || isStageNote(line)) continue;
    lines++;
    const match = matchScriptLine(line);
    if (!match) continue;
    if (match[1] === '旁白' || /^[（(]/u.test(line.slice(match[1].length).trimStart())) return 'script';
    signed++;
  }
  return lines > 0 && signed / lines >= 0.6 ? 'script' : 'adapt';
};

/**
 * 在作品名称未手工填写时，优先取导入文件名（去除扩展名），其次取文首 Markdown 标题或书名号标题。
 */
export const extractSuggestedWorkTitle = (body: string, fileName: string): string =>
  fileName.replace(/\.[^.]+$/, '').trim() || body.match(/^(?:#\s+|《)([^》\n]{1,36})(?:》|$)/mu)?.[1]?.trim() || '';
