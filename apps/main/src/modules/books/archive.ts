import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { rootOf, WorkError } from '@/modules/works/shared';

const safeWorkDir = (workRoot: string, workId: string): string => {
  if (!workId || workId.includes('..') || /[\\/:*?"<>|]/.test(workId)) {
    throw new WorkError('作品标识无效。');
  }
  return path.join(workRoot, 'projects', workId);
};

/**
 * 返回作品故事档案副本路径：`<workRoot>/projects/<workId>/book.md`。
 */
export const workBookMdPath = (workRoot: string, workId: string): string =>
  path.join(safeWorkDir(workRoot, workId), 'book.md');

/**
 * 将权威数据库稿 works.outline_md 原子同步至 `<workRoot>/projects/<workId>/book.md` 可重建副本。
 */
export const syncWorkBookMdCopy = async (workRoot: string, workId: string, outlineMd: string | null): Promise<void> => {
  const trimmed = outlineMd?.trim();
  if (!trimmed) return;
  const dir = safeWorkDir(workRoot, workId);
  const target = path.join(dir, 'book.md');
  const tmp = path.join(dir, `.book-${randomUUID()}.tmp`);
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(tmp, trimmed + '\n', 'utf8');
    await rename(tmp, target);
  } catch {
    await unlink(tmp).catch(() => undefined);
  }
};

/**
 * 核对受管副本 `<workRoot>/projects/<workId>/book.md`：若已被外部删除或内容落后，立即按 works.outline_md 无损重建。
 */
export const ensureWorkBookMdCopy = async (db: DatabaseSync, workId: string): Promise<boolean> => {
  const row = db.prepare('SELECT outline_md FROM works WHERE id = ?').get(workId);
  const outlineMd = row?.outline_md ? String(row.outline_md).trim() : '';
  if (!outlineMd) return false;
  const target = workBookMdPath(rootOf(db), workId);
  const expected = outlineMd + '\n';
  try {
    const existing = await readFile(target, 'utf8');
    if (existing === expected) return false;
  } catch {
    // 副本缺失，按数据库权威稿重建
  }
  await syncWorkBookMdCopy(rootOf(db), workId, outlineMd);
  return true;
};

/**
 * 删除作品时顺带清理可重建的 `<workRoot>/projects/<workId>/book.md` 副本。
 */
export const removeWorkBookMdCopy = async (workRoot: string, workId: string): Promise<void> => {
  try {
    const target = workBookMdPath(workRoot, workId);
    await rm(target, { force: true });
  } catch {
    // 忽略已缺失的副本文件
  }
};
