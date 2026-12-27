import type { DatabaseSync } from 'node:sqlite';
import type { ExportMixInput, StudioTaskSnapshot } from '@foleystage/shared';

/** 任务记录只引用业务结果。清除记录不触及剧本、音轨、导出历史和请求回执。 */
export const ensureStudioTasks = (db: DatabaseSync): void => {
  db.exec(`CREATE TABLE IF NOT EXISTS studio_tasks (
    id TEXT PRIMARY KEY,
    work_id TEXT NOT NULL,
    episode_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued','running','stopping','paused','failed','cancelled','done')),
    snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)),
    export_json TEXT CHECK(export_json IS NULL OR json_valid(export_json)),
    FOREIGN KEY (work_id,episode_id) REFERENCES episodes(work_id,id) ON DELETE CASCADE
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS studio_tasks_active ON studio_tasks(work_id,episode_id)
  WHERE status IN ('queued','running','stopping','paused');`);
};

export const hasActiveStudioTask = (db: DatabaseSync, workId: string, episodeId: string): boolean =>
  !!db
    .prepare(
      `SELECT 1 FROM studio_tasks WHERE work_id=? AND episode_id=?
    AND status IN ('queued','running','stopping','paused')`
    )
    .get(workId, episodeId);

export const deleteEpisodeTasks = (db: DatabaseSync, workId: string, episodeId: string): void => {
  db.prepare('DELETE FROM studio_tasks WHERE work_id=? AND episode_id=?').run(workId, episodeId);
};

export const saveTask = (db: DatabaseSync, task: StudioTaskSnapshot, output?: ExportMixInput): void => {
  // 实时台词、音效提示词及报价授权只在内存中使用。重启后制作必须再次确认。
  const snapshot: StudioTaskSnapshot = {
    ...task,
    production: undefined,
    prepare: task.prepare && { ...task.prepare, draft: undefined },
  };
  db.prepare(
    `INSERT INTO studio_tasks(id,work_id,episode_id,status,snapshot_json,export_json)
    VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,
    snapshot_json=excluded.snapshot_json,export_json=excluded.export_json`
  ).run(
    task.id,
    task.workId,
    task.episodeId,
    task.status,
    JSON.stringify(snapshot),
    output && task.status !== 'done' && task.status !== 'cancelled' ? JSON.stringify(output) : null
  );
};

export const readTasks = (db: DatabaseSync): Array<{ snapshot: StudioTaskSnapshot; output?: ExportMixInput }> =>
  db
    .prepare(
      `SELECT snapshot_json,export_json FROM studio_tasks t
    JOIN episodes e ON e.work_id=t.work_id AND e.id=t.episode_id WHERE e.archived_at IS NULL ORDER BY t.rowid`
    )
    .all()
    .map((row) => ({
      snapshot: JSON.parse(String(row.snapshot_json)) as StudioTaskSnapshot,
      output: row.export_json ? (JSON.parse(String(row.export_json)) as ExportMixInput) : undefined,
    }));
