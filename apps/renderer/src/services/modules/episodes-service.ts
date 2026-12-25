import type { CreateSingleEpisodeInput, DraftCastCharacter, EpisodesAPI } from '@foleystage/shared';

import { desktopBridge } from './desktop';
import { extractWorkErrorMessage } from './works-service';

const sanitizeDraftCast = (cast?: DraftCastCharacter[]): DraftCastCharacter[] | undefined => {
  if (!cast?.length) return undefined;
  return cast.map((role) => ({
    ...(role.id ? { id: String(role.id) } : {}),
    name: String(role.name),
    roleType: role.roleType,
    storyProfile: String(role.storyProfile ?? ''),
    ...(role.aliases?.length ? { aliases: Array.from(role.aliases, (item) => String(item)) } : {}),
    gender: role.gender ?? null,
    ageBand: role.ageBand ?? null,
    voiceId: role.voiceId ?? null,
    ...(role.evidence ? { evidence: String(role.evidence) } : {}),
  }));
};

const sanitizeCreateSingleInput = (input: CreateSingleEpisodeInput): CreateSingleEpisodeInput => ({
  ...(input.operationId ? { operationId: String(input.operationId) } : {}),
  ...(input.workId ? { workId: String(input.workId) } : {}),
  ...(input.work
    ? {
        work: {
          title: String(input.work.title),
          ...(input.work.author !== undefined ? { author: String(input.work.author) } : {}),
          ...(input.work.synopsis !== undefined ? { synopsis: String(input.work.synopsis) } : {}),
          ...(input.work.defaultMode ? { defaultMode: input.work.defaultMode } : {}),
          ...(input.work.cover !== undefined
            ? { cover: input.work.cover ? new Uint8Array(input.work.cover) : null }
            : {}),
          ...(input.work.outlineMd ? { outlineMd: String(input.work.outlineMd) } : {}),
        },
      }
    : {}),
  ...(input.episodeTitle !== undefined ? { episodeTitle: String(input.episodeTitle) } : {}),
  mode: input.mode,
  manuscriptText: String(input.manuscriptText),
  ...(input.fileName !== undefined ? { fileName: String(input.fileName) } : {}),
  ...(input.cast?.length ? { cast: sanitizeDraftCast(input.cast) } : {}),
});

