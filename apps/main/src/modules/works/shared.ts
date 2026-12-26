import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { readMedia, unlinkManagedFile } from '@/infrastructure/storage';
import type { ReclaimableManagedFile } from '@/types';

/** 读取 episodes e 的 mixes m 时，采用了不同录音的段须重新顺接。旧母带保留供回听。 */
export const CURRENT_MIX_REVISION = `CASE WHEN NOT EXISTS (
  SELECT 1 FROM segment_picks p
  JOIN mix_items i ON i.work_id=p.work_id AND i.episode_id=p.episode_id AND i.segment_id=p.segment_id
  WHERE p.work_id=e.work_id AND p.episode_id=e.id AND p.script_rev=e.script_rev AND i.mix_rev=e.mix_rev
    AND p.request_id<>i.request_id
) THEN m.script_rev END`;

export const COVER_MAX_BYTES = 512 * 1024;
export const RESERVED_NARRATOR_NAME = '旁白';

/**
 * 作品业务与参数校验错误，主进程 IPC 将保留可读中文信息返回渲染端。
 */
export class WorkError extends Error {}

export const nonEmptyText = (max: number, label: string): z.ZodString =>
  z
    .string()
    .trim()
    .min(1, `${label}不能为空。`)
    .max(max, `${label}不能超过 ${max} 个字符。`)
    .refine((value) => !value.includes('\0'), `${label}包含非法字符。`);

export const optionalText = (max: number, label: string): z.ZodString =>
  z
    .string()
    .trim()
    .max(max, `${label}不能超过 ${max} 个字符。`)
    .refine((value) => !value.includes('\0'), `${label}包含非法字符。`);

export const imageBytesSchema: z.ZodType<Uint8Array> = z
  .instanceof(Uint8Array)
  .refine((bytes) => bytes.byteLength > 0 && bytes.byteLength <= COVER_MAX_BYTES, '图片大小须在 512 KB 以内。');

export const safeIdSchema = (label: string): z.ZodString =>
  z
    .string()
    .trim()
    .min(1, `${label}不能为空。`)
    .max(160, `${label}长度超出限制。`)
    .refine((value) => !value.includes('\0') && !/[/\\]/.test(value), `${label}格式无效。`);

export const workIdSchema: z.ZodString = safeIdSchema('作品标识');

export const formatZodError = (error: z.ZodError, fallback: string): WorkError => {
  const first = error.issues[0]?.message;
  return new WorkError(first || fallback);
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

export const checkRoot = (db: DatabaseSync, expectedRoot: string): void => {
  if (rootOf(db) !== expectedRoot) {
    throw new WorkError('工作目录已变更，请重新保存。');
  }
};

export const readImageDataUrl = async (
  db: DatabaseSync,
  root: string,
  assetId: string
): Promise<string | undefined> => {
  try {
    const data = await readMedia(db, root, assetId, 'image');
    const { mime } = detectManagedImage(data);
    return `data:${mime};base64,${data.toString('base64')}`;
  } catch {
    return undefined;
  }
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

export const collectUnreferencedAssetsInTx = (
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

export const unlinkReclaimableFiles = async (files: readonly ReclaimableManagedFile[]): Promise<void> => {
  for (const file of files) {
    await unlinkManagedFile(file.workRoot, file.relativePath).catch(() => undefined);
  }
};
