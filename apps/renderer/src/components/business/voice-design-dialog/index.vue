<template>
  <base-dialog
    v-model="dialogVisible"
    :body-padding="assisting"
    :class="{ 'voice-design-dialog--with-player': Boolean(currentTrack) }"
    :title="assisting ? 'AI 整理提示词' : '千问 · ' + dialogTitle"
    :width="640"
    align-center
    destroy-on-close
    :show-close="!isBusy"
    :close-on-click-modal="!isBusy"
    :close-on-press-escape="!isBusy"
    :before-close="beforeClose"
    @closed="!isOpen && handleReset()"
  >
    <voice-prompt-assistant
      v-if="assisting"
      v-model="suggestion"
      v-model:busy="assistantBusy"
      v-model:has-suggestion="hasSuggestion"
      :work-id="props.novelId"
      :role-draft="props.roleDraft"
      :character-id="props.characterId"
      :name="props.characterName || label"
      :work="props.novelTitle"
      :gender="gender"
      :age-group="ageGroup"
      :preview="previewText"
    />

    <div v-else class="voice-design-form" :aria-busy="isBusy">
      <div v-if="props.characterName" class="voice-design-form__link-banner">
        <base-icon icon="Users" :size="15" aria-hidden="true" />
        <span>
          正在为<strong>《{{ props.novelTitle || '当前作品' }}》· {{ props.characterName }}</strong> 设计专属声线。{{
            props.adviceSource ? props.adviceSource + '，可调整。' : ''
          }}保存后加入「我的音色」并绑定。
        </span>
      </div>

      <div class="voice-design-form__row">
        <label class="voice-design-form__field voice-design-form__field--grow">
          <span class="voice-design-form__label">音色名称 <span class="voice-design-form__required">*</span></span>
          <base-input
            v-model="label"
            size="sm"
            clearable
            :disabled="isBusy"
            placeholder="例如：微哑带笑掌柜女声"
            @input="clearSimpleError"
          />
        </label>

        <label class="voice-design-form__field">
          <span class="voice-design-form__label">声线性别</span>
          <base-select
            v-model="gender"
            placeholder="未指定"
            size="sm"
            :disabled="isBusy"
            :options="genderOptions"
            aria-label="声线性别"
          />
        </label>

        <label class="voice-design-form__field">
          <span class="voice-design-form__label">年龄段</span>
          <base-select
            v-model="ageGroup"
            placeholder="未指定"
            size="sm"
            :disabled="isBusy"
            :options="ageOptions"
            aria-label="年龄段"
          />
        </label>
      </div>

      <div v-if="promptConflict.hasConflict" class="voice-design-form__conflict" role="alert">
        <base-icon icon="CircleAlert" :size="14" aria-hidden="true" />
        <span>{{ promptConflict.message }}</span>
      </div>

      <div class="voice-design-form__field">
        <div class="voice-design-form__label-row">
          <div class="voice-design-form__prompt-label">
            <label for="voice-design-prompt" class="voice-design-form__label">
              声音描述 <span class="voice-design-form__required">*</span>
            </label>
            <button
              ref="assistButton"
              class="voice-design-form__assist"
              type="button"
              :disabled="isBusy"
              @click="openAssistant"
            >
              <base-icon icon="Sparkles" :size="14" aria-hidden="true" />AI 整理提示词
            </button>
          </div>
          <span
            class="voice-design-form__counter u-tabular"
            :class="{ 'voice-design-form__counter--over': promptCharCount > maxPromptChars }"
          >
            {{ promptCharCount }} / {{ maxPromptChars }}
          </span>
        </div>
        <textarea
          id="voice-design-prompt"
          v-model="prompt"
          :maxlength="maxPromptChars"
          rows="4"
          :disabled="isBusy"
          class="voice-design-form__textarea"
          placeholder="描述听感年龄、音质和说话习惯，也可以先写一句想法，让 AI 帮你整理。"
          @input="clearSimpleError"
        />
      </div>

      <div class="voice-design-form__field">
        <div class="voice-design-form__label-row">
          <label for="voice-design-preview" class="voice-design-form__label">
            试镜台词 <span class="voice-design-form__required">*</span>
          </label>
          <span
            class="voice-design-form__counter u-tabular"
            :class="{ 'voice-design-form__counter--over': previewCharCount > maxPreviewChars }"
          >
            {{ previewCharCount }} / {{ maxPreviewChars }}
          </span>
        </div>
        <textarea
          id="voice-design-preview"
          v-model="previewText"
          rows="3"
          :disabled="isBusy"
          class="voice-design-form__textarea"
          :maxlength="maxPreviewChars"
          placeholder="输入一段 15 至 200 字的角色台词"
          @input="clearSimpleError"
        />
      </div>

      <!-- 多候选对比切换与未采用云端候选清理 -->
      <div v-if="candidates.length > 0" class="voice-design-form__candidates" role="region" aria-label="音色试听候选">
        <div class="voice-design-form__candidates-head">
          <span class="voice-design-form__candidates-title">
            <base-icon icon="AudioLines" :size="14" aria-hidden="true" />
            <template v-if="candidates.length === 1">
              当前样音已就绪（{{ formatDuration(activeCandidate?.previewDurationSec ?? 0) }}）
            </template>
            <template v-else> 已生成 {{ candidates.length }} 个候选，点击切换对比，保存时仅采用当前选中项 </template>
          </span>
          <base-button
            v-if="unadoptedOtherCandidates.length > 0"
            size="xs"
            variant="ghost"
            :loading="isCleaning"
            :disabled="isBusy"
            @click="handleCleanupUnadopted"
          >
            清理未采用候选 ({{ unadoptedOtherCandidates.length }})
          </base-button>
        </div>

        <div v-if="candidates.length > 1" class="voice-design-form__candidate-list">
          <button
            v-for="item in candidates"
            :key="item.uid"
            type="button"
            class="voice-design-form__candidate-pill"
            :class="{ 'is-active': item.uid === activeCandidateId }"
            :disabled="isBusy"
            @click="handleSelectCandidate(item)"
          >
            <span>候选 {{ item.index }}</span>
            <small class="u-tabular">{{ formatDuration(item.previewDurationSec) }}</small>
          </button>
        </div>
      </div>

      <div v-else-if="staleNotice" class="voice-design-form__stale-note" role="status">
        <base-icon icon="Info" :size="14" aria-hidden="true" />
        <span>{{ staleNotice }}</span>
        <base-button
          v-if="sessionUnadoptedJobIds.length > 0"
          size="xs"
          variant="ghost"
          :loading="isCleaning"
          :disabled="isBusy"
          @click="handleCleanupSessionStale"
        >
          清理旧云端候选 ({{ sessionUnadoptedJobIds.length }})
        </base-button>
      </div>

      <!-- 真实阶段反馈与等待计时（零虚假百分比） -->
      <div v-if="isGeneratingTrial || isSaving" class="voice-design-form__progress" role="status">
        <base-loading :size="14" />
        <task-time :key="taskRunKey" :task-id="jobId" :fallback="stageFallback" />
      </div>

      <!-- 五态异常与核账恢复区域 -->
      <div v-if="hasError || lastErrorJob" class="voice-design-form__error-box" role="alert">
        <p class="voice-design-form__error">{{ errorMessage }}</p>
        <p v-if="candidates.length > 0 && lastErrorJob" class="voice-design-form__error-keep">
          上一版成功样音仍已保留，可直接回听或保存采用。
        </p>

        <div v-if="lastErrorJob" class="voice-design-form__error-actions">
          <button
            v-if="lastErrorJob.state === 'unknown'"
            type="button"
            class="voice-design-form__detail-toggle"
            @click="showErrorDetails = !showErrorDetails"
          >
            {{ showErrorDetails ? '收起请求详情' : '查看请求详情' }}
          </button>

          <base-button
            v-if="candidates.length > 0 && recoveryActionLabel"
            size="xs"
            variant="secondary"
            :disabled="isBusy"
            @click="handleRecoveryAction"
          >
            {{ recoveryActionLabel }}
          </base-button>
        </div>

        <div
          v-if="lastErrorJob && lastErrorJob.state === 'unknown' && showErrorDetails"
          class="voice-design-form__details"
        >
          <div>
            <span>任务编号：</span>
            <code class="u-tabular">{{ lastErrorJob.id }}</code>
          </div>
          <div>
            <span>百炼回执：</span>
            <code class="u-tabular">{{ lastErrorJob.requestId || '未返回（可能尚未到达或超时中断）' }}</code>
            <button
              v-if="lastErrorJob.requestId"
              type="button"
              class="voice-design-form__copy-btn"
              @click="handleCopyRequestId(lastErrorJob.requestId)"
            >
              复制编号
            </button>
          </div>
          <div>
            <span>发起时间：</span>
            <span class="u-tabular">{{ formatTimestamp(lastErrorJob.createdAt) }}</span>
            <template v-if="lastErrorJob.httpStatus">
              · HTTP <span class="u-tabular">{{ lastErrorJob.httpStatus }}</span>
            </template>
            <template v-if="lastErrorJob.timings?.waitReceiptMs">
              · 等待 <span class="u-tabular">{{ (lastErrorJob.timings.waitReceiptMs / 1000).toFixed(1) }} 秒</span>
            </template>
          </div>
        </div>
      </div>

      <div class="voice-design-form__notice">
        <base-icon icon="Info" :size="14" aria-hidden="true" />
        <span v-if="settings.isQwenReady">
          千问设计免费，首次生成或「换一个」均占用 1
          个云端音色名额，余量待核对。性别与年龄参与生成，仅保存选中候选。额外合成试镜与正式配音按量计费。
        </span>
        <template v-else>
          <span>生成前请先配置百炼千问，返回后保留当前输入。</span>
          <base-button size="xs" variant="secondary" @click="app.openSettings('speech')">去配置</base-button>
        </template>
      </div>
    </div>

    <template #footer="{ close }">
      <div v-if="assisting" class="voice-design-form__footer">
        <span class="voice-design-form__tip">{{
          hasSuggestion ? '采纳只会更新声音描述' : '发送需求后，AI 会结合当前音色设置整理提示词'
        }}</span>
        <div class="voice-design-form__footer-right">
          <base-button variant="ghost" @click="leaveAssistant">返回</base-button>
          <base-button
            v-if="hasSuggestion"
            variant="primary"
            :disabled="assistantBusy || !suggestion.trim() || [...suggestion.trim()].length > maxPromptChars"
            @click="acceptSuggestion"
          >
            <base-icon icon="Check" :size="14" aria-hidden="true" />采纳提示词
          </base-button>
        </div>
      </div>

      <div v-else class="voice-design-form__footer">
        <div class="voice-design-form__footer-left">
          <template v-if="activeCandidate">
            <base-button variant="secondary" :disabled="isBusy" @click="handleTogglePlayActive">
              <base-icon :icon="isTrialPlaying ? 'Pause' : 'Play'" :size="14" aria-hidden="true" />
              <span>{{ isTrialPlaying ? '暂停试听' : '再次试听' }}</span>
            </base-button>
            <base-button
              variant="secondary"
              :disabled="isBusy || Boolean(promptConflict.hasConflict)"
              :loading="isGeneratingTrial && activeAction === 'regenerate'"
              @click="handleRegenerateAnother"
            >
              <base-icon
                v-if="!(isGeneratingTrial && activeAction === 'regenerate')"
                icon="RefreshCw"
                :size="14"
                aria-hidden="true"
              />
              <span>换一个</span>
            </base-button>
          </template>

          <base-button
            v-else-if="lastErrorJob && recoveryActionLabel"
            variant="secondary"
            :disabled="isBusy || Boolean(promptConflict.hasConflict)"
            :loading="isGeneratingTrial"
            @click="handleRecoveryAction"
          >
            <base-icon v-if="!isGeneratingTrial" icon="RefreshCw" :size="14" aria-hidden="true" />
            <span>{{ recoveryActionLabel }}</span>
          </base-button>

          <base-button
            v-else
            variant="secondary"
            :disabled="isBusy || Boolean(promptConflict.hasConflict)"
            :loading="isGeneratingTrial"
            @click="handleGenerateTrial"
          >
            <base-icon v-if="!isGeneratingTrial" icon="Sparkles" :size="14" aria-hidden="true" />
            <span>生成并试听</span>
          </base-button>
        </div>

        <div class="voice-design-form__footer-right">
          <base-button variant="ghost" :disabled="isBusy" @click="close">取消</base-button>
          <base-button
            variant="primary"
            :disabled="!canSave"
            :loading="isSaving"
            :title="!activeCandidate ? '请先生成并试听可用样音后再保存' : ''"
            @click="handleSave"
          >
            <base-icon v-if="!isSaving" icon="Check" :size="14" aria-hidden="true" />
            <span>{{ saveButtonText }}</span>
          </base-button>
        </div>
      </div>
    </template>
  </base-dialog>
