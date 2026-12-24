import type { EpisodesService } from '@/types';

import { desktopBridge } from './desktop';

const desktopEpisodesService: EpisodesService = {
  createSingle: (input) => desktopBridge('episodes').createSingle(input),
  get: (workId, episodeId) => desktopBridge('episodes').get(workId, episodeId),
  extractCast: (input) => desktopBridge('episodes').extractCast(input),
  prepare: (input) => desktopBridge('episodes').prepare(input),
  stopPrepare: (input) => desktopBridge('episodes').stopPrepare(input),
  onPrepareProgress: (listener) => desktopBridge('episodes').onPrepareProgress(listener),
  updateLine: (input) => desktopBridge('episodes').updateLine(input),
  batchAssignSpeaker: (input) => desktopBridge('episodes').batchAssignSpeaker(input),
  precheckGenerate: (workId, episodeId) => desktopBridge('episodes').precheckGenerate(workId, episodeId),
};

let activeEpisodesService: EpisodesService = desktopEpisodesService;

/**
 * 获取当前生效的单集制作服务（正式桌面端直连主进程 IPC）
 */
export const getEpisodesService = (): EpisodesService => activeEpisodesService;

/**
 * 仅供单元测试替换隔离单集服务，禁止正式应用默认注入模拟数据源
 */
export const setEpisodesService = (service: EpisodesService): void => {
  activeEpisodesService = service;
};

/**
 * 恢复默认桌面单集服务
 */
export const resetEpisodesService = (): void => {
  activeEpisodesService = desktopEpisodesService;
};
