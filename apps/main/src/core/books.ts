import { taskStatus } from '@/core/task-status';
import { lookupPublishedBook } from './book-search';
import { productionText } from '@foleystage/shared';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type {
  AgentUsage,
  ApplyCastInput,
  BookPlanPart,
  ConfirmBookPlanInput,
  ConfirmBookPlanResult,
  CreateEpisodeFromPlanInput,
  CreateEpisodeFromPlanResult,
  DraftCastCharacter,
  ImportBookInput,
  ImportBookResult,
  ResearchBookInput,
  ResearchBookResult,
  StoryAcceptInput,
  StoryDiscussInput,
  StoryDiscussResult,
  StoryStopInput,
  UpdateReadingPlanInput,
  WorkBookManuscript,
  WorkDefaultMode,
  WorkDetail,
  WorkStoryMessage,
} from '@foleystage/shared';
import { eventSchema } from '@/agent/protocol';
import { transaction } from '@/core/database';
import type { SettingsService } from '@/core/settings-service';
import { SettingsError } from '@/core/settings-validation';
import { WorkError, detectManagedImage, getWorkDetail, rootOf } from '@/core/works';
import { SpeechError, storeCover, unlinkManagedFile } from '@/speech/files';
import type { AgentTask, ChatConnection, Receipt, WorkerLike } from '@/types';
import { applyDraftCastInTx, syncWorkBookMdCopy } from './book-archive';
import { detectManuscriptKind, extractJsonPayload, suggestEpisodeTitleFromBody } from './episode-prepare-helpers';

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

const planPartInputSchema = z
  .strictObject({
    startOffset: z.number().int().min(0),
    endOffset: z.number().int().positive(),
    title: z.string().trim().min(1, '分集标题不能为空。').max(120),
    excluded: z.boolean().optional().default(false),
    episodeId: idSchema.nullish(),
  })
  .refine((p) => p.endOffset > p.startOffset, '分集起止偏移无效。');

const importBookSchema = z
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
    mode: modeSchema,
    manuscriptText: z
      .string()
      .refine((v) => v.trim().length > 0, '请导入非空的整本原稿。')
      .refine((v) => v.length <= 20_000_000, '整本原稿超出长度上限。'),
    fileName: z.string().trim().max(256).optional().default(''),
    action: z.enum(['skip', 'first', 'confirm']),
    parts: z.array(planPartInputSchema).min(1, '至少需要保留一个分集选段。').max(5000),
    cast: z.array(draftCastSchema).max(120).optional(),
  })
  .refine((data) => Boolean(data.workId) !== Boolean(data.work), '整本导入须指定已有作品或提供新作品资料。');

const confirmBookPlanSchema = z.strictObject({
  operationId: idSchema.optional(),
  workId: idSchema,
  manuscriptId: idSchema,
  parts: z.array(planPartInputSchema).min(1).max(5000),
  cast: z.array(draftCastSchema).max(120).optional(),
});

const updateReadingPlanSchema = z.strictObject({
  workId: idSchema,
  manuscriptId: idSchema,
  parts: z.array(planPartInputSchema).min(1).max(5000),
});

const createEpisodeFromPlanSchema = z.strictObject({
  operationId: idSchema.optional(),
  workId: idSchema,
  manuscriptId: idSchema,
  startOffset: z.number().int().min(0),
});

const applyCastSchema = z.strictObject({
  workId: idSchema,
  cast: z.array(draftCastSchema).min(1).max(120),
});

const researchBookSchema = z.strictObject({
  operationId: idSchema,
  title: z.string().trim().min(1, '请先填写作品名称。').max(120),
  author: z.string().trim().min(1, '请先补充作者姓名，避免搜到同名作品。').max(120),
  providerId: idSchema.optional(),
  model: idSchema.optional(),
  effort: z.enum(['off', 'on', 'low', 'medium', 'high', 'xhigh', 'max']).nullish(),
});

const storyDiscussSchema = z.strictObject({
  operationId: idSchema,
  workId: idSchema,
  baseBookRev: z.number().int().min(0),
  request: z.string().trim().min(1, '请输入想与 AI 编剧讨论或调整的内容。').max(4000),
  currentDraftMd: z.string().max(200_000).nullish(),
  providerId: idSchema.optional(),
  model: idSchema.optional(),
  effort: z.enum(['off', 'on', 'low', 'medium', 'high', 'xhigh', 'max']).nullish(),
});

const storyStopSchema = z.strictObject({
  workId: idSchema,
  operationId: idSchema.optional(),
});

const storyAcceptSchema = z.strictObject({
  workId: idSchema,
  baseBookRev: z.number().int().min(0),
  outlineMd: z.string().trim().min(1, '故事档案内容不能为空。').max(200_000),
});

const researchOutputSchema = z.object({
  found: z.boolean(),
  summary: z.string().default(''),
  outlineMd: z.string().default(''),
  sourceNote: z.string().default(''),
});

const storyOutputSchema = z.object({
  reply: z.string().trim().min(1),
  draftOutlineMd: z.string().nullable().optional().default(null),
});

const emptyUsage = (): AgentUsage => ({ knownTokens: 0, missing: 0, calls: 0, tools: 0 });

/**
 * 严格校验整本分集列表：按 startOffset 升序、互不重叠、严格落在 [0, bodyLen] 内。
 */