</template>

<script setup lang="ts">
import { detectVoicePromptConflict, type SpeechJob } from '@foleystage/shared';
import TaskTime from '@/components/business/task-time.vue';
import { confirmDialog, toast, useAudioPlayer } from '@/composables';
import { CancelledSpeech, explainJob, speechError, SpeechTrialError } from '@/services/modules/desktop-voice';
import { useAppStore, useSettingsStore, useVoiceLibraryStore } from '@/stores';
import type {
  CharacterAgeGroup,
  CharacterGender,
  VoiceActorOption,
  VoiceDesignCandidate,
  VoiceRoleType,
  VoiceTrialResult,
} from '@/types';
import {
  VOICE_CLONE_PREVIEW_MAX_CHARS as maxPreviewChars,
  VOICE_DESIGN_PREVIEW_MIN_CHARS as minPreviewChars,
  VOICE_DESIGN_PROMPT_MAX_CHARS as maxPromptChars,
  voiceAgeOptions as ageOptions,
  voiceGenderOptions as genderOptions,
} from '@/utils';

import VoicePromptAssistant from './voice-prompt-assistant.vue';

const isOpen = defineModel<boolean>({ default: false });

/**
 * 父组件传入的预填人设与预留角色绑定上下文
 */
interface Props {
  roleDraft?: { workId?: string; title: string; profile: string; evidence: string; outline: string };
  initialLabel?: string;
  initialPrompt?: string;
  initialPreviewText?: string;
  adviceSource?: string;
  initialGender?: CharacterGender | null;
  initialAgeGroup?: CharacterAgeGroup | null;
  novelId?: string;
  novelTitle?: string;
  characterId?: string;
  characterName?: string;
  roleType?: VoiceRoleType;
}

