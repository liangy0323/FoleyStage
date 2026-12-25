import { ffmpegBinary } from './ffmpeg';
import { spawn } from 'node:child_process';
import type { EpisodeLine, EpisodeSegment, EpisodeSoundCue } from '@foleystage/shared';
import { WorkError } from '@/core/works';
import type {
  MixPlanAssetInput,
  MixPlanCueEntry,
  MixPlanDocument,
  MixPlanMarkEntry,
  MixPlanSpeechEntry,
  DecodedStereoPcm,
} from '@/types';

export const MIX_RENDERER_VERSION = 'mix-v1';
export const MIX_SAMPLE_RATE = 48000;
export const MIX_CHANNELS = 2;

const dbToGain = (db: number): number => Math.pow(10, db / 20);

const msToFrame = (ms: number, sampleRate = MIX_SAMPLE_RATE): number => Math.max(0, Math.round((ms * sampleRate) / 1000));

/**
 * 解析标准 PCM16 WAV（支持任意采样率与单/双声道）并线性重采样到 48 kHz 立体声 Float32。
 */
export const decodeWavToStereo48k = (bytes: Buffer): DecodedStereoPcm | null => {
  if (bytes.length < 44 || bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WAVE') {
    return null;
  }
  let fmtChannels = 0;
  let fmtSampleRate = 0;
  let fmtBits = 0;
  let fmtAudioFormat = 0;
  let dataOffset = -1;
  let dataLength = 0;

  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const chunkId = bytes.toString('latin1', offset, offset + 4);
    const chunkSize = bytes.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === 'fmt ' && chunkSize >= 16 && bodyStart + 16 <= bytes.length) {
      fmtAudioFormat = bytes.readUInt16LE(bodyStart);
      fmtChannels = bytes.readUInt16LE(bodyStart + 2);
      fmtSampleRate = bytes.readUInt32LE(bodyStart + 4);
      fmtBits = bytes.readUInt16LE(bodyStart + 14);
    } else if (chunkId === 'data') {
      dataOffset = bodyStart;
      dataLength = Math.min(chunkSize, bytes.length - bodyStart);
      break;
    }
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (
    fmtAudioFormat !== 1 ||
    fmtBits !== 16 ||
    (fmtChannels !== 1 && fmtChannels !== 2) ||
    fmtSampleRate < 8000 ||
    fmtSampleRate > 192000 ||
    dataOffset < 0 ||
    dataLength < fmtChannels * 2
  ) {
    return null;
  }

  const frameSize = fmtChannels * 2;
  const srcFrames = Math.floor(dataLength / frameSize);
  const srcLeft = new Float32Array(srcFrames);
  const srcRight = new Float32Array(srcFrames);

  for (let i = 0; i < srcFrames; i++) {
    const pos = dataOffset + i * frameSize;
    const l = bytes.readInt16LE(pos) / 32768;
    const r = fmtChannels === 2 ? bytes.readInt16LE(pos + 2) / 32768 : l;
    srcLeft[i] = l;
    srcRight[i] = r;
  }

  const durationMs = Math.max(1, Math.round((srcFrames * 1000) / fmtSampleRate));
  if (fmtSampleRate === MIX_SAMPLE_RATE) {
    const samples = new Float32Array(srcFrames * 2);
    for (let i = 0; i < srcFrames; i++) {
      samples[i * 2] = srcLeft[i];
      samples[i * 2 + 1] = srcRight[i];
    }
    return { sampleRate: MIX_SAMPLE_RATE, channels: 2, frames: srcFrames, durationMs, samples };
  }

  const dstFrames = Math.max(1, Math.round((srcFrames * MIX_SAMPLE_RATE) / fmtSampleRate));
  const samples = new Float32Array(dstFrames * 2);
  const ratio = srcFrames / dstFrames;
  for (let i = 0; i < dstFrames; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.min(srcFrames - 1, Math.floor(srcPos));
    const idx1 = Math.min(srcFrames - 1, idx0 + 1);
    const frac = srcPos - idx0;
    samples[i * 2] = srcLeft[idx0] * (1 - frac) + srcLeft[idx1] * frac;
    samples[i * 2 + 1] = srcRight[idx0] * (1 - frac) + srcRight[idx1] * frac;
  }
  return { sampleRate: MIX_SAMPLE_RATE, channels: 2, frames: dstFrames, durationMs, samples };
};

