import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import type { DiagnosticLogEntry, ProductionTraceContext as Context, ProductionLogFields as Meta } from '@/types';

let storage: AsyncLocalStorage<Context> | undefined;
let directory: string | undefined;
let pending = Promise.resolve();
let backlog = 0;

export function enableProductionLogs(packaged: boolean, root: string | undefined, enabled: boolean): void {
  directory = undefined;
  storage = undefined;
  if (packaged || !root || !isAbsolute(root) || resolve(root) !== resolve(__dirname, '../../../../..')) return;
  if (enabled !== true) return;
  directory = join(root, '.log');
  storage = new AsyncLocalStorage();
}

const identifier = (value: unknown): string | undefined =>
  typeof value === 'string' && /^[\w.:@-]{1,128}$/.test(value) && !/^(?:sk-|Bearer|AKLT)/i.test(value)
    ? value
    : undefined;

export function withProductionTrace<T>(
  id: string | undefined,
  run: () => T,
  info?: { workId?: unknown; episodeId?: unknown }
): T {
  if (!storage) return run();
  const current = storage.getStore();
  return storage.run(
    {
      traceId: identifier(id) ?? current?.traceId ?? randomUUID(),
      workId: identifier(info?.workId) ?? current?.workId,
      episodeId: identifier(info?.episodeId) ?? current?.episodeId,
    },
    run
  );
}

/** 只接收业务编号、固定枚举及计数。未知键、自由文本、请求和响应内容均不落盘。 */
const labels = new Set(
  'channel workId episodeId operationId taskId jobId requestId segmentId quoteId providerRequestId runId characterId suggestedId lineId voiceId kind provider model promptVersion providerId planFormat effort engine mode state status scope phase stage step result reasonCode errorCode rule fieldKind valueType validationBefore validationAfter correction finishReason source format code failureStage origin'.split(
    ' '
  )
);
const counters = new Set(
  'step correction estimatedMs missing readMs decodeMs parseMs receivedLineIndex missingLineCount itemIndex attempt ordinal scriptRev bookRev mixRev segmentIndex totalChunks completedChunks expectedLines lineCount responseChars firstResponseMs firstTextMs outputCount sceneIndex groupIndex lineIndex itemCount errorPosition jsonRepaired layoutRepaired slot bytes size chars sourceChars manuscriptChars finalBytes totalTokens inputTokens outputTokens knownTokens missingUsage outputBudget reasoningTokens tools calls trimmedBytes changedCount flaggedCount voiceCount chapterCount episodeCount castCount refCount recordSegments reuseSegments doneEffects doneSegments effectRequests effectRetries percent total current ok found failedCount queuedCount waitMs headersMs downloadMs saveMs fileCount durationMs channels sampleRate elapsedMs progress segments reuses startOffset endOffset statusCode sourceCount received pending remixed matched retry count fieldCount'.split(
    ' '
  )
);

function safeFields(raw: Meta | undefined) {
  const meta: Meta = {};
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (labels.has(key) && typeof value === 'string' && identifier(value))
      meta[key === 'scope' ? 'jobScope' : key] = value;
    if (counters.has(key) && (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))))
      meta[key] = value;
  }
  return meta;
}

