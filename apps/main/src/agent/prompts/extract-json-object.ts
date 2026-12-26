/**
 * 从模型输出中提取最外层 JSON 对象，兼容 Markdown 代码块包裹。
 */
export const extractJsonObject = (rawText: string, allowPlanFormatting = false): unknown => {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error('模型未返回有效的结构化 JSON 内容。');
  }
  const source = candidate.slice(start, end + 1);
  try {
    return JSON.parse(source);
  } catch (error) {
    if (!allowPlanFormatting || !(error instanceof SyntaxError)) throw error;
    // 只处理导演稿的无歧义排版差异。原句、角色名与演法中的标点保持原样。
    const cleaned = source.replace(
      /"(?:[^"\\]|\\.)*"|([,，])(?=\s*[}\]])|[，：]|[}\]](?=\s*[{[])/gu,
      (part, trailingComma) => {
        if (part.startsWith('"')) return part.replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
        if (trailingComma) return '';
        if (part === '，') return ',';
        if (part === '：') return ':';
        return part + ',';
      }
    );
    if (cleaned === source) throw error;
    return JSON.parse(cleaned);
  }
};
