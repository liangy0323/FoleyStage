import { withTaskStatus } from '@/core/task-status';
import { app, nativeImage, utilityProcess, type BrowserWindow } from 'electron';
import {
  IPC_CHANNELS,
  type BatchAssignSpeakerInput,
  type CancelProduceQuoteInput,
  type CancelTrialQuoteInput,
  type ConfirmEpisodeProduceInput,
  type ConfirmSegmentTrialInput,
  type CreateSingleEpisodeInput,
  type DirectorAcceptInput,
  type DirectorDiscussInput,
  type DirectorStopInput,
  type DirectorUndoInput,
  type ExportMixInput,
  type ExtractCastInput,
  type PlanEpisodeProduceInput,
  type PlanSegmentTrialInput,
  type PrepareEpisodeInput,
  type ReadMixAudioInput,
  type ReadSegmentAudioInput,
  type RemoveSoundCueInput,
  type SaveSoundCueInput,
  type SkipPendingCuesInput,
  type StopPrepareInput,
  type ToggleSegmentBreakInput,
  type UpdateEpisodeLineInput,
  type UpdateSegmentSoundInput,
} from '@foleystage/shared';
import { systemSecretCodec } from '@/core/settings-secrets';
import { getDatabase } from '@/core/database';
import { createEpisodesService } from '@/core/episodes';
import type { SettingsService } from '@/core/settings-service';
import { WorkError } from '@/core/works';
import { getAgentWorkerPath } from '@/utils';
import { handleRendererRequest } from '../renderer';

const verifyImageBuffer = (bytes: Buffer): void => {
  const image = nativeImage.createFromBuffer(bytes);
  if (image.isEmpty()) {
    throw new WorkError('图片无法解码，请重新选择有效的 JPG、PNG 或 WebP 文件。');
  }
  const { width, height } = image.getSize();
  if (width <= 0 || height <= 0 || width > 4096 || height > 4096) {
    throw new WorkError('图片尺寸无效，请选择 4096×4096 以内的图片。');
  }
};

const runSafe = async <T>(run: () => Promise<T>, fallbackMessage: string): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    if (error instanceof WorkError) throw error;
    throw new Error(fallbackMessage, { cause: error });
  }
};

/**
 * 注册单集创建、首集选角提取、五步准备、导演台改句与生成前复检 IPC 通道。
 */
