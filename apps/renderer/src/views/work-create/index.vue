<template>
  <role-review
    v-if="reviewingCast"
    :engine="existingWork?.speechEngine ?? speechEngine ?? undefined"
    :work-id="existingWork?.id"
    :title="existingWork?.title || title"
    :mode="mode"
    :excerpt="raw.slice(0, 4000)"
    :outline-md="adoptedOutlineMd || existingWork?.outlineMd || ''"
    :existing="existingWork?.characters"
    scope="第一集原稿"
    action="开始制作"
    :submitting="isSubmitting"
    @back="reviewingCast = false"
    @confirm="handleCreateSingleEpisode"
  />

  <book-review
    v-else-if="reviewingBook"
    :engine="speechEngine ?? undefined"
    v-model="bookParts"
    :title="title"
    :file-name="fileName"
    :body="raw"
    :mode="mode"
    :outline-md="[adoptedOutlineMd, synopsis].filter(Boolean).join('\n')"
    :submitting="isSubmitting"
    @back="reviewingBook = false"
    @skip="handleImportBook('skip')"
    @first="handleImportBook('first')"
    @confirm="(cast, opening) => handleImportBook('confirm', cast, opening)"
  />

  <base-page v-else>
    <template #header>
      <base-page-header
        :title="existingWork ? '新增单集' : entry || '新建有声剧'"
        :meta="
          existingWork
            ? existingWork.title + ' · ' + (existingWork.speechEngine === 'ark' ? '火山 Seed-Audio 1.5' : '千问 Next')
            : undefined
        "
        :back-label="existingWork ? '返回作品' : '返回有声剧列表'"
        @back="handleCancel"
      />
    </template>

    <div v-if="isLoadingWork" class="work-create__loading" role="status">
      <base-loading :size="20" />
      <span>正在读取作品信息…</span>
    </div>

    <main v-else class="work-create">
      <input
        ref="fileInput"
        type="file"
        hidden
        accept=".txt,.md,.markdown"
        aria-label="选择原稿文件"
        @change="handleFileChange"
      />

      <!-- 从已有作品空间进入「新增单集」 -->
      <section v-if="existingWork" class="app-card work-create__single">
        <header>
          <h2 class="u-tabular">第 {{ existingWork.episodeCount + 1 }} 集</h2>
          <base-button size="sm" :loading="isReadingFile" :disabled="isSubmitting" @click="handleChooseFile">
            <base-icon v-if="!isReadingFile" icon="Upload" :size="14" aria-hidden="true" />
            {{ fileName ? '更换文件' : '选择文件' }}
          </base-button>
        </header>

        <base-input
          v-model="title"
          maxlength="120"
          :disabled="isSubmitting"
          aria-label="本集标题"
          placeholder="本集标题（选填）"
          clearable
        />

        <div class="work-create__options">
          <div>
            制作方式
            <base-segmented
              :model-value="mode"
              :options="modeOptions"
              :disabled="isSubmitting"
              aria-label="制作方式"
              @update:model-value="handleModeUpdate"
            />
          </div>
          <small v-if="hasText" class="u-tabular"
            >{{ previewOnly ? '仅预览开头 · 全文 ' : '' }}{{ raw.length.toLocaleString() }} 字</small
          >
          <base-button v-if="previewOnly" size="sm" :disabled="isSubmitting || isReadingFile" @click="handleText('')"
            >清空原稿</base-button
          >
        </div>

        <textarea
          :value="preview"
          :readonly="previewOnly"
          @paste="handleManuscriptPaste"
          :disabled="isReadingFile || isSubmitting"
          aria-label="单集原稿"
          placeholder="粘贴本集小说原文或剧本，原稿将独立保留。"
          @input="handleText(($event.target as HTMLTextAreaElement).value)"
        />
      </section>

      <!-- 新建作品（空作品 / 单集制作 / 整本导入） -->
      <template v-else>
        <section class="app-card work-create__source">
          <header>
            <h2>{{ entry === '整本导入' ? '整本原稿' : entry ? '本集原稿' : '导入原稿' }}</h2>
            <base-button
              v-if="hasText"
              size="sm"
              variant="ghost"
              :disabled="isReadingFile || isSubmitting"
              @click="handleText('')"
            >
              清空原稿
            </base-button>
          </header>

          <div
            class="work-create__paper"
            :class="{ 'is-over': dragging }"
            @dragover.prevent="dragging = true"
            @dragleave="dragging = false"
            @drop.prevent="handleDrop"
          >
            <textarea
              :value="preview"
              :readonly="previewOnly"
              @paste="handleManuscriptPaste"
              :disabled="isReadingFile || isSubmitting"
              aria-label="原稿正文"
              :placeholder="
                entry === '整本导入'
                  ? '粘贴或拖入整本原稿，下一步核对分集目录…'
                  : '在这里粘贴小说或剧本，也可以把文件拖进来…'
              "
              @input="handleText(($event.target as HTMLTextAreaElement).value)"
            />
            <div class="work-create__tools">
              <base-button size="sm" :loading="isReadingFile" :disabled="isSubmitting" @click="handleChooseFile">
                <base-icon v-if="!isReadingFile" icon="Upload" :size="14" aria-hidden="true" />
                {{ fileName ? '更换文件' : '选择文件' }}
              </base-button>
              <small>{{ fileName || 'TXT / MD' }}</small>
              <small v-if="previewOnly">仅预览开头 · 已保留全文</small>
              <small v-if="hasText" class="u-tabular">{{ raw.length.toLocaleString() }} 字</small>
            </div>
          </div>

          <div class="work-create__options">
            <label>
              作品名称<em>*</em>
              <base-input
                v-model="title"
                maxlength="120"
                :disabled="isSubmitting"
                aria-label="作品名称"
                placeholder="输入剧名"
                clearable
                @keydown.enter="handleTitleEnter"
              />
            </label>
            <label v-if="single">
              首集标题
              <base-input
                v-model="episodeTitle"
                maxlength="120"
                :disabled="isSubmitting"
                aria-label="首集标题"
                placeholder="选填，默认取章名或剧名"
                clearable
              />
            </label>
          </div>

          <div v-if="hasText" class="work-create__options">
            <div>
              制作范围
              <base-segmented
                :model-value="split ? 'book' : 'single'"
                :options="scopeOptions"
                :disabled="isSubmitting"
                aria-label="制作范围"
                @update:model-value="handleScopeUpdate"
              />
            </div>
            <div>
              制作方式
              <base-segmented
                :model-value="mode"
                :options="modeOptions"
                :disabled="isSubmitting"
                aria-label="制作方式"
                @update:model-value="handleModeUpdate"
              />
            </div>
          </div>

          <small v-if="hasText">{{ modeDescriptions[mode] }}</small>
        </section>

        <story-review
          v-model="storyDraft"
          v-model:synopsis="synopsis"
          v-model:confirmed="storyConfirmed"
          :title="title"
          v-model:author="author"
          :raw="raw"
          :busy="isSubmitting || isReadingFile"
        />
        <speech-engine-picker v-if="storyConfirmed" v-model="speechEngine" :disabled="isSubmitting" />

        <details class="app-card work-create__more">
          <summary>
            <base-icon icon="ChevronRight" :size="16" aria-hidden="true" />
            更多作品信息
            <small> 封面与简介 </small>
          </summary>
          <div class="work-create__info">
            <div class="work-fields">
              <label class="work-fields__intro">
                作品简介
                <textarea
                  v-model="synopsis"
                  maxlength="2000"
                  :disabled="isSubmitting"
                  aria-label="作品简介"
                  placeholder="简单介绍故事背景和主要人物（选填）"
                />
              </label>
            </div>

            <cover-picker
              :src="cover || defaultCover"
              :title="title"
              :author="author"
              :loading="isCoverLoading"
              :can-reset="Boolean(cover)"
              :disabled="isSubmitting"
              @select="handleCover"
              @upload="handleUploadCover"
              @reset="handleCover()"
            />
          </div>
        </details>
      </template>

      <p v-if="errorMessage" class="work-create__error" role="alert">{{ errorMessage }}</p>

      <footer>
        <span>{{
          existingWork
            ? '原稿将独立保留，单集提交不进入整本分集'
            : !storyConfirmed
              ? '请先确认故事档案，未定信息可以稍后补充'
              : !speechEngine
                ? '请选择整部有声剧使用的配音引擎'
                : hasText
                  ? '原稿将独立保留，清空原稿后可先创建空作品'
                  : '填写剧名并选择引擎后可创建，稍后逐集添加'
        }}</span>
        <base-button variant="ghost" :disabled="isSubmitting" @click="handleCancel">取消</base-button>

        <template v-if="existingWork">
          <base-button
            v-if="existingWork.episodeCount === 0"
            variant="primary"
            :disabled="!canSubmitSingle"
            @click="handleOpenCastReview"
          >
            下一步 · 角色与音色
            <base-icon icon="ArrowRight" :size="14" aria-hidden="true" />
          </base-button>
          <base-button
            v-else
            variant="primary"
            :loading="isSubmitting"
            :disabled="!canSubmitSingle"
            @click="handleCreateSingleEpisode()"
          >
            开始制作
            <base-icon icon="ArrowRight" :size="14" aria-hidden="true" />
          </base-button>
        </template>

        <template v-else>
          <base-button v-if="single" :disabled="!canSubmitSingle" @click="handleOpenCastReview">
            先选角色与音色
          </base-button>
          <base-button
            v-if="!hasText"
            variant="primary"
            :loading="isSubmitting"
            :disabled="!canCreateEmpty"
            @click="handleCreateEmpty"
          >
            创建空作品
            <base-icon icon="ArrowRight" :size="14" aria-hidden="true" />
          </base-button>
          <base-button
            v-else-if="single"
            variant="primary"
            :loading="isSubmitting"
            :disabled="!canSubmitSingle"
            @click="handleCreateSingleEpisode()"
          >
            创建并制作第 1 集
            <base-icon icon="ArrowRight" :size="14" aria-hidden="true" />
          </base-button>
          <base-button v-else variant="primary" :disabled="!canOpenBookReview" @click="handleOpenBookReview">
            下一步 · 确认分集
            <base-icon icon="ArrowRight" :size="14" aria-hidden="true" />
          </base-button>
        </template>
      </footer>
    </main>
  </base-page>