export function writeProductionEvent(entry: DiagnosticLogEntry): void {
  if (!directory || !storage || backlog >= 2048) return;
  const { timestamp, scope, event, durationMs } = entry;
  if (!identifier(scope) || !identifier(event)) return;
  if (!Number.isFinite(timestamp) || Math.abs(timestamp) > 8.64e15) return;
  const date = new Date(timestamp);
  const at = date.toISOString();
  const day = new Date(timestamp - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
  const meta = safeFields(entry.meta);
  const trace = storage.getStore();
  const failed =
    /failed|unknown|error|rejected/i.test(event) ||
    meta.ok === false ||
    !!meta.errorCode ||
    /failed|unknown|error|rejected/i.test(String(meta.state ?? meta.status ?? event));
  const record = JSON.stringify({
    at,
    level: failed ? 'error' : 'info',
    process: scope === 'worker' ? 'worker' : scope === 'renderer' ? 'renderer' : 'main',
    traceId: trace?.traceId ?? meta.operationId ?? meta.taskId ?? meta.jobId ?? randomUUID(),
    workId: trace?.workId,
    episodeId: trace?.episodeId,
    scope,
    event,
    durationMs: durationMs ?? 0,
    result: failed ? 'error' : (meta.state ?? meta.status ?? 'ok'),
    ...meta,
  });
  const dir = directory;
  backlog++;
  pending = pending
    .then(async () => {
      await mkdir(dir, { recursive: true });
      await appendFile(join(dir, day + '.jsonl'), record + '\n', 'utf8');
    })
    .catch(() => {
      /* 诊断失败不能触发业务重试。 */
    })
    .finally(() => {
      backlog--;
    });
}

export const productionLogsActive = (): boolean => !!storage;
export const flushProductionLogs = (): Promise<void> => pending;

/** 在 IPC 边界只采集已知标量，任何失败都保持原有返回及错误语义。 */
export async function traceRendererRequest<T>(channel: string, args: unknown[], handler: () => T): Promise<T> {
  if (!storage || !/^(works|episodes|studio|agent|speech|file|library|player|tasks)[-:\w]*/.test(channel))
    return handler();
  const get = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
  const outer = get(args[0]);
  const raw = channel === 'studio-tasks:start' ? get(outer.input) : outer;
  const taskId = identifier(raw.taskId ?? (channel.startsWith('studio-tasks:') ? outer.id : null));
  const positional = /^(works:(?:delete-episode|get|delete)|episodes:(?:get|open-player))$/.test(channel);
  const ids = {
    workId: raw.workId ?? (positional ? args[0] : undefined),
    episodeId: raw.episodeId ?? (positional ? args[1] : undefined),
  };
  return withProductionTrace(
    identifier(raw.operationId ?? taskId ?? raw.jobId ?? raw.requestId),
    async () => {
      const start = Date.now();
      const numeric = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
      const common = {
        channel,
        jobId: identifier(raw.jobId) ?? null,
        taskId: taskId ?? null,
        quoteId: identifier(raw.quoteId) ?? null,
        requestId: identifier(raw.requestId) ?? null,
      };
      const log = (event: string, data: Meta) =>
        writeProductionEvent({
          timestamp: Date.now(),
          scope: 'renderer',
          event,
          durationMs: Date.now() - start,
          meta: { ...common, ...data },
        });
      if (channel === 'works:import-metrics') {
        const metric = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
        log('manuscript-read', {
          mode: raw.mode === 'book' ? 'book' : 'single',
          ok: raw.ok === true,
          readMs: metric(raw.readMs),
          decodeMs: metric(raw.decodeMs),
          parseMs: metric(raw.parseMs),
          bytes: metric(raw.bytes),
          chapterCount: metric(raw.chapterCount),
        });
        return handler();
      }
      log('ipc-start', {
        workId: identifier(ids.workId) ?? null,
        episodeId: identifier(ids.episodeId) ?? null,
        characterId: identifier(raw.characterId) ?? null,
        voiceId: identifier(raw.voiceId) ?? null,
        lineId: identifier(raw.lineId) ?? null,
        segmentId: identifier(raw.segmentId) ?? null,
        episodeCount: Array.isArray(raw.parts) ? raw.parts.length : null,
        sourceChars:
          typeof raw.manuscriptText === 'string'
            ? raw.manuscriptText.length
            : typeof raw.body === 'string'
              ? raw.body.length
              : null,
        scriptRev: numeric(raw.scriptRev),
        mixRev: numeric(raw.mixRev),
        engine: identifier(raw.speechEngine ?? get(raw.work).speechEngine) ?? null,
        mode: identifier(raw.mode ?? outer.mode) ?? null,
      });
      try {
        const output = await handler();
        const result = get(output);
        const error = identifier(result.reason ?? result.code);
        const ok =
          result.ok !== false &&
          !['failed', 'paused', 'stale', 'cancelled'].includes(identifier(result.state ?? result.status) ?? '');
        log(ok ? 'ipc-complete' : 'ipc-stopped', {
          ok,
          state: identifier(result.state ?? result.status) ?? null,
          errorCode: ok ? null : (error ?? 'UNRESOLVED'),
          taskId: identifier(result.id) ?? taskId ?? null,
          jobId: identifier(result.jobId ?? raw.jobId) ?? null,
          workId: identifier(result.workId ?? get(result.work).id ?? ids.workId) ?? null,
          episodeId: identifier(result.episodeId ?? get(result.episode).id ?? ids.episodeId) ?? null,
          found: result.found === true,
          completedChunks: numeric(result.completedChunks),
          totalChunks: numeric(result.totalChunks),
          calls: numeric(get(result.usage).calls),
        });
        return output;
      } catch (error) {
        // 只允许应用代码的模块名和行列号。异常消息、用户目录和参数都不进入栈定位。
        const frame =
          error instanceof Error && typeof error.stack === 'string'
            ? error.stack.match(/[\\/](?:dist|src)[\\/]([\w./\\-]+\.[jt]s:\d+:\d+)\)?(?:\r?\n|$)/)?.[1]
            : undefined;
        log('ipc-error', {
          ok: false,
          errorCode: identifier(get(error).code) ?? 'UNHANDLED',
          origin: frame?.replace(/[\\/]/g, '.') ?? null,
        });
        throw error;
      }
    },
    ids
  );
}