const props = withDefaults(defineProps<Props>(), {
  initialLabel: '',
  initialPrompt: '',
  initialPreviewText: '',
  initialGender: 'female',
  initialAgeGroup: 'young',
  novelId: '',
  novelTitle: '',
  characterId: '',
  characterName: '',
  roleType: undefined,
});

/**
 * 成功创建并保存设计音色后的向上通知
 */
interface Emits {
  created: [voice: VoiceActorOption];
}

const emits = defineEmits<Emits>();

const voiceStore = useVoiceLibraryStore();
const settings = useSettingsStore();
const app = useAppStore();

const dialogVisible = computed({
  get: () => isOpen.value && !app.isSettingsOpen,
  set: (value: boolean) => {
    if (!app.isSettingsOpen) isOpen.value = value;
  },
});

const { currentTrack, playTrack, isTrackPlaying, closePlayer } = useAudioPlayer();

const DEFAULT_PREVIEW_TEXT = '外头雨越下越大，咱们把账簿摊在灯下慢慢算——这笔旧账，今夜总得有个着落。';
const trialTrackPrefix = 'voice-design-trial-preview';

const label = ref('');
const prompt = ref('');
const previewText = ref('');
const gender = ref<CharacterGender | null>('female');
const ageGroup = ref<CharacterAgeGroup | null>('young');

