import type { CreationActivityEvent, DevFixtureScenario, StudioStatsSnapshot, WorkbenchDramaSummary } from '@/types';
import { localDateKey } from '@/utils';

import { buildLargeAssetCatalog, createDemoAssetLibraryService, setAssetLibraryService } from './asset-service';
import { createDemoSettingsService, resetSettingsService, setSettingsService } from './settings-service';
import { buildLargeVoiceCatalog, createDemoVoiceLibraryService, setVoiceLibraryService } from './voice-service';
import { createDemoWorkbenchService, setWorkbenchService } from './workbench-service';

/**
 * 生成确定性的近一年演示创作足迹事件（仅用于开发验收与单元测试，不伪装真实数据）
 */
export const buildDemoActivityEvents = (today = new Date()): CreationActivityEvent[] => {
  const events: CreationActivityEvent[] = [];
  const cursor = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 364, 12);
  const dramaIds = ['drama-clock', 'drama-rainy', 'drama-ferry'];

  for (let i = 0; i < 365; i += 1) {
    const seed = Math.floor(Date.UTC(cursor.getFullYear(), cursor.getMonth(), cursor.getDate()) / 86_400_000);
    const random = (salt: number): number => {
      const value = Math.sin(seed * 12.9898 + salt) * 43758.5453;
      return value - Math.floor(value);
    };
    const burst = Math.sin(seed / 19) * 0.14 + Math.cos(seed / 7) * 0.06;
    const threshold = (cursor.getDay() === 0 || cursor.getDay() === 6 ? 0.64 : 0.78) - burst;
    if (random(1) > threshold) {
      const total = 1 + Math.floor(random(2) ** 2.1 * 4);
      const writingCount = Math.floor(random(3) * (total + 1));
      const producingCount = total - writingCount;
      const dateKey = localDateKey(cursor);
      for (let w = 0; w < writingCount; w += 1) {
        events.push({
          dateKey,
          dramaId: dramaIds[w % dramaIds.length],
          episodeId: `ep-w-${w + 1}`,
          kind: 'writing',
        });
      }
      for (let p = 0; p < producingCount; p += 1) {
        events.push({
          dateKey,
          dramaId: dramaIds[p % dramaIds.length],
          episodeId: `ep-p-${p + 1}`,
          kind: 'producing',
        });
      }
    }
    cursor.setDate(cursor.getDate() + 1);
  }
  return events;
};

/**
 * 构造单作品空单集演示数据（用于验证 1 张最近创作卡与“进入作品”入口）
 */
export const buildSingleWorkFixture = (
  now = Date.now()
): {
  works: WorkbenchDramaSummary[];
  stats: StudioStatsSnapshot;
} => ({
  works: [
    {
      id: 'drama-clock',
      title: '停摆的钟',
      createdAtMs: now - 3_600_000,
      updatedAtMs: now - 600_000,
      episodes: [],
    },
  ],
  stats: { dramaCount: 1, bgmCount: 3, sfxCount: 8, voiceCount: 1 },
});

/**
 * 构造多作品演示数据（覆盖作品去重、完整时间降序、侧栏按单集展示与创作足迹）
 */
export const buildMultiWorksFixture = (
  now = Date.now()
): {
  works: WorkbenchDramaSummary[];
  stats: StudioStatsSnapshot;
  events: CreationActivityEvent[];
} => ({
  works: [
    {
      id: 'drama-clock',
      title: '停摆的钟',
      createdAtMs: now - 86_400_000 * 6,
      updatedAtMs: now - 15 * 60_000,
      lastEditedEpisodeId: 'ep-clock-2',
      episodes: [
        {
          id: 'ep-clock-1',
          index: 1,
          title: '第 1 集 · 旧宅雨声',
          durationText: '06:18',
          editedAtMs: now - 2 * 3_600_000,
        },
        {
          id: 'ep-clock-2',
          index: 2,
          title: '第 2 集 · 午夜钟摆',
          durationText: '08:42',
          editedAtMs: now - 15 * 60_000,
        },
        {
          id: 'ep-clock-3',
          index: 3,
          title: '第 3 集 · 未拆封的信',
          durationText: '',
          planned: true,
        },
      ],
    },
    {
      id: 'drama-rainy',
      title: '雨夜刀声',
      createdAtMs: now - 86_400_000 * 14,
      updatedAtMs: now - 4 * 3_600_000,
      lastEditedEpisodeId: 'ep-rainy-3',
      episodes: [
        {
          id: 'ep-rainy-1',
          index: 1,
          title: '第 1 集 · 客栈避雨',
          durationText: '09:12',
          editedAtMs: now - 86_400_000 * 2,
        },
        {
          id: 'ep-rainy-3',
          index: 3,
          title: '第 3 集 · 无名来客',
          durationText: '11:05',
          editedAtMs: now - 4 * 3_600_000,
        },
      ],
    },
    {
      id: 'drama-ferry',
      title: '渡口两文钱',
      createdAtMs: now - 86_400_000 * 20,
      updatedAtMs: now - 86_400_000 * 3,
      lastEditedEpisodeId: 'ep-ferry-1',
      episodes: [
        {
          id: 'ep-ferry-1',
          index: 1,
          title: '第 1 集 · 雾江摆渡',
          durationText: '07:34',
          editedAtMs: now - 86_400_000 * 3,
        },
      ],
    },
  ],
  stats: { dramaCount: 3, bgmCount: 12, sfxCount: 28, voiceCount: 6 },
  events: buildDemoActivityEvents(new Date(now)),
});