</template>

<script setup lang="ts">
import StoryReview from './story-review.vue';
import SpeechEnginePicker from '@/components/business/speech-engine-picker/index.vue';
import BookReview from '@/components/business/book-review/index.vue';
import CoverPicker from '@/components/business/cover-picker/index.vue';
import RoleReview from '@/components/business/role-review/index.vue';
import type { WorkDefaultMode } from '@foleystage/shared';
import type { SegmentedOption } from '@/types';

import { useWorkCreate } from './composables/use-work-create';

const {
  existingWork,
  isLoadingWork,
  reviewingCast,
  reviewingBook,
  bookParts,
  adoptedOutlineMd,
  storyDraft,
  storyConfirmed,
  entry,
  title,
  episodeTitle,
  author,
  synopsis,
  raw,
  fileName,
  mode,
  speechEngine,
  split,
  parsed,
  hasText,
  single,
  cover,
  defaultCover,
  isCoverLoading,
  isReadingFile,
  isSubmitting,
  canCreateEmpty,
  canSubmitSingle,
  canOpenBookReview,
  errorMessage,
  handleText,
  handleScopeChange,
  handleModeChange,
  handleFile,
  handleCover,
  handleUploadCover,
  handleCancel,
  handleCreateEmpty,
  handleOpenCastReview,
  handleCreateSingleEpisode,
  handleOpenBookReview,
  handleImportBook,
} = useWorkCreate();

