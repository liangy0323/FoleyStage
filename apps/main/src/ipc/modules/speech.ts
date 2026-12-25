import { withTaskStatus } from '@/core/task-status';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { app, dialog } from 'electron';
import { z } from 'zod';
import { IPC_CHANNELS } from '@foleystage/shared';
import { getDatabase } from '@/core/database';
import type { SettingsService } from '@/core/settings-service';
import { systemSecretCodec } from '@/core/settings-secrets';
import { SettingsError } from '@/core/settings-validation';
import { SpeechError } from '@/speech/files';
import { SpeechService } from '@/speech/service';
import { handleRendererRequest } from '../renderer';

/** 禁止将上游异常、签名链接、本机路径或 Zod 输入带到渲染层。 */
const safe = async <T>(run: () => T | Promise<T>) => {
  try {
    return await run();
  } catch (error) {
    if (error instanceof SpeechError || error instanceof SettingsError) throw error;
    if (error instanceof z.ZodError) return Promise.reject(new Error('请检查语音输入、音频大小和授权选项。'));
    return Promise.reject(new Error('语音操作未完成，请检查网络、存储或任务回执。'));
  }
};
export const registerSpeechHandlers = (settings: SettingsService): void => {
  const service = new SpeechService(getDatabase(), settings, systemSecretCodec);
  app.once('will-quit', () => service.dispose());
  handleRendererRequest(IPC_CHANNELS.SPEECH_PLAN, (_win, input: unknown, regenerate?: unknown) =>
    safe(() => service.plan(input, regenerate))
  );
  handleRendererRequest(IPC_CHANNELS.SPEECH_CONFIRM, (_win, confirmation: unknown) =>
    safe(() => withTaskStatus(_win,(confirmation as {jobId?:unknown})?.jobId,()=>service.confirm(confirmation)))
  );
  handleRendererRequest(IPC_CHANNELS.SPEECH_CANCEL, (_win, id: unknown) => safe(() => service.cancel(id)));
  handleRendererRequest(IPC_CHANNELS.SPEECH_HISTORY, () => safe(() => service.history()));
  handleRendererRequest(IPC_CHANNELS.SPEECH_RECOVER, (_win, id: unknown) => safe(() => withTaskStatus(_win,id,()=>service.recover(id))));
  handleRendererRequest(IPC_CHANNELS.SPEECH_SAMPLE, (_win, target: unknown) => safe(() => service.sample(target)));
  handleRendererRequest(IPC_CHANNELS.SPEECH_DOWNLOAD_SFX, (win, raw: unknown) =>
    safe(async () => {
      const { bytes, fileName } = await service.sfxDownload(raw);
      const { canceled, filePath } = await dialog.showSaveDialog(win, {
        title: '下载音效',
        defaultPath: path.join(app.getPath('downloads'), fileName),
        filters: [{ name: 'WAV 音频', extensions: ['wav'] }],
        properties: ['showOverwriteConfirmation'],
      });
      if (canceled || !filePath) return false;
      const ext = path.extname(filePath);
      if (ext && ext.toLowerCase() !== '.wav') throw new SpeechError('请以 .wav 为扩展名保存音效。');
      try {
        // 手动补扩展名时，系统保存框没有确认过同名 WAV 的覆盖。
        if (ext) await writeFile(filePath, bytes);
        else await writeFile(filePath + '.wav', bytes, { flag: 'wx' });
      } catch {
        throw new SpeechError('文件未保存，请检查目录权限或更换文件名后重试。');
      }
      return true;
    })
  );
  handleRendererRequest(IPC_CHANNELS.SPEECH_SAVE, (_win, input: unknown) => safe(() => service.save(input)));
};
