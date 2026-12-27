import { BrowserWindow, dialog, nativeTheme, screen, shell } from 'electron';
import { IPC_CHANNELS, SPEECH_PRICE_LINKS, SPEECH_SETUP_LINKS, WINDOW_BACKGROUND_COLOR } from '@foleystage/shared';
import type { WindowCloseGuardReason, WindowState } from '@foleystage/shared';

import { productionLogsActive } from '@/infrastructure/logging/production';
import type { WindowCloseGuardState } from '@/types';
import { persistWindowPlacement, readWindowPlacement } from '@/infrastructure/storage/store-service';
import {
  buildNativeCloseGuardCopy,
  DEV_RENDERER_URL,
  getAppIconPath,
  getPreloadPath,
  getProdRendererIndexPath,
  isDev,
  isTrustedRendererUrl,
  restoreWindowPlacement,
  resolveWindowCloseGuard,
} from '@/utils';

/**
 * 持有当前主窗口的引用，窗口关闭时清空，以便应用重新激活时创建新窗口。
 */
let mainWindow: BrowserWindow | null = null;
const closeGuards = new WeakMap<BrowserWindow, WindowCloseGuardState>();

const ensureCloseGuard = (win: BrowserWindow): WindowCloseGuardState => {
  let state = closeGuards.get(win);
  if (!state) {
    state = { reason: 'none', rendererReady: false, allowBusyClose: false, promptingNative: false };
    closeGuards.set(win, state);
  }
  return state;
};

/**
 * 同步渲染进程上报的任务状态及关闭确认订阅状态。
 */
export const setWindowCloseGuard = (
  win: BrowserWindow,
  reason: WindowCloseGuardReason | undefined,
  hasListener: boolean
): void => {
  const state = ensureCloseGuard(win);
  if (reason !== undefined) state.reason = reason;
  state.rendererReady = hasListener;
};

/**
 * 用户确认中断忙碌任务后，放行本次窗口关闭并触发真实退出流程。
 */
export const confirmWindowClose = (win: BrowserWindow): void => {
  if (win.isDestroyed()) return;
  const state = ensureCloseGuard(win);
  state.allowBusyClose = true;
  win.close();
};

/**
 * 返回当前主窗口。应用尚未创建窗口或窗口已关闭时返回 null。
 */
export const getMainWindow = (): BrowserWindow | null => mainWindow;

/**
 * 读取 Electron 的真实窗口状态，使标题栏按钮与系统操作保持一致。
 */
export const getWindowState = (win: BrowserWindow): WindowState => ({
  isMaximized: win.isMaximized(),
  isAlwaysOnTop: win.isAlwaysOnTop(),
});

/** 仅允许工作台主文档请求麦克风。摄像头、混合权限和子框架一律拒绝。 */
export const configureWindowPermissions = (win: BrowserWindow): void => {
  const trusted = (
    sender: Electron.WebContents | null,
    details: { isMainFrame: boolean; requestingUrl?: string }
  ): boolean =>
    !win.isDestroyed() &&
    sender === win.webContents &&
    details.isMainFrame &&
    isTrustedRendererUrl(sender.getURL()) &&
    isTrustedRendererUrl(details.requestingUrl ?? '');
  win.webContents.session.setPermissionRequestHandler((sender, permission, callback, details) => {
    callback(
      permission === 'clipboard-sanitized-write' ||
        (permission === 'media' &&
          trusted(sender, details) &&
          'mediaTypes' in details &&
          details.mediaTypes?.length === 1 &&
          details.mediaTypes[0] === 'audio')
    );
  });
  win.webContents.session.setPermissionCheckHandler(
    (sender, permission, _origin, details) =>
      permission === 'clipboard-sanitized-write' ||
      (permission === 'media' && details.mediaType === 'audio' && trusted(sender, details))
  );
};

/**
 * 创建并登记主窗口，页面准备好后再显示以避免启动白屏。
 */
