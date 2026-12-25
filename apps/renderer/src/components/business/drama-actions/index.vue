<template>
  <div class="drama-actions">
    <base-button
      variant="icon"
      size="sm"
      :disabled="isBusy"
      :aria-label="`《${props.drama.title}》更多操作`"
      :popovertarget="menuId"
    >
      <base-icon class="drama-actions__more" icon="Ellipsis" :size="18" aria-hidden="true" />
    </base-button>

    <div :id="menuId" ref="menu" class="drama-actions__menu" popover="auto">
      <button v-if="!props.detail" type="button" :disabled="isBusy" @click="handleOpenRename">
        <base-icon icon="Pencil" :size="14" aria-hidden="true" />重命名
      </button>
      <button type="button" :disabled="isBusy" @click="handleChooseCover">
        <base-icon icon="Upload" :size="14" aria-hidden="true" />更换封面
      </button>
      <button v-if="hasCustomCover" type="button" :disabled="isBusy" @click="handleRestoreDefaultCover">
        <base-icon icon="RotateCcw" :size="14" aria-hidden="true" />恢复默认封面
      </button>
      <button type="button" class="drama-actions__delete" :disabled="isBusy" @click="handleRemove">
        <base-icon icon="Trash2" :size="14" aria-hidden="true" />删除有声剧
      </button>
    </div>

    <input
      ref="fileInput"
      type="file"
      hidden
      accept="image/jpeg,image/png,image/webp"
      aria-label="选择剧目封面"
      @change="handleReadCover"
    />

    <base-dialog
      v-if="!props.detail && isRenaming"
      v-model="isRenaming"
      title="重命名有声剧"
      :width="400"
      align-center
      :show-close="!isSaving"
      :close-on-click-modal="!isSaving"
      :close-on-press-escape="!isSaving"
    >
      <div class="drama-actions__rename">
        <base-input
          v-model="title"
          maxlength="120"
          :disabled="isSaving"
          aria-label="剧名"
          placeholder="请输入剧名"
          autofocus
          @keydown.enter.prevent="handleSaveTitle"
        />
        <p v-if="renameError" class="drama-actions__error" role="alert">{{ renameError }}</p>
      </div>
      <template #footer>
        <base-button :disabled="isSaving" @click="isRenaming = false">取消</base-button>
        <base-button variant="primary" :loading="isSaving" :disabled="!title.trim()" @click="handleSaveTitle">
          保存
        </base-button>
      </template>
    </base-dialog>
  </div>
</template>

<script setup lang="ts">
import { confirmDialog, toast, useAudioPlayer, useCoverImage } from '@/composables';
import { extractWorkErrorMessage } from '@/services';
import { useWorkbenchStore } from '@/stores';
import type { WorkDetail } from '@foleystage/shared';
import type { WorkbenchDramaSummary } from '@/types';
import { encodeSquareCoverPng } from '@/utils';

/**
 * 剧目更多操作菜单入参
 */
interface Props {
  /**
   * 本次操作所属的作品摘要
   */
  drama: WorkbenchDramaSummary;

  /**
   * 作品空间头部提供独立编辑入口，菜单隐藏重命名项
   */
  detail?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  detail: false,
});

/**
 * 作品资料更新或永久删除后的向上通知
 */
interface Emits {
  /**
   * 作品名称或封面已持久化更新
   */
  updated: [work: WorkDetail];

  /**
   * 已确认并永久删除该作品
   */
  removed: [];
}

const emits = defineEmits<Emits>();

const workbenchStore = useWorkbenchStore();
const player = useAudioPlayer();
const { loadCover, cancelCover } = useCoverImage();

const menuId = useId();
const menu = useTemplateRef<HTMLElement>('menu');
const fileInput = useTemplateRef<HTMLInputElement>('fileInput');

const isRenaming = ref(false);
const isSaving = ref(false);
const isUpdatingCover = ref(false);
const isDeleting = ref(false);
const title = ref('');
const renameError = ref('');

