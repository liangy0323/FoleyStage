import { productionText } from '@foleystage/shared';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  WorkCharacterRoleType,
  WorkCharacterSummary,
  WorkCharacterVoiceSource,
  WorkDefaultMode,
  WorkDetail,
  WorkEpisodeSummary,
  WorksAPI,
  WorkSummary,
} from '@foleystage/shared';
import { z } from 'zod';

import { hash, readMedia, SpeechError, storeCharacterAvatar, storeCover, unlinkManagedFile } from '@/speech/files';
import type { ReclaimableManagedFile, WorksServiceOptions } from '@/types';

import {
  applyWorkCast,
  confirmWorkBookPlan,
  createStoryAndResearchService,
  createWorkEpisodeFromPlan,
  getWorkManuscriptsList,
  importWorkBook,
  updateWorkReadingPlan,
} from './books';
import { ensureWorkBookMdCopy, removeWorkBookMdCopy, syncWorkBookMdCopy } from './book-archive';
import { transaction } from './database';

const COVER_MAX_BYTES = 512 * 1024;
export const RESERVED_NARRATOR_NAME = '旁白';

/**
 * 作品业务与参数校验错误，主进程 IPC 将保留可读中文信息返回渲染端。
 */
export class WorkError extends Error {}

const nonEmptyText = (max: number, label: string) =>
  z
    .string()
    .trim()
    .min(1, `${label}不能为空。`)
    .max(max, `${label}不能超过 ${max} 个字符。`)
    .refine((value) => !value.includes('\0'), `${label}包含非法字符。`);

const optionalText = (max: number, label: string) =>
  z
    .string()
    .trim()
    .max(max, `${label}不能超过 ${max} 个字符。`)
    .refine((value) => !value.includes('\0'), `${label}包含非法字符。`);

const imageBytesSchema = z
  .instanceof(Uint8Array)
  .refine((bytes) => bytes.byteLength > 0 && bytes.byteLength <= COVER_MAX_BYTES, '图片大小须在 512 KB 以内。');

const defaultModeSchema = z.enum(['adapt', 'faithful', 'script']);
const nonNarratorRoleTypeSchema = z.enum(['lead', 'supporting', 'unspecified']);
const characterGenderSchema = z.enum(['male', 'female', 'neutral']);
const characterAgeBandSchema = z.enum(['youth', 'young', 'middle', 'elder']);

const safeIdSchema = (label: string) =>
  z
    .string()
    .trim()
    .min(1, `${label}不能为空。`)
    .max(160, `${label}长度超出限制。`)
    .refine((value) => !value.includes('\0') && !/[/\\]/.test(value), `${label}格式无效。`);

const workIdSchema = safeIdSchema('作品标识');
const characterIdSchema = safeIdSchema('角色标识');
const voiceIdSchema = safeIdSchema('音色标识');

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

const saveCharacterSchema = z.strictObject({
  workId: workIdSchema,
  id: characterIdSchema.optional(),
  name: nonEmptyText(64, '角色姓名'),
  roleType: nonNarratorRoleTypeSchema.optional(),
  storyProfile: optionalText(500, '角色描述').optional(),
  aliases: z.array(optionalText(64, '角色别称')).max(20, '别称数量不能超过 20 个。').optional(),
  gender: characterGenderSchema.nullish(),
  ageBand: characterAgeBandSchema.nullish(),
  avatar: imageBytesSchema.nullish(),
});

const bindCharacterVoiceSchema = z.strictObject({
  workId: workIdSchema,
  characterId: characterIdSchema,
  voiceId: voiceIdSchema.nullable(),
});

const deleteCharacterSchema = z.strictObject({
  workId: workIdSchema,
  characterId: characterIdSchema,
});

const formatDurationText = (durationMs: number): string => {
  if (!durationMs || durationMs <= 0) return '';
  const totalSec = Math.floor(durationMs / 1000);
  return [Math.floor(totalSec / 60), totalSec % 60].map((value) => String(value).padStart(2, '0')).join(':');
};

