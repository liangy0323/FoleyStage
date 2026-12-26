import { app } from 'electron';
import { IPC_CHANNELS } from '@foleystage/shared';
import { getDatabase } from '@/infrastructure/database';
import {
  checkUpdates,
  clearCache,
  createConnectionCheck,
  inspectLocal,
  SettingsError,
  type SettingsService,
} from '@/modules/settings';
import { handleRendererRequest } from '../renderer';

/**
 * 除受控校验文案外，不向页面传播 SQL、路径或系统密钥库的内部错误。
 */
const publicResult = async <T>(run: () => T | Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    if (error instanceof SettingsError) throw error;
    return Promise.reject(new Error('本地设置读写失败，请检查存储权限后重试。'));
  }
};

/**
 * 复用工作台顶层页面身份校验，禁止页面直接持有凭据读取能力。
 */
export const registerSettingsHandlers = (service: SettingsService): void => {
  const test = createConnectionCheck(service);
  handleRendererRequest(IPC_CHANNELS.SETTINGS_PREFLIGHT_SPEECH, (_win, engine: unknown) =>
    publicResult(() => service.preflightSpeech(engine))
  );
  handleRendererRequest(IPC_CHANNELS.SETTINGS_READ, () => publicResult(() => service.read()));
  handleRendererRequest(IPC_CHANNELS.SETTINGS_APPLY, (_win, input: unknown) =>
    publicResult(() => service.apply(input))
  );
  handleRendererRequest(IPC_CHANNELS.SETTINGS_TEST, (_win, input: Parameters<typeof test>[0]) => test(input));
  handleRendererRequest(IPC_CHANNELS.SETTINGS_INSPECT_LOCAL, () => publicResult(() => inspectLocal(getDatabase())));
  handleRendererRequest(IPC_CHANNELS.SETTINGS_CLEAR_CACHE, (_win, revision: string) =>
    publicResult(() => clearCache(getDatabase(), revision))
  );
  handleRendererRequest(IPC_CHANNELS.SETTINGS_CHECK_UPDATES, () => checkUpdates(app.getVersion()));
};
