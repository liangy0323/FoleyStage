import type { SpeechVoiceAge, SpeechVoiceGender, VoicePromptConflict } from './types/modules/speech';

const MAX_VOICE_PROMPT_CHARS = 500;

const MALE_VOICE_RE = /(?:男声|男性|男音|少年音|公子音|大叔音?|正太|老爷子|老汉|公公|少男|汉子|男低音|男中音|男高音)/;
const FEMALE_VOICE_RE =
  /(?:女声|女性|女音|少女音?|御姐音?|萝莉音?|女王音|女童|大妈|老太|婆婆|阿姨|熟女|女低音|女中音|女高音|少女声)/;
const NEUTRAL_VOICE_RE = /(?:中性声?|中性音|雌雄莫辨|无明显性别)/;

const AGE_PRESENT_RE: Record<SpeechVoiceAge, RegExp> = {
  youth: /(?:少年|少女|少儿|童声|十几岁|十来岁|青涩)/,
  young: /(?:青年|年轻|二十(?:多|几|出头|来)?岁|2[0-9]岁)/,
  middle: /(?:中年|三十(?:多|几|出头|来)?岁|四十(?:多|几|出头|来)?岁|[34][0-9]岁|熟男|熟女|大叔|阿姨)/,
  elder:
    /(?:老年|老者|苍老|老态|五十(?:多|几|来)?岁|六十(?:多|几|来)?岁|七十(?:多|几|来)?岁|八十(?:多|几|来)?岁|[5-8][0-9]岁|老船头|老爷子|老太|婆婆)/,
};

const AGE_CONFLICT_RE: Record<SpeechVoiceAge, { re: RegExp; hint: string }> = {
  youth: {
    re: /(?:中年|老年|苍老|老态|老迈|老爷子|老太|婆婆|大叔|大爷|大妈|五十(?:多|几)?岁|六十(?:多|几)?岁|七十(?:多|几)?岁|八十(?:多|几)?岁|[5-8][0-9]岁)/,
    hint: '中年/老年声线',
  },
  young: {
    re: /(?:童声|幼童|儿童|老年|苍老|老态|垂暮|老迈|老爷子|老太|婆婆|七十(?:多|几)?岁|八十(?:多|几)?岁|[78][0-9]岁)/,
    hint: '童声或老年声线',
  },
  middle: {
    re: /(?:童声|幼童|儿童|稚嫩|萝莉|正太|少年音|少女音|七十(?:多|几)?岁|八十(?:多|几)?岁|[78][0-9]岁|垂暮)/,
    hint: '童声/少年或高龄老年声线',
  },
  elder: {
    re: /(?:童声|幼童|儿童|稚嫩|萝莉|正太|少年音?|少女音?|青年男声|青年女声|十几岁|二十(?:多|几|出头)?岁|1[0-9]岁|2[0-5]岁)/,
    hint: '少年/青年声线',
  },
};

const GENDER_LABEL: Record<SpeechVoiceGender, string> = {
  male: '男声',
  female: '女声',
  neutral: '中性声线',
};

const AGE_LABEL: Record<SpeechVoiceAge, string> = {
  youth: '少年',
  young: '青年',
  middle: '中年',
  elder: '老年',
};

/**
 * 检测用户下拉选择的声线性别、听感年龄与声音描述正文是否存在明确矛盾。
 */
export const detectVoicePromptConflict = (
  gender: SpeechVoiceGender | null | undefined,
  age: SpeechVoiceAge | null | undefined,
  rawPrompt: string
): VoicePromptConflict => {
  const prompt = rawPrompt.trim();
  if (!prompt) return { hasConflict: false, kind: null, message: null };

  if (gender === 'male' && FEMALE_VOICE_RE.test(prompt) && !MALE_VOICE_RE.test(prompt)) {
    return {
      hasConflict: true,
      kind: 'gender',
      message: '当前声线性别选择了「男声」，但声音描述中写到了女性声线。请统一调整声线性别或修改声音描述。',
    };
  }
  if (gender === 'female' && MALE_VOICE_RE.test(prompt) && !FEMALE_VOICE_RE.test(prompt)) {
    return {
      hasConflict: true,
      kind: 'gender',
      message: '当前声线性别选择了「女声」，但声音描述中写到了男性声线。请统一调整声线性别或修改声音描述。',
    };
  }

  if (age) {
    const conflict = AGE_CONFLICT_RE[age];
    if (conflict.re.test(prompt) && !AGE_PRESENT_RE[age].test(prompt)) {
      return {
        hasConflict: true,
        kind: 'age',
        message: `当前年龄段选择了「${AGE_LABEL[age]}」，但声音描述中写到了${conflict.hint}。请统一调整年龄段或修改声音描述。`,
      };
    }
  }

  return { hasConflict: false, kind: null, message: null };
};

/**
 * 将用户选择的声线性别与听感年龄自然融入发往百炼 voice-enrollment 的 voice_prompt。
 * 严格遵守 500 字上限，不向百炼发明不存在的请求字段；未传性别和年龄时保持原文不变。
 */
export const compileVoiceDesignPrompt = (params: {
  gender?: SpeechVoiceGender | null;
  age?: SpeechVoiceAge | null;
  prompt: string;
}): string => {
  const prompt = params.prompt.trim();
  const { gender, age } = params;
  if (!gender && !age) return prompt;

  const hasGender =
    !gender ||
    (gender === 'male'
      ? MALE_VOICE_RE.test(prompt)
      : gender === 'female'
        ? FEMALE_VOICE_RE.test(prompt)
        : NEUTRAL_VOICE_RE.test(prompt));
  const hasAge = !age || AGE_PRESENT_RE[age].test(prompt);

  if (hasGender && hasAge) return prompt;

  let prefix = '';
  if (!hasAge && !hasGender && age && gender) {
    if (age === 'youth' && gender === 'female') prefix = '少女女声';
    else if (age === 'youth' && gender === 'male') prefix = '少年男声';
    else prefix = `${AGE_LABEL[age]}${GENDER_LABEL[gender]}`;
  } else if (!hasAge && age) {
    prefix = age === 'youth' && gender === 'female' ? '少女' : AGE_LABEL[age];
  } else if (!hasGender && gender) {
    prefix = GENDER_LABEL[gender];
  }

  if (!prefix) return prompt;
  const lead = `${prefix}，`;
  const leadChars = [...lead];
  const promptChars = [...prompt];
  if (leadChars.length + promptChars.length <= MAX_VOICE_PROMPT_CHARS) {
    return `${lead}${prompt}`;
  }
  return `${lead}${promptChars.slice(0, Math.max(1, MAX_VOICE_PROMPT_CHARS - leadChars.length)).join('')}`;
};
