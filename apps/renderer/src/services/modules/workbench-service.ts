import { desktopBridge } from './desktop';
import type { CreationActivitySnapshot, StudioStatsSnapshot, WorkbenchDramaSummary, WorkbenchService } from '@/types';

import { getAssetLibraryService } from './asset-service';
import { getVoiceLibraryService } from './voice-service';

const cloneWorks = (works: readonly WorkbenchDramaSummary[]): WorkbenchDramaSummary[] =>
  works.map((work) => ({
    ...work,
    episodes: work.episodes.map((ep) => ({ ...ep })),
  }));

const createEmptySnapshot = (): {
  works: WorkbenchDramaSummary[];
  stats: StudioStatsSnapshot;
  activity: CreationActivitySnapshot;
} => ({
  works: [],
  stats: { dramaCount: 0, bgmCount: 0, sfxCount: 0, voiceCount: 0 },
  activity: { events: [], isDemoData: false },
});

/**
 * 构造隔离的本地演示工作台数据源，支持按区块模拟加载失败与重试恢复。
 * 未显式指定 stats 时，自动读取共享音色库与素材库适配器的实时统计数量。
 */
export const createDemoWorkbenchService = (options?: {
  works?: WorkbenchDramaSummary[];
  stats?: StudioStatsSnapshot;
  activity?: CreationActivitySnapshot;
  failOnceSections?: readonly ('works' | 'stats' | 'activity')[];
  alwaysFailSections?: readonly ('works' | 'stats' | 'activity')[];
  delayMs?: number;
}): WorkbenchService => {
  const base = createEmptySnapshot();
  const worksData = options?.works ? cloneWorks(options.works) : base.works;
  const fixedStats: StudioStatsSnapshot | undefined = options?.stats ? { ...options.stats } : undefined;
  const activityData: CreationActivitySnapshot = options?.activity
    ? {
        events: options.activity.events.map((item) => ({ ...item })),
        isDemoData: options.activity.isDemoData,
      }
    : base.activity;

  const failOnce = new Set(options?.failOnceSections ?? []);
  const alwaysFail = new Set(options?.alwaysFailSections ?? []);
  const delayMs = options?.delayMs ?? 0;

  const maybeDelay = async (): Promise<void> => {
    if (delayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
  };

  const checkFailure = (section: 'works' | 'stats' | 'activity', label: string): void => {
    if (alwaysFail.has(section)) {
      throw new Error(`暂时无法读取${label}（模拟读取失败）`);
    }
    if (failOnce.has(section)) {
      failOnce.delete(section);
      throw new Error(`暂时无法读取${label}（模拟首次失败，点击重试可恢复）`);
    }
  };

  return {
    async fetchWorks(): Promise<WorkbenchDramaSummary[]> {
      await maybeDelay();
      checkFailure('works', '最近创作');
      return cloneWorks(worksData);
    },
    async fetchStudioStats(): Promise<StudioStatsSnapshot> {
      await maybeDelay();
      checkFailure('stats', '资产统计');
      if (fixedStats) {
        return { ...fixedStats };
      }
      const assetCounts = getAssetLibraryService().getAssetCounts();
      return {
        dramaCount: worksData.length,
        bgmCount: assetCounts.bgmCount,
        sfxCount: assetCounts.sfxCount,
        voiceCount: getVoiceLibraryService().getPersonalVoiceCount(),
      };
    },
    async fetchCreationActivity(): Promise<CreationActivitySnapshot> {
      await maybeDelay();
      checkFailure('activity', '创作足迹');
      return {
        events: activityData.events.map((item) => ({ ...item })),
        isDemoData: activityData.isDemoData,
      };
    },
  };
};

const desktopWorkbench: WorkbenchService = {
  fetchWorks: () => desktopBridge().library.works(),
  fetchStudioStats: () => desktopBridge().library.stats(),
  fetchCreationActivity: async () => ({ events: await desktopBridge().library.activity(), isDemoData: false }),
};
let activeWorkbenchService: WorkbenchService = desktopWorkbench;

/**
 * 读取当前工作台数据服务适配器
 */
export const getWorkbenchService = (): WorkbenchService => activeWorkbenchService;

/**
 * 替换工作台数据服务适配器（供主进程服务接入、单元测试或开发场景切换使用）
 */
export const setWorkbenchService = (service: WorkbenchService): void => {
  activeWorkbenchService = service;
};

/**
 * 恢复正式桌面适配器
 */
export const resetWorkbenchService = (): void => {
  activeWorkbenchService = desktopWorkbench;
};
