import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

const MAX_BACKUPS_PER_VERSION = 3;

/**
 * v1 数据库升级前必须已具备的核心安全触发器与约束索引。
 * 若缺失则拒绝自动迁移，防止对陌生或受损数据库执行改写。
 */
export const V1_REQUIRED_GUARDS = [
  'guard_send',
  'job_send',
  'job_transitions',
  'request_transitions',
  'generation_jobs_billing',
  'requests_billing',
  'ai_runs_transition',
  'ai_steps_start',
  'jobs_in_flight',
  'requests_in_flight',
  'ai_prepare_owner',
  'ai_completed_chunks',
] as const;

/**
 * v2 新增的核心表与索引（与 apps/main/database/schema.sql 保持完全一致）。
 */
export const V2_TABLES_AND_INDEXES_SQL = `
CREATE TABLE IF NOT EXISTS production_runs (
  id TEXT PRIMARY KEY CHECK(length(trim(id)) > 0),
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  episode_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK(scope IN ('trial','episode')),
  segment_id TEXT,
  force_rerecord INTEGER NOT NULL DEFAULT 0 CHECK(force_rerecord IN (0,1)),
  mode TEXT NOT NULL CHECK(mode IN ('record_and_mix','remix_only','trial_record','trial_reuse')),
  workspace_id TEXT NOT NULL DEFAULT '',
  base_script_rev INTEGER NOT NULL CHECK(base_script_rev > 0),
  current_script_rev INTEGER NOT NULL CHECK(current_script_rev >= base_script_rev),
  approved_scope_hash TEXT NOT NULL CHECK(length(trim(approved_scope_hash)) > 0),
  manifest_json TEXT NOT NULL CHECK(json_valid(manifest_json) AND json_extract(manifest_json,'$.schemaVersion') IS 1),
  quote_id TEXT REFERENCES quotes(id) ON DELETE SET NULL,
  state TEXT NOT NULL DEFAULT 'planned' CHECK(state IN (
    'planned','running_sfx','verifying_scope','running_speech','mixing',
    'succeeded','paused','stopped','scope_changed','failed','cancelled'
  )),
  approved_at INTEGER,
  consent_at INTEGER,
  expires_at INTEGER NOT NULL,
  reason_code TEXT,
  error_message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL CHECK(updated_at >= created_at),
  finished_at INTEGER CHECK(finished_at IS NULL OR finished_at >= created_at),
  CHECK((scope = 'trial') = (segment_id IS NOT NULL)),
  FOREIGN KEY(work_id, episode_id) REFERENCES episodes(work_id, id) ON DELETE CASCADE
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS production_runs_active ON production_runs(work_id, episode_id)
  WHERE state IN ('running_sfx','verifying_scope','running_speech','mixing');

CREATE INDEX IF NOT EXISTS production_runs_episode ON production_runs(work_id, episode_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS production_run_effects (
  run_id TEXT NOT NULL REFERENCES production_runs(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK(ordinal > 0),
  prompt_key TEXT NOT NULL CHECK(length(trim(prompt_key)) > 0),
  cue_ids_json TEXT NOT NULL CHECK(json_valid(cue_ids_json) AND json_type(cue_ids_json) IS 'array'),
  prompt TEXT NOT NULL CHECK(length(trim(prompt)) > 0),
  seconds INTEGER NOT NULL CHECK(seconds > 0),
  generation_job_id TEXT REFERENCES generation_jobs(id) ON DELETE SET NULL,
  retry_job_id TEXT REFERENCES generation_jobs(id) ON DELETE SET NULL,
  library_item_id TEXT REFERENCES library_items(id) ON DELETE SET NULL,
  state TEXT NOT NULL DEFAULT 'planned' CHECK(state IN ('planned','sending','received','ready','attached','failed','unknown','cancelled')),
  error_message TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(run_id, ordinal)
) STRICT;

CREATE TABLE IF NOT EXISTS job_cloud_deletions (
  job_id TEXT PRIMARY KEY REFERENCES generation_jobs(id),
  remote_id TEXT NOT NULL CHECK(length(trim(remote_id)) > 0),
  request_id TEXT NOT NULL CHECK(length(trim(request_id)) > 0),
  deleted_at INTEGER NOT NULL
) STRICT;
`;

