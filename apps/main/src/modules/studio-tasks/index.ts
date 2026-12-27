import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { StudioTaskSnapshot, StudioTaskMode, ProductionJobEvent, StudioTaskControl } from '@foleystage/shared';
import { withTaskReporter } from '@/infrastructure/jobs/task-status';
import { logDiagnostic, withProductionTrace } from '@/infrastructure/logging';
import { exportMixSchema } from '@/modules/production/export';
import { WorkError } from '@/modules/works/shared';
import { hasUnsettledReceipts } from '@/modules/works/unsettled-receipts';
import type { EpisodesMainService, StudioTaskManager, StudioTaskEntry } from '@/types';
import { readTasks, saveTask } from './repository';
import { withStudioEditTime } from './edit-time';

const id = z.string().trim().min(1).max(160);
const locator = { workId: id, episodeId: id };
const startSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('prepare'),
    input: z.strictObject({ ...locator, operationId: id, resumeAttempt: z.number().int().positive().optional() }),
  }),
  z.strictObject({
    mode: z.enum(['record', 'remix']),
    input: z.strictObject({ ...locator, jobId: id, approveCost: z.boolean(), consentToUpload: z.boolean() }),
  }),
  z.strictObject({ mode: z.literal('export'), input: exportMixSchema.extend({ operationId: z.uuid() }) }),
]);
const controlSchema = z.strictObject({
  id,
  attempt: z.number().int().positive(),
  action: z.enum(['pause', 'resume', 'cancel']),
});
const lane = (mode: StudioTaskMode) => (mode === 'remix' ? 'record' : mode);
const executing = (task: StudioTaskSnapshot) => task.status === 'running' || task.status === 'stopping';
const percent = (completed: number, total?: number | null) =>
  total ? Math.min(100, Math.floor((100 * completed) / total)) : null;
const preparePhases = ['剧本规划', '台词归属', '角色音色', '演播指导', '音效配乐'];

