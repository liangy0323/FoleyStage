import { confirmDialog, toast, useAudioPlayer } from '@/composables';
import { desktopBridge } from '@/services/modules/desktop';
import { audioUrl, explainJob, speechError } from '@/services/modules/desktop-voice';
import { useVoiceLibraryStore } from '@/stores';
import type {
  CreateClonedVoiceInput,
  CharacterAgeGroup,
  CharacterGender,
  RecordedAudioPayload,
  SegmentedOption,
  SelectedAudioFile,
  VoiceCloneCreateController,
  VoicePreviewTemplate,
} from '@/types';
import { VOICE_CLONE_PREVIEW_MAX_CHARS, validateCloneAudioMeta, validateCloneFile } from '@/utils';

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
  const cloneJob=ref('');
  const cloningStepText = ref('');

  const sourceAudio = ref<SelectedAudioFile | null>(null);
  const sourceAudioError = ref('');
  const isReadingAudio = ref(false);
  const isAuthorized = ref(false);
  const hasAuthError = ref(false);

  const label = ref('我的克隆音色');
  const gender = ref<CharacterGender>('male');
  const ageGroup = ref<CharacterAgeGroup>('young');
  const hasLabelError = ref(false);

  const styleDesc = ref('');
  const needVolumeNormalization = ref(true);
  const previewText = ref<string>(PREVIEW_TEMPLATES[0].text);
  const pendingDownload = ref('');
  watch([sourceAudio, previewText, needVolumeNormalization], () => {
    if (pendingDownload.value) sourceAudioError.value = '';
    pendingDownload.value = '';
  });
  const isSubmitting = ref(false);
  const sourceTrack = 'voice-clone-create-source';
  const trialTrack = 'voice-clone-create-trial';
  const previewCharCount = computed(() => [...previewText.value.trim()].length);
  const isSourcePlaying = computed(() => player.isTrackPlaying(sourceTrack));
  const isTrialPlaying = computed(() => player.isTrackPlaying(trialTrack));
  let source: Blob | null = null;
  let candidate: { input: CreateClonedVoiceInput['input']; jobId: string; url: string; seconds: number } | null = null;
  let revision = 0;
  let disposed = false;

  const releaseTrial = (): void => {
    if (player.isTrackActive(trialTrack)) player.closePlayer();
    if (candidate) URL.revokeObjectURL(candidate.url);
    candidate = null;
  };

  const handleClearSourceAudio = (): void => {
    revision++;
    isReadingAudio.value = false;
    releaseTrial();
    if (player.isTrackActive(sourceTrack)) player.closePlayer();
    if (sourceAudio.value?.objectUrl) URL.revokeObjectURL(sourceAudio.value.objectUrl);
    sourceAudio.value = null;
    source = null;
    isAuthorized.value = false;
    hasAuthError.value = false;
    sourceAudioError.value = '';
  };

  const acceptSource = (blob: Blob, meta: SelectedAudioFile): void => {
    const error = validateCloneAudioMeta(meta);
    if (error) {
      if (meta.objectUrl) URL.revokeObjectURL(meta.objectUrl);
      sourceAudioError.value = error;
      return;
    }
    source = blob;
    sourceAudio.value = meta;
  };

  const handleSelectSourceFile = async (file: File): Promise<void> => {
    if (isCloning.value) return;
    handleClearSourceAudio();
    const meta = { name: file.name, sizeBytes: file.size };
    const problem = validateCloneFile(meta);
    if (problem) {
      sourceAudioError.value = problem;
      return;
    }
    const current = revision;
    isReadingAudio.value = true;
    try {
      const { durationSec, objectUrl } = await readLocalAudioDuration(file);
      if (current !== revision) {
        URL.revokeObjectURL(objectUrl);
        return;
      }
      acceptSource(file, { ...meta, durationSec, objectUrl, origin: 'upload' });
    } catch {
      if (current === revision) sourceAudioError.value = '读取干声失败，请重新选择文件。';
    } finally {
      if (current === revision) isReadingAudio.value = false;
    }
  };

  const handleRecordedAudio = ({ blob, name, durationSec, objectUrl }: RecordedAudioPayload): void => {
    handleClearSourceAudio();
    acceptSource(blob, { name, durationSec, objectUrl, sizeBytes: blob.size, origin: 'record' });
  };

  const handleTogglePlaySource = (): void => {
    const clip = sourceAudio.value;
    if (!clip) return;
    player.playTrack({
      id: sourceTrack,
      title: clip.name,
      subtitle: '本地原始参考干声',
      badge: clip.origin === 'record' ? '实录干声' : '参考干声',
      duration: clip.durationSec,
      audioUrl: clip.objectUrl,
    });
  };

  const handleNextStep = async (): Promise<void> => {
    if (isCloning.value || isReadingAudio.value || step.value !== 1) return;
    if (!source || !sourceAudio.value) {
      sourceAudioError.value ||= '请先录制或上传一段 5 至 60 秒的参考干声';
      return;
    }
    if (!isAuthorized.value) {
      hasAuthError.value = true;
      return;
    }
    if (!previewCharCount.value || previewCharCount.value > VOICE_CLONE_PREVIEW_MAX_CHARS) {
      toast.warning('请填写 1 至 200 字的试镜台词');
      return;
    }
    if (player.isTrackActive(sourceTrack)) player.closePlayer();
    cloneJob.value='';
    isCloning.value = true;
    sourceAudioError.value = '';
    cloningStepText.value = '正在本地检查干声与试镜台词…';
    try {
      const api = desktopBridge().speech;
      const input: CreateClonedVoiceInput['input'] = {
        kind: 'clone',
        fileName: sourceAudio.value.name,
        normalize: needVolumeNormalization.value,
        previewText: previewText.value.trim(),
        audio: new Uint8Array(await source.arrayBuffer()),
      };
      if (disposed) return;
      const plan = pendingDownload.value ? undefined : await api.plan(input);
      if (pendingDownload.value) cloningStepText.value = '正在重新下载试镜样音…';
      cloneJob.value=plan?.job.id || pendingDownload.value;
      let job = plan ? plan.job : await api.recover(pendingDownload.value);
      // 同一云端音色只能有一份个人档案，避免为无法另存的副本再次计费。
      if (job.parentId && (job.state === 'planned' || job.state === 'ready')) {
        const parentId = job.parentId;
        const existing = voiceStore.voices.find((item) => item.id === parentId);
        if (existing) {
          if (job.state === 'planned') await api.cancel(job.id);
          sourceAudioError.value = '这段干声已保存为「' + existing.label + '」，可在音色克隆列表直接试听。';
          return;
        }
      }
      if (plan && job.state === 'planned') {
        const upload = plan.needsConsent;
        cloningStepText.value = '等待确认本次操作…';
        const ok =
          !disposed &&
          (await confirmDialog({
            title: upload ? '确认复刻并合成试镜' : '确认合成试镜台词',
            message: [
              '百炼北京 · ' + job.workspaceId,
              upload
                ? input.fileName + (input.normalize ? ' · 开启音量归一化' : ' · 保持原始音量')
                : '复用已创建的音色，无需再次上传干声。',
              '试镜台词「' + input.previewText + '」',
              plan.notice,
            ].join('\n'),
            confirmText: upload ? '确认复刻' : '确认合成',
          }));
        if (!ok || disposed) {
          await api.cancel(job.id);
          return;
        }
        cloningStepText.value = upload ? '正在复刻声音并合成试镜台词…' : '正在用已有声音合成试镜台词…';
        job = await api.confirm({
          jobId: job.id,
          input,
          approveCost: true,
          ...(upload ? { consentToUpload: true as const } : {}),
        });
      } else if (plan && job.state === 'received') {
        cloningStepText.value = '正在恢复上次返回的样音…';
        job = await api.recover(job.id);
      }
      if (disposed) return;
      pendingDownload.value = job.state === 'received' && job.kind === 'audition' ? job.id : '';
      if (job.state !== 'ready' || !job.hasAudio) {
        sourceAudioError.value =
          job.kind === 'audition' && job.state === 'failed'
            ? '音色已复刻，试镜失败。再次点击只会重试试镜，无需重复复刻。'
            : explainJob(job);
        return;
      }
      const bytes = await api.sample({ jobId: job.id });
      if (disposed) return;
      candidate = { input, jobId: job.id, url: audioUrl(bytes), seconds: (job.durationMs ?? 0) / 1000 };
      step.value = 2;
    } catch (error) {
      sourceAudioError.value = speechError(error, '无法完成复刻，请先核对百炼账单。');
    } finally {
      isCloning.value = false;
    }
  };

  const handlePreviousStep = (): void => {
    if (isCloning.value || isSubmitting.value) return;
    releaseTrial();
    step.value = 1;
  };

  const handleApplyPreviewTemplate = (text: string): void => {
    previewText.value = text;
  };

  const handleTogglePlayTrial = (): void => {
    if (!candidate) return;
    player.playTrack({
      id: trialTrack,
      title: (label.value.trim() || '新克隆音色') + ' · 复刻试听',
      subtitle: candidate.input.previewText.slice(0, 36),
      badge: '复刻试听',
      duration: candidate.seconds,
      audioUrl: candidate.url,
    });
  };

  const backToLibrary = (): void => {
    void router.replace({ name: 'voice-design', query: { tab: 'clone' } });
  };

  const handleSaveVoice = async (): Promise<void> => {
    if (!candidate || isSubmitting.value) return;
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
        style: styleDesc.value.trim() || candidate.input.fileName,
        jobId: candidate.jobId,
        input: candidate.input,
      });
      if (disposed) return;
      toast.success('已保存音色「' + created.label + '」');
      backToLibrary();
    } catch (err) {
      toast.error(speechError(err, '克隆音色保存失败，请重试'));
    } finally {
      isSubmitting.value = false;
    }
  };

  const handleCancel = (): void => {
    if (!isCloning.value && !isSubmitting.value) backToLibrary();
  };
  onScopeDispose(() => {
    disposed = true;
    handleClearSourceAudio();
  });

  return {
    previewTemplates: PREVIEW_TEMPLATES,
    previewMaxChars: VOICE_CLONE_PREVIEW_MAX_CHARS,
    genderOptions,
    ageGroupOptions,
    currentTrack,
    step,
    isCloning,
    cloneJob,
    cloningStepText,
    sourceAudio,
    sourceAudioError,
    pendingDownload,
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
    isTrialPlaying,
    handleSelectSourceFile,
    handleRecordedAudio,
    handleClearSourceAudio,
    handleTogglePlaySource,
    handleNextStep,
    handlePreviousStep,
    handleApplyPreviewTemplate,
    handleTogglePlayTrial,
    handleSaveVoice,
    handleCancel,
  };
};
