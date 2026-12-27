import { expect, it } from '@rstest/core';
import {
  compileVoiceDesignPrompt,
  detectVoicePromptConflict,
  IPC_CHANNELS,
  PORT_BRIDGE_TAG,
  WINDOW_BACKGROUND_COLOR,
} from '../src';

it('桌面通道唯一且使用域名和短横线操作名', () => {
  const channels = Object.values(IPC_CHANNELS);
  expect(channels).toHaveLength(110);
  expect(channels).toEqual(
    expect.arrayContaining([
      'works:delete-episode',
      'works:import-metrics',
      'episodes:player-list-changed',
      'studio-tasks:start',
      'studio-tasks:control',
    ])
  );
  expect(channels).not.toContain('speech:import-ark-samples');
  expect(IPC_CHANNELS.WORKS_CONFIGURE_ENGINE).toBe('works:configure-engine');
  expect(IPC_CHANNELS.SETTINGS_PREFLIGHT_SPEECH).toBe('settings:preflight-speech');
  expect(IPC_CHANNELS.EPISODES_CANCEL_EXPORT).toBe('episodes:cancel-export');
  expect(channels).not.toContain('speech:builtins');
  expect(IPC_CHANNELS.TASK_STATUS).toBe('app:task-status');
  expect(IPC_CHANNELS.EPISODES_RECOVER).toBe('episodes:recover');
  expect(IPC_CHANNELS.EPISODES_PLAN_PRODUCTION_JOB).toBe('episodes:plan-production-job');
  expect(IPC_CHANNELS.EPISODES_PRODUCTION_JOB_EVENT).toBe('episodes:production-job-event');
  expect(IPC_CHANNELS.SPEECH_CLEANUP_CANDIDATES).toBe('speech:cleanup-candidates');
  expect(IPC_CHANNELS.LIBRARY_DELETE_VOICES).toBe('library:delete-voices');
  expect(channels).not.toContain('speech:download-sfx');
  expect(channels).not.toContain('library:assets');
  expect(IPC_CHANNELS.WORKS_CREATE).toBe('works:create');
  expect(IPC_CHANNELS.WORKS_IMPORT_BOOK).toBe('works:import-book');
  expect(IPC_CHANNELS.WORKS_STORY_ACCEPT).toBe('works:story-accept');
  expect(IPC_CHANNELS.EPISODES_PREPARE).toBe('episodes:prepare');
  expect(IPC_CHANNELS.EPISODES_EXPORT_MIX).toBe('episodes:export-mix');
  expect(new Set(channels).size).toBe(channels.length);
  for (const channel of channels)
    expect(channel).toMatch(
      /^(app|window|file|settings|agent|library|works|episodes|speech|studio-tasks):[a-z]+(?:-[a-z]+)*$/
    );
  expect(PORT_BRIDGE_TAG).toBe('__foleystage_port__');
});

it('原生窗口固定使用中性深色底色', () => {
  expect(WINDOW_BACKGROUND_COLOR).toBe('#181818');
});

it('音色设计提示词组装融入性别与年龄，并检测明显声线冲突', () => {
  expect(compileVoiceDesignPrompt({ prompt: '轻声讲述' })).toBe('轻声讲述');
  expect(compileVoiceDesignPrompt({ gender: 'male', age: 'young', prompt: '沉稳克制，语速略缓' })).toBe(
    '青年男声，沉稳克制，语速略缓'
  );
  expect(compileVoiceDesignPrompt({ gender: 'female', age: 'elder', prompt: '老年女声，沙哑沉缓' })).toBe(
    '老年女声，沙哑沉缓'
  );
  expect(compileVoiceDesignPrompt({ gender: 'male', age: 'middle', prompt: '甲'.repeat(500) })).toHaveLength(500);
  expect(detectVoicePromptConflict('male', 'young', '清亮甜美少女女声').hasConflict).toBe(true);
  expect(detectVoicePromptConflict('female', 'elder', '清脆童声，十来岁感觉').hasConflict).toBe(true);
  expect(detectVoicePromptConflict('male', 'middle', '深沉稳重，带一点烟嗓').hasConflict).toBe(false);
});
