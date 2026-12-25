import { stepUsageJson } from '@/agent/runtime/step-usage';
import { cleanManuscript } from '@foleystage/shared';
import type {
  EpisodeDirectorContext,
  EpisodePrepareProgress,
  EpisodeScene,
  PrepareEpisodeInput,
  PrepareEpisodeResult,
  StopPrepareInput,
  WorkDefaultMode,
} from '@foleystage/shared';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  buildPrepareChunkContext,
  buildPreviousTail,
  readAssetCandidatesContext,
  readPerformanceMemoryContext,
  readWorkCharactersContext,
} from '@/agent/context';
import { extractJsonObject, prepareChunkOutputSchema } from '@/agent/prompts';
import { transaction } from '@/infrastructure/database';
import { syncWorkBookMdCopy } from '@/modules/books/archive';
import type { SettingsService } from '@/modules/settings';
import { SettingsError } from '@/modules/settings';
import { RESERVED_NARRATOR_NAME, rootOf, WorkError } from '@/modules/works/shared';
import type {
  AnchoredLineRange,
  ChatConnection,
  ChunkCheckpointData,
  DraftPendingPayload,
  ManuscriptChunk,
  PrepareChunkOutput,
  PublishScriptParams,
  WorkerLike,
} from '@/types';
import {
  anchorChunkLinesToManuscript,
  buildContiguousSegments,
  expandIndexedLines,
  scriptIndex,
  splitManuscriptChunks,
  verifyChunkQualityAndCoverage,
} from './prepare-helpers';
import { createCompactPlan } from './compact-plan';
import { createLinePreview } from './prepare-preview';
import { emptyUsage, readRunUsage, reasonMessage, reviewNoise, runWorkerJsonCall } from './worker-call';

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const idSchema = z.string().trim().min(1).max(160);

const prepareEpisodeSchema = z.strictObject({
  operationId: idSchema,
  workId: idSchema,
  episodeId: idSchema,
  resumeAttempt: z.number().int().positive().optional(),
  compactPlan: z.boolean().optional(),
});

const stopPrepareSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  operationId: idSchema.optional(),
});

const episodeKey = (workId: string, episodeId: string): string => `${workId}:${episodeId}`;

export const stopPrepareRun = (
  activePrepare: Map<string, { workId: string; episodeId: string; operationId: string; controller: AbortController }>,
  rawInput: StopPrepareInput
): boolean => {
  const parsed = stopPrepareSchema.safeParse(rawInput);
  if (!parsed.success) return false;
  const key = episodeKey(parsed.data.workId, parsed.data.episodeId);
  const running = activePrepare.get(key);
  if (!running) return false;
  if (parsed.data.operationId && running.operationId !== parsed.data.operationId) return false;
  running.controller.abort();
  return true;
};

