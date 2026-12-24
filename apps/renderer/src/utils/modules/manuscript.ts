import type { ManuscriptPart, ParsedManuscript, WorkDefaultMode } from '@/types';

/**
 * 识别独立章节标题（支持中文数字、阿拉伯数字及 Markdown 标题），完整保留原字符串与换行位置。
 */
const CHAPTER_HEADING =
  /^[ \t\u3000]*(?:#{1,6}[ \t]+)?第[ \t]*[零〇一二三四五六七八九十百千万两\d]+[ \t]*([章节集回卷])(?:[ \t\u3000·:：、—-][^\r\n]*|(?<=章)[^。；\r\n]{1,36}。?)?[ \t]*\r?$/gmu;

const SCRIPT_DIALOGUE_LINE = /^(?:旁白|[^\n。！？：:]{1,14})[：:]\s*\S/mu;

/**
 * 在本地解析粘贴或导入的原稿，输出连续无重叠的建议分集区间（不调用模型，不改写原文）。
 */
export const readManuscript = (body: string): ParsedManuscript => {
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
 * 去除建议集名中重复的“第 N 章/节/集/回/卷”前缀，去除后为空则保留原题。
 */
export const suggestedEpisodeTitle = (title: string): string =>
  title.replace(/^第[\s零〇一二三四五六七八九十百千万两\d]+[章节集回卷][\s·:：、—-]*/u, '').trim() || title;

/**
 * 根据原稿格式建议默认制作方式：含明确“说话人：台词”署名时默认按剧本制作，否则默认有声剧改编。
 */
export const detectWorkDefaultMode = (body: string): WorkDefaultMode =>
  SCRIPT_DIALOGUE_LINE.test(body) ? 'script' : 'adapt';

/**
 * 在作品名称未手工填写时，优先取导入文件名（去除扩展名），其次取文首 Markdown 标题或书名号标题。
 */
export const extractSuggestedWorkTitle = (body: string, fileName: string): string =>
  fileName.replace(/\.[^.]+$/, '').trim() || body.match(/^(?:#\s+|《)([^》\n]{1,36})(?:》|$)/mu)?.[1]?.trim() || '';