const hasError = ref(false);
const errorMessage = ref('');
const lastErrorJob = shallowRef<SpeechJob | null>(null);
const showErrorDetails = ref(false);
const saveFailed = ref(false);

const jobId = ref('');
const taskRunKey = ref(0);
const isGeneratingTrial = ref(false);
const activeAction = ref<'' | 'generate' | 'regenerate' | 'recover' | 'retry'>('');
const isSaving = ref(false);
const isCleaning = ref(false);
const staleNotice = ref('');

const candidates = ref<VoiceDesignCandidate[]>([]);
const activeCandidateId = ref('');
const sessionUnadoptedJobIds = ref<string[]>([]);

const assistButton = useTemplateRef<HTMLButtonElement>('assistButton');
const assisting = ref(false);
const suggestion = ref('');
const assistantBusy = ref(false);
const hasSuggestion = ref(false);

let trialSeq = 0;
let candidateCounter = 0;
let suppressFormWatch = false;

const isBusy = computed<boolean>(() => isGeneratingTrial.value || isSaving.value || isCleaning.value);
const promptCharCount = computed<number>(() => [...prompt.value].length);
const previewCharCount = computed<number>(() => [...previewText.value].length);
const dialogTitle = computed<string>(() =>
  props.characterName ? `为「${props.characterName}」设计专属声音` : '新建音色'
);

