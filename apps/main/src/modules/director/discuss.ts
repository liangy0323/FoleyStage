import { stepUsageJson } from '@/agent/runtime/step-usage';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type {
  DirectorAcceptInput,
  DirectorAcceptResult,
  DirectorDiscussInput,
  DirectorDiscussProgress,
  DirectorDiscussResult,
  DirectorLineChange,
  DirectorProposal,
  DirectorStopInput,
  DirectorUndoInput,
  EpisodeDirectorMessage,
  EpisodeStudioDetail,
} from '@foleystage/shared';
import { buildDirectorChatContext, readPerformanceMemoryContext } from '@/agent/context';
import { directorOutputSchema, directorSoundChangeSchema, extractJsonObject, isWeakDirection } from '@/agent/prompts';
import { transaction } from '@/infrastructure/database';
import type { SettingsService } from '@/modules/settings';
import { SettingsError } from '@/modules/settings';
import { WorkError } from '@/modules/works/shared';
import type { ChatConnection, PublishScriptParams, Receipt, ScriptSnapshot, WorkerLike } from '@/types';
import { emptyUsage, readRunUsage, reasonMessage, runWorkerJsonCall } from './worker-call';

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const idSchema = z.string().trim().min(1).max(160);
const episodeKey = (workId: string, episodeId: string): string => `${workId}:${episodeId}`;

const directorDiscussSchema = z.strictObject({
  operationId: idSchema,
  workId: idSchema,
  episodeId: idSchema,
  baseScriptRev: z.number().int().positive(),
  request: z.string().trim().min(1, '请先输入想与 AI 导演讨论或调整的内容。').max(4000),
  selectedLineIds: z.array(idSchema).max(400).default([]),
  providerId: idSchema.optional(),
  model: idSchema.optional(),
  effort: z.enum(['off', 'on', 'low', 'medium', 'high', 'xhigh', 'max']).nullish(),
});

const directorStopSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  operationId: idSchema.optional(),
});

const directorAcceptSchema = z
  .strictObject({
    workId: idSchema,
    episodeId: idSchema,
    baseScriptRev: z.number().int().positive(),
    proposalId: idSchema,
    changes: z
      .array(
        z.strictObject({
          lineId: idSchema,
          direction: z.string().trim().min(1, '演播指导不能为空。').max(1000),
          expression: z.string().trim().max(120).nullish(),
          intent: z.string().trim().max(500).nullish(),
          gapAfterMs: z.number().int().min(0).max(10000).nullish(),
        })
      )
      .max(200),
    soundChanges: z.array(directorSoundChangeSchema).max(500).default([]),
  })
  .refine((value) => value.changes.length + value.soundChanges.length > 0, '提案中没有可采纳的修改。');

const directorUndoSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  currentScriptRev: z.number().int().positive(),
  targetScriptRev: z.number().int().positive(),
});

