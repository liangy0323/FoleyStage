import { ffmpegBinary } from './ffmpeg';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, constants, mkdir, open, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type {
  EpisodeExportFormat,
  EpisodeExportSummary,
  EpisodeLine,
  EpisodeLoudnessLufs,
  EpisodeStudioDetail,
  ExportMixInput,
  ExportMixResult,
  ExportedFileItem,
  WorkCharacterSummary,
} from '@foleystage/shared';
import { transaction } from '@/core/database';
import { WorkError, rootOf } from '@/core/works';
import { readAudio } from '@/speech/files';
import type { DecodedStereoPcm, MixPlanDocument } from '@/types';
import { decodeAudioToStereo48k, encodeStereo48kToWav, renderMixPlanToAudio } from './episode-mixer';

const idSchema = z.string().trim().min(1).max(160);

const exportMixSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  mixRev: z.number().int().positive(),
  format: z.enum(['wav', 'mp3_320', 'flac', 'stems']),
  loudnessLufs: z.union([z.literal(-16), z.literal(-14), z.null()]),
  withLrc: z.boolean(),
  destinationDir: z.string().trim().min(1, '请选择有效的导出目录。').max(512),
  baseName: z.string().trim().max(120).optional(),
});

const sha256Hex = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

const sanitizeFileBaseName = (raw: string): string => {
  const printable = Array.from(raw, (ch) => (ch.charCodeAt(0) < 32 ? ' ' : ch)).join('');
  const cleaned = printable
    .replace(/[<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  return cleaned.slice(0, 96) || '幕声成片';
};

/**
 * 将毫秒时间戳格式化为标准 LRC 标签 `[mm:ss.xx]`（精确到百分之一秒，如 19200ms -> `[00:19.20]`）。
 */
export const formatLrcTimestamp = (ms: number): string => {
  const safe = Math.max(0, Math.round(ms));
  const centis = Math.round(safe / 10);
  const minutes = Math.floor(centis / 6000);
  const seconds = Math.floor((centis % 6000) / 100);
  const hundredths = centis % 100;
  return `[${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(hundredths).padStart(2, '0')}]`;
};

/**
 * 依据锁定的 MixPlan v1 与当前剧本的公开称呼生成同步 LRC 字幕文本（不修改音频与剧本）。
 */
export const buildLrcFromMixPlan = (
  plan: MixPlanDocument,
  lines: ReadonlyArray<Pick<EpisodeLine, 'id' | 'characterId' | 'publicName' | 'body'>>,
  characters: ReadonlyArray<Pick<WorkCharacterSummary, 'id' | 'name'>>,
  meta?: { title?: string; artist?: string }
): string => {
  const lineById = new Map(lines.map((l) => [l.id, l]));
  const charById = new Map(characters.map((c) => [c.id, c.name]));
  const markByKey = new Map(plan.marks.map((m) => [`${m.requestId}:${m.lineId}`, m]));

  const out: string[] = [];
  if (meta?.title) out.push(`[ti:${meta.title}]`);
  if (meta?.artist) out.push(`[ar:${meta.artist}]`);

  for (const sp of plan.speech) {
    for (const lid of sp.lineIds) {
      const line = lineById.get(lid);
      if (!line) continue;
      const mark = markByKey.get(`${sp.requestId}:${lid}`);
      const absStartMs = sp.startMs + (mark ? mark.startMs : 0);
      const speaker =
        line.publicName?.trim() || (line.characterId ? charById.get(line.characterId) : '') || '旁白';
      const cleanBody = line.body.replace(/\r?\n/g, ' ').trim();
      out.push(`${formatLrcTimestamp(absStartMs)}${speaker}：${cleanBody}`);
    }
  }
  return out.join('\n') + '\n';
};

/**
 * 利用本机 FFmpeg ebur128 测量母带集成响度（LUFS）与真峰值（dBTP）。
 */
const measureLoudness = (wavBytes: Buffer): Promise<{ integratedLufs: number; truePeakDbtp: number } | null> =>
  new Promise((resolve) => {
    const proc = spawn(
      ffmpegBinary(),
      ['-hide_banner', '-nostats', '-i', 'pipe:0', '-af', 'ebur128=peak=true', '-f', 'null', '-'],
      { windowsHide: true }
    );
    const stderrChunks: Buffer[] = [];
    proc.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    proc.once('error', () => resolve(null));
    proc.once('close', (code) => {
      if (code !== 0) return resolve(null);
      const text = Buffer.concat(stderrChunks).toString('utf8');
      // 匹配 Summary 段中的 Integrated loudness (I:) 与 True peak (Peak:)
      const summaryIdx = text.lastIndexOf('Summary:');
      const tail = summaryIdx >= 0 ? text.slice(summaryIdx) : text;
      const iMatch = tail.match(/I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/i);
      const pMatch = tail.match(/Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/i);
      if (!iMatch) return resolve(null);
      const integratedLufs = Number(iMatch[1]);
      const truePeakDbtp = pMatch ? Number(pMatch[1]) : -1;
      if (!Number.isFinite(integratedLufs) || integratedLufs < -69) return resolve(null);
      resolve({ integratedLufs, truePeakDbtp: Number.isFinite(truePeakDbtp) ? truePeakDbtp : -1 });
    });
    proc.stdin.on('error', () => undefined);
    proc.stdin.end(wavBytes);
  });

/**
 * 计算单集与分轨共用的统一标量响度增益（保证分轨各自乘以同一线性增益，绝不破坏人声/音效/配乐平衡）。
 */
const computeUnifiedGainDb = (
  targetLufs: EpisodeLoudnessLufs,
  measured: { integratedLufs: number; truePeakDbtp: number } | null
): number => {
  if (targetLufs === null || !measured) return 0;
  const rawGain = targetLufs - measured.integratedLufs;
  const clamped = Math.max(-24, Math.min(18, rawGain));
  // 留出 1 dBTP 真峰值余量防止削波
  const headroom = -1.0 - measured.truePeakDbtp;
  return Number(Math.min(clamped, headroom).toFixed(2));
};

/**
 * 对 48 kHz 立体声浮点缓冲施加统一标量增益并生成 WAV（用于分轨同步缩放，保持三轨比例恒定）。
 */
const encodeScaledTrackToWav = (samples: Float32Array, gainDb: number): Buffer => {
  if (Math.abs(gainDb) < 0.01) return encodeStereo48kToWav(samples);
  const factor = Math.pow(10, gainDb / 20);
  const scaled = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    scaled[i] = samples[i] * factor;
  }
  return encodeStereo48kToWav(scaled);
};

/**
 * 经本机 FFmpeg 将 48 kHz 立体声母带编码为 MP3 320 kbps 或 FLAC（WAV 已由纯 PCM 直接输出）。
 */
const encodeMasterWithFfmpeg = (wavBytes: Buffer, format: 'mp3_320' | 'flac', gainDb: number): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0'];
    if (Math.abs(gainDb) >= 0.01) {
      args.push('-af', `volume=${gainDb.toFixed(2)}dB,alimiter=limit=0.98`);
    }
    if (format === 'mp3_320') {
      args.push('-ar', '48000', '-ac', '2', '-c:a', 'libmp3lame', '-b:a', '320k', '-f', 'mp3', 'pipe:1');
    } else {
      args.push('-ar', '48000', '-ac', '2', '-c:a', 'flac', '-f', 'flac', 'pipe:1');
    }

    const proc = spawn(ffmpegBinary(), args, { windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    proc.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    proc.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    proc.once('error', () => reject(new WorkError('无法启动内置音频编码器，请检查安装文件后重试。')));
    proc.once('close', (code) => {
      if (code === 0 && out.length > 0) {
        resolve(Buffer.concat(out));
      } else {
        const errText = Buffer.concat(err).toString('utf8').trim();
        reject(new WorkError(`成片编码失败（${format}）：${errText || `FFmpeg 退出码 ${code ?? -1}`}`));
      }
    });
    proc.stdin.on('error', () => undefined);
    proc.stdin.end(wavBytes);
  });

const pathExists = async (targetPath: string): Promise<boolean> => {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
};

/**
 * 校验目标导出目录存在且具备写入权限；不可写时明确拒绝，不留任何脏文件或导出记录。
 */
const verifyExportDirWritable = async (dir: string): Promise<string> => {
  if (!path.isAbsolute(dir)) {
    throw new WorkError('请选择有效的绝对导出目录。');
  }
  try {
    await mkdir(dir, { recursive: true });
    await access(dir, constants.W_OK);
    const probe = path.join(dir, `.foleystage-export-${randomUUID()}.tmp`);
    const fh = await open(probe, 'wx');
    try {
      await fh.writeFile('ok');
    } finally {
      await fh.close();
      await unlink(probe).catch(() => undefined);
    }
    return dir;
  } catch {
    throw new WorkError('导出目录不可写或无权限，请更换其他目录后重试导出。');
  }
};

/**
 * 按「同名不覆盖」原则解析唯一交付基名：若主音频、分轨目录或字幕任一重名则自动顺延 ` (2)`、` (3)`。
 */
const resolveNonCollidingBaseName = async (
  dir: string,
  desiredBase: string,
  format: EpisodeExportFormat,
  withLrc: boolean
): Promise<string> => {
  const audioExt = format === 'mp3_320' ? '.mp3' : format === 'flac' ? '.flac' : '.wav';
  for (let suffix = 1; suffix <= 999; suffix++) {
    const candidate = suffix === 1 ? desiredBase : `${desiredBase} (${suffix})`;
    const primaryTarget =
      format === 'stems' ? path.join(dir, `${candidate}-分轨`) : path.join(dir, `${candidate}${audioExt}`);
    if (await pathExists(primaryTarget)) continue;
    if (withLrc && (await pathExists(path.join(dir, `${candidate}.lrc`)))) continue;
    return candidate;
  }
  return `${desiredBase}-${randomUUID().slice(0, 6)}`;
};

/**
 * 原子写入交付文件（临时文件落盘校验后再重命名），失败自动清临时文件。
 */
const writeFileAtomic = async (targetPath: string, data: Buffer): Promise<{ bytes: number; sha256: string }> => {
  const dir = path.dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.tmp-${randomUUID()}`);
  try {
    await writeFile(tmpPath, data, { flag: 'wx' });
    const info = await stat(tmpPath);
    if (!info.isFile() || info.size !== data.length || info.size <= 0) {
      throw new WorkError('导出文件写入校验失败。');
    }
    await rename(tmpPath, targetPath);
    return { bytes: data.length, sha256: sha256Hex(data) };
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    if (error instanceof WorkError) throw error;
    throw new WorkError('导出文件写入失败，请检查磁盘空间与目录权限后重试。', { cause: error });
  }
};

/**
 * 读取单集历史导出记录列表（按时间倒序）。
 */
export const readEpisodeExportsList = (
  db: DatabaseSync,
  workId: string,
  episodeId: string
): EpisodeExportSummary[] =>
  db
    .prepare(
      `SELECT id, mix_rev, format, loudness_target, with_lrc, subtitle_path, output_manifest_json, created_at
       FROM exports
       WHERE work_id = ? AND episode_id = ?
       ORDER BY created_at DESC, rowid DESC`
    )
    .all(workId, episodeId)
    .map((row) => {
      let files: ExportedFileItem[] = [];
      try {
        const parsed = JSON.parse(String(row.output_manifest_json)) as {
          destinationDir?: string;
          files?: Array<{ type: ExportedFileItem['type']; path: string; bytes: number; sha256: string }>;
        };
        const dest = parsed.destinationDir ?? '';
        files = (parsed.files ?? []).map((f) => ({
          type: f.type,
          path: f.path,
          fullPath: dest ? path.join(dest, f.path) : f.path,
          bytes: Number(f.bytes),
          sha256: String(f.sha256),
        }));
      } catch {
        // 忽略损坏的历史清单 JSON
      }
      return {
        id: String(row.id),
        mixRev: Number(row.mix_rev),
        format: String(row.format) as EpisodeExportFormat,
        loudnessTarget: row.loudness_target === null ? null : (Number(row.loudness_target) as EpisodeLoudnessLufs),
        withLrc: Boolean(row.with_lrc),
        subtitlePath: row.subtitle_path === null ? null : String(row.subtitle_path),
        files,
        createdAtMs: Number(row.created_at),
      };
    });

/**
 * 执行本地成片导出（WAV / MP3 320 / FLAC / 分轨包 + 可选 LRC 字幕 + 统一响度规范化），绝不新增语音请求。
 */
export const exportEpisodeMix = async (
  db: DatabaseSync,
  rawInput: ExportMixInput,
  readDetail: (workId: string, episodeId: string) => Promise<EpisodeStudioDetail | null>
): Promise<ExportMixResult> => {
  const parsed = exportMixSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new WorkError(parsed.error.issues[0]?.message || '成片导出参数无效。');
  }
  const input = parsed.data;

  // 1. 先检查目标目录可写（失败直接返回，不渲染、不写数据库）
  const destDir = await verifyExportDirWritable(input.destinationDir);

  // 2. 校验当前成片与最新剧本匹配（遵守 export_current 触发器）
  const detail = await readDetail(input.workId, input.episodeId);
  if (!detail) throw new WorkError('单集不存在或已被删除。');
  if (detail.episode.mixRev !== input.mixRev || detail.episode.status !== 'ready') {
    throw new WorkError('只能导出当前最新剧本对应的完整成片，请先更新混音后再导出。');
  }

  const mixRow = db
    .prepare(
      `SELECT rev, script_rev, render_plan_json, master_asset_id, duration_ms
       FROM mixes WHERE work_id = ? AND episode_id = ? AND rev = ?`
    )
    .get(input.workId, input.episodeId, input.mixRev);
  if (!mixRow || Number(mixRow.script_rev) !== detail.episode.scriptRev) {
    throw new WorkError('当前混音版本已过期，请重新更新混音后再导出。');
  }

  const plan = JSON.parse(String(mixRow.render_plan_json)) as MixPlanDocument;
  const masterAssetId = String(mixRow.master_asset_id);
  const root = rootOf(db);
  const rawMasterWav = await readAudio(db, root, masterAssetId);

  // 3. 测量整集母带响度，计算单集与分轨共用的统一增益系数
  const measured = input.loudnessLufs !== null ? await measureLoudness(rawMasterWav) : null;
  const appliedGainDb = computeUnifiedGainDb(input.loudnessLufs, measured);

  // 4. 分配同名不覆盖的文件名
  const defaultBase = `${detail.work.title}-第${detail.episode.index}集-${detail.episode.title}`;
  const safeBase = await resolveNonCollidingBaseName(
    destDir,
    sanitizeFileBaseName(input.baseName?.trim() || defaultBase),
    input.format,
    input.withLrc
  );

  // 5. 准备所有待写入文件（先全在内存完成编码与校验，再依次原子落盘）
  const pendingWrites: Array<{
    type: ExportedFileItem['type'];
    relPath: string;
    fullPath: string;
    data: Buffer;
  }> = [];

  if (input.format === 'wav') {
    let wavOut = rawMasterWav;
    if (Math.abs(appliedGainDb) >= 0.01) {
      const decoded = await decodeAudioToStereo48k(rawMasterWav);
      wavOut = encodeScaledTrackToWav(decoded.samples, appliedGainDb);
    }
    const relPath = `${safeBase}.wav`;
    pendingWrites.push({ type: 'audio', relPath, fullPath: path.join(destDir, relPath), data: wavOut });
  } else if (input.format === 'mp3_320' || input.format === 'flac') {
    const encoded = await encodeMasterWithFfmpeg(rawMasterWav, input.format, appliedGainDb);
    const ext = input.format === 'mp3_320' ? 'mp3' : 'flac';
    const relPath = `${safeBase}.${ext}`;
    pendingWrites.push({ type: 'audio', relPath, fullPath: path.join(destDir, relPath), data: encoded });
  } else {
    // 分轨包：基于锁定 MixPlan 重新渲染等长三轨，施加同一个统一线性增益，保持三轨比例与总长完全一致
    const decodedCache = new Map<string, DecodedStereoPcm>();
    const loadDecoded = async (assetId: string): Promise<DecodedStereoPcm> => {
      const hit = decodedCache.get(assetId);
      if (hit) return hit;
      const bytes = await readAudio(db, root, assetId);
      const clip = await decodeAudioToStereo48k(bytes);
      decodedCache.set(assetId, clip);
      return clip;
    };
    const stems = await renderMixPlanToAudio(plan, loadDecoded);
    const folder = `${safeBase}-分轨`;
    const speechWav = encodeScaledTrackToWav(stems.speechTrack, appliedGainDb);
    const sfxWav = encodeScaledTrackToWav(stems.sfxTrack, appliedGainDb);
    const bgmWav = encodeScaledTrackToWav(stems.bgmTrack, appliedGainDb);
    pendingWrites.push(
      {
        type: 'stem_speech',
        relPath: `${folder}/01-人声.wav`,
        fullPath: path.join(destDir, folder, '01-人声.wav'),
        data: speechWav,
      },
      {
        type: 'stem_sfx',
        relPath: `${folder}/02-音效.wav`,
        fullPath: path.join(destDir, folder, '02-音效.wav'),
        data: sfxWav,
      },
      {
        type: 'stem_bgm',
        relPath: `${folder}/03-配乐.wav`,
        fullPath: path.join(destDir, folder, '03-配乐.wav'),
        data: bgmWav,
      }
    );
  }

  let subtitleRelPath: string | null = null;
  if (input.withLrc) {
    const lrcText = buildLrcFromMixPlan(plan, detail.lines, detail.work.characters, {
      title: `${detail.work.title} 第${detail.episode.index}集 ${detail.episode.title}`,
      artist: detail.work.author || '幕声 FoleyStage',
    });
    subtitleRelPath = `${safeBase}.lrc`;
    pendingWrites.push({
      type: 'lrc',
      relPath: subtitleRelPath,
      fullPath: path.join(destDir, subtitleRelPath),
      data: Buffer.from(lrcText, 'utf8'),
    });
  }

  // 6. 原子写入目标外部目录
  const writtenFiles: ExportedFileItem[] = [];
  for (const item of pendingWrites) {
    const stats = await writeFileAtomic(item.fullPath, item.data);
    writtenFiles.push({
      type: item.type,
      path: item.relPath,
      fullPath: item.fullPath,
      bytes: stats.bytes,
      sha256: stats.sha256,
    });
  }

  // 7. 事务登记 exports 与刷新 works.updated_at（不重复计入 activity 制作足迹）
  const exportId = randomUUID();
  const createdAtMs = Date.now();
  const manifestJson = JSON.stringify({
    schemaVersion: 1,
    destinationDir: destDir,
    appliedGainDb,
    measuredLufs: measured?.integratedLufs ?? null,
    files: writtenFiles.map((f) => ({
      type: f.type,
      path: f.path,
      bytes: f.bytes,
      sha256: f.sha256,
    })),
  });

  transaction(db, () => {
    db.prepare(
      `INSERT INTO exports(id, work_id, episode_id, mix_rev, audio_asset_id, format, loudness_target, with_lrc, subtitle_path, output_manifest_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      exportId,
      input.workId,
      input.episodeId,
      input.mixRev,
      masterAssetId,
      input.format,
      input.loudnessLufs,
      input.withLrc ? 1 : 0,
      subtitleRelPath,
      manifestJson,
      createdAtMs
    );
    db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(createdAtMs, input.workId);
  });

  const refreshed = await readDetail(input.workId, input.episodeId);
  if (!refreshed) throw new WorkError('单集已不存在。');

  return {
    exportRecord: {
      id: exportId,
      mixRev: input.mixRev,
      format: input.format,
      loudnessTarget: input.loudnessLufs,
      withLrc: input.withLrc,
      subtitlePath: subtitleRelPath,
      files: writtenFiles,
      createdAtMs,
    },
    destinationDir: destDir,
    primaryFilePath: writtenFiles[0].fullPath,
    measuredLufs: measured?.integratedLufs ?? null,
    appliedGainDb,
    detail: refreshed,
  };
};
