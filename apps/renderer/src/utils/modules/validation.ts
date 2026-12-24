import { DEFAULT_WORKSPACE_ROOT } from '@/constants';

/**
 * 校验字符串是否为有效的 HTTP 或 HTTPS 地址（供接口地址与网络代理校验共用）
 */
export const isValidHttpUrl = (raw: string): boolean => {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
};

/**
 * 规范化工作根目录路径：去除首尾空白及末尾多余路径分隔符，清空时回退默认目录
 */
export const normalizeWorkspaceRoot = (raw: string): string => {
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_WORKSPACE_ROOT;
  // 保留 Windows 盘符根目录如 D:\ 或 POSIX 根目录 /
  if (/^[a-zA-Z]:[\\/]+$/.test(trimmed)) {
    return `${trimmed.slice(0, 2)}\\`;
  }
  if (/^\/+$/.test(trimmed)) {
    return '/';
  }
  return trimmed.replace(/[\\/]+$/, '') || DEFAULT_WORKSPACE_ROOT;
};

/**
 * 格式化缓存字节数为可读容量文本
 */
export const formatStorageSize = (bytes: number): string => {
  const safe = Math.max(0, bytes);
  if (safe === 0) return '0 MB';
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  if (safe < 1024 * 1024 * 1024) return `${(safe / (1024 * 1024)).toFixed(1)} MB`;
  return `${(safe / (1024 * 1024 * 1024)).toFixed(2)} GB`;
};