/**
 * 切换工作台与设置服务至指定开发/验收场景，并同步刷新相关 Store
 */
export const applyDevFixtureScenario = async (
  scenario: DevFixtureScenario,
  handlers: {
    reloadWorkbench: () => Promise<void>;
    reloadSettings?: () => Promise<boolean>;
    reloadVoices?: () => Promise<void>;
    reloadAssets?: () => Promise<void>;
    resetSettings: () => void;
    seedSingleModel: () => Promise<void>;
    seedMultiModels: () => Promise<void>;
  }
): Promise<void> => {
  handlers.resetSettings();
  setVoiceLibraryService(createDemoVoiceLibraryService());
  setAssetLibraryService(createDemoAssetLibraryService());

  const syncAll = async (): Promise<void> => {
    await Promise.all([handlers.reloadSettings?.(), handlers.reloadVoices?.(), handlers.reloadAssets?.()]);
    await handlers.reloadWorkbench();
  };

  if (scenario === 'empty') {
    setWorkbenchService(createDemoWorkbenchService());
    resetSettingsService();
    await syncAll();
    return;
  }

  if (scenario === 'single-work') {
    const data = buildSingleWorkFixture();
    setWorkbenchService(
      createDemoWorkbenchService({
        works: data.works,
        stats: data.stats,
        activity: { events: [], isDemoData: false },
      })
    );
    setSettingsService(createDemoSettingsService());
    await syncAll();
    return;
  }

  if (scenario === 'multi-works') {
    const data = buildMultiWorksFixture();
    setWorkbenchService(
      createDemoWorkbenchService({
        works: data.works,
        stats: data.stats,
        activity: { events: data.events, isDemoData: true },
      })
    );
    setSettingsService(createDemoSettingsService());
    await syncAll();
    return;
  }

  if (scenario === 'assets-no-works') {
    setWorkbenchService(
      createDemoWorkbenchService({
        works: [],
        stats: { dramaCount: 0, bgmCount: 5, sfxCount: 14, voiceCount: 3 },
        activity: { events: [], isDemoData: false },
      })
    );
    setSettingsService(createDemoSettingsService());
    await syncAll();
    return;
  }

  if (scenario === 'configured-single-model') {
    const data = buildMultiWorksFixture();
    setWorkbenchService(
      createDemoWorkbenchService({
        works: data.works,
        stats: data.stats,
        activity: { events: data.events, isDemoData: true },
      })
    );
    setSettingsService(createDemoSettingsService());
    await handlers.reloadSettings?.();
    await handlers.seedSingleModel();
    await Promise.all([handlers.reloadVoices?.(), handlers.reloadAssets?.()]);
    await handlers.reloadWorkbench();
    return;
  }

  if (scenario === 'configured-multi-models') {
    const data = buildMultiWorksFixture();
    setWorkbenchService(
      createDemoWorkbenchService({
        works: data.works,
        stats: data.stats,
        activity: { events: data.events, isDemoData: true },
      })
    );
    setSettingsService(createDemoSettingsService());
    await handlers.reloadSettings?.();
    await handlers.seedMultiModels();
    await Promise.all([handlers.reloadVoices?.(), handlers.reloadAssets?.()]);
    await handlers.reloadWorkbench();
    return;
  }

  if (scenario === 'workbench-errors') {
    const data = buildMultiWorksFixture();
    setWorkbenchService(
      createDemoWorkbenchService({
        works: data.works,
        stats: data.stats,
        activity: { events: data.events, isDemoData: true },
        failOnceSections: ['works', 'stats', 'activity'],
      })
    );
    setSettingsService(createDemoSettingsService());
    await syncAll();
    return;
  }

  if (scenario === 'update-available') {
    setWorkbenchService(createDemoWorkbenchService());
    setSettingsService(createDemoSettingsService({ updateOutcome: 'available', availableVersion: '0.2.0' }));
    await syncAll();
    return;
  }

  if (scenario === 'update-error') {
    setWorkbenchService(createDemoWorkbenchService());
    setSettingsService(createDemoSettingsService({ updateOutcome: 'error' }));
    await syncAll();
    return;
  }

  if (scenario === 'voices-56' || scenario === 'voice-append-error') {
    setVoiceLibraryService(
      createDemoVoiceLibraryService({
        voices: buildLargeVoiceCatalog(53),
        failOnceAppend: scenario === 'voice-append-error',
      })
    );
    setWorkbenchService(createDemoWorkbenchService());
    resetSettingsService();
    await syncAll();
    return;
  }

  if (scenario === 'assets-108' || scenario === 'asset-append-error') {
    const largeAssets = buildLargeAssetCatalog(85, 46);
    setAssetLibraryService(
      createDemoAssetLibraryService({
        sfxItems: largeAssets.sfxItems,
        bgmItems: largeAssets.bgmItems,
        failOnceAppend: scenario === 'asset-append-error',
      })
    );
    setWorkbenchService(createDemoWorkbenchService());
    resetSettingsService();
    await syncAll();
  }
};
