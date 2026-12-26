import type { SpeechEngine } from '@foleystage/shared';
import { RECORDING_POLICIES } from '@/utils/modules/recording-policies';
import type { ArkAudioRequest, ArkVoiceFile } from '@/types';
import { NEXT } from '@/modules/voices/qwen';

import { ARK_MODEL, findArkPreset } from '@/modules/voices/ark-presets';
export { ARK_MODEL };

/** 区分可通过拆段解决的容量问题与授权、素材问题。 */
export class PromptLimitError extends Error {}

/** 内置音色使用目录 ID，自有音色必须有同账号且仍有效的专用 Files 回执。 */
export function buildArkRequest(
  text: string,
  speakers: (string | ArkVoiceFile)[] = [],
  accountScope?: string
): ArkAudioRequest {
  validateAudioPrompt(text, 'ark', speakers.length);
  const urls = speakers.map((s) => {
    if (typeof s === 'string') {
      if (!findArkPreset('ark:' + s)) throw new Error('火山预置音色引用无效。');
      return 'speaker://' + s;
    }
    if (
      !accountScope ||
      s.accountScope !== accountScope ||
      s.authorized !== true ||
      s.purpose !== 'voice' ||
      s.status !== 'active' ||
      !/^file-v-[a-zA-Z0-9_-]+$/.test(s.id) ||
      !(s.expire_at === -1 || (Number.isSafeInteger(s.expire_at) && s.expire_at * 1000 > Date.now()))
    )
      throw new Error('火山自有音色注册无效或授权已过期。');
    return 'file://' + s.id;
  });
  if (new Set(urls).size !== urls.length) throw new Error('火山预置音色引用无效。');
  return {
    model: ARK_MODEL,
    content: [
      { type: 'text', text },
      ...urls.map((url) => ({
        type: 'audio_url' as const,
        audio_url: { url },
        role: 'reference_audio' as const,
      })),
    ],
    output_format: 'wav',
    audio_config: { sample_rate: 48000 },
  };
}

/** 报价与最终发包共用校验，计入选角、演法、场景等全部文字。 */
export function validateAudioPrompt(text: string, engine: SpeechEngine, count: number): void {
  const { maxRefs, maxPromptChars } = RECORDING_POLICIES[engine];
  const name = engine === 'ark' ? '火山' : '千问';
  if (!text.trim() || text.length > maxPromptChars)
    throw new PromptLimitError(name + '声音脚本为空或超过 ' + maxPromptChars + ' 字，请调整分段。');
  if (count > maxRefs) throw new PromptLimitError(name + '一次最多引用 ' + maxRefs + ' 条音色，请确认拆段。');
  const slots = new Set<number>();
  for (const match of text.matchAll(/@(音频|voice)\s*(\d+)/giu)) {
    const slot = Number(match[2]);
    if ((engine === 'ark') !== (match[1] === '音频') || slot < 1 || slot > count || String(slot) !== match[2])
      throw new Error('声音脚本的引用编号与配音引擎不符。');
    slots.add(slot);
  }
  if (slots.size !== count) throw new Error('声音脚本未使用全部引用。');
}

/** 千问只发送已授权的音频，纯文本时省略 references。 */
export function buildQwenRequest(
  text: string,
  references: { audio_data: string }[] = [],
  seed?: number
): { model: string; input: Record<string, unknown> } {
  if (references.some((r) => !r.audio_data?.trim())) throw new Error('千问正文或参考音无效。');
  validateAudioPrompt(text, 'qwen', references.length);
  return {
    model: NEXT,
    input: {
      ...(seed === undefined ? {} : { seed }),
      text_prompt: text,
      ...(references.length ? { references: references.map(({ audio_data }) => ({ audio_data })) } : {}),
      format: 'wav',
      sample_rate: 48000,
      channels: 2,
    },
  };
}
