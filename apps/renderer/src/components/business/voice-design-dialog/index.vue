<template>
  <base-dialog
    v-model="dialogVisible"
    :class="{ 'voice-design-dialog--with-player': Boolean(currentTrack) }"
    :title="assisting ? 'AI 整理提示词' : dialogTitle"
    :width="640"
    align-center
    destroy-on-close
    :show-close="!isSaving && !isGeneratingTrial"
    :close-on-click-modal="!isSaving && !isGeneratingTrial"
    :close-on-press-escape="!isSaving && !isGeneratingTrial"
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
    <div v-else class="voice-design-form" :aria-busy="isGeneratingForSave">
      <div v-if="props.characterName" class="voice-design-form__link-banner">
        <base-icon icon="Users" :size="15" aria-hidden="true" />
        <span>
          正在为<strong>《{{ props.novelTitle || '当前作品' }}》· {{ props.characterName }}</strong>
          设计专属声线。{{ props.adviceSource ? props.adviceSource + '，可调整。' : '' }}保存后加入「我的音色」并绑定。
        </span>
      </div>

      <div class="voice-design-form__row">
        <label class="voice-design-form__field voice-design-form__field--grow">
          <span class="voice-design-form__label">音色名称 <span class="voice-design-form__required">*</span></span>
          <base-input
            v-model="label"
            size="sm"
            clearable
            :disabled="isSaving || isGeneratingTrial"
            placeholder="例如：微哑带笑掌柜女声"
            @input="hasError = false"
          />
        </label>

        <label class="voice-design-form__field">
          <span class="voice-design-form__label">声线性别</span>
          <base-select
            v-model="gender"
            placeholder="未指定"
            size="sm"
            :disabled="isSaving || isGeneratingTrial"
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
            :disabled="isSaving || isGeneratingTrial"
            :options="ageOptions"
            aria-label="年龄段"
          />
        </label>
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
              :disabled="isGeneratingTrial || isSaving"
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
          :disabled="isSaving || isGeneratingTrial"
          class="voice-design-form__textarea"
          placeholder="描述听感年龄、音质和说话习惯，也可以先写一句想法，让 AI 帮你整理。"
          @input="hasError = false"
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
          :disabled="isSaving || isGeneratingTrial"
          class="voice-design-form__textarea"
          :maxlength="maxPreviewChars"
          placeholder="输入一段 15 至 200 字的角色台词"
          @input="hasError = false"
        />
      </div>

      <p v-if="hasError" class="voice-design-form__error" role="alert">{{ errorMessage }}</p>

      <div class="voice-design-form__notice">
        <base-icon icon="Info" :size="14" aria-hidden="true" />
        <span v-if="settings.isQwenReady">首次生成会在百炼创建音色并占用名额。试听后保存沿用同一音色。</span>
        <template v-else>
          <span>生成前请先配置百炼千问，返回后保留当前输入。</span>
          <base-button size="xs" variant="secondary" @click="app.openSettings('speech')">去配置</base-button>
        </template>
      </div>

      <div v-if="isGeneratingTrial || isSaving">
        <task-time :task-id="jobId" :fallback="isSaving && !isGeneratingForSave?'正在保存音色':'正在核对生成条件'" />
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
        <base-button
          variant="secondary"
          :disabled="isSaving || isGeneratingTrial"
          :loading="isGeneratingTrial"
          @click="handleGenerateTrial"
        >
          <base-icon v-if="!isGeneratingTrial" icon="Sparkles" :size="14" aria-hidden="true" />
          <span>{{ isTrialPlaying ? '暂停试听' : trialResult ? '再次试听' : '生成并试听' }}</span>
        </base-button>

        <div class="voice-design-form__footer-right">
          <base-button variant="ghost" :disabled="isSaving || isGeneratingTrial" @click="close">取消</base-button>
          <base-button
            variant="primary"
            :disabled="isGeneratingTrial || isSaving"
            :loading="isSaving"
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
import TaskTime from '@/components/business/task-time.vue';
import { toast, useAudioPlayer } from '@/composables';
import { CancelledSpeech, speechError } from '@/services/modules/desktop-voice';
import { useAppStore, useSettingsStore, useVoiceLibraryStore } from '@/stores';
import type { CharacterAgeGroup, CharacterGender, VoiceActorOption, VoiceRoleType, VoiceTrialResult } from '@/types';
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
  roleDraft?: {workId?:string;title:string;profile:string;evidence:string;outline:string};
  /**
   * 预填音色名称
   */
  initialLabel?: string;

  /**
   * 预填声音描述
   */
  initialPrompt?: string;

  /**
   * 预填试镜台词
   */
  initialPreviewText?: string;

  /**
   * 预填声线性别
   */
  adviceSource?: string;
  initialGender?: CharacterGender | null;

  /**
   * 预填声线年龄段
   */
  initialAgeGroup?: CharacterAgeGroup | null;

  /**
   * 预留关联作品标识
   */
  novelId?: string;

  /**
   * 预留关联作品名称
   */
  novelTitle?: string;

  /**
   * 预留关联角色标识
   */
  characterId?: string;

  /**
   * 预留关联角色名称
   */
  characterName?: string;

  /**
   * 预留角色戏份定位（旁白与普通角色采用不同提示词句式）
   */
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
  /**
   * 返回新入库的设计音色
   */
  created: [voice: VoiceActorOption];
}