/**
 * 借助内置 FFmpeg 将非 PCM WAV（如内置 OGG Opus、外部导入 MP3/M4A/FLAC）无损解码为 48 kHz 立体声 WAV。
 */
const transcodeViaFfmpegToWav = (bytes: Buffer): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const proc = spawn(
      ffmpegBinary(),
      ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-f', 'wav', '-acodec', 'pcm_s16le', '-ar', '48000', '-ac', '2', 'pipe:1'],
      { windowsHide: true }
    );
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    proc.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    proc.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    proc.once('error', () => reject(new WorkError('无法启动内置音频解码器，请检查安装文件后重试。')));
    proc.once('close', (code) => {
      if (code === 0 && out.length > 0) {
        resolve(Buffer.concat(out));
      } else {
        reject(new WorkError(`音频素材解码失败（FFmpeg 退出码 ${code ?? -1}）。`));
      }
    });
    proc.stdin.on('error', () => undefined);
    proc.stdin.end(bytes);
  });

/**
 * 统一解码任意受管音频为 48 kHz 立体声浮点 PCM（WAV 零外部进程开销，OGG/MP3/FLAC 自动走 FFmpeg）。
 */
export const decodeAudioToStereo48k = async (bytes: Buffer): Promise<DecodedStereoPcm> => {
  const direct = decodeWavToStereo48k(bytes);
  if (direct) return direct;
  const wav = await transcodeViaFfmpegToWav(bytes);
  const decoded = decodeWavToStereo48k(wav);
  if (!decoded) throw new WorkError('音频解码后的 WAV 帧格式无效。');
  return decoded;
};

/**
 * 将 48 kHz 立体声浮点缓冲编码为标准 PCM16 WAV（带温和防削波软限幅，不破坏各轨相对增益比例）。
 */
export const encodeStereo48kToWav = (samples: Float32Array): Buffer => {
  const dataBytes = samples.length * 2;
  const out = Buffer.alloc(44 + dataBytes);
  out.write('RIFF', 0);
  out.writeUInt32LE(36 + dataBytes, 4);
  out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(MIX_CHANNELS, 22);
  out.writeUInt32LE(MIX_SAMPLE_RATE, 24);
  out.writeUInt32LE(MIX_SAMPLE_RATE * MIX_CHANNELS * 2, 28);
  out.writeUInt16LE(MIX_CHANNELS * 2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36);
  out.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < samples.length; i++) {
    let s = samples[i];
    if (s > 1) s = 1;
    else if (s < -1) s = -1;
    out.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
  }
  return out;
};

/**
 * 按 technical-design.md 第 6.1 / 6.2 节生成确定性的 MixPlan v1 时间轴快照。
 * 严格保证：人声按段顺序无重叠、等音效结束再接推后目标段起点、跨段配乐最后解析且不重叠、严格满足 expand_mix 触发器。
 */