const promptConflict = computed(() => detectVoicePromptConflict(gender.value, ageGroup.value, prompt.value));

const activeCandidate = computed<VoiceDesignCandidate | null>(
  () => candidates.value.find((item) => item.uid === activeCandidateId.value) ?? candidates.value[0] ?? null
);

const activeTrackId = computed<string>(() =>
  activeCandidate.value ? `${trialTrackPrefix}-${activeCandidate.value.uid}` : trialTrackPrefix
);

const isTrialPlaying = computed<boolean>(() => isTrackPlaying(activeTrackId.value));

const unadoptedOtherCandidates = computed<VoiceDesignCandidate[]>(() =>
  candidates.value.filter((item) => item.uid !== activeCandidate.value?.uid && Boolean(item.parentJobId || item.jobId))
);

const canSave = computed<boolean>(
  () => Boolean(activeCandidate.value) && !isBusy.value && !promptConflict.value.hasConflict
);

const saveButtonText = computed<string>(() => {
  if (saveFailed.value) return '重试保存';
  return props.characterName ? '保存并绑定角色' : '保存到我的音色';
});

const stageFallback = computed<string>(() => {
  if (isSaving.value) return '正在保存音色';
  if (activeAction.value === 'recover') return '正在获取试听音频';
  return '正在提交音色设计';
});

const recoveryActionLabel = computed<string>(() => {
  const job = lastErrorJob.value;
  if (!job) return '';
  if (job.state === 'received' && job.reason !== 'DOWNLOAD_EXPIRED') return '重试下载';
  if (job.state === 'ready' && job.remoteId && !job.hasAudio) return '重新合成试听';
  if (job.state === 'unknown' || (job.state === 'received' && job.reason === 'DOWNLOAD_EXPIRED')) {
    return '核对后重新生成';
  }
  return '重新生成';
});

const formatDuration = (sec: number): string => `${Math.max(0.1, sec).toFixed(1)}s`;

const formatTimestamp = (ms: number): string => new Date(ms).toLocaleString();

const revokeCandidateUrls = (list: readonly VoiceDesignCandidate[]): void => {
  for (const item of list) {
    if (item.previewAudioUrl?.startsWith('blob:')) {
      URL.revokeObjectURL(item.previewAudioUrl);
    }
  }
};

const closeAnyTrialPlayer = (): void => {
  if (currentTrack.value?.id.startsWith(trialTrackPrefix)) {
    closePlayer();
  }
};

const clearSimpleError = (): void => {
  if (!lastErrorJob.value) {
    hasError.value = false;
    errorMessage.value = '';
  }
  saveFailed.value = false;
};

const invalidateActiveCandidates = (reasonNote = ''): void => {
  trialSeq += 1;
  isGeneratingTrial.value = false;
  activeAction.value = '';
  closeAnyTrialPlayer();
  const prevJobIds = candidates.value
    .map((item) => item.parentJobId ?? item.jobId)
    .filter((id): id is string => Boolean(id));
  if (prevJobIds.length) {
    sessionUnadoptedJobIds.value = [...new Set([...sessionUnadoptedJobIds.value, ...prevJobIds])];
  }
  revokeCandidateUrls(candidates.value);
  candidates.value = [];
  activeCandidateId.value = '';
  lastErrorJob.value = null;
  showErrorDetails.value = false;
  saveFailed.value = false;
  hasError.value = false;
  errorMessage.value = '';
  staleNotice.value = reasonNote;
};

