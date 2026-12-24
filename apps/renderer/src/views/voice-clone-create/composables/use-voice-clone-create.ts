import { toast, useAudioPlayer } from '@/composables';
import { createDemoVoiceWav } from '@/engine/audio-recorder';
import { useVoiceLibraryStore } from '@/stores';
import type {
  CharacterAgeGroup,
  CharacterGender,
  RecordedAudioPayload,
  SegmentedOption,
  SelectedAudioFile,
  VoiceCloneCreateController,
  VoicePreviewTemplate,
} from '@/types';
import { VOICE_CLONE_PREVIEW_MAX_CHARS, validateCloneAudioMeta } from '@/utils';

const PREVIEW_TEMPLATES: readonly VoicePreviewTemplate[] = [
  {
    label: '武侠悬疑',
    text: '破庙檐角的雨水顺着残瓦砸落青石，油灯火苗晃了两下，映出案桌前那只按在刀柄上的手。',
  },
  {
    label: '情绪对白',
    text: '这把刀上一次见血，还是三年前的洛阳雪夜。陆大人，你来得比我想的晚了半柱香。',
  },
  {
    label: '温润旁白',
    text: '深秋的风穿过长巷，吹散了檐下最后一缕茶烟，也把尘封十年的旧事重新翻了出来。',
  },
];

const readLocalAudioDuration = (file: File): Promise<{ durationSec: number; objectUrl: string }> =>
  new Promise((resolve) => {
    const objectUrl =
      typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : '';
    if (typeof Audio === 'undefined' || !objectUrl) {
      resolve({ durationSec: 0, objectUrl });
      return;
    }
    const audio = new Audio();
    const controller = new AbortController();
    audio.preload = 'metadata';
    const settle = (durationSec: number): void => {
      controller.abort();
      audio.src = '';
      resolve({ durationSec, objectUrl });
    };
    const timer = setTimeout(() => settle(0), 2500);
    audio.addEventListener(
      'loadedmetadata',
      () => {
        clearTimeout(timer);
        settle(audio.duration);
      },
      { signal: controller.signal }
    );
    audio.addEventListener(
      'error',
      () => {
        clearTimeout(timer);
        settle(0);
      },
      { signal: controller.signal }
    );
    audio.src = objectUrl;
  });

/**
 * 新建音色克隆两步向导状态编排：第一步采集参考干声与确认授权，第二步试听复刻结果并保存
 */