export const buildMixPlan = (params: {
  workId: string;
  episodeId: string;
  scriptRev: number;
  mixRev: number;
  lines: ReadonlyArray<EpisodeLine>;
  segments: ReadonlyArray<EpisodeSegment>;
  soundCues: ReadonlyArray<EpisodeSoundCue>;
  segmentRecordings: ReadonlyMap<string, { requestId: string; assetId: string; durationMs: number }>;
  marksByRequest: ReadonlyMap<string, ReadonlyArray<{ lineId: string; startMs: number; endMs: number; quality: 'estimated' | 'aligned' | 'verified' }>>;
  cueAssetDurations: ReadonlyMap<string, number>;
}): MixPlanDocument => {
  const orderedSegments = [...params.segments].sort((a, b) => a.firstPosition - b.firstPosition);
  if (!orderedSegments.length) {
    throw new WorkError('当前剧本没有任何连录段，无法生成混音计划。');
  }

  const lineById = new Map(params.lines.map((l) => [l.id, l]));
  const assetDurations = new Map<string, number>();
  const marksOut: MixPlanMarkEntry[] = [];
  const markRelByLine = new Map<string, { startMs: number; endMs: number }>();

  // 1. 收集所有段的录音与句级相对标记
  const segStarts = new Map<string, number>();
  const segDurations = new Map<string, number>();
  const segByFirstLine = new Map<string, number>();
  const speechDraft: MixPlanSpeechEntry[] = [];

  let cursorMs = 0;
  for (let idx = 0; idx < orderedSegments.length; idx++) {
    const seg = orderedSegments[idx];
    const rec = params.segmentRecordings.get(seg.id);
    if (!rec || rec.durationMs <= 0) {
      throw new WorkError(`第 ${idx + 1} 段缺少可用录音，无法开始混音。`);
    }
    assetDurations.set(rec.assetId, rec.durationMs);
    segByFirstLine.set(seg.firstLineId, idx);
    segStarts.set(seg.id, cursorMs);
    segDurations.set(seg.id, rec.durationMs);

    const rawMarks = params.marksByRequest.get(rec.requestId) ?? [];
    if (rawMarks.length === seg.lineIds.length) {
      for (const m of rawMarks) {
        marksOut.push({
          requestId: rec.requestId,
          lineId: m.lineId,
          startMs: m.startMs,
          endMs: m.endMs,
          quality: m.quality,
        });
        markRelByLine.set(m.lineId, { startMs: m.startMs, endMs: m.endMs });
      }
    } else {
      // 兜底按字数比例补齐段内相对标记
      const totalWeight = seg.lineIds.reduce((s, lid) => s + Math.max(1, (lineById.get(lid)?.body.trim().length ?? 1)), 0);
      let rel = 0;
      for (let li = 0; li < seg.lineIds.length; li++) {
        const lid = seg.lineIds[li];
        const rem = seg.lineIds.length - li - 1;
        const w = Math.max(1, lineById.get(lid)?.body.trim().length ?? 1);
        const end = li === seg.lineIds.length - 1 ? rec.durationMs : Math.min(rec.durationMs - rem, Math.max(rel + 1, Math.round(rel + (rec.durationMs * w) / totalWeight)));
        marksOut.push({ requestId: rec.requestId, lineId: lid, startMs: rel, endMs: end, quality: 'estimated' });
        markRelByLine.set(lid, { startMs: rel, endMs: end });
        rel = Math.min(end, rec.durationMs - Math.max(0, rem));
      }
    }

    speechDraft.push({
      segmentId: seg.id,
      requestId: rec.requestId,
      assetId: rec.assetId,
      startMs: cursorMs,
      endMs: cursorMs + rec.durationMs,
      gainDb: 0,
      lineIds: [...seg.lineIds],
    });

    const lastLine = lineById.get(seg.lastLineId);
    const interSegGap = idx < orderedSegments.length - 1 && lastLine?.gapAfterMs ? Math.max(0, lastLine.gapAfterMs) : 0;
    cursorMs += rec.durationMs + interSegGap;
  }

  const lineSegmentIdx = new Map<string, number>();
  orderedSegments.forEach((seg, idx) => {
    for (const lid of seg.lineIds) lineSegmentIdx.set(lid, idx);
  });

  const absLineBounds = (lineId: string): { startMs: number; endMs: number } => {
    const sIdx = lineSegmentIdx.get(lineId);
    if (sIdx === undefined) throw new WorkError('声音落点引用了无效台词。');
    const sp = speechDraft[sIdx];
    const rel = markRelByLine.get(lineId) ?? { startMs: 0, endMs: sp.endMs - sp.startMs };
    return { startMs: sp.startMs + rel.startMs, endMs: sp.startMs + rel.endMs };
  };

  const computeAnchorMs = (lineId: string, anchorKind: 'start' | 'middle' | 'end', anchorRatio: number | null, offsetMs: number): number => {
    const { startMs, endMs } = absLineBounds(lineId);
    let base = startMs;
    if (anchorKind === 'end') base = endMs;
    else if (anchorKind === 'middle') base = startMs + Math.round((endMs - startMs) * (anchorRatio ?? 0.5));
    return Math.max(0, base + offsetMs);
  };

  // 2. 分离 skipped 与 matched 声音安排（pending 绝不混音）
  const skippedCueIds: string[] = [];
  const activeSfxCues: EpisodeSoundCue[] = [];
  const activeBgmCues: EpisodeSoundCue[] = [];

  for (const cue of params.soundCues) {
    if (cue.decision === 'pending') {
      throw new WorkError(`声音安排「${cue.label}」仍处于待匹配状态，请先选择素材或明确略过后再混音。`);
    }
    if (cue.decision === 'skipped') {
      skippedCueIds.push(cue.id);
      continue;
    }
    if (!cue.assetId) {
      throw new WorkError(`声音安排「${cue.label}」缺少本地音频资产。`);
    }
    const dur = params.cueAssetDurations.get(cue.assetId);
    if (!dur || dur <= 0) {
      throw new WorkError(`声音安排「${cue.label}」对应的本地素材不可用。`);
    }
    assetDurations.set(cue.assetId, dur);
    if (cue.kind === 'bgm') activeBgmCues.push(cue);
    else activeSfxCues.push(cue);
  }

  // 3. 先按段序解析 sfx/ambience 与 waitBeforeLine 依赖（若触发等待则顺延目标段及后续段起点）
  const cuesOut: MixPlanCueEntry[] = [];
  const sortedSfx = [...activeSfxCues].sort(
    (a, b) => (lineById.get(a.startLineId)?.position ?? 0) - (lineById.get(b.startLineId)?.position ?? 0)
  );

  for (const cue of sortedSfx) {
    const assetDur = params.cueAssetDurations.get(cue.assetId!)!;
    const startMs = computeAnchorMs(cue.startLineId, cue.anchorKind, cue.anchorRatio, cue.offsetMs);
    let endMs = startMs + assetDur;
    if (cue.playMode === 'loop' && cue.endLineId) {
      const targetEnd = absLineBounds(cue.endLineId).endMs;
      endMs = Math.max(startMs + 1, targetEnd);
    }

    if (cue.waitBeforeLineId) {
      const targetSegIdx = segByFirstLine.get(cue.waitBeforeLineId);
      if (targetSegIdx === undefined) {
        throw new WorkError(`音效「${cue.label}」等待的后续台词未位于段首，无法排程。`);
      }
      const delta = endMs - speechDraft[targetSegIdx].startMs;
      if (delta > 0) {
        for (let k = targetSegIdx; k < speechDraft.length; k++) {
          speechDraft[k].startMs += delta;
          speechDraft[k].endMs += delta;
        }
      }
    }

    cuesOut.push({
      cueId: cue.id,
      kind: cue.kind,
      assetId: cue.assetId!,
      anchor: { lineId: cue.startLineId, edge: cue.anchorKind, offsetMs: cue.offsetMs },
      ...(cue.endLineId ? { until: { lineId: cue.endLineId, edge: 'end' as const, offsetMs: 0 } } : {}),
      ...(cue.waitBeforeLineId ? { waitBeforeLine: cue.waitBeforeLineId } : {}),
      startMs,
      endMs,
      trimInMs: 0,
      trimOutMs: Math.min(assetDur, endMs - startMs),
      playMode: cue.playMode,
      gainDb: cue.gainDb,
      fadeInMs: cue.fadeInMs,
      fadeOutMs: cue.fadeOutMs,
    });
  }

  // 4. 所有人声与 waitBeforeLine 顺延完毕后，解析跨段 BGM 绝对起止并核验不重叠
  const bgmEntries: MixPlanCueEntry[] = [];
  for (const cue of activeBgmCues) {
    const assetDur = params.cueAssetDurations.get(cue.assetId!)!;
    const startMs = computeAnchorMs(cue.startLineId, 'start', null, cue.offsetMs);
    const endLineId = cue.endLineId ?? cue.startLineId;
    const endMs = Math.max(startMs + 1, absLineBounds(endLineId).endMs);

    bgmEntries.push({
      cueId: cue.id,
      kind: 'bgm',
      assetId: cue.assetId!,
      anchor: { lineId: cue.startLineId, edge: 'start', offsetMs: cue.offsetMs },
      until: { lineId: endLineId, edge: 'end', offsetMs: 0 },
      startMs,
      endMs,
      trimInMs: 0,
      trimOutMs: Math.min(assetDur, endMs - startMs),
      playMode: cue.playMode,
      gainDb: cue.gainDb,
      fadeInMs: cue.fadeInMs,
      fadeOutMs: cue.fadeOutMs,
    });
  }
  bgmEntries.sort((a, b) => a.startMs - b.startMs);
  for (let i = 1; i < bgmEntries.length; i++) {
    if (bgmEntries[i].startMs < bgmEntries[i - 1].endMs) {
      throw new WorkError('检测到本集存在时间重叠的背景音乐，请调整配乐起止句。');
    }
  }
  cuesOut.push(...bgmEntries);

  const durationMs = Math.max(
    1,
    ...speechDraft.map((s) => s.endMs),
    ...cuesOut.map((c) => c.endMs)
  );

  const assets: MixPlanAssetInput[] = [...assetDurations.entries()].map(([id, dur]) => ({
    id,
    durationMs: dur,
  }));

  return {
    schemaVersion: 1,
    workId: params.workId,
    episodeId: params.episodeId,
    scriptRev: params.scriptRev,
    mixRev: params.mixRev,
    rendererVersion: MIX_RENDERER_VERSION,
    sampleRateHz: MIX_SAMPLE_RATE,
    channels: MIX_CHANNELS,
    durationMs,
    assets,
    speech: speechDraft,
    marks: marksOut,
    cues: cuesOut,
    skippedCueIds,
  };
};