/** 每种制作环节只有一个执行位置。释放位置以业务终态为准，发出停止请求仍需等待在途回执。 */
export const createStudioTaskManager = (
  db: DatabaseSync,
  service: EpisodesMainService,
  notify: (snapshot: StudioTaskSnapshot) => void
): StudioTaskManager => {
  const entries = new Map<string, StudioTaskEntry>();
  const pending: StudioTaskEntry[] = [];
  let disposed = false;
  const exists = (task: StudioTaskSnapshot) => db.prepare('SELECT 1 FROM studio_tasks WHERE id=?').get(task.id);
  const forget = (entry: StudioTaskEntry) => {
    const { snapshot } = entry;
    entries.delete(snapshot.id);
    const index = pending.indexOf(entry);
    if (index >= 0) pending.splice(index, 1);
    entry.controller?.abort();
    notify({ ...snapshot, status: 'cancelled', seq: snapshot.seq + 1, reason: 'REMOVED' });
  };
  const taskMeta = ({
    workId,
    episodeId,
    id,
    attempt,
    mode,
    status,
    percent,
    prepare,
    production,
    exportSteps,
    reason,
    flaggedCount,
    scriptRev,
    mixRev,
  }: StudioTaskSnapshot) => ({
    workId,
    episodeId,
    taskId: id,
    attempt,
    mode,
    status,
    percent,
    reasonCode: reason,
    flaggedCount,
    scriptRev,
    mixRev,
    completedChunks: prepare?.completedChunks,
    totalChunks: prepare?.totalChunks,
    doneSegments: production?.doneSegments,
    doneEffects: production?.doneEffects,
    phase: production?.state ?? prepare?.phase ?? mode,
    step: production?.stepIndex ?? prepare?.stepIndex ?? exportSteps?.length,
  });
  const send = (entry: StudioTaskEntry, patch: Partial<StudioTaskSnapshot>, event?: string) => {
    if (disposed || entries.get(entry.snapshot.id) !== entry) return;
    const prev = entry.snapshot;
    const now = Date.now();
    const next = { ...prev, ...patch, seq: prev.seq + 1, updatedAtMs: now };
    if (!executing(next) && prev.runningSince !== null) {
      next.elapsedMs += Math.max(0, now - prev.runningSince);
      next.runningSince = null;
    }
    // 流式草稿只推送到页面。检查点和真实制作阶段才触发持久化。
    const checkpoint =
      prev.prepare?.completedChunks !== next.prepare?.completedChunks ||
      prev.production?.doneSegments !== next.production?.doneSegments ||
      prev.production?.doneEffects !== next.production?.doneEffects;
    const phaseChange =
      prev.prepare?.stepIndex !== next.prepare?.stepIndex ||
      prev.production?.state !== next.production?.state ||
      prev.exportSteps?.length !== next.exportSteps?.length;
    if (event || prev.percent !== next.percent || prev.locked !== next.locked || checkpoint || phaseChange) {
      saveTask(db, next, entry.output);
    }
    entry.snapshot = next;
    if (event || checkpoint || phaseChange)
      logDiagnostic('studio', event ?? (phaseChange ? 'phase' : 'checkpoint'), {
        durationMs: next.elapsedMs + (next.runningSince === null ? 0 : Math.max(0, now - next.runningSince)),
        meta: taskMeta(next),
      });
    notify(next);
  };

  const awaitingReceipt = (task: StudioTaskSnapshot, approval?: StudioTaskEntry['approval']) =>
    hasUnsettledReceipts(db, task.workId, task.episodeId, approval);

  // 历史任务不发事件、不自动排队，不从磁盘重放付费确认。
  for (const entry of readTasks(db)) {
    const task = entry.snapshot;
    entries.set(task.id, entry);
    if (task.status === 'cancelled' || task.status === 'done') continue;
    if (lane(task.mode) === 'record') {
      const saved = service.getProductionJob(task.id);
      if (saved?.workId === task.workId && saved.episodeId === task.episodeId && saved.scope === 'episode') {
        task.production = saved;
      }
    }
    if (!executing(task) && task.status !== 'queued') continue;
    if (task.runningSince !== null) task.elapsedMs += Math.max(0, task.updatedAtMs - task.runningSince);
    task.runningSince = null;
    const billing = lane(task.mode) === 'record' && awaitingReceipt(task);
    const writing = task.mode === 'export' && task.locked;
    task.status = billing || writing ? 'failed' : 'paused';
    task.locked = false;
    task.reason = billing ? 'RECEIPT' : 'PROCESS_EXIT';
    task.step = billing
      ? '请先核对上次制作的回执，再决定是否继续。'
      : writing
        ? '上次写入时应用退出，请先检查导出目录与历史记录。'
        : '应用退出，已保留进度，请核对后继续。';
    // 业务已提交但任务终态尚未来得及写入时，只恢复已有结果，不播提示音。
    const saved = task.production;
    if (task.mode === 'prepare') {
      const script = db
        .prepare(
          `SELECT e.script_rev, rv.flagged_count FROM episodes e
        JOIN ai_runs a ON a.work_id=e.work_id AND a.episode_id=e.id
        JOIN episode_speaker_reviews rv ON rv.work_id=e.work_id AND rv.episode_id=e.id AND rv.script_rev=e.script_rev
        WHERE e.work_id=? AND e.id=? AND a.kind='prepare' AND a.state='succeeded' AND a.id=?`
        )
        .get(task.workId, task.episodeId, task.prepareOperationId ?? task.id);
      if (script) {
        task.status = 'done';
        task.reason = undefined;
        task.step = '剧本已就绪';
        task.scriptRev = Number(script.script_rev);
        task.flaggedCount = Number(script.flagged_count);
        task.percent = 100;
      }
    }
    if (
      !billing &&
      saved?.state === 'succeeded' &&
      saved.mixRev &&
      db
        .prepare('SELECT 1 FROM mixes WHERE work_id=? AND episode_id=? AND rev=? AND script_rev=?')
        .get(task.workId, task.episodeId, saved.mixRev, saved.currentScriptRev)
    ) {
      task.status = 'done';
      task.reason = undefined;
      task.step = saved.message;
      task.mixRev = saved.mixRev;
      task.scriptRev = saved.currentScriptRev;
      task.percent = 100;
    }
    task.seq++;
    saveTask(db, task, entry.output);
    logDiagnostic('studio', 'restored', { meta: taskMeta(task) });
  }

  const settle = (
    entry: StudioTaskEntry,
    status: 'paused' | 'cancelled' | 'failed' | 'done',
    step: string,
    reason?: string
  ) => {
    if (disposed || entries.get(entry.snapshot.id) !== entry) return;
    if (status !== 'done' && entry.stop && reason !== 'RECEIPT') {
      status = entry.stop === 'cancel' ? 'cancelled' : 'paused';
      step = status === 'cancelled' ? '已取消，保留已完成内容。' : '已暂停，保留已完成内容。';
    }
    entry.controller = undefined;
    entry.approval = undefined;
    entry.stop = undefined;
    send(
      entry,
      { status, step, reason, locked: false, percent: status === 'done' ? 100 : entry.snapshot.percent },
      status
    );
    queueMicrotask(pump);
  };

  const runPrepare = async (entry: StudioTaskEntry) => {
    const { id, workId, episodeId, attempt } = entry.snapshot;
    const detail = await service.get(workId, episodeId);
    if (disposed || entries.get(id) !== entry) return;
    if (entry.stop) return settle(entry, 'paused', '已停止');
    if (!detail || detail.episode.scriptRev !== null)
      return settle(entry, 'failed', '本集剧本已变化，请检查本集。', 'STALE');
    const prior = detail.pendingPrepareRun;
    let operationId = entry.snapshot.prepareOperationId ?? id;
    if (prior?.state === 'paused' && prior.operationId !== operationId)
      return settle(entry, 'failed', '请从本集已保存的断点继续。', 'STALE');
    if (
      (prior?.state === 'failed' && prior.operationId === operationId) ||
      (prior?.state !== 'paused' && entry.snapshot.prepare?.status === 'failed')
    ) {
      operationId = randomUUID();
      send(entry, { prepareOperationId: operationId, prepare: undefined, percent: null }, 'retry');
    }
    const resumeAttempt = prior?.state === 'paused' ? prior.attempt : undefined;
    const result = await service.prepare({ operationId, workId, episodeId, resumeAttempt }, (progress) => {
      if (
        entry.snapshot.attempt !== attempt ||
        !executing(entry.snapshot) ||
        progress.operationId !== operationId ||
        progress.workId !== workId ||
        progress.episodeId !== episodeId ||
        progress.attempt !== (resumeAttempt ?? 0) + 1
      )
        return;
      if (entry.stop) {
        service.stopPrepare({ workId, episodeId, operationId });
        return;
      }
      send(entry, {
        prepare: progress,
        step: progress.message || preparePhases[progress.stepIndex],
        percent: percent(progress.completedChunks, progress.totalChunks),
      });
    });
    if (disposed || entries.get(id) !== entry) return;
    if (result.state === 'succeeded') {
      const saved = await service.get(workId, episodeId);
      if (!saved || saved.episode.scriptRev !== result.scriptRev)
        return settle(entry, 'failed', '剧本版本已变化，请检查本集。', 'STALE');
      if (!saved.speakerReview) return settle(entry, 'failed', '剧本已保存，请进入本集核对台词归属。', 'REVIEW');
      entry.snapshot.scriptRev = result.scriptRev;
      entry.snapshot.flaggedCount = saved.speakerReview.flaggedCount;
      settle(entry, 'done', '剧本已就绪');
    } else {
      const paused = result.state === 'paused' && result.reason === 'STOP';
      settle(
        entry,
        paused ? 'paused' : result.state === 'cancelled' ? 'cancelled' : 'failed',
        result.message,
        result.reason
      );
    }
  };

  const runExport = async (entry: StudioTaskEntry) => {
    const input = entry.output;
    if (!input) return settle(entry, 'failed', '请重新选择导出设置。', 'STALE');
    const controller = new AbortController();
    entry.controller = controller;
    const steps: string[] = [];
    const total = 4 + Number(input.loudnessLufs !== null) + Number(input.withLrc);
    const result = await withTaskReporter(
      (step) => {
        steps.push(step);
        send(entry, { step, exportSteps: [...steps], exportTotal: total, percent: percent(steps.length - 1, total) });
      },
      () => service.exportMix(input, { signal: controller.signal, onCommit: () => send(entry, { locked: true }) })
    );
    entry.snapshot.exportId = result.exportRecord.id;
    settle(entry, 'done', '成片已导出');
  };

  const onProduction = ({ snapshot: p, type }: ProductionJobEvent) => {
    const entry = entries.get(p.jobId);
    if (
      !entry ||
      p.scope !== 'episode' ||
      lane(entry.snapshot.mode) !== 'record' ||
      !executing(entry.snapshot) ||
      entry.snapshot.workId !== p.workId ||
      entry.snapshot.episodeId !== p.episodeId ||
      (entry.snapshot.production?.seq ?? -1) >= p.seq
    )
      return;
    const done = p.doneEffects + p.doneSegments + Number(p.state === 'running_speech' || p.state === 'mixing');
    const total = p.totalEffects + p.totalSegments + 2;
    const patch = {
      production: p,
      percent: percent(done, total),
      step: p.errorMessage || p.message,
      mixRev: p.mixRev ?? undefined,
      scriptRev: p.currentScriptRev,
    };
    if (type !== 'settled') {
      send(entry, { ...patch, step: entry.stop ? entry.snapshot.step : patch.step });
      if (type === 'started' && entry.stop)
        service.stopProductionJob({ jobId: p.jobId, workId: p.workId, episodeId: p.episodeId });
      return;
    }
    Object.assign(entry.snapshot, patch);
    if (awaitingReceipt(entry.snapshot))
      return settle(entry, 'failed', '本集有未处理的录音或音效回执，请先核对。', 'RECEIPT');
    if (p.state === 'succeeded' && p.mixRev !== null) return settle(entry, 'done', p.message);
    const status =
      p.state === 'paused' || p.state === 'stopped' ? 'paused' : p.state === 'cancelled' ? 'cancelled' : 'failed';
    settle(entry, status, patch.step, p.reasonCode ?? undefined);
  };
  const unsubscribe = service.subscribeProductionJobEvents(onProduction);

  const runProduction = async (entry: StudioTaskEntry) => {
    const input = entry.approval;
    if (!input) return settle(entry, 'failed', '请重新核对剩余制作范围。', 'CONSENT_REQUIRED');
    if (awaitingReceipt(entry.snapshot, input)) return settle(entry, 'failed', '请先核对上次制作的回执。', 'RECEIPT');
    // 仅在真正出队时确认原报价。已有制作服务在派发前复核时效、音色、版本和范围。
    const result = await service.confirmProductionJob(input);
    if (disposed || entries.get(entry.snapshot.id) !== entry || !executing(entry.snapshot)) return;
    if (!result.ok) return settle(entry, 'failed', result.message, result.code);
    onProduction({ snapshot: result.snapshot, seq: result.snapshot.seq, type: 'started' });
  };

  function pump(): void {
    if (disposed) return;
    const occupied = new Set(
      Array.from(entries.values())
        .filter((e) => executing(e.snapshot))
        .map((e) => lane(e.snapshot.mode))
    );
    for (const entry of [...pending]) {
      const task = entry.snapshot;
      const key = lane(task.mode);
      if (occupied.has(key)) continue;
      pending.splice(pending.indexOf(entry), 1);
      if (task.status !== 'queued' || entries.get(task.id) !== entry || !exists(task)) continue;
      occupied.add(key);
      withProductionTrace(
        task.id,
        () => {
          send(
            entry,
            { status: 'running', runningSince: Date.now(), step: '正在核对任务条件', reason: undefined },
            'running'
          );
          const run = key === 'prepare' ? runPrepare : key === 'export' ? runExport : runProduction;
          void withStudioEditTime(task.createdAtMs, () => run(entry)).catch((error: unknown) => {
            if (!executing(entry.snapshot)) return;
            settle(
              entry,
              'failed',
              error instanceof WorkError ? error.message : '任务未完成，已保留进度，请检查本集。',
              'INTERRUPTED'
            );
          });
        },
        task
      );
    }
  }

  const enqueue = (entry: StudioTaskEntry, resume = false) => {
    send(
      entry,
      {
        status: 'queued',
        step: '等待同类任务完成',
        reason: undefined,
        attempt: entry.snapshot.attempt + Number(resume),
      },
      resume ? 'resumed' : 'queued'
    );
    pending.push(entry);
    pump();
    return entry.snapshot;
  };
  const cancelPending = (entry: StudioTaskEntry, approval?: StudioTaskEntry['approval']) => {
    const { id: jobId, workId, episodeId, mode } = entry.snapshot;
    if (entry.snapshot.reason === 'RECEIPT' && awaitingReceipt(entry.snapshot, approval))
      throw new WorkError('请先核对上次制作的回执。');
    if (lane(mode) === 'record') service.cancelProductionJob({ workId, episodeId, jobId });
    const index = pending.indexOf(entry);
    if (index >= 0) pending.splice(index, 1);
    settle(entry, 'cancelled', '已取消');
  };
  const start = ({ mode, input }: z.infer<typeof startSchema>): StudioTaskSnapshot => {
    const { workId, episodeId } = input;
    const taskId = 'jobId' in input ? input.jobId : input.operationId;
    const same = entries.get(taskId);
    if (
      same &&
      (same.snapshot.workId !== workId || same.snapshot.episodeId !== episodeId || same.snapshot.mode !== mode)
    )
      throw new WorkError('任务编号与单集不符。');
    if (same && !(same.snapshot.status === 'cancelled' && mode === 'prepare' && input.resumeAttempt))
      return same.snapshot;
    const active = [...entries.values()].find(
      ({ snapshot: t }) => t.workId === workId && t.episodeId === episodeId && (executing(t) || t.status === 'queued')
    );
    if (active) return active.snapshot;
    const ep = db
      .prepare(
        `SELECT w.title AS work,e.number,e.title,e.script_rev,e.mix_rev FROM episodes e JOIN works w ON w.id=e.work_id
      WHERE e.work_id=? AND e.id=? AND e.archived_at IS NULL`
      )
      .get(workId, episodeId);
    if (!ep) throw new WorkError('单集已移除。');
    if ('jobId' in input) {
      const plan = service.getProductionJob(input.jobId);
      if (
        !plan ||
        plan.state !== 'planned' ||
        plan.scope !== 'episode' ||
        plan.workId !== workId ||
        plan.episodeId !== episodeId ||
        (plan.mode === 'remix_only' ? 'remix' : 'record') !== mode
      )
        throw new WorkError('制作报价已变更，请重新核对。');
    }
    if (mode === 'prepare' && ep.script_rev !== null) throw new WorkError('本集已有剧本，请刷新后查看。');
    if (mode === 'export' && ep.mix_rev !== input.mixRev) throw new WorkError('成片已变化，请重新确认导出。');
    for (const entry of entries.values()) {
      const t = entry.snapshot;
      if (t.workId === workId && t.episodeId === episodeId && (t.status === 'paused' || t.status === 'failed'))
        cancelPending(entry, 'jobId' in input ? input : undefined);
    }
    const now = Date.now();
    const entry: StudioTaskEntry = {
      snapshot: {
        id: taskId,
        workId,
        episodeId,
        mode,
        title: String(ep.work) + ' / 第 ' + ep.number + ' 集 · ' + ep.title,
        status: 'queued',
        attempt: same ? same.snapshot.attempt + 1 : mode === 'prepare' ? (input.resumeAttempt ?? 0) + 1 : 1,
        seq: same?.snapshot.seq ?? 0,
        createdAtMs: now,
        updatedAtMs: now,
        elapsedMs: same?.snapshot.elapsedMs ?? 0,
        runningSince: null,
        percent: null,
        step: '等待同类任务完成',
        mixRev: mode === 'export' ? input.mixRev : undefined,
      },
      output: mode === 'export' ? input : undefined,
      approval: 'jobId' in input ? input : undefined,
    };
    entries.set(taskId, entry);
    return enqueue(entry);
  };
  const control = (raw: StudioTaskControl): StudioTaskSnapshot => {
    const parsed = controlSchema.safeParse(raw);
    const entry = parsed.success ? entries.get(parsed.data.id) : undefined;
    if (!entry || !parsed.success || !exists(entry.snapshot)) throw new WorkError('任务已移除。');
    const task = entry.snapshot;
    const { action, attempt } = parsed.data;
    if (
      task.attempt !== attempt ||
      task.locked ||
      task.status === 'done' ||
      task.status === 'cancelled' ||
      task.status === 'stopping'
    )
      return task;
    if (action === 'resume') {
      if (task.status !== 'paused' && task.status !== 'failed') return task;
      if (lane(task.mode) === 'record') throw new WorkError('继续制作前，请在本集核对回执和制作范围。');
      return enqueue(entry, true);
    }
    if (task.status === 'running') {
      entry.stop = action;
      send(entry, { status: 'stopping', step: '已请求停止，正在等待当前步骤结束…' }, 'stopping');
      const { workId, episodeId, id } = task;
      if (task.mode === 'prepare')
        service.stopPrepare({ workId, episodeId, operationId: task.prepareOperationId ?? id });
      else if (task.mode === 'export') entry.controller?.abort();
      else service.stopProductionJob({ workId, episodeId, jobId: id });
    } else if (action === 'cancel') cancelPending(entry);
    else if (task.status === 'queued') {
      pending.splice(pending.indexOf(entry), 1);
      settle(entry, 'paused', '已暂停排队');
    }
    return entry.snapshot;
  };

  return {
    start(raw) {
      const parsed = startSchema.safeParse(raw);
      if (disposed || !parsed.success) throw new WorkError('任务参数无效，请刷新后重试。');
      const { input } = parsed.data;
      return withProductionTrace('jobId' in input ? input.jobId : input.operationId, () => start(parsed.data), input);
    },
    control: (raw) => withProductionTrace(raw?.id, () => control(raw)),
    list: () =>
      db
        .prepare("SELECT id FROM studio_tasks WHERE status!='cancelled' ORDER BY rowid")
        .all()
        .flatMap((row) => entries.get(String(row.id))?.snapshot ?? []),
    clearCompleted: () => {
      const removed = db
        .prepare("DELETE FROM studio_tasks WHERE status='done' RETURNING id")
        .all()
        .map((row) => String(row.id));
      removed.forEach((id) => entries.delete(id));
      return removed;
    },
    stopByWork(workId) {
      for (const entry of entries.values()) {
        if (entry.snapshot.workId === workId) forget(entry);
      }
      queueMicrotask(pump);
    },
    removeEpisode(workId, episodeId) {
      const titles = new Map(
        db
          .prepare(
            `SELECT e.id,w.title AS work,e.number,e.title FROM episodes e JOIN works w ON w.id=e.work_id
        WHERE e.work_id=? AND e.archived_at IS NULL`
          )
          .all(workId)
          .map((row) => [String(row.id), row])
      );
      for (const entry of entries.values()) {
        const task = entry.snapshot;
        if (task.workId !== workId) continue;
        if (task.episodeId === episodeId) {
          forget(entry);
          continue;
        }
        const ep = titles.get(task.episodeId);
        if (!ep) continue;
        const title = String(ep.work) + ' / 第 ' + ep.number + ' 集 · ' + ep.title;
        if (task.title !== title) send(entry, { title }, 'renumbered');
      }
    },
    dispose() {
      disposed = true;
      unsubscribe();
      for (const entry of entries.values()) {
        entry.controller?.abort();
        if (executing(entry.snapshot) && db.isOpen && exists(entry.snapshot)) {
          // 正常退出补齐截至退出时刻的执行时间，意外退出则以已落盘的最后一步为准。
          try {
            saveTask(db, { ...entry.snapshot, updatedAtMs: Date.now() }, entry.output);
          } catch {
            logDiagnostic('studio', 'shutdown-save-failed', { meta: taskMeta(entry.snapshot) });
          }
        }
      }
    },
  };
};
