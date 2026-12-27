/** 逐个读取完整字符串和分隔符。只补相邻值之间的逗号，不拼接断句、补引号或闭合容器。 */
const normalizePlanSeparators = (source: string): string => {
  const tokens = /\s+|"(?:[^"\\]|\\.)*"|[，,：:{}[\]]|[^\s"，,：:{}[\]]+/uy;
  const parts: string[] = [];
  for (let offset = 0; offset < source.length; ) {
    tokens.lastIndex = offset;
    const match = tokens.exec(source);
    if (!match) return source;
    offset = tokens.lastIndex;
    const raw = match[0];
    if (/^\s/u.test(raw)) continue;
    const token = raw.startsWith('"')
      ? raw.replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')
      : raw === '，'
        ? ','
        : raw === '：'
          ? ':'
          : raw;
    const previous = parts.at(-1);
    if (previous === ',' && (token === ']' || token === '}') && !['[', '{', ','].includes(parts.at(-2) ?? '')) {
      parts.pop();
    } else if (previous && !['[', '{', ',', ':'].includes(previous) && ![']', '}', ',', ':'].includes(token)) {
      if (!/["}\]]$/u.test(previous) && !/^["{[]/u.test(token)) return source;
      parts.push(',');
    }
    parts.push(token);
  }
  return parts.join('');
};

/** JSON.parse 默认只保留最后一个同名字段。导演稿禁止在这一步悄悄丢掉前面的台词或演法。 */
const rejectDuplicateFields = (source: string): void => {
  const objects: Set<string>[] = [];
  for (const match of source.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/gu)) {
    const token = match[0];
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (token.endsWith(':')) {
      const keys = objects.at(-1);
      const key: string = JSON.parse(token.slice(0, -1));
      if (keys?.has(key)) throw new SyntaxError('Duplicate field in JSON at position ' + match.index);
      keys?.add(key);
    }
  }
};

/** 从模型输出中提取最外层 JSON 对象，兼容 Markdown 代码块包裹。 */
export const extractJsonObject = (rawText: string, allowPlanFormatting = false, onRepair?: () => void): unknown => {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error('模型未返回有效的结构化 JSON 内容。');
  }
  let source = candidate.slice(start, end + 1);
  let result: unknown;
  try {
    result = JSON.parse(source);
  } catch (error) {
    if (!allowPlanFormatting || !(error instanceof SyntaxError)) throw error;
    // 只处理导演稿的无歧义排版差异。原句、角色名与演法中的标点保持原样。
    const cleaned = normalizePlanSeparators(source);
    if (cleaned === source) throw error;
    source = cleaned;
    result = JSON.parse(source);
    onRepair?.();
  }
  if (allowPlanFormatting) rejectDuplicateFields(source);
  return result;
};
