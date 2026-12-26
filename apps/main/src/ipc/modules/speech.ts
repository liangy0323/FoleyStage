import { z } from 'zod';
import { IPC_CHANNELS } from '@foleystage/shared';
import { SpeechError } from '@/infrastructure/audio';
import { withTaskStatus } from '@/infrastructure/jobs';
import { SettingsError } from '@/modules/settings';
import type { SpeechService } from '@/modules/voices';
import { handleRendererRequest } from '../renderer';

/** 禁止将上游异常、签名链接、本机路径或 Zod 输入带到渲染层。 */
const safe = async <T>(run: () => T | Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    if (error instanceof SpeechError || error instanceof SettingsError) throw error;
    if (error instanceof z.ZodError) return Promise.reject(new Error('请检查语音输入、音频大小和授权选项。'));
    return Promise.reject(new Error('语音操作未完成，请检查网络、存储或任务回执。'));
  }
};

export const registerSpeechHandlers = (service: SpeechService): void => {
  const checkSource = (raw: unknown) => {
    if (z.object({ kind: z.literal('sfx') }).safeParse(raw).success)
      throw new SpeechError('独立音效生成已停用，请在导演台调整场景声音。');
  };
  handleRendererRequest(IPC_CHANNELS.SPEECH_PLAN, (_win, input: unknown, regenerate?: unknown) =>
    safe(() => {
      checkSource(input);
      return service.plan(input, regenerate);
    })
  );
  handleRendererRequest(IPC_CHANNELS.SPEECH_CONFIRM, (_win, confirmation: unknown) =>
    safe(() => {
      checkSource((confirmation as { input?: unknown })?.input);
      return withTaskStatus(_win, (confirmation as { jobId?: unknown })?.jobId, () => service.confirm(confirmation));
    })
  );
  handleRendererRequest(IPC_CHANNELS.SPEECH_CANCEL, (_win, id: unknown) => safe(() => service.cancel(id)));
  handleRendererRequest(IPC_CHANNELS.SPEECH_HISTORY, () => safe(() => service.history()));
  handleRendererRequest(IPC_CHANNELS.SPEECH_RECOVER, (_win, id: unknown) =>
    safe(() => withTaskStatus(_win, id, () => service.recover(id)))
  );
  handleRendererRequest(IPC_CHANNELS.SPEECH_SAMPLE, (_win, target: unknown) => safe(() => service.sample(target)));
  handleRendererRequest(IPC_CHANNELS.SPEECH_SAVE, (_win, input: unknown) => safe(() => service.save(input)));
  handleRendererRequest(IPC_CHANNELS.SPEECH_CLEANUP_CANDIDATES, (_win, jobIds: unknown) =>
    safe(() => service.cleanupCandidates(jobIds))
  );
};
