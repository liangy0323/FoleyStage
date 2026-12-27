import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkDefaultMode, WorkDetail, WorksAPI, WorkSummary } from '@foleystage/shared';
import { z } from 'zod';
import { hash, SpeechError } from '@/infrastructure/audio';
import { transaction } from '@/infrastructure/database';
import { storeCover } from '@/infrastructure/storage';
import {
  applyWorkCast,
  confirmWorkBookPlan,
  createStoryAndResearchService,
  createWorkEpisodeFromPlan,
  getWorkManuscriptsList,
  importWorkBook,
  removeWorkBookMdCopy,
  syncWorkBookMdCopy,
  updateWorkReadingPlan,
} from '@/modules/books';
import { bindWorkCharacterVoice, deleteWorkCharacter, saveWorkCharacter } from '@/modules/characters';
import type { ReclaimableManagedFile, WorksServiceOptions } from '@/types';
import { configureWorkEngine } from './engine';
import { assertNoUnsettledReceipts, deleteEpisode } from './delete-episode';
import { getWorkDetail, listWorks } from './repository';
import {
  checkRoot,
  collectUnreferencedAssetsInTx,
  detectManagedImage,
  formatZodError,
  imageBytesSchema,
  nonEmptyText,
  optionalText,
  rootOf,
  unlinkReclaimableFiles,
  WorkError,
  workIdSchema,
} from './shared';

const defaultModeSchema = z.enum(['adapt', 'faithful', 'script']);

const createWorkSchema = z.strictObject({
  operationId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .refine((value) => !value.includes('\0'))
    .optional(),
  title: nonEmptyText(120, '作品名称'),
  author: optionalText(120, '作者名称').optional(),
  synopsis: optionalText(2000, '作品简介').optional(),
  defaultMode: defaultModeSchema.optional(),
  speechEngine: z.enum(['qwen', 'ark'], { error: '请选择整部有声剧使用的配音引擎。' }),
  cover: imageBytesSchema.nullish(),
  outlineMd: optionalText(200_000, '故事档案').optional(),
});

const updateWorkSchema = z.strictObject({
  id: workIdSchema,
  title: nonEmptyText(120, '作品名称').optional(),
  author: optionalText(120, '作者名称').optional(),
  synopsis: optionalText(2000, '作品简介').optional(),
  cover: imageBytesSchema.nullish(),
});

/**
 * 构造正式作品服务，封装建剧、只读详情、编辑资料、角色与音色绑定、整本导入与安全级联删除。
 */
