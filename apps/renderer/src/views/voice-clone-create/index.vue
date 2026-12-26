<template>
  <base-page>
    <template #header>
      <base-page-header :title="'千问 · ' + pageTitle" back-label="返回音色克隆列表" @back="handleCancel" />
    </template>

    <div ref="containerRef" class="voice-create" :class="{ 'voice-create--with-player': Boolean(currentTrack) }">
      <header class="create-head">
        <ol class="create-stepper" aria-label="音色克隆步骤">
          <li class="create-stepper__item" :aria-current="step === 1 ? 'step' : undefined">
            <button
              type="button"
              class="create-stepper__step"
              :class="{ 'create-stepper__step--done': step === 2 }"
              :disabled="step === 1 || isCloning"
              :title="step === 2 ? '返回第一步重新采集干声' : undefined"
              @click="handlePreviousStep"
            >
              <span class="create-stepper__number u-tabular">
                <base-icon v-if="step === 2" icon="Check" :size="16" :stroke-width="2.5" aria-hidden="true" />
                <template v-else>1</template>
              </span>
              采集声音
            </button>
          </li>

          <li
            class="create-stepper__connector"
            :class="{ 'create-stepper__connector--done': step === 2 }"
            aria-hidden="true"
          >
            <svg
              class="create-stepper__wave"
              width="80"
              height="24"
              viewBox="0 0 80 24"
              fill="none"
              stroke-width="2"
              stroke-linecap="round"
            >
              <path stroke="currentColor" d="M2 11v2 M7 10v4 M12 8v8 M17 10v4 M22 7v10 M27 4v16 M32 8v8 M37 2v20" />
              <path
                class="create-stepper__tail"
                d="M43 6v12 M48 9v6 M53 5v14 M58 8v8 M63 10v4 M68 8v8 M73 10v4 M78 11v2"
              />
            </svg>
          </li>

          <li class="create-stepper__item" :aria-current="step === 2 ? 'step' : undefined">
            <span class="create-stepper__step">
              <span class="create-stepper__number u-tabular">2</span>
              试听与保存
            </span>
          </li>
        </ol>
      </header>

      <div class="voice-card">
        <section v-if="isCloning" class="voice-stage" role="status">
          <base-spark-loading :size="36" label="正在处理音色" />
          <h2 class="voice-stage__title">正在准备试镜</h2>
          <p class="voice-stage__desc"><task-time :task-id="cloneJob" :fallback="cloningStepText" /></p>
        </section>

        <section v-else-if="step === 1" class="voice-step-one" aria-label="第一步：采集声音">
          <div class="voice-step-one__intro">
            <h2 class="voice-step-one__title">录制或上传参考干声</h2>
            <p class="voice-step-one__desc">
              5 至 60 秒清晰单人干声 · 16 位 WAV / MP3 / M4A · 至少 16 kHz · 不超过 10 MB
            </p>
          </div>

          <voice-recorder-panel
            v-if="!sourceAudio"
            :invalid="Boolean(sourceAudioError)"
            :is-reading-file="isReadingAudio"
            @recorded="handleRecordedAudio"
            @upload-request="handleOpenSourcePicker"
            @file-dropped="handleSelectSourceFile"
          />

          <div v-else class="voice-ready">
            <button
              type="button"
              class="voice-ready__play"
              :aria-pressed="isSourcePlaying"
              :aria-label="isSourcePlaying ? '暂停播放参考干声' : '试听参考干声'"
              @click="handleTogglePlaySource"
            >
              <base-icon :icon="isSourcePlaying ? 'Pause' : 'Play'" :size="18" fill="currentColor" aria-hidden="true" />
            </button>

            <div class="voice-ready__info">
              <strong class="voice-ready__name" :title="sourceAudio.name">{{ sourceAudio.name }}</strong>
              <div class="voice-ready__meta u-tabular">
                <span>{{ formatAudioDuration(sourceAudio.durationSec) }}</span>
                <span>{{ formatFileSize(sourceAudio.sizeBytes) }}</span>
                <span class="voice-ready__ok">
                  {{ sourceAudio.origin === 'record' ? '44.1kHz WAV · 已就绪' : '本地已载入' }}
                </span>
              </div>
            </div>

            <div class="voice-ready__ops">
              <base-button
                v-if="sourceAudio.origin === 'record'"
                variant="secondary"
                size="sm"
                @click="handleClearSourceAudio"
              >
                <base-icon icon="RotateCcw" :size="13" aria-hidden="true" />重新录制
              </base-button>
              <base-button v-else variant="secondary" size="sm" @click="handleOpenSourcePicker">更换音频</base-button>
              <base-button
                variant="icon"
                size="sm"
                aria-label="移除参考干声"
                title="移除参考干声"
                @click="handleClearSourceAudio"
              >
                <base-icon icon="X" :size="15" aria-hidden="true" />
              </base-button>
            </div>
          </div>

          <p v-if="sourceAudioError" class="voice-error" role="alert">{{ sourceAudioError }}</p>

          <input
            ref="sourceInput"
            type="file"
            hidden
            accept=".wav,.mp3,.m4a,audio/wav,audio/mpeg,audio/mp4,audio/x-m4a"
            aria-label="上传参考干声文件"
            @change="handleSourceInputChange"
          />

          <div class="voice-preview__editor">
            <div class="voice-preview__presets">
              <strong>试镜台词</strong>
              <base-button
                v-for="item in previewTemplates"
                :key="item.label"
                variant="ghost"
                size="xs"
                @click="handleApplyPreviewTemplate(item.text)"
              >
                {{ item.label }}
              </base-button>
            </div>

            <textarea
              v-model="previewText"
              rows="2"
              class="voice-preview__textarea"
              :maxlength="previewMaxChars"
              aria-label="自定义复刻试听台词"
              placeholder="输入复刻音色的试镜台词"
            />

            <div class="voice-preview__editor-foot u-tabular">
              <span>{{ previewCharCount }} / {{ previewMaxChars }}</span>
              <label class="voice-profile__normalize">
                音量归一化
                <base-switch v-model="needVolumeNormalization" aria-label="音量归一化" />
              </label>
            </div>
          </div>

          <div class="voice-consent-row">
            <label class="voice-consent" :class="{ 'voice-consent--invalid': hasAuthError && !isAuthorized }">
              <input
                v-model="isAuthorized"
                type="checkbox"
                class="voice-consent__check"
                :disabled="!sourceAudio"
                @change="hasAuthError = false"
              />
              <span>我确认已获得该音源说话人的合法授权或为本人原声，仅用于合规有声剧创作</span>
            </label>
            <p v-if="hasAuthError && !isAuthorized" class="voice-error" role="alert">
              请先勾选确认拥有该音源的合法使用授权
            </p>
          </div>
        </section>

        <section v-else class="voice-step-two" aria-label="第二步：试听与保存">
          <div class="voice-preview">
            <div class="voice-preview__main">
              <button
                type="button"
                class="voice-preview__play"
                :aria-pressed="isTrialPlaying"
                :aria-label="isTrialPlaying ? '暂停复刻试听' : '播放复刻试听'"
                @click="handleTogglePlayTrial"
              >
                <base-icon
                  :icon="isTrialPlaying ? 'Pause' : 'Play'"
                  :size="20"
                  fill="currentColor"
                  aria-hidden="true"
                />
              </button>

              <div class="voice-preview__copy">
                <div class="voice-preview__top">
                  <strong>复刻效果试听</strong>
                  <span class="voice-preview__badge">千问 Plus</span>
                </div>
                <p class="voice-preview__text">{{ previewText.trim() }}</p>
              </div>
            </div>
          </div>

          <div class="voice-profile">
            <div class="voice-profile__field">
              <label for="voice-clone-name" class="voice-profile__label">
                音色名称 <span class="voice-profile__required">*</span>
              </label>
              <base-input
                id="voice-clone-name"
                :maxlength="128"
                v-model="label"
                clearable
                required
                :invalid="hasLabelError"
                placeholder="给这个声音起个好记的名字，例如：清冷青年音"
                @input="hasLabelError = false"
                @keydown.enter.prevent="handleSaveVoice"
              />
              <p v-if="hasLabelError" class="voice-error" role="alert">请填写音色名称</p>
            </div>

            <div class="voice-profile__field">
              <label for="voice-clone-style" class="voice-profile__label">风格与适用角色（选填）</label>
              <base-input
                id="voice-clone-style"
                :maxlength="500"
                v-model="styleDesc"
                placeholder="例如：声线沉稳温润，适合长篇旁白"
                clearable
              />
            </div>

            <div class="voice-profile__traits">
              <div class="voice-profile__field">
                <span class="voice-profile__label">声线性别</span>
                <base-segmented v-model="gender" size="sm" :options="genderOptions" aria-label="声线性别" />
              </div>

              <div class="voice-profile__field">
                <span class="voice-profile__label">年龄段</span>
                <base-segmented v-model="ageGroup" size="sm" :options="ageGroupOptions" aria-label="声线年龄段" />
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>

    <template #footer>
      <footer class="create-footer">
        <div class="create-footer__actions">
          <div class="voice-footer-hint">
            <base-icon icon="Info" :size="14" aria-hidden="true" />
            <span v-if="step === 2">保存沿用本次试镜。退出不会撤销已发生的云端操作。</span>
            <span v-else-if="pendingDownload">仅下载已有试镜，不会重新复刻或合成。</span>
            <span v-else-if="settings.isQwenReady"
              >确认后上传授权干声。首次复刻免费，占用 1 个名额，余量待核对。Plus 试镜 ¥{{
                VOICE_RATES.plusMicrosPerUnit / 100
              }}／万计费字符，正式配音另计。</span
            >
            <template v-else
              >请先配置百炼千问
              <base-button size="xs" variant="secondary" @click="app.openSettings('speech')"
                >去配置</base-button
              ></template
            >
          </div>

          <div class="voice-footer-buttons">
            <base-button
              v-if="step === 1"
              variant="secondary"
              :disabled="isCloning || isReadingAudio"
              @click="handleCancel"
            >
              取消
            </base-button>
            <base-button v-else variant="secondary" :disabled="isSubmitting" @click="handlePreviousStep">
              上一步
            </base-button>

            <base-button
              v-if="step === 1"
              class="create-footer__primary"
              variant="primary"
              :loading="isCloning || isReadingAudio"
              :disabled="!settings.isQwenReady"
              @click="handleNextStep"
            >
              {{ pendingDownload ? '重试下载' : '下一步：生成复刻' }}
              <base-icon v-if="!isCloning && !isReadingAudio" icon="ArrowRight" :size="14" aria-hidden="true" />
            </base-button>

            <base-button
              v-else
              class="create-footer__primary"
              variant="primary"
              :loading="isSubmitting"
              @click="handleSaveVoice"
            >
              保存音色
            </base-button>
          </div>
        </div>
      </footer>
    </template>
  </base-page>
