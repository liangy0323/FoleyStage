import type { PreviousTailItem } from '@/types';

/**
 * 按语义边界（优先段落/换行/中文句末标点）安全截断文本，绝不截断 UTF-16 代理对。
 */
export const trimTextAtSemanticBoundary = (text: string, maxChars: number): string => {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const paragraph = text.lastIndexOf('\n\n', end - 1);
  const lineBreak = text.lastIndexOf('\n', end - 1);
  if (paragraph >= Math.floor(maxChars * 0.6)) {
    end = paragraph;
  } else if (lineBreak >= Math.floor(maxChars * 0.6)) {
    end = lineBreak;
  } else {
    const windowText = text.slice(0, end);
    const stop = [...windowText.matchAll(/[。！？!?；][”」』]?/gu)].at(-1);
    if (stop && stop.index !== undefined && stop.index >= Math.floor(maxChars * 0.55)) {
      end = stop.index + stop[0].length;
    }
  }
  const prev = text.charCodeAt(end - 1);
  if (prev >= 0xd800 && prev <= 0xdbff && end > 1) {
    end -= 1;
  }
  return text.slice(0, end).trimEnd();
};

/**
 * 提取上一分块末尾最多 maxLines 句，用于保持跨块对话接话与节奏连续。
 */
export const buildPreviousTail = (
  lines: ReadonlyArray<{
    speakerType: 'narrator' | 'character';
    speakerName?: string | null;
    unresolvedName?: string | null;
    body: string;
    direction?: string | null;
  }>,
  maxLines = 4
): PreviousTailItem[] =>
  lines.slice(-maxLines).map((line) => ({
    speaker: line.speakerType === 'narrator' ? '旁白' : (line.speakerName ?? line.unresolvedName ?? '未知'),
    body: line.body,
    direction: line.direction ?? null,
  }));

/**
 * 在预算收紧时围绕用户选中台词保留前后上下文窗口，优先保护目标选区。
 */
export const focusLinesAroundSelection = <T extends { id: string }>(
  lines: readonly T[],
  selectedLineIds: readonly string[],
  radius = 2
): T[] => {
  if (!selectedLineIds.length) return [...lines];
  const selected = new Set(selectedLineIds);
  return lines.filter((_, idx) =>
    lines.slice(Math.max(idx - radius, 0), idx + radius + 1).some((other) => selected.has(other.id))
  );
};
