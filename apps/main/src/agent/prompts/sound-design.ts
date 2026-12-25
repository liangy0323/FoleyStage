import { z } from 'zod';
import type { DirectorSoundChange } from '@foleystage/shared';
import type { SoundCueOutput } from '@/types';

export const SOUND_DESIGN_VERSION = 'sound-design@1.0.0';

/**
 * 声音安排核心提示词规则（区分随段场景声与独立音效/环境声/配乐）。
 */
export const SOUND_DESIGN_RULES =
  '区分随段合成的场景声音（segment.sceneSound）与独立音效/环境声/配乐（soundCues）。只在同一声音安排一次，缺依据保留安静，不默认铺满配乐。如提供的本地素材库中存在准确匹配才填 libraryItemId，否则留 null（待匹配），绝不张冠李戴。';

export const soundCueOutputSchema = z.object({
  id: z.string().trim().min(1).max(64),
  kind: z.enum(['sfx', 'ambience', 'bgm']),
  label: z.string().trim().min(1).max(200),
  libraryItemId: z.string().trim().max(160).nullable().optional().default(null),
  startLineId: z.string().trim().min(1).max(64),
  endLineId: z.string().trim().max(64).nullable().optional().default(null),
  anchorKind: z.enum(['start', 'middle', 'end']).optional().default('start'),
  anchorRatio: z.number().min(0).max(1).nullable().optional().default(null),
  offsetMs: z.number().int().min(-5000).max(10000).optional().default(0),
  waitBeforeLineId: z.string().trim().max(64).nullable().optional().default(null),
  playMode: z.enum(['once', 'loop']).optional().default('once'),
  gainDb: z.number().min(-40).max(12).optional().default(0),
  fadeInMs: z.number().int().min(0).max(10000).optional().default(0),
  fadeOutMs: z.number().int().min(0).max(10000).optional().default(0),
});

export const directorSoundChangeSchema: z.ZodType<DirectorSoundChange> = z.strictObject({
  cueId: z.string().trim().min(1).max(160),
  remove: z.boolean().optional(),
  gainDb: z.number().min(-40).max(12).optional(),
  offsetMs: z.number().int().min(-5000).max(10000).optional(),
  fadeInMs: z.number().int().min(0).max(10000).optional(),
  fadeOutMs: z.number().int().min(0).max(10000).optional(),
});

/**
 * 校验独立声音安排的起止锚点与本地素材库引用是否有效（不凭空伪造不存在的素材 ID）。
 */
export const validateSoundCuesAgainstLines = (
  cues: ReadonlyArray<SoundCueOutput>,
  validLineIds: ReadonlySet<string>,
  validLibraryIds?: ReadonlySet<string>
): { valid: SoundCueOutput[]; droppedCueIds: string[]; unmatchedLibraryIds: string[] } => {
  const valid: SoundCueOutput[] = [];
  const droppedCueIds: string[] = [];
  const unmatchedLibraryIds: string[] = [];
  for (const cue of cues) {
    if (!validLineIds.has(cue.startLineId)) {
      droppedCueIds.push(cue.id);
      continue;
    }
    const endLineId = cue.endLineId && validLineIds.has(cue.endLineId) ? cue.endLineId : null;
    const waitBeforeLineId =
      cue.waitBeforeLineId && validLineIds.has(cue.waitBeforeLineId) ? cue.waitBeforeLineId : null;
    let libraryItemId = cue.libraryItemId;
    if (libraryItemId && validLibraryIds && !validLibraryIds.has(libraryItemId)) {
      unmatchedLibraryIds.push(libraryItemId);
      libraryItemId = null;
    }
    valid.push({ ...cue, endLineId, waitBeforeLineId, libraryItemId });
  }
  return { valid, droppedCueIds, unmatchedLibraryIds };
};

export const soundDesignRegressionSample = {
  description: '验证合法独立音效锚点放行、无效 libraryItemId 置空回退待匹配、越界行号丢弃',
  sampleCue: {
    id: 'cue-1',
    kind: 'sfx' as const,
    label: '老式木门轻敲两下',
    libraryItemId: null,
    startLineId: 'L01',
    endLineId: null,
    anchorKind: 'end' as const,
    anchorRatio: null,
    offsetMs: 0,
    waitBeforeLineId: null,
    playMode: 'once' as const,
    gainDb: -4,
    fadeInMs: 0,
    fadeOutMs: 0,
  },
};
