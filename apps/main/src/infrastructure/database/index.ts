import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isAsyncFunction } from 'node:util/types';
import { ensureStudioTasks } from '@/modules/studio-tasks/repository';
import { migrateV2ToV3 } from './migrations/v3-recording-timings';
import { createPreMigrationBackup, migrateV1ToV2, V1_REQUIRED_GUARDS } from './migrations/v2-production-runs';

/**
 * 与应用目录中的 database/schema.sql 对应。
 */
const APPLICATION_ID = 0x464f4c59;
const SCHEMA_VERSION = 6;
const SCHEMA_PATH = path.resolve(__dirname, '../../../database/schema.sql');

/**
 * 区分结构不匹配和磁盘、权限等打开失败，便于启动时提示用户保护原数据。
 */
export class DatabaseVersionError extends Error {
  constructor() {
    super('本地数据库与当前版本不匹配。请保留原文件，使用匹配的版本打开或备份后另建新库。');
  }
}

/**
 * 格式化本地日期键（YYYY-MM-DD），写入 activity.local_day 避免 UTC 跨日偏移。
 */
export const formatLocalDateKey = (date = new Date()): string => {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

/**
 * 在同一连接上执行短写事务，提交失败（包括延迟外键错误）也要回滚。
 * 调用方应先完成网络和文件操作，再将同步写入组合为一个回调。
 */
export const transaction = <T>(db: DatabaseSync, write: () => T extends PromiseLike<unknown> ? never : T): T => {
  if (db.isTransaction) throw new Error('请在已有事务内直接写入，不能重复开启事务。');
  if (isAsyncFunction(write)) throw new TypeError('数据库事务只接受同步操作。');
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = write();
    if (result != null && typeof (result as { then?: unknown }).then === 'function') {
      throw new TypeError('数据库事务只接受同步操作。');
    }
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
};

/**
 * 首次执行的脚本自带事务。旧库逐版校验、备份并迁移，不能重放种子数据。
 */
const ensureSchema = (db: DatabaseSync, userDataDirectory: string): void => {
  const applicationId = db.prepare('PRAGMA application_id');
  const version = db.prepare('PRAGMA user_version');
  if (
    applicationId.get()?.application_id === 0 &&
    version.get()?.user_version === 0 &&
    !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()
  ) {
    db.exec(readFileSync(SCHEMA_PATH, 'utf8'));
  }

  const upgradingV1 = applicationId.get()?.application_id === APPLICATION_ID && version.get()?.user_version === 1;
  if (upgradingV1) {
    migrateV1ToV2(db, userDataDirectory, transaction, () => {
      throw new DatabaseVersionError();
    });
  }

  if (
    applicationId.get()?.application_id !== APPLICATION_ID ||
    ![2, 3, 4, 5, SCHEMA_VERSION].includes(Number(version.get()?.user_version))
  ) {
    throw new DatabaseVersionError();
  }

  // 点名检查关键保护，不能用对象总数判断，SQLite 分析索引时也会建立内部表。
  const guards = [...V1_REQUIRED_GUARDS, 'production_runs_active'];
  if (Number(version.get()?.user_version) >= 5) {
    guards.push(
      'lock_recorded_engine',
      'keep_recorded_engine',
      'check_engine_change',
      'voice_engine_fixed',
      'character_engine_insert',
      'character_engine_update',
      'qwen_quote_engine',
      'qwen_run_engine',
      'qwen_dispatch_engine'
    );
  }
  const objects = new Set(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type IN ('trigger','index')")
      .all()
      .map(({ name }) => name)
  );
  if (guards.some((name) => !objects.has(name))) {
    throw new DatabaseVersionError();
  }
  if (!db.prepare('SELECT workspace_id, default_chat FROM preferences WHERE id=1').get()) {
    throw new DatabaseVersionError();
  }
  const upgradingV5 = version.get()?.user_version === 5;
  const upgradingV4 = version.get()?.user_version === 4;
  const upgradingV2 = version.get()?.user_version === 2;
  if (upgradingV2) migrateV2ToV3(db, userDataDirectory, transaction, upgradingV1);
  if (version.get()?.user_version === 3) {
    // v4 只更新两个派发保护。使用与新库相同的定义，不改动既有报价、授权和回执。
    if (!upgradingV2) createPreMigrationBackup(db, userDataDirectory, 3);
    const schema = readFileSync(SCHEMA_PATH, 'utf8');
    transaction(db, () => {
      for (const name of ['guard_send', 'job_send']) {
        const start = schema.indexOf('CREATE TRIGGER ' + name + ' ');
        const end = schema.indexOf('END;', start);
        if (start < 0 || end < 0) throw new DatabaseVersionError();
        db.exec('DROP TRIGGER ' + name);
        db.exec(schema.slice(start, end + 4));
      }
      db.exec('PRAGMA user_version = 4');
    });
  }
  if (version.get()?.user_version === 4) {
    if (upgradingV4) createPreMigrationBackup(db, userDataDirectory, 4);
    const schema = readFileSync(SCHEMA_PATH, 'utf8');
    const start = schema.indexOf('-- v5 speech engines');
    const end = schema.indexOf('-- end v5', start);
    if (start < 0 || end < start) throw new DatabaseVersionError();
    transaction(db, () => {
      db.exec(schema.slice(start, end));
      if (db.prepare('PRAGMA foreign_key_check').get()) throw new DatabaseVersionError();
      db.exec('PRAGMA user_version = 5');
    });
  }
  if (version.get()?.user_version === 5) {
    if (upgradingV5) createPreMigrationBackup(db, userDataDirectory, 5);
    const schema = readFileSync(SCHEMA_PATH, 'utf8');
    // 更换两张约束变更的表，保留旧请求、外键及全部不可变保护。虚拟列由历史清单推导。
    db.exec('PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON');
    try {
      transaction(db, () => {
        const objects = db
          .prepare(
            `SELECT name,type,sql FROM sqlite_schema WHERE sql IS NOT NULL AND
          ((tbl_name IN ('quotes','request_refs') AND type IN ('trigger','index'))
           OR name IN ('guard_send','mix_same_episode','qwen_run_engine','qwen_dispatch_engine'))`
          )
          .all();
        for (const row of objects) db.exec('DROP ' + row.type + ' "' + String(row.name).replaceAll('"', '""') + '"');
        for (const name of ['quotes', 'request_refs']) {
          const start = schema.indexOf('CREATE TABLE ' + name + ' (');
          const end = schema.indexOf(') STRICT;', start);
          if (start < 0 || end < start) throw new DatabaseVersionError();
          db.exec('ALTER TABLE ' + name + ' RENAME TO old_' + name);
          db.exec(schema.slice(start, end + 9));
          const cols = db
            .prepare('PRAGMA table_info(' + name + ')')
            .all()
            .map((row) => row.name)
            .join(',');
          db.exec('INSERT INTO ' + name + ' SELECT ' + cols + ' FROM old_' + name + '; DROP TABLE old_' + name);
        }
        for (const row of objects) {
          const start = schema.indexOf('CREATE TRIGGER ' + row.name + ' ');
          db.exec(start < 0 ? String(row.sql) : schema.slice(start, schema.indexOf('END;', start) + 4));
        }
        if (db.prepare('PRAGMA foreign_key_check').get()) throw new DatabaseVersionError();
        if (
          !db
            .prepare('PRAGMA table_info(requests)')
            .all()
            .some((c) => c.name === 'trial_choice')
        ) {
          db.exec(
            "ALTER TABLE requests ADD COLUMN trial_choice TEXT CHECK(trial_choice IN ('pending','adopted','discarded'))"
          );
        }
        db.exec('PRAGMA user_version=6');
      });
    } finally {
      db.exec('PRAGMA legacy_alter_table=OFF; PRAGMA foreign_keys=ON');
    }
  }
  db.exec(
    'CREATE TABLE IF NOT EXISTS voice_cloud_deletions (voice_id TEXT PRIMARY KEY REFERENCES voices(id), request_id TEXT NOT NULL, deleted_at INTEGER NOT NULL) STRICT;'
  );
  // 旧库仅补独立校对表，不推断曾经的确认，不触碰稿件、录音和回执。
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='episode_speaker_reviews'").get()) {
    const schema = readFileSync(SCHEMA_PATH, 'utf8');
    const start = schema.indexOf('CREATE TABLE IF NOT EXISTS episode_speaker_reviews (');
    const end = schema.indexOf(';', start);
    if (start < 0 || end < start) throw new DatabaseVersionError();
    db.exec(schema.slice(start, end + 1));
  }
  // 同版本已有项目只补充独立的可选声线建议表，不改写任何角色或既有录音。
  db.exec(`CREATE TABLE IF NOT EXISTS character_voice_advice (
  work_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  preview TEXT NOT NULL,
  used_outline INTEGER NOT NULL CHECK(used_outline IN (0,1)),
  PRIMARY KEY(work_id,character_id),
  FOREIGN KEY(work_id,character_id) REFERENCES characters(work_id,id) ON DELETE CASCADE
) STRICT;`);
};

