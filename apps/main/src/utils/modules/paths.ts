import path from 'node:path';
import { app } from 'electron';

import { isDev } from './env';

/**
 * 编译后的主进程根目录，由 utils/modules 返回 dist。打包后此目录位于 app.asar 内。
 */
const mainDistDirectory = path.resolve(__dirname, '../..');

/**
 * 返回 Preload 桥接入口的绝对路径。开发时使用工作区产物，打包后使用 extraResources 中的副本。
 */
export const getPreloadPath = (): string => {
  if (isDev()) {
    return path.resolve(mainDistDirectory, '../../../packages/preload/dist/index.js');
  }
  return path.join(process.resourcesPath, 'preload/index.js');
};

/**
 * 返回打包版渲染页面的绝对路径，供 BrowserWindow 通过 file 协议加载。
 */
export const getProdRendererIndexPath = (): string => {
  return path.join(process.resourcesPath, 'renderer/index.html');
};

/**
 * 拼接当前应用的用户数据路径，供主进程定位本地文件。
 *
 * @param segments 追加到 userData 目录下的相对路径片段。
 * @returns 归一化后的绝对路径。
 */
export const getAppUserDataPath = (...segments: string[]): string => {
  return path.join(app.getPath('userData'), ...segments);
};