const openAssistant = (): void => {
  hasSuggestion.value = false;
  suggestion.value = prompt.value;
  assisting.value = true;
};

const leaveAssistant = (): void => {
  assistantBusy.value = false;
  assisting.value = false;
  suggestion.value = '';
  void nextTick(() => assistButton.value?.focus());
};

const beforeClose = (done: () => void): void => {
  if (isBusy.value) return;
  if (assisting.value) {
    leaveAssistant();
    return;
  }
  done();
};

const acceptSuggestion = (): void => {
  prompt.value = suggestion.value.trim();
  hasError.value = false;
  leaveAssistant();
};

const validateForm = (): string | null => {
  const promptLen = [...prompt.value.trim()].length;
  if (promptLen < 1 || promptLen > maxPromptChars) {
    return '请填写 1 至 500 字的声音描述';
  }
  if (!gender.value || !ageGroup.value) return '请确认声线性别和听感年龄';
  if (promptConflict.value.hasConflict && promptConflict.value.message) {
    return promptConflict.value.message;
  }
  const previewLen = [...previewText.value.trim()].length;
  if (previewLen < minPreviewChars || previewLen > maxPreviewChars) {
    return '请填写 15 至 200 字的试镜台词';
  }
  return null;
};

const playCandidate = (candidate: VoiceDesignCandidate): void => {
  const trackId = `${trialTrackPrefix}-${candidate.uid}`;
  playTrack({
    id: trackId,
    title: `${label.value.trim() || '试听设计音色'}${candidates.value.length > 1 ? ` · 候选 ${candidate.index}` : ''}`,
    subtitle: `百炼千问 · ${prompt.value.trim().slice(0, 32)}`,
    badge: '试镜',
    duration: candidate.previewDurationSec,
    audioUrl: candidate.previewAudioUrl,
  });
};

const handleTogglePlayActive = (): void => {
  if (!activeCandidate.value) return;
  playCandidate(activeCandidate.value);
};

const handleSelectCandidate = (candidate: VoiceDesignCandidate): void => {
  if (isBusy.value) return;
  activeCandidateId.value = candidate.uid;
  saveFailed.value = false;
  playCandidate(candidate);
};

const runTrialRequest = async (mode: 'generate' | 'regenerate' | 'recover' | 'retry'): Promise<void> => {
  if (isBusy.value) return;

  if (mode !== 'recover') {
    const err = validateForm();
    if (err) {
      hasError.value = true;
      errorMessage.value = err;
      return;
    }
  }

  hasError.value = false;
  errorMessage.value = '';
  saveFailed.value = false;
  staleNotice.value = '';
  isGeneratingTrial.value = true;
  activeAction.value = mode;
  taskRunKey.value += 1;
  jobId.value = '';
  const seq = ++trialSeq;

  const targetErrorJob = lastErrorJob.value;
  const retryJobId = mode === 'retry' && targetErrorJob ? targetErrorJob.id : undefined;
  const recoverJobId = mode === 'recover' && targetErrorJob ? targetErrorJob.id : undefined;

  try {
    const result: VoiceTrialResult = await voiceStore.generateDesignTrial({
      onJob: (id) => {
        jobId.value = id;
      },
      prompt: prompt.value.trim(),
      previewText: previewText.value.trim(),
      gender: gender.value!,
      ageGroup: ageGroup.value!,
      regenerate: mode === 'regenerate',
      retryJobId,
      recoverJobId,
    });

    if (seq !== trialSeq) {
      if (result.previewAudioUrl?.startsWith('blob:')) URL.revokeObjectURL(result.previewAudioUrl);
      return;
    }

    lastErrorJob.value = null;
    showErrorDetails.value = false;

    const existing = result.jobId ? candidates.value.find((item) => item.jobId === result.jobId) : undefined;
    if (existing) {
      if (result.previewAudioUrl?.startsWith('blob:') && result.previewAudioUrl !== existing.previewAudioUrl) {
        URL.revokeObjectURL(result.previewAudioUrl);
      }
      activeCandidateId.value = existing.uid;
      playCandidate(existing);
      return;
    }

    const nextCandidate: VoiceDesignCandidate = {
      ...result,
      uid: `cand-${++candidateCounter}`,
      index: candidates.value.length + 1,
    };
    candidates.value = [...candidates.value, nextCandidate];
    activeCandidateId.value = nextCandidate.uid;
    playCandidate(nextCandidate);
  } catch (error) {
    if (seq !== trialSeq) return;
    if (error instanceof CancelledSpeech) return;
    hasError.value = true;
    if (error instanceof SpeechTrialError) {
      lastErrorJob.value = error.job;
      errorMessage.value = explainJob(error.job);
    } else {
      errorMessage.value = speechError(error, '试听生成失败，请稍后重试');
    }
  } finally {
    if (seq === trialSeq) {
      isGeneratingTrial.value = false;
      activeAction.value = '';
    }
  }
};

