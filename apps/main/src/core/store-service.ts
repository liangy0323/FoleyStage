import Store from 'electron-store';
import type { ThemeMode } from '@foleystage/shared';

import type { PersistentStore } from '@/types';

/**
 * electron-store 单例，非敏感用户偏好保存在应用 userData 下的 config.json。
 */
const store = new Store() as unknown as PersistentStore;

/**
 * 读取用户上次关闭窗口时的 DIP 坐标。
 */
export const readWindowPlacement = (): unknown => store.get('windowPlacement');

/**
 * 普通窗口边界与最大化状态独立保存。
 */
export const persistWindowPlacement = (bounds: Electron.Rectangle, maximized: boolean): void => {
  store.set('windowPlacement', { ...bounds, maximized });
};

/**
 * 供冷启动与主题切换共用的偏好键。
 */
const THEME_STORE_KEY = 'themeMode';

/**
 * 读取主题偏好原值，交由主题服务判断缺失或旧数据是否可用。
 */
export const readThemeMode = (): unknown => store.get(THEME_STORE_KEY);

/**
 * 将校验过的桌面主题同步写入本地偏好。写入异常由主题请求的调用方处理。
 *
 * @param mode 当前选定的主题。
 */
export const persistThemeMode = (mode: ThemeMode): void => {
  store.set(THEME_STORE_KEY, mode);
};