export const runPrepareEpisode = async (
  db: DatabaseSync,
  settings: Pick<SettingsService, 'chatConnection'>,
  deps: {
    launchWorker: () => WorkerLike;
    maxChunkChars?: number;
    activePrepare: Map<string, { workId: string; episodeId: string; operationId: string; controller: AbortController }>;
    publishScript: (params: PublishScriptParams) => number;
  },
  rawInput: PrepareEpisodeInput,
  report: (progress: EpisodePrepareProgress) => void
): Promise<PrepareEpisodeResult> => {
  const parsed = prepareEpisodeSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      state: 'failed',
      reason: 'INVALID_OUTPUT',
      message: '准备任务参数无效。',
      attempt: 1,
      completedChunks: 0,
      totalChunks: null,
      usage: emptyUsage(),
    };
  }
  const { operationId, workId, episodeId, resumeAttempt } = parsed.data;
  const key = episodeKey(workId, episodeId);
  if (deps.activePrepare.has(key)) {
    return {
      state: 'failed',
      reason: 'IN_FLIGHT',
      message: '本集正在准备中，请等待当前任务完成或停止后再试。',
      attempt: resumeAttempt ?? 1,
      completedChunks: 0,
      totalChunks: null,
      usage: emptyUsage(),
    };
  }

  const workRow = db
    .prepare(
      'SELECT id, title, author, synopsis, default_mode, outline_md, book_rev, book_evidence_json FROM works WHERE id = ?'
    )
    .get(workId);
  const epRow = db
    .prepare(
      'SELECT id, number, title, mode, script_rev FROM episodes WHERE work_id = ? AND id = ? AND archived_at IS NULL'
    )
    .get(workId, episodeId);
  const sourceRow = db
    .prepare(
      `SELECT s.rev, s.manuscript_id, s.start_offset, s.end_offset, m.body
       FROM sources s JOIN manuscripts m ON m.work_id = s.work_id AND m.id = s.manuscript_id
       WHERE s.work_id = ? AND s.episode_id = ? ORDER BY s.rev DESC LIMIT 1`
    )
    .get(workId, episodeId);

  if (!workRow || !epRow || !sourceRow) {
    return {
      state: 'stale',
      reason: 'STALE',
      message: '未找到本集或原稿，可能已被删除。',
      attempt: 1,
      completedChunks: 0,
      totalChunks: null,
      usage: emptyUsage(),
    };
  }

  if (epRow.script_rev !== null) {
    return {
      state: 'succeeded',
      scriptRev: Number(epRow.script_rev),
      usage: emptyUsage(),
    };
  }

  let config: ChatConnection;
  try {
    config = await settings.chatConnection();
  } catch (error) {
    return {
      state: 'paused',
      reason: 'CONFIG',
      message: error instanceof SettingsError ? error.message : reasonMessage('CONFIG'),
      attempt: resumeAttempt ?? 1,
      completedChunks: 0,
      totalChunks: null,
      usage: emptyUsage(),
    };
  }
  if (!config.configured) {
    return {
      state: 'paused',
      reason: 'CONFIG',
      message: reasonMessage('CONFIG'),
      attempt: resumeAttempt ?? 1,
      completedChunks: 0,
      totalChunks: null,
      usage: emptyUsage(),
    };
  }

  const provisional =
    Number(workRow.book_rev) === 1 && JSON.parse(String(workRow.book_evidence_json ?? '{}'))?.provisional === true;
  const sourceRev = Number(sourceRow.rev);
  const manuscriptId = String(sourceRow.manuscript_id);
  const sourceStart = Number(sourceRow.start_offset);
  const sourceEnd = Number(sourceRow.end_offset);
  const episodeBody = String(sourceRow.body).slice(sourceStart, sourceEnd);
  const mode = String(epRow.mode ?? workRow.default_mode) as WorkDefaultMode;
  let reviewed: string[] | undefined;
  let cleanBody = cleanManuscript(episodeBody).text;
  let chunks: ManuscriptChunk[] = splitManuscriptChunks(cleanBody, deps.maxChunkChars, mode === 'script').map(
    (chunk) => ({
      ...chunk,
      startOffset: sourceStart + chunk.startOffset,
      endOffset: sourceStart + chunk.endOffset,
    })
  );
  let totalChunks = chunks.length;

  // B1.1 只对新建的非署名规划做显式对照，恢复任务沿用首次选择。
  let compact = mode !== 'script' && parsed.data.compactPlan === true;
  const baseObj = {
    compact,
    schemaVersion: 1,
    sourceRev,
    bookRev: Number(workRow.book_rev),
    mode,
    modelConfigId: config.id,
    model: config.model,
    effort: config.effort,
    totalChunks,
  };
  const inputHash = digest([workId, episodeId, sourceRev, mode, digest(episodeBody), totalChunks]);

  let attempt = 1;
  let stepNo = 0;
  const checkpointChunks = new Map<string, ChunkCheckpointData>();

  try {
    transaction(db, () => {
      const now = Date.now();
      const existingRun = db.prepare('SELECT * FROM ai_runs WHERE id = ?').get(operationId);

      if (existingRun) {
        if (existingRun.work_id !== workId || existingRun.episode_id !== episodeId || existingRun.kind !== 'prepare') {
          throw new WorkError('操作编号与当前单集不匹配。');
        }
        if (existingRun.state === 'paused') {
          const expectedAttempt = resumeAttempt ?? Number(existingRun.attempt);
          const updated = db
            .prepare(
              `UPDATE ai_runs SET state = 'running', attempt = attempt + 1, reason_code = NULL, updated_at = max(updated_at, ?)
               WHERE id = ? AND state = 'paused' AND attempt = ?`
            )
            .run(now, operationId, expectedAttempt);
          if (updated.changes !== 1) throw new WorkError('准备任务轮次已过期，请刷新重试。');
          compact = JSON.parse(String(existingRun.base_json)).compact === true;
          attempt = expectedAttempt + 1;
          stepNo = Number(
            db.prepare('SELECT coalesce(max(step_no), 0) AS n FROM ai_steps WHERE run_id = ?').get(operationId)?.n ?? 0
          );

          const draftRow = db
            .prepare('SELECT pending_json FROM episode_drafts WHERE work_id = ? AND episode_id = ?')
            .get(workId, episodeId);
          if (draftRow?.pending_json) {
            const payload = JSON.parse(String(draftRow.pending_json)) as Partial<DraftPendingPayload>;
            if (
              payload.runId === operationId &&
              payload.sourceRev === sourceRev &&
              payload.mode === mode &&
              payload.chunks &&
              payload.ranges?.length
            ) {
              reviewed = payload.removed ?? [];
              cleanBody = cleanManuscript(episodeBody, new Set(reviewed)).text;
              chunks = payload.ranges.map(([startOffset, endOffset], index) => ({
                index,
                key: 'chunk-' + index,
                startOffset,
                endOffset,
                text: cleanBody.slice(startOffset - sourceStart, endOffset - sourceStart),
              }));
              totalChunks = chunks.length;
              for (const [ck, data] of Object.entries(payload.chunks)) {
                checkpointChunks.set(ck, data);
              }
            }
          }
          return;
        }
        throw new WorkError('当前操作编号已结束，请重新发起准备。');
      }

      const oldPaused = db
        .prepare(
          `SELECT id, attempt FROM ai_runs
           WHERE work_id = ? AND episode_id = ? AND kind = 'prepare' AND state = 'paused'`
        )
        .all(workId, episodeId);
      for (const row of oldPaused) {
        db.prepare(
          `UPDATE ai_steps SET state = 'cancelled', finished_at = max(started_at, ?), error_code = 'REPLACED'
           WHERE run_id = ? AND state = 'running'`
        ).run(now, String(row.id));
        db.prepare(
          `UPDATE ai_runs SET state = 'cancelled', reason_code = 'REPLACED', updated_at = max(updated_at, ?)
           WHERE id = ? AND state = 'paused'`
        ).run(now, String(row.id));
      }

      db.prepare(
        `INSERT INTO ai_runs(id, work_id, episode_id, kind, input_hash, base_json, created_at, updated_at)
         VALUES (?, ?, ?, 'prepare', ?, ?, ?, ?)`
      ).run(operationId, workId, episodeId, inputHash, JSON.stringify(baseObj), now, now);
      attempt = 1;
      stepNo = 0;
    });
  } catch (error) {
    return {
      state: 'failed',
      reason: 'STALE',
      message: error instanceof Error ? error.message : '无法启动本集准备任务。',
      attempt: 1,
      completedChunks: 0,
      totalChunks,
      usage: emptyUsage(),
    };
  }

  const controller = new AbortController();
  deps.activePrepare.set(key, { workId, episodeId, operationId, controller });

  const emit = (
    phase: EpisodePrepareProgress['phase'],
    stepIndex: number,
    status: EpisodePrepareProgress['status'],
    message?: string,
    draft?: EpisodePrepareProgress['draft']
  ): void => {
    report({
      operationId,
      workId,
      episodeId,
      attempt,
      phase,
      stepIndex,
      status,
      completedChunks: checkpointChunks.size,
      totalChunks,
      message,
      draft,
      updatedAt: Date.now(),
    });
  };

  const pauseOrFail = (
    finalState: 'paused' | 'failed' | 'cancelled' | 'stale',
    reasonCode: string,
    customMessage?: string
  ): PrepareEpisodeResult => {
    const now = Date.now();
    try {
      transaction(db, () => {
        db.prepare(
          `UPDATE ai_steps
           SET state = ?, finished_at = max(started_at, ?), error_code = ?
           WHERE run_id = ? AND attempt = ? AND state = 'running'`
        ).run(
          finalState === 'cancelled' ? 'cancelled' : finalState === 'paused' ? 'interrupted' : 'failed',
          now,
          reasonCode,
          operationId,
          attempt
        );
        db.prepare(
          `UPDATE ai_runs SET state = ?, reason_code = ?, updated_at = max(updated_at, ?)
           WHERE id = ? AND attempt = ? AND state = 'running'`
        ).run(finalState, reasonCode, now, operationId, attempt);
      });
    } catch {
      /* 作品可能已级联删除 */
    }
    const message = customMessage || reasonMessage(reasonCode);
    emit('plan', 0, finalState === 'stale' ? 'failed' : finalState, message);
    return {
      state: finalState,
      reason: reasonCode,
      message,
      attempt,
      completedChunks: checkpointChunks.size,
      totalChunks,
      usage: readRunUsage(db, operationId),
    };
  };

  try {
    if (!reviewed) {
      reviewed = await reviewNoise(
        [episodeBody],
        deps.launchWorker,
        config,
        controller.signal,
        ({ promptVersion, contextMeta }) => {
          emit('plan', 0, 'running', '正在核对疑似站点水印与广告…');
          db.prepare(
            `INSERT INTO ai_steps(run_id,step_no,attempt,phase,chunk_key,kind,provider,model,prompt_version,context_meta_json,started_at)
             VALUES (?,?,?,'cleanup','candidates','model',?,?,?,?,?)`
          ).run(
            operationId,
            ++stepNo,
            attempt,
            config.provider,
            config.model,
            promptVersion,
            JSON.stringify(contextMeta),
            Date.now()
          );
        },
        (receipt, error, firstResponseMs) => {
          db.prepare(
            `UPDATE ai_steps SET state=?,finished_at=max(started_at,?),request_id=?,input_tokens=?,output_tokens=?,total_tokens=?, context_meta_json=json_set(coalesce(context_meta_json,'{}'),'$.usage',json(?)), first_response_ms=?,error_code=?
             WHERE run_id=? AND step_no=? AND state='running'`
          ).run(
            error ? 'failed' : 'succeeded',
            Date.now(),
            receipt?.requestId ?? null,
            receipt?.input ?? null,
            receipt?.output ?? null,
            receipt?.total ?? null,
            stepUsageJson(receipt),
            firstResponseMs ?? null,
            error ?? null,
            operationId,
            stepNo
          );
        }
      );
      if (reviewed.length) {
        cleanBody = cleanManuscript(episodeBody, new Set(reviewed)).text;
        chunks = splitManuscriptChunks(cleanBody, deps.maxChunkChars, mode === 'script').map((c) => ({
          ...c,
          startOffset: c.startOffset + sourceStart,
          endOffset: c.endOffset + sourceStart,
        }));
        totalChunks = chunks.length;
      }
    }
    if (!cleanBody.trim()) {
      return pauseOrFail('paused', 'INCOMPLETE_COVERAGE', '本段没有可演播正文，请核对原稿范围。');
    }
    const makeDraft = (): DraftPendingPayload => ({
      schemaVersion: 1,
      runId: operationId,
      sourceRev,
      mode,
      totalChunks,
      ranges: chunks.map((c) => [c.startOffset, c.endOffset]),
      removed: reviewed,
      chunks: Object.fromEntries(checkpointChunks.entries()),
    });
    const saveDraft = (now: number): void => {
      db.prepare(
        `INSERT INTO episode_drafts(work_id, episode_id, base_rev, body, pending_json, updated_at)
         VALUES (?, ?, NULL, ?, ?, ?)
         ON CONFLICT(work_id, episode_id) DO UPDATE SET pending_json = excluded.pending_json, updated_at = excluded.updated_at`
      ).run(workId, episodeId, episodeBody, JSON.stringify(makeDraft()), now);
    };
    if (stepNo && !checkpointChunks.size) saveDraft(Date.now());

    const existingCharacters = readWorkCharactersContext(db, workId);
    const aliasesByChar = new Map(existingCharacters.map((c) => [c.id, c.aliases]));
    const activeActingMemory = readPerformanceMemoryContext(db, workId);
    const localLibrary = readAssetCandidatesContext(db, 80);

    emit('plan', 0, 'running');

    let refinements = 0;
    let lastRefined = -1;
    let retryOfStep: number | undefined;
    const refine = (cursor: number): boolean => {
      const chunk = chunks[cursor];
      if (chunk.text.trim().length <= 200 || refinements >= 12) return false;
      const pieces = splitManuscriptChunks(chunk.text, Math.ceil(chunk.text.length / 2), mode === 'script');
      if (pieces.length < 2) return false;
      lastRefined = cursor;
      chunks.splice(
        cursor,
        1,
        ...pieces.map((c) => ({
          ...c,
          startOffset: chunk.startOffset + c.startOffset,
          endOffset: chunk.startOffset + c.endOffset,
        }))
      );
      for (let i = cursor; i < chunks.length; i++) {
        chunks[i].index = i;
        chunks[i].key = 'chunk-' + i;
      }
      totalChunks = chunks.length;
      saveDraft(Date.now());
      refinements++;
      emit('plan', 0, 'running', '本段超出预算，正在分小段继续…');
      return true;
    };
    for (let cursor = 0; cursor < chunks.length; cursor++) {
      const chunk = chunks[cursor];
      if (controller.signal.aborted) {
        return pauseOrFail('paused', 'STOP');
      }
      if (checkpointChunks.has(chunk.key)) {
        continue;
      }

      const prevChunk = chunk.index > 0 ? checkpointChunks.get(`chunk-${chunk.index - 1}`) : undefined;
      const previousTail = prevChunk ? buildPreviousTail(prevChunk.parsed.lines, 4) : [];

      const index = mode === 'script' ? scriptIndex(chunk.text) : null;
      const candidate = compact ? createCompactPlan(chunk, mode) : null;
      const builtContext = buildPrepareChunkContext({
        workId,
        episodeId,
        bookRev: Number(workRow.book_rev),
        sourceRev,
        workTitle: String(workRow.title),
        workSynopsis: String(workRow.synopsis ?? ''),
        storyOutline: workRow.outline_md ? String(workRow.outline_md) : null,
        needOpeningOutline: (Number(workRow.book_rev) === 0 || provisional) && chunk.index === 0,
        episodeNumber: Number(epRow.number),
        episodeTitle: String(epRow.title),
        mode,
        planFormat: index ? 'indexed_script' : candidate ? 'compact' : 'full',
        numberedManuscript: candidate?.manuscript,
        chunkIndex: chunk.index,
        totalChunks,
        cast: existingCharacters,
        actingMemory: activeActingMemory,
        localSoundLibrary: localLibrary,
        previousTail,
        manuscriptChunk: index
          ? [...index].map(([id, l]) => id + ' ' + l.sourceQuote).join('\n')
          : chunk.text.replace(/^[ \t]+$/gm, '').trim(),
      });

      if (builtContext.meta.finalBytes > builtContext.meta.budgetBytes) {
        if (!refine(cursor)) return pauseOrFail('paused', 'BUDGET');
        cursor--;
        continue;
      }
      const currentStepNo = ++stepNo;
      const stepStart = Date.now();
      db.prepare(
        `INSERT INTO ai_steps(run_id, step_no, attempt, phase, chunk_key, kind, provider, model, prompt_version, context_meta_json, started_at)
         VALUES (?, ?, ?, 'plan', ?, 'model', ?, ?, ?, ?, ?)`
      ).run(
        operationId,
        currentStepNo,
        attempt,
        chunk.key,
        config.provider,
        config.model,
        builtContext.promptVersion,
        JSON.stringify({ ...builtContext.meta, effort: config.effort ?? 'default', retryOfStep }),
        stepStart
      );

      retryOfStep = undefined;
      const planFormat = builtContext.planFormat;
      const compactPlan = planFormat === 'compact' ? candidate : null;
      const preview = createLinePreview(index, compactPlan?.previewBody);
      let firstResponseMs: number | null = null;
      let firstLineMs: number | null = null;
      const chunkNumber = cursor + 1;
      const waiting = cursor === lastRefined ? '已按预算缩短当前段' : `已拆为 ${totalChunks} 段`;
      emit('plan', 0, 'running', `${waiting}，等待第 ${chunkNumber} 段响应`);
      let lastUpdate = 0;
      let shown = 0;
      const outcome = await runWorkerJsonCall(
        deps.launchWorker,
        config,
        'prepare',
        builtContext.payload,
        controller.signal,
        180_000,
        (phase, delta) => {
          firstResponseMs ??= Date.now() - stepStart;
          if (phase === 'thinking') {
            emit('plan', 0, 'running', `模型正在分析第 ${chunkNumber} 段`);
            return;
          }
          const draft = preview(delta ?? '');
          if (draft) firstLineMs ??= Date.now() - stepStart;
          const now = Date.now();
          if (!lastUpdate || (draft && !shown) || now - lastUpdate >= 250) {
            shown = draft?.count ?? 0;
            lastUpdate = now;
            emit('plan', 0, 'running', `正在生成第 ${chunkNumber} 段` + (shown ? ` · 草稿 ${shown} 句` : ''), draft);
          }
        },
        {
          planFormat,
          promptVersion: builtContext.promptVersion,
          contextMeta: builtContext.meta,
        }
      );

      const stepEnd = Date.now();
      if (!outcome.ok) {
        db.prepare(
          `UPDATE ai_steps
           SET state = ?, finished_at = max(started_at, ?), request_id = ?, input_tokens = ?, output_tokens = ?, total_tokens=?, context_meta_json=json_set(coalesce(context_meta_json,'{}'),'$.usage',json(?)), first_response_ms=?, error_code = ?
           WHERE run_id = ? AND step_no = ? AND attempt = ? AND state = 'running'`
        ).run(
          outcome.code === 'STOP' ? 'cancelled' : outcome.code === 'PROCESS_EXIT' ? 'interrupted' : 'failed',
          stepEnd,
          outcome.receipt?.requestId ?? null,
          outcome.receipt?.input ?? null,
          outcome.receipt?.output ?? null,
          outcome.receipt?.total ?? null,
          stepUsageJson(outcome.receipt, firstLineMs),
          firstResponseMs ?? outcome.firstResponseMs,
          outcome.code,
          operationId,
          currentStepNo,
          attempt
        );
        if (outcome.code === 'BUDGET') {
          if (refine(cursor)) {
            retryOfStep = currentStepNo;
            cursor--;
            continue;
          }
          return pauseOrFail('paused', 'BUDGET');
        }
        const recoverable = ['STOP', 'TIMEOUT', 'NETWORK', 'LIMIT', 'PROCESS_EXIT', 'INVALID_OUTPUT'].includes(
          outcome.code
        );
        return pauseOrFail(recoverable ? 'paused' : 'failed', outcome.code);
      }

      let parsedChunk: PrepareChunkOutput;
      let anchors: AnchoredLineRange[];
      let complete = true;
      try {
        const json = extractJsonObject(outcome.text);
        if (compactPlan) {
          ({ parsed: parsedChunk, anchors, complete } = compactPlan.parse(json));
        } else {
          parsedChunk = prepareChunkOutputSchema.parse(expandIndexedLines(json, index));
          anchors = anchorChunkLinesToManuscript(chunk, parsedChunk.lines);
        }
      } catch {
        db.prepare(
          `UPDATE ai_steps
           SET state = 'failed', finished_at = max(started_at, ?), request_id = ?, input_tokens = ?, output_tokens = ?, total_tokens=?, context_meta_json=json_set(coalesce(context_meta_json,'{}'),'$.usage',json(?)), first_response_ms=?, error_code = 'INVALID_OUTPUT'
           WHERE run_id = ? AND step_no = ? AND attempt = ? AND state = 'running'`
        ).run(
          stepEnd,
          outcome.receipt.requestId,
          outcome.receipt.input,
          outcome.receipt.output,
          outcome.receipt.total,
          stepUsageJson(outcome.receipt, firstLineMs),
          firstResponseMs ?? outcome.firstResponseMs,
          operationId,
          currentStepNo,
          attempt
        );
        return pauseOrFail('paused', 'INVALID_OUTPUT');
      }

      emit('plan', 0, 'running', `正在核对第 ${chunkNumber} 段的台词与演播指导`, preview(''));
      const quality = complete
        ? verifyChunkQualityAndCoverage(chunk, mode, parsedChunk, anchors)
        : ({
            ok: false,
            reasonCode: 'INCOMPLETE_COVERAGE',
            message: '本集准备未完整覆盖原稿，已暂停发布，请核对后重试。',
          } as const);
      if (!quality.ok) {
        db.prepare(
          `UPDATE ai_steps
           SET state = 'failed', finished_at = max(started_at, ?), request_id = ?, input_tokens = ?, output_tokens = ?, total_tokens=?, context_meta_json=json_set(coalesce(context_meta_json,'{}'),'$.usage',json(?)), first_response_ms=?, error_code = ?
           WHERE run_id = ? AND step_no = ? AND attempt = ? AND state = 'running'`
        ).run(
          stepEnd,
          outcome.receipt.requestId,
          outcome.receipt.input,
          outcome.receipt.output,
          outcome.receipt.total,
          stepUsageJson(outcome.receipt, firstLineMs),
          firstResponseMs ?? outcome.firstResponseMs,
          quality.reasonCode,
          operationId,
          currentStepNo,
          attempt
        );
        return pauseOrFail('paused', quality.reasonCode, quality.message);
      }

      const chunkEntry: ChunkCheckpointData = {
        chunkKey: chunk.key,
        chunkIndex: chunk.index,
        parsed: parsedChunk,
        anchors,
      };
      checkpointChunks.set(chunk.key, chunkEntry);

      const checkpointStepNo = ++stepNo;
      transaction(db, () => {
        db.prepare(
          `UPDATE ai_steps
           SET state = 'succeeded', finished_at = max(started_at, ?), request_id = ?, input_tokens = ?, output_tokens = ?, total_tokens=?, context_meta_json=json_set(coalesce(context_meta_json,'{}'),'$.usage',json(?)), first_response_ms=?
           WHERE run_id = ? AND step_no = ? AND attempt = ? AND state = 'running'`
        ).run(
          stepEnd,
          outcome.receipt.requestId,
          outcome.receipt.input,
          outcome.receipt.output,
          outcome.receipt.total,
          stepUsageJson(outcome.receipt, firstLineMs),
          firstResponseMs ?? outcome.firstResponseMs,
          operationId,
          currentStepNo,
          attempt
        );

        saveDraft(stepEnd);
        db.prepare(
          `INSERT INTO ai_steps(run_id, step_no, attempt, phase, chunk_key, kind, state, checkpoint_json, started_at, finished_at)
           VALUES (?, ?, ?, 'plan', ?, 'checkpoint', 'succeeded', ?, ?, ?)`
        ).run(
          operationId,
          checkpointStepNo,
          attempt,
          chunk.key,
          JSON.stringify({
            schemaVersion: 1,
            chunkIndex: chunk.index,
            lines: parsedChunk.lines.length,
            firstResponseMs,
            firstLineMs,
            indexed: !!index,
          }),
          stepEnd,
          stepEnd
        );
      });

      emit('plan', 0, 'running', `第 ${chunkNumber} 段已验收并保存`);
    }

    if (controller.signal.aborted) {
      return pauseOrFail('paused', 'STOP');
    }

    emit('attribute', 1, 'running');

    const orderedChunks = chunks.map((chunk) => checkpointChunks.get(chunk.key)!);
    const charById = new Map(existingCharacters.map((c) => [c.id, c]));
    const charByName = new Map(existingCharacters.map((c) => [c.name, c]));
    const aliasMap = new Map<string, string[]>();
    for (const [cid, list] of aliasesByChar.entries()) {
      for (const alias of list) {
        const bucket = aliasMap.get(alias) ?? [];
        bucket.push(cid);
        aliasMap.set(alias, bucket);
      }
    }
    const pendingNewChars = new Map<string, { id: string; name: string }>();

    const resolveSpeaker = (
      line: PrepareChunkOutput['lines'][number]
    ): { characterId: string | null; publicName: string | null; unresolvedName: string | null } => {
      if (line.speakerType === 'narrator') {
        const narrator = charById.get('narrator');
        return { characterId: 'narrator', publicName: narrator?.name ?? '旁白', unresolvedName: null };
      }
      if (line.ambiguous) {
        return {
          characterId: null,
          publicName: line.publicName || line.unresolvedName || null,
          unresolvedName: line.unresolvedName || line.speakerName || '未知说话人',
        };
      }
      if (line.characterId && charById.has(line.characterId)) {
        const matched = charById.get(line.characterId)!;
        return { characterId: matched.id, publicName: line.publicName || matched.name, unresolvedName: null };
      }
      const speakerName = line.speakerName?.trim() || '';
      if (!speakerName) {
        return {
          characterId: null,
          publicName: line.publicName || line.unresolvedName || null,
          unresolvedName: line.unresolvedName || '未知说话人',
        };
      }
      if (speakerName === RESERVED_NARRATOR_NAME) {
        const narrator = charById.get('narrator');
        return { characterId: 'narrator', publicName: narrator?.name ?? '旁白', unresolvedName: null };
      }
      const byExact = charByName.get(speakerName);
      if (byExact) {
        return { characterId: byExact.id, publicName: line.publicName || byExact.name, unresolvedName: null };
      }
      const byAlias = aliasMap.get(speakerName);
      if (byAlias && byAlias.length === 1) {
        const matched = charById.get(byAlias[0])!;
        return { characterId: matched.id, publicName: line.publicName || speakerName, unresolvedName: null };
      }
      let created = pendingNewChars.get(speakerName);
      if (!created) {
        created = { id: randomUUID(), name: speakerName };
        pendingNewChars.set(speakerName, created);
      }
      return { characterId: created.id, publicName: line.publicName || speakerName, unresolvedName: null };
    };

    const mergedScenes: EpisodeScene[] = [];
    const sceneNotes: Record<string, string[]> = {};
    const mergedLines: Array<{
      id: string;
      localKey: string;
      position: number;
      sceneId: string;
      characterId: string | null;
      body: string;
      publicName: string | null;
      expression: string | null;
      intent: string | null;
      unresolvedName: string | null;
      attributionEvidence: string | null;
      direction: string | null;
      gapAfterMs: number | null;
      manualFields: string[];
      rawListeners: string[];
      rawTrigger: PrepareChunkOutput['lines'][number]['trigger'];
      sources: Array<{
        ordinal: number;
        relation: 'quote' | 'adapt' | 'inferred' | 'added';
        manuscriptId: string | null;
        startOffset: number | null;
        endOffset: number | null;
      }>;
    }> = [];

    const lineIdMap = new Map<string, string>();
    const cueIdMap = new Map<string, string>();
    const rawSegments: Array<{
      id: string;
      lineIds: string[];
      reason: string;
      carryIn: string | null;
      sceneSound: string | null;
    }> = [];
    const rawCues: Array<{ chunkIndex: number; cue: PrepareChunkOutput['soundCues'][number] }> = [];

    let openingOutline: string | null = null;
    const intros: string[] = [];

    for (const chunkData of orderedChunks) {
      const ci = chunkData.chunkIndex;
      if (!openingOutline && chunkData.parsed.openingOutline?.trim()) {
        openingOutline = chunkData.parsed.openingOutline.trim();
      }
      if (chunkData.parsed.directorIntro?.trim()) {
        intros.push(chunkData.parsed.directorIntro.trim());
      }

      const sceneIdMap = new Map<string, string>();
      for (const scene of chunkData.parsed.scenes) {
        const globalSceneId = `sc-${ci + 1}-${scene.id}`;
        sceneIdMap.set(scene.id, globalSceneId);
        mergedScenes.push({
          id: globalSceneId,
          listener: scene.listener ?? null,
          context: scene.context ?? null,
          turningPoint: scene.turningPoint ?? null,
          direction: scene.direction,
        });
        if (scene.notes?.length) {
          sceneNotes[globalSceneId] = scene.notes;
        }
      }
      const fallbackSceneId = mergedScenes[mergedScenes.length - 1].id;

      for (let li = 0; li < chunkData.parsed.lines.length; li++) {
        const line = chunkData.parsed.lines[li];
        const anchor = chunkData.anchors[li];
        const globalLineId = `L${String(mergedLines.length + 1).padStart(3, '0')}-${randomUUID().slice(0, 6)}`;
        const localKey = `${ci}:${line.id}`;
        lineIdMap.set(localKey, globalLineId);

        const resolved = resolveSpeaker(line);
        const hasOffsets = anchor.startOffset !== null && anchor.endOffset !== null;

        mergedLines.push({
          id: globalLineId,
          localKey,
          position: mergedLines.length + 1,
          sceneId: sceneIdMap.get(line.sceneId) ?? fallbackSceneId,
          characterId: resolved.characterId,
          body: line.body.trim(),
          publicName: resolved.publicName,
          expression: line.expression?.trim() || null,
          intent: line.intent?.trim() || null,
          unresolvedName: resolved.unresolvedName,
          attributionEvidence: line.attributionEvidence?.trim() || null,
          direction: line.direction?.trim() || null,
          gapAfterMs: line.gapAfterMs ?? null,
          manualFields: [],
          rawListeners: line.listeners ?? [],
          rawTrigger: line.trigger ?? null,
          sources: hasOffsets
            ? [
                {
                  ordinal: 1,
                  relation: anchor.relation,
                  manuscriptId,
                  startOffset: anchor.startOffset,
                  endOffset: anchor.endOffset,
                },
              ]
            : [
                {
                  ordinal: 1,
                  relation: anchor.relation === 'inferred' ? 'inferred' : 'added',
                  manuscriptId: null,
                  startOffset: null,
                  endOffset: null,
                },
              ],
        });
      }

      for (const seg of chunkData.parsed.segments) {
        const mappedIds = seg.lineIds
          .map((lid) => lineIdMap.get(`${ci}:${lid}`))
          .filter((id): id is string => Boolean(id));
        if (mappedIds.length > 0) {
          rawSegments.push({
            id: `${ci}-${seg.id}`,
            lineIds: mappedIds,
            reason: seg.reason,
            carryIn: seg.carryIn ?? null,
            sceneSound: seg.sceneSound ?? null,
          });
        }
      }

      for (const cue of chunkData.parsed.soundCues) {
        const globalCueId = `cue-${ci + 1}-${cue.id}-${randomUUID().slice(0, 6)}`;
        cueIdMap.set(`${ci}:${cue.id}`, globalCueId);
        rawCues.push({ chunkIndex: ci, cue });
      }
    }

    emit('voices', 2, 'running');
    const speakingCharIds = new Set(
      mergedLines.map((line) => line.characterId).filter((id): id is string => Boolean(id))
    );
    if (speakingCharIds.size > 0) {
      db.prepare(
        `SELECT c.id, c.voice_id, v.archived_at
         FROM characters c LEFT JOIN voices v ON v.id = c.voice_id
         WHERE c.work_id = ?`
      ).all(workId);
    }

    emit('direction', 3, 'running');

    const linePosById = new Map(mergedLines.map((line) => [line.id, line.position]));
    const libraryById = new Map(localLibrary.map((item) => [item.id, item]));
    const libraryByName = new Map(localLibrary.map((item) => [`${item.kind}:${item.name}`, item]));
    const forcedBreaks = new Set<string>();

    const normalizedCues: PublishScriptParams['soundCues'] = [];

    emit('sound', 4, 'running');

    for (const { chunkIndex, cue } of rawCues) {
      const globalCueId = cueIdMap.get(`${chunkIndex}:${cue.id}`)!;
      const startLineId = lineIdMap.get(`${chunkIndex}:${cue.startLineId}`);
      if (!startLineId) continue;
      const startPos = linePosById.get(startLineId)!;

      let endLineId = cue.endLineId ? (lineIdMap.get(`${chunkIndex}:${cue.endLineId}`) ?? null) : null;
      if (endLineId) {
        const endPos = linePosById.get(endLineId);
        if (!endPos || endPos < startPos) endLineId = startLineId;
      }
      if (cue.kind !== 'sfx' && !endLineId) {
        endLineId = startLineId;
      }
      const playMode = cue.playMode === 'loop' && !endLineId ? 'once' : cue.playMode;
      const cueEndPos = linePosById.get(endLineId ?? startLineId)!;

      let waitBeforeLineId: string | null = null;
      if (cue.kind === 'sfx' && cue.waitBeforeLineId) {
        const candidateWait = lineIdMap.get(`${chunkIndex}:${cue.waitBeforeLineId}`);
        const waitPos = candidateWait ? linePosById.get(candidateWait) : undefined;
        if (candidateWait && waitPos && waitPos > cueEndPos) {
          waitBeforeLineId = candidateWait;
          forcedBreaks.add(candidateWait);
        }
      }

      const libKind = cue.kind === 'bgm' ? 'bgm' : 'sfx';
      const matchedLib =
        (cue.libraryItemId ? libraryById.get(cue.libraryItemId) : undefined) ??
        libraryByName.get(`${libKind}:${cue.label.trim()}`);
      const validAssetId = matchedLib && matchedLib.kind === libKind ? matchedLib.assetId : null;

      normalizedCues.push({
        id: globalCueId,
        kind: cue.kind,
        label: cue.label.trim(),
        assetId: validAssetId,
        startLineId,
        endLineId,
        anchorKind: cue.anchorKind,
        anchorRatio: cue.anchorKind === 'middle' ? (cue.anchorRatio ?? 0.5) : null,
        offsetMs: cue.offsetMs,
        waitBeforeLineId,
        playMode,
        decision: validAssetId ? 'matched' : 'pending',
        gainDb: cue.gainDb,
        fadeInMs: cue.fadeInMs,
        fadeOutMs: cue.fadeOutMs,
      });
    }

    const normalizedSegments = buildContiguousSegments(
      mergedLines.map((l) => ({
        id: l.id,
        position: l.position,
        sceneId: l.sceneId,
        body: l.body,
        gapAfterMs: l.gapAfterMs,
      })),
      rawSegments,
      forcedBreaks
    );

    const allCharNameToId = new Map<string, string>([
      ...existingCharacters.map((c) => [c.name, c.id] as const),
      ...[...pendingNewChars.values()].map((c) => [c.name, c.id] as const),
    ]);

    const finalLines = mergedLines.map((line) => {
      const chunkPrefix = line.localKey.split(':')[0];
      const listenerIds = [
        ...new Set(
          line.rawListeners.map((name) => allCharNameToId.get(name.trim())).filter((id): id is string => Boolean(id))
        ),
      ];
      const triggers: PublishScriptParams['lines'][number]['triggers'] = [];
      if (line.rawTrigger) {
        if (line.rawTrigger.kind === 'line' && line.rawTrigger.targetLineId) {
          const mapped = lineIdMap.get(`${chunkPrefix}:${line.rawTrigger.targetLineId}`);
          if (mapped) {
            triggers.push({
              ordinal: 1,
              kind: 'line',
              targetLineId: mapped,
              targetCueId: null,
              context: line.rawTrigger.context ?? null,
            });
          }
        } else if (line.rawTrigger.kind === 'cue' && line.rawTrigger.targetCueId) {
          const mapped = cueIdMap.get(`${chunkPrefix}:${line.rawTrigger.targetCueId}`);
          if (mapped) {
            triggers.push({
              ordinal: 1,
              kind: 'cue',
              targetLineId: null,
              targetCueId: mapped,
              context: line.rawTrigger.context ?? null,
            });
          }
        } else if (line.rawTrigger.kind === 'event' && line.rawTrigger.context?.trim()) {
          triggers.push({
            ordinal: 1,
            kind: 'event',
            targetLineId: null,
            targetCueId: null,
            context: line.rawTrigger.context.trim(),
          });
        }
      }
      return {
        id: line.id,
        position: line.position,
        sceneId: line.sceneId,
        characterId: line.characterId,
        body: line.body,
        publicName: line.publicName,
        expression: line.expression,
        intent: line.intent,
        unresolvedName: line.unresolvedName,
        attributionEvidence: line.attributionEvidence,
        direction: line.direction,
        gapAfterMs: line.gapAfterMs,
        manualFields: line.manualFields,
        listeners: listenerIds,
        triggers,
        sources: line.sources,
      };
    });

    const directorContext: EpisodeDirectorContext = {
      prepareRunId: operationId,
      schemaVersion: 1,
      intro:
        [...new Set(intros)].join(' ') ||
        `本集共 ${mergedScenes.length} 场、${finalLines.length} 句台词，按表演关系组织为 ${normalizedSegments.length} 个连录段。`,
      sceneNotes,
    };

    const publishedScriptRev = transaction(db, () => {
      const runCheck = db
        .prepare("SELECT 1 FROM ai_runs WHERE id = ? AND attempt = ? AND state = 'running'")
        .get(operationId, attempt);
      if (!runCheck) throw new WorkError('STALE');

      const now = Date.now();
      let activeBookRev = Number(db.prepare('SELECT book_rev FROM works WHERE id = ?').get(workId)?.book_rev ?? 0);

      if ((activeBookRev === 0 || (activeBookRev === 1 && provisional)) && openingOutline) {
        if (activeBookRev === 1) openingOutline += '\n\n' + String(workRow.outline_md);
        const bookEvidence = JSON.stringify({
          schemaVersion: 1,
          sources: [{ kind: 'manuscript', manuscriptId, episodeId }],
        });
        const updatedBook = db
          .prepare(
            `UPDATE works
             SET outline_md = ?, book_rev = book_rev + 1, book_evidence_json = ?, book_saved_at = ?, updated_at = ?
             WHERE id = ? AND book_rev = ?`
          )
          .run(openingOutline, bookEvidence, now, now, workId, activeBookRev);
        if (updatedBook.changes === 1) {
          activeBookRev++;
          db.prepare(
            `INSERT INTO story_notes(work_id, id, kind, body, book_rev, manuscript_id, start_offset, end_offset, evidence_episode, updated_at)
             VALUES (?, ?, 'outline', ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            workId,
            randomUUID(),
            openingOutline,
            activeBookRev,
            manuscriptId,
            sourceStart,
            sourceEnd,
            episodeId,
            now
          );
        }
      }

      const insertChar = db.prepare(
        `INSERT OR IGNORE INTO characters(work_id, id, name, role_type)
         VALUES (?, ?, ?, 'unspecified')`
      );
      for (const created of pendingNewChars.values()) {
        insertChar.run(workId, created.id, created.name);
      }

      const nextRev = deps.publishScript({
        workId,
        episodeId,
        sourceRev,
        bookRev: activeBookRev,
        mode,
        context: directorContext,
        scenes: mergedScenes,
        lines: finalLines,
        segments: normalizedSegments,
        fitLimits: true,
        soundCues: normalizedCues,
      });

      db.prepare('DELETE FROM episode_drafts WHERE work_id = ? AND episode_id = ?').run(workId, episodeId);
      db.prepare(
        `UPDATE ai_runs SET state = 'succeeded', reason_code = NULL, updated_at = max(updated_at, ?)
         WHERE id = ? AND attempt = ? AND state = 'running'`
      ).run(now, operationId, attempt);

      return nextRev;
    });

    const usage = readRunUsage(db, operationId);
    if (openingOutline) {
      const curOutline = db.prepare('SELECT outline_md FROM works WHERE id = ?').get(workId)?.outline_md;
      if (curOutline) {
        await syncWorkBookMdCopy(rootOf(db), workId, String(curOutline));
      }
    }
    emit('sound', 4, 'succeeded');
    return { state: 'succeeded', scriptRev: publishedScriptRev, usage };
  } catch (error) {
    if (error instanceof WorkError && error.message === 'STALE') {
      return pauseOrFail('stale', 'STALE');
    }
    return pauseOrFail('paused', 'STORAGE', error instanceof Error ? error.message : undefined);
  } finally {
    deps.activePrepare.delete(key);
  }
};