const emits = defineEmits<Emits>();

const voiceStore = useVoiceLibraryStore();
const settings = useSettingsStore();
const app = useAppStore();
// 设置是独立的全屏视图，暂时收起传送到 body 的表单，保留草稿。
const dialogVisible = computed({
  get: () => isOpen.value && !app.isSettingsOpen,
  set: (value: boolean) => {
    if (!app.isSettingsOpen) isOpen.value = value;
  },
});
const { currentTrack, playTrack, isTrackPlaying, isTrackActive, closePlayer } = useAudioPlayer();

const DEFAULT_PREVIEW_TEXT = '外头雨越下越大，咱们把账簿摊在灯下慢慢算——这笔旧账，今夜总得有个着落。';
const trialTrackId = 'voice-design-trial-preview';

const label = ref('');
const prompt = ref('');
const previewText = ref('');
const gender = ref<CharacterGender|null>('female');
const ageGroup = ref<CharacterAgeGroup|null>('young');
const hasError = ref(false);
const errorMessage = ref('');
const jobId=ref('');
const isGeneratingTrial = ref(false);
const trialResult = shallowRef<VoiceTrialResult | null>(null);
const isSaving = ref(false);
const isGeneratingForSave = ref(false);
const assistButton = useTemplateRef<HTMLButtonElement>('assistButton');
const assisting = ref(false);
const suggestion = ref('');
const assistantBusy = ref(false);
const hasSuggestion = ref(false);

let trialSeq = 0;

const promptCharCount = computed<number>(() => [...prompt.value].length);
const previewCharCount = computed<number>(() => [...previewText.value].length);
const dialogTitle = computed<string>(() =>
  props.characterName ? `为「${props.characterName}」设计专属声音` : '新建音色'
);
const isTrialPlaying = computed<boolean>(() => isTrackPlaying(trialTrackId));
const saveButtonText = computed<string>(() => {
  if (props.characterName) return '保存并绑定角色';
  return trialResult.value ? '保存到我的音色' : '生成并保存';
});

const revokeTrialUrl = (target: VoiceTrialResult | null): void => {
  if (target?.previewAudioUrl?.startsWith('blob:')) {
    URL.revokeObjectURL(target.previewAudioUrl);
  }
};

const invalidateTrial = (): void => {
  trialSeq += 1;
  isGeneratingTrial.value = false;
  if (isTrackActive(trialTrackId)) {
    closePlayer();
  }
  revokeTrialUrl(trialResult.value);
  trialResult.value = null;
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
  if (isSaving.value || isGeneratingTrial.value) return;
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
  if(!gender.value || !ageGroup.value) return '请确认声线性别和听感年龄';
  const previewLen = [...previewText.value.trim()].length;
  if (previewLen < minPreviewChars || previewLen > maxPreviewChars) {
    return '请填写 15 至 200 字的试镜台词';
  }
  return null;
};

const handlePlayTrial = (trial: VoiceTrialResult): void => {
  playTrack({
    id: trialTrackId,
    title: label.value.trim() || '试听设计音色',
    subtitle: `百炼千问 · ${prompt.value.trim().slice(0, 32)}`,
    badge: '试镜',
    duration: trial.previewDurationSec,
    audioUrl: trial.previewAudioUrl,
  });
};

