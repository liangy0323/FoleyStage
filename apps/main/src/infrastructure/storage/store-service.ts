import Store from 'electron-store';
import type { PersistentStore } from '@/types';

let storeInstance: PersistentStore | undefined;

const getStore = (): PersistentStore => {
  storeInstance ??= new Store() as unknown as PersistentStore;
  return storeInstance;
};

/**
 * 读取用户上次关闭窗口时的 DIP 坐标。
 */
export const readWindowPlacement = (): unknown => getStore().get('windowPlacement');

/**
 * 普通窗口边界与最大化状态独立保存。
 */
export const persistWindowPlacement = (bounds: Electron.Rectangle, maximized: boolean): void => {
  getStore().set('windowPlacement', { ...bounds, maximized });
};