export const detectManagedImage = (buffer: Buffer): { ext: 'png' | 'jpg' | 'webp'; mime: string } => {
  if (buffer.length >= 24 && buffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    if (width > 0 && height > 0 && width <= 4096 && height <= 4096) {
      return { ext: 'png', mime: 'image/png' };
    }
  }
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (buffer.length >= 16 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp' };
  }
  throw new WorkError('图片格式无效，请选择 JPG、PNG 或 WebP 图片。');
};

export const rootOf = (db: DatabaseSync): string => {
  const value = db.prepare('SELECT work_root FROM preferences WHERE id=1').get()?.work_root;
  if (typeof value !== 'string' || !value.trim()) {
    throw new WorkError('工作目录配置缺失，请在设置中核对后重试。');
  }
  return value;
};

const checkRoot = (db: DatabaseSync, expectedRoot: string): void => {
  if (rootOf(db) !== expectedRoot) {
    throw new WorkError('工作目录已变更，请重新保存。');
  }
};

const readImageDataUrl = async (db: DatabaseSync, root: string, assetId: string): Promise<string | undefined> => {
  try {
    const data = await readMedia(db, root, assetId, 'image');
    const { mime } = detectManagedImage(data);
    return `data:${mime};base64,${data.toString('base64')}`;
  } catch {
    return undefined;
  }
};

const mapVoiceKindToSource = (kind: unknown): WorkCharacterVoiceSource | null => {
  if (kind === 'designed') return 'design';
  if (kind === 'cloned') return 'clone';
  if (kind === 'builtin') return 'preset';
  return null;
};

const normalizeAliases = (raw: readonly string[] | undefined): string[] => {
  if (!raw?.length) return [];
  const unique = new Set<string>();
  for (const item of raw) {
    const trimmed = item.trim();
    if (trimmed) unique.add(trimmed);
  }
  return [...unique];
};

export const assertBindableVoice = (db: DatabaseSync, voiceId: string): void => {
  const voice = db.prepare('SELECT kind FROM voices WHERE id = ? AND id NOT IN (SELECT voice_id FROM voice_cloud_deletions) AND archived_at IS NULL').get(voiceId);
  if (!voice) throw new WorkError('所选音色不存在或已移除，请重新选择。');
  if (voice.kind === 'builtin') throw new WorkError('该旧版音色已停用，请选择我的音色或音色克隆。');
  const ref = db.prepare('SELECT revoked_at FROM voice_refs WHERE voice_id=? ORDER BY rowid DESC LIMIT 1').get(voiceId);
  if (ref && ref.revoked_at !== null) {
    throw new WorkError('该音色仅可试听，缺少有效的配音参考授权，请重新选择。');
  }
};

