import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { DEV_RENDERER_URL, isDev } from './env';
import { getProdRendererIndexPath } from './paths';

/**
 * 归一化本地文件 URL：解析符号链接并在 Windows 上统一大小写，避免盘符或目录映射差异导致误拒。
 */
const normalizeFileHref = (href: string): string => {
  return process.platform === 'win32' ? href.toLowerCase() : href;
};

/**
 * 获取打包版渲染入口对应的权威 file URL（支持符号链接安装目录）。
 */
const getTrustedProdIndexHref = (): string => {
  const indexPath = getProdRendererIndexPath();
  try {
    return normalizeFileHref(pathToFileURL(realpathSync(indexPath)).href);
  } catch {
    return normalizeFileHref(pathToFileURL(indexPath).href);
  }
};

/**
 * 识别当前运行模式的工作台地址，供导航与 IPC 共用。
 *
 * @param value Chromium 提供的目标或发送页面地址。
 * @returns 开发期允许约定的本机来源，打包版仅允许附带路由哈希的渲染入口文件。
 */
export const isTrustedRendererUrl = (value: string): boolean => {
  if (!URL.canParse(value)) return false;

  const url = new URL(value);
  if (isDev()) {
    return (
      url.protocol === 'http:' && url.origin === new URL(DEV_RENDERER_URL).origin && !url.username && !url.password
    );
  }

  if (url.protocol !== 'file:') return false;
  url.hash = '';
  const candidate = normalizeFileHref(url.href);
  return (
    candidate === getTrustedProdIndexHref() ||
    candidate === normalizeFileHref(pathToFileURL(getProdRendererIndexPath()).href)
  );
};
