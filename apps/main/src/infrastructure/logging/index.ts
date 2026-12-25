import type { DiagnosticLogEntry } from '@/types';

const MAX_RECENT_LOGS = 200;
const recentEntries: DiagnosticLogEntry[] = [];

const SENSITIVE_KEY = /(api[-_]?key|secret|token|authorization|password|cookie|sealed|audio|base64|body|manuscript)/i;

const sanitizeMeta = (raw?: Record<string, unknown>): Record<string, string | number | boolean | null> | undefined => {
  if (!raw) return undefined;
  const clean: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (SENSITIVE_KEY.test(key)) continue;
    if (value === null || typeof value === 'boolean' || typeof value === 'number') {
      clean[key] = value;
    } else if (typeof value === 'string') {
      clean[key] = value.length > 240 ? value.slice(0, 240) + '…' : value;
    }
  }
  return Object.keys(clean).length ? clean : undefined;
};

/**
 * 记录一条脱敏的阶段或耗时诊断事件，默认仅保留在进程内有界环形缓冲中。
 */
export const logDiagnostic = (
  scope: string,
  event: string,
  options?: { durationMs?: number; meta?: Record<string, unknown> }
): DiagnosticLogEntry => {
  const entry: DiagnosticLogEntry = {
    timestamp: Date.now(),
    scope,
    event,
    ...(options?.durationMs !== undefined ? { durationMs: Math.max(0, Math.round(options.durationMs)) } : {}),
    ...(options?.meta ? { meta: sanitizeMeta(options.meta) } : {}),
  };
  recentEntries.push(entry);
  if (recentEntries.length > MAX_RECENT_LOGS) {
    recentEntries.splice(0, recentEntries.length - MAX_RECENT_LOGS);
  }
  return entry;
};

/**
 * 返回进程内最近保留的脱敏诊断记录副本，供测试或故障排查读取。
 */
export const readRecentDiagnostics = (scope?: string): DiagnosticLogEntry[] => {
  const filtered = scope ? recentEntries.filter((item) => item.scope === scope) : recentEntries;
  return filtered.map((item) => ({ ...item, ...(item.meta ? { meta: { ...item.meta } } : {}) }));
};

/**
 * 清空内存诊断缓冲（仅用于隔离测试）。
 */
export const clearDiagnostics = (): void => {
  recentEntries.length = 0;
};
