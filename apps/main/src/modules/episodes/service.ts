import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type {
  CancelProduceQuoteInput,
  CancelProductionJobInput,
  CancelTrialQuoteInput,
  ConfirmEpisodeProduceInput,
  ConfirmEpisodeProduceResult,
  ConfirmProductionJobInput,
  ConfirmProductionJobResult,
  ConfirmSegmentTrialInput,
  ConfirmSegmentTrialResult,
  EpisodeProduceProgress,
  EpisodeStudioDetail,
  PlanEpisodeProduceInput,
  PlanEpisodeProduceResult,
  PlanProductionJobInput,
  PlanProductionJobResult,
  PlanSegmentTrialInput,
  PlanSegmentTrialResult,
  ProductionJobEvent,
  ProductionJobSnapshot,
  ReadMixAudioInput,
  ReadSegmentAudioInput,
  ResumeProductionJobInput,
  ResumeProductionJobResult,
  StopProductionJobInput,
} from '@foleystage/shared';
import { createDirectorService } from '@/modules/director';
import { createEpisodeProductionService, exportEpisodeMix } from '@/modules/production';
import type { SettingsService } from '@/modules/settings';
import type { EpisodesMainService, EpisodesServiceOptions } from '@/types';
import {
  batchAssignEpisodeSpeaker,
  createSingleEpisode,
  removeEpisodeSoundCue,
  saveEpisodeSoundCue,
  skipEpisodePendingCues,
  toggleEpisodeSegmentBreak,
  updateEpisodeLine,
  updateEpisodeSegmentSound,
} from './mutations';
import { buildDirectorReport } from './director-report';
import { precheckEpisodeGenerate } from './precheck';
import { reviewSpeakers } from './review-actions';
import { insertPublishedScriptInTx, readEpisodeDetailInternal, readScriptSnapshotByRev } from './snapshot';

const idSchema = z.string().trim().min(1).max(160);

/**
 * 创建单集主服务：组合单集剧本版本管理、AI 导演子服务、单段试制/整集制作/混音子服务与导出能力。
 */