const isBusy = computed<boolean>(() => isSaving.value || isUpdatingCover.value || isDeleting.value);
const hasCustomCover = computed<boolean>(() => Boolean(props.drama.hasCustomCover || props.drama.coverUrl));

const hideMenu = (): void => {
  menu.value?.hidePopover?.();
};

const handleOpenRename = (): void => {
  hideMenu();
  title.value = props.drama.title;
  renameError.value = '';
  isRenaming.value = true;
};

const handleSaveTitle = async (event?: Event): Promise<void> => {
  if (isSaving.value) return;
  if (event instanceof KeyboardEvent && (event.isComposing || event.keyCode === 229)) return;
  const nextTitle = title.value.trim();
  if (!nextTitle) return;

  if (nextTitle === props.drama.title) {
    isRenaming.value = false;
    return;
  }

  const targetId = props.drama.id;
  isSaving.value = true;
  renameError.value = '';
  try {
    const updated = await workbenchStore.updateWork({ id: targetId, title: nextTitle });
    isRenaming.value = false;
    emits('updated', updated);
  } catch (error) {
    renameError.value = extractWorkErrorMessage(error, '重命名失败，请重试。');
  } finally {
    isSaving.value = false;
  }
};

const handleChooseCover = (): void => {
  hideMenu();
  fileInput.value?.click();
};

const handleRestoreDefaultCover = async (): Promise<void> => {
  hideMenu();
  if (isUpdatingCover.value) return;
  cancelCover();
  const targetId = props.drama.id;
  isUpdatingCover.value = true;
  try {
    const updated = await workbenchStore.updateWork({ id: targetId, cover: null });
    emits('updated', updated);
  } catch (error) {
    toast.error(extractWorkErrorMessage(error, '恢复默认封面失败，请重试。'));
  } finally {
    isUpdatingCover.value = false;
  }
};

const handleReadCover = async (): Promise<void> => {
  const input = fileInput.value;
  const file = input?.files?.[0];
  if (!input || !file || isUpdatingCover.value) return;
  input.value = '';

  const targetId = props.drama.id;
  const blobUrl = await loadCover(file);
  if (!blobUrl) return;

  isUpdatingCover.value = true;
  try {
    const bytes = await encodeSquareCoverPng(blobUrl);
    if (props.drama.id !== targetId) return;
    const updated = await workbenchStore.updateWork({ id: targetId, cover: bytes });
    emits('updated', updated);
  } catch (error) {
    toast.error(extractWorkErrorMessage(error, '保存封面失败，请检查图片与工作目录后重试。'));
  } finally {
    URL.revokeObjectURL(blobUrl);
    isUpdatingCover.value = false;
  }
};

const handleRemove = async (): Promise<void> => {
  hideMenu();
  if (isDeleting.value) return;

  const targetId = props.drama.id;
  const targetTitle = props.drama.title;
  const episodeCount = props.drama.episodeCount ?? props.drama.episodes.length;
  const episodeIds = props.drama.episodes.map((ep) => ep.id);
  const scope = episodeCount > 0 ? `原稿、故事档案、角色及 ${episodeCount} 集的剧本和录音` : '原稿、故事档案和角色';

  const confirmed = await confirmDialog({
    type: 'danger',
    title: '删除有声剧',
    message: `确定删除《${targetTitle}》吗？本剧的${scope}将永久删除，无法恢复。音色库、素材库和已导出的文件不受影响。`,
    confirmText: '确认删除',
  });
  if (!confirmed) return;

  isDeleting.value = true;
  try {
    await workbenchStore.deleteWork(targetId);
    if (episodeIds.some((epId) => player.isTrackActive(`drama-preview-${epId}`))) {
      player.closePlayer();
    }
    emits('removed');
    toast.success(`已删除《${targetTitle}》`);
  } catch (error) {
    toast.error(extractWorkErrorMessage(error, '删除失败，原作品数据未变动，请重试。'));
  } finally {
    isDeleting.value = false;
  }
};
</script>

<style lang="scss" src="./index.scss" scoped></style>
