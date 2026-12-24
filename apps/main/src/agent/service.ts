import type { DatabaseSync } from 'node:sqlite';
import type { AgentProgress, AgentRef, AgentResult } from '@foleystage/shared';
import type { SettingsService } from '@/core/settings-service';
import { SettingsError } from '@/core/settings-validation';
import { AgentLedger, digest } from './ledger';
import { eventSchema, refSchema, requestSchema } from './protocol';
import type { AgentTask } from '@/types';

/**
 * 主进程负责生命周期、步骤入库和工具授权。每次执行懒启动独立进程，停止后旧进程无写入权。
 */
export class AgentService {
  private jobs = new Map<
    string,
    { hash: string; attempt: number; workId?: string; stop: () => void; result: Promise<AgentResult> }
  >();
  private temporary = new Map<string, { hash: string; result: AgentResult }>();
  constructor(
    private db: DatabaseSync,
    private settings: Pick<SettingsService, 'chatConnection'>,
    private launch: () => Electron.UtilityProcess
  ) {}

  stop(input: unknown): boolean {
    const parsed = refSchema.safeParse(input);
    if (!parsed.success) return false;
    const job = this.jobs.get(parsed.data.operationId);
    if (!job || job.attempt !== parsed.data.attempt) return false;
    job.stop();
    return true;
  }

  stopByWork(workId: string): void {
    for (const job of this.jobs.values()) {
      if (job.workId === workId) job.stop();
    }
  }

  dispose() {
    for (const job of this.jobs.values()) job.stop();
    this.temporary.clear();
  }

  /**
   * 作者原话只从本剧对话表还原。返回时校验旧数据，继续时再按原配置和基线校验。
   */
  pending(workId: unknown) {
    if (typeof workId !== 'string' || !workId.trim() || workId.length > 160) throw new Error('INVALID_WORK');
    const rows = this.db
      .prepare(
        `SELECT r.id,r.attempt,r.base_json,c.body FROM ai_runs r
      JOIN conversation c ON c.work_id=r.work_id AND c.id=r.id||'/ask' AND c.speaker='author'
      WHERE r.work_id=? AND r.state='paused' AND r.kind='discussion' ORDER BY r.updated_at DESC`
      )
      .all(workId);
    return rows.map((row) => {
      const base = JSON.parse(String(row.base_json));
      const input = requestSchema.parse({
        kind: 'discussion',
        workId,
        request: row.body,
        operationId: row.id,
        providerId: base.modelConfigId,
        model: base.model,
        effort: base.effort,
      });
      return { input, attempt: Number(row.attempt) };
    });
  }

