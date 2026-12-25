import { IPC_CHANNELS } from '@foleystage/shared';

import { confirmWindowClose, getWindowState, setWindowCloseGuard } from '@/infrastructure/window/window-manager';
import { isWindowCloseGuardReason } from '@/utils';

import { handleRendererRequest } from '../renderer';

/**
 * 将标题栏的状态查询和窗口控制请求应用到已验证的主窗口。
 */
export const registerWindowHandlers = (): void => {
  handleRendererRequest(IPC_CHANNELS.WINDOW_GET_STATE, getWindowState);

  handleRendererRequest(IPC_CHANNELS.WINDOW_MINIMIZE, (win) => {
    win.minimize();
  });

  handleRendererRequest(IPC_CHANNELS.WINDOW_TOGGLE_ALWAYS_ON_TOP, (win) => {
    win.setAlwaysOnTop(!win.isAlwaysOnTop());
  });

  handleRendererRequest(IPC_CHANNELS.WINDOW_MAXIMIZE, (win) => {
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
  });

  handleRendererRequest(IPC_CHANNELS.WINDOW_CLOSE, (win) => {
    win.close();
  });

  handleRendererRequest(IPC_CHANNELS.WINDOW_SET_CLOSE_GUARD, (win, reason: unknown, hasListener: unknown) => {
    if (typeof hasListener !== 'boolean' || (reason !== undefined && !isWindowCloseGuardReason(reason))) {
      throw new Error('窗口关闭保护状态无效。');
    }
    setWindowCloseGuard(win, reason, hasListener);
  });

  handleRendererRequest(IPC_CHANNELS.WINDOW_CONFIRM_CLOSE, (win) => {
    confirmWindowClose(win);
  });
};
