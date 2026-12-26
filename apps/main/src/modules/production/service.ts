import type { DatabaseSync } from 'node:sqlite';
import type { EpisodeScriptMutationResult, EpisodeStudioDetail, SaveSoundCueInput } from '@foleystage/shared';
import type { SettingsService } from '@/modules/settings';
import { qwenTransport } from '@/modules/voices/qwen';
import type {
  EpisodeProductionService,
  JobRegistryService,
  SecretCodec,
  SpeechEffectRunner,
  SpeechTransport,
} from '@/types';
import { createProduceActions } from './episode-produce';
import { recoverProductionItem } from './recovery';
import { createProductionRunManager } from './run-manager';
import { DEFAULT_QUOTE_TTL_MS } from './schemas';
import { createTrialActions } from './trial';

/**
 * 创建单段试制与整集制作服务（统一后台制作流水线 + 既有报价接口兼容、千问 Next 合成与下载落盘、离线混音与恢复）。
 */
export const createEpisodeProductionService = (
  db: DatabaseSync,
  settings: Pick<SettingsService, 'speechConnection'> & Partial<Pick<SettingsService, 'recordingConnection'>>,
  deps: {
    readDetail: (workId: string, episodeId: string) => Promise<EpisodeStudioDetail | null>;
    attachSoundCue?: (input: SaveSoundCueInput) => Promise<EpisodeScriptMutationResult>;
    arkDispatcher?: import('undici').Dispatcher;
    codec?: SecretCodec;
    speechTransport?: SpeechTransport;
    speech?: SpeechEffectRunner;
    effectConcurrency?: 1 | 2;
    jobs?: JobRegistryService;
    quoteTtlMs?: number;
  }
): EpisodeProductionService => {
  const transport = deps.speechTransport ?? qwenTransport;
  const quoteTtlMs = deps.quoteTtlMs ?? DEFAULT_QUOTE_TTL_MS;
  const activeControllers = new Map<string, AbortController>();
  const activeProduceLocks = new Set<string>();

  const trial = createTrialActions(db, settings, {
    readDetail: deps.readDetail,
    transport,
    activeControllers,
    codec: deps.codec,
    quoteTtlMs,
  });

  const produce = createProduceActions(db, settings, {
    readDetail: deps.readDetail,
    transport,
    activeControllers,
    activeProduceLocks,
    codec: deps.codec,
    quoteTtlMs,
  });

  const runManager = createProductionRunManager(db, settings, {
    readDetail: deps.readDetail,
    attachSoundCue:
      deps.attachSoundCue ??
      (() => {
        throw new Error('缺少声音安排关联回调，无法在后台流水线中挂接音效。');
      }),
    transport,
    arkDispatcher: deps.arkDispatcher,
    speech: deps.speech,
    effectConcurrency: deps.effectConcurrency,
    jobs: deps.jobs,
    activeControllers,
    codec: deps.codec,
    quoteTtlMs,
  });

  return {
    stopByWork(workId: string): void {
      runManager.stopByWork(workId);
      for (const [key, ctrl] of activeControllers.entries()) {
        if (key.startsWith(`${workId}:`)) ctrl.abort();
      }
    },

    dispose(): void {
      runManager.dispose();
      for (const ctrl of activeControllers.values()) ctrl.abort();
      activeControllers.clear();
    },

    planSegmentTrial: trial.planSegmentTrial,
    cancelTrialQuote: trial.cancelTrialQuote,
    confirmSegmentTrial: trial.confirmSegmentTrial,
    readSegmentAudio: trial.readSegmentAudio,
    planEpisodeProduce: produce.planEpisodeProduce,
    cancelProduceQuote: produce.cancelProduceQuote,
    confirmEpisodeProduce: produce.confirmEpisodeProduce,
    readMixAudio: produce.readMixAudio,
    planProductionJob: runManager.planProductionJob,
    confirmProductionJob: runManager.confirmProductionJob,
    cancelProductionJob: runManager.cancelProductionJob,
    stopProductionJob: runManager.stopProductionJob,
    getProductionJob: runManager.getProductionJob,
    getActiveProductionJob: runManager.getActiveProductionJob,
    resumeProductionJob: runManager.resumeProductionJob,
    subscribeProductionJobEvents: runManager.subscribeEvents,
    recover: (raw) =>
      recoverProductionItem(
        db,
        settings,
        {
          readDetail: deps.readDetail,
          transport,
          activeControllers,
          arkDispatcher: deps.arkDispatcher,
          codec: deps.codec,
        },
        raw
      ),
  };
};
