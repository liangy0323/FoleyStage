import { app } from 'electron';

import { DEFAULT_RENDERER_DEV_PORT } from '@/constants';

/**
 * Electron 从项目目录启动时返回 true，用于选择开发服务器与工作区资源。
 */
export const isDev = (): boolean => !app.isPackaged;

/**
 * 开发窗口加载的 Rsbuild 地址。启动脚本会将选定的端口写入 RENDERER_DEV_PORT。
 */
export const DEV_RENDERER_URL = `http://localhost:${process.env.RENDERER_DEV_PORT || DEFAULT_RENDERER_DEV_PORT}`;
