/** 长篇默认选开头和分散在书中的八处原文。注明省略，避免把相隔多章的内容当成连续情节。 */
export const sampleStorySource = (text: string): string => {
  if (text.length <= 30000) return text;
  const excerpts: string[] = [];
  for (let i = 0; i <= 8; i++) {
    const position = i ? 6000 + Math.floor(((text.length - 7200) * i) / 8) : 0;
    const block = text.slice(position, position + (i ? 1200 : 6000));
    const firstBreak = block.indexOf('\n');
    const lastBreak = block.lastIndexOf('\n');
    const start = i && firstBreak >= 0 && firstBreak < 200 ? firstBreak + 1 : 0;
    const end = i < 8 && lastBreak > block.length - 200 ? lastBreak : block.length;
    const excerpt = block
      .slice(start, end)
      .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '')
      .trim();
    if (excerpt) excerpts.push('【原稿选段 · 约 ' + Math.round((position / text.length) * 100) + '%】\n' + excerpt);
  }
  return excerpts.join('\n\n');
};

/** 仅在要求逐段整理时切分长文，换行回溯限于当前块的末尾。 */
export const splitStorySource = (text: string): string[] => {
  const chunks: string[] = [];
  for (let start = 0; start < text.length; ) {
    let end = Math.min(start + 30000, text.length);
    if (end < text.length) {
      const boundary = text.slice(end - 6000, end).lastIndexOf('\n');
      if (boundary >= 0) end += boundary + 1 - 6000;
      else if (/^[\uDC00-\uDFFF]$/.test(text[end]) || text.slice(end - 1, end + 1) === '\r\n') end--;
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
};
