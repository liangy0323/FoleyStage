import type { DatabaseSync } from 'node:sqlite';
import type { EpisodeStudioDetail } from '@foleystage/shared';
import type { SettingsService } from '@/modules/settings';
import type { DirectorService, PublishScriptParams, ScriptSnapshot, WorkerLike } from '@/types';
import { extractCastCandidates } from './cast-extract';
import { createDirectorDiscussActions } from './discuss';
import { runPrepareEpisode, stopPrepareRun } from './prepare';

/**
 * 构造 AI 导演子服务：统一管理角色提取、五步单集准备与 AI 导演讨论/采纳/撤销的生命周期。
 */
export const createDirectorService = (
  db: DatabaseSync,
  settings: Pick<SettingsService, 'chatConnection'>,
  deps: {
    launchWorker: () => WorkerLike;
    maxChunkChars?: number;
    readDetail: (workId: string, episodeId: string) => Promise<EpisodeStudioDetail | null>;
    readSnapshot: (workId: string, episodeId: string, scriptRev: number) => ScriptSnapshot | null;
    publishScript: (params: PublishScriptParams) => number;
  }
): DirectorService => {
  const activePrepare = new Map<
    string,
    { workId: string; episodeId: string; operationId: string; controller: AbortController }
  >();
  const activeDirector = new Map<
    string,
    { workId: string; episodeId: string; operationId: string; controller: AbortController }
  >();
  const activeCast = new Map<string, AbortController>();

  const discuss = createDirectorDiscussActions(db, settings, {
    launchWorker: deps.launchWorker,
    activeDirector,
    readDetail: deps.readDetail,
    readSnapshot: deps.readSnapshot,
    publishScript: deps.publishScript,
  });

  return {
    stopByWork(workId: string): void {
      for (const item of activePrepare.values()) {
        if (item.workId === workId) item.controller.abort();
      }
      for (const item of activeDirector.values()) {
        if (item.workId === workId) item.controller.abort();
      }
    },

    dispose(): void {
      for (const item of activePrepare.values()) item.controller.abort();
      activePrepare.clear();
      for (const item of activeDirector.values()) item.controller.abort();
      activeDirector.clear();
      for (const controller of activeCast.values()) controller.abort();
      activeCast.clear();
    },

    stopPrepare: (rawInput) => stopPrepareRun(activePrepare, rawInput),

    extractCast: (rawInput) =>
      extractCastCandidates(db, settings, { launchWorker: deps.launchWorker, activeCast }, rawInput),

    prepare: (rawInput, report) =>
      runPrepareEpisode(
        db,
        settings,
        {
          launchWorker: deps.launchWorker,
          maxChunkChars: deps.maxChunkChars,
          activePrepare,
          publishScript: deps.publishScript,
        },
        rawInput,
        report
      ),

    directorStop: discuss.directorStop,
    directorDiscuss: discuss.directorDiscuss,
    directorAccept: discuss.directorAccept,
    directorUndo: discuss.directorUndo,
  };
};