const handleGenerateTrial = (): void => {
  void runTrialRequest('generate');
};

const handleRegenerateAnother = (): void => {
  void runTrialRequest('regenerate');
};

const handleRecoveryAction = (): void => {
  const job = lastErrorJob.value;
  if (!job) {
    void runTrialRequest('generate');
    return;
  }
  if (job.state === 'received' && job.reason !== 'DOWNLOAD_EXPIRED') {
    void runTrialRequest('recover');
    return;
  }
  if (job.state === 'ready' && job.remoteId && !job.hasAudio) {
    void runTrialRequest('generate');
    return;
  }
  if (job.state === 'unknown' || (job.state === 'received' && job.reason === 'DOWNLOAD_EXPIRED')) {
    void runTrialRequest('retry');
    return;
  }
  void runTrialRequest(candidates.value.length > 0 ? 'regenerate' : 'generate');
};

const handleCopyRequestId = async (requestId: string): Promise<void> => {
  try {
    await navigator.clipboard.writeText(requestId);
    toast.success('已复制百炼请求编号');
  } catch {
    toast.info(`百炼请求编号：${requestId}`);
  }
};

const runCleanup = async (ids: string[], fromActiveList: boolean): Promise<void> => {
  if (!ids.length || isBusy.value) return;
  const ok = await confirmDialog({
    type: 'danger',
    title: `清理 ${ids.length} 个未采用的云端候选？`,
    message:
      '仅删除未保存、未绑定的临时云端候选以释放百炼音色名额，绝不影响已选中的候选或已入库音色，并保留原始核账记录。',
    confirmText: '确认清理',
  });
  if (!ok) return;

  isCleaning.value = true;
  try {
    const res = await voiceStore.cleanupDesignCandidates(ids);
    const cleanedSet = new Set(res.cleanedIds);
    if (fromActiveList && cleanedSet.size > 0) {
      const removed = candidates.value.filter((item) => cleanedSet.has(item.parentJobId ?? item.jobId ?? ''));
      revokeCandidateUrls(removed);
      candidates.value = candidates.value.filter((item) => !cleanedSet.has(item.parentJobId ?? item.jobId ?? ''));
    }
    sessionUnadoptedJobIds.value = sessionUnadoptedJobIds.value.filter((id) => !cleanedSet.has(id));
    if (res.failures.length > 0) {
      toast.error(res.failures[0].message);
    } else if (res.cleanedIds.length > 0) {
      toast.success(`已安全清理 ${res.cleanedIds.length} 个未采用云端候选`);
    } else {
      toast.info('所选候选已保存、已清理或无需处理');
    }
  } catch (error) {
    toast.error(speechError(error, '清理未采用云端候选失败，请重试'));
  } finally {
    isCleaning.value = false;
  }
};

const handleCleanupUnadopted = (): void => {
  const ids = unadoptedOtherCandidates.value
    .map((item) => item.parentJobId ?? item.jobId)
    .filter((id): id is string => Boolean(id));
  void runCleanup(ids, true);
};

const handleCleanupSessionStale = (): void => {
  void runCleanup([...sessionUnadoptedJobIds.value], false);
};

