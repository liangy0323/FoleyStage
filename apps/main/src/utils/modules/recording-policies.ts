import { SPEECH_REFERENCE_LIMITS, type SpeechEngine } from '@foleystage/shared';
import type { RecordingPolicy } from '@/types';

/** 保留两家原有的切点权重和请求版本，单家变更不得使另一家的录音失效。 */
export const RECORDING_POLICIES: Readonly<Record<SpeechEngine, RecordingPolicy>> = Object.freeze({
  qwen: Object.freeze({
    adapterVersion: 3,
    maxRefs: SPEECH_REFERENCE_LIMITS.qwen,
    maxEstimatedMs: 120_000,
    maxPromptChars: 10_000,
    replyPenalty: 2000,
    sentenceBonus: 80,
  }),
  ark: Object.freeze({
    adapterVersion: 3,
    maxRefs: SPEECH_REFERENCE_LIMITS.ark,
    maxEstimatedMs: 120_000,
    maxPromptChars: 10_000,
    replyPenalty: 2000,
    sentenceBonus: 80,
  }),
});
