import type { ProductionLine as Line, RecordingPolicy } from '@/types';
import { RECORDING_POLICIES } from './recording-policies';

export const estimateRecordingLineMs = (line: Pick<Line, 'body' | 'gapAfterMs'>): number =>
  Math.max(1200, line.body.trim().length * 240 + (line.gapAfterMs ?? 0));

/** Minimize request count first. Among equivalent plans prefer pauses and avoid breaking replies. */
export function planBoundaries(
  lines: Line[],
  voices: ReadonlyMap<string, string | null>,
  policy: RecordingPolicy = RECORDING_POLICIES.qwen
): { totalMs: number; cuts: number[]; reason: string } {
  const { maxRefs, maxEstimatedMs, replyPenalty, sentenceBonus } = policy;
  // 未选声时每个独立角色先占一个位置。已选声按实际引用去重。
  const ids = lines.map(({ characterId }) => characterId && (voices.get(characterId) || 'unbound:' + characterId));
  const voiceCount = new Set(ids.filter(Boolean)).size;
  const ms = lines.map(estimateRecordingLineMs);
  const totalMs = ms.reduce((sum, n) => sum + n, 0);
  const reason =
    voiceCount > maxRefs
      ? `涉及 ${voiceCount} 种音色，单次最多 ${maxRefs} 种`
      : totalMs > maxEstimatedMs
        ? `预计超过单次 ${maxEstimatedMs / 1000} 秒`
        : '';
  const cuts: number[] = [];
  const oversized = ms.findIndex((n) => n > maxEstimatedMs);
  if (oversized >= 0)
    return {
      totalMs,
      cuts,
      reason: `第 ${lines[oversized].position} 句单句超过 ${maxEstimatedMs / 1000} 秒，请先拆短该句原稿并重新准备`,
    };
  if (!reason) return { totalMs, cuts, reason };
  const n = lines.length;
  // 同段对话可能隔着动作或旁白接话，跨越的每个切点都要计入代价。
  const positions = new Map(lines.map((line, index) => [line.id, index]));
  const crossing = new Int32Array(n + 1);
  for (const [index, line] of lines.entries())
    for (const trigger of line.triggers) {
      const from = trigger.targetLineId ? positions.get(trigger.targetLineId) : undefined;
      if (from === undefined || from >= index) continue;
      crossing[from]++;
      crossing[index]--;
    }
  for (let i = 1; i < n; i++) crossing[i] += crossing[i - 1];
  const best = Array.from({ length: n + 1 }, () => ({ count: Infinity, score: -Infinity, prev: -1 }));
  best[0] = { count: 0, score: 0, prev: -1 };
  for (let start = 0; start < n; start++) {
    const refs = new Set<string>();
    let elapsed = 0;
    for (let end = start; end < n; end++) {
      const voice = ids[end];
      if (voice) refs.add(voice);
      elapsed += ms[end];
      if (refs.size > maxRefs || elapsed > maxEstimatedMs) break;
      const line = lines[end],
        next = lines[end + 1];
      const score =
        best[start].score +
        (next
          ? Math.min(1500, line.gapAfterMs ?? 0) -
            crossing[end] * replyPenalty +
            (/[。！？…]$/u.test(line.body.trim()) ? sentenceBonus : 0)
          : 0);
      const count = best[start].count + 1;
      const old = best[end + 1];
      if (count < old.count || (count === old.count && score > old.score))
        best[end + 1] = { count, score, prev: start };
    }
  }
  for (let i = best[n].prev; i > 0; i = best[i].prev) cuts.unshift(lines[i].position);
  return { totalMs, cuts, reason };
}
