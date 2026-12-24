import { existsSync } from 'node:fs';
import path from 'node:path';
import { app } from 'electron';

import { isDev } from './env';

/**
 * 编译后的主进程根目录，由 utils/modules 返回 dist。打包后此目录位于 app.asar 内。
 */
const mainDistDirectory = path.resolve(__dirname, '../..');

/**
 * 开发和打包使用同一主进程编译产物，独立进程按需启动。
 */
export const getAgentWorkerPath = (): string => path.join(mainDistDirectory, 'agent/worker.js');

/**
 * 返回品牌图标所在目录：开发态读取仓库 resources/brand，打包后读取 extraResources/brand。
 */
const getBrandAssetsDirectory = (): string => {
  if (isDev()) {
    return path.resolve(mainDistDirectory, '../../../resources/brand');
  }
  return path.join(process.resourcesPath, 'brand');
};

/**
 * 返回 Electron 原生窗口与任务栏使用的应用图标路径。
 * Windows 优先使用多尺寸 `.ico` 保障不同 DPI 下任务栏与通知图标清晰，其余平台使用 1024px `.png`。
 */
export const getAppIconPath = (): string | undefined => {
  const dir = getBrandAssetsDirectory();
  const candidates =
    process.platform === 'win32'
      ? [path.join(dir, 'foleystage.ico'), path.join(dir, 'foleystage.png')]
      : [path.join(dir, 'foleystage.png')];
  return candidates.find((candidate) => existsSync(candidate));
};

/**
 * 返回 macOS 开发态 Dock 使用的 1024×1024 透明 PNG 图标路径。
 */
export const getDockIconPath = (): string | undefined => {
  const pngPath = path.join(getBrandAssetsDirectory(), 'foleystage.png');
  return existsSync(pngPath) ? pngPath : undefined;
};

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
