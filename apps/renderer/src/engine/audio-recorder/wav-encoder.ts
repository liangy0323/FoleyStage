/**
 * 面向参考干声采集的默认单声道 WAV 目标采样率（Hz）
 */
export const DEFAULT_RECORD_SAMPLE_RATE = 44100;

/**
 * 合并多段 Float32 PCM 缓冲区为一整段连续样本
 */
export const mergeFloat32Chunks = (chunks: readonly Float32Array[]): Float32Array => {
  const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const merged = new Float32Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
};

/**
 * 将单声道 Float32 PCM 线性重采样至目标采样率，保证不同硬件麦克风均产出一致的 44.1kHz WAV
 */
export const resampleMono = (samples: Float32Array, fromRate: number, toRate: number): Float32Array => {
  if (!samples.length || fromRate <= 0 || toRate <= 0 || fromRate === toRate) {
    return samples;
  }
  const ratio = fromRate / toRate;
  const outputLength = Math.max(1, Math.round(samples.length / ratio));
  const output = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i += 1) {
    const position = i * ratio;
    const left = Math.floor(position);
    const right = Math.min(samples.length - 1, left + 1);
    const weight = position - left;
    output[i] = samples[left] * (1 - weight) + samples[right] * weight;
  }
  return output;
};

const writeAscii = (view: DataView, offset: number, text: string): void => {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
};

/**
 * 将单声道 Float32 PCM（[-1, 1]）量化为 16-bit 有符号整型并写入标准 44 字节 RIFF WAV 容器
 */
export const encodeWavPcm16 = (samples: Float32Array, sampleRate = DEFAULT_RECORD_SAMPLE_RATE): ArrayBuffer => {
  const dataByteLength = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(view, 8, 'WAVE');

  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);

  writeAscii(view, 36, 'data');
  view.setUint32(40, dataByteLength, true);

  let writeOffset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(writeOffset, int16, true);
    writeOffset += 2;
  }

  return buffer;
};

/**
 * 计算 Web Audio ByteTimeDomainData（0~255，中心 128）的归一化 RMS 能量 [0, 1]
 */
export const computeNormalizedRms = (timeDomain: Uint8Array): number => {
  if (!timeDomain.length) return 0;
  let sumSquares = 0;
  for (let i = 0; i < timeDomain.length; i += 1) {
    const centered = (timeDomain[i] - 128) / 128;
    sumSquares += centered * centered;
  }
  return Math.min(1, Math.sqrt(sumSquares / timeDomain.length));
};

/**
 * 将频谱数组聚合为低/中/高三段归一化能量 [0, 1]，用于驱动丝绸多层波带的形态层次
 */
export const computeFrequencyBands = (freqData: Uint8Array): [number, number, number] => {
  const len = freqData.length;
  if (!len) return [0, 0, 0];
  const avgRange = (startRatio: number, endRatio: number): number => {
    const start = Math.floor(len * startRatio);
    const end = Math.max(start + 1, Math.floor(len * endRatio));
    let sum = 0;
    for (let i = start; i < end; i += 1) {
      sum += freqData[i];
    }
    return Math.min(1, sum / ((end - start) * 255));
  };
  return [avgRange(0.02, 0.2), avgRange(0.2, 0.52), avgRange(0.52, 0.85)];
};

/**
 * 生成一段本地可播放的温和模拟 WAV，用于离线演示音色试听与无麦克风模拟试录
 */
export const createDemoVoiceWav = (
  durationSec: number,
  sampleRate = DEFAULT_RECORD_SAMPLE_RATE,
  baseFrequencyHz = 185
): ArrayBuffer => {
  const safeDuration = Math.max(1, Math.min(60, Math.round(durationSec)));
  const totalSamples = safeDuration * sampleRate;
  const samples = new Float32Array(totalSamples);
  const safeFreq = Math.max(95, Math.min(340, baseFrequencyHz));
  for (let i = 0; i < totalSamples; i += 1) {
    const t = i / sampleRate;
    const phraseEnvelope = Math.max(0, Math.sin(t * 2.1) * 0.55 + 0.45) * Math.min(1, t * 4, (safeDuration - t) * 4);
    const fundamental = Math.sin(2 * Math.PI * (safeFreq + Math.sin(t * 1.4) * 18) * t);
    const harmonic = 0.35 * Math.sin(2 * Math.PI * safeFreq * 2 * t);
    samples[i] = (fundamental + harmonic) * phraseEnvelope * 0.09;
  }
  return encodeWavPcm16(samples, sampleRate);
};
