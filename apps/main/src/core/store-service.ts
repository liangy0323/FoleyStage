import Store from 'electron-store';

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