const mixClipIntoBuffer = (
  target: Float32Array,
  clip: DecodedStereoPcm,
  startMs: number,
  endMs: number,
  gainDb: number,
  fadeInMs: number,
  fadeOutMs: number,
  playMode: 'once' | 'loop'
): void => {
  const startFrame = msToFrame(startMs);
  const endFrame = Math.min(Math.floor(target.length / 2), msToFrame(endMs));
  const spanFrames = endFrame - startFrame;
  if (spanFrames <= 0 || clip.frames <= 0) return;

  const baseGain = dbToGain(gainDb);
  const fadeInFrames = Math.min(spanFrames, msToFrame(fadeInMs));
  const fadeOutFrames = Math.min(spanFrames, msToFrame(fadeOutMs));
  const playableFrames = playMode === 'loop' ? spanFrames : Math.min(spanFrames, clip.frames);

  for (let f = 0; f < playableFrames; f++) {
    const srcIdx = (playMode === 'loop' ? f % clip.frames : f) * 2;
    let env = 1;
    if (fadeInFrames > 0 && f < fadeInFrames) {
      env *= f / fadeInFrames;
    }
    if (fadeOutFrames > 0 && f >= playableFrames - fadeOutFrames) {
      env *= Math.max(0, (playableFrames - 1 - f) / fadeOutFrames);
    }
    const g = baseGain * env;
    const dstIdx = (startFrame + f) * 2;
    target[dstIdx] += clip.samples[srcIdx] * g;
    target[dstIdx + 1] += clip.samples[srcIdx + 1] * g;
  }
};

