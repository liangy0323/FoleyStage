import { nativeImage, utilityProcess } from 'electron';
import { observeWorker } from '@/infrastructure/logging';
import { getDatabase } from '@/infrastructure/database';
import { createJobRegistry } from '@/infrastructure/jobs';
import { createLibrary } from '@/modules/assets';
import { createEpisodesService } from '@/modules/episodes';
import { SettingsService, systemSecretCodec } from '@/modules/settings';
import { SpeechService } from '@/modules/voices';
import { createWorksService, WorkError } from '@/modules/works';
import type { MainContainer, WorkerLike } from '@/types';
import { getAgentWorkerPath } from '@/utils';

const IMAGE_MAX_BYTES = 512 * 1024;

const verifyManagedImageBuffer = (bytes: Buffer): void => {
  if (bytes.byteLength === 0 || bytes.byteLength > IMAGE_MAX_BYTES) {
    throw new WorkError('图片大小须在 512 KB 以内。');
  }
  const isWebp =
    bytes.length >= 16 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  if (isWebp) return;
  const image = nativeImage.createFromBuffer(bytes);
  if (image.isEmpty()) {
    throw new WorkError('图片无法解码，请重新选择有效的 JPG、PNG 或 WebP 文件。');
  }
  const { width, height } = image.getSize();
  if (width <= 0 || height <= 0 || width > 4096 || height > 4096) {
    throw new WorkError('图片尺寸无效，请选择 4096×4096 以内的图片。');
  }
};

export const forkAgentWorker = (): WorkerLike =>
  observeWorker(
    utilityProcess.fork(getAgentWorkerPath(), [], {
      serviceName: 'FoleyStage AI',
      stdio: 'ignore',
    })
  );

/**
 * 统一装配主进程核心业务服务单例（DB、JobRegistry、Settings、Speech、Library、Episodes、Works）。
 * 生命周期绑定应用进程（before-quit 统一释放），禁止绑定单个窗口关闭事件。
 */
export const createMainContainer = (options?: { onStopByWork?: (workId: string) => void }): MainContainer => {
  const db = getDatabase();
  const jobs = createJobRegistry();
  const settings = new SettingsService(db, systemSecretCodec);
  const speech = new SpeechService(db, settings, systemSecretCodec);
  const library = createLibrary(db, settings);
  const episodes = createEpisodesService(db, settings, {
    codec: systemSecretCodec,
    verifyImage: verifyManagedImageBuffer,
    launchWorker: forkAgentWorker,
    jobs,
  });

  const stopByWork = (workId: string): void => {
    options?.onStopByWork?.(workId);
    episodes.stopByWork(workId);
    jobs.cancelByOwner(`work:${workId}`, '作品已删除');
  };

  const works = createWorksService(db, {
    settings,
    verifyImage: verifyManagedImageBuffer,
    launchWorker: forkAgentWorker,
    cancelWorkRuns: stopByWork,
  });

  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    episodes.dispose();
    speech.dispose();
    jobs.dispose();
  };

  return {
    db,
    jobs,
    settings,
    speech,
    library,
    works,
    episodes,
    stopByWork,
    dispose,
  };
};
