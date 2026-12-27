import type { DatabaseSync } from 'node:sqlite';
import { transaction } from '@/infrastructure/database';
import { logDiagnostic } from '@/infrastructure/logging';
import { deleteEpisodeTasks, hasActiveStudioTask } from '@/modules/studio-tasks/repository';
import { hasUnsettledReceipts } from './unsettled-receipts';
import {
  collectUnreferencedAssetsInTx,
  rootOf,
  safeIdSchema,
  unlinkReclaimableFiles,
  WorkError,
  workIdSchema,
} from './shared';

/** 覆盖所有历史版本，不能因改稿、换选角或删除整部作品绕开核账。 */
export function assertNoUnsettledReceipts(db: DatabaseSync, workId: string, episodeId: string | null = null): void {
  if (hasUnsettledReceipts(db, workId, episodeId))
    throw new WorkError('还有在途、待下载或结果未知的请求，请先核账或恢复下载，再删除。');
}

/** 仅按作品和剧集的联合主键删除。本次事务提交后才回收无其他引用的受管文件。 */
export async function deleteEpisode(db: DatabaseSync, rawWorkId: string, rawEpisodeId: string): Promise<void> {
  const work = workIdSchema.safeParse(rawWorkId);
  const episode = safeIdSchema('剧集标识').safeParse(rawEpisodeId);
  if (!work.success || !episode.success) throw new WorkError('请先确认要删除的作品和剧集。');
  const workId = work.data;
  const episodeId = episode.data;
  const started = Date.now();
  const files = transaction(db, () => {
    const target = db
      .prepare('SELECT number FROM episodes WHERE work_id=? AND id=? AND archived_at IS NULL')
      .get(workId, episodeId);
    if (!target) throw new WorkError('未找到该作品中的剧集，请刷新列表。');
    assertNoUnsettledReceipts(db, workId, episodeId);
    if (
      hasActiveStudioTask(db, workId, episodeId) ||
      db
        .prepare(
          `SELECT 1 FROM ai_runs WHERE work_id=? AND episode_id=? AND state='running'
        UNION ALL SELECT 1 FROM production_runs WHERE work_id=? AND episode_id=?
          AND state IN ('running_sfx','verifying_scope','running_speech','mixing') LIMIT 1`
        )
        .get(workId, episodeId, workId, episodeId)
    )
      throw new WorkError('本集还有未结束的任务，请先完成或取消任务，再删除。');
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='episode_unlink'").get())
      throw new WorkError('当前旧库不支持单集删除，已保留原剧集。请在新版创建的作品库中使用此功能。');
    const candidates = db
      .prepare(
        `SELECT r.asset_id AS id FROM recordings r JOIN request_scope q USING(request_id)
         WHERE q.work_id=$work AND q.episode_id=$episode
       UNION SELECT master_asset_id FROM mixes WHERE work_id=$work AND episode_id=$episode
       UNION SELECT audio_asset_id FROM exports WHERE work_id=$work AND episode_id=$episode
       UNION SELECT asset_id FROM sound_cues WHERE work_id=$work AND episode_id=$episode AND asset_id IS NOT NULL`
      )
      .all({ $work: workId, $episode: episodeId })
      .map((row) => String(row.id));
    deleteEpisodeTasks(db, workId, episodeId);
    const removed = db.prepare('DELETE FROM episodes WHERE work_id=? AND id=?').run(workId, episodeId);
    if (removed.changes !== 1) throw new WorkError('未能删除指定剧集，请刷新后重试。');

    // 逐集向前移动，避免与尚未调整的集号冲突。只改原型定义的两种自动编号前缀。
    const update = db.prepare('UPDATE episodes SET number=?,title=? WHERE work_id=? AND id=?');
    const later = db
      .prepare('SELECT id,number,title FROM episodes WHERE work_id=? AND number>? ORDER BY number')
      .all(workId, target.number);
    for (const row of later) {
      const prefix = '第 ' + row.number + ' 集';
      const number = Number(row.number) - 1;
      const title = String(row.title);
      const auto = title === prefix || title.startsWith(prefix + ' · ');
      update.run(number, auto ? '第 ' + number + ' 集' + title.slice(prefix.length) : title, workId, row.id);
    }
    db.prepare('UPDATE works SET updated_at=? WHERE id=?').run(Date.now(), workId);
    return collectUnreferencedAssetsInTx(db, rootOf(db), candidates);
  });
  await unlinkReclaimableFiles(files);
  logDiagnostic('works', 'episode-deleted', {
    durationMs: Date.now() - started,
    meta: { workId, episodeId, fileCount: files.length },
  });
}
