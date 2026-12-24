import type { CharacterAgeGroup, CharacterGender, SelectOption, VoiceActorOption, VoiceBindingRef } from '@/types';

/**
 * 音色克隆参考干声最小时长（秒）
 */
export const VOICE_CLONE_MIN_DURATION_SEC = 5;

/**
 * 音色克隆参考干声最大时长（秒）
 */
export const VOICE_CLONE_MAX_DURATION_SEC = 60;

/**
 * 音色克隆参考干声最大文件体积（10 MB）
 */
export const VOICE_CLONE_MAX_SIZE_BYTES = 10 * 1024 * 1024;

/**
 * 文生音色声音描述最大字数
 */
export const VOICE_DESIGN_PROMPT_MAX_CHARS = 500;

/**
 * 文生音色试镜台词最小字数
 */
export const VOICE_DESIGN_PREVIEW_MIN_CHARS = 15;

/**
 * 音色试镜台词最大字数
 */
export const VOICE_CLONE_PREVIEW_MAX_CHARS = 200;

/**
 * 音色克隆参考干声允许的文件后缀
 */
export const VOICE_CLONE_ALLOWED_EXTS = ['wav', 'mp3', 'm4a'] as const;

const GENDER_LABELS: Record<CharacterGender, string> = {
  male: '男声',
  female: '女声',
  neutral: '中性',
};

const AGE_GROUP_LABELS: Record<CharacterAgeGroup, string> = {
  youth: '少年',
  young: '青年',
  middle: '中年',
  elder: '老年',
};

/**
 * 提取文件名后缀（小写），缺失时返回空字符串
 */
export const getAudioExtension = (fileName: string): string => {
  const clean = fileName.trim().toLowerCase();
  const dot = clean.lastIndexOf('.');
  return dot >= 0 ? clean.slice(dot + 1) : '';
};

/**
 * 在解码前检查文件后缀和大小
 */
export const validateCloneFile = (input: { name: string; sizeBytes: number }): string | null => {
  const ext = getAudioExtension(input.name);
  if (!VOICE_CLONE_ALLOWED_EXTS.includes(ext as (typeof VOICE_CLONE_ALLOWED_EXTS)[number])) {
    return '仅支持 WAV、MP3 或 M4A 格式的音频文件';
  }
  if (input.sizeBytes <= 0) {
    return '音频文件为空，请重新选择';
  }
  if (input.sizeBytes > VOICE_CLONE_MAX_SIZE_BYTES) {
    return '参考音频超过 10 MB 上限，请先裁剪或转为高码率 MP3 / M4A';
  }
  return null;
};

export const validateCloneAudioMeta = (input: {
  name: string;
  sizeBytes: number;
  durationSec: number;
}): string | null => {
  const error = validateCloneFile(input);
  if (error) return error;
  if (!Number.isFinite(input.durationSec) || input.durationSec <= 0) {
    return '无法读取音频时长，请选择其他文件';
  }
  if (input.durationSec < VOICE_CLONE_MIN_DURATION_SEC) {
    return '参考音频不足 5 秒，请上传 5 至 60 秒的清晰人声';
  }
  if (input.durationSec > VOICE_CLONE_MAX_DURATION_SEC) {
    return '参考音频超过 60 秒上限，请截取 20 至 60 秒清晰纯人声片段';
  }
  return null;
};

/**
 * 将音频时长（秒）格式化为 mm:ss
 */
export const formatAudioDuration = (seconds: number): string => {
  const safe = Math.max(0, Math.round(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
};

/**
 * 将字节数格式化为易读的 KB / MB 文本
 */
export const formatFileSize = (bytes: number): string => {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

/**
 * 将声线性别枚举转为界面显示文案
 */
export const formatVoiceGender = (gender: CharacterGender): string => GENDER_LABELS[gender];

/**
 * 将声线年龄段枚举转为界面显示文案
 */
export const formatVoiceAgeGroup = (ageGroup?: CharacterAgeGroup): string =>
  ageGroup ? AGE_GROUP_LABELS[ageGroup] : '';

/**
 * 声线性别标准下拉选项
 */
export const voiceGenderOptions: readonly SelectOption[] = (Object.keys(GENDER_LABELS) as CharacterGender[]).map(
  (value) => ({
    value,
    label: GENDER_LABELS[value],
  })
);

/**
 * 声线年龄段标准下拉选项
 */
export const voiceAgeOptions: readonly SelectOption[] = (Object.keys(AGE_GROUP_LABELS) as CharacterAgeGroup[]).map(
  (value) => ({
    value,
    label: AGE_GROUP_LABELS[value],
  })
);

/**
 * 检索完整音色档案原文（名称、风格、完整描述、试镜台词、音色 ID、关联作品/角色与源文件）
 */
export const matchesVoice = (
  voice: VoiceActorOption,
  query: string,
  bindings: readonly VoiceBindingRef[] = []
): boolean => {
  const key = query.trim().toLowerCase();
  if (!key) return true;
  const searchable: (string | undefined)[] = [
    voice.label,
    voice.provider,
    voice.style,
    voice.designMeta?.prompt,
    voice.designMeta?.linkedCharacterName,
    voice.designMeta?.linkedNovelTitle,
    voice.cloneMeta?.sourceAudioName,
    voice.remoteVoiceId,
    voice.designMeta?.remoteVoiceId,
    voice.cloneMeta?.remoteVoiceId,
    voice.designMeta?.previewText,
    voice.cloneMeta?.previewText,
    ...bindings.flatMap((item) => [item.dramaTitle, item.characterName]),
  ];
  return searchable.some((value) => value?.toLowerCase().includes(key));
};
