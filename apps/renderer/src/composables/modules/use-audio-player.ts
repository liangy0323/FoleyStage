import type { AudioPlayerController, AudioPlayerTrack } from '@/types';

import { toast } from './use-toast';

const currentTrack = shallowRef<AudioPlayerTrack | null>(null);
const isPlaying = ref(false);
const currentTime = ref(0);
const duration = ref(0);
const volume = ref(0.85);
const isMuted = ref(false);

let listeners: AbortController | undefined;
let playVersion = 0;
let audioEl: HTMLAudioElement | null = null;
let audioCtx: AudioContext | null = null;
let analyser: AnalyserNode | null = null;
let mediaSource: MediaElementAudioSourceNode | null = null;

const disposeAudioGraph = (): void => {
  const previous = currentTrack.value;
  if (previous?.releaseOnClose && previous.audioUrl?.startsWith('blob:')) URL.revokeObjectURL(previous.audioUrl);
  listeners?.abort();
  listeners = undefined;
  playVersion += 1;
  try {
    mediaSource?.disconnect();
    analyser?.disconnect();
  } catch {
    // 节点已断开时安全忽略
  }
  mediaSource = null;
  analyser = null;
  if (audioEl) {
    audioEl.pause();
    audioEl.removeAttribute('src');
    audioEl.load();
    audioEl = null;
  }
  if (audioCtx && audioCtx.state !== 'closed') {
    void audioCtx.close().catch(() => undefined);
  }
  audioCtx = null;
};

const tryAttachAnalyser = (el: HTMLAudioElement): void => {
  if (typeof window === 'undefined' || typeof window.AudioContext === 'undefined') return;
  try {
    if (!audioCtx) {
      audioCtx = new window.AudioContext();
    }
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 64;
    analyser.smoothingTimeConstant = 0.78;
    mediaSource = audioCtx.createMediaElementSource(el);
    mediaSource.connect(analyser);
    analyser.connect(audioCtx.destination);
  } catch {
    // 频谱分析器初始化失败时不阻断正常音频播放
    analyser = null;
    mediaSource = null;
  }
};

const syncVolume = (): void => {
  if (!audioEl) return;
  audioEl.muted = isMuted.value;
  audioEl.volume = Math.min(1, Math.max(0, volume.value));
};

const startMedia = async (el: HTMLAudioElement): Promise<void> => {
  const version = ++playVersion;
  try {
    if (audioCtx?.state === 'suspended') {
      await audioCtx.resume();
    }
    if (version !== playVersion) return;
    await el.play();
  } catch {
    if (version !== playVersion) return;
    isPlaying.value = false;
    toast.error('音频无法播放，请检查本地音频文件或设备权限后重试');
  }
};

const pause = (): void => {
  playVersion += 1;
  isPlaying.value = false;
  audioEl?.pause();
};

const resume = (): void => {
  if (!currentTrack.value) return;
  isPlaying.value = true;
  if (audioEl) {
    if (currentTime.value >= duration.value) {
      audioEl.currentTime = 0;
      currentTime.value = 0;
    }
    void startMedia(audioEl);
  }
};

const playTrack = (track: AudioPlayerTrack): boolean => {
  if (!track.audioUrl) {
    toast.warning('该条目暂无本地可播放音频文件');
    return false;
  }

  if (currentTrack.value?.id === track.id) {
    if (isPlaying.value) {
      pause();
      return true;
    }
    if (currentTime.value >= duration.value) {
      currentTime.value = 0;
    }
    resume();
    return true;
  }

  disposeAudioGraph();

  currentTrack.value = { ...track };
  currentTime.value = 0;
  duration.value = Math.max(0.5, track.duration || 10);
  isPlaying.value = true;

  if (typeof Audio !== 'undefined') {
    const el = new Audio(track.audioUrl);
    el.crossOrigin = 'anonymous';
    audioEl = el;
    syncVolume();
    tryAttachAnalyser(el);

    listeners = new AbortController();
    const { signal } = listeners;

    el.addEventListener(
      'loadedmetadata',
      () => {
        if (Number.isFinite(el.duration) && el.duration > 0) {
          duration.value = el.duration;
        }
      },
      { signal }
    );
    el.addEventListener(
      'timeupdate',
      () => {
        currentTime.value = el.currentTime;
      },
      { signal }
    );
    el.addEventListener(
      'ended',
      () => {
        isPlaying.value = false;
        currentTime.value = duration.value;
      },
      { signal }
    );
    el.addEventListener(
      'error',
      () => {
        if (audioEl !== el) return;
        isPlaying.value = false;
        toast.error('本地音频文件不可播放，请检查文件完整性');
      },
      { signal }
    );

    void startMedia(el);
  }

  return true;
};

const togglePlay = (): void => {
  if (!currentTrack.value) return;
  if (isPlaying.value) {
    pause();
    return;
  }
  if (currentTime.value >= duration.value) {
    currentTime.value = 0;
  }
  resume();
};

const seek = (seconds: number): void => {
  if (!currentTrack.value) return;
  const clamped = Math.min(duration.value, Math.max(0, seconds));
  currentTime.value = clamped;
  if (audioEl) {
    audioEl.currentTime = clamped;
  }
};

const setVolume = (nextVolume: number): void => {
  volume.value = Math.min(1, Math.max(0, nextVolume));
  if (volume.value > 0 && isMuted.value) {
    isMuted.value = false;
  }
  syncVolume();
};

const toggleMute = (): void => {
  isMuted.value = !isMuted.value;
  syncVolume();
};

const closePlayer = (): void => {
  pause();
  disposeAudioGraph();
  currentTrack.value = null;
  currentTime.value = 0;
  duration.value = 0;
};

const readFrequencyData = (target: Uint8Array<ArrayBuffer>): boolean => {
  if (!analyser || !audioEl) return false;
  analyser.getByteFrequencyData(target);
  return true;
};

const isTrackActive = (id: string): boolean => currentTrack.value?.id === id;
const isTrackPlaying = (id: string): boolean => currentTrack.value?.id === id && isPlaying.value;

/**
 * 全局共享音频播放器控制器（供音色试听与素材试听互斥复用）
 */
export const audioPlayer: AudioPlayerController = {
  currentTrack: readonly(currentTrack),
  isPlaying: readonly(isPlaying),
  currentTime: readonly(currentTime),
  duration: readonly(duration),
  volume: readonly(volume),
  isMuted: readonly(isMuted),
  playTrack,
  togglePlay,
  pause,
  seek,
  setVolume,
  toggleMute,
  closePlayer,
  readFrequencyData,
  isTrackActive,
  isTrackPlaying,
};

/**
 * 返回跨页面共享的只读音频播放器控制接口
 */
export const useAudioPlayer = (): AudioPlayerController => audioPlayer;
