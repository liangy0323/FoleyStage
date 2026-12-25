import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, stat, writeFile, link, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { sha, SpeechError } from '@/infrastructure/audio';
import { builtinRoot } from './builtin-catalog';

const within = (root: string, file: string): string => {
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
    throw new SpeechError('音频位置超出工作目录。');
  return file;
};

/** 只使用受管相对路径。创建时逐级验证真实目录，避免沿符号链接越界写入。 */
const locate = async (root: string, relative: string, create = false): Promise<string> => {
  if (
    !path.isAbsolute(root) ||
    path.isAbsolute(relative) ||
    relative.includes(':') ||
    relative.split(/[\\/]/).some((p) => !p || p === '..' || p === '.')
  )
    throw new SpeechError('音频路径无效。');
  if (create) await mkdir(root, { recursive: true });
  const base = await realpath(root);
  if (!create) return within(base, await realpath(path.resolve(base, relative)));
  let dir = base;
  for (const name of path.dirname(relative).split(/[\\/]/)) {
    const next = within(base, path.join(dir, name));
    await mkdir(next, { recursive: true });
    dir = within(base, await realpath(next));
  }
  return within(base, path.join(dir, path.basename(relative)));
};

const mediaLimit = (kind: 'image' | 'audio', relative: string): number =>
  kind === 'image'
    ? (relative.startsWith('projects/covers/') || relative.startsWith('projects/avatars/') ? 512 : 256) * 1024
    : (relative.startsWith('projects/mixes/') ? 512 : relative.startsWith('imports/') ? 128 : 32) * 1024 * 1024;

const assetRootOf = (db: DatabaseSync, id: string, fallback: string): string => {
  const hasTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='asset_roots'").get();
  if (!hasTable) return fallback;
  return String(db.prepare('SELECT work_root FROM asset_roots WHERE asset_id=?').get(id)?.work_root ?? fallback);
};

export const readAudio = (db: DatabaseSync, root: string, id: string): Promise<Buffer> =>
  readMedia(db, root, id, 'audio');

export const readMedia = async (
  db: DatabaseSync,
  root: string,
  id: string,
  kind: 'audio' | 'image'
): Promise<Buffer> => {
  const entry = db.prepare('SELECT relative_path,sha256 FROM assets WHERE id=? AND kind=?').get(id, kind);
  if (!entry) throw new SpeechError('未找到本地音频。');
  const relative = String(entry.relative_path);
  const file =
    id.startsWith('builtin:') && relative.startsWith('builtin/')
      ? await locate(builtinRoot, relative.slice('builtin/'.length))
      : await locate(assetRootOf(db, id, root), relative);
  const info = await stat(file);
  if (!info.isFile() || info.size > mediaLimit(kind, relative)) throw new SpeechError('音频文件不可用。');
  const data = await readFile(file);
  if (sha(data) !== entry.sha256) throw new SpeechError('本地音频已损坏，请检查文件。');
  return data;
};

/** 文件完整写入后再登记资产。候选仅关联任务，显式保存时才进全局库。 */
export const storeAudio = async (
  db: DatabaseSync,
  root: string,
  folder: string,
  data: Buffer,
  ext = 'wav'
): Promise<string> => storeMedia(db, root, folder, data, ext, 'audio');

export const storeAvatar = (db: DatabaseSync, root: string, data: Buffer): Promise<string> =>
  storeMedia(db, root, 'voices/avatars', data, 'png', 'image');

/**
 * 将作品封面原子落盘至受管目录并按内容摘要去重登记到 assets(kind='image')。
 */
export const storeCover = (
  db: DatabaseSync,
  root: string,
  data: Buffer,
  ext: 'png' | 'jpg' | 'webp'
): Promise<string> => storeMedia(db, root, 'projects/covers', data, ext, 'image');

/**
 * 将角色自定义头像原子落盘至受管目录并按内容摘要去重登记到 assets(kind='image')。
 */
export const storeCharacterAvatar = (
  db: DatabaseSync,
  root: string,
  data: Buffer,
  ext: 'png' | 'jpg' | 'webp'
): Promise<string> => storeMedia(db, root, 'projects/avatars', data, ext, 'image');

/**
 * 在校验目标文件位于受管工作目录内部后安全删除孤立资产文件，文件已不存在时忽略。
 */
export const unlinkManagedFile = async (root: string, relative: string): Promise<void> => {
  try {
    const file = await locate(root, relative, false);
    await unlink(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return;
    throw error;
  }
};

const storeMedia = async (
  db: DatabaseSync,
  root: string,
  folder: string,
  data: Buffer,
  ext: string,
  kind: 'audio' | 'image'
): Promise<string> => {
  if (!data.length || data.length > mediaLimit(kind, folder + '/')) throw new SpeechError('文件大小超过限制。');
  const digest = sha(data);
  const lookup = () =>
    db.prepare('SELECT id FROM assets WHERE kind=? AND sha256=?').get(kind, digest)?.id as string | undefined;
  const old = lookup();
  if (old) {
    await readMedia(db, root, old, kind);
    return old;
  }
  const relative = folder + '/' + digest + '.' + ext;
  const file = await locate(root, relative, true);
  const temp = file + '.' + randomUUID() + '.part';
  try {
    await writeFile(temp, data, { flag: 'wx' });
    try {
      await link(temp, file);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== 'EEXIST' ||
        sha(await readFile(await locate(root, relative))) !== digest
      )
        throw error;
    }
  } finally {
    await unlink(temp).catch(() => {});
  }
  if (db.prepare('SELECT work_root FROM preferences WHERE id=1').get()?.work_root !== root)
    throw new SpeechError('工作目录已改变，请检查后继续。');
  db.prepare('INSERT INTO assets(id,kind,relative_path,sha256) VALUES(?,?,?,?) ON CONFLICT(sha256) DO NOTHING').run(
    randomUUID(),
    kind,
    relative,
    digest
  );
  const id = lookup();
  if (!id) throw new SpeechError('音频未成功保存。');
  return id;
};
