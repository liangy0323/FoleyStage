import { expect, it } from '@rstest/core';
import { DEFAULT_THEME_MODE, IPC_CHANNELS, PORT_BRIDGE_TAG, THEME_BACKGROUND_COLORS } from '../src';

it('桌面通道唯一且使用域名和短横线操作名', () => {
  const channels = Object.values(IPC_CHANNELS);
  expect(channels).toHaveLength(15);
  expect(new Set(channels).size).toBe(channels.length);
  for (const channel of channels) expect(channel).toMatch(/^(app|theme|window|file):[a-z]+(?:-[a-z]+)*$/);
  expect(PORT_BRIDGE_TAG).toBe('__foleystage_port__');
});

it('默认浅色，深浅模式均提供原生窗口可用的底色', () => {
  expect(DEFAULT_THEME_MODE).toBe('light');
  for (const mode of ['light', 'dark'] as const) expect(THEME_BACKGROUND_COLORS[mode]).toMatch(/^#[0-9a-f]{6}$/i);
});
