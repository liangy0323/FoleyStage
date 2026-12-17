import { app, BrowserWindow } from 'electron';

import { DEV_APP_USER_MODEL_ID, PROD_APP_USER_MODEL_ID } from '@/constants';
import { createMainWindow, getMainWindow } from '@/core/window-manager';
import { registerIpcHandlers } from '@/ipc';
import { isDev } from '@/utils';

app.setAppUserModelId(isDev() ? DEV_APP_USER_MODEL_ID : PROD_APP_USER_MODEL_ID);

const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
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
    registerIpcHandlers();
    createMainWindow();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
}
