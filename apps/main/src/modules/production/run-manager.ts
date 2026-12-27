import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type {
  CancelProductionJobInput,
  ConfirmProductionJobInput,
  ConfirmProductionJobResult,
  EpisodeScriptMutationResult,
  EpisodeStudioDetail,
  PlanProductionJobInput,
  PlanProductionJobResult,
  ProductionJobEffectItem,
  ProductionJobEvent,
  ProductionJobMode,
  ProductionJobScope,
  ProductionJobSnapshot,
  ProductionJobState,
  ResumeProductionJobInput,
  ResumeProductionJobResult,
  SaveSoundCueInput,
  SpeechJob,
  StopProductionJobInput,
} from '@foleystage/shared';
import { sha, SpeechError } from '@/infrastructure/audio';
import { transaction } from '@/infrastructure/database';
import { logDiagnostic } from '@/infrastructure/logging';
import { readAudio } from '@/infrastructure/storage';
import type { SettingsService } from '@/modules/settings';
import { SettingsError } from '@/modules/settings';
import { VOICE_RATES } from '@foleystage/shared';
import { recordingCostNote } from './usage';
import { executeArkRequest } from './ark-recording';
import { NEXT } from '@/modules/voices/qwen';
import { CURRENT_MIX_REVISION, rootOf, WorkError } from '@/modules/works/shared';
import type {
  JobRegistryService,
  ProductionRunManifest,
  SecretCodec,
  SpeechConnection,
  SpeechEffectRunner,
  SpeechTransport,
} from '@/types';
import { buildEffectSpeechInput, planScopedEffects } from './effect-planner';
import { runEffectQueue } from './effect-queue';
import { renderAndCommitMix } from './mix-commit';
import { executeSendingRequest, recordingSeed } from './recordings';
import { recoverProductionItem } from './recovery';
import { hashJson, idSchema } from './schemas';
import { computeApprovedScopeHash } from './scope-hash';
import { planRunScope } from './vocal-planner';
import { recordingCast } from './recording-cast';

const ACTIVE_RUN_STATES = new Set<ProductionJobState>(['running_sfx', 'verifying_scope', 'running_speech', 'mixing']);

const RESUMABLE_RUN_STATES = new Set<ProductionJobState>(['paused', 'stopped', 'scope_changed', 'failed']);

const planProductionJobSchema = z
  .strictObject({
    workId: idSchema,
    episodeId: idSchema,
    baseScriptRev: z.number().int().positive(),
    scope: z.enum(['trial', 'episode']),
    segmentId: idSchema.optional(),
    forceRerecord: z.boolean().optional().default(false),
  })
  .refine((v) => v.scope !== 'trial' || Boolean(v.segmentId), '单段试制须指定连录段标识。');

const confirmProductionJobSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  jobId: idSchema,
  approveCost: z.boolean(),
  consentToUpload: z.boolean(),
});

const jobLocatorSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  jobId: idSchema,
});

const resumeProductionJobSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  jobId: idSchema.optional(),
});

const parseManifest = (raw: string): ProductionRunManifest => {
  const parsed = JSON.parse(raw) as Partial<ProductionRunManifest>;
  return {
    schemaVersion: 1,
    scope: parsed.scope === 'trial' ? 'trial' : 'episode',
    segmentId: parsed.segmentId ?? null,
    forceRerecord: Boolean(parsed.forceRerecord),
    mode: parsed.mode ?? 'record_and_mix',
    engine: parsed.engine ?? 'qwen',
    accountScope: parsed.accountScope ?? parsed.workspaceId ?? '',
    priceVersion: parsed.priceVersion ?? '',
    model: parsed.model ?? NEXT,
    workspaceId: parsed.workspaceId ?? '',
    vocalScopeHash: parsed.vocalScopeHash ?? '',
    authorizedCueIds: Array.isArray(parsed.authorizedCueIds) ? parsed.authorizedCueIds.map(String) : [],
    totalEffects: Number(parsed.totalEffects ?? 0),
    totalSegments: Number(parsed.totalSegments ?? 0),
    totalLines: Number(parsed.totalLines ?? 0),
    reusedLines: Number(parsed.reusedLines ?? 0),
    reusedSegmentCount: Number(parsed.reusedSegmentCount ?? 0),
    result: parsed.result,
    estimatedMicros: parsed.estimatedMicros ?? null,
  };
};

const readRunEffectsFromDb = (db: DatabaseSync, runId: string): ProductionJobEffectItem[] =>
  db
    .prepare(
      `SELECT ordinal, prompt_key, cue_ids_json, prompt, seconds,
              generation_job_id, retry_job_id, library_item_id, state, error_message
       FROM production_run_effects
       WHERE run_id = ?
       ORDER BY ordinal ASC`
    )
    .all(runId)
    .map((row) => ({
      ordinal: Number(row.ordinal),
      promptKey: String(row.prompt_key),
      cueIds: JSON.parse(String(row.cue_ids_json)) as string[],
      label: String(row.prompt),
      prompt: String(row.prompt),
      seconds: Number(row.seconds),
      generationJobId: row.generation_job_id === null ? null : String(row.generation_job_id),
      retryJobId: row.retry_job_id === null ? null : String(row.retry_job_id),
      libraryItemId: row.library_item_id === null ? null : String(row.library_item_id),
      state: String(row.state) as ProductionJobEffectItem['state'],
      errorMessage: row.error_message === null ? null : String(row.error_message),
    }));

const defaultMessageForState = (state: ProductionJobState, errorMessage: string | null): string => {
  if (errorMessage) return errorMessage;
  if (state === 'running_sfx') return '正在生成并关联独立音效…';
  if (state === 'verifying_scope') return '正在复核人声制作范围…';
  if (state === 'running_speech') return '正在合成并下载人声片段…';
  if (state === 'mixing') return '正在本地合成整集多轨母带…';
  if (state === 'paused') return '上次制作在应用退出时暂停，已保留完成的音效与录音，请核对后继续。';
  if (state === 'stopped') return '已停止后续制作，已完成内容已保留。';
  if (state === 'scope_changed') return '制作范围已发生变化，请重新确认后再继续。';
  if (state === 'succeeded') return '制作已完成。';
  if (state === 'cancelled') return '已取消本次制作。';
  if (state === 'failed') return '制作未完成，已完成内容与回执已保留。';
  return '待确认制作范围。';
};

const stepIndexForState = (mode: ProductionJobMode, state: ProductionJobState): number => {
  if (mode === 'remix_only') {
    if (state === 'mixing') return 1;
    if (state === 'succeeded') return 2;
    return 0;
  }
  if (state === 'running_speech') return 1;
  if (state === 'mixing') return 2;
  if (state === 'succeeded') return 3;
  return 0;
};

/**
 * 从 SQLite 持久化记录重建统一制作任务快照（供应用重启、跨页查询与恢复使用）。
 */
export const readProductionRunSnapshotFromDb = (db: DatabaseSync, runId: string): ProductionJobSnapshot | null => {
  const row = db
    .prepare(
      `SELECT id, work_id, episode_id, scope, segment_id, mode, base_script_rev, current_script_rev,
              manifest_json, quote_id, state, reason_code, error_message, created_at, approved_at, updated_at, finished_at
       FROM production_runs WHERE id = ?`
    )
    .get(runId);
  if (!row) return null;

  const manifest = parseManifest(String(row.manifest_json));
  const effects = readRunEffectsFromDb(db, runId);
  const doneEffects = effects.filter((item) => item.state === 'attached').length;
  const state = String(row.state) as ProductionJobState;
  const mode = String(row.mode) as ProductionJobMode;

  let doneSegments = 0;
  let doneLines = 0;
  if (row.quote_id) {
    const readyRows = db
      .prepare("SELECT id FROM requests WHERE quote_id = ? AND state = 'ready'")
      .all(String(row.quote_id));
    doneSegments = readyRows.length;
    if (doneSegments > 0) {
      doneLines = Number(
        db
          .prepare(
            `SELECT count(*) AS n FROM request_lines rl
             JOIN requests r ON r.id = rl.request_id
             WHERE r.quote_id = ? AND r.state = 'ready'`
          )
          .get(String(row.quote_id))?.n ?? 0
      );
    }
  }

  const mixRow =
    !manifest.result && state === 'succeeded' && String(row.scope) === 'episode'
      ? db
          .prepare(
            'SELECT rev FROM mixes WHERE work_id = ? AND episode_id = ? AND script_rev = ? AND created_at <= ? ORDER BY rev DESC LIMIT 1'
          )
          .get(String(row.work_id), String(row.episode_id), Number(row.current_script_rev), row.finished_at)
      : undefined;

  const failedEffect = effects.find(
    (item) => item.state === 'failed' || item.state === 'unknown' || item.state === 'received'
  );

  return {
    jobId: String(row.id),
    workId: String(row.work_id),
    episodeId: String(row.episode_id),
    scope: String(row.scope) as ProductionJobScope,
    segmentId: row.segment_id === null ? null : String(row.segment_id),
    mode,
    state,
    stopping: false,
    // 活跃事件使用进程内递增序号。终态以同一个落库时间封口，重查任务时序号不会退回 1。
    seq: row.finished_at === null ? 1 : Number(row.finished_at),
    baseScriptRev: Number(row.base_script_rev),
    currentScriptRev: Number(row.current_script_rev),
    stepIndex: stepIndexForState(mode, state),
    doneEffects,
    totalEffects: effects.length,
    doneSegments,
    totalSegments: manifest.totalSegments,
    doneLines,
    totalLines: manifest.totalLines,
    reusedLines: manifest.reusedLines,
    activeTaskId: null,
    message:
      defaultMessageForState(state, row.error_message === null ? null : String(row.error_message)) +
      (state === 'succeeded' ? recordingCostNote(db, String(row.id)) : ''),
    reasonCode: row.reason_code === null ? null : String(row.reason_code),
    errorMessage: row.error_message === null ? null : String(row.error_message),
    failedCueId: failedEffect?.cueIds[0] ?? null,
    mixRev: manifest.result?.mixRev ?? (mixRow ? Number(mixRow.rev) : null),
    recordedCount: doneSegments,
    reusedCount: manifest.reusedSegmentCount,
    effects,
    createdAtMs: Number(row.created_at),
    startedAtMs: row.approved_at === null ? undefined : Number(row.approved_at),
    updatedAtMs: Number(row.updated_at),
    finishedAtMs: row.finished_at === null ? null : Number(row.finished_at),
  };
};

