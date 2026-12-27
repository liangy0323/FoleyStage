import { cleanManuscript } from '@foleystage/shared';
import type { AgentUsage } from '@foleystage/shared';
import type { DatabaseSync } from 'node:sqlite';
import { buildManuscriptCleanContext } from '@/agent/context';
import { validateManuscriptCleanOutput } from '@/agent/prompts';
import { eventSchema } from '@/agent/runtime/protocol';
import { logDiagnostic } from '@/infrastructure/logging';
import type {
  AgentTask,
  ChatConnection,
  ContextMeta,
  EpisodePlanFormat,
  Receipt,
  WorkerJsonCallResult,
  WorkerLike,
} from '@/types';

export const reasonMessage = (code: string | null | undefined): string => {
  switch (code) {
    case 'CONFIG':
      return '请核对聊天模型 ID、接口地址和模型支持的参数。原稿和已完成的进度已保留。';
    case 'AUTH':
      return '当前聊天模型鉴权失败，请检查设置中的 API Key 与接口地址后重试。';
    case 'LIMIT':
      return '当前模型服务请求受限或额度不足，请稍后重试。';
    case 'TIMEOUT':
      return '模型响应超时，已完成进度与原稿已保留，可点击继续重试。';
    case 'NETWORK':
      return '连接聊天模型服务失败，请检查网络或代理设置后重试。';
    case 'INCOMPLETE_COVERAGE':
      return '检测到本集存在遗漏场景或演播内容不完整，未发布残缺剧本，请重试。';
    case 'INVALID_OUTPUT':
      return '模型返回结构未通过核对，已保留原稿，请重试。';
    case 'STOP':
      return '已停止本集准备，原稿与已完成进度已保留。';
    case 'PROCESS_EXIT':
      return '准备进程意外中断，已完成进度与原稿已保留，可继续从断点恢复。';
    case 'BUDGET':
      return '已缩短分段，模型仍未完整返回。已保留进度，请降低思考强度或更换模型后继续。';
    case 'STALE':
      return '本集原稿或任务状态已变化，请重新开始准备。';
    default:
      return '本集准备未完成，已保留原稿，请重试。';
  }
};

export const emptyUsage = (): AgentUsage => ({ knownTokens: 0, missing: 0, calls: 0, tools: 0 });

export const readRunUsage = (db: DatabaseSync, runId: string): AgentUsage => {
  const row = db
    .prepare(
      `SELECT coalesce(sum(total_tokens), 0) AS knownTokens,
              count(*) FILTER (WHERE kind IN ('model','summary') AND total_tokens IS NULL) AS missing,
              count(*) FILTER (WHERE kind IN ('model','summary')) AS calls,
              count(*) FILTER (WHERE kind = 'tool') AS tools
       FROM ai_steps WHERE run_id = ?`
    )
    .get(runId);
  return {
    knownTokens: Number(row?.knownTokens ?? 0),
    missing: Number(row?.missing ?? 0),
    calls: Number(row?.calls ?? 0),
    tools: Number(row?.tools ?? 0),
  };
};

