import type { EpisodeStudioDetail } from '@foleystage/shared';
import type { VocalRole } from '@/types';
import { RECORDING_POLICIES } from '@/utils/modules/recording-policies';
import { buildArkRequest, buildQwenRequest, validateAudioPrompt } from './audio-request';

/** 分别保留已录制版本的措辞与标记。一次只使用作品选定的适配器。 */
export const sceneAdapters = {
  qwen: {
    policy: RECORDING_POLICIES.qwen,
    // 首次出声决定参考音顺序，多个角色共用同一参考音时只占一个位置。
    roles(
      ids: readonly string[],
      characters: ReadonlyMap<string, { name: string; voiceId: string | null }>
    ): VocalRole[] {
      const slots = new Map<string, number>();
      return [...new Set(ids)].map((characterId) => {
        const role = characters.get(characterId);
        if (!role?.voiceId) throw new Error('尚未确认角色或音色。');
        const slot = slots.get(role.voiceId) ?? slots.size + 1;
        slots.set(role.voiceId, slot);
        return { characterId, characterName: role.name, voiceId: role.voiceId, slot };
      });
    },
    cast: (roles: readonly { name: string; slot: number }[]): string =>
      roles.map(({ name, slot }) => name + '固定使用 @voice' + slot + ' 的音色').join('，') +
      '。所有发声者保持各自的音色，按下文演绎。',
    speech: (name: string, slot: number | undefined, direction: string, body: string): string =>
      (slot === undefined ? name : name + '（@voice' + slot + '）') + direction + '：“' + body + '”',
    validate: (text: string, count: number): void => validateAudioPrompt(text, 'qwen', count),
    buildRequest: buildQwenRequest,
  },
  ark: {
    policy: RECORDING_POLICIES.ark,
    // 火山按作品选角表顺序引用，不能随对白先后重排。
    castOrder(
      ids: readonly string[],
      characters: EpisodeStudioDetail['work']['characters']
    ): EpisodeStudioDetail['work']['characters'] {
      const active = new Set(ids);
      return characters.filter((role) => active.has(role.id));
    },
    cast: (roles: readonly { name: string; slot: number }[]): string =>
      roles.map(({ name, slot }) => name + '固定使用 @音频' + slot + ' 的音色').join('，') +
      '。所有发声者保持各自的音色，按下文演绎。',
    speech: (name: string, slot: number | undefined, direction: string, body: string): string =>
      (slot === undefined ? name : name + '（@音频' + slot + '）') + direction + '：“' + body + '”',
    buildRequest: buildArkRequest,
  },
} as const;
