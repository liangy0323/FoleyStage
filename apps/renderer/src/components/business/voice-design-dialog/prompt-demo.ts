import type { VoicePromptInput } from '@/types';
import { formatVoiceAgeGroup, formatVoiceGender, VOICE_DESIGN_PROMPT_MAX_CHARS } from '@/utils';

const sentence = (text: string): string => (/[。！？…!?]$/u.test(text) ? text : `${text}。`);

/**
 * 离线演示整理草稿：按已知性别、年龄与戏份整理声音描述，不联网也不猜测题材
 */
export const previewVoicePrompt = ({ description, gender, ageGroup, roleType }: VoicePromptInput): string => {
  const identity = formatVoiceAgeGroup(ageGroup) + (gender === 'neutral' ? '中性声线' : formatVoiceGender(gender));
  const original = description.trim();
  const tone =
    roleType === 'narrator'
      ? '像在给身边一个人讲故事，声音清晰、有呼吸感。叙述长句时顺着意思换气，转折处稍作停顿，句尾自然收住。'
      : '像在和熟悉的人面对面说话，咬字松弛而清楚。重音落在最想让对方听见的词上，短句接得轻快，长句留出换气。';
  const base = original ? sentence(original) : '';
  const draft = [base.startsWith(identity) ? '' : `${identity}。`, base, base.includes(tone) ? '' : tone].join('');
  return [...draft].length > VOICE_DESIGN_PROMPT_MAX_CHARS ? original : draft;
};

/**
 * 离线演示多轮调整：将作者本轮补充的声音要求合入当前草稿
 */
export const reviseVoicePrompt = (draft: string, request: string): string => {
  const detail = request.trim();
  if (!detail) return draft;
  return (draft.trim() ? sentence(draft.trim()) : '') + sentence(detail);
};
