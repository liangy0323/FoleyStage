import type { DatabaseSync } from 'node:sqlite';
import { createPreMigrationBackup } from './v2-production-runs';

/** 只追加可空诊断字段。旧请求缺少现场数据，不能用报价时间或混音时间填充。 */
export const migrateV2ToV3 = (
  db: DatabaseSync,
  userDataDirectory: string,
  transaction: (database: DatabaseSync, write: () => void) => void,
  backedUpV1: boolean
): void => {
  if (!backedUpV1) createPreMigrationBackup(db, userDataDirectory, 2);
  transaction(db, () => {
    db.exec(`
      ALTER TABLE requests ADD COLUMN started_at INTEGER;
      ALTER TABLE requests ADD COLUMN finished_at INTEGER;
      ALTER TABLE requests ADD COLUMN failure_stage TEXT;
      ALTER TABLE requests ADD COLUMN error_code TEXT;
      ALTER TABLE requests ADD COLUMN wait_ms INTEGER CHECK(wait_ms >= 0);
      ALTER TABLE requests ADD COLUMN headers_ms INTEGER CHECK(headers_ms >= 0);
      ALTER TABLE requests ADD COLUMN download_ms INTEGER CHECK(download_ms >= 0);
      ALTER TABLE requests ADD COLUMN save_ms INTEGER CHECK(save_ms >= 0);
      PRAGMA user_version = 3;
    `);
  });
};
