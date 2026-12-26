import { arkPresets } from '@/modules/voices/ark-presets';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, realpath, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { LocalInspection, ReleaseCheck } from '@foleystage/shared';
import { SettingsError } from './validation';

const digest = (value: string): string => createHash('sha256').update(value).digest('hex');

export const verifyWorkspace = async (root: string): Promise<void> => {
  try {
    if (!path.isAbsolute(root)) throw new Error();
    await mkdir(root, { recursive: true });
    const dir = await readdir(root, { withFileTypes: true });
    for (const item of dir) {
      if (['projects', 'voices', 'imports', 'cache'].includes(item.name.toLowerCase()) && !item.isDirectory())
        throw new Error();
    }
    const probe = path.join(root, '.foleystage-' + randomUUID());
    const file = await open(probe, 'wx');
    try {
      await file.writeFile('ok');
    } finally {
      await file.close();
      await unlink(probe);
    }
  } catch {
    throw new SettingsError('工作目录不可读写，请检查路径和权限。');
  }
};

// 只管理可重新下载的内置试听。路径由主进程计算，不接受来自页面的文件名。
export const cacheDirectory = async (root: string, create = false): Promise<string> => {
  let dir = await realpath(root);
  for (const part of ['cache', 'foleystage']) {
    dir = path.join(dir, part);
    if (create) await mkdir(dir, { recursive: true });
    if (!(await lstat(dir)).isDirectory() || path.relative(dir, await realpath(dir)))
      throw new SettingsError('缓存目录异常，已停止操作。');
  }
  return dir;
};

const previewName = (id: string): string => 'preview-' + digest(id) + '.wav';

export const readPreview = async (root: string, id: string): Promise<Buffer> => {
  const file = path.join(await cacheDirectory(root), previewName(id));
  const info = await lstat(file);
  if (!info.isFile() || info.size > 32 * 1024 * 1024) throw new Error('缓存不可用');
  return readFile(file);
};

export const cachePreview = async (root: string, id: string, data: Buffer): Promise<void> => {
  const file = path.join(await cacheDirectory(root, true), previewName(id));
  await writeFile(file, data, { flag: 'wx' });
};

const preference = (db: DatabaseSync): Record<string, unknown> =>
  db.prepare('SELECT work_root,cache_cleared_at FROM preferences WHERE id=1').get()! as Record<string, unknown>;

const scan = async (
  db: DatabaseSync,
  root: string
): Promise<{ files: Array<{ file: string; size: number; mtime: number; ino: number }>; revision: string }> => {
  const names = db
    .prepare("SELECT id FROM voices WHERE kind='builtin' ORDER BY id")
    .all()
    .map((row) => previewName(String(row.id)));
  const files = [];
  const dir = await cacheDirectory(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (dir) {
    // 火山样例可在绑定前试听，缓存不以角色是否已使用为前提。
    const allowed = new Set([...names, ...arkPresets.map((p) => previewName(p.id))]);
    for (const name of await readdir(dir)) {
      if (!allowed.has(name)) continue;
      const file = path.join(dir, name);
      const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (info?.isFile()) files.push({ file, size: info.size, mtime: info.mtimeMs, ino: info.ino });
    }
  }
  return { files, revision: digest(JSON.stringify([root, files])) };
};

export const inspectLocal = async (db: DatabaseSync): Promise<LocalInspection> => {
  const row = preference(db);
  const workRoot = String(row.work_root);
  const workspaceReady = await verifyWorkspace(workRoot).then(
    () => true,
    () => false
  );
  const cache = workspaceReady ? await scan(db, workRoot).catch(() => null) : null;
  return {
    workRoot,
    workspaceReady,
    cacheBytes: cache ? cache.files.reduce((sum, f) => sum + f.size, 0) : null,
    cacheRevision: cache?.revision ?? '',
    cacheClearedAt: row.cache_cleared_at === null ? null : Number(row.cache_cleared_at),
  };
};

export const clearCache = async (db: DatabaseSync, revision: string): Promise<number> => {
  const root = String(preference(db).work_root);
  const cache = await scan(db, root);
  if (!revision || revision !== cache.revision) throw new SettingsError('缓存已变化，请核对最新大小后重新确认。');
  let freedBytes = 0;
  for (const item of cache.files) {
    if (preference(db).work_root !== root || (await cacheDirectory(root)) !== path.dirname(item.file))
      throw new SettingsError('目录已变化，请重新确认。');
    const current = await lstat(item.file);
    if (!current.isFile() || current.ino !== item.ino || current.mtimeMs !== item.mtime || current.size !== item.size)
      throw new SettingsError('缓存文件已变化，请重新确认。');
    await unlink(item.file);
    freedBytes += item.size;
  }
  if (cache.files.length)
    db.prepare('UPDATE preferences SET cache_cleared_at=? WHERE id=1 AND work_root=?').run(Date.now(), root);
  return freedBytes;
};

const releaseParts = (version: unknown): number[] => {
  if (typeof version !== 'string' || !/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.test(version))
    throw new Error();
  return version.split('.').map(Number);
};

// 只读取部署方指定的稳定版元数据。检查不下载可执行文件，不启动安装。
export const checkUpdates = async (
  current: string,
  source = process.env.FOLEYSTAGE_UPDATE_URL,
  request = fetch
): Promise<ReleaseCheck> => {
  if (!source?.trim()) return { status: 'error', message: '未配置更新源，暂时无法检查更新。' };
  try {
    const url = new URL(source);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error();
    const res = await request(url, { signal: AbortSignal.timeout(10000), redirect: 'error', cache: 'no-store' });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error();
    }
    const reader = res.body.getReader();
    let size = 0;
    const chunks = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16384) {
        await reader.cancel();
        throw new Error();
      }
      chunks.push(value);
    }
    const latestVersion = JSON.parse(Buffer.concat(chunks).toString('utf8')).version;
    const local = releaseParts(current);
    const diff =
      releaseParts(latestVersion)
        .map((n, i) => n - local[i])
        .find((n) => n !== 0) ?? 0;
    return diff > 0
      ? { status: 'available', latestVersion, message: '发现新版本 v' + latestVersion + '，未下载安装。' }
      : { status: 'current', latestVersion, message: '当前已是最新稳定版。' };
  } catch {
    return { status: 'error', message: '检查更新失败，请检查网络或更新源后重试。' };
  }
};