/**
 * 按锁定的 MixPlan v1 离线渲染 48 kHz 立体声整集母带 WAV（同时输出独立三轨缓冲，供 S7.7 分轨导出直接复用）。
 */
export const renderMixPlanToAudio = async (
  plan: MixPlanDocument,
  loadDecodedAsset: (assetId: string) => Promise<DecodedStereoPcm>
): Promise<{
  masterWav: Buffer;
  speechTrack: Float32Array;
  sfxTrack: Float32Array;
  bgmTrack: Float32Array;
}> => {
  const totalFrames = Math.max(1, msToFrame(plan.durationMs));
  const speechTrack = new Float32Array(totalFrames * 2);
  const sfxTrack = new Float32Array(totalFrames * 2);
  const bgmTrack = new Float32Array(totalFrames * 2);

  const cache = new Map<string, DecodedStereoPcm>();
  const getClip = async (assetId: string): Promise<DecodedStereoPcm> => {
    const hit = cache.get(assetId);
    if (hit) return hit;
    const loaded = await loadDecodedAsset(assetId);
    cache.set(assetId, loaded);
    return loaded;
  };

  for (const sp of plan.speech) {
    const clip = await getClip(sp.assetId);
    mixClipIntoBuffer(speechTrack, clip, sp.startMs, sp.endMs, sp.gainDb, 0, 0, 'once');
  }

  for (const cue of plan.cues) {
    const clip = await getClip(cue.assetId);
    const dst = cue.kind === 'bgm' ? bgmTrack : sfxTrack;
    mixClipIntoBuffer(dst, clip, cue.startMs, cue.endMs, cue.gainDb, cue.fadeInMs, cue.fadeOutMs, cue.playMode);
  }

  const master = new Float32Array(totalFrames * 2);
  for (let i = 0; i < master.length; i++) {
    master[i] = speechTrack[i] + sfxTrack[i] + bgmTrack[i];
  }

  return {
    masterWav: encodeStereo48kToWav(master),
    speechTrack,
    sfxTrack,
    bgmTrack,
  };
};