  async run(raw: unknown, report: (event: AgentProgress) => void, previous?: number): Promise<AgentResult> {
    const parsed = requestSchema.safeParse(raw);
    if (!parsed.success || (previous !== undefined && (!Number.isSafeInteger(previous) || previous < 1)))
      throw new Error('任务参数无效。');
    const input = parsed.data;
    const hash = digest(input);
    const id = input.operationId;
    const duplicate = this.jobs.get(id) ?? this.temporary.get(id);
    if (duplicate) {
      if (duplicate.hash !== hash || previous !== undefined) throw new Error('操作编号已被使用。');
      return duplicate.result;
    }
    if (this.jobs.size >= 4) throw new Error('请稍候再发起新的 AI 任务。');
    const ledger = new AgentLedger(this.db, input, previous);
    const ref: AgentRef = { operationId: id, attempt: ledger.attempt };
    const cached = ledger.existing();
    if (cached) return cached;
    let resolve!: (result: AgentResult) => void;
    const promise = new Promise<AgentResult>((settle) => {
      resolve = settle;
    });
    let worker: Electron.UtilityProcess | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let phase: AgentProgress['phase'] = 'model';
    let completed = 0;
    let done = false;
    const progress = (status: AgentProgress['status'], delta?: string) => {
      report({ ...ref, phase, status, completed, total: null, delta });
    };
    const finish = (state: AgentResult['state'], reason: string, text?: string) => {
      if (done) return;
      try {
        ledger.finish(state, state === 'succeeded' ? null : reason, text);
      } catch (error) {
        state = error instanceof Error && error.message === 'STALE' ? 'stale' : 'failed';
        reason = state === 'stale' ? 'STALE' : 'STORAGE';
        try {
          ledger.finish(state, reason);
        } catch {
          /* 作品被删除后级联记录已不存在 */
        }
      }
      done = true;
      clearTimeout(watchdog);
      this.jobs.delete(id);
      if (worker) {
        const child = worker;
        if (state === 'cancelled' || reason === 'TIMEOUT') {
          child.postMessage({ type: 'stop' });
          const reap = setTimeout(() => child.kill(), 300);
          child.once('exit', () => clearTimeout(reap));
        } else child.kill();
      }
      const common = { ...ref, usage: ledger.usage };
      const result: AgentResult =
        state === 'succeeded' ? { ...common, state, text: text! } : { ...common, state, reason };
      if (input.kind === 'voice_prompt') {
        if (this.temporary.size >= 32) this.temporary.delete(this.temporary.keys().next().value!);
        this.temporary.set(id, { hash, result });
      }
      resolve(result);
      progress(state === 'succeeded' ? 'succeeded' : state === 'cancelled' ? 'cancelled' : 'failed');
    };
    this.jobs.set(id, {
      hash,
      result: promise,
      attempt: ledger.attempt,
      workId: 'workId' in input ? input.workId : undefined,
      stop: () => finish('cancelled', 'STOP'),
    });
    const fail = (code: string) =>
      finish(
        code === 'STALE'
          ? 'stale'
          : input.kind === 'discussion' && ['TIMEOUT', 'PROCESS_EXIT', 'NETWORK', 'LIMIT'].includes(code)
            ? 'paused'
            : 'failed',
        code
      );
    try {
      const config = await this.settings.chatConnection(previous === undefined ? undefined : input.providerId);
      if (done) return promise;
      const { provider, model, effort, baseUrl, apiKey, proxyUrl } = config;
      if (input.providerId !== config.id || input.model !== model || effort !== input.effort || !config.configured) {
        fail('MODEL_CHANGED');
        return promise;
      }
      const task: AgentTask = {
        type: 'start',
        kind: input.kind,
        context: ledger.begin(config),
        connection: { provider, model, effort, baseUrl, apiKey, proxyUrl },
        budget:
          input.kind === 'discussion'
            ? { steps: 5, tools: 8, tokens: 96000, timeout: 120000 }
            : { steps: 1, tools: 0, tokens: 32000, timeout: 90000 },
      };
      const child = this.launch();
      worker = child;
      const firstCall = ledger.usage.calls;
      const firstTool = ledger.usage.tools;
      watchdog = setTimeout(() => fail('TIMEOUT'), task.budget.timeout + 3000);
      child.once('exit', () => fail('PROCESS_EXIT'));
      child.once('error', () => fail('PROCESS_EXIT'));
      child.on('message', (data: unknown) => {
        if (done) return;
        try {
          const parsedEvent = eventSchema.safeParse(data);
          if (!parsedEvent.success) return fail('INVALID_OUTPUT');
          const event = parsedEvent.data;
          switch (event.type) {
            case 'begin': {
              const calls = ledger.usage.calls - firstCall;
              if (
                event.phase === 'summary'
                  ? task.kind !== 'discussion' || calls !== task.budget.steps || ledger.usage.tools === firstTool
                  : calls >= task.budget.steps
              )
                return fail('BUDGET');
              phase = event.phase;
              ledger.startCall(phase);
              progress('running');
              break;
            }
            case 'thinking':
              progress('thinking');
              break;
            case 'delta':
              progress('streaming', event.text);
              break;
            case 'receipt':
              ledger.record(event.receipt, event.failed);
              if (!event.failed) completed++;
              break;
            case 'read': {
              if (ledger.usage.tools - firstTool >= task.budget.tools) return fail('BUDGET');
              phase = 'tool';
              progress('running');
              const content = ledger.read(event.input);
              child.postMessage({ type: 'data', seq: event.seq, content });
              phase = 'model';
              break;
            }
            case 'complete':
              if (!completed) return fail('INVALID_OUTPUT');
              finish('succeeded', '', event.text);
              break;
            case 'error':
              fail(event.code);
              break;
          }
        } catch (error) {
          fail(error instanceof Error && error.message === 'STALE' ? 'STALE' : 'STORAGE');
        }
      });
      child.postMessage(task);
    } catch (error) {
      fail(
        error instanceof SettingsError
          ? 'CONFIG'
          : error instanceof Error && error.message === 'STALE'
            ? 'STALE'
            : 'START_FAILED'
      );
    }
    return promise;
  }
}
