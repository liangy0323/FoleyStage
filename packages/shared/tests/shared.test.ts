import { expect, it } from '@rstest/core';
import { IPC_CHANNELS, PORT_BRIDGE_TAG, WINDOW_BACKGROUND_COLOR } from '../src';

it('桌面通道唯一且使用域名和短横线操作名', () => {
  const channels = Object.values(IPC_CHANNELS);
  expect(channels).toHaveLength(94);
  expect(channels).not.toContain('speech:builtins');
  expect(IPC_CHANNELS.TASK_STATUS).toBe('app:task-status');
  expect(IPC_CHANNELS.EPISODES_RECOVER).toBe('episodes:recover');
  expect(IPC_CHANNELS.LIBRARY_DELETE_VOICES).toBe('library:delete-voices');
  expect(IPC_CHANNELS.SPEECH_DOWNLOAD_SFX).toBe('speech:download-sfx');
  expect(IPC_CHANNELS.WORKS_CREATE).toBe('works:create');
  expect(IPC_CHANNELS.WORKS_IMPORT_BOOK).toBe('works:import-book');
  expect(IPC_CHANNELS.WORKS_STORY_ACCEPT).toBe('works:story-accept');
  expect(IPC_CHANNELS.EPISODES_PREPARE).toBe('episodes:prepare');
  expect(IPC_CHANNELS.EPISODES_EXPORT_MIX).toBe('episodes:export-mix');
  expect(new Set(channels).size).toBe(channels.length);
  for (const channel of channels)
    expect(channel).toMatch(/^(app|window|file|settings|agent|library|works|episodes|speech):[a-z]+(?:-[a-z]+)*$/);
  expect(PORT_BRIDGE_TAG).toBe('__foleystage_port__');
});

it('原生窗口固定使用中性深色底色', () => {
  expect(WINDOW_BACKGROUND_COLOR).toBe('#181818');
});