const readWorkEpisodes = (db: DatabaseSync, workId: string): WorkEpisodeSummary[] => {
  const rows = db
    .prepare(
      `SELECT
         e.id,
         e.title,
         e.number,
         e.script_rev,
         e.mix_rev,
         e.last_edited_at,
         m.duration_ms,
         m.script_rev AS mix_script_rev,
         (SELECT s.end_offset - s.start_offset FROM sources s
          WHERE s.work_id = e.work_id AND s.episode_id = e.id
          ORDER BY s.rev DESC LIMIT 1) AS char_count,
         (SELECT substr(ms.body, s.start_offset + 1, min(1800, s.end_offset - s.start_offset))
          FROM sources s
          JOIN manuscripts ms ON ms.work_id = s.work_id AND ms.id = s.manuscript_id
          WHERE s.work_id = e.work_id AND s.episode_id = e.id
          ORDER BY s.rev DESC LIMIT 1) AS raw_excerpt
       FROM episodes e
       LEFT JOIN mixes m ON m.work_id = e.work_id AND m.episode_id = e.id AND m.rev = e.mix_rev
       WHERE e.archived_at IS NULL AND e.work_id = ?
       ORDER BY (e.last_edited_at IS NULL) ASC, e.last_edited_at DESC, e.number DESC`
    )
    .all(workId);

  return rows.map((row): WorkEpisodeSummary => {
    const durationMs = Number(row.duration_ms ?? 0);
    const scriptRev = row.script_rev === null ? null : Number(row.script_rev);
    const mixRev = row.mix_rev === null ? null : Number(row.mix_rev);
    const mixScriptRev = row.mix_script_rev === null ? null : Number(row.mix_script_rev);
    const status =
      scriptRev === null ? 'planned' : mixRev === null ? 'draft' : mixScriptRev === scriptRev ? 'ready' : 'changed';
    const excerpt = productionText(String(row.raw_excerpt ?? ''))
      .replace(/^\s*(?:#+\s*)?第[\d零〇一二三四五六七八九十百千万两\s]+[章节回集卷][^\r\n]*[\r\n]+/u, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 140);

    return {
      id: String(row.id),
      index: Number(row.number),
      title: String(row.title),
      planned: row.last_edited_at === null,
      editedAtMs: row.last_edited_at === null ? undefined : Number(row.last_edited_at),
      durationMs,
      durationText: formatDurationText(durationMs),
      scriptRev,
      mixRev,
      status,
      charCount: Number(row.char_count ?? 0),
      excerpt,
    };
  });
};

const isAssetStillReferenced = (db: DatabaseSync, assetId: string): boolean => {
  const row = db
    .prepare(
      `SELECT 1 AS used WHERE
         EXISTS(SELECT 1 FROM works WHERE cover_asset_id = ?)
         OR EXISTS(SELECT 1 FROM characters WHERE avatar_asset_id = ?)
         OR EXISTS(SELECT 1 FROM voices WHERE sample_asset_id = ? OR avatar_asset_id = ? OR clone_source_id = ?)
         OR EXISTS(SELECT 1 FROM voice_refs WHERE asset_id = ?)
         OR EXISTS(SELECT 1 FROM library_items WHERE asset_id = ?)
         OR EXISTS(SELECT 1 FROM generation_jobs WHERE result_asset_id = ?)
         OR EXISTS(SELECT 1 FROM sound_cues WHERE asset_id = ?)
         OR EXISTS(SELECT 1 FROM recordings WHERE asset_id = ?)
         OR EXISTS(SELECT 1 FROM mixes WHERE master_asset_id = ?)
         OR EXISTS(SELECT 1 FROM exports WHERE audio_asset_id = ?)`
    )
    .get(assetId, assetId, assetId, assetId, assetId, assetId, assetId, assetId, assetId, assetId, assetId, assetId);
  return Boolean(row);
};

const collectUnreferencedAssetsInTx = (
  db: DatabaseSync,
  fallbackRoot: string,
  candidateIds: readonly string[]
): ReclaimableManagedFile[] => {
  const uniqueIds = [...new Set(candidateIds.filter((id) => Boolean(id) && !id.startsWith('builtin:')))];
  if (uniqueIds.length === 0) return [];

  const hasAssetRoots = Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='asset_roots'").get()
  );
  const lookupAsset = db.prepare('SELECT relative_path FROM assets WHERE id = ?');
  const lookupRoot = hasAssetRoots ? db.prepare('SELECT work_root FROM asset_roots WHERE asset_id = ?') : null;
  const deleteAsset = db.prepare('DELETE FROM assets WHERE id = ?');
  const toUnlink: ReclaimableManagedFile[] = [];

  for (const assetId of uniqueIds) {
    if (isAssetStillReferenced(db, assetId)) continue;
    const assetRow = lookupAsset.get(assetId);
    if (!assetRow) continue;
    const assetRoot = String(lookupRoot?.get(assetId)?.work_root ?? fallbackRoot);
    const relativePath = String(assetRow.relative_path);
    deleteAsset.run(assetId);
    toUnlink.push({ workRoot: assetRoot, relativePath });
  }
  return toUnlink;
};

const unlinkReclaimableFiles = async (files: readonly ReclaimableManagedFile[]): Promise<void> => {
  for (const file of files) {
    await unlinkManagedFile(file.workRoot, file.relativePath).catch(() => undefined);
  }
};

const toWorkSummary = async (db: DatabaseSync, root: string, row: Record<string, unknown>): Promise<WorkSummary> => {
  const id = String(row.id);
  const episodes = readWorkEpisodes(db, id);
  const coverAssetId = row.cover_asset_id ? String(row.cover_asset_id) : null;
  const coverUrl = coverAssetId ? await readImageDataUrl(db, root, coverAssetId) : undefined;

  return {
    id,
    title: String(row.title),
    author: String(row.author ?? ''),
    synopsis: String(row.synopsis ?? ''),
    origin: 'imported',
    defaultMode: String(row.default_mode) as WorkDefaultMode,
    coverUrl,
    hasCustomCover: coverAssetId !== null,
    createdAtMs: Number(row.created_at),
    updatedAtMs: Number(row.updated_at),
    bookRev: Number(row.book_rev),
    characterCount: Number(row.character_count),
    episodeCount: episodes.length,
    hasPendingManuscript: Number(row.has_pending_manuscript) > 0,
    lastEditedEpisodeId: episodes.find((episode) => !episode.planned)?.id,
    episodes,
  };
};

/**
 * 读取全部本地作品摘要，按 updated_at DESC, id ASC 稳定排序。
 * 供有声剧列表、工作台最近创作与侧栏最近编辑共用，避免重复查询逻辑。
 */
export const listWorks = async (db: DatabaseSync): Promise<WorkSummary[]> => {
  const root = rootOf(db);
  const rows = db
    .prepare(
      `SELECT
         w.id,
         w.title,
         w.author,
         w.synopsis,
         w.origin,
         w.default_mode,
         w.cover_asset_id,
         w.created_at,
         w.updated_at,
         w.book_rev,
         (SELECT count(*) FROM characters c WHERE c.work_id = w.id) AS character_count,
         EXISTS(SELECT 1 FROM manuscripts m WHERE m.work_id = w.id AND m.pending_review = 1) AS has_pending_manuscript
       FROM works w
       ORDER BY w.updated_at DESC, w.id ASC`
    )
    .all();

  const list: WorkSummary[] = [];
  for (const row of rows) {
    list.push(await toWorkSummary(db, root, row));
  }
  return list;
};

/**
 * 按作品 ID 读取完整作品空间详情（只读查询，绝不更新 works.updated_at）。
 */
export const getWorkDetail = async (db: DatabaseSync, rawId: string): Promise<WorkDetail | null> => {
  const id = workIdSchema.parse(rawId);
  const root = rootOf(db);
  const row = db
    .prepare(
      `SELECT
         w.id,
         w.title,
         w.author,
         w.synopsis,
         w.origin,
         w.default_mode,
         w.cover_asset_id,
         w.outline_md,
         w.created_at,
         w.updated_at,
         w.book_rev,
         (SELECT count(*) FROM characters c WHERE c.work_id = w.id) AS character_count,
         (SELECT count(*) FROM manuscripts m WHERE m.work_id = w.id AND m.import_scope = 'book') AS manuscript_count,
         EXISTS(SELECT 1 FROM manuscripts m WHERE m.work_id = w.id AND m.pending_review = 1) AS has_pending_manuscript
       FROM works w
       WHERE w.id = ?`
    )
    .get(id);

  if (!row) return null;

  const summary = await toWorkSummary(db, root, row);
  const aliasRows = db
    .prepare('SELECT character_id, alias FROM character_aliases WHERE work_id = ? ORDER BY rowid ASC')
    .all(id);
  const aliasesByCharacter = new Map<string, string[]>();
  for (const aliasRow of aliasRows) {
    const cid = String(aliasRow.character_id);
    const list = aliasesByCharacter.get(cid);
    if (list) list.push(String(aliasRow.alias));
    else aliasesByCharacter.set(cid, [String(aliasRow.alias)]);
  }

  const characterRows = db
    .prepare(
      `SELECT
         c.id,
         c.name,
         c.role_type,
         c.story_profile, c.evidence, advice.prompt, advice.preview, advice.used_outline,
         c.gender,
         c.age_band,
         c.avatar_asset_id,
         c.voice_id,
         v.name AS voice_name,
         (SELECT revoked_at IS NULL FROM voice_refs WHERE voice_id = c.voice_id ORDER BY rowid DESC LIMIT 1) AS ref_available,
         v.kind AS voice_kind
       FROM characters c
       LEFT JOIN character_voice_advice advice ON advice.work_id=c.work_id AND advice.character_id=c.id
       LEFT JOIN voices v ON v.id = c.voice_id AND v.archived_at IS NULL AND v.id NOT IN (SELECT voice_id FROM voice_cloud_deletions)
       WHERE c.work_id = ?
       ORDER BY CASE WHEN c.role_type = 'narrator' THEN 0 ELSE 1 END, c.rowid ASC`
    )
    .all(id);

  const characters: WorkCharacterSummary[] = [];
  for (const character of characterRows) {
    const charId = String(character.id);
    const roleType = String(character.role_type) as WorkCharacterRoleType;
    const avatarAssetId =
      roleType !== 'narrator' && character.avatar_asset_id ? String(character.avatar_asset_id) : null;
    const avatarUrl = avatarAssetId ? await readImageDataUrl(db, root, avatarAssetId) : undefined;
    const activeVoiceId = character.voice_id && character.voice_name ? String(character.voice_id) : null;
    const gender =
      character.gender === 'male' || character.gender === 'female' || character.gender === 'neutral'
        ? character.gender
        : null;
    const ageBand =
      character.age_band === 'youth' ||
      character.age_band === 'young' ||
      character.age_band === 'middle' ||
      character.age_band === 'elder'
        ? character.age_band
        : null;

    characters.push({
      id: charId,
      name: String(character.name),
      roleType,
      ...(character.prompt!=null ? {voiceAdvice:{prompt:String(character.prompt),preview:String(character.preview),usedOutline:!!character.used_outline}}:{}),
      ...(character.evidence ? {evidence:String(character.evidence)}:{}),
      storyProfile: String(character.story_profile ?? ''),
      aliases: aliasesByCharacter.get(charId) ?? [],
      gender,
      ageBand,
      avatarUrl,
      hasCustomAvatar: avatarAssetId !== null,
      voiceId: activeVoiceId,
      voicePreviewOnly: character.ref_available === 0 || (character.voice_kind === 'builtin' && character.ref_available !== 1),
      voiceName: activeVoiceId ? String(character.voice_name) : null,
      voiceSource: activeVoiceId ? mapVoiceKindToSource(character.voice_kind) : null,
    });
  }

  const totalDurationMs = summary.episodes.reduce((sum, ep) => sum + ep.durationMs, 0);
  const outlineMd = row.outline_md === null ? null : String(row.outline_md);

  // 保障 projects/<workId>/book.md 受管副本在丢失时自动从权威数据库稿无损恢复（不更新 works.updated_at）
  if (outlineMd) {
    await ensureWorkBookMdCopy(db, id);
  }

  return {
    ...summary,
    outlineMd,
    characters,
    totalDurationSec: Math.floor(totalDurationMs / 1000),
    manuscriptCount: Number(row.manuscript_count),
  };
};

const formatZodError = (error: z.ZodError, fallback: string): WorkError => {
  const first = error.issues[0]?.message;
  return new WorkError(first || fallback);
};

/**
 * 构造正式作品服务，封装建剧、只读详情、编辑资料、角色与音色绑定及安全级联删除。
 */
export const createWorksService = (db: DatabaseSync, options?: WorksServiceOptions): WorksAPI => {
  const storyService = createStoryAndResearchService(db, {
    lookupBook: options?.lookupBook,
    settings: options?.settings,
    launchWorker: options?.launchWorker,
  });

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
          `INSERT INTO works(id, origin, default_mode, title, author, cover_asset_id, synopsis, outline_md, created_at, updated_at, book_rev, book_evidence_json)
           VALUES(?, 'imported', ?, ?, ?, ?, ?, ?, ?, ?, ?, '{"schemaVersion":1}')`
        ).run(
          workId,
          defaultMode,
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

        // 触发器 works_add_narrator 必须在同一事务内为新作品生成唯一独立旁白角色。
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

    const detail = await getWorkDetail(db, input.id);
    if (!detail) {
      throw new WorkError('作品已不存在，请刷新列表。');
    }
    return detail;
  },

  async delete(rawId: string): Promise<void> {
    const parsed = workIdSchema.safeParse(rawId);
    if (!parsed.success) throw formatZodError(parsed.error, '作品标识无效。');
    const id = parsed.data;

    // 取消该作品在途 AI 任务，防止迟到回调重建或污染其他记录。
    options?.cancelWorkRuns?.(id);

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

    await unlinkReclaimableFiles(reclaimFiles);
    storyService.stopByWork(id);
    await removeWorkBookMdCopy(root, id);
  },

  async saveCharacter(rawInput): Promise<WorkDetail> {
    const parsed = saveCharacterSchema.safeParse(rawInput);
    if (!parsed.success) throw formatZodError(parsed.error, '角色资料格式无效，请检查后重试。');
    const input = parsed.data;
    const isNarrator = input.id === 'narrator';
    const aliases = normalizeAliases(input.aliases);

    if (!isNarrator && (input.name === RESERVED_NARRATOR_NAME || aliases.includes(RESERVED_NARRATOR_NAME))) {
      throw new WorkError('「旁白」是全剧自带的角色，请换一个姓名或别称。');
    }
    if (isNarrator && input.avatar !== undefined && input.avatar !== null) {
      throw new WorkError('本剧旁白共用固定头像，不支持上传自定义头像。');
    }

    const workRow = db.prepare('SELECT id FROM works WHERE id = ?').get(input.workId);
    if (!workRow) {
      throw new WorkError('未找到所属作品，可能已被删除。');
    }

    const root = rootOf(db);
    let nextAvatarAssetId: string | null | undefined;
    if (!isNarrator) {
      if (input.avatar === null) {
        nextAvatarAssetId = null;
      } else if (input.avatar !== undefined) {
        const buffer = Buffer.from(input.avatar);
        const { ext } = detectManagedImage(buffer);
        try {
          nextAvatarAssetId = await storeCharacterAvatar(db, root, buffer, ext);
        } catch (error) {
          if (error instanceof SpeechError) throw new WorkError(error.message, { cause: error });
          throw error;
        }
      }
    }

    let reclaimFiles: ReclaimableManagedFile[];
    try {
      reclaimFiles = transaction(db, () => {
        checkRoot(db, root);

        const existsWork = db.prepare('SELECT id FROM works WHERE id = ?').get(input.workId);
        if (!existsWork) {
          throw new WorkError('未找到所属作品，可能已被删除。');
        }

        const nextStoryProfile = input.storyProfile ? input.storyProfile : null;
        const nextGender = input.gender === undefined ? undefined : input.gender;
        const nextAgeBand = input.ageBand === undefined ? undefined : input.ageBand;

        if (input.id) {
          const existing = db
            .prepare(
              'SELECT id, name, role_type, story_profile, gender, age_band, avatar_asset_id FROM characters WHERE work_id = ? AND id = ?'
            )
            .get(input.workId, input.id);
          if (!existing) {
            throw new WorkError('未找到该角色，可能已被删除。');
          }

          const existingAliases = db
            .prepare('SELECT alias FROM character_aliases WHERE work_id = ? AND character_id = ? ORDER BY rowid ASC')
            .all(input.workId, input.id)
            .map((row) => String(row.alias));

          const prevName = String(existing.name);
          const prevRoleType = String(existing.role_type) as WorkCharacterRoleType;
          const prevProfile = existing.story_profile === null ? null : String(existing.story_profile);
          const prevGender = existing.gender === null ? null : String(existing.gender);
          const prevAgeBand = existing.age_band === null ? null : String(existing.age_band);
          const prevAvatarId = existing.avatar_asset_id === null ? null : String(existing.avatar_asset_id);

          const resolvedRoleType: WorkCharacterRoleType =
            prevRoleType === 'narrator' ? 'narrator' : (input.roleType ?? prevRoleType);
          const resolvedProfile = input.storyProfile === undefined ? prevProfile : nextStoryProfile;
          const resolvedGender = nextGender === undefined ? prevGender : nextGender;
          const resolvedAgeBand = nextAgeBand === undefined ? prevAgeBand : nextAgeBand;
          const resolvedAvatarId =
            prevRoleType === 'narrator' ? null : nextAvatarAssetId === undefined ? prevAvatarId : nextAvatarAssetId;
          const resolvedAliases = input.aliases === undefined ? existingAliases : aliases;

          const aliasesChanged =
            resolvedAliases.length !== existingAliases.length ||
            resolvedAliases.some((alias, index) => alias !== existingAliases[index]);
          const changed =
            input.name !== prevName ||
            resolvedRoleType !== prevRoleType ||
            resolvedProfile !== prevProfile ||
            resolvedGender !== prevGender ||
            resolvedAgeBand !== prevAgeBand ||
            resolvedAvatarId !== prevAvatarId ||
            aliasesChanged;

          if (!changed) {
            return [] as ReclaimableManagedFile[];
          }

          db.prepare(
            `UPDATE characters
             SET name = ?, role_type = ?, story_profile = ?, gender = ?, age_band = ?, avatar_asset_id = ?
             WHERE work_id = ? AND id = ?`
          ).run(
            input.name,
            resolvedRoleType,
            resolvedProfile,
            resolvedGender,
            resolvedAgeBand,
            resolvedAvatarId,
            input.workId,
            input.id
          );

          if (aliasesChanged) {
            db.prepare('DELETE FROM character_aliases WHERE work_id = ? AND character_id = ?').run(
              input.workId,
              input.id
            );
            const insertAlias = db.prepare(
              'INSERT INTO character_aliases(work_id, character_id, alias) VALUES(?, ?, ?)'
            );
            for (const alias of resolvedAliases) {
              insertAlias.run(input.workId, input.id, alias);
            }
          }

          db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(Date.now(), input.workId);

          if (prevAvatarId && prevAvatarId !== resolvedAvatarId) {
            return collectUnreferencedAssetsInTx(db, root, [prevAvatarId]);
          }
          return [] as ReclaimableManagedFile[];
        }

        const characterId = randomUUID();
        const roleType: WorkCharacterRoleType = input.roleType ?? 'unspecified';
        db.prepare(
          `INSERT INTO characters(work_id, id, name, role_type, story_profile, gender, age_band, avatar_asset_id)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          input.workId,
          characterId,
          input.name,
          roleType,
          nextStoryProfile,
          nextGender ?? null,
          nextAgeBand ?? null,
          nextAvatarAssetId ?? null
        );

        if (aliases.length > 0) {
          const insertAlias = db.prepare('INSERT INTO character_aliases(work_id, character_id, alias) VALUES(?, ?, ?)');
          for (const alias of aliases) {
            insertAlias.run(input.workId, characterId, alias);
          }
        }

        db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(Date.now(), input.workId);
        return [] as ReclaimableManagedFile[];
      });
    } catch (error) {
      if (nextAvatarAssetId) {
        try {
          const orphans = transaction(db, () => collectUnreferencedAssetsInTx(db, root, [nextAvatarAssetId]));
          await unlinkReclaimableFiles(orphans);
        } catch {
          // 保留原始写入错误。
        }
      }
      throw error;
    }

    await unlinkReclaimableFiles(reclaimFiles);

    const detail = await getWorkDetail(db, input.workId);
    if (!detail) {
      throw new WorkError('作品已不存在，请刷新列表。');
    }
    return detail;
  },

  async bindCharacterVoice(rawInput): Promise<WorkDetail> {
    const parsed = bindCharacterVoiceSchema.safeParse(rawInput);
    if (!parsed.success) throw formatZodError(parsed.error, '音色绑定参数无效，请重试。');
    const input = parsed.data;

    transaction(db, () => {
      const character = db
        .prepare('SELECT id, voice_id FROM characters WHERE work_id = ? AND id = ?')
        .get(input.workId, input.characterId);
      if (!character) {
        throw new WorkError('未找到目标角色，请刷新后重试。');
      }

      if (input.voiceId !== null) {
        assertBindableVoice(db, input.voiceId);
      }

      const prevVoiceId = character.voice_id === null ? null : String(character.voice_id);
      if (prevVoiceId === input.voiceId) {
        return;
      }

      db.prepare('UPDATE characters SET voice_id = ? WHERE work_id = ? AND id = ?').run(
        input.voiceId,
        input.workId,
        input.characterId
      );
      db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(Date.now(), input.workId);
    });

    const detail = await getWorkDetail(db, input.workId);
    if (!detail) {
      throw new WorkError('作品已不存在，请刷新列表。');
    }
    return detail;
  },

  async deleteCharacter(rawInput): Promise<WorkDetail> {
    const parsed = deleteCharacterSchema.safeParse(rawInput);
    if (!parsed.success) throw formatZodError(parsed.error, '角色标识无效。');
    const input = parsed.data;

    if (input.characterId === 'narrator') {
      throw new WorkError('请保留作品旁白，旁白不可删除。');
    }

    const root = rootOf(db);
    let reclaimFiles: ReclaimableManagedFile[];
    try {
      reclaimFiles = transaction(db, () => {
        const existing = db
          .prepare('SELECT id, role_type, avatar_asset_id FROM characters WHERE work_id = ? AND id = ?')
          .get(input.workId, input.characterId);
        if (!existing) {
          throw new WorkError('未找到要删除的角色，可能已被移除。');
        }
        if (existing.role_type === 'narrator') {
          throw new WorkError('请保留作品旁白，旁白不可删除。');
        }

        const avatarAssetId = existing.avatar_asset_id ? String(existing.avatar_asset_id) : null;
        const deleted = db
          .prepare('DELETE FROM characters WHERE work_id = ? AND id = ?')
          .run(input.workId, input.characterId);
        if (deleted.changes !== 1) {
          throw new WorkError('删除角色失败，请刷新后重试。');
        }

        db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(Date.now(), input.workId);
        return avatarAssetId ? collectUnreferencedAssetsInTx(db, root, [avatarAssetId]) : [];
      });
    } catch (error) {
      if (error instanceof WorkError) throw error;
      const message = error instanceof Error ? error.message : '';
      if (/FOREIGN KEY/i.test(message)) {
        throw new WorkError('该角色已被剧本或录音引用，当前不可删除。', { cause: error });
      }
      throw error;
    }

    await unlinkReclaimableFiles(reclaimFiles);

    const detail = await getWorkDetail(db, input.workId);
    if (!detail) {
      throw new WorkError('作品已不存在，请刷新列表。');
    }
    return detail;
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
