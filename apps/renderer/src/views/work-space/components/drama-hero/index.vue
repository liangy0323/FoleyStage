<template>
  <section class="drama-hero" aria-label="剧目信息">
    <div class="drama-hero__glow" aria-hidden="true">
      <img :src="props.drama.coverUrl || fallback" alt="" draggable="false" />
    </div>

    <base-poster :src="props.drama.coverUrl" :fallback="fallback" :alt="props.drama.title" class="drama-hero__poster" />

    <div class="drama-hero__info">
      <div class="drama-hero__source">
        <base-icon icon="Headphones" :size="14" aria-hidden="true" />
        {{ modeLabel }}
        <base-button variant="ghost" size="xs" aria-label="配音引擎设置" @click="engineOpen = true">
          {{ props.drama.speechEngine === 'ark' ? '火山 Seed-Audio 1.5' : '千问 Next' }}
          {{ props.drama.speechEngineLocked ? '· 已锁定' : '' }}
          <base-icon icon="ChevronRight" :size="13" />
        </base-button>
        <span v-if="props.drama.author" class="drama-hero__author" :title="props.drama.author">
          {{ props.drama.author }}
        </span>
      </div>

      <h1 class="drama-hero__title" :title="props.drama.title">{{ props.drama.title }}</h1>

      <p v-if="props.drama.synopsis" class="drama-hero__desc" :title="props.drama.synopsis">
        {{ props.drama.synopsis }}
      </p>
      <button v-else type="button" class="drama-hero__add" @click="handleOpenEdit">
        <base-icon icon="Plus" :size="13" aria-hidden="true" />
        添加作品简介
      </button>

      <div class="drama-hero__meta u-tabular">
        <span><base-icon icon="Disc3" :size="14" aria-hidden="true" />{{ props.drama.episodeCount }} 集</span>
        <span><base-icon icon="Users" :size="14" aria-hidden="true" />{{ props.drama.characterCount }} 位角色</span>
        <span v-if="props.duration" title="总时长">
          <base-icon icon="Clock" :size="14" aria-hidden="true" />{{ props.duration }}
        </span>
        <span :title="timeLabels.full">{{ timeLabels.short }}</span>
      </div>
    </div>

    <div class="drama-hero__tools">
      <base-button variant="icon" size="sm" aria-label="编辑作品信息" title="编辑作品信息" @click="handleOpenEdit">
        <base-icon icon="Pencil" :size="16" aria-hidden="true" />
      </base-button>
      <drama-actions :drama="props.drama" detail @updated="emits('updated', $event)" @removed="emits('removed')" />
    </div>

    <work-engine-dialog
      v-if="engineOpen"
      :work="props.drama"
      @close="engineOpen = false"
      @updated="emits('updated', $event)"
    />

    <base-dialog
      v-model="isEditing"
      title="编辑作品信息"
      :width="480"
      align-center
      :show-close="!isSaving"
      :close-on-click-modal="!isSaving"
      :close-on-press-escape="!isSaving"
    >
      <form id="drama-hero-edit" class="drama-info" @submit.prevent="handleSave">
        <label>
          作品名称
          <base-input
            v-model="draft.title"
            maxlength="120"
            :disabled="isSaving"
            aria-label="作品名称"
            autofocus
            placeholder="填写作品名称"
            @keydown.enter="handleTitleEnter"
          />
        </label>
        <label>
          作者
          <base-input
            v-model="draft.author"
            maxlength="120"
            :disabled="isSaving"
            aria-label="作者"
            placeholder="填写作者（选填）"
          />
        </label>
        <label>
          作品简介
          <textarea
            v-model="draft.synopsis"
            maxlength="2000"
            rows="4"
            :disabled="isSaving"
            aria-label="作品简介"
            placeholder="用几句话介绍这个故事"
          />
        </label>
        <p v-if="saveError" class="drama-info__error" role="alert">{{ saveError }}</p>
      </form>
      <template #footer>
        <base-button :disabled="isSaving" @click="isEditing = false">取消</base-button>
        <base-button
          variant="primary"
          type="submit"
          form="drama-hero-edit"
          :loading="isSaving"
          :disabled="!draft.title.trim()"
        >
          保存
        </base-button>
      </template>
    </base-dialog>
  </section>
</template>

<script setup lang="ts">
import WorkEngineDialog from './work-engine-dialog.vue';
import DramaActions from '@/components/business/drama-actions/index.vue';
import { toast } from '@/composables';
import { extractWorkErrorMessage } from '@/services';
import { useWorkbenchStore } from '@/stores';
import type { WorkDetail } from '@foleystage/shared';
import { formatWorkTime, projectAvatar } from '@/utils';

/**
 * 作品空间头部概览入参
 */
interface Props {
  /**
   * 当前打开的作品完整信息
   */
  drama: WorkDetail;

  /**
   * 已制作剧集的合计时长文案（无混音时为空字符串）
   */
  duration: string;
}

const props = defineProps<Props>();

/**
 * 作品更新与删除事件
 */
interface Emits {
  /**
   * 作品资料或封面已保存更新
   */
  updated: [work: WorkDetail];

  /**
   * 当前作品已被永久删除
   */
  removed: [];
}

const emits = defineEmits<Emits>();

const engineOpen = ref(false);
const workbenchStore = useWorkbenchStore();

const isEditing = ref(false);
const isSaving = ref(false);
const saveError = ref('');
const draft = reactive({
  title: '',
  author: '',
  synopsis: '',
});

const fallback = computed<string>(() => projectAvatar(props.drama.id));
const timeLabels = computed(() => formatWorkTime(props.drama.updatedAtMs || props.drama.createdAtMs));
const modeLabel = computed<string>(() => {
  if (props.drama.episodeCount === 0 && props.drama.manuscriptCount === 0) return '有声剧';
  if (props.drama.defaultMode === 'script') return '按剧本制作';
  if (props.drama.defaultMode === 'faithful') return '忠实演播';
  return '有声剧改编';
});

const handleOpenEdit = (): void => {
  draft.title = props.drama.title;
  draft.author = props.drama.author;
  draft.synopsis = props.drama.synopsis;
  saveError.value = '';
  isEditing.value = true;
};

const handleTitleEnter = (event: KeyboardEvent): void => {
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  void handleSave();
};

const handleSave = async (): Promise<void> => {
  if (isSaving.value) return;
  const nextTitle = draft.title.trim();
  const nextAuthor = draft.author.trim();
  const nextSynopsis = draft.synopsis.trim();
  if (!nextTitle) {
    saveError.value = '作品名称不能为空。';
    return;
  }

  const unchanged =
    nextTitle === props.drama.title && nextAuthor === props.drama.author && nextSynopsis === props.drama.synopsis;
  if (unchanged) {
    isEditing.value = false;
    return;
  }

  isSaving.value = true;
  saveError.value = '';
  try {
    const updated = await workbenchStore.updateWork({
      id: props.drama.id,
      title: nextTitle,
      author: nextAuthor,
      synopsis: nextSynopsis,
    });
    isEditing.value = false;
    emits('updated', updated);
    toast.success('作品信息已保存');
  } catch (error) {
    saveError.value = extractWorkErrorMessage(error, '保存作品信息失败，请重试。');
  } finally {
    isSaving.value = false;
  }
};
</script>

<style lang="scss" src="./index.scss" scoped></style>