const handleGenerateTrial = async (): Promise<void> => {
  if (isSaving.value || isGeneratingTrial.value) return;
  if (trialResult.value) {
    handlePlayTrial(trialResult.value);
    return;
  }

  const err = validateForm();
  if (err) {
    hasError.value = true;
    errorMessage.value = err;
    return;
  }

  hasError.value = false;
  isGeneratingTrial.value = true;
  const seq = ++trialSeq;

  try {
    const result = await voiceStore.generateDesignTrial({
        onJob:id=>{jobId.value=id;},
      prompt: prompt.value.trim(),
      previewText: previewText.value.trim(),
      gender: gender.value!,
      ageGroup: ageGroup.value!,
    });
    if (seq !== trialSeq) {
      revokeTrialUrl(result);
      return;
    }
    trialResult.value = result;
    handlePlayTrial(result);
  } catch (error) {
    if (seq === trialSeq && !(error instanceof CancelledSpeech)) {
      hasError.value = true;
      errorMessage.value = speechError(error, '试听生成失败，请稍后重试');
    }
  } finally {
    if (seq === trialSeq) {
      isGeneratingTrial.value = false;
    }
  }
};

const handleSave = async (): Promise<void> => {
  if (isSaving.value || isGeneratingTrial.value) return;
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
  isSaving.value = true;
  const existingTrial = trialResult.value;
  isGeneratingForSave.value = !existingTrial;

  try {
    let resolvedTrial = existingTrial;
    if (!resolvedTrial) {
      resolvedTrial = await voiceStore.generateDesignTrial({
        onJob:id=>{jobId.value=id;},
        prompt: prompt.value.trim(),
        previewText: previewText.value.trim(),
        gender: gender.value!,
        ageGroup: ageGroup.value!,
      });
    }

    trialResult.value = resolvedTrial;
    isGeneratingForSave.value=false;
    jobId.value='';
    const created = await voiceStore.createDesignedVoice({
      jobId: resolvedTrial.jobId,
      label: label.value.trim(),
      prompt: prompt.value.trim(),
      previewText: previewText.value.trim(),
      gender: gender.value!,
      ageGroup: ageGroup.value!,
      remoteVoiceId: resolvedTrial.remoteVoiceId,
      previewAudioUrl: resolvedTrial.previewAudioUrl,
      previewDurationSec: resolvedTrial.previewDurationSec,
      linkedNovelId: props.novelId || undefined,
      linkedNovelTitle: props.novelTitle || undefined,
      linkedCharacterId: props.characterId || undefined,
      linkedCharacterName: props.characterName || undefined,
    });

    // 正式库读取持久样音，试听临时 URL 随弹窗回收。
    if (!resolvedTrial.jobId) trialResult.value = null;
    invalidateTrial();
    isOpen.value = false;
    emits('created', created);
    toast.success(
      props.characterName
        ? `已为「${props.characterName}」设计并绑定音色「${created.label}」`
        : `已保存设计音色「${created.label}」至我的音色`
    );
  } catch (error) {
    if (error instanceof CancelledSpeech) return;
    hasError.value = true;
    errorMessage.value = speechError(error, '音色保存失败，请重试');
  } finally {
    isSaving.value = false;
    isGeneratingForSave.value = false;
  }
};

const handleReset = (): void => {
  invalidateTrial();
  hasError.value = false;
  errorMessage.value = '';
  isSaving.value = false;
  isGeneratingForSave.value = false;
};

watch(
  isOpen,
  (open) => {
    handleReset();
    assisting.value = false;
    suggestion.value = '';
    if (!open) return;
    label.value = props.initialLabel || (props.characterName ? `${props.characterName} · 定制声线` : '');
    prompt.value = props.initialPrompt || '';
    previewText.value = props.initialPreviewText || (props.characterName ? '' : DEFAULT_PREVIEW_TEXT);
    gender.value = props.initialGender;
    ageGroup.value = props.initialAgeGroup;
  },
  { immediate: true }
);

// 仅修改声音描述或试镜台词时失效已生成的试听；单独改名可复用当前试听结果。
watch([prompt, previewText], () => {
  if (trialResult.value || isGeneratingTrial.value) {
    invalidateTrial();
  }
});

onBeforeUnmount(handleReset);
</script>

<style lang="scss" src="./index.scss" scoped></style>
