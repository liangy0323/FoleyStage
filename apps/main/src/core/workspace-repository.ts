import type { DatabaseSync } from 'node:sqlite';

import type { StudioCounts } from '@/types';

/**
 * 在一个读快照内统计工作台资产，空剧也计数。音频文件、历史版本和试听候选不参与统计。
 * 只在主进程调用，数据库错误向上抛出，避免将读取失败显示成空工作室。
 */
export const readStudioCounts = (db: DatabaseSync): StudioCounts => {
  const row = db
    .prepare(
      `
    SELECT
      (SELECT count(*) FROM works) AS dramaCount,
      (SELECT count(*) FROM voices WHERE archived_at IS NULL AND kind IN ('designed','cloned')) AS voiceCount,
      (SELECT count(*) FROM library_items WHERE removed_at IS NULL AND kind='sfx') AS sfxCount,
      (SELECT count(*) FROM library_items WHERE removed_at IS NULL AND kind='bgm') AS bgmCount
  `
    )
    .get();
  if (!row) throw new Error('未能读取工作室概况。');
  return {
    dramaCount: Number(row.dramaCount),
    voiceCount: Number(row.voiceCount),
    sfxCount: Number(row.sfxCount),
    bgmCount: Number(row.bgmCount),
  };
};
