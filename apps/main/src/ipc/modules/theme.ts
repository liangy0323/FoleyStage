import { IPC_CHANNELS } from '@foleystage/shared';

import { setThemeMode } from '@/core/theme-service';

import { handleRendererRequest } from '../renderer';

/**
 * 注册桌面主题切换请求，由主进程验证参数并同步持久化与窗口外观。
 */
export const registerThemeHandlers = (): void => {
  handleRendererRequest(IPC_CHANNELS.THEME_SET_MODE, (_win, mode: unknown) => setThemeMode(mode));
};
