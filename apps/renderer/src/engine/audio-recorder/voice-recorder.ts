import type {
  AudioInputDeviceOption,
  VoiceRecorderErrorCode,
  VoiceRecorderStartOptions,
  VoiceRecordingResult,
} from '@/types';
import {
  DEFAULT_RECORD_SAMPLE_RATE,
  computeFrequencyBands,
  computeNormalizedRms,
  encodeWavPcm16,
  mergeFloat32Chunks,
  resampleMono,
} from './wav-encoder';

export type {
  AudioInputDeviceOption,
  VoiceRecorderErrorCode,
  VoiceRecorderStartOptions,
  VoiceRecordingResult,
} from '@/types';

/**
 * 区分设备、权限与运行时异常的专用错误对象
 */
export class VoiceRecorderError extends Error {
  /**
   * 结构化错误分类码
   */
  readonly code: VoiceRecorderErrorCode;

  constructor(code: VoiceRecorderErrorCode, message: string) {
    super(message);
    this.name = 'VoiceRecorderError';
    this.code = code;
  }
}

const SILENCE_RMS_THRESHOLD = 0.014;
const SILENCE_TRIGGER_MS = 3000;

/**
 * 枚举当前环境可用的音频输入设备列表（不触发麦克风权限申请）
 */
export const listAudioInputDevices = async (): Promise<AudioInputDeviceOption[]> => {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
    return [];
  }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices
      .filter((device) => device.kind === 'audioinput')
      .map((device, index) => ({
        deviceId: device.deviceId,
        label: device.label.trim() || `麦克风 ${index + 1}`,
      }));
  } catch {
    return [];
  }
};

const classifyMediaError = (error: unknown): VoiceRecorderError => {
  if (error instanceof VoiceRecorderError) return error;
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError') {
      return new VoiceRecorderError(
        'permission-denied',
        '麦克风权限被拒绝，请在系统设置中允许访问麦克风，或改为上传音频'
      );
    }
    if (error.name === 'NotFoundError' || error.name === 'DevicesNotFoundError') {
      return new VoiceRecorderError('no-device', '未检测到可用麦克风，请检查设备连接或改为上传音频');
    }
  }
  return new VoiceRecorderError('failed', '启动麦克风录音失败，请检查设备占用情况或改为上传音频');
};

/**
 * 基于原生 Web Audio AudioWorklet 与 AnalyserNode 的纯 TS 麦克风录音引擎。
 * 仅在用户主动触发 start() 后打开麦克风，直接输出 44.1kHz / 16-bit 单声道 WAV。
 */
export class VoiceRecorder {
  private audioContext: AudioContext | null = null;
  private mediaStream: MediaStream | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private analyserNode: AnalyserNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private muteGainNode: GainNode | null = null;
  private chunks: Float32Array[] = [];
  private targetSampleRate = DEFAULT_RECORD_SAMPLE_RATE;
  private captureSampleRate = DEFAULT_RECORD_SAMPLE_RATE;
  private meterFrameId: number | null = null;
  private silenceStartAt = 0;
  private isSilentState = false;
  private isRecordingState = false;