// 不让浏览器对整本长篇排版或执行拼写检查，分集和提交始终使用完整原稿。
const editableLimit = 50000;
const previewOnly = computed(() => raw.value.length > editableLimit);
const preview = computed(() => (previewOnly.value ? raw.value.slice(0, 6000) : raw.value));
const handleManuscriptPaste = (event: ClipboardEvent): void => {
  const input = event.target;
  if (!(input instanceof HTMLTextAreaElement) || input.readOnly || input.disabled) return;
  const text = event.clipboardData?.getData('text/plain');
  if (!text || input.value.length + text.length <= editableLimit) return;
  event.preventDefault();
  handleText(input.value.slice(0, input.selectionStart) + text + input.value.slice(input.selectionEnd));
};

const fileInput = useTemplateRef<HTMLInputElement>('fileInput');
const dragging = ref(false);

const modeDescriptions: Record<WorkDefaultMode, string> = {
  script: '保留角色署名、台词和已有演播指导。',
  faithful: '保留正文措辞和顺序，按角色区分声音。',
  adapt: '在保留故事脉络的前提下，改编为更适合听觉表演的对白与节奏。',
};

const modeOptions: readonly SegmentedOption<WorkDefaultMode>[] = [
  { label: '按剧本制作', value: 'script' },
  { label: '忠实演播', value: 'faithful' },
  { label: '有声剧改编', value: 'adapt' },
];

const scopeOptions = computed<readonly SegmentedOption<'single' | 'book'>[]>(() => [
  { label: '作为一集', value: 'single' },
  { label: `确认分集 · ${parsed.value.parts.length}`, value: 'book' },
]);

const handleChooseFile = (): void => {
  fileInput.value?.click();
};

const handleFileChange = (event: Event): void => {
  if (!(event.target instanceof HTMLInputElement)) return;
  const picked = event.target.files?.[0];
  event.target.value = '';
  void handleFile(picked);
};

const handleDrop = (event: DragEvent): void => {
  dragging.value = false;
  void handleFile(event.dataTransfer?.files?.[0]);
};

const handleScopeUpdate = (value: 'single' | 'book' | null): void => {
  if (value === 'single' || value === 'book') {
    handleScopeChange(value);
  }
};

const handleModeUpdate = (value: WorkDefaultMode | null): void => {
  if (value === 'script' || value === 'faithful' || value === 'adapt') {
    handleModeChange(value);
  }
};

const handleTitleEnter = (event: KeyboardEvent): void => {
  if (event.isComposing || event.keyCode === 229) return;
  if (hasText.value || !canCreateEmpty.value) return;
  event.preventDefault();
  void handleCreateEmpty();
};
</script>

<style lang="scss" src="./index.scss" scoped></style>