export const createEpisodesService = (
  db: DatabaseSync,
  settings: Pick<SettingsService, 'chatConnection' | 'speechConnection'>,
  options: EpisodesServiceOptions
): EpisodesMainService => {
  const readDetail = (workId: string, episodeId: string): Promise<EpisodeStudioDetail | null> =>
    readEpisodeDetailInternal(db, workId, episodeId);

  const director = createDirectorService(db, settings, {
    launchWorker: options.launchWorker,
    maxChunkChars: options.maxChunkChars,
    readDetail,
    readSnapshot: (workId, episodeId, scriptRev) => readScriptSnapshotByRev(db, workId, episodeId, scriptRev),
    publishScript: (params) => insertPublishedScriptInTx(db, params),
  });

  const production = createEpisodeProductionService(db, settings, {
    readDetail,
    attachSoundCue: (input) => saveEpisodeSoundCue(db, input),
    codec: options.codec,
    speechTransport: options.speechTransport,
    speech: options.speech,
    effectConcurrency: options.effectConcurrency,
    jobs: options.jobs,
    quoteTtlMs: options.quoteTtlMs,
  });

  return {
    stopByWork(workId: string): void {
      director.stopByWork(workId);
      production.stopByWork(workId);
    },

    dispose(): void {
      director.dispose();
      production.dispose();
    },

    stopPrepare: (rawInput) => director.stopPrepare(rawInput),
    createSingle: (rawInput) => createSingleEpisode(db, rawInput, options.verifyImage),

    async get(workId: string, episodeId: string): Promise<EpisodeStudioDetail | null> {
      const validWorkId = idSchema.parse(workId);
      const validEpisodeId = idSchema.parse(episodeId);
      return readEpisodeDetailInternal(db, validWorkId, validEpisodeId);
    },

    extractCast: (rawInput) => director.extractCast(rawInput),
    prepare: (rawInput, report) => director.prepare(rawInput, report),
    updateLine: (rawInput) => updateEpisodeLine(db, rawInput),
    batchAssignSpeaker: (rawInput) => batchAssignEpisodeSpeaker(db, rawInput),
    reviewSpeakers: (rawInput) => reviewSpeakers(db, rawInput),
    precheckGenerate: (workId, episodeId) => precheckEpisodeGenerate(db, workId, episodeId),
    directorStop: (rawInput) => director.directorStop(rawInput),
    directorDiscuss: (rawInput, report) => director.directorDiscuss(rawInput, report),
    directorAccept: (rawInput) => director.directorAccept(rawInput),
    directorUndo: (rawInput) => director.directorUndo(rawInput),
    saveSoundCue: (rawInput) => saveEpisodeSoundCue(db, rawInput),
    removeSoundCue: (rawInput) => removeEpisodeSoundCue(db, rawInput),
    toggleSegmentBreak: (rawInput) => toggleEpisodeSegmentBreak(db, rawInput),
    updateSegmentSound: (rawInput) => updateEpisodeSegmentSound(db, rawInput),
    skipPendingCues: (rawInput) => skipEpisodePendingCues(db, rawInput),

    planSegmentTrial: (rawInput: PlanSegmentTrialInput): Promise<PlanSegmentTrialResult> =>
      production.planSegmentTrial(rawInput),
    confirmSegmentTrial: (rawInput: ConfirmSegmentTrialInput): Promise<ConfirmSegmentTrialResult> =>
      production.confirmSegmentTrial(rawInput),
    cancelTrialQuote: (rawInput: CancelTrialQuoteInput): boolean => production.cancelTrialQuote(rawInput),
    readSegmentAudio: (rawInput: ReadSegmentAudioInput): Promise<Uint8Array> => production.readSegmentAudio(rawInput),
    planEpisodeProduce: (rawInput: PlanEpisodeProduceInput): Promise<PlanEpisodeProduceResult> =>
      production.planEpisodeProduce(rawInput),
    confirmEpisodeProduce: (
      rawInput: ConfirmEpisodeProduceInput,
      onProgress: (event: EpisodeProduceProgress) => void
    ): Promise<ConfirmEpisodeProduceResult> => production.confirmEpisodeProduce(rawInput, onProgress),
    cancelProduceQuote: (rawInput: CancelProduceQuoteInput): boolean => production.cancelProduceQuote(rawInput),
    planProductionJob: (rawInput: PlanProductionJobInput): Promise<PlanProductionJobResult> =>
      production.planProductionJob(rawInput),
    confirmProductionJob: (rawInput: ConfirmProductionJobInput): Promise<ConfirmProductionJobResult> =>
      production.confirmProductionJob(rawInput),
    cancelProductionJob: (rawInput: CancelProductionJobInput): boolean => production.cancelProductionJob(rawInput),
    stopProductionJob: (rawInput: StopProductionJobInput): boolean => production.stopProductionJob(rawInput),
    getProductionJob: (jobId: string): ProductionJobSnapshot | null => production.getProductionJob(jobId),
    getActiveProductionJob: (workId: string, episodeId: string): ProductionJobSnapshot | null =>
      production.getActiveProductionJob(workId, episodeId),
    resumeProductionJob: (rawInput: ResumeProductionJobInput): Promise<ResumeProductionJobResult> =>
      production.resumeProductionJob(rawInput),
    subscribeProductionJobEvents: (listener: (event: ProductionJobEvent) => void): (() => void) =>
      production.subscribeProductionJobEvents(listener),
    recover: (input) => production.recover(input),
    readDirectorReport: async (input) => buildDirectorReport(db, input),
    readMixAudio: (rawInput: ReadMixAudioInput): Promise<Uint8Array> => production.readMixAudio(rawInput),
    exportMix: (input, control) => exportEpisodeMix(db, input, readDetail, control),
  };
};