  /**
   * 打开麦克风并启动独立音频线程 PCM 采集
   */
  async start(options: VoiceRecorderStartOptions = {}): Promise<void> {
    this.dispose();

    if (
      typeof window === 'undefined' ||
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof AudioContext === 'undefined'
    ) {
      throw new VoiceRecorderError('unsupported', '当前运行环境不支持麦克风录音，可改为上传本地音频');
    }

    this.targetSampleRate = options.targetSampleRate ?? DEFAULT_RECORD_SAMPLE_RATE;
    this.chunks = [];
    this.silenceStartAt = 0;
    this.isSilentState = false;

    const audioConstraints: MediaTrackConstraints = {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      ...(options.deviceId ? { deviceId: { exact: options.deviceId } } : {}),
    };

    try {
      this.mediaStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
      this.audioContext = new AudioContext({ sampleRate: this.targetSampleRate });
      if (this.audioContext.state === 'suspended') {
        await this.audioContext.resume();
      }
      this.captureSampleRate = this.audioContext.sampleRate;

      if (!this.audioContext.audioWorklet) {
        throw new VoiceRecorderError('unsupported', '当前上下文未启用 AudioWorklet，请改为上传本地音频');
      }

      const workletUrl = new URL('./pcm-capture.worklet.js', import.meta.url);
      await this.audioContext.audioWorklet.addModule(workletUrl);

      this.sourceNode = this.audioContext.createMediaStreamSource(this.mediaStream);
      this.analyserNode = this.audioContext.createAnalyser();
      this.analyserNode.fftSize = 256;
      this.analyserNode.smoothingTimeConstant = 0.78;

      this.workletNode = new AudioWorkletNode(this.audioContext, 'foleystage-pcm-capture', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
      });
      this.workletNode.port.onmessage = (event: MessageEvent<Float32Array>) => {
        if (this.isRecordingState && event.data instanceof Float32Array) {
          this.chunks.push(event.data);
        }
      };

      this.muteGainNode = this.audioContext.createGain();
      this.muteGainNode.gain.value = 0;

      this.sourceNode.connect(this.analyserNode);
      this.sourceNode.connect(this.workletNode);
      this.workletNode.connect(this.muteGainNode);
      this.muteGainNode.connect(this.audioContext.destination);

      this.isRecordingState = true;
      this.startMeterLoop(options.onLevel, options.onSilenceChange);
    } catch (error) {
      this.dispose();
      throw classifyMediaError(error);
    }
  }

  /**
   * 停止采集、释放麦克风句柄并输出 44.1kHz / 16-bit 单声道 WAV
   */
  async stop(maxSeconds?: number): Promise<VoiceRecordingResult> {
    this.isRecordingState = false;
    this.stopMeterLoop();

    const captured = mergeFloat32Chunks(this.chunks);
    const fromRate = this.captureSampleRate;
    const toRate = this.targetSampleRate;
    await this.teardownAudioGraph();

    // 计时器可能晚于上限触发，按实际帧数截取。
    const normalizedSamples = resampleMono(captured, fromRate, toRate).subarray(
      0,
      maxSeconds === undefined ? undefined : maxSeconds * toRate
    );
    const wavBuffer = encodeWavPcm16(normalizedSamples, toRate);
    const wavBlob = new Blob([wavBuffer], { type: 'audio/wav' });
    const durationSec = normalizedSamples.length / toRate;

    return {
      wavBlob,
      wavBuffer,
      durationSec,
      sampleRate: toRate,
    };
  }

  /**
   * 立即终止采集并释放所有音频上下文与麦克风轨道
   */
  dispose(): void {
    this.isRecordingState = false;
    this.stopMeterLoop();
    this.chunks = [];
    void this.teardownAudioGraph();
  }

  private startMeterLoop(
    onLevel?: (rms: number, bands: [number, number, number]) => void,
    onSilenceChange?: (isSilent: boolean) => void
  ): void {
    if (!this.analyserNode || typeof requestAnimationFrame === 'undefined') return;
    const analyser = this.analyserNode;
    const timeDomain = new Uint8Array(analyser.fftSize);
    const freqData = new Uint8Array(analyser.frequencyBinCount);

    const tick = (): void => {
      if (!this.isRecordingState) return;
      analyser.getByteTimeDomainData(timeDomain);
      analyser.getByteFrequencyData(freqData);

      const rms = computeNormalizedRms(timeDomain);
      const bands = computeFrequencyBands(freqData);
      onLevel?.(rms, bands);

      const now = performance.now();
      if (rms < SILENCE_RMS_THRESHOLD) {
        if (this.silenceStartAt === 0) {
          this.silenceStartAt = now;
        } else if (!this.isSilentState && now - this.silenceStartAt >= SILENCE_TRIGGER_MS) {
          this.isSilentState = true;
          onSilenceChange?.(true);
        }
      } else {
        this.silenceStartAt = 0;
        if (this.isSilentState) {
          this.isSilentState = false;
          onSilenceChange?.(false);
        }
      }

      this.meterFrameId = requestAnimationFrame(tick);
    };

    this.meterFrameId = requestAnimationFrame(tick);
  }

  private stopMeterLoop(): void {
    if (this.meterFrameId !== null && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(this.meterFrameId);
    }
    this.meterFrameId = null;
  }

  private async teardownAudioGraph(): Promise<void> {
    try {
      this.sourceNode?.disconnect();
      this.analyserNode?.disconnect();
      this.workletNode?.disconnect();
      this.muteGainNode?.disconnect();
    } catch {
      // 节点已断开时安全忽略
    }
    this.sourceNode = null;
    this.analyserNode = null;
    this.workletNode = null;
    this.muteGainNode = null;

    if (this.mediaStream) {
      for (const track of this.mediaStream.getTracks()) {
        track.stop();
      }
      this.mediaStream = null;
    }

    if (this.audioContext) {
      const ctx = this.audioContext;
      this.audioContext = null;
      if (ctx.state !== 'closed') {
        await ctx.close().catch(() => undefined);
      }
    }
  }
}
