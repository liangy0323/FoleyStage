import { SPEECH_REFERENCE_LIMITS } from '@foleystage/shared';
import { randomUUID } from 'node:crypto';
import type { ProductionLine as Line, ProductionBoundary as Boundary } from '@/types';

export const MAX_NEXT_REFS = SPEECH_REFERENCE_LIMITS.qwen;
export const MAX_SEGMENT_ESTIMATED_MS = 120_000;
const duration = (line: Line): number => Math.max(1200, line.body.trim().length * 240 + (line.gapAfterMs ?? 0));

/** Minimize request count first. Among equivalent plans prefer pauses and avoid breaking replies. */
export function planBoundaries(
  lines: Line[],
  voices: ReadonlyMap<string, string | null>,
  maxRefs: number = MAX_NEXT_REFS
): { totalMs: number; cuts: number[]; reason: string } {
  const ids = lines.map((l) => l.characterId && voices.get(l.characterId));
  const voiceCount = new Set(ids.filter(Boolean)).size;
  const ms = lines.map(duration);
  const totalMs = ms.reduce((sum, n) => sum + n, 0);
  const reason =
    voiceCount > maxRefs
      ? `涉及 ${voiceCount} 种音色，单次最多 ${maxRefs} 种`
      : totalMs > MAX_SEGMENT_ESTIMATED_MS
        ? '预计超过单次 120 秒'
        : '';
  const cuts: number[] = [];
  const oversized = ms.findIndex((n) => n > MAX_SEGMENT_ESTIMATED_MS);
  if (oversized >= 0)
    return { totalMs, cuts, reason: `第 ${lines[oversized].position} 句单句超过 120 秒，请先拆短该句原稿并重新准备` };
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
      if (refs.size > maxRefs || elapsed > MAX_SEGMENT_ESTIMATED_MS) break;
      const line = lines[end],
        next = lines[end + 1];
      const score =
        best[start].score +
        (next
          ? Math.min(1500, line.gapAfterMs ?? 0) -
            crossing[end] * 2000 +
            (/[。！？…]$/u.test(line.body.trim()) ? 80 : 0)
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

export function fitSegments(
  segments: Boundary[],
  lines: Line[],
  voices: ReadonlyMap<string, string | null>,
  maxRefs: number = MAX_NEXT_REFS
): Boundary[] {
  const positions = new Map(lines.map((line, i) => [line.id, i]));
  return segments.flatMap((seg) => {
    const start = positions.get(seg.firstLineId)!;
    const group = lines.slice(start, positions.get(seg.lastLineId)! + 1);
    const { cuts, totalMs, reason } = planBoundaries(group, voices, maxRefs);
    if (!cuts.length) return [{ ...seg, estimatedMs: totalMs }];
    const offsets = [0, ...cuts.map((p) => p - group[0].position), group.length];
    return offsets.slice(0, -1).map((offset, i) => {
      const part = group.slice(offset, offsets[i + 1]);
      return {
        ...seg,
        id: i ? randomUUID() : seg.id,
        firstLineId: part[0].id,
        lastLineId: part.at(-1)!.id,
        reason: `${reason}，按停顿与接话拆分。${seg.reason}`,
        carryIn: i ? `承接上句的情绪与节奏，延续同一场景。${seg.carryIn ?? ''}` : seg.carryIn,
        lockedBefore: i ? false : seg.lockedBefore,
        estimatedMs: part.reduce((sum, l) => sum + duration(l), 0),
      };
    });
  });
}
