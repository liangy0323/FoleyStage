import type { StoryProfile } from './types';

/**
 * 将表单和分段整理结果统一写成后续选角、导演与作品档案使用的文本。
 */
export const formatStoryProfile = (profile: StoryProfile, reference = ''): string => {
  // 选角上下文有长度上限，先给出人物关系，原文引证集中放在后面。
  const sources: string[] = [];
  const people = profile.people
    .map(({ name, gender, age, relation, evidence }) => {
      const details = [gender.trim(), age.trim(), relation.trim()].filter(Boolean);
      if (evidence.trim()) sources.push('- ' + (name.trim() || '未命名人物') + '：' + evidence.trim());
      if (!name.trim() && !details.length && !evidence.trim()) return '';
      return '### ' + (name.trim() || '未命名人物') + (details.length ? '\n' + details.join(' · ') : '');
    })
    .filter(Boolean);

  return [
    people.length ? '## 核心人物与关系\n' + people.join('\n\n') : '',
    profile.summary.trim() && '## 故事梗概\n' + profile.summary.trim(),
    profile.tone.trim() && '## 题材与基调\n' + profile.tone.trim(),
    profile.notes.trim() && '## 补充设定\n' + profile.notes.trim(),
    sources.length ? '## 人物依据\n' + sources.join('\n') : '',
    reference.trim(),
  ]
    .filter(Boolean)
    .join('\n\n');
};