/**
 * 读取指定单集在 SQLite 中最近一条活跃或可恢复的制作任务（用于导演台打开与重启恢复）。
 */
export const readLatestResumableProductionRun = (
  db: DatabaseSync,
  workId: string,
  episodeId: string
): ProductionJobSnapshot | null => {
  const activeRow = db
    .prepare(
      `SELECT id FROM production_runs
       WHERE work_id = ? AND episode_id = ?
         AND state IN ('running_sfx','verifying_scope','running_speech','mixing')
       ORDER BY updated_at DESC LIMIT 1`
    )
    .get(workId, episodeId);
  if (activeRow) {
    return readProductionRunSnapshotFromDb(db, String(activeRow.id));
  }

  const latestRow = db
    .prepare(
      `SELECT r.id, r.state, t.status AS task_status FROM production_runs r
       LEFT JOIN studio_tasks t ON t.id=r.id AND t.work_id=r.work_id AND t.episode_id=r.episode_id
       WHERE r.work_id = ? AND r.episode_id = ?
         AND r.state NOT IN ('planned', 'cancelled')
       ORDER BY r.updated_at DESC, r.rowid DESC LIMIT 1`
    )
    .get(workId, episodeId);
  if (!latestRow) return null;

  const state = String(latestRow.state) as ProductionJobState;
  if (!RESUMABLE_RUN_STATES.has(state)) return null;

  const epRow = db
    .prepare(
      `SELECT e.script_rev, ${CURRENT_MIX_REVISION} AS mix_script_rev
       FROM episodes e
       LEFT JOIN mixes m ON m.work_id = e.work_id AND m.episode_id = e.id AND m.rev = e.mix_rev
       WHERE e.work_id = ? AND e.id = ?`
    )
    .get(workId, episodeId);
  const isEpisodeReady = epRow && epRow.script_rev !== null && epRow.mix_script_rev === epRow.script_rev;
  const hasPendingRecovery = Boolean(
    db
      .prepare(
        `SELECT 1 FROM requests r JOIN quotes q ON q.id = r.quote_id
         WHERE q.work_id = ? AND q.episode_id = ? AND r.state IN ('received','unknown') LIMIT 1`
      )
      .get(workId, episodeId)
  );
  // 先取最新一次实际制作，取消后不回退到更早的中断记录。待核账的请求仍可处理。
  if (!hasPendingRecovery && (latestRow.task_status === 'cancelled' || (isEpisodeReady && state !== 'paused'))) {
    return null;
  }

  return readProductionRunSnapshotFromDb(db, String(latestRow.id));
};

/**
 * 创建统一主进程后台制作流水线管理器：
 * 统一承载单段试制、整集制作、局部返录与纯混音的预检、单次确认、音效生成、范围复核、人声录制、混音、停止与重连恢复。
 */
