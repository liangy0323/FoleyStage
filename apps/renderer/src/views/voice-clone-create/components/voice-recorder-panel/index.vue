<template>
  <div class="voice-capture" :class="{ 'voice-capture--invalid': props.invalid }">
    <div v-if="alertInfo" class="voice-capture__alert" :class="`voice-capture__alert--${alertInfo.tone}`" role="alert">
      <base-icon :icon="alertInfo.tone === 'danger' ? 'MicOff' : 'AlertTriangle'" :size="15" aria-hidden="true" />
      <span>{{ alertInfo.text }}</span>
    </div>

    <div v-if="isCapturing" class="voice-capture__prompt">
      <p class="voice-capture__prompt-text">“{{ currentPrompt }}”</p>
      <base-button variant="ghost" size="xs" aria-label="换一段朗读参考词" @click="handleNextPrompt">
        <base-icon icon="RefreshCw" :size="12" aria-hidden="true" />换一句
      </base-button>
    </div>

    <div
      class="voice-capture__stage"
      :class="{
        'voice-capture__stage--active': isCapturing,
        'voice-capture__stage--silent': isSilentWarning,
        'voice-capture__stage--dragging': isDragging && !isCapturing,
      }"
      @dragover.prevent="handleDragOver"
      @dragleave.prevent="isDragging = false"
      @drop.prevent="handleDrop"
    >
      <canvas ref="waveCanvasRef" class="voice-capture__canvas" aria-hidden="true" />

      <div v-if="isCapturing" class="voice-capture__hud">
        <span class="voice-capture__status">
          <span class="voice-capture__dot" :class="`voice-capture__dot--${statusDotTone}`" aria-hidden="true" />
          <span>{{ statusText }}</span>
        </span>
        <span class="voice-capture__timer u-tabular">
          {{ formatTimer(elapsedSec) }} / {{ formatTimer(MAX_RECORD_SEC) }}
        </span>
      </div>

      <div v-if="isCapturing" class="voice-capture__stage-foot">
        <span class="voice-capture__guide" :class="{ 'voice-capture__guide--ok': isMinDurationMet }">
          {{ durationGuideText }}
        </span>
        <span class="voice-capture__spec u-tabular">44.1kHz WAV</span>
      </div>

      <div v-else-if="isDragging" class="voice-capture__drop-overlay">
        <base-icon icon="Upload" :size="20" aria-hidden="true" />
        <span>松开导入参考干声</span>
      </div>

      <div v-if="isCapturing" class="voice-capture__progress" aria-hidden="true">
        <span class="voice-capture__progress-mark" />
        <span class="voice-capture__progress-fill" :style="{ width: `${progressPercent}%` }" />
      </div>
    </div>

    <div class="voice-capture__actions">
      <template v-if="!isCapturing">
        <base-button
          variant="primary"
          size="md"
          :loading="isStarting"
          :disabled="props.isReadingFile"
          @click="handleStartRecording"
        >
          <base-icon v-if="!isStarting" icon="Mic" :size="15" aria-hidden="true" />开始录制
        </base-button>
        <base-button
          variant="secondary"
          size="md"
          :loading="props.isReadingFile"
          :disabled="isStarting"
          @click="emits('uploadRequest')"
        >
          <base-icon v-if="!props.isReadingFile" icon="Upload" :size="15" aria-hidden="true" />上传音频
        </base-button>
      </template>

      <template v-else>
        <base-button variant="secondary" size="md" :disabled="isStopping" @click="handleCancelRecording">
          取消录制
        </base-button>
        <base-button variant="danger" size="md" :loading="isStopping" @click="handleStopRecording">
          <base-icon v-if="!isStopping" icon="Square" :size="13" fill="currentColor" aria-hidden="true" />停止录制
        </base-button>
      </template>
    </div>

    <div v-if="!isCapturing" class="voice-capture__subbar">
      <div class="voice-capture__device">
        <base-icon icon="Mic" :size="13" class="voice-capture__device-icon" aria-hidden="true" />
        <base-select
          v-model="selectedDeviceId"
          size="sm"
          variant="ghost"
          :options="deviceOptions"
          :dropdown-min-width="200"
          aria-label="选择录音麦克风设备"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { toast } from '@/composables';
import {
  DEFAULT_RECORD_SAMPLE_RATE,
  SilkWaveRenderer,
  VoiceRecorder,
  VoiceRecorderError,
  listAudioInputDevices,
} from '@/engine/audio-recorder';
import type { AudioInputDeviceOption, RecordedAudioPayload, SelectOption, SelectValue } from '@/types';
import {
  VOICE_CLONE_MAX_DURATION_SEC as MAX_RECORD_SEC,
  VOICE_CLONE_MIN_DURATION_SEC as MIN_RECORD_SEC,
} from '@/utils';

/**
 * 父组件传入的上传读盘与校验外观状态
 */
interface Props {
  /**
   * 是否以红色边框提示尚未采集干声
   */
  invalid?: boolean;

  /**
   * 父组件是否正在解析上传的本地音频文件
   */
  isReadingFile?: boolean;
}

