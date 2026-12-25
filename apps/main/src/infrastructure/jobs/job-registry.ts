import { randomUUID } from 'node:crypto';
import type {
  JobEventRecord,
  JobHandle,
  JobRegistryService,
  JobRunnerOutcome,
  JobSnapshot,
  JobSpec,
  JobStatus,
} from '@/types';

const isActiveStatus = (status: JobStatus): boolean => status === 'running' || status === 'stopping';

/**
 * 主进程通用后台任务注册表：负责稳定 ID、状态投影、单调序号进度广播、按归属查询与取消。
 * 跨应用重启的持久恢复由业务模块依赖 SQLite 记录驱动，本模块仅管理进程内活跃执行生命周期。
 */
export const createJobRegistry = (): JobRegistryService => {
  const entries = new Map<
    string,
    {
      snapshot: JobSnapshot;
      controller: AbortController;
      cancelReason?: string;
    }
  >();
  const listeners = new Set<{
    filter: { id?: string; ownerKey?: string; kind?: string };
    listener: (event: JobEventRecord) => void;
  }>();
  // 仅保留最近的终态供调用方回查，历史任务由业务表负责。
  const finishedIds: string[] = [];
  let disposed = false;

  const cloneSnapshot = <TMeta = Record<string, unknown>>(snapshot: JobSnapshot): JobSnapshot<TMeta> => ({
    ...(snapshot as JobSnapshot<TMeta>),
  });

  const emit = (type: JobEventRecord['type'], snapshot: JobSnapshot): void => {
    if (disposed) return;
    const event: JobEventRecord = { type, seq: snapshot.seq, job: cloneSnapshot(snapshot) };
    for (const sub of [...listeners]) {
      if (sub.filter.id && sub.filter.id !== snapshot.id) continue;
      if (sub.filter.ownerKey && sub.filter.ownerKey !== snapshot.ownerKey) continue;
      if (sub.filter.kind && sub.filter.kind !== snapshot.kind) continue;
      try {
        sub.listener(event);
      } catch {
        /* 单个订阅方异常不得破坏主进程任务状态推进 */
      }
    }
  };

  const settle = (id: string, outcome: JobRunnerOutcome): void => {
    const entry = entries.get(id);
    if (!entry || !isActiveStatus(entry.snapshot.status)) return;
    const now = Date.now();
    const detail = outcome.detail ?? entry.cancelReason ?? null;
    entry.snapshot = {
      ...entry.snapshot,
      status: outcome.status,
      seq: entry.snapshot.seq + 1,
      detail,
      updatedAt: now,
      finishedAt: now,
    };
    emit('settled', entry.snapshot);
    finishedIds.push(id);
    if (finishedIds.length > 128) entries.delete(finishedIds.shift()!);
  };

  const start = <TMeta = Record<string, unknown>>(spec: JobSpec<TMeta>): JobSnapshot<TMeta> => {
    if (disposed) throw new Error('任务注册表已关闭，无法启动新任务。');
    const id = spec.id?.trim() || `${spec.kind}-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    if (entries.has(id)) throw new Error(`任务标识已存在：${id}`);
    const now = Date.now();
    const controller = new AbortController();
    const snapshot: JobSnapshot = {
      id,
      kind: spec.kind,
      label: spec.label,
      ownerKey: spec.ownerKey ?? null,
      status: 'running',
      seq: 1,
      progress: '',
      detail: null,
      meta: (spec.meta as Record<string, unknown> | undefined) ?? null,
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
    };
    entries.set(id, { snapshot, controller });
    emit('registered', snapshot);

    const handle: JobHandle<TMeta> = {
      id,
      updateProgress(progress: string, meta?: TMeta): void {
        const entry = entries.get(id);
        if (!entry || !isActiveStatus(entry.snapshot.status)) return;
        const ts = Date.now();
        entry.snapshot = {
          ...entry.snapshot,
          seq: entry.snapshot.seq + 1,
          progress,
          meta: meta !== undefined ? (meta as Record<string, unknown>) : entry.snapshot.meta,
          updatedAt: ts,
        };
        emit('progress', entry.snapshot);
      },
    };

    void Promise.resolve()
      .then(() => spec.run(handle, controller.signal))
      .then(
        (result) => {
          if (result) {
            settle(id, result);
            return;
          }
          settle(id, { status: controller.signal.aborted ? 'killed' : 'completed' });
        },
        (error: unknown) => {
          const detail = error instanceof Error ? error.message : '任务执行异常';
          settle(id, { status: controller.signal.aborted ? 'killed' : 'failed', detail });
        }
      );

    return cloneSnapshot<TMeta>(snapshot);
  };

  const get = <TMeta = Record<string, unknown>>(id: string): JobSnapshot<TMeta> | null => {
    const entry = entries.get(id);
    return entry ? cloneSnapshot<TMeta>(entry.snapshot) : null;
  };

  const list = (filter?: { kind?: string; ownerKey?: string; activeOnly?: boolean }): JobSnapshot[] => {
    const out: JobSnapshot[] = [];
    for (const entry of entries.values()) {
      if (filter?.kind && entry.snapshot.kind !== filter.kind) continue;
      if (filter?.ownerKey && entry.snapshot.ownerKey !== filter.ownerKey) continue;
      if (filter?.activeOnly && !isActiveStatus(entry.snapshot.status)) continue;
      out.push(cloneSnapshot(entry.snapshot));
    }
    return out;
  };

  const findActiveByOwner = (ownerKey: string, kind?: string): JobSnapshot | null => {
    for (const entry of entries.values()) {
      if (entry.snapshot.ownerKey !== ownerKey) continue;
      if (kind && entry.snapshot.kind !== kind) continue;
      if (isActiveStatus(entry.snapshot.status)) return cloneSnapshot(entry.snapshot);
    }
    return null;
  };

  const cancel = (id: string, reason?: string): boolean => {
    const entry = entries.get(id);
    if (!entry || !isActiveStatus(entry.snapshot.status)) return false;
    if (entry.snapshot.status === 'running') {
      entry.cancelReason = reason;
      entry.snapshot = {
        ...entry.snapshot,
        status: 'stopping',
        seq: entry.snapshot.seq + 1,
        detail: reason ?? entry.snapshot.detail,
        updatedAt: Date.now(),
      };
      emit('stopping', entry.snapshot);
      entry.controller.abort(reason);
    }
    return true;
  };

  const cancelByOwner = (ownerKey: string, reason?: string): number => {
    let count = 0;
    for (const entry of entries.values()) {
      if (entry.snapshot.ownerKey === ownerKey && cancel(entry.snapshot.id, reason)) {
        count += 1;
      }
    }
    return count;
  };

  const subscribe = (
    filter: { id?: string; ownerKey?: string; kind?: string },
    listener: (event: JobEventRecord) => void
  ): (() => void) => {
    const item = { filter, listener };
    listeners.add(item);
    return () => {
      listeners.delete(item);
    };
  };

  const dispose = (): void => {
    for (const entry of entries.values()) {
      if (isActiveStatus(entry.snapshot.status)) {
        entry.controller.abort('APP_DISPOSE');
      }
    }
    disposed = true;
    listeners.clear();
    entries.clear();
    finishedIds.length = 0;
  };

  return {
    start,
    get,
    list,
    findActiveByOwner,
    cancel,
    cancelByOwner,
    subscribe,
    dispose,
  };
};