/**
 * 仅在主进程取得单实例锁后执行。进程中断不代表服务商未受理，保留回执且不重发。
 * 先结束在途步骤，再暂停所属 AI 任务与后台制作任务，保留已验收的分块、音效与录音供作者继续。
 */
const recoverInterruptedTasks = (db: DatabaseSync): void => {
  transaction(db, () => {
    const now = Date.now();
    db.prepare(
      `UPDATE ai_steps SET state='interrupted', finished_at=max(started_at, ?), error_code='PROCESS_EXIT'
       WHERE state='running'`
    ).run(now);
    db.prepare(
      `UPDATE ai_runs SET state='paused', updated_at=max(updated_at, ?), reason_code='PROCESS_EXIT'
       WHERE state='running'`
    ).run(now);
    db.prepare(
      `UPDATE production_run_effects
       SET state='unknown', error_message='应用意外退出时请求结果未知，请核对百炼账单后再决定是否重试。', updated_at=max(updated_at, ?)
       WHERE state='sending'`
    ).run(now);
    db.prepare(
      `UPDATE production_runs
       SET state='paused', reason_code='PROCESS_EXIT',
           error_message='应用意外退出，已保留完成的音效与录音，请核对后继续。',
           updated_at=max(updated_at, ?)
       WHERE state IN ('running_sfx','verifying_scope','running_speech','mixing')`
    ).run(now);
    db.exec(`
      UPDATE generation_jobs SET state='unknown' WHERE state='sending';
      UPDATE requests SET state='unknown' WHERE state='sending';
    `);
  });
};

