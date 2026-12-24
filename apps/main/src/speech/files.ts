import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, stat, writeFile, link, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { parseBuffer } from 'music-metadata';
import type { SpeechInput } from '@foleystage/shared';
import { builtinRoot } from '@/core/builtin-library';

export class SpeechError extends Error {}
export const sha = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
export const hash = (value: unknown): string => sha(JSON.stringify(value));

/**
 * 千问 Plus 试镜及 Next 音效的部分完整响应沿用流式 WAV 的长度占位值。仅识别固定的 PCM16 头和成对占位值。
 * 收齐 HTTP 响应后按完整帧数还原长度，若有服务端时长，再按其整秒精度交叉校验。
 * 普通 WAV、用户上传的文件和其他格式不做推断，继续由 waveInfo 严格校验。
 */
export const normalizeQwenWav = (bytes: Buffer, duration?: number): Buffer => {
  if (
    bytes.length <= 44 ||
    bytes.readUInt32LE(4) !== 0x7fffffbf ||
    bytes.readUInt32LE(40) !== 0x7fffff9b ||
    bytes.toString('latin1', 0, 4) !== 'RIFF' ||
    bytes.toString('latin1', 8, 16) !== 'WAVEfmt ' ||
    bytes.readUInt32LE(16) !== 16 ||
    bytes.readUInt16LE(20) !== 1 ||
    bytes.readUInt16LE(34) !== 16 ||
    bytes.toString('latin1', 36, 40) !== 'data'
  )
    return bytes;
  const size = bytes.length - 44;
  const frame = bytes.readUInt16LE(32);
  const rate = bytes.readUInt32LE(24);
  const channels = bytes.readUInt16LE(22);
  if (
    ![1, 2].includes(channels) ||
    frame !== channels * 2 ||
    size % frame ||
    rate < 8000 ||
    rate > 192000 ||
    bytes.readUInt32LE(28) !== rate * frame ||
    (duration !== undefined && Math.abs(size / frame / rate - duration) > 0.5)
  )
    throw new SpeechError('音频帧或时长与回执不符。');
  const wav = Buffer.from(bytes);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.writeUInt32LE(size, 40);
  return wav;
};

/** 逐块核实 RIFF 长度与实际帧数，拒绝只有文件头的样音及截断下载。 */
export const waveInfo = (
  bytes: Buffer,
  includeWave = false
): { rate: number; channels: number; bits: number; seconds: number; wave?: number[] } => {
  const invalid = new SpeechError('WAV 文件损坏或不完整。');
  if (
    bytes.length < 44 ||
    bytes.toString('ascii', 0, 4) !== 'RIFF' ||
    bytes.toString('ascii', 8, 12) !== 'WAVE' ||
    bytes.readUInt32LE(4) + 8 !== bytes.length
  )
    throw invalid;
  let rate = 0,
    frame = 0,
    channels = 0,
    bits = 0,
    dataStart = 0,
    size = 0;
  for (let i = 12; i < bytes.length; ) {
    if (i + 8 > bytes.length) throw invalid;
    const tag = bytes.toString('ascii', i, i + 4);
    const length = bytes.readUInt32LE(i + 4);
    const start = i + 8;
    if (start + length + (length % 2) > bytes.length) throw invalid;
    if (tag === 'fmt ') {
      if (rate || length < 16 || bytes.readUInt16LE(start) !== 1) throw invalid;
      channels = bytes.readUInt16LE(start + 2);
      rate = bytes.readUInt32LE(start + 4);
      frame = bytes.readUInt16LE(start + 12);
      bits = bytes.readUInt16LE(start + 14);
      if (
        rate < 8000 ||
        rate > 192000 ||
        ![1, 2].includes(channels) ||
        ![8, 16, 24, 32].includes(bits) ||
        frame !== (channels * bits) / 8 ||
        bytes.readUInt32LE(start + 8) !== rate * frame
      )
        throw invalid;
    }
    if (tag === 'data') {
      if (!frame || size || !length) throw invalid;
      dataStart = start;
      size = length;
    }
    i = start + length + (length % 2);
  }
  if (!frame || !size || size % frame) throw invalid;
  const info = { seconds: size / frame / rate, rate, channels, bits };
  if (!includeWave) return info;
  // 入库列表只需 28 个峰值，逐个采样取绝对值，避免左右声道抵消。
  const wave = Array<number>(28).fill(0);
  const width = bits / 8;
  for (let offset = 0; offset < size; offset += width) {
    const index = Math.floor((offset / size) * wave.length);
    const value = width === 1 ? bytes[dataStart + offset] - 128 : bytes.readIntLE(dataStart + offset, width);
    wave[index] = Math.max(wave[index], Math.abs(value));
  }
  const peak = Math.max(1, ...wave);
  return { ...info, wave: wave.map((value) => Math.round((100 * value) / peak)) };
};

export const inspectClone = async (
  input: Extract<SpeechInput, { kind: 'clone' }>
): Promise<{ sha: string; durationMs: number; mime: string }> => {
  const bytes = Buffer.from(input.audio);
  const ext = path.extname(input.fileName).toLowerCase().slice(1);
  let seconds: number | undefined, rate: number | undefined, channels: number | undefined;
  if (ext === 'wav') {
    const info = waveInfo(bytes);
    if (info.bits !== 16) throw new SpeechError('请提供 16 位 WAV 干声。');
    ({ seconds, rate, channels } = info);
  } else {
    const meta = await parseBuffer(bytes, undefined, { duration: true, skipCovers: true }).catch(() => null);
    const fmt = meta?.format;
    const ok =
      ext === 'mp3'
        ? fmt?.container === 'MPEG' && fmt.codec?.endsWith('Layer 3')
        : ext === 'm4a' && bytes.toString('ascii', 4, 8) === 'ftyp' && /mp4a|aac|alac/i.test(fmt?.codec ?? '');
    if (!ok) throw new SpeechError('无法识别干声，请核对 WAV、MP3 或 M4A 文件内容。');
    seconds = fmt?.duration;
    rate = fmt?.sampleRate;
    channels = fmt?.numberOfChannels;
  }
  if (!seconds || seconds < 5 || seconds > 60 || !rate || rate < 16000 || !channels || channels > 2)
    throw new SpeechError('干声须为 5–60 秒、至少 16 kHz 的单声道或双声道录音。');
  return {
    sha: sha(bytes),
    durationMs: Math.round(seconds * 1000),
    mime: ext === 'mp3' ? 'audio/mpeg' : ext === 'm4a' ? 'audio/mp4' : 'audio/wav',
  };
};
const within = (root: string, file: string) => {
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
    throw new SpeechError('音频位置超出工作目录。');
  return file;
};

/** 只使用受管相对路径。创建时逐级验证真实目录，避免沿符号链接越界写入。 */
const locate = async (root: string, relative: string, create = false) => {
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
const mediaLimit = (kind: 'image' | 'audio', relative: string) =>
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
) => {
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