const handleSave = async (): Promise<void> => {
  if (!canSave.value || !activeCandidate.value) return;
  if ([...label.value.trim()].length > 128) {
    hasError.value = true;
    errorMessage.value = '音色名称不能超过 128 字';
    return;
  }
  if (!label.value.trim()) {
    hasError.value = true;
    errorMessage.value = '请填写音色名称';
    return;
  }
  const err = validateForm();
  if (err) {
    hasError.value = true;
    errorMessage.value = err;
    return;
  }

  hasError.value = false;
  errorMessage.value = '';
  isSaving.value = true;
  taskRunKey.value += 1;
  jobId.value = '';

  const chosen = activeCandidate.value;

  try {
    const created = await voiceStore.createDesignedVoice({
      jobId: chosen.jobId,
      label: label.value.trim(),
      prompt: prompt.value.trim(),
      previewText: previewText.value.trim(),
      gender: gender.value!,
      ageGroup: ageGroup.value!,
      remoteVoiceId: chosen.remoteVoiceId,
      previewAudioUrl: chosen.previewAudioUrl,
      previewDurationSec: chosen.previewDurationSec,
      linkedNovelId: props.novelId || undefined,
      linkedNovelTitle: props.novelTitle || undefined,
      linkedCharacterId: props.characterId || undefined,
      linkedCharacterName: props.characterName || undefined,
    });

    // 保存成功：仅清理临时预览 URL，不触发任何重生成
    saveFailed.value = false;
    const savedParentId = chosen.parentJobId ?? chosen.jobId ?? '';
    sessionUnadoptedJobIds.value = sessionUnadoptedJobIds.value.filter((id) => id !== savedParentId);
    closeAnyTrialPlayer();
    // 演示服务会复用传入的 blob URL，正式桌面端从受管文件重新读取，安全回收其他候选 URL
    revokeCandidateUrls(candidates.value.filter((item) => Boolean(chosen.jobId) || item.uid !== chosen.uid));
    candidates.value = [];
    activeCandidateId.value = '';
    isOpen.value = false;
    emits('created', created);
    toast.success(
      props.characterName
        ? `已为「${props.characterName}」设计并绑定音色「${created.label}」`
        : `已保存设计音色「${created.label}」至我的音色`
    );
  } catch (error) {
    if (error instanceof CancelledSpeech) return;
    // 保存失败：完整保留当前已选中的候选样音与可试听状态，下次点击「重试保存」绝不重新创建云端音色
    saveFailed.value = true;
    hasError.value = true;
    errorMessage.value = speechError(error, '音色保存失败，当前样音已保留，请点击「重试保存」');
  } finally {
    isSaving.value = false;
  }
};

const handleReset = (): void => {
  trialSeq += 1;
  isGeneratingTrial.value = false;
  activeAction.value = '';
  isSaving.value = false;
  isCleaning.value = false;
  closeAnyTrialPlayer();
  revokeCandidateUrls(candidates.value);
  candidates.value = [];
  activeCandidateId.value = '';
  sessionUnadoptedJobIds.value = [];
  staleNotice.value = '';
  lastErrorJob.value = null;
  showErrorDetails.value = false;
  saveFailed.value = false;
  hasError.value = false;
  errorMessage.value = '';
  jobId.value = '';
};

watch(
  isOpen,
  (open) => {
    suppressFormWatch = true;
    handleReset();
    assisting.value = false;
    suggestion.value = '';
    if (open) {
      label.value = props.initialLabel || (props.characterName ? `${props.characterName} · 定制声线` : '');
      prompt.value = props.initialPrompt || '';
      previewText.value = props.initialPreviewText || (props.characterName ? '' : DEFAULT_PREVIEW_TEXT);
      gender.value = props.initialGender;
      ageGroup.value = props.initialAgeGroup;
    }
    void nextTick(() => {
      suppressFormWatch = false;
    });
  },
  { immediate: true }
);

// 修改声音描述、试镜台词、声线性别或年龄段时，旧候选与旧错误状态立即失效；单独修改音色名称不影响已生成样音。
watch([prompt, previewText, gender, ageGroup], () => {
  if (suppressFormWatch) return;
  if (candidates.value.length > 0 || isGeneratingTrial.value) {
    invalidateActiveCandidates('声音参数已修改，旧版试听已失效，请重新生成并试听。');
  } else if (lastErrorJob.value) {
    lastErrorJob.value = null;
    showErrorDetails.value = false;
    hasError.value = false;
    errorMessage.value = '';
  }
});

onBeforeUnmount(handleReset);
</script>

<style lang="scss" src="./index.scss" scoped></style>