const desktopEpisodesService: EpisodesAPI = {
  async createSingle(input) {
    try {
      return await desktopBridge().episodes.createSingle(sanitizeCreateSingleInput(input));
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '创建单集失败，请检查原稿内容后重试。'), { cause: error });
    }
  },
  async get(workId, episodeId) {
    try {
      return await desktopBridge().episodes.get(workId, episodeId);
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '读取单集资料失败，请重试。'), { cause: error });
    }
  },
  async extractCast(input) {
    try {
      return await desktopBridge().episodes.extractCast({
        operationId: String(input.operationId),
        ...(input.workId ? { workId: String(input.workId) } : {}),
        workTitle: String(input.workTitle),
        mode: input.mode,
        ...(input.excerpt !== undefined ? { excerpt: String(input.excerpt) } : {}),
        ...(input.excerpts?.length ? { excerpts: Array.from(input.excerpts, (item) => String(item)) } : {}),
        ...(input.outlineMd ? { outlineMd: String(input.outlineMd) } : {}),
        ...(input.providerId ? { providerId: String(input.providerId) } : {}),
        ...(input.model ? { model: String(input.model) } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '提取角色失败，请重试或手动添加角色。'), { cause: error });
    }
  },
  async prepare(input) {
    try {
      return await desktopBridge().episodes.prepare({ ...input });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '准备本集剧本失败，原稿已保留，请重试。'), { cause: error });
    }
  },
  stopPrepare: (input) => desktopBridge().episodes.stopPrepare({ ...input }),
  onPrepareProgress: (listener) => desktopBridge().episodes.onPrepareProgress(listener),
  async updateLine(input) {
    try {
      return await desktopBridge().episodes.updateLine({ ...input });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '保存台词修改失败，原剧本未变动。'), { cause: error });
    }
  },
  async batchAssignSpeaker(input) {
    try {
      return await desktopBridge().episodes.batchAssignSpeaker({
        ...input,
        lineIds: Array.from(input.lineIds, (id) => String(id)),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '批量确认说话人失败，原剧本未变动。'), { cause: error });
    }
  },
  async precheckGenerate(workId, episodeId) {
    try {
      return await desktopBridge().episodes.precheckGenerate(workId, episodeId);
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '生成前复检失败，请重试。'), { cause: error });
    }
  },
  async directorDiscuss(input) {
    try {
      return await desktopBridge().episodes.directorDiscuss({
        operationId: String(input.operationId),
        workId: String(input.workId),
        episodeId: String(input.episodeId),
        baseScriptRev: Number(input.baseScriptRev),
        request: String(input.request),
        selectedLineIds: Array.from(input.selectedLineIds ?? [], (id) => String(id)),
        ...(input.providerId ? { providerId: String(input.providerId) } : {}),
        ...(input.model ? { model: String(input.model) } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '与 AI 导演沟通失败，原剧本未变动。'), { cause: error });
    }
  },
  directorStop: (input) =>
    desktopBridge().episodes.directorStop({
      workId: String(input.workId),
      episodeId: String(input.episodeId),
      ...(input.operationId ? { operationId: String(input.operationId) } : {}),
    }),
  onDirectorProgress: (listener) => desktopBridge().episodes.onDirectorProgress(listener),
  async directorAccept(input) {
    try {
      return await desktopBridge().episodes.directorAccept({
        workId: String(input.workId),
        episodeId: String(input.episodeId),
        baseScriptRev: Number(input.baseScriptRev),
        proposalId: String(input.proposalId),
        soundChanges: input.soundChanges?.map((item) => ({ ...item })),
        changes: Array.from(input.changes, (item) => ({
          lineId: String(item.lineId),
          direction: String(item.direction),
          ...(item.expression !== undefined ? { expression: item.expression } : {}),
          ...(item.intent !== undefined ? { intent: item.intent } : {}),
          ...(item.gapAfterMs !== undefined ? { gapAfterMs: item.gapAfterMs } : {}),
        })),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '采纳演法调整失败，原剧本未变动。'), { cause: error });
    }
  },
  async directorUndo(input) {
    try {
      return await desktopBridge().episodes.directorUndo({
        workId: String(input.workId),
        episodeId: String(input.episodeId),
        currentScriptRev: Number(input.currentScriptRev),
        targetScriptRev: Number(input.targetScriptRev),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '撤销演法调整失败，原剧本未变动。'), { cause: error });
    }
  },
  async saveSoundCue(input) {
    try {
      return await desktopBridge().episodes.saveSoundCue({
        workId: String(input.workId),
        episodeId: String(input.episodeId),
        baseScriptRev: Number(input.baseScriptRev),
        ...(input.cueId ? { cueId: String(input.cueId) } : {}),
        kind: input.kind,
        libraryItemId: String(input.libraryItemId),
        startLineId: String(input.startLineId),
        ...(input.endLineId !== undefined ? { endLineId: input.endLineId ? String(input.endLineId) : null } : {}),
        anchorKind: input.anchorKind,
        ...(input.waitBeforeNextLine !== undefined ? { waitBeforeNextLine: Boolean(input.waitBeforeNextLine) } : {}),
        ...(input.playMode ? { playMode: input.playMode } : {}),
        gainDb: Number(input.gainDb),
        fadeInMs: Number(input.fadeInMs),
        fadeOutMs: Number(input.fadeOutMs),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '保存声音安排失败，原剧本未变动。'), { cause: error });
    }
  },
  async removeSoundCue(input) {
    try {
      return await desktopBridge().episodes.removeSoundCue({
        workId: String(input.workId),
        episodeId: String(input.episodeId),
        baseScriptRev: Number(input.baseScriptRev),
        cueId: String(input.cueId),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '移除声音安排失败，原剧本未变动。'), { cause: error });
    }
  },
  async toggleSegmentBreak(input) {
    try {
      return await desktopBridge().episodes.toggleSegmentBreak({
        ...(input.fitLimits ? { fitLimits: true } : {}),
        workId: String(input.workId),
        episodeId: String(input.episodeId),
        baseScriptRev: Number(input.baseScriptRev),
        lineId: String(input.lineId),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '调整连录分段失败，原剧本未变动。'), { cause: error });
    }
  },
  async updateSegmentSound(input) {
    try {
      return await desktopBridge().episodes.updateSegmentSound({
        workId: String(input.workId),
        episodeId: String(input.episodeId),
        baseScriptRev: Number(input.baseScriptRev),
        segmentId: String(input.segmentId),
        sceneSound: input.sceneSound === null ? null : String(input.sceneSound),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '保存场景声音失败，原剧本未变动。'), { cause: error });
    }
  },
  async planSegmentTrial(input) {
    try {
      return await desktopBridge().episodes.planSegmentTrial({
        workId: String(input.workId),
        episodeId: String(input.episodeId),
        baseScriptRev: Number(input.baseScriptRev),
        segmentId: String(input.segmentId),
        ...(input.forceRerecord !== undefined ? { forceRerecord: Boolean(input.forceRerecord) } : {}),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '检查单段试制条件失败，未产生任何云端请求。'), { cause: error });
    }
  },
  async confirmSegmentTrial(input) {
    try {
      return await desktopBridge().episodes.confirmSegmentTrial({
        workId: String(input.workId),
        episodeId: String(input.episodeId),
        quoteId: String(input.quoteId),
        approveCost: Boolean(input.approveCost),
        consentToUpload: Boolean(input.consentToUpload),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '执行单段试制失败，请核对回执与网络状态。'), { cause: error });
    }
  },
  cancelTrialQuote: (input) =>
    desktopBridge().episodes.cancelTrialQuote({
      workId: String(input.workId),
      episodeId: String(input.episodeId),
      quoteId: String(input.quoteId),
    }),
  async readSegmentAudio(input) {
    try {
      return await desktopBridge().episodes.readSegmentAudio({
        workId: String(input.workId),
        episodeId: String(input.episodeId),
        requestId: String(input.requestId),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '读取本段试制音频失败。'), { cause: error });
    }
  },
  async skipPendingCues(input) {
    try {
      return await desktopBridge().episodes.skipPendingCues({
        ...(input.generateCueIds ? { generateCueIds: input.generateCueIds.map(String) } : {}),
        workId: String(input.workId),
        episodeId: String(input.episodeId),
        baseScriptRev: Number(input.baseScriptRev),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '略过待匹配素材失败，原剧本未变动。'), { cause: error });
    }
  },
  async planEpisodeProduce(input) {
    try {
      return await desktopBridge().episodes.planEpisodeProduce({
        workId: String(input.workId),
        episodeId: String(input.episodeId),
        baseScriptRev: Number(input.baseScriptRev),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '生成整集配音预览失败，未产生任何云端请求。'), { cause: error });
    }
  },
  async confirmEpisodeProduce(input) {
    try {
      return await desktopBridge().episodes.confirmEpisodeProduce({
        workId: String(input.workId),
        episodeId: String(input.episodeId),
        baseScriptRev: Number(input.baseScriptRev),
        mode: input.mode,
        ...(input.quoteId ? { quoteId: String(input.quoteId) } : {}),
        ...(input.approveCost !== undefined ? { approveCost: Boolean(input.approveCost) } : {}),
        ...(input.consentToUpload !== undefined ? { consentToUpload: Boolean(input.consentToUpload) } : {}),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '执行整集配音或混音失败，请核对回执与网络状态。'), {
        cause: error,
      });
    }
  },
  cancelProduceQuote: (input) =>
    desktopBridge().episodes.cancelProduceQuote({
      workId: String(input.workId),
      episodeId: String(input.episodeId),
      quoteId: String(input.quoteId),
    }),
  onProduceProgress: (listener) => desktopBridge().episodes.onProduceProgress(listener),
  async planProductionJob(input) {
    try {
      return await desktopBridge().episodes.planProductionJob({
        workId: String(input.workId),
        episodeId: String(input.episodeId),
        baseScriptRev: Number(input.baseScriptRev),
        scope: input.scope,
        ...(input.segmentId ? { segmentId: String(input.segmentId) } : {}),
        ...(input.forceRerecord !== undefined ? { forceRerecord: Boolean(input.forceRerecord) } : {}),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '生成制作范围预览失败，未产生任何云端请求。'), { cause: error });
    }
  },
  async confirmProductionJob(input) {
    try {
      return await desktopBridge().episodes.confirmProductionJob({
        workId: String(input.workId),
        episodeId: String(input.episodeId),
        jobId: String(input.jobId),
        approveCost: Boolean(input.approveCost),
        consentToUpload: Boolean(input.consentToUpload),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '启动后台制作任务失败，请重试。'), { cause: error });
    }
  },
  cancelProductionJob: (input) =>
    desktopBridge().episodes.cancelProductionJob({
      workId: String(input.workId),
      episodeId: String(input.episodeId),
      jobId: String(input.jobId),
    }),
  stopProductionJob: (input) =>
    desktopBridge().episodes.stopProductionJob({
      workId: String(input.workId),
      episodeId: String(input.episodeId),
      jobId: String(input.jobId),
    }),
  getProductionJob: (jobId) => desktopBridge().episodes.getProductionJob(String(jobId)),
  getActiveProductionJob: (workId, episodeId) =>
    desktopBridge().episodes.getActiveProductionJob(String(workId), String(episodeId)),
  async resumeProductionJob(input) {
    try {
      return await desktopBridge().episodes.resumeProductionJob({
        workId: String(input.workId),
        episodeId: String(input.episodeId),
        ...(input.jobId ? { jobId: String(input.jobId) } : {}),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '恢复制作任务失败，请重试。'), { cause: error });
    }
  },
  onProductionJobEvent: (listener) => desktopBridge().episodes.onProductionJobEvent(listener),
  recover: (input) => desktopBridge().episodes.recover(input),
  readDirectorReport: (input) => desktopBridge().episodes.readDirectorReport({ ...input }),
  async readMixAudio(input) {
    try {
      return await desktopBridge().episodes.readMixAudio({
        workId: String(input.workId),
        episodeId: String(input.episodeId),
        mixRev: Number(input.mixRev),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '读取整集混音音频失败。'), { cause: error });
    }
  },
  cancelExport: (id) => desktopBridge().episodes.cancelExport(id),
  async exportMix(input) {
    try {
      return await desktopBridge().episodes.exportMix({
        operationId: input.operationId,
        workId: String(input.workId),
        episodeId: String(input.episodeId),
        mixRev: Number(input.mixRev),
        format: input.format,
        loudnessLufs: input.loudnessLufs,
        withLrc: Boolean(input.withLrc),
        destinationDir: String(input.destinationDir),
        ...(input.baseName ? { baseName: String(input.baseName) } : {}),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '导出成片失败，请检查导出目录权限后重试。'), { cause: error });
    }
  },
};

let activeEpisodesService: EpisodesAPI = desktopEpisodesService;

/**
 * 获取当前生效的单集制作服务（正式桌面端直连主进程 IPC）
 */
export const getEpisodesService = (): EpisodesAPI => activeEpisodesService;

/**
 * 仅供单元测试替换隔离单集服务，禁止正式应用默认注入模拟数据源
 */
export const setEpisodesService = (service: EpisodesAPI): void => {
  activeEpisodesService = service;
};

/**
 * 恢复默认桌面单集服务
 */
export const resetEpisodesService = (): void => {
  activeEpisodesService = desktopEpisodesService;
};
