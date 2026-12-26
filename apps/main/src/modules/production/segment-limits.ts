import { randomUUID } from 'node:crypto';
import type { ProductionLine as Line, ProductionBoundary as Boundary, RecordingPolicy } from '@/types';
import { estimateRecordingLineMs, planBoundaries } from '@/utils/modules/recording-boundaries';
import { RECORDING_POLICIES } from '@/utils/modules/recording-policies';
export { planBoundaries } from '@/utils/modules/recording-boundaries';

export function fitSegments(
  segments: Boundary[],
  lines: Line[],
  voices: ReadonlyMap<string, string | null>,
  policy: RecordingPolicy = RECORDING_POLICIES.qwen
): Boundary[] {
  const positions = new Map(lines.map((line, i) => [line.id, i]));
  return segments.flatMap((seg) => {
    const start = positions.get(seg.firstLineId)!;
    const group = lines.slice(start, positions.get(seg.lastLineId)! + 1);
    const { cuts, totalMs, reason } = planBoundaries(group, voices, policy);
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
        carryIn: i ? '承接上段的情绪、节奏和环境底声，保持同一场景。' : seg.carryIn,
        sceneSound: i ? null : seg.sceneSound,
        lockedBefore: i ? false : seg.lockedBefore,
        estimatedMs: part.reduce((sum, l) => sum + estimateRecordingLineMs(l), 0),
      };
    });
  });
}
