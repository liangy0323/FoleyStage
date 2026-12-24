import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type {
  AgentUsage,
  BatchAssignSpeakerInput,
  CreateSingleEpisodeInput,
  CreateSingleEpisodeResult,
  DraftCastCharacter,
  EpisodeDirectorContext,
  EpisodeIssueItem,
  EpisodeLine,
  EpisodePrepareProgress,
  EpisodePrepareRunSummary,
  EpisodeScene,
  EpisodeSegment,
  EpisodeSoundCue,
  EpisodeStudioDetail,
  ExtractCastCandidate,
  ExtractCastInput,
  ExtractCastResult,
  PrecheckGenerateResult,
  PrepareEpisodeInput,
  PrepareEpisodeResult,
  StopPrepareInput,
  UpdateEpisodeLineInput,
  WorkDefaultMode,
} from '@foleystage/shared';
import { eventSchema } from '@/agent/protocol';
import { transaction } from '@/core/database';
import type { SettingsService } from '@/core/settings-service';
import { SettingsError } from '@/core/settings-validation';
import {
  RESERVED_NARRATOR_NAME,
  WorkError,
  detectManagedImage,
  ensureBuiltinVoiceRegisteredInTx,
  getWorkDetail,
  rootOf,
} from '@/core/works';
import { SpeechError, storeCover, unlinkManagedFile } from '@/speech/files';
import type { AgentTask, ChatConnection, Receipt } from '@/types';
import {
  anchorChunkLinesToManuscript,
  buildContiguousSegments,
  castOutputSchema,
  detectManuscriptKind,
  extractJsonPayload,
  formatLocalDateKey,
  prepareChunkOutputSchema,
  splitManuscriptChunks,
  suggestEpisodeTitleFromBody,
  verifyChunkQualityAndCoverage,
  type AnchoredLineRange,
  type ManuscriptChunk,
  type PrepareChunkOutput,
} from './episode-prepare-helpers';

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const idSchema = z.string().trim().min(1).max(160);
const modeSchema = z.enum(['adapt', 'faithful', 'script']);
const roleTypeSchema = z.enum(['narrator', 'lead', 'supporting', 'unspecified']);
const genderSchema = z.enum(['male', 'female', 'neutral']);
const ageBandSchema = z.enum(['youth', 'young', 'middle', 'elder']);
const imageBytesSchema = z.custom<Uint8Array>(
  (val) => val instanceof Uint8Array || Buffer.isBuffer(val),
  '图片格式无效，请选择 JPG、PNG 或 WebP 图片。'
);

const draftCastSchema: z.ZodType<DraftCastCharacter> = z.strictObject({
  id: idSchema.optional(),
  name: z.string().trim().min(1, '请填写角色名称。').max(64),
  roleType: roleTypeSchema,
  storyProfile: z.string().trim().max(500).default(''),
  aliases: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  gender: genderSchema.nullish(),
  ageBand: ageBandSchema.nullish(),
  voiceId: idSchema.nullish(),
  evidence: z.string().trim().max(400).optional(),
});

const createSingleEpisodeSchema = z
  .strictObject({
    operationId: idSchema.optional(),
    workId: idSchema.optional(),
    work: z
      .strictObject({
        title: z.string().trim().min(1, '请填写作品名称。').max(120),
        author: z.string().trim().max(120).optional().default(''),
        synopsis: z.string().trim().max(2000).optional().default(''),
        defaultMode: modeSchema.optional(),
        cover: imageBytesSchema.nullish(),
      })
      .optional(),
    episodeTitle: z.string().trim().max(120).optional().default(''),
    mode: modeSchema,
    manuscriptText: z
      .string()
      .refine((v) => v.trim().length > 0, '请粘贴或导入非空的本集原稿。')
      .refine((v) => v.length <= 2_000_000, '单集原稿不能超过 2,000,000 字。'),
    fileName: z.string().trim().max(256).optional().default(''),
    cast: z.array(draftCastSchema).max(60).optional(),
  })
  .refine((data) => Boolean(data.workId) !== Boolean(data.work), '创建单集须指定已有作品或提供新作品资料。');

const extractCastSchema = z.strictObject({
  operationId: idSchema,
  workId: idSchema.optional(),
  workTitle: z.string().trim().max(120).default('未命名作品'),
  mode: modeSchema,
  excerpt: z
    .string()
    .refine((v) => v.trim().length > 0, '请先提供原稿正文。')
    .transform((v) => v.slice(0, 4000)),
  providerId: idSchema.optional(),
  model: idSchema.optional(),
  effort: z.enum(['off', 'on', 'low', 'medium', 'high', 'xhigh', 'max']).nullish(),
});

const prepareEpisodeSchema = z.strictObject({
  operationId: idSchema,
  workId: idSchema,
  episodeId: idSchema,
  resumeAttempt: z.number().int().positive().optional(),
});

const stopPrepareSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  operationId: idSchema.optional(),
});

const updateLineSchema = z
  .strictObject({
    workId: idSchema,
    episodeId: idSchema,
    baseScriptRev: z.number().int().positive(),
    lineId: idSchema,
    characterId: idSchema.optional(),
    newCharacterName: z.string().trim().min(1).max(64).optional(),
    direction: z.string().trim().min(1, '请填写具体的演播指导。').max(1000).optional(),
  })
  .refine(
    (data) => !(data.characterId && data.newCharacterName),
    '选择已有角色与新建角色不能同时提交。'
  )
  .refine(
    (data) =>
      data.characterId !== undefined || data.newCharacterName !== undefined || data.direction !== undefined,
    '未提供需要保存的台词改动。'
  );

const batchAssignSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  baseScriptRev: z.number().int().positive(),
  lineIds: z.array(idSchema).min(1).max(500),
  characterId: idSchema,
});

export interface WorkerLike {
  postMessage: (message: unknown) => void;
  on: (event: 'message', listener: (data: unknown) => void) => unknown;
  once: (event: 'exit' | 'error', listener: (...args: unknown[]) => void) => unknown;
  kill: () => boolean | void;
}

export interface EpisodesServiceOptions {
  launchWorker: () => WorkerLike;
  maxChunkChars?: number;
  verifyImage?: (bytes: Buffer) => void;
}

interface ChunkCheckpointData {
  chunkKey: string;
  chunkIndex: number;
  parsed: PrepareChunkOutput;
  anchors: AnchoredLineRange[];
}

interface DraftPendingPayload {
  schemaVersion: 1;
  runId: string;
  sourceRev: number;
  mode: WorkDefaultMode;
  totalChunks: number;
  chunks: Record<string, ChunkCheckpointData>;
}

const reasonMessage = (code: string | null | undefined): string => {
  switch (code) {
    case 'CONFIG':
      return '尚未配置聊天模型，本集原稿已安全保留，请前往设置配置后继续准备。';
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
      return '单段内容超出本轮调用预算，已保留进度，请重试。';
    case 'STALE':
      return '本集原稿或任务状态已变化，请重新开始准备。';
    default:
      return '本集准备未完成，已保留原稿，请重试。';
  }
};

const emptyUsage = (): AgentUsage => ({ knownTokens: 0, missing: 0, calls: 0, tools: 0 });