export const runWorkerJsonCall = async (
  launch: () => WorkerLike,
  connection: ChatConnection,
  kind: 'cast' | 'prepare' | 'director' | 'cleanup',
  context: string,
  signal: AbortSignal,
  timeoutMs: number,
  onStage?: (phase: 'thinking' | 'streaming', delta?: string) => void,
  options?: {
    planFormat?: EpisodePlanFormat;
    promptVersion?: string;
    contextMeta?: ContextMeta;
  }
): Promise<WorkerJsonCallResult> => {
  const startedAt = Date.now();
  if (signal.aborted) {
    return { ok: false, code: 'STOP', receipt: null, firstResponseMs: null, totalMs: 0 };
  }

  return new Promise((resolve) => {
    let settled = false;
    let lastReceipt: Receipt | null = null;
    let notifiedStreaming = false;
    let firstResponseMs: number | null = null;
    let worker: WorkerLike;
    try {
      worker = launch();
    } catch {
      resolve({
        ok: false,
        code: 'PROCESS_EXIT',
        receipt: null,
        firstResponseMs: null,
        totalMs: Date.now() - startedAt,
      });
      return;
    }

    const done = (
      outcome:
        | { ok: true; text: string; receipt: Receipt }
        | {
            ok: false;
            code: 'CONFIG' | 'AUTH' | 'LIMIT' | 'NETWORK' | 'TIMEOUT' | 'INVALID_OUTPUT' | 'STOP' | 'BUDGET' | 'PROCESS_EXIT';
            receipt: Receipt | null;
          }
    ) => {
      if (settled) return;
      settled = true;
      const totalMs = Math.max(0, Date.now() - startedAt);
      clearTimeout(watchdog);
      signal.removeEventListener('abort', onAbort);
      try {
        if (!outcome.ok && (outcome.code === 'STOP' || outcome.code === 'TIMEOUT')) {
          worker.postMessage({ type: 'stop' });
          setTimeout(() => {
            try {
              worker.kill();
            } catch {
              /* 忽略已退出进程 */
            }
          }, 150);
        } else {
          worker.kill();
        }
      } catch {
        /* 忽略已退出进程 */
      }
      logDiagnostic('agent', `worker:${kind}:${outcome.ok ? 'ok' : outcome.code}`, {
        durationMs: totalMs,
        meta: {
          kind,
          effort: connection.effort,
          providerRequestId: outcome.receipt?.requestId,
          finishReason: outcome.receipt?.finishReason,
          outputTokens: outcome.receipt?.output,
          reasoningTokens: outcome.receipt?.reasoning,
          responseChars: outcome.receipt?.visibleChars,
          provider: connection.provider,
          model: connection.model,
          promptVersion: options?.promptVersion ?? null,
          planFormat: options?.planFormat ?? null,
          firstResponseMs,
          finalBytes: options?.contextMeta?.finalBytes ?? Buffer.byteLength(context, 'utf8'),
          trimmed: options?.contextMeta?.trimmedSections.join(',') ?? '',
          totalTokens: outcome.receipt?.total ?? null,
          errorCode: outcome.ok ? null : outcome.code,
        },
      });
      resolve({ ...outcome, firstResponseMs, totalMs });
    };

    const onAbort = () => done({ ok: false, code: 'STOP', receipt: lastReceipt });
    signal.addEventListener('abort', onAbort, { once: true });

    const watchdog = setTimeout(() => done({ ok: false, code: 'TIMEOUT', receipt: lastReceipt }), timeoutMs + 3000);

    worker.once('exit', () =>
      done({ ok: false, code: signal.aborted ? 'STOP' : 'PROCESS_EXIT', receipt: lastReceipt })
    );
    worker.once('error', () => done({ ok: false, code: 'PROCESS_EXIT', receipt: lastReceipt }));
    worker.on('message', (data: unknown) => {
      if (settled) return;
      const parsed = eventSchema.safeParse(data);
      if (!parsed.success) {
        done({ ok: false, code: 'INVALID_OUTPUT', receipt: lastReceipt });
        return;
      }
      const event = parsed.data;
      if (event.type === 'thinking') {
        firstResponseMs ??= Math.max(0, Date.now() - startedAt);
        onStage?.('thinking');
      } else if (event.type === 'delta' && (kind === 'prepare' || !notifiedStreaming)) {
        firstResponseMs ??= Math.max(0, Date.now() - startedAt);
        notifiedStreaming = true;
        onStage?.('streaming', event.text);
      } else if (event.type === 'receipt') {
        lastReceipt = event.receipt;
      } else if (event.type === 'complete') {
        done({
          ok: true,
          text: event.text,
          receipt: lastReceipt ?? { input: null, output: null, total: null, requestId: null },
        });
      } else if (event.type === 'error') {
        const mapped = event.code === 'REPEATED_TOOL' ? 'INVALID_OUTPUT' : event.code;
        done({ ok: false, code: mapped, receipt: lastReceipt });
      }
    });

    const task: AgentTask = {
      type: 'start',
      kind,
      ...(options?.planFormat ? { planFormat: options.planFormat } : {}),
      ...(options?.promptVersion ? { promptVersion: options.promptVersion } : {}),
      context,
      connection: {
        provider: connection.provider,
        model: connection.model,
        effort: connection.effort,
        baseUrl: connection.baseUrl,
        apiKey: connection.apiKey,
        proxyUrl: connection.proxyUrl,
      },
      budget: {
        steps: 1,
        tools: 0,
        tokens: kind === 'prepare' || kind === 'director' ? 128000 : kind === 'cast' ? 96000 : 64000,
        timeout: timeoutMs,
      },
    };
    worker.postMessage(task);
  });
};

/**
 * 仅在用户启动模型任务后复核候选噪声行。模型只能选择行号，不能重写原文。
 */
export const reviewNoise = async (
  texts: string[],
  launch: () => WorkerLike,
  config: ChatConnection,
  signal: AbortSignal,
  onStart?: (meta: { promptVersion: string; contextMeta: ContextMeta }) => void,
  onDone?: (receipt: Receipt | null, error?: string, firstResponseMs?: number | null) => void
): Promise<string[]> => {
  const candidates = [...new Set(texts.flatMap((text) => cleanManuscript(text).candidates))].slice(0, 40);
  if (!candidates.length || signal.aborted) return [];
  const built = buildManuscriptCleanContext(candidates.map((text, index) => ({ index, text })));
  onStart?.({ promptVersion: built.promptVersion, contextMeta: built.meta });
  let receipt: Receipt | null = null;
  let error: string | undefined;
  let firstResponseMs: number | null = null;
  try {
    const reply = await runWorkerJsonCall(launch, config, 'cleanup', built.payload, signal, 30_000, undefined, {
      promptVersion: built.promptVersion,
      contextMeta: built.meta,
    });
    receipt = reply.receipt;
    firstResponseMs = reply.firstResponseMs;
    if (!reply.ok) {
      error = reply.code;
      return [];
    }
    const validated = validateManuscriptCleanOutput(reply.text, candidates.length);
    if (!validated.ok) {
      error = 'INVALID_OUTPUT';
      return [];
    }
    return validated.data.remove.map((i) => candidates[i]);
  } catch {
    error = 'INVALID_OUTPUT';
    return [];
  } finally {
    onDone?.(receipt, error, firstResponseMs);
  }
};
