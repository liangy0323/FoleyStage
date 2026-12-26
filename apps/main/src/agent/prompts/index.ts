import type { EpisodePlanFormat, PromptTaskKind, ResolvedTaskPrompt } from '@/types';
import { bookResearchPromptSpec, storyOutlinePromptSpec, workDiscussionPromptSpec } from './book-outline';
import { storyProfilePromptSpec } from './story-profile';
import { characterExtractPromptSpec } from './character-extract';
import { directorChatPromptSpec } from './director-chat';
import { buildEpisodePlanSystemPrompt, episodePlanPromptSpec, episodePlanPromptVersion } from './episode-plan';
import { manuscriptCleanPromptSpec } from './manuscript-clean';
import { voiceDesignPromptSpec } from './voice-design';

export * from './extract-json-object';
export * from './performance-guide';
export * from './sound-design';
export * from './manuscript-clean';
export * from './book-outline';
export * from './story-profile';
export * from './character-extract';
export * from './voice-design';
export * from './episode-plan';
export * from './director-chat';

/**
 * 依据显式任务种类与结构化协议模式解析系统提示词与版本号。
 * 绝不通过检查用户 JSON 字符串前缀推断业务模式。
 */
export const resolvePromptForTask = (
  kind: PromptTaskKind,
  options?: { planFormat?: EpisodePlanFormat }
): ResolvedTaskPrompt => {
  switch (kind) {
    case 'voice_prompt':
      return {
        id: voiceDesignPromptSpec.id,
        kind,
        version: voiceDesignPromptSpec.version,
        systemPrompt: voiceDesignPromptSpec.buildSystemPrompt(),
      };
    case 'discussion':
      return {
        id: workDiscussionPromptSpec.id,
        kind,
        version: workDiscussionPromptSpec.version,
        systemPrompt: workDiscussionPromptSpec.buildSystemPrompt(),
      };
    case 'cleanup':
      return {
        id: manuscriptCleanPromptSpec.id,
        kind,
        version: manuscriptCleanPromptSpec.version,
        systemPrompt: manuscriptCleanPromptSpec.buildSystemPrompt(),
      };
    case 'cast':
      return {
        id: characterExtractPromptSpec.id,
        kind,
        version: characterExtractPromptSpec.version,
        systemPrompt: characterExtractPromptSpec.buildSystemPrompt(),
      };
    case 'prepare': {
      const planFormat: EpisodePlanFormat = options?.planFormat ?? 'full';
      return {
        id: episodePlanPromptSpec.id,
        kind,
        version: episodePlanPromptVersion(planFormat),
        systemPrompt: buildEpisodePlanSystemPrompt({ planFormat }),
      };
    }
    case 'director':
      return {
        id: directorChatPromptSpec.id,
        kind,
        version: directorChatPromptSpec.version,
        systemPrompt: directorChatPromptSpec.buildSystemPrompt(),
      };
    case 'research':
      return {
        id: bookResearchPromptSpec.id,
        kind,
        version: bookResearchPromptSpec.version,
        systemPrompt: bookResearchPromptSpec.buildSystemPrompt(),
      };
    case 'story_profile':
      return {
        id: storyProfilePromptSpec.id,
        kind,
        version: storyProfilePromptSpec.version,
        systemPrompt: storyProfilePromptSpec.buildSystemPrompt(),
      };
    case 'story':
      return {
        id: storyOutlinePromptSpec.id,
        kind,
        version: storyOutlinePromptSpec.version,
        systemPrompt: storyOutlinePromptSpec.buildSystemPrompt(),
      };
  }
};

export const ALL_PROMPT_SPECS = [
  manuscriptCleanPromptSpec,
  bookResearchPromptSpec,
  storyOutlinePromptSpec,
  storyProfilePromptSpec,
  workDiscussionPromptSpec,
  characterExtractPromptSpec,
  voiceDesignPromptSpec,
  episodePlanPromptSpec,
  directorChatPromptSpec,
] as const;
