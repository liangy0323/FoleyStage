import { productionText } from '@foleystage/shared';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkDefaultMode, WorkDetail, WorkEpisodeSummary, WorkSummary } from '@foleystage/shared';
import { ensureWorkBookMdCopy } from '@/modules/books/archive';
import { listWorkCharacters } from '@/modules/characters';
import { CURRENT_MIX_REVISION, readImageDataUrl, rootOf, workIdSchema } from './shared';
import { UNSETTLED_EPISODES_SQL, receiptScope } from './unsettled-receipts';

const formatDurationText = (durationMs: number): string => {
  if (!durationMs || durationMs <= 0) return '';
  const totalSec = Math.floor(durationMs / 1000);
  return [Math.floor(totalSec / 60), totalSec % 60].map((value) => String(value).padStart(2, '0')).join(':');
};

const readWorkEpisodes = (db: DatabaseSync, workId: string, includeExcerpts: boolean): WorkEpisodeSummary[] => {
  const rows = db
    .prepare(
      `SELECT
         e.id,
         e.title,
         e.number,
         e.script_rev,
         e.mix_rev,
         e.last_edited_at,
         rv.confirmed,rv.flagged_count, pending.episode_id IS NOT NULL AS pending_receipt,
         m.duration_ms,
         ${CURRENT_MIX_REVISION} AS mix_script_rev,
         s.end_offset - s.start_offset AS char_count,
         s.manuscript_id, s.start_offset
       FROM episodes e
       LEFT JOIN sources s ON s.work_id=e.work_id AND s.episode_id=e.id AND s.rev=(
         SELECT max(latest.rev) FROM sources latest WHERE latest.work_id=e.work_id AND latest.episode_id=e.id
       )
       LEFT JOIN episode_speaker_reviews rv ON rv.work_id=e.work_id AND rv.episode_id=e.id AND rv.script_rev=e.script_rev
       LEFT JOIN (${UNSETTLED_EPISODES_SQL}) pending ON pending.episode_id=e.id
       LEFT JOIN mixes m ON m.work_id = e.work_id AND m.episode_id = e.id AND m.rev = e.mix_rev
       WHERE e.archived_at IS NULL AND e.work_id = $work
       ORDER BY (e.last_edited_at IS NULL) ASC, e.last_edited_at DESC, e.number DESC`
    )
    .all(receiptScope(workId));

  const episodes = rows.map((row): WorkEpisodeSummary => {
    const durationMs = Number(row.duration_ms ?? 0);
    const scriptRev = row.script_rev === null ? null : Number(row.script_rev);
    const mixRev = row.mix_rev === null ? null : Number(row.mix_rev);
    const mixScriptRev = row.mix_script_rev === null ? null : Number(row.mix_script_rev);
    const status =
      scriptRev === null ? 'planned' : mixRev === null ? 'draft' : mixScriptRev === scriptRev ? 'ready' : 'changed';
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
      stage: row.pending_receipt
        ? 'failed'
        : scriptRev !== null && status !== 'ready' && !row.confirmed
          ? 'review'
          : status,
      flaggedCount: Number(row.flagged_count ?? 0),
      pendingReceipt: Boolean(row.pending_receipt),
      charCount: Number(row.char_count ?? 0),
    };
  });

  // 工作台和侧栏只需要分集元数据，不能为了刷新列表去读所有作品的原稿。
  if (!includeExcerpts) return episodes;

  // 同一原稿只读取一次。分集偏移是 UTF-16，不能用按码点计数的 SQLite substr。
  const groups = new Map<string, number[]>();
  rows.forEach((row, index) => {
    if (row.manuscript_id === null) return;
    const id = String(row.manuscript_id);
    const indices = groups.get(id);
    if (indices) indices.push(index);
    else groups.set(id, [index]);
  });
  const readBody = db.prepare('SELECT body FROM manuscripts WHERE work_id=? AND id=?');
  for (const [id, indices] of groups) {
    const body = String(readBody.get(workId, id)?.body ?? '');
    for (const index of indices) {
      const start = Number(rows[index].start_offset);
      const excerpt = body.slice(start, start + Math.min(1800, Number(rows[index].char_count)));
      episodes[index].excerpt = productionText(excerpt)
        .replace(/^\s*(?:(?:-{6,}|={6,}|正文)\s+)+/u, '')
        .replace(/^\s*(?:#+\s*)?第[\d零〇一二三四五六七八九十百千万两\s]+[章节回集卷][^\r\n]*[\r\n]+/u, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 140);
    }
  }
  return episodes;
};

const toWorkSummary = async (
  db: DatabaseSync,
  root: string,
  row: Record<string, unknown>,
  includeExcerpts = false
): Promise<WorkSummary> => {
  const id = String(row.id);
  const episodes = readWorkEpisodes(db, id, includeExcerpts);
  const coverAssetId = row.cover_asset_id ? String(row.cover_asset_id) : null;
  const coverUrl = coverAssetId ? await readImageDataUrl(db, root, coverAssetId) : undefined;

  return {
    id,
    title: String(row.title),
    author: String(row.author ?? ''),
    synopsis: String(row.synopsis ?? ''),
    origin: 'imported',
    speechEngine: row.speech_engine as WorkSummary['speechEngine'],
    speechEngineLocked: Boolean(row.speech_engine_locked),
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
         w.speech_engine,
         w.speech_engine_locked,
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
         w.speech_engine,
         w.speech_engine_locked,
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

  const summary = await toWorkSummary(db, root, row, true);
  const characters = await listWorkCharacters(db, id, root);
  const totalDurationMs = summary.episodes.reduce((sum, ep) => sum + ep.durationMs, 0);
  const outlineMd = row.outline_md === null ? null : String(row.outline_md);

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
