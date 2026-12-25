import { taskStatus } from '@/core/task-status';
import { cleanManuscript } from '@foleystage/shared';
import { createLinePreview } from './prepare-preview';
import { fitSegments, planBoundaries } from './segment-limits';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type {
  AgentUsage,
  BatchAssignSpeakerInput,
  CancelProduceQuoteInput,
  CancelTrialQuoteInput,
  ConfirmEpisodeProduceInput,
  ConfirmEpisodeProduceResult,
  ConfirmSegmentTrialInput,
  ConfirmSegmentTrialResult,
  CreateSingleEpisodeInput,
  CreateSingleEpisodeResult,
  DirectorAcceptInput,
  DirectorAcceptResult,
  DirectorDiscussInput,
  DirectorDiscussProgress,
  DirectorDiscussResult,
  DirectorLineChange,
  DirectorProposal,
  DirectorStopInput,
  DirectorUndoInput,
  DraftCastCharacter,
  EpisodeDirectorContext,
  EpisodeDirectorMessage,
  EpisodeIssueItem,
  EpisodeLine,
  EpisodePrepareProgress,
  EpisodePrepareRunSummary,
  EpisodeProduceProgress,
  EpisodeScene,
  EpisodeScriptMutationResult,
  EpisodeSegment,
  EpisodeSoundCue,
  EpisodeStudioDetail,
  ExportMixInput,
  ExportMixResult,
  ExtractCastCandidate,
  ExtractCastInput,
  ExtractCastResult,
  PlanEpisodeProduceInput,
  PlanEpisodeProduceResult,
  PlanSegmentTrialInput,
  PlanSegmentTrialResult,
  PrecheckGenerateResult,
  PrepareEpisodeInput,
  PrepareEpisodeResult,
  ReadMixAudioInput,
  ReadSegmentAudioInput,
  RemoveSoundCueInput,
  SaveSoundCueInput,
  SkipPendingCuesInput,
  StopPrepareInput,
  ToggleSegmentBreakInput,
  UpdateEpisodeLineInput,
  UpdateSegmentSoundInput,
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
  getWorkDetail,
  rootOf,
} from '@/core/works';
import { SpeechError, storeCover, unlinkManagedFile } from '@/speech/files';
import type {
  AgentTask,
  ChatConnection,
  ChunkCheckpointData,
  DraftPendingPayload,
  EpisodesMainService,
  EpisodesServiceOptions,
  ManuscriptChunk,
  PrepareChunkOutput,
  Receipt,
  WorkerLike,
} from '@/types';
import { applyDraftCastInTx, syncWorkBookMdCopy } from './book-archive';
import {
  anchorChunkLinesToManuscript,
  buildContiguousSegments,
  castOutputSchema,
  detectManuscriptKind,
  directorOutputSchema,
  directorSoundSchema,
  extractJsonPayload,
  formatLocalDateKey,
  isWeakDirection,
  prepareChunkOutputSchema,scriptIndex,expandIndexedLines,
  splitManuscriptChunks,
  suggestEpisodeTitleFromBody,
  verifyChunkQualityAndCoverage,
} from './episode-prepare-helpers';
import { exportEpisodeMix, readEpisodeExportsList } from './episode-export';
import {
  createEpisodeProductionService,
  readEpisodeMixesList,
  readSegmentRecordingsMap,
} from './episode-production';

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
  voiceAdvice: z.strictObject({prompt:z.string().max(500),preview:z.string().max(200),usedOutline:z.boolean()}).optional(),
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
        outlineMd: z.string().trim().max(200_000).optional(),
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

const extractCastSchema = z
  .strictObject({
    operationId: idSchema,
    workId: idSchema.optional(),
    workTitle: z.string().trim().max(120).default('未命名作品'),
    mode: modeSchema,
    excerpt: z.string().optional(),
    excerpts: z.array(z.string()).max(10).optional(),
    outlineMd: z.string().trim().max(10_000).optional(),
    providerId: idSchema.optional(),
    model: idSchema.optional(),
    effort: z.enum(['off', 'on', 'low', 'medium', 'high', 'xhigh', 'max']).nullish(),
  })
  .transform((data) => {
    const rawList =
      data.excerpts && data.excerpts.length > 0
        ? data.excerpts
        : data.excerpt
          ? [data.excerpt]
          : [];
    // 严格遵守 S7.9 采样红线：最多只采样勾选的前 3 集，每集最多开头 4,000 字
    const sampledExcerpts = rawList
      .map((item) => item.slice(0, 4000))
      .filter((item) => item.trim().length > 0)
      .slice(0, 3);
    return { ...data, sampledExcerpts };
  })
  .refine((data) => data.sampledExcerpts.length > 0, '请先提供原稿正文。');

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

const directorAcceptSchema = z.strictObject({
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
  soundChanges: z.array(directorSoundSchema).max(500).default([]),
}).refine(value => value.changes.length + value.soundChanges.length > 0, '提案中没有可采纳的修改。');

const directorUndoSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  currentScriptRev: z.number().int().positive(),
  targetScriptRev: z.number().int().positive(),
});

const saveSoundCueSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  baseScriptRev: z.number().int().positive(),
  cueId: idSchema.optional(),
  kind: z.enum(['sfx', 'bgm']),
  libraryItemId: idSchema,
  startLineId: idSchema,
  endLineId: idSchema.nullish(),
  anchorKind: z.enum(['start', 'middle', 'end']),
  waitBeforeNextLine: z.boolean().optional().default(false),
  playMode: z.enum(['once', 'loop']).optional(),
  gainDb: z.number().min(-40).max(12),
  fadeInMs: z.number().int().min(0).max(10000),
  fadeOutMs: z.number().int().min(0).max(10000),
});

const removeSoundCueSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  baseScriptRev: z.number().int().positive(),
  cueId: idSchema,
});

const toggleSegmentBreakSchema = z.strictObject({
  fitLimits: z.boolean().optional(),
  workId: idSchema,
  episodeId: idSchema,
  baseScriptRev: z.number().int().positive(),
  lineId: idSchema,
});

const updateSegmentSoundSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  baseScriptRev: z.number().int().positive(),
  segmentId: idSchema,
  sceneSound: z.string().trim().max(500).nullable(),
});

const skipPendingCuesSchema = z.strictObject({
  generateCueIds: z.array(idSchema).min(1).optional(),
  workId: idSchema,
  episodeId: idSchema,
  baseScriptRev: z.number().int().positive(),
});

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
      return '已缩短分段，模型仍未完整返回。已保留进度，请降低思考强度或更换模型后继续。';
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