export const createDirectorDiscussActions = (
  db: DatabaseSync,
  settings: Pick<SettingsService, 'chatConnection'>,
  deps: {
    launchWorker: () => WorkerLike;
    activeDirector: Map<
      string,
      { workId: string; episodeId: string; operationId: string; controller: AbortController }
    >;
    readDetail: (workId: string, episodeId: string) => Promise<EpisodeStudioDetail | null>;
    readSnapshot: (workId: string, episodeId: string, scriptRev: number) => ScriptSnapshot | null;
    publishScript: (params: PublishScriptParams) => number;
  }
): {
  directorStop: (rawInput: DirectorStopInput) => boolean;
  directorDiscuss: (
    rawInput: DirectorDiscussInput,
    report: (progress: DirectorDiscussProgress) => void
  ) => Promise<DirectorDiscussResult>;
  directorAccept: (rawInput: DirectorAcceptInput) => Promise<DirectorAcceptResult>;
  directorUndo: (rawInput: DirectorUndoInput) => Promise<EpisodeStudioDetail>;
} => ({
  directorStop(rawInput: DirectorStopInput): boolean {
    const parsed = directorStopSchema.safeParse(rawInput);
    if (!parsed.success) return false;
    const key = episodeKey(parsed.data.workId, parsed.data.episodeId);
    const running = deps.activeDirector.get(key);
    if (!running) return false;
    if (parsed.data.operationId && running.operationId !== parsed.data.operationId) return false;
    running.controller.abort();
    return true;
  },

  async directorDiscuss(
    rawInput: DirectorDiscussInput,
    report: (progress: DirectorDiscussProgress) => void
  ): Promise<DirectorDiscussResult> {
    const parsed = directorDiscussSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        state: 'failed',
        code: 'INVALID_OUTPUT',
        message: parsed.error.issues[0]?.message || '讨论内容无效，请重试。',
        usage: emptyUsage(),
      };
    }
    const input = parsed.data;
    const key = episodeKey(input.workId, input.episodeId);
    if (deps.activeDirector.has(key)) {
      return {
        state: 'failed',
        code: 'INVALID_OUTPUT',
        message: '当前已有进行中的导演讨论，请等待完成或先点击停止。',
        usage: emptyUsage(),
      };
    }

    const controller = new AbortController();
    deps.activeDirector.set(key, {
      workId: input.workId,
      episodeId: input.episodeId,
      operationId: input.operationId,
      controller,
    });

    const finishRun = (
      runState: 'succeeded' | 'failed' | 'cancelled' | 'stale',
      stepState: 'succeeded' | 'failed' | 'cancelled' | 'interrupted',
      reasonCode: string | null,
      receipt: Receipt | null,
      firstResponseMs: number | null = null
    ): void => {
      const finishedAt = Date.now();
      try {
        transaction(db, () => {
          db.prepare(
            `UPDATE ai_steps
             SET state = ?, finished_at = max(started_at, ?), request_id = ?, input_tokens = ?, output_tokens = ?, total_tokens=?, context_meta_json=json_set(coalesce(context_meta_json,'{}'),'$.usage',json(?)), first_response_ms=?, error_code = ?
             WHERE run_id = ? AND step_no = 1 AND attempt = 1 AND state = 'running'`
          ).run(
            stepState,
            finishedAt,
            receipt?.requestId ?? null,
            receipt?.input ?? null,
            receipt?.output ?? null,
            receipt?.total ?? null,
            stepUsageJson(receipt),
            firstResponseMs,
            reasonCode,
            input.operationId
          );
          db.prepare(
            `UPDATE ai_runs SET state = ?, reason_code = ?, updated_at = max(updated_at, ?)
             WHERE id = ? AND attempt = 1 AND state = 'running'`
          ).run(runState, reasonCode, finishedAt, input.operationId);
        });
      } catch {
        /* 忽略级联删除 */
      }
    };

    let runStarted = false;
    try {
      const detail = await deps.readDetail(input.workId, input.episodeId);
      if (controller.signal.aborted) {
        return { state: 'cancelled', code: 'STOP', message: '已停止本次讨论，剧本保持原样。', usage: emptyUsage() };
      }
      if (!detail || detail.episode.scriptRev === null || detail.lines.length === 0) {
        return {
          state: 'stale',
          code: 'STALE',
          message: '当前单集尚未准备好剧本，无法与 AI 导演讨论。',
          usage: emptyUsage(),
        };
      }
      if (detail.episode.scriptRev !== input.baseScriptRev) {
        return {
          state: 'stale',
          code: 'STALE',
          message: '本集剧本已更新，请刷新后基于最新版重新讨论。',
          usage: emptyUsage(),
        };
      }

      let config: ChatConnection;
      try {
        config = await settings.chatConnection(input.providerId);
      } catch (error) {
        return {
          state: 'failed',
          code: 'CONFIG',
          message: error instanceof SettingsError ? error.message : '尚未配置聊天模型，请前往设置配置。',
          usage: emptyUsage(),
        };
      }
      if (!config.configured) {
        return {
          state: 'failed',
          code: 'CONFIG',
          message: '尚未配置聊天模型密钥，请前往设置配置后再与 AI 导演讨论。',
          usage: emptyUsage(),
        };
      }
      const effectiveConfig: ChatConnection = {
        ...config,
        model: input.model?.trim() || config.model,
        effort: input.effort !== undefined ? input.effort : config.effort,
      };

      const validLineIds = new Set(detail.lines.map((line) => line.id));
      if (input.selectedLineIds.some((id) => !validLineIds.has(id))) {
        return {
          state: 'stale',
          code: 'STALE',
          message: '选中的台词已变更，请重新选择后再讨论。',
          usage: emptyUsage(),
        };
      }
      const selectedLineIds = [...new Set(input.selectedLineIds)];
      const baseObj = {
        schemaVersion: 1,
        scriptRev: detail.episode.scriptRev,
        selectedLineIds,
        modelConfigId: effectiveConfig.id,
        model: effectiveConfig.model,
        effort: effectiveConfig.effort,
      };
      const inputHash = digest([
        input.workId,
        input.episodeId,
        detail.episode.scriptRev,
        selectedLineIds,
        input.request,
      ]);

      const bookRev = Number(db.prepare('SELECT book_rev FROM works WHERE id = ?').get(input.workId)?.book_rev ?? 0);
      const actingMemory = readPerformanceMemoryContext(db, input.workId);
      const built = buildDirectorChatContext({
        detail,
        bookRev,
        selectedLineIds,
        authorRequest: input.request,
        actingMemory,
      });

      if (built.meta.finalBytes > built.meta.budgetBytes) {
        return {
          state: 'failed',
          code: 'LIMIT',
          message: '本次导演讨论内容过长，请缩小选区后再试。',
          usage: emptyUsage(),
        };
      }
      const nowStart = Date.now();
      try {
        transaction(db, () => {
          db.prepare(
            `INSERT INTO ai_runs(id, work_id, episode_id, kind, input_hash, base_json, created_at, updated_at)
             VALUES (?, ?, ?, 'director', ?, ?, ?, ?)`
          ).run(
            input.operationId,
            input.workId,
            input.episodeId,
            inputHash,
            JSON.stringify(baseObj),
            nowStart,
            nowStart
          );
          db.prepare(
            `INSERT INTO ai_steps(run_id, step_no, attempt, phase, chunk_key, kind, provider, model, prompt_version, context_meta_json, started_at)
             VALUES (?, 1, 1, 'director', 'turn', 'model', ?, ?, ?, ?, ?)`
          ).run(
            input.operationId,
            effectiveConfig.provider,
            effectiveConfig.model,
            built.promptVersion,
            JSON.stringify(built.meta),
            nowStart
          );
        });
      } catch {
        return {
          state: 'failed',
          code: 'STALE',
          message: '本次讨论操作编号已失效，请重试。',
          usage: emptyUsage(),
        };
      }

      runStarted = true;
      const charById = new Map(detail.work.characters.map((c) => [c.id, c]));

      const outcome = await runWorkerJsonCall(
        deps.launchWorker,
        effectiveConfig,
        'director',
        built.payload,
        controller.signal,
        120_000,
        (phase) => {
          report({
            operationId: input.operationId,
            workId: input.workId,
            episodeId: input.episodeId,
            phase,
          });
        },
        {
          promptVersion: built.promptVersion,
          contextMeta: built.meta,
        }
      );

      if (!outcome.ok) {
        const isStop = outcome.code === 'STOP';
        finishRun(
          isStop ? 'cancelled' : 'failed',
          isStop ? 'cancelled' : outcome.code === 'PROCESS_EXIT' ? 'interrupted' : 'failed',
          outcome.code,
          outcome.receipt,
          outcome.firstResponseMs
        );
        const mappedCode =
          outcome.code === 'BUDGET' ? 'LIMIT' : outcome.code === 'PROCESS_EXIT' ? 'NETWORK' : outcome.code;
        return {
          state: isStop ? 'cancelled' : 'failed',
          code: mappedCode,
          message: isStop ? '已停止本次讨论，剧本保持原样。' : reasonMessage(outcome.code),
          usage: readRunUsage(db, input.operationId),
        };
      }

      report({ operationId: input.operationId, workId: input.workId, episodeId: input.episodeId, phase: 'validating' });
      let parsedDirector: ReturnType<typeof directorOutputSchema.parse>;
      try {
        const rawJson = extractJsonObject(outcome.text);
        const validated = directorOutputSchema.safeParse(rawJson);
        if (!validated.success) {
          throw new Error('SCHEMA');
        }
        parsedDirector = validated.data;
      } catch {
        finishRun('failed', 'failed', 'INVALID_OUTPUT', outcome.receipt, outcome.firstResponseMs);
        return {
          state: 'failed',
          code: 'INVALID_OUTPUT',
          message: 'AI 导演返回内容格式异常，原剧本未变动，请重试。',
          usage: readRunUsage(db, input.operationId),
        };
      }

      const latestEp = db
        .prepare('SELECT script_rev FROM episodes WHERE work_id = ? AND id = ? AND archived_at IS NULL')
        .get(input.workId, input.episodeId);
      if (!latestEp || Number(latestEp.script_rev) !== input.baseScriptRev) {
        finishRun('stale', 'succeeded', 'STALE', outcome.receipt, outcome.firstResponseMs);
        return {
          state: 'stale',
          code: 'STALE',
          message: '等待回复期间本集剧本已更新，旧回复未应用，请基于最新版继续讨论。',
          usage: readRunUsage(db, input.operationId),
        };
      }

      let validatedProposal: DirectorProposal | null = null;
      if (parsedDirector.mode === 'propose' && parsedDirector.proposal) {
        const lineById = new Map(detail.lines.map((line) => [line.id, line]));
        const allowedSet = selectedLineIds.length > 0 ? new Set(selectedLineIds) : null;
        const seenIds = new Set<string>();
        const validChanges: DirectorLineChange[] = [];
        const conflicts: string[] = [];
        let droppedOutOfScope = 0;

        for (const item of parsedDirector.proposal.changes) {
          if (seenIds.has(item.lineId)) continue;
          const target = lineById.get(item.lineId);
          if (!target) continue;
          if (allowedSet && !allowedSet.has(item.lineId)) {
            droppedOutOfScope += 1;
            continue;
          }
          const nextDir = item.direction.trim();
          if (isWeakDirection(nextDir)) continue;
          if (
            nextDir === (target.direction ?? '').trim() &&
            (item.expression === null || item.expression === target.expression) &&
            (item.intent === null || item.intent === target.intent) &&
            (item.gapAfterMs === null || item.gapAfterMs === target.gapAfterMs)
          ) {
            continue;
          }
          seenIds.add(item.lineId);
          const overwritesManual = target.manualFields.includes('direction');
          if (overwritesManual) {
            conflicts.push(`第 ${target.position} 句包含你手动改过的演播指导，采纳后将覆盖。`);
          }
          const speakerName =
            (target.characterId ? charById.get(target.characterId)?.name : null) ||
            target.unresolvedName ||
            target.publicName ||
            '待确认';
          validChanges.push({
            lineId: target.id,
            linePosition: target.position,
            speakerName,
            previousDirection: target.direction,
            direction: nextDir,
            expression: item.expression ?? undefined,
            intent: item.intent ?? undefined,
            gapAfterMs: item.gapAfterMs ?? undefined,
            overwritesManual,
          });
        }

        if (droppedOutOfScope > 0) {
          conflicts.push(`已自动拦下 ${droppedOutOfScope} 句超出本次引用范围的建议，只保留选定台词内的改动。`);
        }

        const byCue = new Map(parsedDirector.proposal.soundChanges?.map((patch) => [patch.cueId, patch]));
        const soundChanges = detail.soundCues.flatMap((cue) => {
          const patch = byCue.get(cue.id);
          if (!patch) return [];
          const from = lineById.get(cue.startLineId)!.position;
          const to = lineById.get(cue.endLineId ?? cue.startLineId)!.position;
          if (allowedSet && detail.lines.slice(from - 1, to).some((line) => !allowedSet.has(line.id))) {
            conflicts.push('已保留超出引用范围的「' + cue.label + '」。');
            return [];
          }
          const diff = [
            patch.gainDb !== undefined && patch.gainDb !== cue.gainDb && patch.gainDb + ' dB',
            patch.offsetMs !== undefined && patch.offsetMs !== cue.offsetMs && '偏移 ' + patch.offsetMs + ' ms',
            patch.fadeInMs !== undefined && patch.fadeInMs !== cue.fadeInMs && '淡入 ' + patch.fadeInMs + ' ms',
            patch.fadeOutMs !== undefined && patch.fadeOutMs !== cue.fadeOutMs && '淡出 ' + patch.fadeOutMs + ' ms',
          ]
            .filter(Boolean)
            .join(' · ');
          if (!patch.remove && !diff) return [];
          return [
            {
              ...patch,
              label:
                '第 ' +
                from +
                (to === from ? '' : '–' + to) +
                ' 句 · ' +
                cue.label +
                ' · ' +
                (patch.remove ? '移除' : diff),
            },
          ];
        });
        if (validChanges.length > 0 || soundChanges.length) {
          validChanges.sort((a, b) => a.linePosition - b.linePosition);
          const affectedSet = new Set(validChanges.map((item) => item.lineId));
          const rerecordSegmentIds = detail.segments
            .filter((seg) => seg.lineIds.some((lid) => affectedSet.has(lid)))
            .map((seg) => seg.id);

          validatedProposal = {
            id: input.operationId,
            baseScriptRev: input.baseScriptRev,
            kind: 'delivery',
            reason: parsedDirector.proposal.reason.trim(),
            warning: parsedDirector.proposal.warning?.trim() || null,
            changes: validChanges,
            soundChanges,
            affectedLineIds: validChanges.map((item) => item.lineId),
            rerecordSegmentIds,
            conflicts,
          };
        }
      }

      const nowDone = Date.now();
      const authorMsg: EpisodeDirectorMessage = {
        id: randomUUID(),
        speaker: 'author',
        body: input.request,
        createdAtMs: nowDone,
      };
      const assistantMsg: EpisodeDirectorMessage = {
        id: randomUUID(),
        speaker: 'assistant',
        body: parsedDirector.reply.trim(),
        createdAtMs: nowDone + 1,
      };

      transaction(db, () => {
        db.prepare(
          `UPDATE ai_steps
           SET state = 'succeeded', finished_at = max(started_at, ?), request_id = ?, input_tokens = ?, output_tokens = ?, total_tokens=?, context_meta_json=json_set(coalesce(context_meta_json,'{}'),'$.usage',json(?)), first_response_ms=?
           WHERE run_id = ? AND step_no = 1 AND attempt = 1 AND state = 'running'`
        ).run(
          nowDone,
          outcome.receipt.requestId,
          outcome.receipt.input,
          outcome.receipt.output,
          outcome.receipt.total,
          stepUsageJson(outcome.receipt),
          outcome.firstResponseMs,
          input.operationId
        );
        db.prepare(
          `UPDATE ai_runs SET state = 'succeeded', reason_code = NULL, updated_at = max(updated_at, ?)
           WHERE id = ? AND attempt = 1 AND state = 'running'`
        ).run(nowDone, input.operationId);

        const insertMsg = db.prepare(
          `INSERT INTO conversation(work_id, id, episode_id, scope, speaker, body, created_at)
           VALUES (?, ?, ?, 'director', ?, ?, ?)`
        );
        insertMsg.run(input.workId, authorMsg.id, input.episodeId, 'author', authorMsg.body, authorMsg.createdAtMs);
        insertMsg.run(
          input.workId,
          assistantMsg.id,
          input.episodeId,
          'assistant',
          assistantMsg.body,
          assistantMsg.createdAtMs
        );
      });

      return {
        state: 'succeeded',
        authorMessage: authorMsg,
        assistantMessage: assistantMsg,
        proposal: validatedProposal,
        usage: readRunUsage(db, input.operationId),
      };
    } catch (error) {
      if (!runStarted) throw error;
      finishRun('failed', 'failed', 'NETWORK', null);
      return {
        state: 'failed',
        code: 'NETWORK',
        message: error instanceof Error ? error.message : '与 AI 导演沟通失败，原剧本未变动。',
        usage: readRunUsage(db, input.operationId),
      };
    } finally {
      if (deps.activeDirector.get(key)?.controller === controller) deps.activeDirector.delete(key);
    }
  },

  async directorAccept(rawInput: DirectorAcceptInput): Promise<DirectorAcceptResult> {
    const parsed = directorAcceptSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new WorkError(parsed.error.issues[0]?.message || '采纳演法参数无效。');
    }
    const input = parsed.data;

    const current = await deps.readDetail(input.workId, input.episodeId);
    if (!current || current.episode.scriptRev === null || current.episode.sourceRev === null) {
      throw new WorkError('当前单集尚未准备好剧本，无法采纳调整。');
    }
    if (current.episode.scriptRev !== input.baseScriptRev) {
      throw new WorkError('本集剧本已更新，旧提案不能覆盖最新修改，请基于最新版重新讨论。');
    }

    const edits = new Map(input.soundChanges.map((change) => [change.cueId, change]));
    if (input.soundChanges.some((edit) => !current.soundCues.some((cue) => cue.id === edit.cueId))) {
      throw new WorkError('声音安排已变化，请重新核对。');
    }
    const editedCues = current.soundCues
      .filter((cue) => !edits.get(cue.id)?.remove)
      .map((cue) => ({ ...cue, ...edits.get(cue.id) }));
    const changeById = new Map(input.changes.map((item) => [item.lineId, item]));
    const lineIdSet = new Set(current.lines.map((line) => line.id));
    for (const lineId of changeById.keys()) {
      if (!lineIdSet.has(lineId)) {
        throw new WorkError('提案中的目标台词已不存在，请重新讨论。');
      }
    }

    transaction(db, () => {
      const latestRev = Number(
        db
          .prepare('SELECT script_rev FROM episodes WHERE work_id = ? AND id = ? AND archived_at IS NULL')
          .get(input.workId, input.episodeId)?.script_rev ?? 0
      );
      if (latestRev !== input.baseScriptRev) {
        throw new WorkError('本集剧本已更新，旧提案不能覆盖最新修改，请基于最新版重新讨论。');
      }

      const updatedLines = current.lines.map((line) => {
        const patch = changeById.get(line.id);
        if (!patch) return line;
        const nextManualFields = line.manualFields.filter((field) => field !== 'direction');
        return {
          ...line,
          direction: patch.direction.trim(),
          expression: patch.expression !== undefined ? patch.expression?.trim() || null : line.expression,
          intent: patch.intent !== undefined ? patch.intent?.trim() || null : line.intent,
          gapAfterMs: patch.gapAfterMs !== undefined ? (patch.gapAfterMs ?? null) : line.gapAfterMs,
          manualFields: nextManualFields,
        };
      });

      const bookRev = Number(db.prepare('SELECT book_rev FROM works WHERE id = ?').get(input.workId)?.book_rev ?? 0);

      deps.publishScript({
        workId: input.workId,
        episodeId: input.episodeId,
        sourceRev: current.episode.sourceRev!,
        bookRev,
        mode: current.episode.mode,
        context: {
          ...(current.context ?? { schemaVersion: 1, intro: '', sceneNotes: {} }),
          acceptedDirections: [...new Set([...(current.context?.acceptedDirections ?? []), ...changeById.keys()])],
        },
        scenes: current.scenes,
        lines: updatedLines,
        segments: current.segments,
        soundCues: editedCues,
        activityKind: 'production',
      });
    });

    const refreshed = await deps.readDetail(input.workId, input.episodeId);
    if (!refreshed) throw new WorkError('单集已不存在。');
    return {
      detail: refreshed,
      previousScriptRev: input.baseScriptRev,
    };
  },

  async directorUndo(rawInput: DirectorUndoInput): Promise<EpisodeStudioDetail> {
    const parsed = directorUndoSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new WorkError(parsed.error.issues[0]?.message || '撤销参数无效。');
    }
    const input = parsed.data;
    if (input.targetScriptRev >= input.currentScriptRev) {
      throw new WorkError('目标历史版本无效，无法撤销。');
    }

    transaction(db, () => {
      const epRow = db
        .prepare('SELECT script_rev FROM episodes WHERE work_id = ? AND id = ? AND archived_at IS NULL')
        .get(input.workId, input.episodeId);
      if (!epRow || Number(epRow.script_rev) !== input.currentScriptRev) {
        throw new WorkError('本集剧本在采纳后又发生了新修改，无法直接撤销旧版本。');
      }

      const targetSnapshot = deps.readSnapshot(input.workId, input.episodeId, input.targetScriptRev);
      if (!targetSnapshot) {
        throw new WorkError('未找到可恢复的历史剧本版本。');
      }

      const validCharIds = new Set(
        db
          .prepare('SELECT id FROM characters WHERE work_id = ?')
          .all(input.workId)
          .map((row) => String(row.id))
      );
      const restoredLines = targetSnapshot.lines.map((line) => ({
        ...line,
        characterId: line.characterId && validCharIds.has(line.characterId) ? line.characterId : null,
        listeners: line.listeners.filter((cid) => validCharIds.has(cid)),
      }));

      deps.publishScript({
        workId: input.workId,
        episodeId: input.episodeId,
        sourceRev: targetSnapshot.sourceRev,
        bookRev: targetSnapshot.bookRev,
        mode: targetSnapshot.mode,
        context: targetSnapshot.context,
        scenes: targetSnapshot.scenes,
        lines: restoredLines,
        segments: targetSnapshot.segments,
        soundCues: targetSnapshot.soundCues,
        activityKind: 'production',
      });
    });

    const refreshed = await deps.readDetail(input.workId, input.episodeId);
    if (!refreshed) throw new WorkError('单集已不存在。');
    return refreshed;
  },
});
