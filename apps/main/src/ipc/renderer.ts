import { ipcMain } from 'electron';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import type { IpcChannel } from '@foleystage/shared';

import { getMainWindow } from '@/infrastructure/window/window-manager';
import { isTrustedRendererUrl } from '@/utils';
import { traceRendererRequest } from '@/infrastructure/logging';

/**
 * 仅将当前受信任顶层页面的请求关联到主窗口。
 */
const trustedWindow = (event: IpcMainInvokeEvent): BrowserWindow => {
  const win = getMainWindow();
  const frame = event.senderFrame;
  if (
    !win ||
    event.sender !== win.webContents ||
    !frame ||
    frame !== event.sender.mainFrame ||
    !isTrustedRendererUrl(frame.url)
  ) {
    throw new Error('仅允许工作台主页面调用此桌面操作。');
  }
  return win;
};

/**
 * 只允许主窗口的工作台顶层页面调用业务 IPC，拒绝其他窗口、子框架和非工作台页面。
 */
export const handleRendererRequest = <Args extends unknown[], Result>(
  channel: IpcChannel,
  handler: (win: BrowserWindow, ...args: Args) => Result
): void => {
  ipcMain.handle(channel, (event, ...args: Args) => {
    const win = trustedWindow(event);

    return traceRendererRequest(channel, args, () => handler(win, ...args));
  });
};