export const createProductionRunManager = (
  db: DatabaseSync,
  settings: Pick<SettingsService, 'speechConnection'> & Partial<Pick<SettingsService, 'recordingConnection'>>,
  deps: {
    readDetail: (workId: string, episodeId: string) => Promise<EpisodeStudioDetail | null>;
    attachSoundCue: (input: SaveSoundCueInput) => Promise<EpisodeScriptMutationResult>;
    transport: SpeechTransport;
    speech?: SpeechEffectRunner;
    effectConcurrency?: 1 | 2;
    jobs?: JobRegistryService;
    activeControllers: Map<string, AbortController>;
    arkDispatcher?: import('undici').Dispatcher;
    codec?: SecretCodec;
    quoteTtlMs: number;
  }
): {
  planProductionJob: (rawInput: PlanProductionJobInput) => Promise<PlanProductionJobResult>;
  confirmProductionJob: (rawInput: ConfirmProductionJobInput) => Promise<ConfirmProductionJobResult>;
  cancelProductionJob: (rawInput: CancelProductionJobInput) => boolean;
  stopProductionJob: (rawInput: StopProductionJobInput) => boolean;
  getProductionJob: (jobId: string) => ProductionJobSnapshot | null;
  getActiveProductionJob: (workId: string, episodeId: string) => ProductionJobSnapshot | null;
  resumeProductionJob: (rawInput: ResumeProductionJobInput) => Promise<ResumeProductionJobResult>;
  subscribeEvents: (listener: (event: ProductionJobEvent) => void) => () => void;
  stopByWork: (workId: string) => void;
  dispose: () => void;
} => {
  const activeRuns = new Map<
    string,
    {
      stopping: boolean;
      abortOnDelete: AbortController;
      snapshot: ProductionJobSnapshot;
    }
  >();
  const listeners = new Set<(event: ProductionJobEvent) => void>();

  const cloneSnapshot = (snapshot: ProductionJobSnapshot): ProductionJobSnapshot => ({
    ...snapshot,
    recording: snapshot.recording && { ...snapshot.recording, characters: [...snapshot.recording.characters] },
    effects: snapshot.effects.map((item) => ({ ...item, cueIds: [...item.cueIds] })),
  });

  const emitEvent = (
    type: ProductionJobEvent['type'],
    snapshot: ProductionJobSnapshot,
    detail?: EpisodeStudioDetail | null
  ): void => {
    logDiagnostic('production', 'run-' + type, {
      meta: {
        jobId: snapshot.jobId,
        workId: snapshot.workId,
        episodeId: snapshot.episodeId,
        state: snapshot.state,
        doneSegments: snapshot.doneSegments,
        doneEffects: snapshot.doneEffects,
      },
    });
    const payload: ProductionJobEvent = {
      type,
      seq: snapshot.seq,
      snapshot: cloneSnapshot(snapshot),
      ...(detail !== undefined ? { detail } : {}),
    };
    for (const listener of [...listeners]) {
      try {
        listener(payload);
      } catch {
        /* 单个渲染订阅者异常不得影响主进程制作任务 */
      }
    }
  };

  const findInMemoryActiveByEpisode = (workId: string, episodeId: string): ProductionJobSnapshot | null => {
    for (const entry of activeRuns.values()) {
      if (
        entry.snapshot.workId === workId &&
        entry.snapshot.episodeId === episodeId &&
        ACTIVE_RUN_STATES.has(entry.snapshot.state)
      ) {
        return cloneSnapshot(entry.snapshot);
      }
    }
    return null;
  };

  const updateRunStateInDb = (
    runId: string,
    patch: {
      state: ProductionJobState;
      currentScriptRev?: number;
      quoteId?: string;
      reasonCode?: string | null;
      errorMessage?: string | null;
      finishedAt?: number | null;
      result?: ProductionRunManifest['result'];
    }
  ): number => {
    const now = Date.now();
    db.prepare(
      `UPDATE production_runs
       SET state = ?,
           current_script_rev = coalesce(?, current_script_rev),
           quote_id = coalesce(?, quote_id),
           reason_code = ?,
           error_message = ?,
           updated_at = max(updated_at, ?),
           finished_at = coalesce(?, finished_at),
           manifest_json = CASE WHEN ? IS NULL THEN manifest_json
             ELSE json_set(manifest_json, '$.result', json(?)) END
       WHERE id = ?`
    ).run(
      patch.state,
      patch.currentScriptRev ?? null,
      patch.quoteId ?? null,
      patch.reasonCode ?? null,
      patch.errorMessage ?? null,
      now,
      patch.finishedAt ?? null,
      patch.result?.mixRev ?? null,
      patch.result ? JSON.stringify(patch.result) : null,
      runId
    );
    return now;
  };

  const updateRunEffectInDb = (
    runId: string,
    ordinal: number,
    patch: {
      generationJobId?: string | null;
      libraryItemId?: string | null;
      state: ProductionJobEffectItem['state'];
      errorMessage?: string | null;
    }
  ): void => {
    const now = Date.now();
    db.prepare(
      `UPDATE production_run_effects
       SET generation_job_id = coalesce(?, generation_job_id),
           library_item_id = coalesce(?, library_item_id),
           state = ?,
           error_message = ?,
           updated_at = max(updated_at, ?)
       WHERE run_id = ? AND ordinal = ?`
    ).run(
      patch.generationJobId ?? null,
      patch.libraryItemId ?? null,
      patch.state,
      patch.errorMessage ?? null,
      now,
      runId,
      ordinal
    );
  };

  const executeRunPipeline = async (
    runId: string,
    manifest: ProductionRunManifest,
    approvedAt: number,
    consentAt: number | null,
    runExpiresAt: number,
    onRegistryProgress?: (message: string) => void
  ): Promise<{ status: 'completed' | 'killed' | 'failed'; detail?: string }> => {
    const entry = activeRuns.get(runId);
    if (!entry) return { status: 'failed', detail: '制作任务上下文已失效。' };
    const startedAt = Date.now();
    const { workId, episodeId } = entry.snapshot;
    const { scope, segmentId, forceRerecord, mode } = manifest;

    const pushProgress = (patch: Partial<ProductionJobSnapshot>): void => {
      const now = Date.now();
      entry.snapshot = {
        ...entry.snapshot,
        ...patch,
        seq: entry.snapshot.seq + 1,
        updatedAtMs: now,
      };
      onRegistryProgress?.(entry.snapshot.message);
      emitEvent('progress', entry.snapshot);
    };

    const settleRun = async (params: {
      state: ProductionJobState;
      reasonCode?: string | null;
      errorMessage?: string | null;
      message?: string;
      failedCueId?: string | null;
      result?: ProductionRunManifest['result'];
      recordedCount?: number;
      reusedCount?: number;
      detail?: EpisodeStudioDetail | null;
    }): Promise<{ status: 'completed' | 'killed' | 'failed'; detail?: string }> => {
      const finishedAt = Date.now();
      updateRunStateInDb(runId, {
        state: params.state,
        currentScriptRev: entry.snapshot.currentScriptRev,
        reasonCode: params.reasonCode ?? null,
        errorMessage: params.errorMessage ?? null,
        finishedAt,
        result: params.result,
      });
      const detail =
        params.detail !== undefined ? params.detail : await deps.readDetail(workId, episodeId).catch(() => null);
      entry.snapshot = {
        ...entry.snapshot,
        state: params.state,
        stopping: false,
        stepIndex: stepIndexForState(mode, params.state),
        activeTaskId: null,
        reasonCode: params.reasonCode ?? null,
        errorMessage: params.errorMessage ?? null,
        failedCueId: params.failedCueId ?? null,
        mixRev: params.result?.mixRev ?? entry.snapshot.mixRev,
        recordedCount: params.recordedCount ?? entry.snapshot.recordedCount,
        reusedCount: params.reusedCount ?? entry.snapshot.reusedCount,
        message:
          (params.message ?? defaultMessageForState(params.state, params.errorMessage ?? null)) +
          (params.state === 'succeeded' ? recordingCostNote(db, runId) : ''),
        seq: finishedAt,
        updatedAtMs: finishedAt,
        finishedAtMs: finishedAt,
      };
      emitEvent('settled', entry.snapshot, detail);
      activeRuns.delete(runId);

      logDiagnostic('production', 'run-settled', {
        durationMs: Date.now() - startedAt,
        meta: {
          jobId: runId,
          scope,
          mode,
          state: params.state,
          reasonCode: params.reasonCode ?? null,
          doneEffects: entry.snapshot.doneEffects,
          doneSegments: entry.snapshot.doneSegments,
        },
      });

      if (params.state === 'succeeded') return { status: 'completed', detail: entry.snapshot.message };
      if (params.state === 'paused' || params.state === 'stopped' || params.state === 'cancelled') {
        return { status: 'killed', detail: entry.snapshot.message };
      }
      return { status: 'failed', detail: entry.snapshot.message };
    };

    try {
      let currentScriptRev = entry.snapshot.currentScriptRev;
      const initialDetail = await deps.readDetail(workId, episodeId);
      if (!initialDetail || initialDetail.episode.scriptRev !== currentScriptRev) {
        return await settleRun({
          state: 'scope_changed',
          reasonCode: 'STALE',
          errorMessage: '本集剧本在制作启动前已发生变化，请重新确认制作范围。',
          detail: initialDetail,
        });
      }
      let latestDetail = initialDetail;

      // ================= 阶段一：生成并关联待生成音效 =================
      if (entry.snapshot.effects.length > 0) {
        if (!deps.speech) {
          return await settleRun({
            state: 'failed',
            reasonCode: 'CONFIG',
            errorMessage: '音效生成服务不可用，请重启应用后重试。',
            detail: latestDetail,
          });
        }

        const totalCueCount = entry.snapshot.effects.reduce((sum, item) => sum + item.cueIds.length, 0);
        let doneCueCount = entry.snapshot.effects.reduce(
          (sum, item) => sum + (item.state === 'attached' ? item.cueIds.length : 0),
          0
        );

        const speech = deps.speech;
        const effects = entry.snapshot.effects;
        const concurrency = deps.effectConcurrency ?? 1;
        let changed = false;
        const inScope = (): boolean => {
          if (!changed) {
            const row = db
              .prepare('SELECT script_rev FROM episodes WHERE work_id=? AND id=? AND archived_at IS NULL')
              .get(workId, episodeId);
            changed = Number(row?.script_rev) !== currentScriptRev;
          }
          return !changed && !entry.abortOnDelete.signal.aborted;
        };

        const prepareEffect = async (effect: ProductionJobEffectItem): Promise<void> => {
          const firstCue = latestDetail.soundCues.find((c) => c.id === effect.cueIds[0]);
          const input = { kind: 'sfx' as const, prompt: effect.prompt, seconds: effect.seconds };
          const cueLabel = (firstCue?.label ?? effect.label).slice(0, 22);

          let libraryItemId = effect.libraryItemId;
          if (!libraryItemId) {
            const genJobId = effect.generationJobId;
            const currentJobRow = genJobId
              ? db.prepare('SELECT state FROM generation_jobs WHERE id = ?').get(genJobId)
              : undefined;
            const jobState = currentJobRow ? String(currentJobRow.state) : effect.state;

            let speechJob: SpeechJob;
            if (jobState === 'planned' && genJobId) {
              updateRunEffectInDb(runId, effect.ordinal, { generationJobId: genJobId, state: 'sending' });
              effect.state = 'sending';
              pushProgress({
                state: 'running_sfx',
                activeTaskId: genJobId,
                message: `音效 ${doneCueCount + 1}/${totalCueCount} · 正在生成 · ${cueLabel}`,
              });
              speechJob = await speech.confirm({
                jobId: genJobId,
                input,
                approveCost: true,
                ...(effect.retryJobId ? { retryJobId: effect.retryJobId } : {}),
              });
            } else {
              speechJob = (await speech.plan(input)).job;
            }

            if (
              speechJob.state === 'received' &&
              !entry.abortOnDelete.signal.aborted &&
              (concurrency === 1 || jobState === 'received')
            ) {
              pushProgress({
                state: 'running_sfx',
                activeTaskId: speechJob.id,
                message: `音效 ${doneCueCount + 1}/${totalCueCount} · 正在下载 · ${cueLabel}`,
              });
              speechJob = await speech.recover(speechJob.id);
            }

            if (speechJob.state !== 'ready' || !speechJob.hasAudio) {
              const failState: ProductionJobEffectItem['state'] =
                speechJob.state === 'unknown' ? 'unknown' : speechJob.state === 'received' ? 'received' : 'failed';
              const errMsg =
                speechJob.state === 'unknown'
                  ? `生成结果未知，可能已计费，请先核对百炼回执 ${speechJob.requestId ?? speechJob.id}`
                  : speechJob.state === 'received'
                    ? '音效下载未完成，已保留云端回执，重试将优先续传且不重复计费。'
                    : '音效生成未完成，请重试或移除此处。';
              effect.state = failState;
              effect.errorMessage = errMsg;
              updateRunEffectInDb(runId, effect.ordinal, {
                generationJobId: speechJob.id,
                state: failState,
                errorMessage: errMsg,
              });
              return;
            }

            pushProgress({
              state: 'running_sfx',
              activeTaskId: null,
              message: `音效 ${doneCueCount + 1}/${totalCueCount} · 正在保存 · ${cueLabel}`,
            });
            const category = firstCue?.kind === 'ambience' ? '环境' : '其他';
            libraryItemId = await speech.save({
              jobId: speechJob.id,
              input,
              name: [...input.prompt].slice(0, 100).join(''),
              effect: { category, keywords: [category], loop: firstCue?.playMode === 'loop' },
            });
            effect.generationJobId = speechJob.id;
            effect.libraryItemId = libraryItemId;
            effect.state = 'ready';
            updateRunEffectInDb(runId, effect.ordinal, {
              generationJobId: speechJob.id,
              libraryItemId,
              state: 'ready',
            });
          }
        };

        const attachEffect = async (effect: ProductionJobEffectItem): Promise<void> => {
          const libraryItemId = effect.libraryItemId!;
          // 每个点位沿用上一笔挂接后的版本，任何外部改稿都不能被覆盖。
          for (const cueId of effect.cueIds) {
            if (!inScope()) return;
            const cue = latestDetail.soundCues.find((c) => c.id === cueId);
            if (!cue || cue.decision === 'matched') {
              doneCueCount += 1;
              continue;
            }
            pushProgress({
              state: 'running_sfx',
              activeTaskId: null,
              message: `音效 ${Math.min(doneCueCount + 1, totalCueCount)}/${totalCueCount} · 正在关联 · ${cue.label.slice(0, 22)}`,
            });
            const saved = await deps.attachSoundCue({
              workId,
              episodeId,
              baseScriptRev: currentScriptRev,
              cueId: cue.id,
              kind: 'sfx',
              libraryItemId,
              startLineId: cue.startLineId,
              endLineId: cue.endLineId,
              anchorKind: cue.anchorKind,
              gainDb: cue.gainDb,
              fadeInMs: cue.fadeInMs,
              fadeOutMs: cue.fadeOutMs,
              playMode: cue.playMode,
              waitBeforeNextLine: Boolean(cue.waitBeforeLineId),
            });
            currentScriptRev = saved.detail.episode.scriptRev!;
            latestDetail = saved.detail;
            updateRunStateInDb(runId, { state: 'running_sfx', currentScriptRev });
            entry.snapshot.currentScriptRev = currentScriptRev;
            doneCueCount += 1;
          }

          effect.state = 'attached';
          updateRunEffectInDb(runId, effect.ordinal, { libraryItemId, state: 'attached' });
          pushProgress({
            state: 'running_sfx',
            doneEffects: entry.snapshot.effects.filter((item) => item.state === 'attached').length,
            currentScriptRev,
            message: `已完成音效 ${doneCueCount}/${totalCueCount}`,
          });
        };

        await runEffectQueue(effects, concurrency, () => !entry.stopping && inScope(), prepareEffect, attachEffect);
        const failed = effects.filter((item) => item.errorMessage);
        if (failed.length || changed || entry.stopping || entry.abortOnDelete.signal.aborted) {
          for (const item of effects) {
            if (item.state !== 'planned') continue;
            updateRunEffectInDb(runId, item.ordinal, { state: 'cancelled' });
            item.state = 'cancelled';
            if (item.generationJobId) speech.cancel(item.generationJobId);
          }
        }
        if (failed.length) {
          const issue = failed.find((item) => item.state === 'unknown') ?? failed[0];
          return await settleRun({
            state: 'failed',
            reasonCode:
              issue.state === 'unknown'
                ? 'EFFECT_UNKNOWN'
                : issue.state === 'received'
                  ? 'DOWNLOAD_FAILED'
                  : 'EFFECT_FAILED',
            errorMessage: failed.map((item) => item.errorMessage).join('。'),
            failedCueId: issue.cueIds[0] ?? null,
            detail: latestDetail,
          });
        }
        if (changed)
          return await settleRun({
            state: 'scope_changed',
            reasonCode: 'SCOPE_CHANGED',
            errorMessage: '制作期间本集剧本已被修改，已保留入库音效，请重新确认制作范围。',
          });
      }

      // ================= 阶段二：重新核对人声与制作范围（verifying_scope） =================
      if (entry.stopping || entry.abortOnDelete.signal.aborted) {
        return await settleRun({
          state: 'stopped',
          reasonCode: 'USER_STOP',
          errorMessage:
            entry.snapshot.doneEffects > 0
              ? `已停止后续制作，已完成的 ${entry.snapshot.doneEffects} 项音效已入库并关联。`
              : '已停止后续制作，未发起人声录制。',
          detail: latestDetail,
        });
      }

      updateRunStateInDb(runId, { state: 'verifying_scope', currentScriptRev });
      pushProgress({
        state: 'verifying_scope',
        stepIndex: 0,
        activeTaskId: null,
        message: entry.snapshot.effects.length > 0 ? '音效已就绪，正在核对人声制作范围…' : '正在核对参考干声与授权…',
      });

      const verifiedDetail = await deps.readDetail(workId, episodeId);
      if (!verifiedDetail || verifiedDetail.episode.scriptRev !== currentScriptRev) {
        return await settleRun({
          state: 'scope_changed',
          reasonCode: 'SCOPE_CHANGED',
          errorMessage: '制作期间本集剧本已被修改，已保留已完成音效，请重新确认制作范围。',
          detail: verifiedDetail,
        });
      }

      // 核对本次范围内不应残留未授权的待处理音效
      const remainingScopedAutoCues = verifiedDetail.soundCues.filter((cue) => {
        if (cue.decision !== 'pending' || !cue.autoGenerate || cue.kind === 'bgm') return false;
        if (scope === 'trial') {
          const seg = verifiedDetail.segments.find((s) => s.id === segmentId);
          return Boolean(seg && seg.lineIds.includes(cue.startLineId));
        }
        return true;
      });
      if (remainingScopedAutoCues.length > 0) {
        return await settleRun({
          state: 'scope_changed',
          reasonCode: 'SCOPE_CHANGED',
          errorMessage: '制作期间新增了待生成音效，已保留已完成内容，请重新确认制作范围。',
          detail: verifiedDetail,
        });
      }

      const verifiedVocal = await planRunScope(db, settings, verifiedDetail, {
        scope,
        segmentId,
        forceRerecord,
      });
      if (
        !verifiedVocal.ok ||
        verifiedVocal.pendingCueLabels.length > 0 ||
        verifiedVocal.vocalScopeHash !== manifest.vocalScopeHash
      ) {
        return await settleRun({
          state: 'scope_changed',
          reasonCode: 'SCOPE_CHANGED',
          errorMessage: '制作期间角色音色、台词或制作范围发生变化，已保留已完成音效，请重新确认后再继续配音。',
          detail: verifiedDetail,
        });
      }

      // ================= 阶段三：执行人声录制（running_speech） =================
      let doneSegments = 0;
      let doneLines = 0;

      if (mode === 'trial_reuse') {
        return await settleRun({
          state: 'succeeded',
          recordedCount: 0,
          reusedCount: 1,
          message: '音效已补齐，本段录音可直接使用。',
          detail: verifiedDetail,
        });
      }

      if (mode === 'trial_record' || mode === 'record_and_mix') {
        let speechConfig: SpeechConnection | undefined;
        try {
          if (manifest.engine === 'qwen') speechConfig = await settings.speechConnection();
        } catch (error) {
          return await settleRun({
            state: 'failed',
            reasonCode: 'CONFIG',
            errorMessage: error instanceof SettingsError ? error.message : '尚未配置百炼千问语音服务。',
            detail: verifiedDetail,
          });
        }

        if (
          (speechConfig && speechConfig.workspaceId !== manifest.workspaceId) ||
          manifest.accountScope !== verifiedVocal.accountScope ||
          manifest.priceVersion !== VOICE_RATES.version
        ) {
          return await settleRun({
            state: 'scope_changed',
            reasonCode: 'WORKSPACE_CHANGED',
            errorMessage: '语音服务业务空间已变更，请重新确认后再配音。',
          });
        }
        pushProgress({ message: '正在准备并校验参考干声…' });
        // 先在内存中校验并读取全部参考干声 SHA-256，校验失败不建报价不扣费
        const root = rootOf(db);
        const refDataUrlCache = new Map<string, string>();
        try {
          for (const job of verifiedVocal.plannedJobs) {
            for (const ref of job.compiledInput.refs) {
              const cacheKey = `${ref.assetId}:${ref.sha256}`;
              if (refDataUrlCache.has(cacheKey)) continue;
              const audioBytes = await readAudio(db, root, ref.assetId);
              if (sha(audioBytes) !== ref.sha256) {
                return await settleRun({
                  state: 'failed',
                  reasonCode: 'REFERENCE_CHANGED',
                  errorMessage: '本地参考音频文件已变动或损坏，已中止发送，未产生人声扣费。',
                  detail: verifiedDetail,
                });
              }
              refDataUrlCache.set(cacheKey, `data:${ref.mime};base64,${audioBytes.toString('base64')}`);
            }
          }
        } catch (error) {
          return await settleRun({
            state: 'failed',
            reasonCode: 'REFERENCE_MISSING',
            errorMessage: error instanceof SpeechError ? error.message : '读取本地参考音频失败，未发起人声请求。',
            detail: verifiedDetail,
          });
        }

        // 在最新 currentScriptRev 上原子建报价并授权，完整满足 SQLite guard_send 等全部触发器约束
        const quoteId = randomUUID();
        const effectiveConsentAt = consentAt ?? approvedAt;
        // 原截止时间只用于验证首次确认，后续逐笔校验本次授权的范围和状态。
        const quoteExpiresAt = runExpiresAt;
        const quoteManifest = {
          schemaVersion: 1,
          scope: scope === 'trial' ? 'segment' : 'episode',
          productionRunId: runId,
          workId,
          episodeId,
          scriptRev: currentScriptRev,
          workspaceId: manifest.workspaceId,
          engine: manifest.engine,
          accountScope: manifest.accountScope,
          quoteId,
          model: manifest.model,
          priceVersion: manifest.priceVersion,
          expiresAtMs: quoteExpiresAt,
          estimatedMicros: manifest.estimatedMicros,
          reuse: verifiedVocal.reuseSegments.map((s) => ({ segmentId: s.segmentId, lineCount: s.lineCount })),
          record: verifiedVocal.plannedJobs.map((j) => ({
            segmentId: j.segmentId,
            lineIds: j.segLines.map((l) => l.id),
            inputHash: j.inputHash,
            sceneSound: j.sceneSound,
          })),
        };
        const requestEntries: Array<{
          requestId: string;
          job: (typeof verifiedVocal.plannedJobs)[number];
        }> = [];

        try {
          transaction(db, () => {
            db.prepare(
              `INSERT INTO quotes(id, work_id, episode_id, script_rev, workspace_id, manifest_hash, manifest_json, price_version, expires_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(
              quoteId,
              workId,
              episodeId,
              currentScriptRev,
              manifest.workspaceId,
              hashJson(quoteManifest),
              JSON.stringify(quoteManifest),
              manifest.priceVersion,
              quoteExpiresAt
            );

            const insReq = db.prepare(
              `INSERT INTO requests(id, quote_id, ordinal, model, input_hash, segment_id, scene_direction, compiled_input_json, estimated_micros, trial_choice, state)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned')`
            );
            const insRef = db.prepare(
              `INSERT INTO request_refs(request_id, slot, ref_id, voice_id, voice_version, asset_id, sha256)
               VALUES (?, ?, ?, ?, ?, ?, ?)`
            );
            const insLine = db.prepare(
              `INSERT INTO request_lines(request_id, line_id, position, character_id, slot)
               VALUES (?, ?, ?, ?, ?)`
            );

            for (let i = 0; i < verifiedVocal.plannedJobs.length; i++) {
              const job = verifiedVocal.plannedJobs[i];
              const requestId = randomUUID();
              requestEntries.push({ requestId, job });
              insReq.run(
                requestId,
                quoteId,
                i + 1,
                manifest.model,
                job.inputHash,
                job.segmentId,
                job.sceneSound,
                JSON.stringify(
                  job.ark
                    ? { ...job.compiledInput, accountScope: job.ark.accountScope, request: job.ark.request }
                    : { ...job.compiledInput, seed: recordingSeed(requestId) }
                ),
                job.ark?.estimatedMicros ?? null,
                scope === 'trial' && verifiedDetail.context?.performance ? 'pending' : null
              );
              if (job.ark)
                for (const [i, version] of job.ark.versions.entries()) {
                  const role = job.ark.roles.find((r) => r.slot === i + 1)!;
                  insRef.run(requestId, i + 1, null, role.voiceId, version, null, null);
                }
              for (const ref of job.refs) {
                insRef.run(requestId, ref.slot, ref.refId, ref.voiceId, ref.voiceVersion, ref.assetId, ref.sha256);
              }
              for (let li = 0; li < job.segLines.length; li++) {
                const line = job.segLines[li];
                insLine.run(requestId, line.id, li + 1, line.characterId, line.slot);
              }
            }

            db.prepare(
              `UPDATE quotes SET approved_at = ?, reference_consent_at = ?
               WHERE id = ? AND approved_at IS NULL`
            ).run(approvedAt, effectiveConsentAt, quoteId);

            db.prepare(
              `UPDATE production_runs SET quote_id = ?, state = 'running_speech', updated_at = max(updated_at, ?)
               WHERE id = ?`
            ).run(quoteId, Date.now(), runId);
          });
        } catch (error) {
          return await settleRun({
            state: 'scope_changed',
            reasonCode: 'GUARD_REJECTED',
            errorMessage: error instanceof Error ? error.message : '人声录制授权校验未通过，未发起请求。',
            detail: verifiedDetail,
          });
        }

        const totalSegments = requestEntries.length;
        for (let i = 0; i < requestEntries.length; i++) {
          const { requestId, job } = requestEntries[i];

          // 主动停止：不再提交后续未发送的计费请求，保留已完成的录音供下次复用
          if (entry.stopping || entry.abortOnDelete.signal.aborted) {
            db.prepare("UPDATE requests SET state = 'cancelled' WHERE quote_id = ? AND state = 'planned'").run(quoteId);
            return await settleRun({
              state: 'stopped',
              reasonCode: 'USER_STOP',
              recordedCount: doneSegments,
              errorMessage:
                doneSegments > 0
                  ? `已停止后续制作，已完成的 ${doneSegments} / ${totalSegments} 段录音已保留可供下次复用。`
                  : '已停止后续制作，未发起人声录制。',
            });
          }

          pushProgress({
            state: 'running_speech',
            stepIndex: 1,
            doneSegments,
            totalSegments,
            doneLines,
            activeTaskId: requestId,
            message:
              scope === 'trial' ? '正在合成并下载本段试制人声…' : `正在合成第 ${i + 1} / ${totalSegments} 段新录人声…`,
          });

          let arkConfig;
          try {
            if ((manifest.engine === 'ark') !== !!job.ark) throw new WorkError('配音引擎不一致，请重新报价。');
            if (job.ark) {
              arkConfig = await settings.recordingConnection?.('ark');
              if (arkConfig?.engine !== 'ark' || arkConfig.accountScope !== manifest.accountScope)
                throw new WorkError('火山授权已改变，请重新报价。');
            } else {
              const current = await settings.speechConnection();
              if (current.workspaceId !== manifest.workspaceId || current.apiKey !== speechConfig?.apiKey)
                throw new WorkError('千问授权已改变，请重新报价。');
              speechConfig = current;
            }
            if (entry.stopping || entry.abortOnDelete.signal.aborted) throw new WorkError('已停止后续制作。');
            transaction(db, () => {
              const updatedReq = db
                .prepare("UPDATE requests SET state = 'sending' WHERE id = ? AND state = 'planned'")
                .run(requestId);
              if (updatedReq.changes !== 1) {
                throw new WorkError('录制段状态异常，已停止后续发送。');
              }
            });
          } catch (error) {
            db.prepare("UPDATE requests SET state = 'cancelled' WHERE quote_id = ? AND state = 'planned'").run(quoteId);
            return await settleRun({
              state: 'scope_changed',
              reasonCode: 'GUARD_REJECTED',
              recordedCount: doneSegments,
              errorMessage: error instanceof Error ? error.message : '本段触发安全拦截，已保留此前成功的录音。',
            });
          }

          const sortedRefs = [...job.compiledInput.refs].sort((a, b) => a.slot - b.slot);
          const referencesPayload = sortedRefs.map((ref) => ({
            audio_data: refDataUrlCache.get(`${ref.assetId}:${ref.sha256}`)!,
          }));

          const segmentStart = Date.now();
          const outcome =
            job.ark && arkConfig?.engine === 'ark'
              ? await executeArkRequest(db, arkConfig, job.ark, job.compiledInput, requestId, currentScriptRev, deps)
              : await executeSendingRequest(db, deps.transport, deps.activeControllers, deps.codec, {
                  onProgress: (label, stage, downloadedBytes) =>
                    pushProgress({
                      state: 'running_speech',
                      stepIndex: 1,
                      doneSegments,
                      totalSegments,
                      doneLines,
                      activeTaskId: requestId,
                      recording: {
                        segmentNumber: job.segmentNumber,
                        firstPosition: job.firstPosition,
                        lastPosition: job.lastPosition,
                        characters: job.characterNames,
                        excerpt: [...job.compiledInput.lines[0].body].slice(0, 48).join(''),
                        startedAtMs: segmentStart,
                        stage,
                        downloadedBytes,
                      },
                      message: label,
                    }),
                  workId,
                  episodeId,
                  scriptRev: currentScriptRev,
                  requestId,
                  segmentId: job.segmentId,
                  speechConfig: speechConfig!,
                  compiled: job.compiledInput,
                  referencesPayload,
                });

          if (!outcome.ok) {
            db.prepare("UPDATE requests SET state = 'cancelled' WHERE quote_id = ? AND state = 'planned'").run(quoteId);
            const remaining = totalSegments - doneSegments - 1;
            const partialPrefix = doneSegments > 0 ? `已保留 ${doneSegments} 段录音。` : '';
            const unsent = remaining > 0 ? `后续 ${remaining} 段未发送。` : '';
            return await settleRun({
              state: 'failed',
              reasonCode: outcome.code,
              recordedCount: doneSegments,
              errorMessage: `${partialPrefix}第 ${job.segmentNumber} 段（第 ${job.firstPosition}–${job.lastPosition} 句）${outcome.message}${unsent}`,
            });
          }

          doneSegments += 1;
          doneLines += job.compiledInput.lines.length;
          pushProgress({
            state: 'running_speech',
            stepIndex: 1,
            doneSegments,
            totalSegments,
            doneLines,
            recording: undefined,
            activeTaskId: null,
            message: `已保存第 ${job.segmentNumber} 段`,
            recordedCount: doneSegments,
          });
        }
      }

      // ================= 阶段四：完成单段试制或执行本地混音 =================
      if (scope === 'trial') {
        return await settleRun({
          state: 'succeeded',
          recordedCount: doneSegments,
          reusedCount: doneSegments === 0 ? 1 : 0,
          message: verifiedDetail.context?.performance
            ? '试制完成，请回听后选择是否采用。'
            : '单段试制完成，现可直接回听。',
        });
      }

      if (entry.stopping || entry.abortOnDelete.signal.aborted) {
        return await settleRun({
          state: 'stopped',
          reasonCode: 'USER_STOP',
          recordedCount: doneSegments,
          errorMessage: '已停止后续混音，全部已录人声与音效均已保留，可直接免费更新混音。',
        });
      }

      updateRunStateInDb(runId, { state: 'mixing', currentScriptRev });
      pushProgress({
        state: 'mixing',
        stepIndex: mode === 'remix_only' ? 1 : 2,
        doneSegments,
        doneLines,
        activeTaskId: null,
        message: mode === 'remix_only' ? '正在本地合成整集多轨母带…' : '人声已全部就绪，正在本地合成整集多轨母带…',
      });

      const mixStartedAtMs = Date.now();
      const { detail: refreshed, mix } = await renderAndCommitMix(db, deps.readDetail, {
        workId,
        episodeId,
        scriptRev: currentScriptRev,
      });

      return await settleRun({
        state: 'succeeded',
        result: { mixRev: mix.rev, mixStartedAtMs },
        recordedCount: doneSegments,
        reusedCount: manifest.reusedSegmentCount,
        message:
          doneSegments === 0
            ? `已更新混音（版本 ${mix.rev}，新增人声请求为 0）`
            : `整集配音与混音完成（版本 ${mix.rev}，新录 ${doneSegments} 段 · 复用 ${manifest.reusedSegmentCount} 段）`,
        detail: refreshed,
      });
    } catch (error) {
      return await settleRun({
        state: 'failed',
        reasonCode: 'PRODUCE_ERROR',
        errorMessage: error instanceof Error ? error.message : '后台制作执行失败，已完成内容已保留。',
      });
    }
  };

  return {
    async planProductionJob(rawInput: PlanProductionJobInput): Promise<PlanProductionJobResult> {
      const parsed = planProductionJobSchema.safeParse(rawInput);
      if (!parsed.success) {
        const msg = parsed.error.issues[0]?.message || '制作规划参数无效。';
        return { ok: false, code: 'PRECHECK', message: msg, firstIssueLineId: null, issues: [msg] };
      }
      const input = parsed.data;
      const detail = await deps.readDetail(input.workId, input.episodeId);
      if (!detail || detail.episode.scriptRev === null) {
        return {
          ok: false,
          code: 'STALE',
          message: '本集尚未准备好剧本。',
          firstIssueLineId: null,
          issues: ['本集尚未准备好剧本。'],
        };
      }
      if (detail.episode.scriptRev !== input.baseScriptRev) {
        return {
          ok: false,
          code: 'STALE',
          message: '本集剧本已更新，请刷新后重新核对范围。',
          firstIssueLineId: null,
          issues: ['本集剧本已更新，请刷新后重新核对范围。'],
        };
      }

      const activeRun =
        findInMemoryActiveByEpisode(input.workId, input.episodeId) ??
        (() => {
          const row = db
            .prepare(
              `SELECT id FROM production_runs
               WHERE work_id = ? AND episode_id = ?
                 AND state IN ('running_sfx','verifying_scope','running_speech','mixing')
               LIMIT 1`
            )
            .get(input.workId, input.episodeId);
          return row ? readProductionRunSnapshotFromDb(db, String(row.id)) : null;
        })();
      if (activeRun) {
        return {
          ok: false,
          code: 'IN_FLIGHT',
          message: '本集已有正在执行的制作任务，请等待完成或先停止后再发起。',
          firstIssueLineId: null,
          issues: ['本集已有正在执行的制作任务，请等待完成或先停止后再发起。'],
          activeJobId: activeRun.jobId,
        };
      }

      const vocal = await planRunScope(db, settings, detail, {
        scope: input.scope,
        segmentId: input.segmentId ?? null,
        forceRerecord: input.forceRerecord,
      });
      if (!vocal.ok) {
        return vocal;
      }

      const targetSeg = input.scope === 'trial' ? detail.segments.find((s) => s.id === input.segmentId) : null;
      const scopedCues =
        input.scope === 'trial'
          ? detail.soundCues.filter((c) => targetSeg && targetSeg.lineIds.includes(c.startLineId))
          : detail.soundCues;

      let effects: Awaited<ReturnType<typeof planScopedEffects>>;
      try {
        if (!deps.speech && input.scope === 'episode') {
          vocal.pendingCueLabels = scopedCues.filter((c) => c.decision === 'pending').map((c) => c.label);
        }
        effects = await planScopedEffects(deps.speech, deps.speech ? scopedCues : []);
      } catch (error) {
        const msg =
          error instanceof SpeechError || error instanceof SettingsError || error instanceof WorkError
            ? error.message
            : '规划随制作生成的音效失败，请检查语音配置后重试。';
        const code =
          error instanceof SettingsError || msg.includes('配置')
            ? 'CONFIG'
            : msg.includes('仍在生成')
              ? 'IN_FLIGHT'
              : 'PRECHECK';
        return { ok: false, code, message: msg, firstIssueLineId: null, issues: [msg] };
      }

      const now = Date.now();
      const expiresAtMs = now + deps.quoteTtlMs;
      const runId = randomUUID();
      const approvedScopeHash = computeApprovedScopeHash(vocal.vocalScopeHash, effects.items);
      const manifest: ProductionRunManifest = {
        schemaVersion: 1,
        scope: input.scope,
        segmentId: input.scope === 'trial' ? input.segmentId! : null,
        forceRerecord: input.forceRerecord,
        mode: vocal.mode,
        engine: vocal.engine,
        accountScope: vocal.accountScope,
        priceVersion: VOICE_RATES.version,
        model: vocal.model,
        workspaceId: vocal.workspaceId,
        vocalScopeHash: vocal.vocalScopeHash,
        authorizedCueIds: effects.items.flatMap((item) => item.cueIds),
        totalEffects: effects.items.length,
        totalSegments: vocal.recordSegments.length,
        totalLines: vocal.newLineCount,
        reusedLines: vocal.reusedLineCount,
        reusedSegmentCount: vocal.reuseSegments.length,
        estimatedMicros: effects.newRequestCount === 0 ? vocal.estimatedMicros : null,
      };

      transaction(db, () => {
        db.prepare(
          `INSERT INTO production_runs(
             id, work_id, episode_id, scope, segment_id, force_rerecord, mode, workspace_id,
             base_script_rev, current_script_rev, approved_scope_hash, manifest_json,
             state, expires_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?, ?)`
        ).run(
          runId,
          input.workId,
          input.episodeId,
          input.scope,
          manifest.segmentId,
          input.forceRerecord ? 1 : 0,
          vocal.mode,
          vocal.workspaceId,
          detail.episode.scriptRev!,
          detail.episode.scriptRev!,
          approvedScopeHash,
          JSON.stringify(manifest),
          expiresAtMs,
          now,
          now
        );

        const insEffect = db.prepare(
          `INSERT INTO production_run_effects(
             run_id, ordinal, prompt_key, cue_ids_json, prompt, seconds,
             generation_job_id, retry_job_id, library_item_id, state, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
        );
        for (const item of effects.items) {
          insEffect.run(
            runId,
            item.ordinal,
            item.promptKey,
            JSON.stringify(item.cueIds),
            item.prompt,
            item.seconds,
            item.generationJobId,
            item.retryJobId,
            item.state,
            now
          );
        }
      });

      logDiagnostic('production', 'run-planned', {
        meta: {
          jobId: runId,
          scope: input.scope,
          mode: vocal.mode,
          recordSegments: vocal.recordSegments.length,
          reuseSegments: vocal.reuseSegments.length,
          effectRequests: effects.newRequestCount,
          effectRetries: effects.retryRequestCount,
        },
      });

      return {
        ok: true,
        jobId: runId,
        scope: input.scope,
        mode: vocal.mode,
        workId: input.workId,
        episodeId: input.episodeId,
        baseScriptRev: detail.episode.scriptRev!,
        model: vocal.model,
        workspaceId: vocal.workspaceId,
        expiresAtMs,
        engine: vocal.engine,
        priceVersion: manifest.priceVersion,
        estimatedMicros: manifest.estimatedMicros,
        cast: recordingCast(db, detail, vocal.recordSegments),
        effects,
        ...(input.scope === 'trial' && vocal.trial
          ? {
              trial: {
                ...vocal.trial,
                references: vocal.references,
              },
            }
          : {}),
        ...(input.scope === 'episode'
          ? {
              episode: {
                mode: vocal.mode === 'remix_only' ? 'remix_only' : 'record_and_mix',
                recordSegments: vocal.recordSegments,
                reuseSegments: vocal.reuseSegments,
                newLineCount: vocal.newLineCount,
                reusedLineCount: vocal.reusedLineCount,
                references: vocal.references,
                pendingCueLabels: vocal.pendingCueLabels,
              },
            }
          : {}),
      };
    },

    cancelProductionJob(rawInput: CancelProductionJobInput): boolean {
      const parsed = jobLocatorSchema.safeParse(rawInput);
      if (!parsed.success) return false;
      const { workId, episodeId, jobId } = parsed.data;
      const plannedEffectJobIds: string[] = [];
      const cancelled = transaction(db, () => {
        const row = db
          .prepare('SELECT state FROM production_runs WHERE id = ? AND work_id = ? AND episode_id = ?')
          .get(jobId, workId, episodeId);
        if (!row || row.state !== 'planned') return false;
        const now = Date.now();
        const effectRows = db
          .prepare("SELECT generation_job_id FROM production_run_effects WHERE run_id = ? AND state = 'planned'")
          .all(jobId);
        for (const eff of effectRows) {
          if (eff.generation_job_id) plannedEffectJobIds.push(String(eff.generation_job_id));
        }
        db.prepare(
          "UPDATE production_run_effects SET state = 'cancelled', updated_at = max(updated_at, ?) WHERE run_id = ? AND state = 'planned'"
        ).run(now, jobId);
        db.prepare(
          "UPDATE production_runs SET state = 'cancelled', updated_at = max(updated_at, ?), finished_at = ? WHERE id = ? AND state = 'planned'"
        ).run(now, now, jobId);
        return true;
      });
      if (cancelled && deps.speech) {
        for (const genJobId of plannedEffectJobIds) {
          try {
            deps.speech.cancel(genJobId);
          } catch {
            /* 已被其他任务复用或取消的音效任务忽略 */
          }
        }
      }
      return cancelled;
    },

    async confirmProductionJob(rawInput: ConfirmProductionJobInput): Promise<ConfirmProductionJobResult> {
      const parsed = confirmProductionJobSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          code: 'INVALID_INPUT',
          message: parsed.error.issues[0]?.message || '制作确认参数无效。',
        };
      }
      const { workId, episodeId, jobId, approveCost, consentToUpload } = parsed.data;

      const row = db
        .prepare(
          `SELECT id, scope, segment_id, mode, workspace_id, base_script_rev, current_script_rev,
                  manifest_json, approved_scope_hash, state, expires_at, created_at
           FROM production_runs WHERE id = ? AND work_id = ? AND episode_id = ?`
        )
        .get(jobId, workId, episodeId);
      if (!row) {
        return { ok: false, code: 'NOT_FOUND', message: '未找到对应的制作计划，请重新核对范围。' };
      }
      if (row.state !== 'planned') {
        const existing = activeRuns.get(jobId)?.snapshot ?? readProductionRunSnapshotFromDb(db, jobId);
        return {
          ok: false,
          code: 'ALREADY_STARTED',
          message: '该制作计划已提交或已结束，请勿重复确认。',
          snapshot: existing,
        };
      }
      const active = findInMemoryActiveByEpisode(workId, episodeId);
      if (active) {
        return {
          ok: false,
          code: 'IN_FLIGHT',
          message: '本集已有正在执行的制作任务，请等待完成后再发起。',
          snapshot: active,
        };
      }
      const expiresAt = Number(row.expires_at);
      if (Date.now() >= expiresAt) {
        return { ok: false, code: 'QUOTE_EXPIRED', message: '制作报价已过期，请重新核对范围后再确认。' };
      }

      const manifest = parseManifest(String(row.manifest_json));
      const effects = readRunEffectsFromDb(db, jobId);
      const needsVocalRecord = manifest.mode === 'record_and_mix' || manifest.mode === 'trial_record';
      const newEffectCount = effects.filter((e) => e.state === 'planned').length;

      if ((needsVocalRecord || newEffectCount > 0) && !approveCost) {
        return { ok: false, code: 'CONSENT_REQUIRED', message: '请先明确勾选计费确认后再开始制作。' };
      }
      if (needsVocalRecord && !consentToUpload) {
        return { ok: false, code: 'CONSENT_REQUIRED', message: '请先明确勾选参考干声使用与上传授权。' };
      }

      const detail = await deps.readDetail(workId, episodeId);
      if (!detail || detail.episode.scriptRev !== Number(row.base_script_rev)) {
        return { ok: false, code: 'STALE', message: '本集剧本已更新，请重新核对制作范围。' };
      }

      if (detail.work.speechEngine !== manifest.engine || manifest.priceVersion !== VOICE_RATES.version) {
        return { ok: false, code: 'STALE', message: '作品配音引擎已变更，请重新核对制作范围。' };
      }

      if (manifest.scope === 'episode') {
        const unchosenPending = detail.soundCues.find(
          (c) => c.decision === 'pending' && (!deps.speech || !c.autoGenerate)
        );
        if (unchosenPending) {
          return {
            ok: false,
            code: 'PENDING_CUES',
            message: `声音安排「${unchosenPending.label}」仍未处理，请先确认是否略过旧版独立轨。`,
          };
        }
      }

      if (needsVocalRecord && manifest.engine === 'qwen') {
        let speechConfig: SpeechConnection;
        try {
          speechConfig = await settings.speechConnection();
        } catch (error) {
          return {
            ok: false,
            code: 'CONFIG',
            message: error instanceof SettingsError ? error.message : '尚未配置百炼千问语音服务。',
          };
        }
        if (speechConfig.workspaceId !== String(row.workspace_id)) {
          return { ok: false, code: 'WORKSPACE_CHANGED', message: '百炼业务空间已切换，请重新核对制作范围。' };
        }
      }

      // 换绑音色、撤销参考音不一定推进剧本版本。续作即使只补人声也要复核原报价。
      if (needsVocalRecord || newEffectCount > 0) {
        const current = await planRunScope(db, settings, detail, {
          scope: manifest.scope,
          segmentId: manifest.segmentId,
          forceRerecord: manifest.forceRerecord,
        });
        if (!current.ok && current.code === 'IN_FLIGHT')
          return { ok: false, code: current.code, message: current.message };
        if (!current.ok || computeApprovedScopeHash(current.vocalScopeHash, effects) !== row.approved_scope_hash) {
          return { ok: false, code: 'STALE', message: '配音或音效范围已变更，请重新核对后再开始制作。' };
        }
      }

      const initialState: ProductionJobState = effects.length > 0 ? 'running_sfx' : 'verifying_scope';
      const approvedAt = Date.now();
      const consentAt = needsVocalRecord ? approvedAt : null;

      try {
        transaction(db, () => {
          const ts = Date.now();
          if (ts >= expiresAt) throw new WorkError('制作报价已过期，请重新核对范围。');
          if (
            newEffectCount > 0 &&
            db
              .prepare(
                `SELECT 1 FROM production_run_effects e JOIN generation_jobs g ON g.id=e.generation_job_id
               WHERE e.run_id=? AND e.state='planned' AND g.state='planned' AND g.expires_at<=? LIMIT 1`
              )
              .get(jobId, ts)
          ) {
            throw new WorkError('音效报价已过期，请重新核对制作范围。');
          }
          const res = db
            .prepare(
              `UPDATE production_runs
               SET state = ?, approved_at = ?, consent_at = ?, updated_at = max(updated_at, ?)
               WHERE id = ? AND state = 'planned' AND expires_at > ?`
            )
            .run(initialState, approvedAt, consentAt, ts, jobId, ts);
          if (res.changes !== 1) {
            throw new WorkError('该制作计划已失效或已提交，请重新核对范围。');
          }
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : '启动制作失败。';
        const isConflict = msg.includes('UNIQUE');
        return {
          ok: false,
          code: isConflict ? 'IN_FLIGHT' : 'QUOTE_EXPIRED',
          message: isConflict ? '本集已有正在执行的制作任务，请等待完成后再发起。' : msg,
        };
      }

      const snapshot: ProductionJobSnapshot = {
        jobId,
        workId,
        episodeId,
        scope: manifest.scope,
        segmentId: manifest.segmentId,
        mode: manifest.mode,
        state: initialState,
        stopping: false,
        seq: 1,
        baseScriptRev: Number(row.base_script_rev),
        currentScriptRev: Number(row.current_script_rev),
        stepIndex: 0,
        doneEffects: effects.filter((e) => e.state === 'attached').length,
        totalEffects: effects.length,
        doneSegments: 0,
        totalSegments: manifest.totalSegments,
        doneLines: 0,
        totalLines: manifest.totalLines,
        reusedLines: manifest.reusedLines,
        activeTaskId: null,
        message:
          effects.length > 0
            ? '正在准备待生成的独立音效…'
            : manifest.mode === 'remix_only'
              ? '正在核对可复用录音与素材…'
              : '正在校验参考干声与授权…',
        reasonCode: null,
        errorMessage: null,
        failedCueId: null,
        mixRev: null,
        recordedCount: 0,
        reusedCount: manifest.reusedSegmentCount,
        effects,
        createdAtMs: Number(row.created_at),
        startedAtMs: approvedAt,
        updatedAtMs: approvedAt,
        finishedAtMs: null,
      };

      const abortOnDelete = new AbortController();
      activeRuns.set(jobId, { stopping: false, abortOnDelete, snapshot });
      emitEvent('started', snapshot);

      const launchPipeline = (
        onProgress?: (msg: string) => void
      ): Promise<{ status: 'completed' | 'killed' | 'failed'; detail?: string }> =>
        executeRunPipeline(jobId, manifest, approvedAt, consentAt, expiresAt, onProgress);

      if (deps.jobs) {
        deps.jobs.start({
          id: `prod-${jobId}`,
          kind: 'production',
          label: manifest.scope === 'trial' ? '单段试制' : '整集制作',
          ownerKey: `work:${workId}`,
          meta: { jobId, workId, episodeId, scope: manifest.scope },
          async run(handle, signal) {
            signal.addEventListener('abort', () => {
              const live = activeRuns.get(jobId);
              if (live) {
                live.stopping = true;
                live.abortOnDelete.abort(signal.reason);
              }
            });
            return launchPipeline((msg) => handle.updateProgress(msg));
          },
        });
      } else {
        void Promise.resolve().then(() => launchPipeline());
      }

      return { ok: true, snapshot: cloneSnapshot(snapshot) };
    },

    stopProductionJob(rawInput: StopProductionJobInput): boolean {
      const parsed = jobLocatorSchema.safeParse(rawInput);
      if (!parsed.success) return false;
      const { workId, episodeId, jobId } = parsed.data;
      const entry = activeRuns.get(jobId);
      if (!entry || entry.snapshot.workId !== workId || entry.snapshot.episodeId !== episodeId) return false;
      if (!ACTIVE_RUN_STATES.has(entry.snapshot.state)) return false;
      if (entry.stopping) return true;
      entry.stopping = true;
      entry.snapshot = {
        ...entry.snapshot,
        stopping: true,
        seq: entry.snapshot.seq + 1,
        message: '已请求停止，等待当前已提交请求完成后停止后续生成…',
        updatedAtMs: Date.now(),
      };
      emitEvent('stopping', entry.snapshot);
      return true;
    },

    getProductionJob(jobId: string): ProductionJobSnapshot | null {
      const parsed = idSchema.safeParse(jobId);
      if (!parsed.success) return null;
      const live = activeRuns.get(parsed.data);
      if (live) return cloneSnapshot(live.snapshot);
      return readProductionRunSnapshotFromDb(db, parsed.data);
    },

    getActiveProductionJob(workId: string, episodeId: string): ProductionJobSnapshot | null {
      const validWorkId = idSchema.safeParse(workId);
      const validEpisodeId = idSchema.safeParse(episodeId);
      if (!validWorkId.success || !validEpisodeId.success) return null;
      const live = findInMemoryActiveByEpisode(validWorkId.data, validEpisodeId.data);
      if (live) return live;
      return readLatestResumableProductionRun(db, validWorkId.data, validEpisodeId.data);
    },

    async resumeProductionJob(rawInput: ResumeProductionJobInput): Promise<ResumeProductionJobResult> {
      const parsed = resumeProductionJobSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new WorkError(parsed.error.issues[0]?.message || '恢复制作参数无效。');
      }
      const { workId, episodeId, jobId } = parsed.data;

      const live = findInMemoryActiveByEpisode(workId, episodeId);
      const initialDetail = await deps.readDetail(workId, episodeId);
      if (!initialDetail || initialDetail.episode.scriptRev === null) {
        throw new WorkError('该单集尚未准备好剧本，无法恢复制作。');
      }
      if (live) {
        return { action: 'already_running', snapshot: live, detail: initialDetail };
      }

      const targetRun = jobId
        ? readProductionRunSnapshotFromDb(db, jobId)
        : readLatestResumableProductionRun(db, workId, episodeId);

      if (
        jobId &&
        (!targetRun ||
          targetRun.workId !== workId ||
          targetRun.episodeId !== episodeId ||
          !RESUMABLE_RUN_STATES.has(targetRun.state))
      ) {
        throw new WorkError('该任务不属于当前单集或已不可恢复，请刷新后重试。');
      }

      // 1. 优先免费续传所有已收到云端回执但尚未落盘的人声录音与音效（零新计费请求）
      let recoveredCount = 0;
      let latestDetail = initialDetail;

      const downloadableSpeech = (latestDetail.recovery ?? []).filter(
        (item) =>
          item.downloadable &&
          (!targetRun ||
            db
              .prepare(
                'SELECT 1 FROM production_runs p JOIN requests r ON r.quote_id = p.quote_id WHERE p.id = ? AND r.id = ?'
              )
              .get(targetRun.jobId, item.requestId))
      );
      for (const item of downloadableSpeech) {
        try {
          latestDetail = await recoverProductionItem(
            db,
            settings,
            {
              readDetail: deps.readDetail,
              transport: deps.transport,
              arkDispatcher: deps.arkDispatcher,
              activeControllers: deps.activeControllers,
              codec: deps.codec,
            },
            { action: 'download', workId, episodeId, requestId: item.requestId }
          );
          recoveredCount += 1;
        } catch {
          /* 单条续传失败保留原回执，留给用户查看错误与再次重试 */
        }
      }

      if (targetRun && deps.speech) {
        const receivedEffects = targetRun.effects.filter(
          (eff) => eff.state === 'received' && Boolean(eff.generationJobId)
        );
        let currentScriptRev = latestDetail.episode.scriptRev!;
        for (const eff of receivedEffects) {
          try {
            const eligible = latestDetail.soundCues.filter((cue) => {
              if (!eff.cueIds.includes(cue.id) || cue.decision !== 'pending' || !cue.autoGenerate || cue.kind === 'bgm')
                return false;
              const expected = buildEffectSpeechInput(cue);
              return expected.prompt === eff.prompt && expected.seconds === eff.seconds;
            });
            if (!eligible.length) continue;
            const recovered = await deps.speech.recover(eff.generationJobId!);
            if (recovered.state !== 'ready' || !recovered.hasAudio) continue;
            const firstCue = eligible[0];
            const input = buildEffectSpeechInput(firstCue);
            const category = firstCue?.kind === 'ambience' ? '环境' : '其他';
            const libraryItemId = await deps.speech.save({
              jobId: recovered.id,
              input,
              name: [...input.prompt].slice(0, 100).join(''),
              effect: { category, keywords: [category], loop: firstCue?.playMode === 'loop' },
            });
            for (const cue of eligible) {
              const attached = await deps.attachSoundCue({
                workId,
                episodeId,
                baseScriptRev: currentScriptRev,
                cueId: cue.id,
                kind: 'sfx',
                libraryItemId,
                startLineId: cue.startLineId,
                endLineId: cue.endLineId,
                anchorKind: cue.anchorKind,
                gainDb: cue.gainDb,
                fadeInMs: cue.fadeInMs,
                fadeOutMs: cue.fadeOutMs,
                playMode: cue.playMode,
                waitBeforeNextLine: Boolean(cue.waitBeforeLineId),
              });
              currentScriptRev = attached.detail.episode.scriptRev!;
              latestDetail = attached.detail;
            }
            updateRunEffectInDb(targetRun.jobId, eff.ordinal, {
              libraryItemId,
              state: 'attached',
              errorMessage: null,
            });
            updateRunStateInDb(targetRun.jobId, {
              state: targetRun.state,
              currentScriptRev,
              reasonCode: targetRun.reasonCode,
              errorMessage: targetRun.errorMessage,
            });
            recoveredCount += 1;
          } catch {
            /* 下载仍失败时保留回执且不触发付费重发 */
          }
        }
      }

      // 2. 重新规划最新剩余范围（自动复用所有已完成音效与录音；绝不自动重试 unknown 或触发隐式计费）
      const scope: ProductionJobScope = targetRun?.scope ?? 'episode';
      const segmentId = scope === 'trial' ? (targetRun?.segmentId ?? undefined) : undefined;
      const plan = await this.planProductionJob({
        workId,
        episodeId,
        baseScriptRev: latestDetail.episode.scriptRev!,
        scope,
        segmentId,
      });

      if (
        recoveredCount > 0 &&
        plan.ok &&
        plan.effects.newRequestCount === 0 &&
        (plan.episode?.recordSegments.length ?? 0) === 0 &&
        !plan.trial
      ) {
        this.cancelProductionJob({ workId, episodeId, jobId: plan.jobId });
        return {
          action: 'recovered_free',
          recoveredCount,
          snapshot: targetRun ? readProductionRunSnapshotFromDb(db, targetRun.jobId) : null,
          detail: latestDetail,
          message: `已免费续传 ${recoveredCount} 项已完成音频，可直接更新混音（新增人声请求为 0）。`,
        };
      }

      return {
        action: 'replan_required',
        plan,
        detail: latestDetail,
        message:
          recoveredCount > 0
            ? `已免费续传 ${recoveredCount} 项音频，请核对剩余制作范围后继续。`
            : '已按最新剧本与已完成资产重新核对剩余制作范围，请确认后继续。',
      };
    },

    subscribeEvents(listener: (event: ProductionJobEvent) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    stopByWork(workId: string): void {
      for (const entry of activeRuns.values()) {
        if (entry.snapshot.workId === workId) {
          entry.stopping = true;
          entry.abortOnDelete.abort('WORK_DELETED');
        }
      }
    },

    dispose(): void {
      for (const entry of activeRuns.values()) {
        entry.stopping = true;
        entry.abortOnDelete.abort('APP_DISPOSE');
      }
      activeRuns.clear();
      listeners.clear();
    },
  };
};
