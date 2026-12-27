import { afterEach, beforeEach, describe, expect, it } from '@rstest/core';
import { createPinia, setActivePinia } from 'pinia';

import {
  createDefaultSettingsSnapshot,
  createDemoSettingsService,
  createDemoVoiceLibraryService,
  resetSettingsService,
  resetVoiceLibraryService,
  setSettingsService,
  setVoiceLibraryService,
} from '@/services';
import { useSettingsStore, useVoiceLibraryStore } from '@/stores';
import type { VoiceActorOption } from '@/types';

const preset: VoiceActorOption = {
  id: 'ark:test',
  label: '测试',
  source: 'preset',
  provider: '火山方舟',
  gender: 'female',
  style: '讲述',
};

const setup = async (samples = 0, avatars = 0) => {
  const snapshot = createDefaultSettingsSnapshot();
  Object.assign(snapshot.ark, {
    hasKey: true,
    hasAccessKeys: true,
    catalogCount: samples,
    avatarCount: avatars,
    sampleCount: samples,
  });
  const service = createDemoSettingsService({ initialSnapshot: snapshot });
  const settings = useSettingsStore();
  setSettingsService(service);
  await settings.loadSettings();
  return { settings, service, voices: useVoiceLibraryStore(), snapshot };
};

describe('火山内置音色首次同步', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    setVoiceLibraryService(createDemoVoiceLibraryService());
  });

  afterEach(() => {
    resetSettingsService();
    resetVoiceLibraryService();
  });

  it('首屏读取晚于同步返回，旧快照不会盖掉头像，多个入口和试听共用一次同步', async () => {
    const { service, snapshot, voices } = await setup();
    let requests = 0;
    service.applySettings = async (change) => {
      expect(change.type).toBe('syncArkSpeakers');
      requests++;
      Object.assign(snapshot.ark, { catalogCount: 1, avatarCount: 1, sampleCount: 1 });
      return snapshot;
    };
    let release!: () => void;
    const slowRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    setVoiceLibraryService({
      ...createDemoVoiceLibraryService(),
      async fetchCatalog() {
        const avatarUrl = snapshot.ark.avatarCount ? 'official.png' : undefined;
        if (!avatarUrl) await slowRead;
        return { voices: [{ ...preset, avatarUrl }], bindings: {} };
      },
      ensurePlayableAudioUrl: () => (snapshot.ark.sampleCount ? 'official.wav' : 'missing'),
    });
    const initial = voices.loadCatalog();
    const sync = voices.syncArkCatalog();
    expect(voices.arkSyncing).toBe(true);
    const preview = voices.ensurePlayableAudioUrl(preset);
    await Promise.all([sync, voices.syncArkCatalog()]);
    release();
    await initial;
    expect(await preview).toBe('official.wav');
    expect(voices.getVoiceById(preset.id)?.avatarUrl).toBe('official.png');
    expect(voices.arkSyncing).toBe(false);
    await voices.syncArkCatalog();
    expect(requests).toBe(1);
  });

  it('已有试听但无头像时补同步，失败保留可用试听，不循环请求，允许显式重试', async () => {
    const { settings, service, snapshot, voices } = await setup(1);
    let requests = 0;
    service.applySettings = async () => {
      if (++requests === 1) throw new Error('请检查查询权限');
      snapshot.ark.avatarCount = 1;
      return snapshot;
    };
    await voices.syncArkCatalog();
    expect(voices.arkSyncError).toContain('查询权限');
    expect(settings.isArkReady).toBe(true);
    await voices.syncArkCatalog();
    expect(requests).toBe(1);
    await voices.syncArkCatalog(true);
    expect(voices.arkSyncError).toBe('');
    expect(settings.ark.avatarCount).toBe(1);
    expect(requests).toBe(2);
  });

  it('已有头像和试听直接复用，无访问密钥时也不联网', async () => {
    const { settings, service, voices } = await setup(1, 1);
    let requests = 0;
    const apply = service.applySettings;
    service.applySettings = async (change) => {
      if (change.type === 'syncArkSpeakers') requests++;
      return apply(change);
    };
    await voices.syncArkCatalog();
    await settings.removeArk();
    voices.arkSettingsChanged();
    await voices.syncArkCatalog(true);
    expect(requests).toBe(0);
  });
});
