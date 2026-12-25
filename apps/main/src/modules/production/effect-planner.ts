import type {
  EpisodeSoundCue,
  ProductionJobEffectItem,
  ProductionJobEffectsSummary,
  SpeechJob,
} from '@foleystage/shared';
import { WorkError } from '@/modules/works/shared';
import type { SpeechEffectRunner } from '@/types';

/**
 * 将导演台待生成的独立音效条目归一化为千问音效生成参数。
 */
export const buildEffectSpeechInput = (
  cue: Pick<EpisodeSoundCue, 'label' | 'playMode' | 'kind'>
): { kind: 'sfx'; prompt: string; seconds: number } => ({
  kind: 'sfx',
  prompt: [...cue.label.trim()].slice(0, 500).join('') || '自然短促音效',
  seconds: cue.playMode === 'loop' || cue.kind === 'ambience' ? 8 : 4,
});

const mapSpeechJobToEffectState = (job: SpeechJob): ProductionJobEffectItem['state'] => {
  if (job.state === 'sending') return 'sending';
  if (job.state === 'received') return 'received';
  if (job.state === 'ready') return 'ready';
  if (job.state === 'unknown') return 'unknown';
  if (job.state === 'failed') return 'failed';
  if (job.state === 'cancelled') return 'cancelled';
  return 'planned';
};

/**
 * 在主进程对本次制作范围内勾选了「随制作生成」的音效去重、核对已有回执并生成零计费计划。
 * 同一声音描述只申请一次；已收到回执的条目优先续传；unknown 或下载过期条目显式标出重发次数。
 */
export const planScopedEffects = async (
  speech: SpeechEffectRunner | undefined,
  cues: EpisodeSoundCue[]
): Promise<ProductionJobEffectsSummary> => {
  const autoCues = cues.filter((cue) => cue.decision === 'pending' && cue.autoGenerate && cue.kind !== 'bgm');
  if (!autoCues.length) {
    return {
      cueCount: 0,
      uniqueCount: 0,
      newRequestCount: 0,
      retryRequestCount: 0,
      reuseOrRecoverCount: 0,
      items: [],
    };
  }
  if (!speech) {
    throw new WorkError('音效生成服务未初始化，无法规划随制作生成的音效。');
  }

  const grouped = new Map<
    string,
    {
      cueIds: string[];
      label: string;
      input: { kind: 'sfx'; prompt: string; seconds: number };
      job: SpeechJob;
      retryJobId: string | null;
    }
  >();

  for (const cue of autoCues) {
    const input = buildEffectSpeechInput(cue);
    const promptKey = JSON.stringify(input);
    const existing = grouped.get(promptKey);
    if (existing) {
      existing.cueIds.push(cue.id);
      continue;
    }
    let { job } = await speech.plan(input);
    if (job.state === 'sending') {
      throw new WorkError('音效仍在生成，请稍后刷新后再试。');
    }
    const retryJobId =
      job.state === 'unknown' || (job.state === 'received' && job.reason === 'DOWNLOAD_EXPIRED') ? job.id : null;
    if (retryJobId) {
      job = (await speech.plan(input, { retryJobId })).job;
    }
    grouped.set(promptKey, {
      cueIds: [cue.id],
      label: cue.label,
      input,
      job,
      retryJobId,
    });
  }

  const items: ProductionJobEffectItem[] = [];
  let ordinal = 1;
  let newRequestCount = 0;
  let retryRequestCount = 0;
  let reuseOrRecoverCount = 0;

  for (const [promptKey, record] of grouped.entries()) {
    const state = mapSpeechJobToEffectState(record.job);
    if (state === 'planned') {
      newRequestCount += 1;
      if (record.retryJobId) retryRequestCount += 1;
    } else if (state === 'ready' || state === 'received') {
      reuseOrRecoverCount += 1;
    }
    items.push({
      ordinal: ordinal++,
      promptKey,
      cueIds: record.cueIds,
      label: record.label,
      prompt: record.input.prompt,
      seconds: record.input.seconds,
      generationJobId: record.job.id,
      retryJobId: record.retryJobId,
      libraryItemId: null,
      state,
      errorMessage: null,
    });
  }

  return {
    cueCount: autoCues.length,
    uniqueCount: items.length,
    newRequestCount,
    retryRequestCount,
    reuseOrRecoverCount,
    items,
  };
};
