import { app, nativeImage, utilityProcess, type BrowserWindow } from 'electron';
import {
  IPC_CHANNELS,
  type BatchAssignSpeakerInput,
  type CreateSingleEpisodeInput,
  type ExtractCastInput,
  type PrepareEpisodeInput,
  type StopPrepareInput,
  type UpdateEpisodeLineInput,
} from '@foleystage/shared';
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
    return runSafe(() => service.extractCast(input), '提取角色失败，请重试或手动添加角色。');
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

  app.on('before-quit', () => {
    service.dispose();
  });

  return {
    stopByWork(workId: string): void {
      service.stopByWork(workId);
    },
  };
};