export const createMainWindow = (): BrowserWindow => {
  nativeTheme.themeSource = 'dark';

  const { maximized, ...placement } = restoreWindowPlacement(
    readWindowPlacement(),
    screen.getPrimaryDisplay().workArea,
    screen.getAllDisplays().map((display) => display.workArea)
  );
  const appIconPath = getAppIconPath();
  const win = new BrowserWindow({
    title: 'FoleyStage',
    ...placement,
    frame: false,
    ...(appIconPath ? { icon: appIconPath } : {}),
    backgroundColor: WINDOW_BACKGROUND_COLOR,
    show: false,
    webPreferences: {
      preload: getPreloadPath(),
      additionalArguments: productionLogsActive() ? ['--foley-production-log'] : [],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (process.platform === 'win32') {
    const { x, y, width, height } = placement;
    win.setBounds({ x, y, width, height });
    const actual = win.getBounds();
    if (actual.width !== width || actual.height !== height) {
      win.setBounds({ x, y, width: width + (width - actual.width), height: height + (height - actual.height) });
    }
  }

  configureWindowPermissions(win);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (
      isTrustedRendererUrl(win.webContents.getURL()) &&
      ([...Object.values(SPEECH_PRICE_LINKS), ...Object.values(SPEECH_SETUP_LINKS)].some((link) => link === url) ||
        /^https:\/\/(?:t\.shuqi\.com\/cover\/\d+|www\.zongheng\.com\/detail\/\d+|books\.google\.com\/books\?id=[\w-]+|openlibrary\.org\/works\/OL\d+W)$/.test(
          url
        ))
    ) {
      void shell.openExternal(url).catch(() => dialog.showErrorBox('无法打开官方页面', '请检查默认浏览器设置。'));
    }
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event) => {
    if (!isTrustedRendererUrl(event.url)) event.preventDefault();
  });
  win.webContents.on('will-redirect', (event) => {
    if (!isTrustedRendererUrl(event.url)) event.preventDefault();
  });

  const guard = ensureCloseGuard(win);
  const detachPage = (): void => {
    guard.rendererReady = false;
    guard.allowBusyClose = false;
  };
  win.webContents.on('did-start-navigation', (navigation) => {
    if (navigation.isMainFrame && !navigation.isSameDocument) detachPage();
  });
  win.webContents.on('render-process-gone', detachPage);
  let isResponsive = true;
  win.on('unresponsive', () => {
    isResponsive = false;
  });
  win.on('responsive', () => {
    isResponsive = true;
  });
  win.on('close', (event) => {
    const action = resolveWindowCloseGuard(
      guard.reason,
      guard.allowBusyClose,
      guard.rendererReady && isResponsive && !win.webContents.isDestroyed()
    );
    if (action !== 'allow') {
      event.preventDefault();
      if (guard.promptingNative) return;
      if (win.isMinimized()) win.restore();
      if (!win.isVisible()) win.show();
      win.focus();
      if (action === 'renderer') {
        win.webContents.send(IPC_CHANNELS.WINDOW_CLOSE_REQUESTED, guard.reason);
        return;
      }
      guard.promptingNative = true;
      const copy = buildNativeCloseGuardCopy();
      void dialog
        .showMessageBox(win, {
          type: 'warning',
          title: copy.title,
          message: copy.message,
          detail: copy.detail,
          buttons: [copy.cancelLabel, copy.confirmLabel],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        })
        .then(({ response }) => {
          if (response === 1) confirmWindowClose(win);
        })
        .catch((error: unknown) => console.error('无法显示关闭确认框。', error))
        .finally(() => {
          guard.promptingNative = false;
        });
      return;
    }
    persistWindowPlacement(win.getNormalBounds(), win.isMaximized());
  });

  const sendWindowState = (): void => {
    if (!win.webContents.isDestroyed()) {
      win.webContents.send(IPC_CHANNELS.WINDOW_STATE_CHANGED, getWindowState(win));
    }
  };
  win.on('maximize', sendWindowState);
  win.on('unmaximize', sendWindowState);
  win.on('always-on-top-changed', sendWindowState);

  if (isDev()) {
    void win.loadURL(DEV_RENDERER_URL);
  } else {
    void win.loadFile(getProdRendererIndexPath());
  }

  win.once('ready-to-show', () => {
    if (maximized) win.maximize();
    win.show();
  });

  if (isDev()) {
    win.webContents.openDevTools({ mode: 'detach' });
  }

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  mainWindow = win;
  return win;
};