</template>

<script setup lang="ts">
import { VOICE_RATES } from '@foleystage/shared';
import TaskTime from '@/components/business/task-time.vue';
import { useAppStore, useSettingsStore } from '@/stores';
import { formatAudioDuration, formatFileSize } from '@/utils';

import VoiceRecorderPanel from './components/voice-recorder-panel/index.vue';
import { useVoiceCloneCreate } from './composables/use-voice-clone-create';

const settings = useSettingsStore();
const app = useAppStore();
const route = useRoute();
const pageTitle = computed<string>(() => (typeof route.meta.title === 'string' ? route.meta.title : '新建音色克隆'));

const {
  previewTemplates,
  previewMaxChars,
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
} = useVoiceCloneCreate();

const containerRef = useTemplateRef<HTMLElement>('containerRef');
const sourceInput = useTemplateRef<HTMLInputElement>('sourceInput');

const handleOpenSourcePicker = (): void => {
  sourceInput.value?.click();
};

const handleSourceInputChange = (): void => {
  const input = sourceInput.value;
  const file = input?.files?.[0];
  if (!input || !file) return;
  input.value = '';
  void handleSelectSourceFile(file);
};

watch(
  [step, isCloning],
  () => {
    containerRef.value?.scrollIntoView({ block: 'start' });
  },
  { flush: 'post' }
);
</script>

<style lang="scss" src="./index.scss" scoped></style>
