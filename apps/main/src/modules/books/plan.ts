import { productionText } from '@foleystage/shared';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type {
  ApplyCastInput,
  BookPlanPart,
  ConfirmBookPlanInput,
  ConfirmBookPlanResult,
  CreateEpisodeFromPlanInput,
  CreateEpisodeFromPlanResult,
  DraftCastCharacter,
  ImportBookInput,
  ImportBookResult,
  UpdateReadingPlanInput,
  WorkBookManuscript,
  WorkDefaultMode,
  WorkDetail,
} from '@foleystage/shared';
import { SpeechError } from '@/infrastructure/audio';
import { transaction } from '@/infrastructure/database';
import { storeCover, unlinkManagedFile } from '@/infrastructure/storage';
import { applyDraftCastInTx } from '@/modules/characters';
import { detectManuscriptKind, suggestEpisodeTitleFromBody } from '@/modules/director/prepare-helpers';
import { getWorkDetail } from '@/modules/works/repository';
import { detectManagedImage, rootOf, WorkError } from '@/modules/works/shared';
import { syncWorkBookMdCopy } from './archive';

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
  voiceAdvice: z
    .strictObject({ prompt: z.string().max(500), preview: z.string().max(200), usedOutline: z.boolean() })
    .optional(),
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
        speechEngine: z.enum(['qwen', 'ark'], { error: '请选择整部有声剧使用的配音引擎。' }),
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

const validateAndSortParts = (
  parts: ReadonlyArray<{
    startOffset: number;
    endOffset: number;
    title: string;
    excluded?: boolean;
    episodeId?: string | null;
  }>,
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
    .prepare(
      "SELECT id FROM manuscripts WHERE work_id = ? AND import_scope = 'book' ORDER BY created_at DESC, rowid DESC"
    )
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
    speechEngine: input.work?.speechEngine,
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
        const openingParts = (selectedParts.length ? selectedParts : parts).slice(0, 3);
        const excerpts = openingParts.map((part) =>
          productionText(
            input.manuscriptText.slice(part.startOffset, Math.min(part.endOffset, part.startOffset + 1800))
          ).slice(0, 360)
        );
        const titles = openingParts.map((part) => part.title).filter(Boolean);
        const initialOutline =
          [
            input.work.outlineMd?.trim(),
            input.work.synopsis?.trim() && !input.work.outlineMd?.includes(input.work.synopsis.trim())
              ? '## 作品简介\n\n' + input.work.synopsis.trim()
              : '',
            titles.length ? '## 开篇目录\n\n' + titles.join(' · ') : '',
            !input.work.outlineMd?.trim() && excerpts.some(Boolean)
              ? '## 开篇原稿摘录\n\n' +
                excerpts
                  .filter(Boolean)
                  .map((s) => '> ' + s.replace(/\r?\n/g, '\n> '))
                  .join('\n\n')
              : '',
          ]
            .filter(Boolean)
            .join('\n\n') || null;
        syncedOutlineMd = initialOutline;
        const initialBookRev = initialOutline ? 1 : 0;
        db.prepare(
          `INSERT INTO works(id, origin, default_mode, speech_engine, title, author, cover_asset_id, synopsis, outline_md, created_at, updated_at, book_rev, book_evidence_json)
           VALUES (?, 'imported', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          workId,
          input.work.defaultMode ?? input.mode,
          input.work.speechEngine,
          input.work.title,
          input.work.author ? input.work.author : null,
          coverAssetId,
          input.work.synopsis ? input.work.synopsis : null,
          initialOutline,
          now,
          now,
          initialBookRev,
          JSON.stringify({ schemaVersion: 1, provisional: !input.work.outlineMd?.trim() })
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
            p.title.trim() ||
            suggestEpisodeTitleFromBody(
              input.manuscriptText.slice(p.startOffset, p.endOffset),
              `第 ${nextEpNumber} 集`
            );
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

    const curMs = db
      .prepare('SELECT pending_review FROM manuscripts WHERE work_id = ? AND id = ?')
      .get(input.workId, input.manuscriptId);
    if (!curMs || Number(curMs.pending_review) === 0) {
      return [] as string[];
    }

    if (input.cast?.length) {
      applyDraftCastInTx(db, input.workId, input.cast);
    }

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
      Number(
        db.prepare('SELECT coalesce(max(number), 0) AS n FROM episodes WHERE work_id = ?').get(input.workId)?.n ?? 0
      ) + 1;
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
          p.title.trim() ||
          suggestEpisodeTitleFromBody(body.slice(p.startOffset, p.endOffset), `第 ${nextEpNumber} 集`);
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
      Number(
        db.prepare('SELECT coalesce(max(number), 0) AS n FROM episodes WHERE work_id = ?').get(input.workId)?.n ?? 0
      ) + 1;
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
