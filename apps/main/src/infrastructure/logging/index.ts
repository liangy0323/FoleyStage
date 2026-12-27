import type { DiagnosticLogEntry } from '@/types';
import { writeProductionEvent, productionLogsActive } from './production';
import type { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { WorkerLike } from '@/types';
export { enableProductionLogs, flushProductionLogs, traceRendererRequest, withProductionTrace } from './production';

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
  writeProductionEvent({ ...entry, meta: options?.meta as DiagnosticLogEntry['meta'] });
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

/** 主进程代理写入子进程的受控进度，保留派发时的异步上下文。 */
export function observeWorker<T extends WorkerLike>(worker: T): T {
  if (!productionLogsActive()) return worker;
  const start = Date.now();
  let first = false;
  worker.on(
    'message',
    AsyncLocalStorage.bind((data: unknown) => {
      if (!data || typeof data !== 'object' || !('type' in data)) return;
      const elapsed = Date.now() - start;
      if (data.type === 'begin' && 'outputBudget' in data)
        logDiagnostic('worker', 'model-start', { meta: { outputBudget: data.outputBudget } });
      if (!first && data.type === 'delta') {
        first = true;
        logDiagnostic('worker', 'first-text', { meta: { firstTextMs: elapsed } });
      }
      if (data.type === 'receipt' && 'receipt' in data && data.receipt && typeof data.receipt === 'object') {
        const r = data.receipt as Record<string, unknown>;
        logDiagnostic('worker', 'receipt', {
          durationMs: elapsed,
          meta: {
            providerRequestId: r.requestId,
            inputTokens: r.input,
            outputTokens: r.output,
            reasoningTokens: r.reasoning,
            responseChars: r.visibleChars,
            finishReason: r.finishReason,
          },
        });
      }
      if (data.type === 'error' && 'code' in data)
        logDiagnostic('worker', 'error', { durationMs: elapsed, meta: { errorCode: data.code } });
    })
  );
  return worker;
}

/** 仅记录已经落库的真实回执状态，不读取 URL、正文或音色内容。 */
export function traceReceipt(db: DatabaseSync, requestId: string): void {
  if (!productionLogsActive()) return;
  try {
    const row = db
      .prepare(
        `SELECT q.work_id workId,q.episode_id episodeId,q.id quoteId,q.engine,r.segment_id segmentId,r.provider_request_id providerRequestId,r.state,r.failure_stage failureStage,r.error_code errorCode,r.wait_ms waitMs,r.headers_ms headersMs,r.download_ms downloadMs,r.save_ms saveMs,r.finished_at-r.started_at durationMs FROM requests r JOIN quotes q ON r.quote_id=q.id WHERE r.id=?`
      )
      .get(requestId);
    if (row)
      logDiagnostic('production', 'receipt', { durationMs: Number(row.durationMs), meta: { ...row, requestId } });
  } catch {
    /* 诊断读取失败不能影响落账或重新派发。 */
  }
}
