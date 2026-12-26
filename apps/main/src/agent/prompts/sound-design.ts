import { z } from 'zod';
import type { DirectorSoundChange } from '@foleystage/shared';
import type { SoundCueOutput } from '@/types';

export const SOUND_DESIGN_VERSION = 'sound-design@2.0.0';

/** 人声、动作和环境共用一段表演，历史独立轨只保留读取和编辑能力。 */
export const SOUND_DESIGN_RULES =
  '只做随段声音指导。用可听见的动作写清空间、远近、声源、触发时机、进入和退出，音乐按需留白，不盖台词。电子提示、消息、来电、通话按原文区分，不能把消息改成来电。禁止独立音轨、素材匹配和音效任务。';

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
