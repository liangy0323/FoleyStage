import type { SfxPreviewPresetKind } from '@/types';

const hashSeed = (seed: string): number => {
  let state = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    state ^= seed.charCodeAt(i);
    state = Math.imul(state, 16777619);
  }
  return state >>> 0 || 1337;
};

const createSeededRandom = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/**
 * 为本地离线演示生成标准 16-bit WAV 样音文件，避免联网调用模型或产生费用
 */
export const makeSfxPreview = (
  kind: SfxPreviewPresetKind,
  seconds: number,
  seedLabel = 'foleystage-sfx',
  fileName = 'preview.wav'
): File => {
  const safeSeconds = Math.max(0.5, Math.min(12, seconds));
  const rate = 22050;
  const count = Math.round(safeSeconds * rate);
  const bytes = new ArrayBuffer(44 + count * 2);
  const view = new DataView(bytes);
  const writeTag = (offset: number, label: string): void => {
    for (let i = 0; i < label.length; i += 1) {
      view.setUint8(offset + i, label.charCodeAt(i));
    }
  };

  writeTag(0, 'RIFF');
  view.setUint32(4, bytes.byteLength - 8, true);
  writeTag(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeTag(36, 'data');
  view.setUint32(40, count * 2, true);

  const random = createSeededRandom(hashSeed(`${kind}:${seedLabel}`));
  const pitch = 0.94 + random() * 0.12;
  let low = 0;

  for (let i = 0; i < count; i += 1) {
    const t = i / rate;
    const noise = random() * 2 - 1;
    low += 0.12 * (noise - low);
    let sample = 0;

    if (kind === 'rain') {
      sample = (low + noise * 0.18) * (0.26 + 0.06 * Math.sin(t * 3.8));
    } else if (kind === 'campfire') {
      const crackle = random() > 0.996 ? (random() * 2 - 1) * 0.65 : 0;
      sample = low * 0.42 + crackle;
    } else if (kind === 'thunder') {
      const env = Math.exp(-t * 0.9) * Math.min(1, t * 6);
      sample = (low * 0.95 + Math.sin(t * Math.PI * 2 * 48 * pitch) * 0.3) * env;
    } else if (kind === 'sword') {
      const ring =
        (Math.sin(t * Math.PI * 2 * 1420 * pitch) + 0.6 * Math.sin(t * Math.PI * 2 * 2680 * pitch)) *
        Math.exp(-t * 4.5);
      sample = (ring * 0.32 + noise * Math.exp(-t * 24) * 0.25) * Math.min(1, t * 60);
    } else if (kind === 'heartbeat') {
      const cycle = t % 1.1;
      const lub = Math.exp(-cycle * 24) * Math.sin(cycle * Math.PI * 2 * 56);
      const dubAge = cycle - 0.24;
      const dub = dubAge > 0 ? Math.exp(-dubAge * 26) * Math.sin(dubAge * Math.PI * 2 * 64) * 0.72 : 0;
      sample = (lub + dub) * 0.55;
    } else if (kind === 'paper') {
      const burst = Math.sin(t * Math.PI * 2 * 2.2) > 0 ? 1 : 0.2;
      sample = (noise - low * 0.85) * 0.26 * burst;
    } else if (kind === 'bgm') {
      const notes = [261.63, 329.63, 392.0, 493.88];
      const base = notes[Math.floor(t / 1.5) % notes.length] * (0.85 + (hashSeed(seedLabel) % 5) * 0.05);
      const pad =
        Math.sin(t * Math.PI * 2 * base) * 0.2 +
        Math.sin(t * Math.PI * 2 * base * 1.5) * 0.1 +
        Math.sin(t * Math.PI * 2 * base * 0.5) * 0.14;
      sample = pad * (0.65 + 0.35 * Math.sin(t * 1.4));
    } else if (kind === 'steps' || kind === 'door') {
      const isStep = kind === 'steps';
      const interval = isStep ? 0.68 : 0.5;
      const beat = Math.floor((t - 0.2) / interval);
      const age = t - 0.2 - beat * interval;
      const phase = age * Math.PI * 2 * pitch;
      if (beat >= 0 && (isStep || beat <= 1)) {
        sample = isStep
          ? (low * 1.5 + Math.sin(phase * 87) * 0.42) * Math.exp(-age * 16) * (beat % 2 ? 0.65 : 0.95)
          : (Math.sin(phase * 167) + 0.52 * Math.sin(phase * 376) + 0.4 * noise * Math.exp(-age * 170)) *
            Math.exp(-age * 27) *
            (beat ? 0.54 : 0.38);
      }
    } else {
      const pulse = Math.sin(t * Math.PI * 2 * 220 * pitch) * Math.exp(-(t % 0.75) * 8);
      sample = pulse * 0.28 + low * 0.14;
    }

    const fade = Math.min(1, t * 25, (safeSeconds - t) * 25);
    const clamped = Math.max(-1, Math.min(1, sample * fade));
    view.setInt16(44 + i * 2, Math.round(clamped * 32767), true);
  }

  return new File([bytes], fileName, { type: 'audio/wav' });
};