/**
 * 在 Electron 的用户数据目录打开业务库。配置按连接生效，窗口偏好仍由原有服务管理。
 * 失败时关闭连接，未提交的初始化事务由 SQLite 回滚，禁止自动清库重建。
 */
const openWorkspaceDatabase = (userDataDirectory: string): DatabaseSync => {
  mkdirSync(userDataDirectory, { recursive: true });
  const db = new DatabaseSync(path.join(userDataDirectory, 'foleystage.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON;');
    ensureSchema(db, userDataDirectory);
    ensureStudioTasks(db);
    if (db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode !== 'wal') {
      throw new Error('无法启用本地数据库的 WAL 日志。');
    }
    recoverInterruptedTasks(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
};

let connection: DatabaseSync | undefined;

/**
 * 应用就绪时初始化一次。重复调用不会把本进程正在执行的工作误判为中断。
 */
export const initializeDatabase = (userDataDirectory: string): void => {
  connection ??= openWorkspaceDatabase(userDataDirectory);
};

/**
 * 仅供主进程内的业务服务取用。渲染进程不能传入 SQL 或数据库路径。
 */
export const getDatabase = (): DatabaseSync => {
  if (!connection) throw new Error('本地数据库尚未打开。');
  return connection;
};

/**
 * 在应用确定退出后释放连接，取消关窗或重建窗口时继续复用原连接。
 */
export const closeDatabase = (): void => {
  connection?.close();
  connection = undefined;
};