const validateAndSortParts = (
  parts: ReadonlyArray<{ startOffset: number; endOffset: number; title: string; excluded?: boolean; episodeId?: string | null }>,
  bodyLen: number
): Array<{ startOffset: number; endOffset: number; title: string; excluded: boolean; episodeId: string | null }> => {
  const sorted = [...parts]
    .map((p) => ({
      startOffset: p.startOffset,
      endOffset: p.endOffset,
      title: p.title.trim() || '未命名',
      excluded: Boolean(p.excluded),
      episodeId: p.episodeId ?? null,
    }))
    .sort((a, b) => a.startOffset - b.startOffset);

  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];
    if (cur.startOffset < 0 || cur.endOffset > bodyLen || cur.endOffset <= cur.startOffset) {
      throw new WorkError('分集原稿偏移超出整本范围，请重新核对分集。');
    }
    if (i > 0 && cur.startOffset < sorted[i - 1].endOffset) {
      throw new WorkError('分集范围存在重叠，请重新核对分集边界。');
    }
  }
  return sorted;
};

/**
 * 复用独立执行子进程运行单轮 JSON 任务（供联网查书 research 与故事档案 AI 编剧 story 使用）。
 */
const runSingleWorkerJson = (
  launchWorker: () => WorkerLike,
  connection: ChatConnection,
  kind: 'research' | 'story',
  context: string,
  signal: AbortSignal,
  timeoutMs: number
): Promise<
  | { ok: true; text: string; receipt: Receipt }
  | { ok: false; code: 'AUTH' | 'LIMIT' | 'NETWORK' | 'TIMEOUT' | 'INVALID_OUTPUT' | 'STOP' | 'BUDGET' }
> =>
  new Promise((resolve) => {
    let settled = false;
    let lastReceipt: Receipt = { input: null, output: null, total: null, requestId: null };
    const finish = (
      result:
        | { ok: true; text: string; receipt: Receipt }
        | { ok: false; code: 'AUTH' | 'LIMIT' | 'NETWORK' | 'TIMEOUT' | 'INVALID_OUTPUT' | 'STOP' | 'BUDGET' }
    ) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      try {
        worker.kill();
      } catch {
        /* 忽略已退出进程 */
      }
      resolve(result);
    };

    const worker = launchWorker();
    const onAbort = () => {
      try {
        worker.postMessage({ type: 'stop' });
      } catch {
        /* 忽略 */
      }
      finish({ ok: false, code: 'STOP' });
    };
    if (signal.aborted) {
      finish({ ok: false, code: 'STOP' });
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });

    let nextUpdate=0;
    worker.on('message', (raw) => {
      if(settled) return;
      const parsed = eventSchema.safeParse(raw);
      if (!parsed.success) return;
      const ev = parsed.data;
      if(ev.type==='thinking') taskStatus('模型正在分析资料');
      if(ev.type==='delta' && Date.now()>=nextUpdate){
        taskStatus(kind==='research'?'正在整理故事档案':'正在生成大纲建议，尚未采纳');
        nextUpdate=Date.now()+500;
      }
      if (ev.type === 'receipt') {
        lastReceipt = ev.receipt;
      } else if (ev.type === 'complete') {
        taskStatus('正在核对建议');
        finish({ ok: true, text: ev.text, receipt: lastReceipt });
      } else if (ev.type === 'error') {
        const mapped =
          ev.code === 'REPEATED_TOOL'
            ? 'INVALID_OUTPUT'
            : (ev.code as 'AUTH' | 'LIMIT' | 'NETWORK' | 'TIMEOUT' | 'INVALID_OUTPUT' | 'STOP' | 'BUDGET');
        finish({ ok: false, code: mapped });
      }
    });
    worker.once('error', () => finish({ ok: false, code: 'NETWORK' }));
    worker.once('exit', () => {
      if (!settled) finish({ ok: false, code: signal.aborted ? 'STOP' : 'NETWORK' });
    });

    const task: AgentTask = {
      type: 'start',
      connection: {
        provider: connection.provider,
        model: connection.model,
        effort: connection.effort,
        baseUrl: connection.baseUrl,
        apiKey: connection.apiKey,
        proxyUrl: connection.proxyUrl,
      },
      kind,
      context,
      budget: { steps: 1, tools: 0, tokens: kind === 'story' ? 96000 : 32000, timeout: timeoutMs },
    };
    worker.postMessage(task);
  });

const readBookManuscriptById = (db: DatabaseSync, workId: string, manuscriptId: string): WorkBookManuscript | null => {
  const m = db
    .prepare(
      `SELECT id, work_id, kind, title, file_name, body, pending_review, created_at
       FROM manuscripts WHERE work_id = ? AND id = ? AND import_scope = 'book'`
    )
    .get(workId, manuscriptId);
  if (!m) return null;

  const parts: BookPlanPart[] = db
    .prepare(
      `SELECT start_offset, end_offset, title, excluded, episode_id
       FROM reading_plan
       WHERE work_id = ? AND manuscript_id = ?
       ORDER BY start_offset ASC`
    )
    .all(workId, manuscriptId)
    .map((p) => ({
      startOffset: Number(p.start_offset),
      endOffset: Number(p.end_offset),
      title: String(p.title),
      excluded: Boolean(p.excluded),
      episodeId: p.episode_id === null ? null : String(p.episode_id),
    }));

  return {
    id: String(m.id),
    workId: String(m.work_id),
    kind: String(m.kind) as 'prose' | 'script' | 'mixed',
    title: String(m.title),
    fileName: String(m.file_name ?? ''),
    body: String(m.body),
    pendingReview: Boolean(m.pending_review),
    createdAtMs: Number(m.created_at),
    parts,
  };
};