export const useVoiceCloneCreate = (): VoiceCloneCreateController => {
  const router = useRouter();
  const voiceStore = useVoiceLibraryStore();
  const player = useAudioPlayer();
  const { currentTrack } = player;

  const genderOptions: readonly SegmentedOption<CharacterGender>[] = [
    { value: 'male', label: '男声' },
    { value: 'female', label: '女声' },
    { value: 'neutral', label: '中性' },
  ];

  const ageGroupOptions: readonly SegmentedOption<CharacterAgeGroup>[] = [
    { value: 'youth', label: '少年' },
    { value: 'young', label: '青年' },
    { value: 'middle', label: '中年' },
    { value: 'elder', label: '老年' },
  ];

  const step = ref<1 | 2>(1);
  const isCloning = ref(false);
  const cloningStepText = ref('');

  const sourceAudio = ref<SelectedAudioFile | null>(null);
  const sourceAudioError = ref('');
  const isReadingAudio = ref(false);
  const isAuthorized = ref(false);
  const hasAuthError = ref(false);

  const label = ref('');
  const gender = ref<CharacterGender>('male');
  const ageGroup = ref<CharacterAgeGroup>('young');
  const hasLabelError = ref(false);

  const styleDesc = ref('');
  const needVolumeNormalization = ref(true);
  const previewText = ref<string>(PREVIEW_TEMPLATES[0].text);
  const remoteVoiceId = ref(`demo-clone-${Date.now().toString(36)}`);
  const isSubmitting = ref(false);

  const sourcePreviewTrackId = 'voice-clone-create-source';
  const clonePreviewTrackId = computed<string>(() => `voice-clone-create-demo-${remoteVoiceId.value}`);

  let isSavedToStore = false;

  const previewCharCount = computed<number>(() => [...previewText.value.trim()].length);
  const estimatedPreviewDurationSec = computed<number>(() => Math.max(4, Math.round(previewCharCount.value / 4.5)));

  const isSourcePlaying = computed<boolean>(() => player.isTrackPlaying(sourcePreviewTrackId));
  const isDemoPlaying = computed<boolean>(() => player.isTrackPlaying(clonePreviewTrackId.value));

  const releaseAudio = (item: SelectedAudioFile | null): void => {
    if (item?.objectUrl?.startsWith('blob:')) {
      URL.revokeObjectURL(item.objectUrl);
    }
  };

  const handleSelectSourceFile = async (file: File): Promise<void> => {
    isReadingAudio.value = true;
    sourceAudioError.value = '';
    const { durationSec, objectUrl } = await readLocalAudioDuration(file);
    isReadingAudio.value = false;

    const error = validateCloneAudioMeta({ name: file.name, sizeBytes: file.size, durationSec });
    if (error) {
      if (objectUrl.startsWith('blob:')) URL.revokeObjectURL(objectUrl);
      sourceAudioError.value = error;
      return;
    }

    if (player.isTrackActive(sourcePreviewTrackId)) player.closePlayer();
    releaseAudio(sourceAudio.value);
    // 更换音源后必须重新勾选合法授权
    isAuthorized.value = false;
    hasAuthError.value = false;
    sourceAudio.value = {
      name: file.name,
      sizeBytes: file.size,
      durationSec,
      objectUrl,
      origin: 'upload',
    };
    if (!label.value.trim()) {
      const baseName = file.name
        .replace(/\.[^.]+$/, '')
        .replace(/[_-]+/g, ' ')
        .trim();
      if (baseName) label.value = baseName;
    }
  };

  const handleRecordedAudio = (payload: RecordedAudioPayload): void => {
    sourceAudioError.value = '';
    const error = validateCloneAudioMeta({
      name: payload.name,
      sizeBytes: payload.sizeBytes,
      durationSec: payload.durationSec,
    });
    if (error) {
      if (payload.objectUrl.startsWith('blob:')) URL.revokeObjectURL(payload.objectUrl);
      sourceAudioError.value = error;
      return;
    }

    if (player.isTrackActive(sourcePreviewTrackId)) player.closePlayer();
    releaseAudio(sourceAudio.value);
    isAuthorized.value = false;
    hasAuthError.value = false;
    sourceAudio.value = {
      name: payload.name,
      sizeBytes: payload.sizeBytes,
      durationSec: payload.durationSec,
      objectUrl: payload.objectUrl,
      origin: 'record',
      isSimulated: payload.isSimulated,
    };
    if (!label.value.trim()) {
      label.value = payload.isSimulated ? '我的试录声音' : '我的实录声音';
      hasLabelError.value = false;
    }
    toast.success(
      payload.isSimulated
        ? `已生成 ${payload.durationSec} 秒演示试录 WAV，请勾选授权后继续`
        : `已完成 ${payload.durationSec} 秒录音，可先试听原声`
    );
  };

  const handleLoadSampleAudio = (): void => {
    if (player.isTrackActive(sourcePreviewTrackId)) player.closePlayer();
    releaseAudio(sourceAudio.value);
    sourceAudioError.value = '';
    // 载入示例干声同样保持授权未勾选，需由用户显式确认
    isAuthorized.value = false;
    hasAuthError.value = false;

    const wavBuffer = createDemoVoiceWav(12, 22050, 152);
    const wavBlob = new Blob([wavBuffer], { type: 'audio/wav' });
    const objectUrl =
      typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(wavBlob)
        : 'mock-sample-audio://night_temple_narrator_12s.wav';

    sourceAudio.value = {
      name: 'night_temple_narrator_12s.wav',
      sizeBytes: wavBlob.size,
      durationSec: 12,
      objectUrl,
      origin: 'sample',
      isSimulated: true,
    };
    if (!label.value.trim()) {
      label.value = '夜雨说书人 · 低沉';
      hasLabelError.value = false;
    }
    toast.info('已载入 12 秒演示参考干声，请确认授权后继续');
  };

  const handleClearSourceAudio = (): void => {
    if (player.isTrackActive(sourcePreviewTrackId)) player.closePlayer();
    releaseAudio(sourceAudio.value);
    sourceAudio.value = null;
    isAuthorized.value = false;
    hasAuthError.value = false;
    sourceAudioError.value = '';
  };

  const handleTogglePlaySource = (): void => {
    if (!sourceAudio.value) return;
    let subtitle = '本地原始参考干声';
    if (sourceAudio.value.origin === 'sample') {
      subtitle = '演示参考干声 · 本地 WAV';
    } else if (sourceAudio.value.origin === 'record') {
      subtitle = sourceAudio.value.isSimulated ? '模拟试录干声 · 44.1kHz WAV' : '麦克风实录干声 · 44.1kHz WAV';
    }
    player.playTrack({
      id: sourcePreviewTrackId,
      title: sourceAudio.value.name,
      subtitle,
      badge: sourceAudio.value.origin === 'record' ? '实录干声' : '参考干声',
      duration: sourceAudio.value.durationSec,
      audioUrl: sourceAudio.value.objectUrl,
    });
  };

  const handleNextStep = async (): Promise<void> => {
    if (isCloning.value || isReadingAudio.value) return;
    if (!previewCharCount.value || previewCharCount.value > VOICE_CLONE_PREVIEW_MAX_CHARS) {
      toast.warning('请填写 1 至 200 字的试镜台词');
      return;
    }

    let valid = true;
    if (!sourceAudio.value) {
      sourceAudioError.value = '请先录制或上传一段 5 至 60 秒的参考干声';
      valid = false;
    }
    if (!isAuthorized.value) {
      hasAuthError.value = true;
      valid = false;
    }
    if (!valid) return;

    if (player.isTrackActive(sourcePreviewTrackId)) player.closePlayer();
    isCloning.value = true;
    cloningStepText.value = '正在准备本地干声…';
    await new Promise<void>((resolve) => setTimeout(resolve, 260));

    cloningStepText.value = '正在生成模拟专属声纹与试听音频…';
    await new Promise<void>((resolve) => setTimeout(resolve, 320));

    if (!label.value.trim()) {
      label.value = '我的克隆音色';
    }
    isCloning.value = false;
    step.value = 2;
  };

  const handlePreviousStep = (): void => {
    if (isCloning.value || isSubmitting.value) return;
    if (player.isTrackActive(clonePreviewTrackId.value)) player.closePlayer();
    step.value = 1;
  };

  const handleApplyPreviewTemplate = (text: string): void => {
    previewText.value = text;
  };

  const handleTogglePlayDemo = (): void => {
    player.playTrack({
      id: clonePreviewTrackId.value,
      title: `${label.value.trim() || '新克隆音色'} · 复刻试听`,
      subtitle: previewText.value.trim().slice(0, 36),
      badge: '复刻试听 · 演示',
      duration: estimatedPreviewDurationSec.value,
      audioUrl: sourceAudio.value?.objectUrl,
    });
  };

  const handleSaveVoice = async (): Promise<void> => {
    if (!sourceAudio.value || isSubmitting.value) return;
    if (!label.value.trim()) {
      hasLabelError.value = true;
      return;
    }
    isSubmitting.value = true;
    try {
      const created = await voiceStore.createClonedVoice({
        label: label.value.trim(),
        gender: gender.value,
        ageGroup: ageGroup.value,
        style: styleDesc.value.trim() || sourceAudio.value.name,
        remoteVoiceId: remoteVoiceId.value,
        sourceAudioName: sourceAudio.value.name,
        sourceDurationSec: sourceAudio.value.durationSec,
        sourceSizeBytes: sourceAudio.value.sizeBytes,
        previewText: previewText.value.trim(),
        previewDurationSec: estimatedPreviewDurationSec.value,
        previewAudioUrl: sourceAudio.value.objectUrl,
        needVolumeNormalization: needVolumeNormalization.value,
      });
      isSavedToStore = true;
      toast.success(`已保存音色「${created.label}」`);
      void router.replace({ name: 'voice-design', query: { tab: 'clone' } });
    } catch {
      toast.error('克隆音色保存失败，请重试');
    } finally {
      isSubmitting.value = false;
    }
  };

  const handleCancel = (): void => {
    void router.replace({ name: 'voice-design', query: { tab: 'clone' } });
  };

  onScopeDispose(() => {
    if (player.isTrackActive(sourcePreviewTrackId) || player.isTrackActive(clonePreviewTrackId.value)) {
      player.closePlayer();
    }
    if (!isSavedToStore) {
      releaseAudio(sourceAudio.value);
    }
  });

  return {
    previewTemplates: PREVIEW_TEMPLATES,
    previewMaxChars: VOICE_CLONE_PREVIEW_MAX_CHARS,
    genderOptions,
    ageGroupOptions,
    currentTrack,
    step,
    isCloning,
    cloningStepText,
    sourceAudio,
    sourceAudioError,
    isReadingAudio,
    isAuthorized,
    hasAuthError,
    label,
    gender,
    ageGroup,
    hasLabelError,
    styleDesc,
    needVolumeNormalization,
    previewText,
    previewCharCount,
    isSubmitting,
    isSourcePlaying,
    isDemoPlaying,
    handleSelectSourceFile,
    handleRecordedAudio,
    handleLoadSampleAudio,
    handleClearSourceAudio,
    handleTogglePlaySource,
    handleNextStep,
    handlePreviousStep,
    handleApplyPreviewTemplate,
    handleTogglePlayDemo,
    handleSaveVoice,
    handleCancel,
  };
};
