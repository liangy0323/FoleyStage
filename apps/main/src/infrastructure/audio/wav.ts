import { createHash } from 'node:crypto';
import path from 'node:path';
import { parseBuffer } from 'music-metadata';
import type { SpeechInput } from '@foleystage/shared';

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
): {
  rate: number;
  channels: number;
  bits: number;
  seconds: number;
  dataStart: number;
  size: number;
  wave?: number[];
} => {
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
  const info = { seconds: size / frame / rate, rate, channels, bits, dataStart, size };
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