export const registerEpisodesHandlers = (settings: SettingsService): { stopByWork: (workId: string) => void } => {
  const service = createEpisodesService(getDatabase(), settings, {
    codec: systemSecretCodec,
    verifyImage: verifyImageBuffer,
    launchWorker: () =>
      utilityProcess.fork(getAgentWorkerPath(), [], {
        serviceName: 'FoleyStage AI',
        stdio: 'ignore',
      }),
  });

  const bindWindowCleanup = (win: BrowserWindow) => {
    const onClosed = () => {
      service.dispose();
    };
    win.once('closed', onClosed);
  };
  const boundWindows = new WeakSet<BrowserWindow>();
  const ensureBound = (win: BrowserWindow) => {
    if (boundWindows.has(win)) return;
    boundWindows.add(win);
    bindWindowCleanup(win);
  };

  handleRendererRequest(IPC_CHANNELS.EPISODES_CREATE_SINGLE, (_win, input: CreateSingleEpisodeInput) =>
    runSafe(() => service.createSingle(input), '创建单集失败，请检查原稿内容后重试。')
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_GET, (_win, workId: string, episodeId: string) =>
    runSafe(() => service.get(workId, episodeId), '读取单集资料失败，请重试。')
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_EXTRACT_CAST, (win, input: ExtractCastInput) => {
    ensureBound(win);
    return runSafe(() => withTaskStatus(win,input?.operationId,()=>service.extractCast(input)), '提取角色失败，请重试或手动添加角色。');
  });

  handleRendererRequest(IPC_CHANNELS.EPISODES_PREPARE, (win, input: PrepareEpisodeInput) => {
    ensureBound(win);
    return service.prepare(input, (progress) => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.EPISODES_PREPARE_PROGRESS, progress);
      }
    });
  });

  handleRendererRequest(IPC_CHANNELS.EPISODES_STOP_PREPARE, (_win, input: StopPrepareInput) =>
    service.stopPrepare(input)
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_UPDATE_LINE, (_win, input: UpdateEpisodeLineInput) =>
    runSafe(() => service.updateLine(input), '保存台词修改失败，原剧本未变动。')
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_BATCH_ASSIGN, (_win, input: BatchAssignSpeakerInput) =>
    runSafe(() => service.batchAssignSpeaker(input), '批量确认说话人失败，原剧本未变动。')
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_PRECHECK_GENERATE, (_win, workId: string, episodeId: string) =>
    runSafe(() => service.precheckGenerate(workId, episodeId), '生成前复检失败，请重试。')
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_DIRECTOR_DISCUSS, (win, input: DirectorDiscussInput) => {
    ensureBound(win);
    return service.directorDiscuss(input, (progress) => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.EPISODES_DIRECTOR_PROGRESS, progress);
      }
    });
  });

  handleRendererRequest(IPC_CHANNELS.EPISODES_DIRECTOR_STOP, (_win, input: DirectorStopInput) =>
    service.directorStop(input)
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_DIRECTOR_ACCEPT, (_win, input: DirectorAcceptInput) =>
    runSafe(() => service.directorAccept(input), '采纳演法调整失败，原剧本未变动。')
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_DIRECTOR_UNDO, (_win, input: DirectorUndoInput) =>
    runSafe(() => service.directorUndo(input), '撤销演法调整失败，原剧本未变动。')
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_SAVE_SOUND_CUE, (_win, input: SaveSoundCueInput) =>
    runSafe(() => service.saveSoundCue(input), '保存声音安排失败，原剧本未变动。')
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_REMOVE_SOUND_CUE, (_win, input: RemoveSoundCueInput) =>
    runSafe(() => service.removeSoundCue(input), '移除声音安排失败，原剧本未变动。')
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_TOGGLE_SEGMENT_BREAK, (_win, input: ToggleSegmentBreakInput) =>
    runSafe(() => service.toggleSegmentBreak(input), '调整分段失败，原剧本未变动。')
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_UPDATE_SEGMENT_SOUND, (_win, input: UpdateSegmentSoundInput) =>
    runSafe(() => service.updateSegmentSound(input), '保存场景声音失败，原剧本未变动。')
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_PLAN_SEGMENT_TRIAL, (_win, input: PlanSegmentTrialInput) =>
    runSafe(() => service.planSegmentTrial(input), '生成试制预览失败，未产生任何云端请求。')
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_CONFIRM_SEGMENT_TRIAL, (win, input: ConfirmSegmentTrialInput) => {
    ensureBound(win);
    return withTaskStatus(win,input?.quoteId,()=>service.confirmSegmentTrial(input));
  });

  handleRendererRequest(IPC_CHANNELS.EPISODES_CANCEL_TRIAL_QUOTE, (_win, input: CancelTrialQuoteInput) =>
    service.cancelTrialQuote(input)
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_SEGMENT_AUDIO, (_win, input: ReadSegmentAudioInput) =>
    runSafe(() => service.readSegmentAudio(input), '读取试制音频失败。')
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_SKIP_PENDING_CUES, (_win, input: SkipPendingCuesInput) =>
    runSafe(() => service.skipPendingCues(input), '略过待匹配素材失败，原剧本未变动。')
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_PLAN_PRODUCE, (_win, input: PlanEpisodeProduceInput) =>
    runSafe(() => service.planEpisodeProduce(input), '生成整集配音预览失败，未产生任何云端请求。')
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_CONFIRM_PRODUCE, (win, input: ConfirmEpisodeProduceInput) => {
    ensureBound(win);
    return service.confirmEpisodeProduce(input, (progress) => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.EPISODES_PRODUCE_PROGRESS, progress);
      }
    });
  });

  handleRendererRequest(IPC_CHANNELS.EPISODES_CANCEL_PRODUCE_QUOTE, (_win, input: CancelProduceQuoteInput) =>
    service.cancelProduceQuote(input)
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_RECOVER, (_win, input: import('@foleystage/shared').EpisodeRecoveryInput) =>
    runSafe(() => service.recover(input), '恢复录音失败，请重试。')
  );
  handleRendererRequest(IPC_CHANNELS.EPISODES_MIX_AUDIO, (_win, input: ReadMixAudioInput) =>
    runSafe(() => service.readMixAudio(input), '读取整集混音音频失败。')
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_EXPORT_MIX, (_win, input: ExportMixInput) =>
    runSafe(() => service.exportMix(input), '导出成片失败，请更换目录或检查权限后重试。')
  );

  app.on('before-quit', () => {
    service.dispose();
  });

  return {
    stopByWork(workId: string): void {
      service.stopByWork(workId);
    },
  };
};
