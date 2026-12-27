import { AsyncLocalStorage } from 'node:async_hooks';
import type { BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '@foleystage/shared';

// Only the initiating window receives this operation's display labels.
const scope = new AsyncLocalStorage<(label: string) => void>();

/** 导出进度由主进程保管，不随发起窗口的生命周期销毁。 */
export function withTaskReporter<T>(report: (label: string) => void, run: () => T): T {
  return scope.run(report, run);
}

export function withTaskStatus<T>(win: BrowserWindow, id: unknown, run: () => T): T {
  if (typeof id !== 'string' || !id || id.length > 160) return run();
  return scope.run((label) => {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(IPC_CHANNELS.TASK_STATUS, id, label);
  }, run);
}

export function taskStatus(label: string): void {
  scope.getStore()?.(label);
}