/**
 * 声音采集舞台对外派发的事件
 */
interface Emits {
  /**
   * 录音完成并编码为 44.1kHz WAV 后触发
   */
  recorded: [payload: RecordedAudioPayload];

  /**
   * 点击「上传音频」请求父组件打开文件选择器
   */
  uploadRequest: [];

  /**
   * 拖拽文件到丝绸舞台松开时交付给父组件解析
   */
  fileDropped: [file: File];
}

const props = withDefaults(defineProps<Props>(), {
  invalid: false,
  isReadingFile: false,
});

const emits = defineEmits<Emits>();

let disposed = false;

const READING_PROMPTS = [
  '深秋的雨顺着破庙檐角滴在青石阶上，案桌前的油灯晃了两下，映出他按在刀柄上的指节。',
  '清晨的薄雾漫过老街青瓦，茶馆刚揭开木门板，炉膛里的水便咕嘟咕嘟响了起来。',
  '这份档案在资料室最底层封存了十二年，直到今天凌晨才被调出，请仔细听好接下来的细节。',
  '傍晚的风掠过山谷，把最后一缕晚霞揉进松林里，她合上旧日记，心底的疑问终于尘埃落定。',
  '灯光暗下来的那一刻，整个演播厅静得连呼吸都能听清，他压低声音说，真正的好戏刚刚开场。',
] as const;

const waveCanvasRef = useTemplateRef<HTMLCanvasElement>('waveCanvasRef');

const promptIndex = ref(0);
const devices = ref<AudioInputDeviceOption[]>([]);
const selectedDeviceId = ref<SelectValue>('');
const isDragging = ref(false);

const recordMode = ref<'idle' | 'live'>('idle');
const isStarting = ref(false);
const isStopping = ref(false);
const isSilentWarning = ref(false);
const errorState = ref<{ tone: 'warning' | 'danger'; text: string } | null>(null);
const elapsedMs = ref(0);

const recorder = new VoiceRecorder();
let silkWave: SilkWaveRenderer | null = null;
let timerHandle: ReturnType<typeof setInterval> | null = null;
let startedAt = 0;

const isCapturing = computed<boolean>(() => recordMode.value !== 'idle');
const elapsedSec = computed<number>(() => Math.floor(elapsedMs.value / 1000));
const isMinDurationMet = computed<boolean>(() => elapsedSec.value >= MIN_RECORD_SEC);
const progressPercent = computed<number>(() => Math.min(100, (elapsedMs.value / (MAX_RECORD_SEC * 1000)) * 100));
const currentPrompt = computed<string>(() => READING_PROMPTS[promptIndex.value]);

const deviceOptions = computed<SelectOption[]>(() => {
  const baseOption: SelectOption = {
    value: '',
    label: devices.value.length > 0 ? '系统默认麦克风' : '未检测到麦克风',
  };
  const restOptions: SelectOption[] = devices.value.map((device) => ({
    value: device.deviceId,
    label: device.label,
  }));
  return [baseOption, ...restOptions];
});

const alertInfo = computed<{ tone: 'warning' | 'danger'; text: string } | null>(() => {
  if (errorState.value) return errorState.value;
  if (recordMode.value === 'live' && isSilentWarning.value) {
    return {
      tone: 'warning',
      text: '已连续 3 秒未检测到人声输入，请检查麦克风是否静音或适当靠近拾音',
    };
  }
  return null;
});

const statusDotTone = computed(() => (isSilentWarning.value ? 'silent' : 'live'));
const statusText = computed(() => (isSilentWarning.value ? '未检测到声音' : '正在录制人声'));
const durationGuideText = computed(() =>
  isMinDurationMet.value
    ? '已满足时长要求，可随时停止'
    : '还差 ' + (MIN_RECORD_SEC - elapsedSec.value) + ' 秒达 5 秒最低时长'
);

const formatTimer = (totalSec: number): string => {
  const safe = Math.max(0, Math.floor(totalSec));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
};

const buildWavFileName = (): string => {
  const now = new Date();
  const stamp = [
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
    String(now.getSeconds()).padStart(2, '0'),
  ].join('');
  return `mic_recording_${stamp}.wav`;
};

const clearTimer = (): void => {
  if (timerHandle !== null) {
    clearInterval(timerHandle);
    timerHandle = null;
  }
};

const refreshDevices = async (): Promise<void> => {
  const list = await listAudioInputDevices();
  devices.value = list;
  if (selectedDeviceId.value && !list.some((item) => item.deviceId === selectedDeviceId.value)) {
    selectedDeviceId.value = '';
  }
};

const handleDeviceChange = (): void => {
  void refreshDevices();
};

const handleNextPrompt = (): void => {
  promptIndex.value = (promptIndex.value + 1) % READING_PROMPTS.length;
};

const handleDragOver = (): void => {
  if (!isCapturing.value) isDragging.value = true;
};

