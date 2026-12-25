import { app, BrowserWindow, dialog } from 'electron';
import { DEV_APP_USER_MODEL_ID, PROD_APP_USER_MODEL_ID } from '@/constants';
import { closeDatabase, DatabaseVersionError, initializeDatabase } from '@/infrastructure/database';
import { createMainWindow, getMainWindow } from '@/infrastructure/window/window-manager';
import { registerIpcHandlers } from '@/ipc';
import type { MainContainer } from '@/types';
import { getAppUserDataPath, getDockIconPath, isDev } from '@/utils';

/**
 * 启动主进程应用生命周期：单实例锁、数据库初始化、依赖容器装配、IPC 注册、窗口创建与退出清理。
 */
export const startMainApplication = (): void => {
  app.setAppUserModelId(isDev() ? DEV_APP_USER_MODEL_ID : PROD_APP_USER_MODEL_ID);

  const gotTheLock = app.requestSingleInstanceLock();
  if (!gotTheLock) {
    app.quit();
    return;
  }

  let workspaceReady = false;
  let container: MainContainer | undefined;

  app.on('second-instance', () => {
    if (!workspaceReady) return;
    const win = getMainWindow();
    if (win) {
      if (win.isMinimized()) win.restore();
      if (!win.isVisible()) win.show();
      win.focus();
      return;
    }
    createMainWindow();
  });

  app.whenReady().then(() => {
    try {
      initializeDatabase(getAppUserDataPath());
    } catch (error) {
      dialog.showErrorBox(
        '无法打开幕声工作区',
        error instanceof DatabaseVersionError
          ? error.message
          : '本地数据库启动失败。请检查应用数据目录的读写权限、磁盘空间和文件占用情况。原文件不会被自动删除。'
      );
      app.quit();
      return;
    }
    if (process.platform === 'darwin' && isDev()) {
      const dockIconPath = getDockIconPath();
      if (dockIconPath) {
        app.dock?.setIcon(dockIconPath);
      }
    }
    container = registerIpcHandlers();
    workspaceReady = true;
    createMainWindow();
  });

  app.once('before-quit', () => {
    container?.dispose();
  });

  app.once('will-quit', () => {
    workspaceReady = false;
    container?.dispose();
    closeDatabase();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('activate', () => {
    if (workspaceReady && BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
};
