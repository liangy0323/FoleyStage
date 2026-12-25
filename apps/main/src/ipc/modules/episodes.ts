import { BrowserWindow } from 'electron';
import {
  IPC_CHANNELS,
  type BatchAssignSpeakerInput,
  type CancelProduceQuoteInput,
  type CancelProductionJobInput,
  type CancelTrialQuoteInput,
  type ConfirmEpisodeProduceInput,
  type ConfirmProductionJobInput,
  type ConfirmSegmentTrialInput,
  type CreateSingleEpisodeInput,
  type DirectorReportInput,
  type DirectorAcceptInput,
  type DirectorDiscussInput,
  type DirectorStopInput,
  type DirectorUndoInput,
  type EpisodeRecoveryInput,
  type ExportMixInput,
  type ExtractCastInput,
  type PlanEpisodeProduceInput,
  type PlanProductionJobInput,
  type PlanSegmentTrialInput,
  type PrepareEpisodeInput,
  type ReadMixAudioInput,
  type ReadSegmentAudioInput,
  type RemoveSoundCueInput,
  type ResumeProductionJobInput,
  type SaveSoundCueInput,
  type SkipPendingCuesInput,
  type StopPrepareInput,
  type StopProductionJobInput,
  type ToggleSegmentBreakInput,
  type UpdateEpisodeLineInput,
  type UpdateSegmentSoundInput,
} from '@foleystage/shared';
import { withTaskStatus } from '@/infrastructure/jobs';
import { WorkError } from '@/modules/works';
import type { EpisodesMainService } from '@/types';
import { handleRendererRequest } from '../renderer';

const runSafe = async <T>(run: () => Promise<T>, fallbackMessage: string): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    if (error instanceof WorkError) throw error;
    throw new Error(fallbackMessage, { cause: error });
  }
};

/**
 * 注册单集创建、首集选角提取、五步准备、导演台改句、试制/整集配音与成片导出 IPC 通道。
 * 单集服务由 MainContainer 统一持有并在 before-quit 释放，窗口关闭不再销毁后台制作任务。
 */
export const registerEpisodesHandlers = (service: EpisodesMainService): void => {
  handleRendererRequest(IPC_CHANNELS.EPISODES_CREATE_SINGLE, (_win, input: CreateSingleEpisodeInput) =>
    runSafe(() => service.createSingle(input), '创建单集失败，请检查原稿内容后重试。')
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_GET, (_win, workId: string, episodeId: string) =>
    runSafe(() => service.get(workId, episodeId), '读取单集资料失败，请重试。')
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_EXTRACT_CAST, (win, input: ExtractCastInput) =>
    runSafe(
      () => withTaskStatus(win, input?.operationId, () => service.extractCast(input)),
      '提取角色失败，请重试或手动添加角色。'
    )
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_PREPARE, (win, input: PrepareEpisodeInput) =>
    service.prepare(input, (progress) => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.EPISODES_PREPARE_PROGRESS, progress);
      }
    })
  );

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

  handleRendererRequest(IPC_CHANNELS.EPISODES_DIRECTOR_DISCUSS, (win, input: DirectorDiscussInput) =>
    service.directorDiscuss(input, (progress) => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.EPISODES_DIRECTOR_PROGRESS, progress);
      }
    })
  );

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

  handleRendererRequest(IPC_CHANNELS.EPISODES_CONFIRM_SEGMENT_TRIAL, (win, input: ConfirmSegmentTrialInput) =>
    withTaskStatus(win, input?.quoteId, () => service.confirmSegmentTrial(input))
  );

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

  handleRendererRequest(IPC_CHANNELS.EPISODES_CONFIRM_PRODUCE, (win, input: ConfirmEpisodeProduceInput) =>
    service.confirmEpisodeProduce(input, (progress) => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.EPISODES_PRODUCE_PROGRESS, progress);
      }
    })
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_CANCEL_PRODUCE_QUOTE, (_win, input: CancelProduceQuoteInput) =>
    service.cancelProduceQuote(input)
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_PLAN_PRODUCTION_JOB, (_win, input: PlanProductionJobInput) =>
    runSafe(() => service.planProductionJob(input), '生成制作范围预览失败，未产生任何云端请求。')
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_CONFIRM_PRODUCTION_JOB, (_win, input: ConfirmProductionJobInput) =>
    runSafe(() => service.confirmProductionJob(input), '启动后台制作任务失败，请重试。')
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_CANCEL_PRODUCTION_JOB, (_win, input: CancelProductionJobInput) =>
    service.cancelProductionJob(input)
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_STOP_PRODUCTION_JOB, (_win, input: StopProductionJobInput) =>
    service.stopProductionJob(input)
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_GET_PRODUCTION_JOB, (_win, jobId: string) =>
    service.getProductionJob(jobId)
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_GET_ACTIVE_PRODUCTION_JOB, (_win, workId: string, episodeId: string) =>
    service.getActiveProductionJob(workId, episodeId)
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_RESUME_PRODUCTION_JOB, (_win, input: ResumeProductionJobInput) =>
    runSafe(() => service.resumeProductionJob(input), '恢复制作任务失败，请重试。')
  );

  service.subscribeProductionJobEvents((event) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.EPISODES_PRODUCTION_JOB_EVENT, event);
      }
    }
  });

  handleRendererRequest(IPC_CHANNELS.EPISODES_RECOVER, (_win, input: EpisodeRecoveryInput) =>
    runSafe(() => service.recover(input), '恢复录音失败，请重试。')
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_DIRECTOR_REPORT, (_win, input: DirectorReportInput) =>
    runSafe(() => service.readDirectorReport(input), '读取导演报告失败，请刷新后重试。')
  );

  handleRendererRequest(IPC_CHANNELS.EPISODES_MIX_AUDIO, (_win, input: ReadMixAudioInput) =>
    runSafe(() => service.readMixAudio(input), '读取整集混音音频失败。')
  );

  const exportsInProgress = new Map<string, AbortController>();
  handleRendererRequest(IPC_CHANNELS.EPISODES_CANCEL_EXPORT, (_win, id: string) => {
    const controller = exportsInProgress.get(id);
    if (!controller || controller.signal.aborted) return false;
    controller.abort();
    return true;
  });

  handleRendererRequest(IPC_CHANNELS.EPISODES_EXPORT_MIX, (win, input: ExportMixInput) =>
    runSafe(async () => {
      const id = input?.operationId;
      if (!id) return service.exportMix(input);
      if (exportsInProgress.has(id)) throw new WorkError('正在导出，请勿重复提交。');
      const controller = new AbortController();
      exportsInProgress.set(id, controller);
      try {
        return await withTaskStatus(win, id, () =>
          service.exportMix(input, {
            signal: controller.signal,
            onCommit: () => exportsInProgress.delete(id),
          })
        );
      } finally {
        if (exportsInProgress.get(id) === controller) exportsInProgress.delete(id);
      }
    }, '导出成片失败，请更换目录或检查权限后重试。')
  );
};