const runWorkerJsonCall = async (
  launch: () => WorkerLike,
  connection: ChatConnection,
  kind: 'cast' | 'prepare' | 'director' | 'cleanup',
  context: string,
  signal: AbortSignal,
  timeoutMs: number,
  onStage?: (phase: 'thinking' | 'streaming',delta?:string) => void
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
    let notifiedStreaming = false;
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
      if (event.type === 'thinking') {
        onStage?.('thinking');
      } else if (event.type === 'delta' && (kind==='prepare' || !notifiedStreaming)) {
        notifiedStreaming = true;
        onStage?.('streaming',event.text);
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

// 仅在用户启动模型任务后复核候选行。模型只能选择行号，不能重写原文。
const reviewNoise = async (texts: string[], launch: () => WorkerLike, config: ChatConnection, signal: AbortSignal,
  onStart?: () => void, onDone?: (receipt: Receipt | null, error?: string) => void) => {
  const candidates = [...new Set(texts.flatMap(text => cleanManuscript(text).candidates))].slice(0, 40);
  if (!candidates.length || signal.aborted) return [];
  onStart?.();
  let receipt: Receipt | null = null;
  let error: string | undefined;
  try {
    const reply = await runWorkerJsonCall(launch, config, 'cleanup',
      JSON.stringify({candidates: candidates.map((text, index) => ({ index, text }))}), signal, 30_000);
    receipt = reply.receipt;
    if (!reply.ok) {
      error = reply.code;
      return [];
    }
    const result = z.object({ remove: z.array(z.number().int().min(0).max(candidates.length - 1)).max(candidates.length) })
      .parse(extractJsonPayload(reply.text));
    return [...new Set(result.remove.map(i => candidates[i]))];
  } catch {
    error = 'INVALID_OUTPUT';
    return [];
  } finally {
    onDone?.(receipt, error);
  }
};

const readScriptSnapshotByRev = (
  db: DatabaseSync,
  workId: string,
  episodeId: string,
  scriptRev: number
): {
  sourceRev: number;
  bookRev: number;
  mode: WorkDefaultMode;
  context: EpisodeDirectorContext;
  scenes: EpisodeScene[];
  lines: EpisodeLine[];
  segments: EpisodeSegment[];
  soundCues: EpisodeSoundCue[];
} | null => {
  const scriptRow = db
    .prepare(
      'SELECT source_rev, book_rev, mode, context_json FROM scripts WHERE work_id = ? AND episode_id = ? AND rev = ? AND published_at IS NOT NULL'
    )
    .get(workId, episodeId, scriptRev);
  if (!scriptRow) return null;

  let context: EpisodeDirectorContext = { schemaVersion: 1, intro: '', sceneNotes: {} };
  if (scriptRow.context_json) {
    try {
      const parsedCtx = JSON.parse(String(scriptRow.context_json));
      context = {
        schemaVersion: 1,
        intro: typeof parsedCtx.intro === 'string' ? parsedCtx.intro : '',
        sceneNotes: parsedCtx.sceneNotes && typeof parsedCtx.sceneNotes === 'object' ? parsedCtx.sceneNotes : {},
      };
    } catch {
      context = { schemaVersion: 1, intro: '', sceneNotes: {} };
    }
  }

  const scenes: EpisodeScene[] = db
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

  const lines: EpisodeLine[] = db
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
  const recordingsBySeg = readSegmentRecordingsMap(db, workId, episodeId, scriptRev);
  const segments: EpisodeSegment[] = db
    .prepare(
      `SELECT id, first_line, last_line, reason, carry_in, scene_sound, locked_before, estimated_ms
       FROM segments WHERE work_id = ? AND episode_id = ? AND script_rev = ? ORDER BY rowid ASC`
    )
    .all(workId, episodeId, scriptRev)
    .map((row) => {
      const segId = String(row.id);
      const firstLineId = String(row.first_line);
      const lastLineId = String(row.last_line);
      const firstPosition = posById.get(firstLineId) ?? 1;
      const lastPosition = posById.get(lastLineId) ?? firstPosition;
      const lineIds = lines
        .filter((line) => line.position >= firstPosition && line.position <= lastPosition)
        .map((line) => line.id);
      return {
        id: segId,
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
        recording: recordingsBySeg.get(segId) ?? null,
      };
    })
    .sort((a, b) => a.firstPosition - b.firstPosition);

  const soundCues: EpisodeSoundCue[] = db
    .prepare(
      `SELECT c.id, c.kind, c.label, c.asset_id, c.start_line, c.end_line,
              c.anchor_kind, c.anchor_ratio, c.offset_ms, c.wait_before_line,
              c.play_mode, c.decision,c.manual_fields, c.gain_db, c.fade_in_ms, c.fade_out_ms,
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
      ...(row.decision==='pending' && row.kind!=='bgm' && JSON.parse(String(row.manual_fields)).includes('autoGenerate')?{autoGenerate:true}:{}),
      decision: String(row.decision) as 'pending' | 'matched' | 'skipped',
      gainDb: Number(row.gain_db),
      fadeInMs: Number(row.fade_in_ms),
      fadeOutMs: Number(row.fade_out_ms),
    }));

  return {
    sourceRev: Number(scriptRow.source_rev),
    bookRev: Number(scriptRow.book_rev),
    mode: String(scriptRow.mode) as WorkDefaultMode,
    context,
    scenes,
    lines,
    segments,
    soundCues,
  };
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

  const snapshot = scriptRev !== null ? readScriptSnapshotByRev(db, workId, episodeId, scriptRev) : null;
  const context = snapshot?.context ?? null;
  const scenes = snapshot?.scenes ?? [];
  const lines = snapshot?.lines ?? [];
  const segments = snapshot?.segments ?? [];
  const soundCues = snapshot?.soundCues ?? [];

  const directorMessages: EpisodeDirectorMessage[] = db
    .prepare(
      `SELECT id, speaker, body, created_at
       FROM conversation
       WHERE work_id = ? AND episode_id = ? AND scope = 'director'
       ORDER BY created_at ASC, rowid ASC`
    )
    .all(workId, episodeId)
    .map((row) => ({
      id: String(row.id),
      speaker: String(row.speaker) as 'author' | 'assistant',
      body: String(row.body),
      createdAtMs: Number(row.created_at),
    }));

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

  const mixes = readEpisodeMixesList(db, workId, episodeId, mixRev);
  const exportsList = readEpisodeExportsList(db, workId, episodeId);
  const charById = new Map(work.characters.map((c) => [c.id, c]));
  const voices = new Map(work.characters.map(c=>[c.id,c.voiceId]));
  for(const seg of segments) {
    const check=planBoundaries(lines.slice(seg.firstPosition-1,seg.lastPosition),voices);
    if(check.reason) seg.limit={reason:check.reason,cuts:check.cuts};
  }
  const allLinesReady =
    lines.length > 0 &&
    lines.every((line) => {
      const ch = line.characterId ? charById.get(line.characterId) : undefined;
      return Boolean(ch && ch.voiceId && line.direction?.trim());
    });
  const canRemixOnly =
    scriptRev !== null &&
    (mixRev === null || mixScriptRev !== scriptRev) &&
    segments.length > 0 &&
    allLinesReady &&
    segments.every((seg) => Boolean(seg.recording));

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
    directorMessages,
    pendingPrepareRun,
    recovery: db.prepare(`SELECT r.id, r.provider_request_id, r.state, r.remote_receipt, r.segment_id
      FROM requests r JOIN quotes q ON q.id=r.quote_id WHERE q.work_id=? AND q.episode_id=?
      AND r.state IN ('received','unknown') ORDER BY r.rowid`).all(workId,episodeId).map(row => {
        let downloadable = false;
        if (row.state === 'received') {
          try {
            const receipt = JSON.parse(String(row.remote_receipt));
            downloadable = !!receipt.sealed && receipt.until > Date.now();
          } catch { /* 旧回执没有可恢复地址 */ }
        }
        return {requestId:String(row.id), providerId:row.provider_request_id ? String(row.provider_request_id) : null,
          segment: String(row.segment_id), state:row.state === 'received' ? 'received' : 'unknown', downloadable};
      }),
    mixes,
    exports: exportsList,
    canRemixOnly,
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
    fitLimits?: boolean;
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
      autoGenerate?:boolean;
      decision: 'pending' | 'matched' | 'skipped';
      gainDb: number;
      fadeInMs: number;
      fadeOutMs: number;
    }>;
    activityKind?: 'script' | 'production';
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
  const productionSegments = params.fitLimits ? fitSegments(params.segments, params.lines,
    new Map(db.prepare('SELECT id, voice_id FROM characters WHERE work_id=?').all(params.workId)
      .map(row=>[String(row.id),row.voice_id==null?null:String(row.voice_id)]))) : params.segments;
  for (const seg of productionSegments) {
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
       gain_db, fade_in_ms, fade_out_ms,manual_fields
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
      cue.fadeOutMs, JSON.stringify(cue.autoGenerate&&cue.decision==='pending'?['autoGenerate']:[])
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
    params.activityKind ?? 'script'
  );

  return nextRev;
};

/**
 * 创建单集创建、选角初稿提取、五步准备、导演台台词核对与生成前复检服务。
 */
export const createEpisodesService = (
  db: DatabaseSync,
  settings: Pick<SettingsService, 'chatConnection' | 'speechConnection'>,
  options: EpisodesServiceOptions
): EpisodesMainService => {
  const activePrepare = new Map<
    string,
    { workId: string; episodeId: string; operationId: string; controller: AbortController }
  >();
  const activeDirector = new Map<
    string,
    { workId: string; episodeId: string; operationId: string; controller: AbortController }
  >();
  const activeCast = new Map<string, AbortController>();

  const production = createEpisodeProductionService(db, settings, {
    readDetail: (workId, episodeId) => readEpisodeDetailInternal(db, workId, episodeId),
    codec: options.codec,
    speechTransport: options.speechTransport,
    quoteTtlMs: options.quoteTtlMs,
  });

  const episodeKey = (workId: string, episodeId: string): string => `${workId}:${episodeId}`;

  return {
    stopByWork(workId: string): void {
      for (const item of activePrepare.values()) {
        if (item.workId === workId) item.controller.abort();
      }
      for (const item of activeDirector.values()) {
        if (item.workId === workId) item.controller.abort();
      }
      production.stopByWork(workId);
    },

    dispose(): void {
      for (const item of activePrepare.values()) item.controller.abort();
      activePrepare.clear();
      for (const item of activeDirector.values()) item.controller.abort();
      activeDirector.clear();
      for (const controller of activeCast.values()) controller.abort();
      activeCast.clear();
      production.dispose();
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

      let syncedOutlineMd: string | null = null;
      let createdResult: CreateSingleEpisodeResult;
      try {
        createdResult = transaction(db, () => {
          const now = Date.now();
          let workId = input.workId ?? '';

          if (input.work) {
            workId = randomUUID();
            const initialOutline = input.work.outlineMd?.trim() || null;
            syncedOutlineMd = initialOutline;
            const initialBookRev = initialOutline ? 1 : 0;
            db.prepare(
              `INSERT INTO works(id, origin, default_mode, title, author, cover_asset_id, synopsis, outline_md, created_at, updated_at, book_rev, book_evidence_json)
               VALUES (?, 'imported', ?, ?, ?, ?, ?, ?, ?, ?, ?, '{"schemaVersion":1}')`
            ).run(
              workId,
              input.work.defaultMode ?? input.mode,
              input.work.title,
              input.work.author ? input.work.author : null,
              coverAssetId,
              input.work.synopsis ? input.work.synopsis : null,
              initialOutline,
              now,
              now,
              initialBookRev
            );
            if (initialOutline) {
              db.prepare(
                `INSERT INTO story_notes(work_id, id, kind, body, book_rev, updated_at)
                 VALUES (?, ?, 'outline', ?, 1, ?)`
              ).run(workId, randomUUID(), initialOutline, now);
            }
          } else {
            const existingWork = db.prepare('SELECT id FROM works WHERE id = ?').get(workId);
            if (!existingWork) {
              throw new WorkError('未找到所属作品，可能已被删除。');
            }
          }

          // 应用首集角色页已确认的旁白与勾选角色（跳过时 cast 为空，保留既有/默认旁白）
          if (input.cast?.length) {
            applyDraftCastInTx(db, workId, input.cast);
          }

          // 写入不可变原稿（原样保留全文，绝不改写）
          const episodeNumber =
            Number(db.prepare('SELECT coalesce(max(number), 0) AS n FROM episodes WHERE work_id = ?').get(workId)?.n ?? 0) +
            1;
          const episodeTitle =
            input.episodeTitle.trim() ||
            suggestEpisodeTitleFromBody(input.manuscriptText, input.work ? input.work.title : '未命名');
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

      if (syncedOutlineMd) {
        await syncWorkBookMdCopy(root, createdResult.workId, syncedOutlineMd);
      }
      return createdResult;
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
        const reviewUsage = emptyUsage();
        const removed = await reviewNoise(input.sampledExcerpts, options.launchWorker, config, controller.signal,
          ()=>taskStatus('正在复核疑似水印和广告'), receipt => {
            reviewUsage.calls++;
            if (receipt?.total == null) reviewUsage.missing++;
            else reviewUsage.knownTokens += receipt.total;
          });
        const excerpts = input.sampledExcerpts.map(text => cleanManuscript(text, new Set(removed)).text.trim());
        const storedOutline =
          input.outlineMd?.trim() ||
          (input.workId
            ? String(db.prepare('SELECT outline_md FROM works WHERE id = ?').get(input.workId)?.outline_md ?? '').trim()
            : '');
        const payload = JSON.stringify({
          workTitle: input.workTitle,
          mode: input.mode,
          existingCharacters,
          ...(storedOutline ? { storyOutline: storedOutline.slice(0, 2500) } : {}),
          ...(input.sampledExcerpts.length > 1
            ? { excerpts }
            : { excerpt: excerpts[0] }),
        });
        taskStatus('正在从原稿开头提取角色候选与旁白建议…');
        const outcome = await runWorkerJsonCall(
          options.launchWorker,
          config,
          'cast',
          payload,
          controller.signal,
          90_000,
          phase=>taskStatus(phase==='thinking'?'正在分析人物与对白':'正在整理角色与旁白声线建议')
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
        const advice = (voice?:{prompt?:string;preview?:string},profile?:string) => {
          const prompt = voice?.prompt?.trim() ?? '';
          const preview = voice?.preview?.trim() ?? '';
          if(!prompt && !preview) return undefined;
          return {prompt:prompt===profile?.trim()?'':prompt,preview,usedOutline:Boolean(storedOutline)};
        };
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
            ...(item.prompt||item.preview?{voiceAdvice:advice(item,item.storyProfile)}:{}),
          });
        }

        const usage: AgentUsage = {
          knownTokens: reviewUsage.knownTokens + (outcome.receipt.total ?? 0),
          missing: reviewUsage.missing + (outcome.receipt.total === null ? 1 : 0),
          calls: reviewUsage.calls + 1,
          tools: 0,
        };

        return {
          ok: true,
          openingOutline: validated.data.openingOutline || null,
          narratorStyle: validated.data.narratorStyle.trim(),
          ...(validated.data.narratorVoice?{narrator:{
            voiceAdvice:advice(validated.data.narratorVoice),
            gender:validated.data.narratorVoice.gender,ageBand:validated.data.narratorVoice.ageBand
          }}:{}),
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
        .prepare('SELECT id, title, author, synopsis, default_mode, outline_md, book_rev, book_evidence_json FROM works WHERE id = ?')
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

      const provisional = Number(workRow.book_rev) === 1 && JSON.parse(String(workRow.book_evidence_json ?? '{}'))?.provisional === true;
      const sourceRev = Number(sourceRow.rev);
      const manuscriptId = String(sourceRow.manuscript_id);
      const sourceStart = Number(sourceRow.start_offset);
      const sourceEnd = Number(sourceRow.end_offset);
      const episodeBody = String(sourceRow.body).slice(sourceStart, sourceEnd);
      const mode = String(epRow.mode ?? workRow.default_mode) as WorkDefaultMode;
      let reviewed: string[] | undefined;
      let cleanBody = cleanManuscript(episodeBody).text;
      let chunks: ManuscriptChunk[] = splitManuscriptChunks(cleanBody, options.maxChunkChars, mode==='script').map((chunk) => ({
        ...chunk,
        startOffset: sourceStart + chunk.startOffset,
        endOffset: sourceStart + chunk.endOffset,
      }));
      let totalChunks = chunks.length;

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
                if (payload.runId === operationId && payload.sourceRev === sourceRev && payload.mode === mode && payload.chunks && payload.ranges?.length) {
                  reviewed = payload.removed ?? [];
                  cleanBody = cleanManuscript(episodeBody, new Set(reviewed)).text;
                  chunks = payload.ranges.map(([startOffset, endOffset], index) => ({
                    index, key: 'chunk-' + index, startOffset, endOffset,
                    text: cleanBody.slice(startOffset - sourceStart, endOffset - sourceStart)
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
        message?: string,
        draft?:EpisodePrepareProgress['draft']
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
          message, draft, updatedAt:Date.now(),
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
          reviewed = await reviewNoise([episodeBody], options.launchWorker, config, controller.signal, () => {
            emit('plan', 0, 'running', '正在核对疑似站点水印与广告…');
            db.prepare(
              `INSERT INTO ai_steps(run_id,step_no,attempt,phase,chunk_key,kind,provider,model,started_at)
               VALUES (?,?,?,'cleanup','candidates','model',?,?,?)`
            ).run(operationId, ++stepNo, attempt, config.provider, config.model, Date.now());
          }, (receipt, error) => {
            db.prepare(
              `UPDATE ai_steps SET state=?,finished_at=max(started_at,?),request_id=?,input_tokens=?,output_tokens=?,total_tokens=?,error_code=?
               WHERE run_id=? AND step_no=? AND state='running'`
            ).run(error ? 'failed' : 'succeeded', Date.now(), receipt?.requestId ?? null, receipt?.input ?? null,
              receipt?.output ?? null, receipt?.total ?? null, error ?? null, operationId, stepNo);
          });
          if (reviewed.length) {
            cleanBody = cleanManuscript(episodeBody, new Set(reviewed)).text;
            chunks = splitManuscriptChunks(cleanBody, options.maxChunkChars, mode==='script').map(c => ({
              ...c, startOffset: c.startOffset + sourceStart, endOffset: c.endOffset + sourceStart,
            }));
            totalChunks = chunks.length;
          }
        }
        if (!cleanBody.trim()) return pauseOrFail('paused', 'INCOMPLETE_COVERAGE', '本段没有可演播正文，请核对原稿范围。');
        const makeDraft = (): DraftPendingPayload => ({
          schemaVersion: 1, runId: operationId, sourceRev, mode, totalChunks,
          ranges: chunks.map(c => [c.startOffset, c.endOffset]), removed: reviewed,
          chunks: Object.fromEntries(checkpointChunks.entries()),
        });
        const saveDraft = (now: number) => {
          db.prepare(
            `INSERT INTO episode_drafts(work_id, episode_id, base_rev, body, pending_json, updated_at)
             VALUES (?, ?, NULL, ?, ?, ?)
             ON CONFLICT(work_id, episode_id) DO UPDATE SET pending_json = excluded.pending_json, updated_at = excluded.updated_at`
          ).run(workId, episodeId, episodeBody, JSON.stringify(makeDraft()), now);
        };
        // 若第一段就限流，也复用已经完成的清洗复核。
        if (stepNo && !checkpointChunks.size) saveDraft(Date.now());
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

        let refinements = 0;
        let lastRefined = -1;
        for (let cursor = 0; cursor < chunks.length; cursor++) {
          const chunk = chunks[cursor];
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

          const index=mode==='script'?scriptIndex(chunk.text):null;
          const chunkContext = {
            indexedLines:!!index,
            workTitle: String(workRow.title),
            workSynopsis: String(workRow.synopsis ?? '').slice(0, 1000),
            storyOutline: workRow.outline_md ? String(workRow.outline_md).slice(0, 2500) : null,
            needOpeningOutline: (Number(workRow.book_rev) === 0 || provisional) && chunk.index === 0,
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
              hint: item.hint.slice(0,48),
            })),
            previousTail,
            manuscriptChunk: index?[...index].map(([id,l])=>id+' '+l.sourceQuote).join('\n'):chunk.text.replace(/^[ \t]+$/gm, '').trim(),
          };
          // 名称与素材 ID 足够让导演选择，说明只传给本段可命中的声音。
          const text=chunkContext.manuscriptChunk;
          const activeNames = text+previousTail.map(l=>l.speaker).join('、');
          const compact={
            ...chunkContext,
            cast:chunkContext.cast.map(c=>c.roleType==='narrator'||[c.name,...c.aliases].some(name=>activeNames.includes(name))
              ?c:{id:c.id,name:c.name,aliases:c.aliases}),
            localSoundLibrary:chunkContext.localSoundLibrary.map(item=>text.includes(item.name)?item:[item.id,item.kind,item.name]),
          };
          let modelContext = JSON.stringify(compact);
          // 为结构化输出留足空间。超大阵容优先保留本段和上段出场者的完整资料。
          if (Buffer.byteLength(JSON.stringify(modelContext)) > 108000) {
            const active = chunkContext.manuscriptChunk + previousTail.map(line => line.speaker).join('、');
            const cast = chunkContext.cast.filter(c =>
              c.roleType === 'narrator' || c.roleType === 'lead' || [c.name,...c.aliases].some(name => active.includes(name)));
            modelContext = JSON.stringify({
              ...chunkContext, cast,
              localSoundLibrary: chunkContext.localSoundLibrary.map(item => ({...item,hint:item.hint.slice(0,80)})),
            });
          }

          const preview=createLinePreview(index);
          let firstResponseMs:number|null=null,firstLineMs:number|null=null;
          const chunkNumber=cursor+1;
          const waiting=cursor===lastRefined ? '输出未完，已缩短当前段' : `已拆为 ${totalChunks} 段`;
          emit('plan',0,'running',`${waiting}，等待第 ${chunkNumber} 段响应`);
          let lastUpdate=0,shown=0;
          const outcome = await runWorkerJsonCall(
            options.launchWorker,
            config,
            'prepare',
            modelContext,
            controller.signal,
            180_000,
            (phase,delta)=>{
              firstResponseMs??=Date.now()-stepStart;
              if(phase==='thinking') {
                emit('plan',0,'running',`模型正在分析第 ${chunkNumber} 段`);
                return;
              }
              const draft=preview(delta??'');
              if(draft)firstLineMs??=Date.now()-stepStart;
              const now=Date.now();
              if(!lastUpdate || (draft && !shown) || now-lastUpdate>=250){
                shown=draft?.count??0;
                lastUpdate=now;
                emit('plan',0,'running',`正在生成第 ${chunkNumber} 段`+(shown?` · 草稿 ${shown} 句`:''),draft);
              }
            }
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
            if (outcome.code === 'BUDGET') {
              // 只细分当前失败区间，已通过的前缀及编号不变。断电后也使用新边界。
              const limit = Math.ceil(chunk.text.length / 2);
              if (chunk.text.trim().length > 200 && refinements < 12) {
                const pieces = splitManuscriptChunks(chunk.text, limit);
                if (pieces.length > 1) {
                  lastRefined=cursor;
                  chunks.splice(cursor, 1, ...pieces.map(c => ({
                    ...c, startOffset: chunk.startOffset + c.startOffset, endOffset: chunk.startOffset + c.endOffset,
                  })));
                  for (let i = cursor; i < chunks.length; i++) {
                    chunks[i].index = i;
                    chunks[i].key = 'chunk-' + i;
                  }
                  totalChunks = chunks.length;
                  saveDraft(stepEnd);
                  refinements++;
                  emit('plan', 0, 'running', '模型输出未完，正在分小段继续…');
                  cursor--;
                  continue;
                }
              }
              return pauseOrFail('paused', 'BUDGET');
            }
            const recoverable = ['STOP', 'TIMEOUT', 'NETWORK', 'LIMIT', 'PROCESS_EXIT', 'INVALID_OUTPUT'].includes(
              outcome.code
            );
            return pauseOrFail(recoverable ? 'paused' : 'failed', outcome.code);
          }

          // 解析、结构校验、原稿锚定与完整性验收
          let parsedChunk: PrepareChunkOutput;
          try {
            const json = extractJsonPayload(outcome.text);
            const validated = prepareChunkOutputSchema.safeParse(expandIndexedLines(json,index));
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

          emit('plan',0,'running',`正在核对第 ${chunkNumber} 段的台词与演播指导`,preview(''));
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

            saveDraft(stepEnd);
            db.prepare(
              `INSERT INTO ai_steps(run_id, step_no, attempt, phase, chunk_key, kind, state, checkpoint_json, started_at, finished_at)
               VALUES (?, ?, ?, 'plan', ?, 'checkpoint', 'succeeded', ?, ?, ?)`
            ).run(
              operationId,
              checkpointStepNo,
              attempt,
              chunk.key,
              JSON.stringify({ schemaVersion: 1, chunkIndex: chunk.index, lines: parsedChunk.lines.length,firstResponseMs,firstLineMs,indexed:!!index }),
              stepEnd,
              stepEnd
            );
          });

          emit('plan', 0, 'running',`第 ${chunkNumber} 段已验收并保存`);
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
          autoGenerate?:boolean;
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
            [...new Set(intros)].join(' ') ||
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
              ).run(workId, randomUUID(), openingOutline, activeBookRev, manuscriptId, sourceStart, sourceEnd, episodeId, now);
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
            if (char.voicePreviewOnly || !voice || voice.archivedAt !== null || workspaceMismatch) {
              issues.push({
                kind: 'unavailable',
                lineId: line.id,
                lineIndex: i,
                characterId: char.id,
                message: char.voicePreviewOnly ? char.name + " 的音色仅可试听，请更换可用于整段配音的音色。" : `角色「${char.name}」的音色不可用`,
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

      for(const seg of detail.segments) {
        if(seg.limit) issues.push({kind:'segment',lineIndex:seg.firstPosition-1,lineId:seg.firstLineId,characterId:null,message:seg.limit.reason});
      }
      return {
        ok: issues.length === 0,
        voiceRequests: 0,
        firstIssueLineId: issues[0]?.lineId ?? null,
        issues,
      };
    },

    directorStop(rawInput: DirectorStopInput): boolean {
      const parsed = directorStopSchema.safeParse(rawInput);
      if (!parsed.success) return false;
      const key = episodeKey(parsed.data.workId, parsed.data.episodeId);
      const running = activeDirector.get(key);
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
      if (activeDirector.has(key)) {
        return {
          state: 'failed',
          code: 'INVALID_OUTPUT',
          message: '当前已有进行中的导演讨论，请等待完成或先点击停止。',
          usage: emptyUsage(),
        };
      }

      // 读取单集和模型配置期间也允许立即停止，避免停止消息抢在任务登记之前到达。
      const controller = new AbortController();
      activeDirector.set(key, {
        workId: input.workId,
        episodeId: input.episodeId,
        operationId: input.operationId,
        controller,
      });

      const finishRun = (
        runState: 'succeeded' | 'failed' | 'cancelled' | 'stale',
        stepState: 'succeeded' | 'failed' | 'cancelled' | 'interrupted',
        reasonCode: string | null,
        receipt: Receipt | null
      ) => {
        const finishedAt = Date.now();
        try {
          transaction(db, () => {
            db.prepare(
              `UPDATE ai_steps
               SET state = ?, finished_at = max(started_at, ?), request_id = ?, input_tokens = ?, output_tokens = ?, total_tokens = ?, error_code = ?
               WHERE run_id = ? AND step_no = 1 AND attempt = 1 AND state = 'running'`
            ).run(
              stepState,
              finishedAt,
              receipt?.requestId ?? null,
              receipt?.input ?? null,
              receipt?.output ?? null,
              receipt?.total ?? null,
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
        const detail = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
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
        const selectedLineIds = [...new Set(input.selectedLineIds.filter((id) => validLineIds.has(id)))];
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
              `INSERT INTO ai_steps(run_id, step_no, attempt, phase, chunk_key, kind, provider, model, started_at)
               VALUES (?, 1, 1, 'director', 'turn', 'model', ?, ?, ?)`
            ).run(input.operationId, effectiveConfig.provider, effectiveConfig.model, nowStart);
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
        const recentHistory = detail.directorMessages.slice(-8).map((msg) => ({
          speaker: msg.speaker,
          body: msg.body,
        }));
        const directorContext = {
          workTitle: detail.work.title,
          storyOutline: detail.work.outlineMd ? detail.work.outlineMd.slice(0, 1500) : null,
          episodeNumber: detail.episode.index,
          episodeTitle: detail.episode.title,
          mode: detail.episode.mode,
          scriptRev: detail.episode.scriptRev,
          directorIntro: detail.context?.intro ?? '',
          scenes: detail.scenes,
          characters: detail.work.characters.map((c) => ({
            id: c.id,
            name: c.name,
            roleType: c.roleType,
            storyProfile: c.storyProfile,
          })),
          lines: detail.lines.map((line) => ({
            id: line.id,
            position: line.position,
            sceneId: line.sceneId,
            speaker:
              (line.characterId ? charById.get(line.characterId)?.name : null) ||
              line.unresolvedName ||
              line.publicName ||
              '待确认',
            body: line.body,
            expression: line.expression,
            intent: line.intent,
            direction: line.direction,
            gapAfterMs: line.gapAfterMs,
            manualFields: line.manualFields,
          })),
          segments: detail.segments.map((seg) => ({
            id: seg.id,
            lineIds: seg.lineIds,
            reason: seg.reason,
            sceneSound: seg.sceneSound,
          })),
          soundCues: detail.soundCues.map(({id, kind, label, startLineId, endLineId, gainDb, offsetMs, fadeInMs, fadeOutMs}) =>
            ({ cueId:id, kind, label, startLineId, endLineId, gainDb, offsetMs, fadeInMs, fadeOutMs })),
          selectedLineIds,
          recentHistory,
          authorRequest: input.request,
        };

        // 长集优先保留原句、引用范围和独立声音锚点，去掉重复描述与无关场次。
        let contextPayload = JSON.stringify(directorContext);
        const overBudget = (text: string) => Buffer.byteLength(JSON.stringify(text)) > 110000;
        if (overBudget(contextPayload)) {
          const selected = new Set(selectedLineIds);
          const focus = directorContext.lines.filter((_, i, lines) =>
            !selected.size || lines.slice(Math.max(i-2, 0), i+3).some(other => selected.has(other.id)));
          const ids = new Set(focus.map(line => line.id));
          const scenes = new Set(focus.map(line => line.sceneId));
          const cast = new Set(focus.map(line => line.speaker));
          const compact = {
            ...directorContext,
            recentHistory: recentHistory.slice(-3).map(msg => ({...msg,body:msg.body.slice(0,500)})),
            characters: directorContext.characters.filter(c => cast.has(c.name)),
            scenes: directorContext.scenes.filter(scene => scenes.has(scene.id)),
            lines: focus,
            segments: directorContext.segments.filter(seg => seg.lineIds.some(id => ids.has(id))),
          };
          contextPayload = JSON.stringify(compact);
          if (overBudget(contextPayload)) {
            contextPayload = JSON.stringify({
              ...compact,
              lines: focus.map(({id, position, speaker, body, direction, manualFields}) =>
                ({id, position, speaker, body, direction, manualFields})),
              segments: compact.segments.filter(seg => seg.sceneSound),
              scenes: compact.scenes.map(({id,direction}) => ({id,direction})),
            });
          }
        }

        const outcome = await runWorkerJsonCall(
          options.launchWorker,
          effectiveConfig,
          'director',
          contextPayload,
          controller.signal,
          120_000,
          (phase) => {
            report({
              operationId: input.operationId,
              workId: input.workId,
              episodeId: input.episodeId,
              phase,
            });
          }
        );

        if (!outcome.ok) {
          const isStop = outcome.code === 'STOP';
          finishRun(
            isStop ? 'cancelled' : 'failed',
            isStop ? 'cancelled' : outcome.code === 'PROCESS_EXIT' ? 'interrupted' : 'failed',
            outcome.code,
            outcome.receipt
          );
          const mappedCode =
            outcome.code === 'BUDGET' || outcome.code === 'PROCESS_EXIT' ? 'NETWORK' : outcome.code;
          return {
            state: isStop ? 'cancelled' : 'failed',
            code: mappedCode,
            message: isStop ? '已停止本次讨论，剧本保持原样。' : reasonMessage(outcome.code),
            usage: readRunUsage(db, input.operationId),
          };
        }

        report({operationId:input.operationId,workId:input.workId,episodeId:input.episodeId,phase:'validating'});
        // 解析与结构校验模型输出
        let parsedDirector: ReturnType<typeof directorOutputSchema.parse>;
        try {
          const rawJson = extractJsonPayload(outcome.text);
          const validated = directorOutputSchema.safeParse(rawJson);
          if (!validated.success) {
            throw new Error('SCHEMA');
          }
          parsedDirector = validated.data;
        } catch {
          finishRun('failed', 'failed', 'INVALID_OUTPUT', outcome.receipt);
          return {
            state: 'failed',
            code: 'INVALID_OUTPUT',
            message: 'AI 导演返回内容格式异常，原剧本未变动，请重试。',
            usage: readRunUsage(db, input.operationId),
          };
        }

        // 防晚到覆盖：在等待模型期间若作者已修改本集剧本，拒绝落旧基线提案
        const latestEp = db
          .prepare('SELECT script_rev FROM episodes WHERE work_id = ? AND id = ? AND archived_at IS NULL')
          .get(input.workId, input.episodeId);
        if (!latestEp || Number(latestEp.script_rev) !== input.baseScriptRev) {
          finishRun('stale', 'succeeded', 'STALE', outcome.receipt);
          return {
            state: 'stale',
            code: 'STALE',
            message: '等待回复期间本集剧本已更新，旧回复未应用，请基于最新版继续讨论。',
            usage: readRunUsage(db, input.operationId),
          };
        }

        // 服务端权威核验提案（只接受有效且不越界的演法修改，绝不盲信模型范围）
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

          const byCue = new Map(parsedDirector.proposal.soundChanges?.map(patch => [patch.cueId, patch]));
          const soundChanges = detail.soundCues.flatMap(cue => {
            const patch = byCue.get(cue.id);
            if (!patch) return [];
            const from = lineById.get(cue.startLineId)!.position;
            const to = lineById.get(cue.endLineId ?? cue.startLineId)!.position;
            if (allowedSet && detail.lines.slice(from - 1, to).some(line => !allowedSet.has(line.id))) {
              conflicts.push('已保留超出引用范围的「'+cue.label+'」。');
              return [];
            }
            const diff = [patch.gainDb !== undefined && patch.gainDb !== cue.gainDb && patch.gainDb+' dB',
              patch.offsetMs !== undefined && patch.offsetMs !== cue.offsetMs && '偏移 '+patch.offsetMs+' ms',
              patch.fadeInMs !== undefined && patch.fadeInMs !== cue.fadeInMs && '淡入 '+patch.fadeInMs+' ms',
              patch.fadeOutMs !== undefined && patch.fadeOutMs !== cue.fadeOutMs && '淡出 '+patch.fadeOutMs+' ms'].filter(Boolean).join(' · ');
            if (!patch.remove && !diff) return [];
            return [{ ...patch, label:'第 '+from+(to===from?'':'–'+to)+' 句 · '+cue.label+' · '+(patch.remove?'移除':diff) }];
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

        // 只落 conversation(scope='director')，严禁修改 scripts / works.updated_at / episodes.last_edited_at！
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
             SET state = 'succeeded', finished_at = max(started_at, ?), request_id = ?, input_tokens = ?, output_tokens = ?, total_tokens = ?
             WHERE run_id = ? AND step_no = 1 AND attempt = 1 AND state = 'running'`
          ).run(
            nowDone,
            outcome.receipt.requestId,
            outcome.receipt.input,
            outcome.receipt.output,
            outcome.receipt.total,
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
        if (activeDirector.get(key)?.controller === controller) activeDirector.delete(key);
      }
    },

    async directorAccept(rawInput: DirectorAcceptInput): Promise<DirectorAcceptResult> {
      const parsed = directorAcceptSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new WorkError(parsed.error.issues[0]?.message || '采纳演法参数无效。');
      }
      const input = parsed.data;

      const current = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
      if (!current || current.episode.scriptRev === null || current.episode.sourceRev === null) {
        throw new WorkError('当前单集尚未准备好剧本，无法采纳调整。');
      }
      if (current.episode.scriptRev !== input.baseScriptRev) {
        throw new WorkError('本集剧本已更新，旧提案不能覆盖最新修改，请基于最新版重新讨论。');
      }

      const edits = new Map(input.soundChanges.map(change => [change.cueId, change]));
      if (input.soundChanges.some(edit => !current.soundCues.some(cue => cue.id === edit.cueId))) {
        throw new WorkError('声音安排已变化，请重新核对。');
      }
      const editedCues = current.soundCues.filter(cue => !edits.get(cue.id)?.remove)
        .map(cue => ({...cue, ...edits.get(cue.id)}));
      const changeById = new Map(input.changes.map((item) => [item.lineId, item]));
      const lineIdSet = new Set(current.lines.map((line) => line.id));
      for (const lineId of changeById.keys()) {
        if (!lineIdSet.has(lineId)) {
          throw new WorkError('提案中的目标台词已不存在，请重新讨论。');
        }
      }

      transaction(db, () => {
        // 事务内再次核验乐观锁，彻底杜绝并发或晚到覆盖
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
            expression: patch.expression !== undefined ? (patch.expression?.trim() || null) : line.expression,
            intent: patch.intent !== undefined ? (patch.intent?.trim() || null) : line.intent,
            gapAfterMs: patch.gapAfterMs !== undefined ? (patch.gapAfterMs ?? null) : line.gapAfterMs,
            manualFields: nextManualFields,
          };
        });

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
          soundCues: editedCues,
          activityKind: 'production',
        });
      });

      const refreshed = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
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

        const targetSnapshot = readScriptSnapshotByRev(db, input.workId, input.episodeId, input.targetScriptRev);
        if (!targetSnapshot) {
          throw new WorkError('未找到可恢复的历史剧本版本。');
        }

        // 过滤可能已被删除的角色引用（保底不触发外键冲突）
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

        insertPublishedScriptInTx(db, {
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

      const refreshed = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
      if (!refreshed) throw new WorkError('单集已不存在。');
      return refreshed;
    },

    async saveSoundCue(rawInput: SaveSoundCueInput): Promise<EpisodeScriptMutationResult> {
      const parsed = saveSoundCueSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new WorkError(parsed.error.issues[0]?.message || '声音安排参数无效。');
      }
      const input = parsed.data;
      const current = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
      if (!current || current.episode.scriptRev === null || current.episode.sourceRev === null) {
        throw new WorkError('当前单集尚未准备好剧本，无法调整声音安排。');
      }
      if (current.episode.scriptRev !== input.baseScriptRev) {
        throw new WorkError('剧本版本已更新，请刷新后重试。');
      }

      const libRow = db
        .prepare('SELECT id, kind, name, asset_id FROM library_items WHERE id = ? AND removed_at IS NULL')
        .get(input.libraryItemId);
      if (!libRow || libRow.asset_id === null || String(libRow.kind) !== input.kind) {
        throw new WorkError('所选素材不存在或类型不匹配，请重新选择。');
      }

      const lineIndexById = new Map(current.lines.map((line, idx) => [line.id, idx]));
      const startIdx = lineIndexById.get(input.startLineId);
      if (startIdx === undefined) {
        throw new WorkError('声音起始台词不存在。');
      }

      let endLineId: string | null = null;
      let endIdx = startIdx;
      if (input.kind === 'bgm') {
        const targetEndId = input.endLineId || input.startLineId;
        const resolvedEnd = lineIndexById.get(targetEndId);
        if (resolvedEnd === undefined || resolvedEnd < startIdx) {
          throw new WorkError('配乐结束句不能早于起始句。');
        }
        endLineId = targetEndId;
        endIdx = resolvedEnd;
      }

      let waitBeforeLineId: string | null = null;
      if (input.kind === 'sfx' && input.waitBeforeNextLine) {
        if (startIdx >= current.lines.length - 1) {
          throw new WorkError('最后一句之后没有后续台词，无法设为“等音效结束再接”。');
        }
        waitBeforeLineId = current.lines[startIdx + 1].id;
      }

      // 校验 BGM 不与本集已有其他配乐区间重叠
      if (input.kind === 'bgm') {
        for (const existing of current.soundCues) {
          if (existing.kind !== 'bgm' || existing.id === input.cueId) continue;
          const exStart = lineIndexById.get(existing.startLineId);
          const exEnd = existing.endLineId ? lineIndexById.get(existing.endLineId) : exStart;
          if (exStart !== undefined && exEnd !== undefined && !(endIdx < exStart || startIdx > exEnd)) {
            throw new WorkError('这几句已有配乐，请先调整覆盖范围或更换原曲。');
          }
        }
      }

      const newCue: EpisodeSoundCue = {
        id: input.cueId && current.soundCues.some((c) => c.id === input.cueId) ? input.cueId : `cue-${randomUUID().slice(0, 8)}`,
        kind: input.kind,
        label: String(libRow.name),
        assetId: String(libRow.asset_id),
        libraryItemId: String(libRow.id),
        libraryItemName: String(libRow.name),
        startLineId: input.startLineId,
        endLineId,
        anchorKind: input.kind === 'bgm' ? 'start' : input.waitBeforeNextLine ? 'end' : input.anchorKind,
        anchorRatio: input.kind === 'sfx' && input.anchorKind === 'middle' && !input.waitBeforeNextLine ? 0.5 : null,
        offsetMs: 0,
        waitBeforeLineId,
        playMode: input.playMode ?? (input.kind === 'bgm' ? 'loop' : 'once'),
        decision: 'matched',
        gainDb: input.gainDb,
        fadeInMs: input.fadeInMs,
        fadeOutMs: input.fadeOutMs,
      };

      const scheduled=current.soundCues.find(c=>c.id===newCue.id&&c.autoGenerate);
      if(scheduled&&input.kind==='sfx'){
        Object.assign(newCue,{...scheduled,assetId:newCue.assetId,libraryItemId:newCue.libraryItemId,
          libraryItemName:newCue.libraryItemName,decision:'matched',autoGenerate:false});
        waitBeforeLineId=scheduled.waitBeforeLineId;
      }
      const nextCues = current.soundCues.some((c) => c.id === newCue.id)
        ? current.soundCues.map((c) => (c.id === newCue.id ? newCue : c))
        : [...current.soundCues, newCue];

      // 若 waitBeforeLineId 落在现有连录段中间，则精准切开该段以满足触发器「等待音效结束的台词必须位于后续段首」
      let nextSegments = current.segments.map((seg) => ({ ...seg }));
      if (waitBeforeLineId) {
        const waitIdx = lineIndexById.get(waitBeforeLineId)!;
        const targetSegIdx = nextSegments.findIndex(
          (seg) => seg.firstPosition <= waitIdx + 1 && seg.lastPosition >= waitIdx + 1
        );
        if (targetSegIdx >= 0 && nextSegments[targetSegIdx].firstLineId !== waitBeforeLineId) {
          const orig = nextSegments[targetSegIdx];
          const leftLines = current.lines.slice(orig.firstPosition - 1, waitIdx);
          const rightLines = current.lines.slice(waitIdx, orig.lastPosition);
          const calcMs = (slice: EpisodeLine[]) =>
            slice.reduce((sum, l) => sum + Math.max(1200, Math.round(l.body.trim().length * 240) + (l.gapAfterMs ?? 0)), 0);
          nextSegments = [
            ...nextSegments.slice(0, targetSegIdx),
            {
              ...orig,
              lastLineId: leftLines[leftLines.length - 1].id,
              lastPosition: waitIdx,
              lineIds: leftLines.map((l) => l.id),
              estimatedMs: calcMs(leftLines),
            },
            {
              id: `seg-${randomUUID().slice(0, 8)}`,
              firstLineId: rightLines[0].id,
              lastLineId: rightLines[rightLines.length - 1].id,
              firstPosition: waitIdx + 1,
              lastPosition: orig.lastPosition,
              lineIds: rightLines.map((l) => l.id),
              reason: '等待独立音效结束后接话',
              carryIn: orig.carryIn,
              sceneSound: orig.sceneSound,
              lockedBefore: false,
              estimatedMs: calcMs(rightLines),
              recording: null,
            },
            ...nextSegments.slice(targetSegIdx + 1),
          ];
        }
      }

      transaction(db, () => {
        const bookRev = Number(db.prepare('SELECT book_rev FROM works WHERE id = ?').get(input.workId)?.book_rev ?? 0);
        insertPublishedScriptInTx(db, {
          workId: input.workId,
          episodeId: input.episodeId,
          sourceRev: current.episode.sourceRev!,
          bookRev,
          mode: current.episode.mode,
          context: current.context ?? { schemaVersion: 1, intro: '', sceneNotes: {} },
          scenes: current.scenes,
          lines: current.lines,
          segments: nextSegments,
          soundCues: nextCues,
          activityKind: 'production',
        });
      });

      const refreshed = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
      if (!refreshed) throw new WorkError('单集已不存在。');
      return { detail: refreshed, previousScriptRev: input.baseScriptRev };
    },

    async removeSoundCue(rawInput: RemoveSoundCueInput): Promise<EpisodeScriptMutationResult> {
      const parsed = removeSoundCueSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new WorkError(parsed.error.issues[0]?.message || '移除声音安排参数无效。');
      }
      const input = parsed.data;
      const current = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
      if (!current || current.episode.scriptRev === null || current.episode.sourceRev === null) {
        throw new WorkError('当前单集尚未准备好剧本。');
      }
      if (current.episode.scriptRev !== input.baseScriptRev) {
        throw new WorkError('剧本版本已更新，请刷新后重试。');
      }
      if (!current.soundCues.some((c) => c.id === input.cueId)) {
        throw new WorkError('未找到要移除的声音安排。');
      }

      const nextCues = current.soundCues.filter((c) => c.id !== input.cueId);
      const nextLines = current.lines.map((line) => ({
        ...line,
        triggers: line.triggers.filter((t) => !(t.kind === 'cue' && t.targetCueId === input.cueId)),
      }));

      transaction(db, () => {
        const bookRev = Number(db.prepare('SELECT book_rev FROM works WHERE id = ?').get(input.workId)?.book_rev ?? 0);
        insertPublishedScriptInTx(db, {
          workId: input.workId,
          episodeId: input.episodeId,
          sourceRev: current.episode.sourceRev!,
          bookRev,
          mode: current.episode.mode,
          context: current.context ?? { schemaVersion: 1, intro: '', sceneNotes: {} },
          scenes: current.scenes,
          lines: nextLines,
          segments: current.segments,
          soundCues: nextCues,
          activityKind: 'production',
        });
      });

      const refreshed = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
      if (!refreshed) throw new WorkError('单集已不存在。');
      return { detail: refreshed, previousScriptRev: input.baseScriptRev };
    },

    async toggleSegmentBreak(rawInput: ToggleSegmentBreakInput): Promise<EpisodeScriptMutationResult> {
      const parsed = toggleSegmentBreakSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new WorkError(parsed.error.issues[0]?.message || '拆段参数无效。');
      }
      const input = parsed.data;
      const current = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
      if (!current || current.episode.scriptRev === null || current.episode.sourceRev === null) {
        throw new WorkError('当前单集尚未准备好剧本。');
      }
      if (current.episode.scriptRev !== input.baseScriptRev) {
        throw new WorkError('剧本版本已更新，请刷新后重试。');
      }

      const lineIdx = current.lines.findIndex((line) => line.id === input.lineId);
      if (lineIdx < 0 || (lineIdx === 0 && !input.fitLimits)) {
        throw new WorkError('首句已处于第一段开头，无需拆段。');
      }

      const calcMs = (slice: EpisodeLine[]) =>
        slice.reduce((sum, l) => sum + Math.max(1200, Math.round(l.body.trim().length * 240) + (l.gapAfterMs ?? 0)), 0);

      const segIdx = current.segments.findIndex(
        (seg) => seg.firstPosition <= lineIdx + 1 && seg.lastPosition >= lineIdx + 1
      );
      if (segIdx < 0) throw new WorkError('未找到该句所属的连录段。');

      const targetSeg = current.segments[segIdx];
      let nextSegments: EpisodeSegment[];

      if(input.fitLimits) {
        if(!current.segments.some(seg=>seg.limit?.cuts.length)) throw new WorkError('没有需要拆分的段落，请刷新剧本。');
        nextSegments = current.segments;
      } else if (targetSeg.firstLineId === input.lineId) {
        // 取消拆段（与前一段合并）
        if (segIdx === 0) throw new WorkError('已是第一段，无法合并。');
        const blockingCue = current.soundCues.find((c) => c.waitBeforeLineId === input.lineId);
        if (blockingCue) {
          throw new WorkError(`该句需等待音效「${blockingCue.label}」结束后再开口，请先调整该音效时机后再合并。`);
        }
        const prevSeg = current.segments[segIdx - 1];
        const mergedLines = current.lines.slice(prevSeg.firstPosition - 1, targetSeg.lastPosition);
        const check=planBoundaries(mergedLines,new Map(current.work.characters.map(c=>[c.id,c.voiceId])));
        if(check.reason) throw new WorkError('合并后'+check.reason+'，请保留此分段。');
        const merged: EpisodeSegment = {
          ...prevSeg,
          lastLineId: targetSeg.lastLineId,
          lastPosition: targetSeg.lastPosition,
          lineIds: mergedLines.map((l) => l.id),
          estimatedMs: calcMs(mergedLines),
        };
        nextSegments = [...current.segments.slice(0, segIdx - 1), merged, ...current.segments.slice(segIdx + 1)];
      } else {
        // 从该句拆成两段，并标记后段 lockedBefore = true
        const leftLines = current.lines.slice(targetSeg.firstPosition - 1, lineIdx);
        const rightLines = current.lines.slice(lineIdx, targetSeg.lastPosition);
        const leftSeg: EpisodeSegment = {
          ...targetSeg,
          lastLineId: leftLines[leftLines.length - 1].id,
          lastPosition: lineIdx,
          lineIds: leftLines.map((l) => l.id),
          estimatedMs: calcMs(leftLines),
        };
        const rightSeg: EpisodeSegment = {
          id: `seg-${randomUUID().slice(0, 8)}`,
          firstLineId: rightLines[0].id,
          lastLineId: rightLines[rightLines.length - 1].id,
          firstPosition: lineIdx + 1,
          lastPosition: targetSeg.lastPosition,
          lineIds: rightLines.map((l) => l.id),
          reason: '手动拆分的独立表演段',
          carryIn: targetSeg.carryIn,
          sceneSound: targetSeg.sceneSound,
          lockedBefore: true,
          estimatedMs: calcMs(rightLines),
          recording: null,
        };
        nextSegments = [...current.segments.slice(0, segIdx), leftSeg, rightSeg, ...current.segments.slice(segIdx + 1)];
      }

      transaction(db, () => {
        const bookRev = Number(db.prepare('SELECT book_rev FROM works WHERE id = ?').get(input.workId)?.book_rev ?? 0);
        insertPublishedScriptInTx(db, {
          workId: input.workId,
          episodeId: input.episodeId,
          sourceRev: current.episode.sourceRev!,
          bookRev,
          mode: current.episode.mode,
          context: current.context ?? { schemaVersion: 1, intro: '', sceneNotes: {} },
          scenes: current.scenes,
          lines: current.lines,
          segments: nextSegments,
          fitLimits: input.fitLimits,
          soundCues: current.soundCues,
          activityKind: 'production',
        });
      });

      const refreshed = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
      if (!refreshed) throw new WorkError('单集已不存在。');
      return { detail: refreshed, previousScriptRev: input.baseScriptRev };
    },

    async updateSegmentSound(rawInput: UpdateSegmentSoundInput): Promise<EpisodeScriptMutationResult> {
      const parsed = updateSegmentSoundSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new WorkError(parsed.error.issues[0]?.message || '场景声音参数无效。');
      }
      const input = parsed.data;
      const current = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
      if (!current || current.episode.scriptRev === null || current.episode.sourceRev === null) {
        throw new WorkError('当前单集尚未准备好剧本。');
      }
      if (current.episode.scriptRev !== input.baseScriptRev) {
        throw new WorkError('剧本版本已更新，请刷新后重试。');
      }
      if (!current.segments.some((s) => s.id === input.segmentId)) {
        throw new WorkError('未找到对应的连录段。');
      }

      const normalizedSound = input.sceneSound?.trim() || null;
      const nextSegments = current.segments.map((seg) =>
        seg.id === input.segmentId ? { ...seg, sceneSound: normalizedSound } : seg
      );

      transaction(db, () => {
        const bookRev = Number(db.prepare('SELECT book_rev FROM works WHERE id = ?').get(input.workId)?.book_rev ?? 0);
        insertPublishedScriptInTx(db, {
          workId: input.workId,
          episodeId: input.episodeId,
          sourceRev: current.episode.sourceRev!,
          bookRev,
          mode: current.episode.mode,
          context: current.context ?? { schemaVersion: 1, intro: '', sceneNotes: {} },
          scenes: current.scenes,
          lines: current.lines,
          segments: nextSegments,
          soundCues: current.soundCues,
          activityKind: 'production',
        });
      });

      const refreshed = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
      if (!refreshed) throw new WorkError('单集已不存在。');
      return { detail: refreshed, previousScriptRev: input.baseScriptRev };
    },

    async skipPendingCues(rawInput: SkipPendingCuesInput): Promise<EpisodeScriptMutationResult> {
      const parsed = skipPendingCuesSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new WorkError(parsed.error.issues[0]?.message || '略过待匹配素材参数无效。');
      }
      const input = parsed.data;
      const current = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
      if (!current || current.episode.scriptRev === null || current.episode.sourceRev === null) {
        throw new WorkError('当前单集尚未准备好剧本。');
      }
      if (current.episode.scriptRev !== input.baseScriptRev) {
        throw new WorkError('剧本版本已更新，请刷新后重试。');
      }
      const generate = input.generateCueIds && new Set(input.generateCueIds);
      const unresolved = current.soundCues.filter(c=>c.decision==='pending'&&!c.autoGenerate);
      if(generate && unresolved.filter(c=>c.kind!=='bgm'&&generate.has(c.id)).length!==generate.size)
        throw new WorkError('音效已变更，请刷新后重新选择。');
      if(!unresolved.length)return {detail:current,previousScriptRev:input.baseScriptRev};
      const nextCues = current.soundCues.map(cue=> {
        if(cue.decision!=='pending'||cue.autoGenerate)return cue;
        if(generate)return generate.has(cue.id)?{...cue,autoGenerate:true}:cue;
        return {...cue,decision:'skipped' as const,assetId:null};
      });

      transaction(db, () => {
        const bookRev = Number(db.prepare('SELECT book_rev FROM works WHERE id = ?').get(input.workId)?.book_rev ?? 0);
        insertPublishedScriptInTx(db, {
          workId: input.workId,
          episodeId: input.episodeId,
          sourceRev: current.episode.sourceRev!,
          bookRev,
          mode: current.episode.mode,
          context: current.context ?? { schemaVersion: 1, intro: '', sceneNotes: {} },
          scenes: current.scenes,
          lines: current.lines,
          segments: current.segments,
          soundCues: nextCues,
          activityKind: 'production',
        });
      });

      const refreshed = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
      if (!refreshed) throw new WorkError('单集已不存在。');
      return { detail: refreshed, previousScriptRev: input.baseScriptRev };
    },

    planSegmentTrial: (rawInput: PlanSegmentTrialInput): Promise<PlanSegmentTrialResult> =>
      production.planSegmentTrial(rawInput),

    confirmSegmentTrial: (rawInput: ConfirmSegmentTrialInput): Promise<ConfirmSegmentTrialResult> =>
      production.confirmSegmentTrial(rawInput),

    cancelTrialQuote: (rawInput: CancelTrialQuoteInput): boolean => production.cancelTrialQuote(rawInput),

    readSegmentAudio: (rawInput: ReadSegmentAudioInput): Promise<Uint8Array> =>
      production.readSegmentAudio(rawInput),

    planEpisodeProduce: (rawInput: PlanEpisodeProduceInput): Promise<PlanEpisodeProduceResult> =>
      production.planEpisodeProduce(rawInput),

    confirmEpisodeProduce: (
      rawInput: ConfirmEpisodeProduceInput,
      onProgress: (event: EpisodeProduceProgress) => void
    ): Promise<ConfirmEpisodeProduceResult> => production.confirmEpisodeProduce(rawInput, onProgress),

    cancelProduceQuote: (rawInput: CancelProduceQuoteInput): boolean => production.cancelProduceQuote(rawInput),

    recover: input => production.recover(input),
    readMixAudio: (rawInput: ReadMixAudioInput): Promise<Uint8Array> => production.readMixAudio(rawInput),

    exportMix: (rawInput: ExportMixInput): Promise<ExportMixResult> =>
      exportEpisodeMix(db, rawInput, (workId, episodeId) => readEpisodeDetailInternal(db, workId, episodeId)),
  };
};