const handleDrop = (event: DragEvent): void => {
  isDragging.value = false;
  if (isCapturing.value || isStarting.value || props.isReadingFile) return;
  if (event.dataTransfer?.files.length !== 1) {
    errorState.value = { tone: 'warning', text: '请一次只拖入一个音频文件' };
    return;
  }
  const file = event.dataTransfer?.files?.[0];
  if (file) emits('fileDropped', file);
};

const resetCaptureState = (): void => {
  clearTimer();
  recordMode.value = 'idle';
  elapsedMs.value = 0;
  isSilentWarning.value = false;
  silkWave?.setMode('idle');
};

const startTicker = (onMaxReached: () => void): void => {
  clearTimer();
  startedAt = performance.now();
  elapsedMs.value = 0;
  timerHandle = setInterval(() => {
    const nextElapsed = performance.now() - startedAt;
    elapsedMs.value = Math.min(MAX_RECORD_SEC * 1000, nextElapsed);
    if (nextElapsed >= MAX_RECORD_SEC * 1000) {
      clearTimer();
      onMaxReached();
    }
  }, 150);
};

const handleStartRecording = async (): Promise<void> => {
  if (isStarting.value || isCapturing.value) return;
  errorState.value = null;
  isSilentWarning.value = false;
  isStarting.value = true;

  try {
    await recorder.start({
      deviceId:
        typeof selectedDeviceId.value === 'string' && selectedDeviceId.value ? selectedDeviceId.value : undefined,
      targetSampleRate: DEFAULT_RECORD_SAMPLE_RATE,
      onLevel: (rms, bands) => {
        silkWave?.pushEnergy(rms, bands);
      },
      onSilenceChange: (silent) => {
        isSilentWarning.value = silent;
        if (recordMode.value === 'live') {
          silkWave?.setMode(silent ? 'silent' : 'recording');
        }
      },
    });
    if (disposed) {
      recorder.dispose();
      return;
    }
    recordMode.value = 'live';
    silkWave?.setMode('recording');
    void refreshDevices();
    startTicker(() => {
      toast.info('已达到 60 秒录制上限，自动停止并生成 WAV');
      void finalizeLiveRecording();
    });
  } catch (error) {
    const recorderError = error instanceof VoiceRecorderError ? error : null;
    errorState.value = {
      tone: recorderError?.code === 'permission-denied' ? 'danger' : 'warning',
      text: recorderError?.message ?? '无法启动麦克风录音，请检查权限或上传音频',
    };
    resetCaptureState();
  } finally {
    isStarting.value = false;
  }
};

const finalizeLiveRecording = async (): Promise<void> => {
  if (isStopping.value || recordMode.value !== 'live') return;
  isStopping.value = true;
  clearTimer();

  try {
    const result = await recorder.stop(MAX_RECORD_SEC);
    if (disposed) return;
    if (result.durationSec < MIN_RECORD_SEC) {
      resetCaptureState();
      errorState.value = {
        tone: 'warning',
        text: '有效录音不足 5 秒，请重新录制',
      };
      return;
    }

    const objectUrl = URL.createObjectURL(result.wavBlob);
    silkWave?.setMode('ready');
    recordMode.value = 'idle';
    elapsedMs.value = 0;
    isSilentWarning.value = false;

    emits('recorded', {
      name: buildWavFileName(),
      sizeBytes: result.wavBlob.size,
      durationSec: result.durationSec,
      objectUrl,
      sampleRate: result.sampleRate,
      blob: result.wavBlob,
    });
  } catch {
    resetCaptureState();
    errorState.value = { tone: 'danger', text: '录音处理失败，请重新录制或上传音频。' };
  } finally {
    isStopping.value = false;
  }
};

const handleStopRecording = (): void => {
  if (recordMode.value !== 'live' || isStopping.value) return;
  if (elapsedSec.value < MIN_RECORD_SEC) {
    toast.warning(`录音时长不能少于 ${MIN_RECORD_SEC} 秒，请再朗读 ${MIN_RECORD_SEC - elapsedSec.value} 秒`);
    return;
  }
  void finalizeLiveRecording();
};

const handleCancelRecording = (): void => {
  recorder.dispose();
  resetCaptureState();
  errorState.value = null;
};

onMounted(() => {
  if (waveCanvasRef.value) {
    silkWave = new SilkWaveRenderer(waveCanvasRef.value);
    silkWave.setMode('idle');
  }
  // 仅枚举输入设备，绝不在进入页面时自动申请麦克风权限或开启录音。
  void refreshDevices();
  if (typeof navigator !== 'undefined' && navigator.mediaDevices?.addEventListener) {
    navigator.mediaDevices.addEventListener('devicechange', handleDeviceChange);
  }
});

onBeforeUnmount(() => {
  disposed = true;
  clearTimer();
  recorder.dispose();
  silkWave?.dispose();
  silkWave = null;
  if (typeof navigator !== 'undefined' && navigator.mediaDevices?.removeEventListener) {
    navigator.mediaDevices.removeEventListener('devicechange', handleDeviceChange);
  }
});
</script>

<style lang="scss" src="./index.scss" scoped></style>