/**
 * 读取作品下所有整本原稿及分集目录（供作品空间待确认横幅与「原稿目录」使用）。
 */
export const getWorkManuscriptsList = (db: DatabaseSync, rawWorkId: string): WorkBookManuscript[] => {
  const workId = idSchema.parse(rawWorkId);
  const ids = db
    .prepare("SELECT id FROM manuscripts WHERE work_id = ? AND import_scope = 'book' ORDER BY created_at DESC, rowid DESC")
    .all(workId)
    .map((r) => String(r.id));

  const out: WorkBookManuscript[] = [];
  for (const id of ids) {
    const item = readBookManuscriptById(db, workId, id);
    if (item) out.push(item);
  }
  return out;
};

/**
 * 执行整本导入（支持暂时跳过、仅做首段、确认按全目录勾选预建未开始剧集），支持幂等去重与封面原子落盘。
 */
export const importWorkBook = async (
  db: DatabaseSync,
  rawInput: ImportBookInput,
  verifyImage?: (bytes: Buffer) => void
): Promise<ImportBookResult> => {
  const parsed = importBookSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new WorkError(parsed.error.issues[0]?.message || '整本导入资料无效，请检查后重试。');
  }
  const input = parsed.data;
  const parts = validateAndSortParts(input.parts, input.manuscriptText.length);
  const selectedParts = parts.filter((p) => !p.excluded);
  if (input.action !== 'skip' && selectedParts.length === 0) {
    throw new WorkError('请至少勾选一集后再继续。');
  }

  const root = rootOf(db);
  const opHash = digest({
    workId: input.workId ?? null,
    workTitle: input.work?.title ?? null,
    action: input.action,
    mode: input.mode,
    manuscriptHash: digest(input.manuscriptText),
    parts: parts.map((p) => [p.startOffset, p.endOffset, p.title, p.excluded]),
  });

  const opKind = input.work ? 'create_work' : 'confirm_plan';
  if (input.operationId) {
    const existing = db
      .prepare('SELECT kind, input_hash, result_json FROM operation_results WHERE operation_id = ?')
      .get(input.operationId);
    if (existing) {
      if (existing.kind !== opKind || existing.input_hash !== opHash) {
        throw new WorkError('重复的操作编号与提交内容不一致，请重新提交。');
      }
      return JSON.parse(String(existing.result_json)) as ImportBookResult;
    }
  }

  let coverAssetId: string | null = null;
  let storedNewCover = false;
  if (input.work?.cover) {
    const buffer = Buffer.from(input.work.cover);
    const { ext } = detectManagedImage(buffer);
    verifyImage?.(buffer);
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

  let result: ImportBookResult;
  let syncedOutlineMd: string | null = null;
  try {
    result = transaction(db, () => {
      const now = Date.now();
      let workId = input.workId ?? '';

      if (input.work) {
        workId = randomUUID();
        // 即使跳过 AI 或离线，也能从用户已提供的材料建立可追溯的开篇档案。
        const openingParts = (selectedParts.length ? selectedParts : parts).slice(0, 3);
        const excerpts = openingParts.map(part => productionText(input.manuscriptText.slice(part.startOffset, Math.min(part.endOffset, part.startOffset + 1800))).slice(0, 360));
        const titles = openingParts.map(part => part.title).filter(Boolean);
        const initialOutline = [
          input.work.outlineMd?.trim(),
          input.work.synopsis?.trim() && !input.work.outlineMd?.includes(input.work.synopsis.trim()) ? '## 作品简介\n\n' + input.work.synopsis.trim() : '',
          titles.length ? '## 开篇目录\n\n' + titles.join(' · ') : '',
          !input.work.outlineMd?.trim() && excerpts.some(Boolean) ? '## 开篇原稿摘录\n\n' + excerpts.filter(Boolean).map(s => '> ' + s.replace(/\r?\n/g, '\n> ')).join('\n\n') : '',
        ].filter(Boolean).join('\n\n') || null;
        syncedOutlineMd = initialOutline;
        const initialBookRev = initialOutline ? 1 : 0;
        db.prepare(
          `INSERT INTO works(id, origin, default_mode, title, author, cover_asset_id, synopsis, outline_md, created_at, updated_at, book_rev, book_evidence_json)
           VALUES (?, 'imported', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
          initialBookRev,
          JSON.stringify({schemaVersion: 1, provisional: !input.work.outlineMd?.trim()})
        );
        if (initialOutline) {
          db.prepare(
            `INSERT INTO story_notes(work_id, id, kind, body, book_rev, updated_at)
             VALUES (?, ?, 'outline', ?, 1, ?)`
          ).run(workId, randomUUID(), initialOutline, now);
        }
      } else {
        const exists = db.prepare('SELECT id FROM works WHERE id = ?').get(workId);
        if (!exists) throw new WorkError('目标作品不存在或已被删除。');
      }

      if (input.cast?.length) {
        applyDraftCastInTx(db, workId, input.cast);
      }

      const manuscriptId = randomUUID();
      const pendingReview = input.action === 'skip' ? 1 : 0;
      const msTitle = input.fileName || input.work?.title || '整本原稿';
      const kind = detectManuscriptKind(input.manuscriptText);

      db.prepare(
        `INSERT INTO manuscripts(work_id, id, kind, title, import_scope, file_name, body, pending_review, created_at)
         VALUES (?, ?, ?, ?, 'book', ?, ?, ?, ?)`
      ).run(workId, manuscriptId, kind, msTitle, input.fileName || null, input.manuscriptText, pendingReview, now);

      let nextEpNumber =
        Number(db.prepare('SELECT coalesce(max(number), 0) AS n FROM episodes WHERE work_id = ?').get(workId)?.n ?? 0) +
        1;
      const createdEpisodeIds: string[] = [];

      const insPlan = db.prepare(
        `INSERT INTO reading_plan(work_id, manuscript_id, start_offset, end_offset, title, episode_id, excluded)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      const insEp = db.prepare(
        `INSERT INTO episodes(work_id, id, number, title, mode, script_rev, updated_at, last_edited_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`
      );
      const insSource = db.prepare(
        `INSERT INTO sources(work_id, episode_id, rev, manuscript_id, start_offset, end_offset, created_at)
         VALUES (?, ?, 1, ?, ?, ?, ?)`
      );

      let firstAssigned = false;
      for (const p of parts) {
        let epId: string | null = null;
        const shouldCreate =
          !p.excluded && (input.action === 'confirm' || (input.action === 'first' && !firstAssigned));

        if (shouldCreate) {
          epId = randomUUID();
          const epTitle =
            p.title.trim() || suggestEpisodeTitleFromBody(input.manuscriptText.slice(p.startOffset, p.endOffset), `第 ${nextEpNumber} 集`);
          // 批量预建集保持 last_edited_at = NULL（不点亮足迹、不把首页卡片切为「继续制作」）；仅做首段直接进入制作
          const lastEditedAt = input.action === 'first' ? now : null;
          insEp.run(workId, epId, nextEpNumber++, epTitle, input.mode, now, lastEditedAt);
          insSource.run(workId, epId, manuscriptId, p.startOffset, p.endOffset, now);
          createdEpisodeIds.push(epId);
          firstAssigned = true;
        }

        insPlan.run(workId, manuscriptId, p.startOffset, p.endOffset, p.title, epId, p.excluded ? 1 : 0);
      }

      db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(now, workId);

      const out: ImportBookResult = {
        workId,
        manuscriptId,
        createdEpisodeIds,
        firstEpisodeId: createdEpisodeIds[0] ?? null,
        pendingReview: pendingReview === 1,
      };
      if (input.operationId) {
        db.prepare(
          `INSERT INTO operation_results(operation_id, kind, input_hash, work_id, result_json)
           VALUES (?, ?, ?, ?, ?)`
        ).run(input.operationId, opKind, opHash, workId, JSON.stringify({ schemaVersion: 1, ...out }));
      }
      return out;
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
    await syncWorkBookMdCopy(root, result.workId, syncedOutlineMd);
  }
  return result;
};

/**
 * 从作品空间恢复并确认待处理分集目录（幂等防连点，从已有集数后顺延编号，复用既有阵容，绝不批量改编/合成）。
 */
export const confirmWorkBookPlan = async (
  db: DatabaseSync,
  rawInput: ConfirmBookPlanInput
): Promise<ConfirmBookPlanResult> => {
  const parsed = confirmBookPlanSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new WorkError(parsed.error.issues[0]?.message || '分集目录参数无效。');
  }
  const input = parsed.data;
  const msRow = db
    .prepare("SELECT body, pending_review FROM manuscripts WHERE work_id = ? AND id = ? AND import_scope = 'book'")
    .get(input.workId, input.manuscriptId);
  if (!msRow) throw new WorkError('未找到待确认的整本原稿。');

  const body = String(msRow.body);
  const parts = validateAndSortParts(input.parts, body.length);
  const selectedNew = parts.filter((p) => !p.excluded && !p.episodeId);
  if (selectedNew.length === 0 && !parts.some((p) => p.episodeId)) {
    throw new WorkError('请至少勾选一集后再确认分集。');
  }

  const opHash = digest({
    workId: input.workId,
    manuscriptId: input.manuscriptId,
    parts: parts.map((p) => [p.startOffset, p.endOffset, p.title, p.excluded]),
  });

  if (input.operationId) {
    const existing = db
      .prepare('SELECT kind, input_hash, result_json FROM operation_results WHERE operation_id = ?')
      .get(input.operationId);
    if (existing) {
      if (existing.kind !== 'confirm_plan' || existing.input_hash !== opHash) {
        throw new WorkError('重复的操作编号与提交内容不一致，请刷新重试。');
      }
      const saved = JSON.parse(String(existing.result_json)) as { createdEpisodeIds: string[] };
      const work = await getWorkDetail(db, input.workId);
      if (!work) throw new WorkError('作品已不存在。');
      return { work, createdEpisodeIds: saved.createdEpisodeIds };
    }
  }

  const createdEpisodeIds = transaction(db, () => {
    const now = Date.now();
    const workRow = db.prepare('SELECT default_mode FROM works WHERE id = ?').get(input.workId);
    if (!workRow) throw new WorkError('作品已不存在。');
    const defaultMode = String(workRow.default_mode) as WorkDefaultMode;

    // 确认前如已被其他入口确认（防并发连点无 operationId）
    const curMs = db
      .prepare('SELECT pending_review FROM manuscripts WHERE work_id = ? AND id = ?')
      .get(input.workId, input.manuscriptId);
    if (!curMs || Number(curMs.pending_review) === 0) {
      return [] as string[];
    }

    if (input.cast?.length) {
      applyDraftCastInTx(db, input.workId, input.cast);
    }

    // 保留所有已关联剧集的区间，仅清除未使用的草案区间后重插
    const usedByStart = new Map(
      db
        .prepare(
          'SELECT start_offset, end_offset, episode_id FROM reading_plan WHERE work_id = ? AND manuscript_id = ? AND episode_id IS NOT NULL'
        )
        .all(input.workId, input.manuscriptId)
        .map((r) => [Number(r.start_offset), { endOffset: Number(r.end_offset), episodeId: String(r.episode_id) }])
    );
    db.prepare('DELETE FROM reading_plan WHERE work_id = ? AND manuscript_id = ? AND episode_id IS NULL').run(
      input.workId,
      input.manuscriptId
    );

    let nextEpNumber =
      Number(db.prepare('SELECT coalesce(max(number), 0) AS n FROM episodes WHERE work_id = ?').get(input.workId)?.n ?? 0) +
      1;
    const created: string[] = [];

    const insPlan = db.prepare(
      `INSERT INTO reading_plan(work_id, manuscript_id, start_offset, end_offset, title, episode_id, excluded)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    const insEp = db.prepare(
      `INSERT INTO episodes(work_id, id, number, title, mode, script_rev, updated_at, last_edited_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, NULL)`
    );
    const insSource = db.prepare(
      `INSERT INTO sources(work_id, episode_id, rev, manuscript_id, start_offset, end_offset, created_at)
       VALUES (?, ?, 1, ?, ?, ?, ?)`
    );

    for (const p of parts) {
      if (usedByStart.has(p.startOffset)) continue;
      let epId: string | null = null;
      if (!p.excluded) {
        epId = randomUUID();
        const epTitle =
          p.title.trim() || suggestEpisodeTitleFromBody(body.slice(p.startOffset, p.endOffset), `第 ${nextEpNumber} 集`);
        insEp.run(input.workId, epId, nextEpNumber++, epTitle, defaultMode, now);
        insSource.run(input.workId, epId, input.manuscriptId, p.startOffset, p.endOffset, now);
        created.push(epId);
      }
      insPlan.run(input.workId, input.manuscriptId, p.startOffset, p.endOffset, p.title, epId, p.excluded ? 1 : 0);
    }

    db.prepare('UPDATE manuscripts SET pending_review = 0 WHERE work_id = ? AND id = ?').run(
      input.workId,
      input.manuscriptId
    );
    db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(now, input.workId);

    if (input.operationId) {
      db.prepare(
        `INSERT INTO operation_results(operation_id, kind, input_hash, work_id, result_json)
         VALUES (?, 'confirm_plan', ?, ?, ?)`
      ).run(input.operationId, opHash, input.workId, JSON.stringify({ schemaVersion: 1, createdEpisodeIds: created }));
    }
    return created;
  });

  const work = await getWorkDetail(db, input.workId);
  if (!work) throw new WorkError('作品已不存在。');
  return { work, createdEpisodeIds };
};

/**
 * 在作品空间「原稿目录」调整未建集分集的标题、切分与合并（严禁移动或删除已建集区间）。
 */
export const updateWorkReadingPlan = (db: DatabaseSync, rawInput: UpdateReadingPlanInput): WorkBookManuscript => {
  const parsed = updateReadingPlanSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new WorkError(parsed.error.issues[0]?.message || '分集目录修改无效。');
  }
  const input = parsed.data;
  const msRow = db
    .prepare("SELECT body FROM manuscripts WHERE work_id = ? AND id = ? AND import_scope = 'book'")
    .get(input.workId, input.manuscriptId);
  if (!msRow) throw new WorkError('未找到该整本原稿。');

  const parts = validateAndSortParts(input.parts, String(msRow.body).length);

  transaction(db, () => {
    const usedRows = db
      .prepare(
        'SELECT start_offset, end_offset, episode_id FROM reading_plan WHERE work_id = ? AND manuscript_id = ? AND episode_id IS NOT NULL'
      )
      .all(input.workId, input.manuscriptId)
      .map((r) => ({
        startOffset: Number(r.start_offset),
        endOffset: Number(r.end_offset),
        episodeId: String(r.episode_id),
      }));

    // 校验所有已建集区间边界原封不动
    for (const u of usedRows) {
      const hit = parts.find((p) => p.startOffset === u.startOffset && p.endOffset === u.endOffset);
      if (!hit) {
        throw new WorkError('已建集的分集区间边界已固定，不能移动或删除。');
      }
    }

    const usedStarts = new Set(usedRows.map((u) => u.startOffset));
    db.prepare('DELETE FROM reading_plan WHERE work_id = ? AND manuscript_id = ? AND episode_id IS NULL').run(
      input.workId,
      input.manuscriptId
    );
    const insPlan = db.prepare(
      `INSERT INTO reading_plan(work_id, manuscript_id, start_offset, end_offset, title, episode_id, excluded)
       VALUES (?, ?, ?, ?, ?, NULL, ?)`
    );
    for (const p of parts) {
      if (usedStarts.has(p.startOffset)) continue;
      insPlan.run(input.workId, input.manuscriptId, p.startOffset, p.endOffset, p.title, p.excluded ? 1 : 0);
    }
  });

  const updated = readBookManuscriptById(db, input.workId, input.manuscriptId);
  if (!updated) throw new WorkError('原稿目录读取失败。');
  return updated;
};

/**
 * 从「原稿目录」点击某分集：已有剧集直接返回原集 ID（不重复建集），未建集则事务新建并绑定分集区间。
 */
export const createWorkEpisodeFromPlan = (
  db: DatabaseSync,
  rawInput: CreateEpisodeFromPlanInput
): CreateEpisodeFromPlanResult => {
  const parsed = createEpisodeFromPlanSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new WorkError(parsed.error.issues[0]?.message || '分集参数无效。');
  }
  const input = parsed.data;

  return transaction(db, () => {
    const planRow = db
      .prepare(
        `SELECT start_offset, end_offset, title, episode_id, excluded
         FROM reading_plan WHERE work_id = ? AND manuscript_id = ? AND start_offset = ?`
      )
      .get(input.workId, input.manuscriptId, input.startOffset);
    if (!planRow) throw new WorkError('未找到该分集条目。');

    if (planRow.episode_id !== null) {
      const epId = String(planRow.episode_id);
      const epRow = db
        .prepare('SELECT number, title FROM episodes WHERE work_id = ? AND id = ? AND archived_at IS NULL')
        .get(input.workId, epId);
      if (!epRow) throw new WorkError('该分集对应的剧集已不存在。');
      return {
        workId: input.workId,
        episodeId: epId,
        episodeNumber: Number(epRow.number),
        title: String(epRow.title),
        alreadyExisted: true,
      };
    }

    const workRow = db.prepare('SELECT default_mode FROM works WHERE id = ?').get(input.workId);
    if (!workRow) throw new WorkError('作品已不存在。');
    const now = Date.now();
    const nextNumber =
      Number(db.prepare('SELECT coalesce(max(number), 0) AS n FROM episodes WHERE work_id = ?').get(input.workId)?.n ?? 0) +
      1;
    const epId = randomUUID();
    const epTitle = String(planRow.title).trim() || `第 ${nextNumber} 集`;

    db.prepare(
      `INSERT INTO episodes(work_id, id, number, title, mode, script_rev, updated_at, last_edited_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`
    ).run(input.workId, epId, nextNumber, epTitle, String(workRow.default_mode), now, now);

    db.prepare(
      `INSERT INTO sources(work_id, episode_id, rev, manuscript_id, start_offset, end_offset, created_at)
       VALUES (?, ?, 1, ?, ?, ?, ?)`
    ).run(input.workId, epId, input.manuscriptId, Number(planRow.start_offset), Number(planRow.end_offset), now);

    db.prepare(
      `UPDATE reading_plan SET excluded = 0, episode_id = ?
       WHERE work_id = ? AND manuscript_id = ? AND start_offset = ? AND episode_id IS NULL`
    ).run(epId, input.workId, input.manuscriptId, input.startOffset);

    db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(now, input.workId);

    return {
      workId: input.workId,
      episodeId: epId,
      episodeNumber: nextNumber,
      title: epTitle,
      alreadyExisted: false,
    };
  });
};

/**
 * 批量增量应用确认后的角色阵容（用于作品空间「角色管理 → 从原稿提取角色」）。
 */
export const applyWorkCast = async (db: DatabaseSync, rawInput: ApplyCastInput): Promise<WorkDetail> => {
  const parsed = applyCastSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new WorkError(parsed.error.issues[0]?.message || '角色提交资料无效。');
  }
  const input = parsed.data;
  transaction(db, () => {
    const exists = db.prepare('SELECT id FROM works WHERE id = ?').get(input.workId);
    if (!exists) throw new WorkError('作品不存在或已被删除。');
    applyDraftCastInTx(db, input.workId, input.cast);
    db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(Date.now(), input.workId);
  });
  const detail = await getWorkDetail(db, input.workId);
  if (!detail) throw new WorkError('作品已不存在。');
  return detail;
};

/**
 * 创建联网查书与故事档案 AI 编剧子服务（仅按需在主进程内部实例化）。
 */
export const createStoryAndResearchService = (
  db: DatabaseSync,
  deps: {
    lookupBook?: typeof lookupPublishedBook;
    settings?: Pick<SettingsService, 'chatConnection'>;
    launchWorker?: () => WorkerLike;
  }
): {
  stopByWork: (workId: string) => void;
  researchBook: (rawInput: ResearchBookInput) => Promise<ResearchBookResult>;
  storyHistory: (workId: string) => WorkStoryMessage[];
  storyDiscuss: (rawInput: StoryDiscussInput) => Promise<StoryDiscussResult>;
  storyStop: (rawInput: StoryStopInput) => boolean;
  storyAccept: (rawInput: StoryAcceptInput) => Promise<WorkDetail>;
} => {
  const activeStory = new Map<string, { workId: string; operationId: string; controller: AbortController }>();

  const errorMessage = (code: string): string => {
    switch (code) {
      case 'AUTH':
        return '当前聊天模型鉴权失败，请检查设置中的 API Key 与接口地址。';
      case 'LIMIT':
        return '当前模型服务限流或额度不足，请稍后重试。';
      case 'TIMEOUT':
        return '模型响应超时，请稍后重试。';
      case 'STOP':
        return '已停止本次生成，原有内容保持不变。';
      case 'INVALID_OUTPUT':
        return '模型返回格式未通过校验，原有内容未变动，请重试。';
      default:
        return '连接聊天模型服务失败，请检查网络或代理设置后重试。';
    }
  };

  return {
    stopByWork(workId: string): void {
      const running = activeStory.get(workId);
      if (running) running.controller.abort();
    },

    async researchBook(rawInput: ResearchBookInput): Promise<ResearchBookResult> {
      const parsed = researchBookSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          code: 'VALIDATION',
          message: parsed.error.issues[0]?.message || '请填写作品名称和作者后再搜索。',
        };
      }
      const input = parsed.data;
      if (!deps.settings || !deps.launchWorker) {
        return { ok: false, code: 'CONFIG', message: '尚未初始化模型服务，请前往设置配置聊天模型。' };
      }

      let config: ChatConnection;
      try {
        config = await deps.settings.chatConnection(input.providerId);
      } catch (error) {
        return {
          ok: false,
          code: 'CONFIG',
          message: error instanceof SettingsError ? error.message : '尚未配置聊天模型，请前往设置配置后重试。',
        };
      }
      if (!config.configured) {
        return { ok: false, code: 'CONFIG', message: '尚未配置聊天模型密钥，请前往设置配置后重试。' };
      }

      let evidence;
      try {
        evidence = await (deps.lookupBook ?? lookupPublishedBook)(input.title, input.author, config.proxyUrl);
      } catch {
        return { ok: false, code: 'NETWORK', message: '公开书目暂时无法访问，可稍后重查或直接导入原稿。' };
      }
      if (!evidence) return {
        ok: true, found: false, summary: '', outlineMd: '', sourceNote: '未查到书名与作者均匹配且有简介的公开书目，可直接导入原稿。',
        usage: {knownTokens:0,missing:0,calls:0,tools:0},
      };
      taskStatus('已匹配书名与作者，等待模型整理');
      const payload = JSON.stringify({ title: input.title, author: input.author, evidence });
      const ctrl = new AbortController();
      const outcome = await runSingleWorkerJson(deps.launchWorker, config, 'research', payload, ctrl.signal, 90_000);
      if (!outcome.ok) {
        const code = outcome.code === 'BUDGET' ? 'NETWORK' : outcome.code;
        return { ok: false, code, message: errorMessage(outcome.code) };
      }

      try {
        const rawJson = extractJsonPayload(outcome.text);
        const validated = researchOutputSchema.safeParse(rawJson);
        if (!validated.success) {
          return { ok: false, code: 'INVALID_OUTPUT', message: errorMessage('INVALID_OUTPUT') };
        }
        const usage: AgentUsage = {
          knownTokens: outcome.receipt.total ?? 0,
          missing: outcome.receipt.total === null ? 1 : 0,
          calls: 1,
          tools: 0,
        };
        return {
          ok: true,
          found: validated.data.found,
          summary: validated.data.found ? validated.data.summary.trim() : '',
          outlineMd: validated.data.found ? validated.data.outlineMd.trim() : '',
          sourceNote: validated.data.found ? '公开资料来源 ' + evidence.url : '检索到的公开资料不足以确认剧情。',
          usage,
        };
      } catch {
        return { ok: false, code: 'INVALID_OUTPUT', message: errorMessage('INVALID_OUTPUT') };
      }
    },

    storyHistory(rawWorkId: string): WorkStoryMessage[] {
      const workId = idSchema.parse(rawWorkId);
      return db
        .prepare(
          `SELECT id, speaker, body, created_at
           FROM conversation
           WHERE work_id = ? AND episode_id IS NULL AND scope = 'story'
           ORDER BY created_at ASC, rowid ASC`
        )
        .all(workId)
        .map((row) => ({
          id: String(row.id),
          speaker: String(row.speaker) as 'author' | 'assistant',
          body: String(row.body),
          createdAtMs: Number(row.created_at),
        }));
    },

    storyStop(rawInput: StoryStopInput): boolean {
      const parsed = storyStopSchema.safeParse(rawInput);
      if (!parsed.success) return false;
      const running = activeStory.get(parsed.data.workId);
      if (!running) return false;
      if (parsed.data.operationId && running.operationId !== parsed.data.operationId) return false;
      running.controller.abort();
      return true;
    },

    async storyDiscuss(rawInput: StoryDiscussInput): Promise<StoryDiscussResult> {
      const parsed = storyDiscussSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          state: 'failed',
          code: 'INVALID_OUTPUT',
          message: parsed.error.issues[0]?.message || '讨论参数无效。',
          usage: emptyUsage(),
        };
      }
      const input = parsed.data;
      if (activeStory.has(input.workId)) {
        return {
          state: 'failed',
          code: 'NETWORK',
          message: 'AI 编剧正在整理本轮大纲建议，请稍候或先停止当前对话。',
          usage: emptyUsage(),
        };
      }
      if (!deps.settings || !deps.launchWorker) {
        return {
          state: 'failed',
          code: 'CONFIG',
          message: '尚未初始化模型服务，请前往设置配置聊天模型。',
          usage: emptyUsage(),
        };
      }

      const workRow = db
        .prepare('SELECT id, title, author, synopsis, outline_md, book_rev FROM works WHERE id = ?')
        .get(input.workId);
      if (!workRow) {
        return { state: 'stale', code: 'STALE', message: '作品已不存在。', usage: emptyUsage() };
      }
      if (Number(workRow.book_rev) !== input.baseBookRev) {
        return {
          state: 'stale',
          code: 'STALE',
          message: '故事档案已更新，请刷新后继续讨论。',
          usage: emptyUsage(),
        };
      }

      let config: ChatConnection;
      try {
        config = await deps.settings.chatConnection(input.providerId);
      } catch (error) {
        return {
          state: 'failed',
          code: 'CONFIG',
          message: error instanceof SettingsError ? error.message : '尚未配置聊天模型，请先在设置中配置。',
          usage: emptyUsage(),
        };
      }
      if (!config.configured) {
        return {
          state: 'failed',
          code: 'CONFIG',
          message: '尚未配置聊天模型密钥，请前往设置配置。',
          usage: emptyUsage(),
        };
      }

      const characters = db
        .prepare('SELECT name, role_type, story_profile FROM characters WHERE work_id = ? ORDER BY rowid ASC LIMIT 30')
        .all(input.workId)
        .map((c) => ({
          name: String(c.name),
          roleType: String(c.role_type),
          storyProfile: String(c.story_profile ?? ''),
        }));
      const recentHistory = db
        .prepare(
          `SELECT speaker, body FROM conversation
           WHERE work_id = ? AND episode_id IS NULL AND scope = 'story'
           ORDER BY created_at DESC, rowid DESC LIMIT 8`
        )
        .all(input.workId)
        .reverse()
        .map((m) => ({ speaker: String(m.speaker), body: String(m.body) }));

      const payload = JSON.stringify({
        workTitle: String(workRow.title),
        author: String(workRow.author ?? ''),
        synopsis: String(workRow.synopsis ?? ''),
        currentOutlineMd: String(workRow.outline_md ?? ''),
        currentDraftMd: input.currentDraftMd ?? null,
        characters,
        recentHistory,
        request: input.request,
      });

      const controller = new AbortController();
      activeStory.set(input.workId, { workId: input.workId, operationId: input.operationId, controller });

      try {
        const outcome = await runSingleWorkerJson(
          deps.launchWorker,
          config,
          'story',
          payload,
          controller.signal,
          120_000
        );
        if (!outcome.ok) {
          if (outcome.code === 'STOP') {
            return { state: 'cancelled', code: 'STOP', message: errorMessage('STOP'), usage: emptyUsage() };
          }
          const code = outcome.code === 'BUDGET' ? 'NETWORK' : outcome.code;
          return { state: 'failed', code, message: errorMessage(outcome.code), usage: emptyUsage() };
        }

        const rawJson = extractJsonPayload(outcome.text);
        const validated = storyOutputSchema.safeParse(rawJson);
        if (!validated.success) {
          return {
            state: 'failed',
            code: 'INVALID_OUTPUT',
            message: errorMessage('INVALID_OUTPUT'),
            usage: emptyUsage(),
          };
        }

        // 再次检查作品仍存在且未在途中变更 book_rev
        const latestRow = db.prepare('SELECT book_rev FROM works WHERE id = ?').get(input.workId);
        if (!latestRow || Number(latestRow.book_rev) !== input.baseBookRev) {
          return {
            state: 'stale',
            code: 'STALE',
            message: '故事档案在讨论过程中已发生更新，请基于最新版继续讨论。',
            usage: emptyUsage(),
          };
        }

        // 只记录 conversation(scope='story')，绝不改动 works.outline_md 或 works.updated_at！
        const now = Date.now();
        const authorMessage: WorkStoryMessage = {
          id: randomUUID(),
          speaker: 'author',
          body: input.request,
          createdAtMs: now,
        };
        const assistantMessage: WorkStoryMessage = {
          id: randomUUID(),
          speaker: 'assistant',
          body: validated.data.reply.trim(),
          createdAtMs: now + 1,
        };

        transaction(db, () => {
          const insMsg = db.prepare(
            `INSERT INTO conversation(work_id, id, episode_id, scope, speaker, body, created_at)
             VALUES (?, ?, NULL, 'story', ?, ?, ?)`
          );
          insMsg.run(input.workId, authorMessage.id, 'author', authorMessage.body, authorMessage.createdAtMs);
          insMsg.run(input.workId, assistantMessage.id, 'assistant', assistantMessage.body, assistantMessage.createdAtMs);
        });

        const draftMd = validated.data.draftOutlineMd?.trim() || null;
        return {
          state: 'succeeded',
          authorMessage,
          assistantMessage,
          draftOutlineMd: draftMd,
          usage: {
            knownTokens: outcome.receipt.total ?? 0,
            missing: outcome.receipt.total === null ? 1 : 0,
            calls: 1,
            tools: 0,
          },
        };
      } catch {
        return {
          state: 'failed',
          code: 'INVALID_OUTPUT',
          message: errorMessage('INVALID_OUTPUT'),
          usage: emptyUsage(),
        };
      } finally {
        activeStory.delete(input.workId);
      }
    },

    async storyAccept(rawInput: StoryAcceptInput): Promise<WorkDetail> {
      const parsed = storyAcceptSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new WorkError(parsed.error.issues[0]?.message || '采纳故事档案参数无效。');
      }
      const input = parsed.data;
      const cleanOutline = input.outlineMd.trim();

      transaction(db, () => {
        const row = db.prepare('SELECT book_rev FROM works WHERE id = ?').get(input.workId);
        if (!row) throw new WorkError('作品已不存在。');
        if (Number(row.book_rev) !== input.baseBookRev) {
          throw new WorkError('故事档案已被更新，请刷新后重新核对再采纳。');
        }
        const now = Date.now();
        const nextRev = input.baseBookRev + 1;
        db.prepare('UPDATE works SET outline_md = ?, book_rev = ?, updated_at = ? WHERE id = ?').run(
          cleanOutline,
          nextRev,
          now,
          input.workId
        );
        db.prepare(
          `INSERT INTO story_notes(work_id, id, kind, body, book_rev, updated_at)
           VALUES (?, ?, 'outline', ?, ?, ?)`
        ).run(input.workId, randomUUID(), cleanOutline, nextRev, now);
      });

      await syncWorkBookMdCopy(rootOf(db), input.workId, cleanOutline);
      const detail = await getWorkDetail(db, input.workId);
      if (!detail) throw new WorkError('作品已不存在。');
      return detail;
    },
  };
};
