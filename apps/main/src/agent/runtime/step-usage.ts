import type { Receipt } from '@/types';

/**
 * 仅保存数字与截断标志。输出 token 沿用原计费口径，推理项不重复相加。
 */
export const stepUsageJson = (
  receipt: Receipt | null,
  firstLineMs?: number | null,
  firstTextMs?: number | null
): string =>
  JSON.stringify({
    firstLineMs,
    firstTextMs,
    reasoningTokens: receipt?.reasoning ?? null,
    visibleChars: receipt?.visibleChars ?? null,
    outputLimit: receipt?.outputLimit ?? null,
  });