export const createWorksService = (db: DatabaseSync, options?: WorksServiceOptions): WorksAPI => {
  const storyService = createStoryAndResearchService(db, {
    lookupBook: options?.lookupBook,
    settings: options?.settings,
    launchWorker: options?.launchWorker,
  });

  const requireWorkDetail = async (workId: string): Promise<WorkDetail> => {
    const detail = await getWorkDetail(db, workId);
    if (!detail) {
      throw new WorkError('作品已不存在，请刷新列表。');
    }
    return detail;
  };

  return {
    async list(): Promise<WorkSummary[]> {
      return listWorks(db);
    },

    async get(rawId: string): Promise<WorkDetail | null> {
      const parsed = workIdSchema.safeParse(rawId);
      if (!parsed.success) throw formatZodError(parsed.error, '作品标识无效。');
      return getWorkDetail(db, parsed.data);
    },

    async create(rawInput): Promise<WorkDetail> {
      const parsed = createWorkSchema.safeParse(rawInput);
      if (!parsed.success) throw formatZodError(parsed.error, '作品资料格式无效，请检查后重试。');
      const input = parsed.data;

      const root = rootOf(db);
      let coverAssetId: string | null = null;
      if (input.cover) {
        const buffer = Buffer.from(input.cover);
        const { ext } = detectManagedImage(buffer);
        try {
          coverAssetId = await storeCover(db, root, buffer, ext);
        } catch (error) {
          if (error instanceof SpeechError) throw new WorkError(error.message, { cause: error });
          throw error;
        }
      }

      const author = input.author ? input.author : null;
      const synopsis = input.synopsis ? input.synopsis : null;
      const defaultMode: WorkDefaultMode = input.defaultMode ?? 'adapt';
      const initialOutline = input.outlineMd?.trim() ? input.outlineMd.trim() : null;
      const initialBookRev = initialOutline ? 1 : 0;
      const inputDigest = hash({
        title: input.title,
        author,
        synopsis,
        defaultMode,
        speechEngine: input.speechEngine,
        coverAssetId,
        initialOutline,
      });

      let createdWorkId: string;
      try {
        createdWorkId = transaction(db, () => {
          checkRoot(db, root);

          if (input.operationId) {
            const existing = db
              .prepare('SELECT kind, input_hash, work_id FROM operation_results WHERE operation_id = ?')
              .get(input.operationId);
            if (existing) {
              if (existing.kind !== 'create_work' || existing.input_hash !== inputDigest) {
                throw new WorkError('重复的操作编号与提交内容不一致，请重新提交。');
              }
              return String(existing.work_id);
            }
          }

          const workId = randomUUID();
          const now = Date.now();
          db.prepare(
            `INSERT INTO works(id, origin, default_mode, speech_engine, title, author, cover_asset_id, synopsis, outline_md, created_at, updated_at, book_rev, book_evidence_json)
             VALUES(?, 'imported', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{"schemaVersion":1}')`
          ).run(
            workId,
            defaultMode,
            input.speechEngine,
            input.title,
            author,
            coverAssetId,
            synopsis,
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

          const narrator = db
            .prepare("SELECT id FROM characters WHERE work_id = ? AND id = 'narrator' AND role_type = 'narrator'")
            .get(workId);
          if (!narrator) {
            throw new WorkError('初始化作品默认旁白失败，本次创建已回滚。');
          }

          if (input.operationId) {
            db.prepare(
              `INSERT INTO operation_results(operation_id, kind, input_hash, work_id, result_json)
               VALUES(?, 'create_work', ?, ?, ?)`
            ).run(input.operationId, inputDigest, workId, JSON.stringify({ schemaVersion: 1, workId }));
          }

          return workId;
        });
      } catch (error) {
        if (coverAssetId) {
          try {
            const orphans = transaction(db, () => collectUnreferencedAssetsInTx(db, root, [coverAssetId]));
            await unlinkReclaimableFiles(orphans);
          } catch {
            // 保留原始写入错误，不覆盖故障原因。
          }
        }
        throw error;
      }

      if (initialOutline) {
        await syncWorkBookMdCopy(root, createdWorkId, initialOutline);
      }

      const detail = await getWorkDetail(db, createdWorkId);
      if (!detail) {
        throw new WorkError('作品创建后未能读取最新资料，请刷新列表核对。');
      }
      return detail;
    },

    async configureEngine(input) {
      return requireWorkDetail(configureWorkEngine(db, input));
    },

    async update(rawInput): Promise<WorkDetail> {
      const parsed = updateWorkSchema.safeParse(rawInput);
      if (!parsed.success) throw formatZodError(parsed.error, '作品资料格式无效，请检查后重试。');
      const input = parsed.data;

      const currentRow = db
        .prepare('SELECT id, title, author, synopsis, cover_asset_id FROM works WHERE id = ?')
        .get(input.id);
      if (!currentRow) {
        throw new WorkError('未找到该作品，可能已被删除。');
      }

      const root = rootOf(db);
      let nextCoverAssetId: string | null | undefined;
      if (input.cover === null) {
        nextCoverAssetId = null;
      } else if (input.cover !== undefined) {
        const buffer = Buffer.from(input.cover);
        const { ext } = detectManagedImage(buffer);
        try {
          nextCoverAssetId = await storeCover(db, root, buffer, ext);
        } catch (error) {
          if (error instanceof SpeechError) throw new WorkError(error.message, { cause: error });
          throw error;
        }
      }

      let reclaimFiles: ReclaimableManagedFile[];
      try {
        reclaimFiles = transaction(db, () => {
          checkRoot(db, root);

          const latest = db
            .prepare('SELECT id, title, author, synopsis, cover_asset_id FROM works WHERE id = ?')
            .get(input.id);
          if (!latest) {
            throw new WorkError('未找到该作品，可能已被删除。');
          }

          const prevTitle = String(latest.title);
          const prevAuthor = latest.author === null ? null : String(latest.author);
          const prevSynopsis = latest.synopsis === null ? null : String(latest.synopsis);
          const prevCoverId = latest.cover_asset_id === null ? null : String(latest.cover_asset_id);

          const nextTitle = input.title ?? prevTitle;
          const nextAuthor = input.author === undefined ? prevAuthor : input.author || null;
          const nextSynopsis = input.synopsis === undefined ? prevSynopsis : input.synopsis || null;
          const resolvedCoverId = nextCoverAssetId === undefined ? prevCoverId : nextCoverAssetId;

          const changed =
            nextTitle !== prevTitle ||
            nextAuthor !== prevAuthor ||
            nextSynopsis !== prevSynopsis ||
            resolvedCoverId !== prevCoverId;

          if (!changed) {
            return [] as ReclaimableManagedFile[];
          }

          const result = db
            .prepare(
              `UPDATE works
               SET title = ?, author = ?, synopsis = ?, cover_asset_id = ?, updated_at = ?
               WHERE id = ?`
            )
            .run(nextTitle, nextAuthor, nextSynopsis, resolvedCoverId, Date.now(), input.id);

          if (result.changes !== 1) {
            throw new WorkError('作品信息保存失败，请刷新后重试。');
          }

          if (prevCoverId && prevCoverId !== resolvedCoverId) {
            return collectUnreferencedAssetsInTx(db, root, [prevCoverId]);
          }
          return [] as ReclaimableManagedFile[];
        });
      } catch (error) {
        if (nextCoverAssetId) {
          try {
            const orphans = transaction(db, () => collectUnreferencedAssetsInTx(db, root, [nextCoverAssetId]));
            await unlinkReclaimableFiles(orphans);
          } catch {
            // 保留原始写入错误。
          }
        }
        throw error;
      }

      await unlinkReclaimableFiles(reclaimFiles);
      return requireWorkDetail(input.id);
    },

    deleteEpisode: (workId, episodeId) => deleteEpisode(db, workId, episodeId),

    async delete(rawId: string): Promise<void> {
      const parsed = workIdSchema.safeParse(rawId);
      if (!parsed.success) throw formatZodError(parsed.error, '作品标识无效。');
      const id = parsed.data;

      assertNoUnsettledReceipts(db, id);

      const root = rootOf(db);
      const reclaimFiles = transaction(db, () => {
        const workRow = db.prepare('SELECT id, cover_asset_id FROM works WHERE id = ?').get(id);
        if (!workRow) {
          throw new WorkError('未找到要删除的作品，可能已被移除。');
        }

        const candidateAssetIds: string[] = [];
        if (workRow.cover_asset_id) candidateAssetIds.push(String(workRow.cover_asset_id));

        const collectColumn = (sql: string): void => {
          for (const row of db.prepare(sql).all(id)) {
            const value = Object.values(row)[0];
            if (typeof value === 'string' && value) candidateAssetIds.push(value);
          }
        };

        collectColumn('SELECT avatar_asset_id FROM characters WHERE work_id = ? AND avatar_asset_id IS NOT NULL');
        collectColumn(
          `SELECT r.asset_id FROM recordings r
           JOIN requests req ON req.id = r.request_id
           JOIN quotes q ON q.id = req.quote_id
           WHERE q.work_id = ?`
        );
        collectColumn('SELECT master_asset_id FROM mixes WHERE work_id = ?');
        collectColumn('SELECT audio_asset_id FROM exports WHERE work_id = ?');

        const deleted = db.prepare('DELETE FROM works WHERE id = ?').run(id);
        if (deleted.changes !== 1) {
          throw new WorkError('删除作品失败，原作品数据未变动。');
        }

        return collectUnreferencedAssetsInTx(db, root, candidateAssetIds);
      });

      // 事务回滚时保留原任务。提交后在第一次异步让出前，清理队列并停止该作品的在途操作。
      options?.cancelWorkRuns?.(id);
      storyService.stopByWork(id);
      await unlinkReclaimableFiles(reclaimFiles);
      await removeWorkBookMdCopy(root, id);
    },

    async saveCharacter(rawInput): Promise<WorkDetail> {
      const workId = await saveWorkCharacter(db, rawInput);
      return requireWorkDetail(workId);
    },

    async bindCharacterVoice(rawInput): Promise<WorkDetail> {
      const workId = bindWorkCharacterVoice(db, rawInput);
      return requireWorkDetail(workId);
    },

    async deleteCharacter(rawInput): Promise<WorkDetail> {
      const workId = await deleteWorkCharacter(db, rawInput);
      return requireWorkDetail(workId);
    },

    applyCast: (rawInput) => applyWorkCast(db, rawInput),
    importBook: (rawInput) => importWorkBook(db, rawInput, options?.verifyImage),
    getManuscripts: async (workId) => getWorkManuscriptsList(db, workId),
    confirmBookPlan: (rawInput) => confirmWorkBookPlan(db, rawInput),
    updateReadingPlan: async (rawInput) => updateWorkReadingPlan(db, rawInput),
    createEpisodeFromPlan: async (rawInput) => createWorkEpisodeFromPlan(db, rawInput),
    researchBook: (rawInput) => storyService.researchBook(rawInput),
    storyHistory: async (workId) => storyService.storyHistory(workId),
    storyDiscuss: (rawInput) => storyService.storyDiscuss(rawInput),
    storyStop: async (rawInput) => storyService.storyStop(rawInput),
    storyAccept: (rawInput) => storyService.storyAccept(rawInput),
  };
};