const readRunUsage = (db: DatabaseSync, runId: string): AgentUsage => {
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

const isVoiceValidForCharacter = (db: DatabaseSync, voiceId: string): boolean => {
  ensureBuiltinVoiceRegisteredInTx(db, voiceId);
  const row = db.prepare('SELECT id FROM voices WHERE id = ? AND archived_at IS NULL').get(voiceId);
  return Boolean(row);
};

const runWorkerJsonCall = async (
  launch: () => WorkerLike,
  connection: ChatConnection,
  kind: 'cast' | 'prepare',
  context: string,
  signal: AbortSignal,
  timeoutMs: number
): Promise<
  | { ok: true; text: string; receipt: Receipt }
  | { ok: false; code: 'AUTH' | 'LIMIT' | 'NETWORK' | 'TIMEOUT' | 'INVALID_OUTPUT' | 'STOP' | 'BUDGET' | 'PROCESS_EXIT'; receipt: Receipt | null }
> => {
  if (signal.aborted) {
    return { ok: false, code: 'STOP', receipt: null };
  }

  return new Promise((resolve) => {
    let settled = false;
    let lastReceipt: Receipt | null = null;
    let worker: WorkerLike;
    try {
      worker = launch();
    } catch {
      resolve({ ok: false, code: 'PROCESS_EXIT', receipt: null });
      return;
    }

    const done = (
      result:
        | { ok: true; text: string; receipt: Receipt }
        | {
            ok: false;
            code:
              | 'AUTH'
              | 'LIMIT'
              | 'NETWORK'
              | 'TIMEOUT'
              | 'INVALID_OUTPUT'
              | 'STOP'
              | 'BUDGET'
              | 'PROCESS_EXIT';
            receipt: Receipt | null;
          }
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      signal.removeEventListener('abort', onAbort);
      try {
        if (!result.ok && (result.code === 'STOP' || result.code === 'TIMEOUT')) {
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
      resolve(result);
    };

    const onAbort = () => done({ ok: false, code: 'STOP', receipt: lastReceipt });
    signal.addEventListener('abort', onAbort, { once: true });

    const watchdog = setTimeout(() => done({ ok: false, code: 'TIMEOUT', receipt: lastReceipt }), timeoutMs + 3000);

    worker.once('exit', () => done({ ok: false, code: signal.aborted ? 'STOP' : 'PROCESS_EXIT', receipt: lastReceipt }));
    worker.once('error', () => done({ ok: false, code: 'PROCESS_EXIT', receipt: lastReceipt }));
    worker.on('message', (data: unknown) => {
      if (settled) return;
      const parsed = eventSchema.safeParse(data);
      if (!parsed.success) {
        done({ ok: false, code: 'INVALID_OUTPUT', receipt: lastReceipt });
        return;
      }
      const event = parsed.data;
      if (event.type === 'receipt') {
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
        tokens: kind === 'prepare' ? 128000 : 32000,
        timeout: timeoutMs,
      },
    };
    worker.postMessage(task);
  });
};

const readEpisodeDetailInternal = async (
  db: DatabaseSync,
  workId: string,
  episodeId: string
): Promise<EpisodeStudioDetail | null> => {
  const work = await getWorkDetail(db, workId);
  if (!work) return null;

  const epRow = db
    .prepare(
      `SELECT e.id, e.number, e.title, e.mode, e.script_rev, e.mix_rev,
              e.updated_at, e.last_edited_at, e.studio_opened_at,
              m.script_rev AS mix_script_rev
       FROM episodes e
       LEFT JOIN mixes m ON m.work_id = e.work_id AND m.episode_id = e.id AND m.rev = e.mix_rev
       WHERE e.work_id = ? AND e.id = ? AND e.archived_at IS NULL`
    )
    .get(workId, episodeId);
  if (!epRow) return null;

  const sourceRow = db
    .prepare(
      `SELECT s.rev, s.manuscript_id, s.start_offset, s.end_offset, m.title AS manuscript_title, m.body
       FROM sources s
       JOIN manuscripts m ON m.work_id = s.work_id AND m.id = s.manuscript_id
       WHERE s.work_id = ? AND s.episode_id = ?
       ORDER BY s.rev DESC LIMIT 1`
    )
    .get(workId, episodeId);

  const rawBody = sourceRow ? String(sourceRow.body) : '';
  const startOffset = sourceRow ? Number(sourceRow.start_offset) : 0;
  const endOffset = sourceRow ? Number(sourceRow.end_offset) : rawBody.length;
  const manuscriptBody = rawBody.slice(startOffset, endOffset);

  const scriptRev = epRow.script_rev === null ? null : Number(epRow.script_rev);
  const mixRev = epRow.mix_rev === null ? null : Number(epRow.mix_rev);
  const mixScriptRev = epRow.mix_script_rev === null ? null : Number(epRow.mix_script_rev);
  const status =
    scriptRev === null ? 'planned' : mixRev === null ? 'draft' : mixScriptRev === scriptRev ? 'ready' : 'changed';

  let context: EpisodeDirectorContext | null = null;
  let scenes: EpisodeScene[] = [];
  let lines: EpisodeLine[] = [];
  let segments: EpisodeSegment[] = [];
  let soundCues: EpisodeSoundCue[] = [];

  if (scriptRev !== null) {
    const scriptRow = db
      .prepare('SELECT context_json FROM scripts WHERE work_id = ? AND episode_id = ? AND rev = ?')
      .get(workId, episodeId, scriptRev);
    if (scriptRow?.context_json) {
      try {
        const parsedCtx = JSON.parse(String(scriptRow.context_json));
        context = {
          schemaVersion: 1,
          intro: typeof parsedCtx.intro === 'string' ? parsedCtx.intro : '',
          sceneNotes:
            parsedCtx.sceneNotes && typeof parsedCtx.sceneNotes === 'object' ? parsedCtx.sceneNotes : {},
        };
      } catch {
        context = { schemaVersion: 1, intro: '', sceneNotes: {} };
      }
    }

    scenes = db
      .prepare(
        `SELECT id, listener, context, turning_point, direction
         FROM scenes WHERE work_id = ? AND episode_id = ? AND script_rev = ? ORDER BY rowid ASC`
      )
      .all(workId, episodeId, scriptRev)
      .map((row) => ({
        id: String(row.id),
        listener: row.listener === null ? null : String(row.listener),
        context: row.context === null ? null : String(row.context),
        turningPoint: row.turning_point === null ? null : String(row.turning_point),
        direction: String(row.direction),
      }));

    const sourcesByLine = new Map<string, EpisodeLine['sources']>();
    for (const row of db
      .prepare(
        `SELECT line_id, ordinal, relation, manuscript_id, start_offset, end_offset
         FROM line_sources WHERE work_id = ? AND episode_id = ? AND script_rev = ? ORDER BY ordinal ASC`
      )
      .all(workId, episodeId, scriptRev)) {
      const key = String(row.line_id);
      const bucket = sourcesByLine.get(key) ?? [];
      bucket.push({
        ordinal: Number(row.ordinal),
        relation: String(row.relation) as 'quote' | 'adapt' | 'inferred' | 'added',
        manuscriptId: row.manuscript_id === null ? null : String(row.manuscript_id),
        startOffset: row.start_offset === null ? null : Number(row.start_offset),
        endOffset: row.end_offset === null ? null : Number(row.end_offset),
      });
      sourcesByLine.set(key, bucket);
    }

    const listenersByLine = new Map<string, string[]>();
    for (const row of db
      .prepare(
        `SELECT line_id, character_id
         FROM line_listeners WHERE work_id = ? AND episode_id = ? AND script_rev = ?`
      )
      .all(workId, episodeId, scriptRev)) {
      const key = String(row.line_id);
      const bucket = listenersByLine.get(key) ?? [];
      bucket.push(String(row.character_id));
      listenersByLine.set(key, bucket);
    }

    const triggersByLine = new Map<string, EpisodeLine['triggers']>();
    for (const row of db
      .prepare(
        `SELECT line_id, ordinal, kind, target_line_id, target_cue_id, context
         FROM line_triggers WHERE work_id = ? AND episode_id = ? AND script_rev = ? ORDER BY ordinal ASC`
      )
      .all(workId, episodeId, scriptRev)) {
      const key = String(row.line_id);
      const bucket = triggersByLine.get(key) ?? [];
      bucket.push({
        ordinal: Number(row.ordinal),
        kind: String(row.kind) as 'line' | 'cue' | 'event',
        targetLineId: row.target_line_id === null ? null : String(row.target_line_id),
        targetCueId: row.target_cue_id === null ? null : String(row.target_cue_id),
        context: row.context === null ? null : String(row.context),
      });
      triggersByLine.set(key, bucket);
    }

    lines = db
      .prepare(
        `SELECT id, position, scene_id, character_id, body, public_name, expression, intent,
                unresolved_name, attribution_evidence, direction, gap_after_ms, manual_fields
         FROM lines WHERE work_id = ? AND episode_id = ? AND script_rev = ? ORDER BY position ASC`
      )
      .all(workId, episodeId, scriptRev)
      .map((row) => {
        const lineId = String(row.id);
        return {
          id: lineId,
          position: Number(row.position),
          sceneId: String(row.scene_id),
          characterId: row.character_id === null ? null : String(row.character_id),
          body: String(row.body),
          publicName: row.public_name === null ? null : String(row.public_name),
          expression: row.expression === null ? null : String(row.expression),
          intent: row.intent === null ? null : String(row.intent),
          unresolvedName: row.unresolved_name === null ? null : String(row.unresolved_name),
          attributionEvidence: row.attribution_evidence === null ? null : String(row.attribution_evidence),
          direction: row.direction === null ? null : String(row.direction),
          gapAfterMs: row.gap_after_ms === null ? null : Number(row.gap_after_ms),
          manualFields: JSON.parse(String(row.manual_fields ?? '[]')) as string[],
          listeners: listenersByLine.get(lineId) ?? [],
          triggers: triggersByLine.get(lineId) ?? [],
          sources: sourcesByLine.get(lineId) ?? [],
        };
      });

    const posById = new Map(lines.map((line) => [line.id, line.position]));
    segments = db
      .prepare(
        `SELECT id, first_line, last_line, reason, carry_in, scene_sound, locked_before, estimated_ms
         FROM segments WHERE work_id = ? AND episode_id = ? AND script_rev = ? ORDER BY rowid ASC`
      )
      .all(workId, episodeId, scriptRev)
      .map((row) => {
        const firstLineId = String(row.first_line);
        const lastLineId = String(row.last_line);
        const firstPosition = posById.get(firstLineId) ?? 1;
        const lastPosition = posById.get(lastLineId) ?? firstPosition;
        const lineIds = lines
          .filter((line) => line.position >= firstPosition && line.position <= lastPosition)
          .map((line) => line.id);
        return {
          id: String(row.id),
          firstLineId,
          lastLineId,
          firstPosition,
          lastPosition,
          lineIds,
          reason: String(row.reason),
          carryIn: row.carry_in === null ? null : String(row.carry_in),
          sceneSound: row.scene_sound === null ? null : String(row.scene_sound),
          lockedBefore: Number(row.locked_before) === 1,
          estimatedMs: row.estimated_ms === null ? null : Number(row.estimated_ms),
        };
      })
      .sort((a, b) => a.firstPosition - b.firstPosition);

    soundCues = db
      .prepare(
        `SELECT c.id, c.kind, c.label, c.asset_id, c.start_line, c.end_line,
                c.anchor_kind, c.anchor_ratio, c.offset_ms, c.wait_before_line,
                c.play_mode, c.decision, c.gain_db, c.fade_in_ms, c.fade_out_ms,
                (SELECT l.id FROM library_items l WHERE l.asset_id = c.asset_id AND l.removed_at IS NULL LIMIT 1) AS lib_id,
                (SELECT l.name FROM library_items l WHERE l.asset_id = c.asset_id AND l.removed_at IS NULL LIMIT 1) AS lib_name
         FROM sound_cues c
         WHERE c.work_id = ? AND c.episode_id = ? AND c.script_rev = ?
         ORDER BY c.rowid ASC`
      )
      .all(workId, episodeId, scriptRev)
      .map((row) => ({
        id: String(row.id),
        kind: String(row.kind) as 'sfx' | 'ambience' | 'bgm',
        label: String(row.label),
        assetId: row.asset_id === null ? null : String(row.asset_id),
        libraryItemId: row.lib_id === null ? null : String(row.lib_id),
        libraryItemName: row.lib_name === null ? null : String(row.lib_name),
        startLineId: String(row.start_line),
        endLineId: row.end_line === null ? null : String(row.end_line),
        anchorKind: String(row.anchor_kind) as 'start' | 'middle' | 'end',
        anchorRatio: row.anchor_ratio === null ? null : Number(row.anchor_ratio),
        offsetMs: Number(row.offset_ms),
        waitBeforeLineId: row.wait_before_line === null ? null : String(row.wait_before_line),
        playMode: String(row.play_mode) as 'once' | 'loop',
        decision: String(row.decision) as 'pending' | 'matched' | 'skipped',
        gainDb: Number(row.gain_db),
        fadeInMs: Number(row.fade_in_ms),
        fadeOutMs: Number(row.fade_out_ms),
      }));
  }

  let pendingPrepareRun: EpisodePrepareRunSummary | null = null;
  if (scriptRev === null) {
    const runRow = db
      .prepare(
        `SELECT id, attempt, state, reason_code, updated_at
         FROM ai_runs
         WHERE work_id = ? AND episode_id = ? AND kind = 'prepare' AND state IN ('running','paused','failed')
         ORDER BY updated_at DESC LIMIT 1`
      )
      .get(workId, episodeId);
    if (runRow) {
      const runId = String(runRow.id);
      const draftRow = db
        .prepare('SELECT pending_json FROM episode_drafts WHERE work_id = ? AND episode_id = ?')
        .get(workId, episodeId);
      let completedChunks = Number(
        db.prepare("SELECT count(*) AS n FROM ai_steps WHERE run_id = ? AND kind = 'checkpoint'").get(runId)?.n ?? 0
      );
      let totalChunks: number | null = null;
      if (draftRow?.pending_json) {
        try {
          const parsedDraft = JSON.parse(String(draftRow.pending_json)) as Partial<DraftPendingPayload>;
          if (parsedDraft.runId === runId && typeof parsedDraft.totalChunks === 'number') {
            totalChunks = parsedDraft.totalChunks;
            completedChunks = Object.keys(parsedDraft.chunks ?? {}).length;
          }
        } catch {
          /* 忽略旧草稿格式 */
        }
      }
      const reasonCode = runRow.reason_code === null ? null : String(runRow.reason_code);
      pendingPrepareRun = {
        operationId: runId,
        attempt: Number(runRow.attempt),
        state: String(runRow.state) as 'running' | 'paused' | 'failed',
        reasonCode,
        message: reasonMessage(reasonCode),
        completedChunks,
        totalChunks,
        updatedAtMs: Number(runRow.updated_at),
      };
    }
  }

  return {
    work,
    episode: {
      id: String(epRow.id),
      index: Number(epRow.number),
      title: String(epRow.title),
      mode: String(epRow.mode ?? work.defaultMode) as WorkDefaultMode,
      scriptRev,
      mixRev,
      status,
      updatedAtMs: Number(epRow.updated_at),
      lastEditedAtMs: epRow.last_edited_at === null ? null : Number(epRow.last_edited_at),
      studioOpenedAtMs: epRow.studio_opened_at === null ? null : Number(epRow.studio_opened_at),
      manuscriptId: sourceRow ? String(sourceRow.manuscript_id) : null,
      manuscriptTitle: sourceRow ? String(sourceRow.manuscript_title) : String(epRow.title),
      manuscriptBody,
      sourceRev: sourceRow ? Number(sourceRow.rev) : null,
      charCount: manuscriptBody.length,
    },
    context,
    scenes,
    lines,
    segments,
    soundCues,
    pendingPrepareRun,
  };
};

/**
 * 校验并写入单集新版本剧本（append-only，严格遵守 schema.sql 全部触发器约束）。
 */
const insertPublishedScriptInTx = (
  db: DatabaseSync,
  params: {
    workId: string;
    episodeId: string;
    sourceRev: number;
    bookRev: number;
    mode: WorkDefaultMode;
    context: EpisodeDirectorContext;
    scenes: Array<{
      id: string;
      listener: string | null;
      context: string | null;
      turningPoint: string | null;
      direction: string;
    }>;
    lines: Array<{
      id: string;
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
      listeners: string[];
      triggers: Array<{
        ordinal: number;
        kind: 'line' | 'cue' | 'event';
        targetLineId: string | null;
        targetCueId: string | null;
        context: string | null;
      }>;
      sources: Array<{
        ordinal: number;
        relation: 'quote' | 'adapt' | 'inferred' | 'added';
        manuscriptId: string | null;
        startOffset: number | null;
        endOffset: number | null;
      }>;
    }>;
    segments: Array<{
      id: string;
      firstLineId: string;
      lastLineId: string;
      reason: string;
      carryIn: string | null;
      sceneSound: string | null;
      lockedBefore: boolean;
      estimatedMs: number | null;
    }>;
    soundCues: Array<{
      id: string;
      kind: 'sfx' | 'ambience' | 'bgm';
      label: string;
      assetId: string | null;
      startLineId: string;
      endLineId: string | null;
      anchorKind: 'start' | 'middle' | 'end';
      anchorRatio: number | null;
      offsetMs: number;
      waitBeforeLineId: string | null;
      playMode: 'once' | 'loop';
      decision: 'pending' | 'matched' | 'skipped';
      gainDb: number;
      fadeInMs: number;
      fadeOutMs: number;
    }>;
  }
): number => {
  const now = Date.now();
  const nextRev =
    Number(
      db
        .prepare('SELECT coalesce(max(rev), 0) AS n FROM scripts WHERE work_id = ? AND episode_id = ?')
        .get(params.workId, params.episodeId)?.n ?? 0
    ) + 1;

  db.prepare(
    `INSERT INTO scripts(work_id, episode_id, rev, source_rev, book_rev, mode, context_json, published_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`
  ).run(
    params.workId,
    params.episodeId,
    nextRev,
    params.sourceRev,
    params.bookRev,
    params.mode,
    JSON.stringify(params.context),
    now
  );

  const insertScene = db.prepare(
    `INSERT INTO scenes(work_id, episode_id, script_rev, id, listener, context, turning_point, direction)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const scene of params.scenes) {
    insertScene.run(
      params.workId,
      params.episodeId,
      nextRev,
      scene.id,
      scene.listener,
      scene.context,
      scene.turningPoint,
      scene.direction
    );
  }

  const insertLine = db.prepare(
    `INSERT INTO lines(
       work_id, episode_id, script_rev, id, position, character_id, body,
       public_name, expression, intent, unresolved_name, attribution_evidence,
       scene_id, direction, gap_after_ms, manual_fields
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const insertSource = db.prepare(
    `INSERT INTO line_sources(work_id, episode_id, script_rev, line_id, ordinal, relation, manuscript_id, start_offset, end_offset)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const insertListener = db.prepare(
    `INSERT OR IGNORE INTO line_listeners(work_id, episode_id, script_rev, line_id, character_id)
     VALUES (?, ?, ?, ?, ?)`
  );

  for (const line of params.lines) {
    insertLine.run(
      params.workId,
      params.episodeId,
      nextRev,
      line.id,
      line.position,
      line.characterId,
      line.body,
      line.publicName,
      line.expression,
      line.intent,
      line.unresolvedName,
      line.attributionEvidence,
      line.sceneId,
      line.direction,
      line.gapAfterMs,
      JSON.stringify(line.manualFields)
    );
    const sources =
      line.sources.length > 0
        ? line.sources
        : [{ ordinal: 1, relation: 'added' as const, manuscriptId: null, startOffset: null, endOffset: null }];
    for (const src of sources) {
      insertSource.run(
        params.workId,
        params.episodeId,
        nextRev,
        line.id,
        src.ordinal,
        src.relation,
        src.manuscriptId,
        src.startOffset,
        src.endOffset
      );
    }
    for (const listenerCharId of line.listeners) {
      insertListener.run(params.workId, params.episodeId, nextRev, line.id, listenerCharId);
    }
  }

  const insertSegment = db.prepare(
    `INSERT INTO segments(work_id, episode_id, script_rev, id, first_line, last_line, reason, carry_in, scene_sound, locked_before, estimated_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const seg of params.segments) {
    insertSegment.run(
      params.workId,
      params.episodeId,
      nextRev,
      seg.id,
      seg.firstLineId,
      seg.lastLineId,
      seg.reason,
      seg.carryIn,
      seg.sceneSound,
      seg.lockedBefore ? 1 : 0,
      seg.estimatedMs
    );
  }

  const insertCue = db.prepare(
    `INSERT INTO sound_cues(
       work_id, episode_id, script_rev, id, kind, label, asset_id, start_line, end_line,
       anchor_kind, anchor_ratio, offset_ms, wait_before_line, play_mode, decision,
       gain_db, fade_in_ms, fade_out_ms
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const validCueIds = new Set<string>();
  for (const cue of params.soundCues) {
    insertCue.run(
      params.workId,
      params.episodeId,
      nextRev,
      cue.id,
      cue.kind,
      cue.label,
      cue.assetId,
      cue.startLineId,
      cue.endLineId,
      cue.anchorKind,
      cue.anchorKind === 'middle' ? (cue.anchorRatio ?? 0.5) : null,
      cue.offsetMs,
      cue.waitBeforeLineId,
      cue.playMode,
      cue.decision,
      cue.gainDb,
      cue.fadeInMs,
      cue.fadeOutMs
    );
    validCueIds.add(cue.id);
  }

  const posByLineId = new Map(params.lines.map((l) => [l.id, l.position]));
  const insertTrigger = db.prepare(
    `INSERT INTO line_triggers(work_id, episode_id, script_rev, line_id, ordinal, kind, target_line_id, target_cue_id, context)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const line of params.lines) {
    let ordinal = 1;
    for (const trigger of line.triggers) {
      if (trigger.kind === 'line') {
        const targetPos = trigger.targetLineId ? posByLineId.get(trigger.targetLineId) : undefined;
        if (!targetPos || targetPos >= line.position) continue;
        insertTrigger.run(
          params.workId,
          params.episodeId,
          nextRev,
          line.id,
          ordinal++,
          'line',
          trigger.targetLineId,
          null,
          trigger.context
        );
      } else if (trigger.kind === 'cue') {
        if (!trigger.targetCueId || !validCueIds.has(trigger.targetCueId)) continue;
        insertTrigger.run(
          params.workId,
          params.episodeId,
          nextRev,
          line.id,
          ordinal++,
          'cue',
          null,
          trigger.targetCueId,
          trigger.context
        );
      } else if (trigger.kind === 'event' && trigger.context?.trim()) {
        insertTrigger.run(
          params.workId,
          params.episodeId,
          nextRev,
          line.id,
          ordinal++,
          'event',
          null,
          null,
          trigger.context.trim()
        );
      }
    }
  }

  // 触发 SQLite script_publish 完整一致性校验，通过后正式生效
  db.prepare('UPDATE scripts SET published_at = ? WHERE work_id = ? AND episode_id = ? AND rev = ?').run(
    now,
    params.workId,
    params.episodeId,
    nextRev
  );
  db.prepare(
    `UPDATE episodes
     SET script_rev = ?, studio_opened_at = coalesce(studio_opened_at, ?), updated_at = ?, last_edited_at = ?
     WHERE work_id = ? AND id = ?`
  ).run(nextRev, now, now, now, params.workId, params.episodeId);
  db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(now, params.workId);
  db.prepare('INSERT OR IGNORE INTO activity(work_id, episode_id, local_day, kind) VALUES (?, ?, ?, ?)').run(
    params.workId,
    params.episodeId,
    formatLocalDateKey(new Date(now)),
    'script'
  );

  return nextRev;
};

/**
 * 创建单集创建、选角初稿提取、五步准备、导演台台词核对与生成前复检服务。
 */
export const createEpisodesService = (
  db: DatabaseSync,
  settings: Pick<SettingsService, 'chatConnection'>,
  options: EpisodesServiceOptions
) => {
  const activePrepare = new Map<
    string,
    { workId: string; episodeId: string; operationId: string; controller: AbortController }
  >();
  const activeCast = new Map<string, AbortController>();

  const episodeKey = (workId: string, episodeId: string): string => `${workId}:${episodeId}`;

  return {
    stopByWork(workId: string): void {
      for (const item of activePrepare.values()) {
        if (item.workId === workId) item.controller.abort();
      }
    },

    dispose(): void {
      for (const item of activePrepare.values()) item.controller.abort();
      activePrepare.clear();
      for (const controller of activeCast.values()) controller.abort();
      activeCast.clear();
    },

    stopPrepare(rawInput: StopPrepareInput): boolean {
      const parsed = stopPrepareSchema.safeParse(rawInput);
      if (!parsed.success) return false;
      const key = episodeKey(parsed.data.workId, parsed.data.episodeId);
      const running = activePrepare.get(key);
      if (!running) return false;
      if (parsed.data.operationId && running.operationId !== parsed.data.operationId) return false;
      running.controller.abort();
      return true;
    },

    async createSingle(rawInput: CreateSingleEpisodeInput): Promise<CreateSingleEpisodeResult> {
      const parsed = createSingleEpisodeSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new WorkError(parsed.error.issues[0]?.message || '单集原稿信息无效，请检查后重试。');
      }
      const input = parsed.data;
      const root = rootOf(db);
      const operationHash = digest({
        workId: input.workId ?? null,
        workTitle: input.work?.title ?? null,
        episodeTitle: input.episodeTitle,
        mode: input.mode,
        manuscriptHash: digest(input.manuscriptText),
      });

      if (input.operationId) {
        const existingOp = db
          .prepare('SELECT kind, input_hash, result_json FROM operation_results WHERE operation_id = ?')
          .get(input.operationId);
        if (existingOp) {
          if (existingOp.kind !== 'create_episode' || existingOp.input_hash !== operationHash) {
            throw new WorkError('操作编号与当前单集内容冲突，请重新提交。');
          }
          const saved = JSON.parse(String(existingOp.result_json));
          return {
            workId: String(saved.workId),
            episodeId: String(saved.episodeId),
            episodeNumber: Number(saved.episodeNumber),
            title: String(saved.title),
          };
        }
      }

      let coverAssetId: string | null = null;
      let storedNewCover = false;
      if (input.work?.cover) {
        const buffer = Buffer.from(input.work.cover);
        const { ext } = detectManagedImage(buffer);
        options.verifyImage?.(buffer);
        try {
          const prevExists = db
            .prepare("SELECT id FROM assets WHERE kind = 'image' AND sha256 = ?")
            .get(createHash('sha256').update(buffer).digest('hex'));
          coverAssetId = await storeCover(db, root, buffer, ext);
          storedNewCover = !prevExists;
        } catch (error) {
          if (error instanceof SpeechError) throw new WorkError(error.message, { cause: error });
          throw error;
        }
      }

      try {
        return transaction(db, () => {
          const now = Date.now();
          let workId = input.workId ?? '';
          let workTitle = '';

          if (input.work) {
            workId = randomUUID();
            workTitle = input.work.title;
            db.prepare(
              `INSERT INTO works(id, origin, default_mode, title, author, cover_asset_id, synopsis, created_at, updated_at)
               VALUES (?, 'imported', ?, ?, ?, ?, ?, ?, ?)`
            ).run(
              workId,
              input.work.defaultMode ?? input.mode,
              workTitle,
              input.work.author ? input.work.author : null,
              coverAssetId,
              input.work.synopsis ? input.work.synopsis : null,
              now,
              now
            );
          } else {
            const existingWork = db.prepare('SELECT id, title FROM works WHERE id = ?').get(workId);
            if (!existingWork) {
              throw new WorkError('未找到所属作品，可能已被删除。');
            }
            workTitle = String(existingWork.title);
          }

          // 应用首集角色页已确认的旁白与勾选角色（跳过时 cast 为空，保留既有/默认旁白）
          if (input.cast?.length) {
            const existingChars = db
              .prepare('SELECT id, name FROM characters WHERE work_id = ?')
              .all(workId)
              .map((row) => ({ id: String(row.id), name: String(row.name) }));
            const existingById = new Set(existingChars.map((c) => c.id));
            const existingByName = new Map(existingChars.map((c) => [c.name, c.id]));

            for (const role of input.cast) {
              const aliases = [...new Set((role.aliases ?? []).map((a) => a.trim()).filter(Boolean))];
              const voiceId =
                role.voiceId && isVoiceValidForCharacter(db, role.voiceId) ? role.voiceId : null;

              if (role.roleType === 'narrator' || role.id === 'narrator') {
                db.prepare(
                  `UPDATE characters SET name = ?, story_profile = ?, voice_id = coalesce(?, voice_id)
                   WHERE work_id = ? AND id = 'narrator'`
                ).run(role.name, role.storyProfile || null, voiceId, workId);
                if (aliases.length > 0) {
                  db.prepare("DELETE FROM character_aliases WHERE work_id = ? AND character_id = 'narrator'").run(workId);
                  const insAlias = db.prepare(
                    "INSERT OR IGNORE INTO character_aliases(work_id, character_id, alias) VALUES (?, 'narrator', ?)"
                  );
                  for (const alias of aliases) insAlias.run(workId, alias);
                }
                continue;
              }

              if (role.name === RESERVED_NARRATOR_NAME || aliases.includes(RESERVED_NARRATOR_NAME)) {
                throw new WorkError('「旁白」是全剧自带的角色，请换一个姓名或别称。');
              }

              const matchedId =
                (role.id && existingById.has(role.id) ? role.id : undefined) ?? existingByName.get(role.name);

              if (matchedId) {
                db.prepare(
                  `UPDATE characters
                   SET name = ?, role_type = ?, story_profile = coalesce(?, story_profile),
                       gender = coalesce(?, gender), age_band = coalesce(?, age_band),
                       voice_id = coalesce(?, voice_id)
                   WHERE work_id = ? AND id = ?`
                ).run(
                  role.name,
                  role.roleType,
                  role.storyProfile || null,
                  role.gender ?? null,
                  role.ageBand ?? null,
                  voiceId,
                  workId,
                  matchedId
                );
              } else {
                const newCharId = randomUUID();
                db.prepare(
                  `INSERT INTO characters(work_id, id, name, role_type, story_profile, gender, age_band, evidence, voice_id)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
                ).run(
                  workId,
                  newCharId,
                  role.name,
                  role.roleType,
                  role.storyProfile || null,
                  role.gender ?? null,
                  role.ageBand ?? null,
                  role.evidence || null,
                  voiceId
                );
                existingById.add(newCharId);
                existingByName.set(role.name, newCharId);
                if (aliases.length > 0) {
                  const insAlias = db.prepare(
                    'INSERT OR IGNORE INTO character_aliases(work_id, character_id, alias) VALUES (?, ?, ?)'
                  );
                  for (const alias of aliases) insAlias.run(workId, newCharId, alias);
                }
              }
            }
          }

          // 写入不可变原稿（原样保留全文，绝不改写）
          const episodeNumber =
            Number(db.prepare('SELECT coalesce(max(number), 0) AS n FROM episodes WHERE work_id = ?').get(workId)?.n ?? 0) +
            1;
          const episodeTitle =
            input.episodeTitle.trim() ||
            suggestEpisodeTitleFromBody(input.manuscriptText, input.work ? workTitle : '未命名');
          const manuscriptId = randomUUID();
          const episodeId = randomUUID();
          const kind = detectManuscriptKind(input.manuscriptText);

          db.prepare(
            `INSERT INTO manuscripts(work_id, id, kind, title, import_scope, file_name, body, pending_review, created_at)
             VALUES (?, ?, ?, ?, 'episode', ?, ?, 0, ?)`
          ).run(
            workId,
            manuscriptId,
            kind,
            episodeTitle,
            input.fileName || null,
            input.manuscriptText,
            now
          );

          db.prepare(
            `INSERT INTO episodes(work_id, id, number, title, mode, script_rev, updated_at, last_edited_at)
             VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`
          ).run(workId, episodeId, episodeNumber, episodeTitle, input.mode, now, now);

          db.prepare(
            `INSERT INTO sources(work_id, episode_id, rev, manuscript_id, start_offset, end_offset, created_at)
             VALUES (?, ?, 1, ?, 0, ?, ?)`
          ).run(workId, episodeId, manuscriptId, input.manuscriptText.length, now);

          db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(now, workId);

          const result: CreateSingleEpisodeResult = {
            workId,
            episodeId,
            episodeNumber,
            title: episodeTitle,
          };

          if (input.operationId) {
            db.prepare(
              `INSERT INTO operation_results(operation_id, kind, input_hash, work_id, result_json)
               VALUES (?, 'create_episode', ?, ?, ?)`
            ).run(
              input.operationId,
              operationHash,
              workId,
              JSON.stringify({ schemaVersion: 1, ...result })
            );
          }

          return result;
        });
      } catch (error) {
        if (storedNewCover && coverAssetId) {
          const orphan = db.prepare('SELECT relative_path FROM assets WHERE id = ?').get(coverAssetId);
          db.prepare('DELETE FROM assets WHERE id = ?').run(coverAssetId);
          if (orphan?.relative_path) {
            await unlinkManagedFile(root, String(orphan.relative_path)).catch(() => undefined);
          }
        }
        throw error;
      }
    },

    async get(workId: string, episodeId: string): Promise<EpisodeStudioDetail | null> {
      const validWorkId = idSchema.parse(workId);
      const validEpisodeId = idSchema.parse(episodeId);
      return readEpisodeDetailInternal(db, validWorkId, validEpisodeId);
    },

    async extractCast(rawInput: ExtractCastInput): Promise<ExtractCastResult> {
      const parsed = extractCastSchema.safeParse(rawInput);
      if (!parsed.success) {
        return { ok: false, code: 'INVALID_OUTPUT', message: parsed.error.issues[0]?.message || '原稿内容无效。' };
      }
      const input = parsed.data;

      let config: ChatConnection;
      try {
        config = await settings.chatConnection(input.providerId);
      } catch (error) {
        const msg =
          error instanceof SettingsError
            ? error.message
            : '尚未配置聊天模型，请先在设置中配置模型，或直接手动添加角色 / 跳过本步。';
        return { ok: false, code: 'CONFIG', message: msg };
      }
      if (!config.configured) {
        return {
          ok: false,
          code: 'CONFIG',
          message: '尚未配置聊天模型密钥，请前往设置配置，或直接手动添加角色 / 跳过本步。',
        };
      }

      const existingCharacters = input.workId
        ? db
            .prepare('SELECT id, name, role_type, story_profile FROM characters WHERE work_id = ?')
            .all(input.workId)
            .map((row) => ({
              id: String(row.id),
              name: String(row.name),
              roleType: String(row.role_type),
              storyProfile: String(row.story_profile ?? ''),
            }))
        : [];
      const existingNames = new Set(existingCharacters.map((c) => c.name));

      const controller = new AbortController();
      activeCast.set(input.operationId, controller);

      try {
        const payload = JSON.stringify({
          workTitle: input.workTitle,
          mode: input.mode,
          existingCharacters,
          excerpt: input.excerpt,
        });
        const outcome = await runWorkerJsonCall(
          options.launchWorker,
          config,
          'cast',
          payload,
          controller.signal,
          90_000
        );
        if (!outcome.ok) {
          const code = outcome.code === 'BUDGET' || outcome.code === 'PROCESS_EXIT' ? 'NETWORK' : outcome.code;
          return { ok: false, code, message: reasonMessage(outcome.code) };
        }

        const rawJson = extractJsonPayload(outcome.text);
        const validated = castOutputSchema.safeParse(rawJson);
        if (!validated.success) {
          return { ok: false, code: 'INVALID_OUTPUT', message: '角色识别结果格式异常，请重试或手动添加角色。' };
        }

        const seen = new Set<string>();
        const candidates: ExtractCastCandidate[] = [];
        for (const item of validated.data.candidates) {
          const name = item.name.trim();
          if (!name || name === RESERVED_NARRATOR_NAME || existingNames.has(name) || seen.has(name)) continue;
          seen.add(name);
          candidates.push({
            name,
            roleType: item.roleType,
            storyProfile: item.storyProfile.trim(),
            aliases: item.aliases.filter((a) => a !== RESERVED_NARRATOR_NAME && a !== name),
            gender: item.gender ?? null,
            ageBand: item.ageBand ?? null,
            evidence: item.evidence.trim(),
          });
        }

        const usage: AgentUsage = {
          knownTokens: outcome.receipt.total ?? 0,
          missing: outcome.receipt.total === null ? 1 : 0,
          calls: 1,
          tools: 0,
        };

        return {
          ok: true,
          narratorStyle: validated.data.narratorStyle.trim(),
          candidates,
          usage,
        };
      } catch {
        return { ok: false, code: 'INVALID_OUTPUT', message: '角色识别解析失败，请重试或手动添加角色。' };
      } finally {
        activeCast.delete(input.operationId);
      }
    },

    async prepare(
      rawInput: PrepareEpisodeInput,
      report: (progress: EpisodePrepareProgress) => void
    ): Promise<PrepareEpisodeResult> {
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
      if (activePrepare.has(key)) {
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
        .prepare('SELECT id, title, author, synopsis, default_mode, outline_md, book_rev FROM works WHERE id = ?')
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

      // 已有发布剧本且无强制重做时直接恢复，绝不重复调用改编模型（验收 D1）
      if (epRow.script_rev !== null) {
        return {
          state: 'succeeded',
          scriptRev: Number(epRow.script_rev),
          usage: emptyUsage(),
        };
      }

      // 检查模型配置：未配置时绝不改动或丢失原稿，直接返回 CONFIG 引导用户配置后继续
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

      const sourceRev = Number(sourceRow.rev);
      const manuscriptId = String(sourceRow.manuscript_id);
      const sourceStart = Number(sourceRow.start_offset);
      const sourceEnd = Number(sourceRow.end_offset);
      const episodeBody = String(sourceRow.body).slice(sourceStart, sourceEnd);
      const mode = String(epRow.mode ?? workRow.default_mode) as WorkDefaultMode;
      const chunks: ManuscriptChunk[] = splitManuscriptChunks(episodeBody, options.maxChunkChars).map((chunk) => ({
        ...chunk,
        startOffset: sourceStart + chunk.startOffset,
        endOffset: sourceStart + chunk.endOffset,
      }));
      const totalChunks = chunks.length;

      const baseObj = {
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

      // 创建或恢复 ai_runs 记录与已完成断点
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
              attempt = expectedAttempt + 1;
              stepNo = Number(
                db.prepare('SELECT coalesce(max(step_no), 0) AS n FROM ai_steps WHERE run_id = ?').get(operationId)?.n ?? 0
              );

              // 还原已验收的分块断点
              const draftRow = db
                .prepare('SELECT pending_json FROM episode_drafts WHERE work_id = ? AND episode_id = ?')
                .get(workId, episodeId);
              if (draftRow?.pending_json) {
                const payload = JSON.parse(String(draftRow.pending_json)) as Partial<DraftPendingPayload>;
                if (payload.runId === operationId && payload.sourceRev === sourceRev && payload.chunks) {
                  for (const [ck, data] of Object.entries(payload.chunks)) {
                    checkpointChunks.set(ck, data);
                  }
                }
              }
              return;
            }
            throw new WorkError('当前操作编号已结束，请重新发起准备。');
          }

          // 若存在旧的 paused 准备任务，先将其取消释放唯一索引 ai_prepare_owner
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
      activePrepare.set(key, { workId, episodeId, operationId, controller });

      const emit = (
        phase: EpisodePrepareProgress['phase'],
        stepIndex: number,
        status: EpisodePrepareProgress['status'],
        message?: string
      ) => {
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
        // 读取既有角色、别名与本地可用素材目录（仅用于匹配真实素材，不传任何密钥或路径）
        const existingCharacters = db
          .prepare('SELECT id, name, role_type, story_profile, voice_id FROM characters WHERE work_id = ?')
          .all(workId)
          .map((row) => ({
            id: String(row.id),
            name: String(row.name),
            roleType: String(row.role_type),
            storyProfile: String(row.story_profile ?? ''),
            voiceId: row.voice_id === null ? null : String(row.voice_id),
          }));
        const aliasesByChar = new Map<string, string[]>();
        for (const row of db.prepare('SELECT character_id, alias FROM character_aliases WHERE work_id = ?').all(workId)) {
          const cid = String(row.character_id);
          const list = aliasesByChar.get(cid) ?? [];
          list.push(String(row.alias));
          aliasesByChar.set(cid, list);
        }

        const localLibrary = db
          .prepare(
            `SELECT id, kind, name, group_name, scene_hint, object_name, action_name, asset_id
             FROM library_items
             WHERE removed_at IS NULL AND asset_id IS NOT NULL
             ORDER BY added_at DESC, sort_order ASC LIMIT 80`
          )
          .all()
          .map((row) => ({
            id: String(row.id),
            kind: String(row.kind) as 'sfx' | 'bgm',
            name: String(row.name),
            group: String(row.group_name),
            hint: String(row.scene_hint ?? row.action_name ?? ''),
            assetId: String(row.asset_id),
          }));

        // Step 0: 规划本集表演剧本（按分块执行并落断点，支持失败后仅补未完成块）
        emit('plan', 0, 'running');

        for (const chunk of chunks) {
          if (controller.signal.aborted) {
            return pauseOrFail('paused', 'STOP');
          }
          if (checkpointChunks.has(chunk.key)) {
            continue;
          }

          // 读取上一分块末尾最多 4 句作为跨段衔接上下文
          const prevChunk = chunk.index > 0 ? checkpointChunks.get(`chunk-${chunk.index - 1}`) : undefined;
          const previousTail = prevChunk
            ? prevChunk.parsed.lines.slice(-4).map((l) => ({
                speaker: l.speakerType === 'narrator' ? '旁白' : (l.speakerName ?? l.unresolvedName ?? '未知'),
                body: l.body,
                direction: l.direction,
              }))
            : [];

          const currentStepNo = ++stepNo;
          const stepStart = Date.now();
          db.prepare(
            `INSERT INTO ai_steps(run_id, step_no, attempt, phase, chunk_key, kind, provider, model, started_at)
             VALUES (?, ?, ?, 'plan', ?, 'model', ?, ?, ?)`
          ).run(operationId, currentStepNo, attempt, chunk.key, config.provider, config.model, stepStart);

          const modelContext = JSON.stringify({
            workTitle: String(workRow.title),
            workSynopsis: String(workRow.synopsis ?? '').slice(0, 1000),
            storyOutline: workRow.outline_md ? String(workRow.outline_md).slice(0, 2500) : null,
            needOpeningOutline: Number(workRow.book_rev) === 0 && chunk.index === 0,
            episodeNumber: Number(epRow.number),
            episodeTitle: String(epRow.title),
            mode,
            chunkIndex: chunk.index,
            totalChunks,
            cast: existingCharacters.map((c) => ({
              id: c.id,
              name: c.name,
              roleType: c.roleType,
              storyProfile: c.storyProfile,
              aliases: aliasesByChar.get(c.id) ?? [],
            })),
            localSoundLibrary: localLibrary.map((item) => ({
              id: item.id,
              kind: item.kind,
              name: item.name,
              group: item.group,
              hint: item.hint,
            })),
            previousTail,
            manuscriptChunk: chunk.text,
          });

          const outcome = await runWorkerJsonCall(
            options.launchWorker,
            config,
            'prepare',
            modelContext,
            controller.signal,
            180_000
          );

          const stepEnd = Date.now();
          if (!outcome.ok) {
            db.prepare(
              `UPDATE ai_steps
               SET state = ?, finished_at = max(started_at, ?), request_id = ?, input_tokens = ?, output_tokens = ?, total_tokens = ?, error_code = ?
               WHERE run_id = ? AND step_no = ? AND attempt = ? AND state = 'running'`
            ).run(
              outcome.code === 'STOP' ? 'cancelled' : outcome.code === 'PROCESS_EXIT' ? 'interrupted' : 'failed',
              stepEnd,
              outcome.receipt?.requestId ?? null,
              outcome.receipt?.input ?? null,
              outcome.receipt?.output ?? null,
              outcome.receipt?.total ?? null,
              outcome.code,
              operationId,
              currentStepNo,
              attempt
            );
            const recoverable = ['STOP', 'TIMEOUT', 'NETWORK', 'LIMIT', 'PROCESS_EXIT', 'INVALID_OUTPUT'].includes(
              outcome.code
            );
            return pauseOrFail(recoverable ? 'paused' : 'failed', outcome.code);
          }

          // 解析、结构校验、原稿锚定与完整性验收
          let parsedChunk: PrepareChunkOutput;
          try {
            const json = extractJsonPayload(outcome.text);
            const validated = prepareChunkOutputSchema.safeParse(json);
            if (!validated.success) {
              throw new Error('SCHEMA');
            }
            parsedChunk = validated.data;
          } catch {
            db.prepare(
              `UPDATE ai_steps
               SET state = 'failed', finished_at = max(started_at, ?), request_id = ?, input_tokens = ?, output_tokens = ?, total_tokens = ?, error_code = 'INVALID_OUTPUT'
               WHERE run_id = ? AND step_no = ? AND attempt = ? AND state = 'running'`
            ).run(
              stepEnd,
              outcome.receipt.requestId,
              outcome.receipt.input,
              outcome.receipt.output,
              outcome.receipt.total,
              operationId,
              currentStepNo,
              attempt
            );
            return pauseOrFail('paused', 'INVALID_OUTPUT');
          }

          const anchors = anchorChunkLinesToManuscript(chunk, parsedChunk.lines);
          const quality = verifyChunkQualityAndCoverage(chunk, mode, parsedChunk, anchors);
          if (!quality.ok) {
            db.prepare(
              `UPDATE ai_steps
               SET state = 'failed', finished_at = max(started_at, ?), request_id = ?, input_tokens = ?, output_tokens = ?, total_tokens = ?, error_code = ?
               WHERE run_id = ? AND step_no = ? AND attempt = ? AND state = 'running'`
            ).run(
              stepEnd,
              outcome.receipt.requestId,
              outcome.receipt.input,
              outcome.receipt.output,
              outcome.receipt.total,
              quality.reasonCode,
              operationId,
              currentStepNo,
              attempt
            );
            return pauseOrFail('paused', quality.reasonCode, quality.message);
          }

          // 通过验收：在同一短事务内结束 model 步骤、写入 episode_drafts 并追加 checkpoint 步骤
          const chunkEntry: ChunkCheckpointData = {
            chunkKey: chunk.key,
            chunkIndex: chunk.index,
            parsed: parsedChunk,
            anchors,
          };
          checkpointChunks.set(chunk.key, chunkEntry);

          const draftPayload: DraftPendingPayload = {
            schemaVersion: 1,
            runId: operationId,
            sourceRev,
            mode,
            totalChunks,
            chunks: Object.fromEntries(checkpointChunks.entries()),
          };

          const checkpointStepNo = ++stepNo;
          transaction(db, () => {
            db.prepare(
              `UPDATE ai_steps
               SET state = 'succeeded', finished_at = max(started_at, ?), request_id = ?, input_tokens = ?, output_tokens = ?, total_tokens = ?
               WHERE run_id = ? AND step_no = ? AND attempt = ? AND state = 'running'`
            ).run(
              stepEnd,
              outcome.receipt.requestId,
              outcome.receipt.input,
              outcome.receipt.output,
              outcome.receipt.total,
              operationId,
              currentStepNo,
              attempt
            );

            db.prepare(
              `INSERT INTO episode_drafts(work_id, episode_id, base_rev, body, pending_json, updated_at)
               VALUES (?, ?, NULL, ?, ?, ?)
               ON CONFLICT(work_id, episode_id) DO UPDATE SET pending_json = excluded.pending_json, updated_at = excluded.updated_at`
            ).run(workId, episodeId, episodeBody, JSON.stringify(draftPayload), stepEnd);

            db.prepare(
              `INSERT INTO ai_steps(run_id, step_no, attempt, phase, chunk_key, kind, state, checkpoint_json, started_at, finished_at)
               VALUES (?, ?, ?, 'plan', ?, 'checkpoint', 'succeeded', ?, ?, ?)`
            ).run(
              operationId,
              checkpointStepNo,
              attempt,
              chunk.key,
              JSON.stringify({ schemaVersion: 1, chunkIndex: chunk.index, lines: parsedChunk.lines.length }),
              stepEnd,
              stepEnd
            );
          });

          emit('plan', 0, 'running');
        }

        if (controller.signal.aborted) {
          return pauseOrFail('paused', 'STOP');
        }

        // Step 1: 核对旁白与台词归属（合并全部分块并跨分块对齐角色 ID）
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
          // 明确确认的新出场人物：在发布事务内登记到本剧角色表（voice_id=NULL，不自动绑定音色）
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
                : [{ ordinal: 1, relation: anchor.relation === 'inferred' ? 'inferred' : 'added', manuscriptId: null, startOffset: null, endOffset: null }],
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

        // Step 2: 检查出场角色的音色（仅检查本集实际发声角色，不触碰未出场人物）
        emit('voices', 2, 'running');
        const speakingCharIds = new Set(
          mergedLines.map((line) => line.characterId).filter((id): id is string => Boolean(id))
        );
        // 查询当前有效音色映射以确认核对步骤真实执行
        if (speakingCharIds.size > 0) {
          db.prepare(
            `SELECT c.id, c.voice_id, v.archived_at
             FROM characters c LEFT JOIN voices v ON v.id = c.voice_id
             WHERE c.work_id = ?`
          ).all(workId);
        }

        // Step 3: 整理情绪、停顿与接话（解析 soundCues 的 waitBeforeLine 边界并构建连续 segments）
        emit('direction', 3, 'running');

        const linePosById = new Map(mergedLines.map((line) => [line.id, line.position]));
        const libraryById = new Map(localLibrary.map((item) => [item.id, item]));
        const libraryByName = new Map(localLibrary.map((item) => [`${item.kind}:${item.name}`, item]));
        const forcedBreaks = new Set<string>();

        const normalizedCues: Array<{
          id: string;
          kind: 'sfx' | 'ambience' | 'bgm';
          label: string;
          assetId: string | null;
          startLineId: string;
          endLineId: string | null;
          anchorKind: 'start' | 'middle' | 'end';
          anchorRatio: number | null;
          offsetMs: number;
          waitBeforeLineId: string | null;
          playMode: 'once' | 'loop';
          decision: 'pending' | 'matched' | 'skipped';
          gainDb: number;
          fadeInMs: number;
          fadeOutMs: number;
        }> = [];

        // Step 4: 整理音效与配乐（按严格精确匹配关联本地已有素材，未匹配明确标为 pending 待匹配）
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

          // 严格本地素材匹配：只接受真实存在的 libraryItemId 或同类型完全同名素材，绝不乱配
          const libKind = cue.kind === 'bgm' ? 'bgm' : 'sfx';
          const matchedLib =
            (cue.libraryItemId ? libraryById.get(cue.libraryItemId) : undefined) ??
            libraryByName.get(`${libKind}:${cue.label.trim()}`);
          const validAssetId =
            matchedLib && matchedLib.kind === libKind ? matchedLib.assetId : null;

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

        // 解析 line_listeners 与 line_triggers
        const allCharNameToId = new Map<string, string>([
          ...existingCharacters.map((c) => [c.name, c.id] as const),
          ...[...pendingNewChars.values()].map((c) => [c.name, c.id] as const),
        ]);

        const finalLines = mergedLines.map((line) => {
          const chunkPrefix = line.localKey.split(':')[0];
          const listenerIds = [
            ...new Set(
              line.rawListeners
                .map((name) => allCharNameToId.get(name.trim()))
                .filter((id): id is string => Boolean(id))
            ),
          ];
          const triggers: Array<{
            ordinal: number;
            kind: 'line' | 'cue' | 'event';
            targetLineId: string | null;
            targetCueId: string | null;
            context: string | null;
          }> = [];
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
          schemaVersion: 1,
          intro:
            intros.join(' ') ||
            `本集共 ${mergedScenes.length} 场、${finalLines.length} 句台词，按表演关系组织为 ${normalizedSegments.length} 个连录段。`,
          sceneNotes,
        };

        // 原子发布新剧本版本，并在故事档案为空时补齐首版开篇档案（已有确认档案绝不覆盖！）
        const publishedScriptRev = transaction(db, () => {
          const runCheck = db
            .prepare("SELECT 1 FROM ai_runs WHERE id = ? AND attempt = ? AND state = 'running'")
            .get(operationId, attempt);
          if (!runCheck) throw new WorkError('STALE');

          const now = Date.now();
          let activeBookRev = Number(
            db.prepare('SELECT book_rev FROM works WHERE id = ?').get(workId)?.book_rev ?? 0
          );

          if (activeBookRev === 0 && openingOutline) {
            const bookEvidence = JSON.stringify({
              schemaVersion: 1,
              sources: [{ kind: 'manuscript', manuscriptId, episodeId }],
            });
            const updatedBook = db
              .prepare(
                `UPDATE works
                 SET outline_md = ?, book_rev = 1, book_evidence_json = ?, book_saved_at = ?, updated_at = ?
                 WHERE id = ? AND book_rev = 0`
              )
              .run(openingOutline, bookEvidence, now, now, workId);
            if (updatedBook.changes === 1) {
              activeBookRev = 1;
            }
          }

          // 登记本集确认出场的新人物（voice_id=NULL，严禁自动选声）
          const insertChar = db.prepare(
            `INSERT OR IGNORE INTO characters(work_id, id, name, role_type)
             VALUES (?, ?, ?, 'unspecified')`
          );
          for (const created of pendingNewChars.values()) {
            insertChar.run(workId, created.id, created.name);
          }

          const nextRev = insertPublishedScriptInTx(db, {
            workId,
            episodeId,
            sourceRev,
            bookRev: activeBookRev,
            mode,
            context: directorContext,
            scenes: mergedScenes,
            lines: finalLines,
            segments: normalizedSegments,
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
        emit('sound', 4, 'succeeded');
        return { state: 'succeeded', scriptRev: publishedScriptRev, usage };
      } catch (error) {
        if (error instanceof WorkError && error.message === 'STALE') {
          return pauseOrFail('stale', 'STALE');
        }
        return pauseOrFail('paused', 'STORAGE', error instanceof Error ? error.message : undefined);
      } finally {
        activePrepare.delete(key);
      }
    },

    async updateLine(rawInput: UpdateEpisodeLineInput): Promise<EpisodeStudioDetail> {
      const parsed = updateLineSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new WorkError(parsed.error.issues[0]?.message || '修改台词参数无效。');
      }
      const input = parsed.data;

      if (input.newCharacterName === RESERVED_NARRATOR_NAME) {
        throw new WorkError('「旁白」是全剧自带的角色，请直接选择本剧旁白。');
      }

      const current = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
      if (!current || current.episode.scriptRev === null || current.episode.sourceRev === null) {
        throw new WorkError('当前单集尚未准备好剧本，无法修改台词。');
      }
      if (current.episode.scriptRev !== input.baseScriptRev) {
        throw new WorkError('剧本版本已更新，请刷新后重试。');
      }
      const targetLine = current.lines.find((line) => line.id === input.lineId);
      if (!targetLine) {
        throw new WorkError('未找到要修改的台词。');
      }

      transaction(db, () => {
        let nextCharacterId = targetLine.characterId;
        let nextPublicName = targetLine.publicName;
        let nextUnresolvedName = targetLine.unresolvedName;

        if (input.newCharacterName) {
          const existing = db
            .prepare('SELECT id, name FROM characters WHERE work_id = ? AND name = ?')
            .get(input.workId, input.newCharacterName);
          if (existing) {
            nextCharacterId = String(existing.id);
            nextPublicName = String(existing.name);
          } else {
            const newId = randomUUID();
            db.prepare(
              `INSERT INTO characters(work_id, id, name, role_type)
               VALUES (?, ?, ?, 'unspecified')`
            ).run(input.workId, newId, input.newCharacterName);
            nextCharacterId = newId;
            nextPublicName = input.newCharacterName;
          }
          nextUnresolvedName = null;
        } else if (input.characterId !== undefined) {
          const existing = db
            .prepare('SELECT id, name FROM characters WHERE work_id = ? AND id = ?')
            .get(input.workId, input.characterId);
          if (!existing) throw new WorkError('未找到目标角色，可能已被删除。');
          nextCharacterId = String(existing.id);
          nextPublicName = String(existing.name);
          nextUnresolvedName = null;
        }

        const nextDirection = input.direction !== undefined ? input.direction.trim() : targetLine.direction;
        const nextManualFields =
          input.direction !== undefined
            ? [...new Set([...targetLine.manualFields, 'direction'])]
            : targetLine.manualFields;

        const updatedLines = current.lines.map((line) =>
          line.id === input.lineId
            ? {
                ...line,
                characterId: nextCharacterId,
                publicName: nextPublicName,
                unresolvedName: nextUnresolvedName,
                direction: nextDirection,
                manualFields: nextManualFields,
              }
            : line
        );

        const bookRev = Number(
          db.prepare('SELECT book_rev FROM works WHERE id = ?').get(input.workId)?.book_rev ?? 0
        );

        insertPublishedScriptInTx(db, {
          workId: input.workId,
          episodeId: input.episodeId,
          sourceRev: current.episode.sourceRev!,
          bookRev,
          mode: current.episode.mode,
          context: current.context ?? { schemaVersion: 1, intro: '', sceneNotes: {} },
          scenes: current.scenes,
          lines: updatedLines,
          segments: current.segments,
          soundCues: current.soundCues,
        });
      });

      const refreshed = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
      if (!refreshed) throw new WorkError('单集已不存在。');
      return refreshed;
    },

    async batchAssignSpeaker(rawInput: BatchAssignSpeakerInput): Promise<EpisodeStudioDetail> {
      const parsed = batchAssignSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new WorkError(parsed.error.issues[0]?.message || '批量归属参数无效。');
      }
      const input = parsed.data;
      const current = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
      if (!current || current.episode.scriptRev === null || current.episode.sourceRev === null) {
        throw new WorkError('当前单集尚未准备好剧本。');
      }
      if (current.episode.scriptRev !== input.baseScriptRev) {
        throw new WorkError('剧本版本已更新，请刷新后重试。');
      }

      const idSet = new Set(input.lineIds);
      transaction(db, () => {
        const charRow = db
          .prepare('SELECT id, name FROM characters WHERE work_id = ? AND id = ?')
          .get(input.workId, input.characterId);
        if (!charRow) throw new WorkError('未找到目标角色。');
        const charName = String(charRow.name);

        const updatedLines = current.lines.map((line) =>
          idSet.has(line.id) && line.characterId === null
            ? {
                ...line,
                characterId: input.characterId,
                publicName: line.publicName || charName,
                unresolvedName: null,
              }
            : line
        );

        const bookRev = Number(
          db.prepare('SELECT book_rev FROM works WHERE id = ?').get(input.workId)?.book_rev ?? 0
        );

        insertPublishedScriptInTx(db, {
          workId: input.workId,
          episodeId: input.episodeId,
          sourceRev: current.episode.sourceRev!,
          bookRev,
          mode: current.episode.mode,
          context: current.context ?? { schemaVersion: 1, intro: '', sceneNotes: {} },
          scenes: current.scenes,
          lines: updatedLines,
          segments: current.segments,
          soundCues: current.soundCues,
        });
      });

      const refreshed = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
      if (!refreshed) throw new WorkError('单集已不存在。');
      return refreshed;
    },

    async precheckGenerate(workId: string, episodeId: string): Promise<PrecheckGenerateResult> {
      const validWorkId = idSchema.parse(workId);
      const validEpisodeId = idSchema.parse(episodeId);
      const detail = await readEpisodeDetailInternal(db, validWorkId, validEpisodeId);
      if (!detail || detail.episode.scriptRev === null || detail.lines.length === 0) {
        return {
          ok: false,
          voiceRequests: 0,
          firstIssueLineId: null,
          issues: [],
        };
      }

      const currentWorkspace = db.prepare('SELECT workspace_id FROM preferences WHERE id = 1').get()?.workspace_id;
      const voiceRows = db
        .prepare('SELECT id, kind, workspace_id, archived_at FROM voices')
        .all()
        .map((row) => ({
          id: String(row.id),
          kind: String(row.kind),
          workspaceId: row.workspace_id === null ? null : String(row.workspace_id),
          archivedAt: row.archived_at === null ? null : Number(row.archived_at),
        }));
      const voiceById = new Map(voiceRows.map((v) => [v.id, v]));
      const charById = new Map(detail.work.characters.map((c) => [c.id, c]));

      const issues: EpisodeIssueItem[] = [];
      for (let i = 0; i < detail.lines.length; i++) {
        const line = detail.lines[i];
        if (!line.characterId || !charById.has(line.characterId)) {
          issues.push({
            kind: 'speaker',
            lineId: line.id,
            lineIndex: i,
            characterId: null,
            message: `第 ${i + 1} 句说话人待确认`,
          });
        } else {
          const char = charById.get(line.characterId)!;
          if (!char.voiceId) {
            issues.push({
              kind: 'unbound',
              lineId: line.id,
              lineIndex: i,
              characterId: char.id,
              message: `角色「${char.name}」未选音色`,
            });
          } else {
            const voice = voiceById.get(char.voiceId);
            const workspaceMismatch =
              Boolean(voice?.workspaceId) && Boolean(currentWorkspace) && voice?.workspaceId !== String(currentWorkspace);
            if (!voice || voice.archivedAt !== null || workspaceMismatch) {
              issues.push({
                kind: 'unavailable',
                lineId: line.id,
                lineIndex: i,
                characterId: char.id,
                message: `角色「${char.name}」的音色不可用`,
              });
            }
          }
        }

        if (!line.direction?.trim()) {
          issues.push({
            kind: 'delivery',
            lineId: line.id,
            lineIndex: i,
            characterId: line.characterId,
            message: `第 ${i + 1} 句缺少演播指导`,
          });
        }
      }

      return {
        ok: issues.length === 0,
        voiceRequests: 0,
        firstIssueLineId: issues[0]?.lineId ?? null,
        issues,
      };
    },
  };
};