const formatBackupStamp = (date = new Date()): string => {
  const pad = (n: number, len = 2): string => String(n).padStart(len, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
    '-',
    pad(date.getMilliseconds(), 3),
  ].join('');
};

const pruneOldBackups = (backupsDir: string, prefix: string): void => {
  const files = readdirSync(backupsDir)
    .filter((name) => name.startsWith(prefix) && name.endsWith('.sqlite'))
    .sort((a, b) => b.localeCompare(a));
  for (const stale of files.slice(MAX_BACKUPS_PER_VERSION)) {
    try {
      rmSync(path.join(backupsDir, stale), { force: true });
    } catch {
      /* 清理历史旧备份失败不得阻断正常启动 */
    }
  }
};

/**
 * 迁移前使用 VACUUM INTO 在 <userData>/backups/ 生成独立一致快照，最多保留最近 3 份。
 */
export const createPreMigrationBackup = (db: DatabaseSync, userDataDirectory: string, fromVersion: number): string => {
  const backupsDir = path.join(userDataDirectory, 'backups');
  mkdirSync(backupsDir, { recursive: true });
  const prefix = `foleystage-v${fromVersion}-`;
  const backupPath = path.join(backupsDir, `${prefix}${formatBackupStamp()}.sqlite`);
  const escaped = backupPath.replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escaped}'`);
  pruneOldBackups(backupsDir, prefix);
  return backupPath;
};

/**
 * 将既有 v1 数据库在保留全部用户数据前提下向前兼容迁移至 v2：
 * 1. 先核验 v1 基础安全触发器完整性；
 * 2. 自动备份至 <userData>/backups/foleystage-v1-<timestamp>.sqlite；
 * 3. 单事务内增量补齐 production_runs、production_run_effects、job_cloud_deletions 及 ai_steps 观测字段，
 *    最后写入 PRAGMA user_version = 2。
 */
export const migrateV1ToV2 = (
  db: DatabaseSync,
  userDataDirectory: string,
  runInTransaction: (database: DatabaseSync, write: () => void) => void,
  onInvalidVersion: () => never
): string => {
  const existingObjects = new Set(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type IN ('trigger','index')")
      .all()
      .map(({ name }) => String(name))
  );
  if (V1_REQUIRED_GUARDS.some((name) => !existingObjects.has(name))) {
    onInvalidVersion();
  }
  if (!db.prepare('SELECT workspace_id, default_chat FROM preferences WHERE id=1').get()) {
    onInvalidVersion();
  }

  const backupPath = createPreMigrationBackup(db, userDataDirectory, 1);

  runInTransaction(db, () => {
    const aiStepColumns = new Set(
      db
        .prepare('PRAGMA table_info(ai_steps)')
        .all()
        .map((row) => String(row.name))
    );
    if (!aiStepColumns.has('prompt_version')) {
      db.exec('ALTER TABLE ai_steps ADD COLUMN prompt_version TEXT');
    }
    if (!aiStepColumns.has('first_response_ms')) {
      db.exec(
        'ALTER TABLE ai_steps ADD COLUMN first_response_ms INTEGER CHECK(first_response_ms IS NULL OR first_response_ms>=0)'
      );
    }
    if (!aiStepColumns.has('context_meta_json')) {
      db.exec(
        'ALTER TABLE ai_steps ADD COLUMN context_meta_json TEXT CHECK(context_meta_json IS NULL OR json_valid(context_meta_json))'
      );
    }
    db.exec(V2_TABLES_AND_INDEXES_SQL);
    db.exec('PRAGMA user_version = 2');
  });

  return backupPath;
};
