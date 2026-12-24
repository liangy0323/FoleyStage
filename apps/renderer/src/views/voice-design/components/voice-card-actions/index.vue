<template>
  <div class="voice-actions">
    <base-button variant="icon" size="sm" :aria-label="`「${props.voice.label}」更多操作`" :popovertarget="menuId">
      <base-icon class="voice-actions__more" icon="Ellipsis" :size="18" aria-hidden="true" />
    </base-button>

    <div :id="menuId" ref="menu" class="voice-actions__menu" popover="auto">
      <button type="button" @click="handleEdit">
        <base-icon icon="Pencil" :size="14" aria-hidden="true" />{{
          canEdit && props.voice.source !== 'preset' ? '编辑资料' : '查看详情'
        }}
      </button>
      <button v-if="remoteId" type="button" @click="handleCopyVoiceId">
        <base-icon icon="Copy" :size="14" aria-hidden="true" />复制 Voice ID
      </button>
      <template v-if="canEdit && props.voice.source !== 'preset'">
        <button type="button" @click="handleChooseCover">
          <base-icon icon="Upload" :size="14" aria-hidden="true" />更换头像
        </button>
        <button v-if="meta?.coverUrl" type="button" @click="handleSetCover(undefined)">
          <base-icon icon="RotateCcw" :size="14" aria-hidden="true" />恢复默认头像
        </button>
      </template>
      <template v-if="props.voice.source === 'design' || (canEdit && props.voice.source === 'clone')">
        <button type="button" @click="handleAction('batch')">
          <base-icon icon="ListChecks" :size="14" aria-hidden="true" />批量操作
        </button>
        <button type="button" class="voice-actions__delete" @click="handleAction('remove')">
          <base-icon icon="Trash2" :size="14" aria-hidden="true" />删除音色
        </button>
      </template>
    </div>

    <input
      ref="fileInput"
      type="file"
      hidden
      accept="image/jpeg,image/png,image/webp"
      aria-label="选择音色头像"
      @change="handleReadCover"
    />
  </div>
</template>

<script setup lang="ts">
import { toast, useCoverImage } from '@/composables';
import { getVoiceLibraryService } from '@/services';
import { useVoiceLibraryStore } from '@/stores';
import type { VoiceActorOption } from '@/types';

/**
 * 父组件传入的音色操作参数
 */
interface Props {
  /**
   * 本次菜单所属的音色
   */
  voice: VoiceActorOption;
}

const props = defineProps<Props>();
const canEdit = !getVoiceLibraryService().readOnlyProfiles;

/**
 * 向上转发需要父页弹框或流程处理的动作
 */
interface Emits {
  /**
   * 打开音色详情与编辑弹窗
   */
  edit: [voice: VoiceActorOption];

  /**
   * 进入批量操作模式
   */
  batch: [];

  /**
   * 触发单条删除确认
   */
  remove: [voice: VoiceActorOption];
}

const emits = defineEmits<Emits>();

const voiceStore = useVoiceLibraryStore();
const meta = computed(() => props.voice.cloneMeta ?? props.voice.designMeta);
const remoteId = computed(() => meta.value?.remoteVoiceId ?? props.voice.remoteVoiceId);
const { loadCover, cancelCover } = useCoverImage();

const menuId = useId();
const menu = useTemplateRef<HTMLElement>('menu');
const fileInput = useTemplateRef<HTMLInputElement>('fileInput');

const handleEdit = (): void => {
  menu.value?.hidePopover();
  emits('edit', props.voice);
};

const handleCopyVoiceId = async (): Promise<void> => {
  menu.value?.hidePopover();
  if (!remoteId.value) return;
  try {
    await navigator.clipboard.writeText(remoteId.value);
    toast.success(`已复制 Voice ID：${remoteId.value}`);
  } catch {
    toast.info(`Voice ID：${remoteId.value}`);
  }
};

const handleChooseCover = (): void => {
  menu.value?.hidePopover();
  fileInput.value?.click();
};

const handleSetCover = async (coverUrl?: string): Promise<void> => {
  menu.value?.hidePopover();
  cancelCover();
  let retained = false;
  try {
    const saved = await voiceStore.updateVoiceProfile(props.voice.id, { coverUrl });
    if (!saved) return;
    retained = (saved.designMeta ?? saved.cloneMeta)?.coverUrl === coverUrl;
    toast.success(coverUrl ? '已更新音色头像' : '已恢复默认头像');
  } catch {
    toast.error('头像保存失败，请检查图片和工作目录。');
  } finally {
    if (coverUrl && !retained) URL.revokeObjectURL(coverUrl);
  }
};

const handleReadCover = async (): Promise<void> => {
  const input = fileInput.value;
  const file = input?.files?.[0];
  if (!input || !file) return;
  input.value = '';
  const targetId = props.voice.id;
  const url = await loadCover(file);
  if (!url) return;
  if (voiceStore.getVoiceById(targetId) && props.voice.id === targetId) {
    await handleSetCover(url);
  } else {
    URL.revokeObjectURL(url);
  }
};

const handleAction = (action: 'batch' | 'remove'): void => {
  menu.value?.hidePopover();
  if (action === 'batch') {
    emits('batch');
  } else {
    emits('remove', props.voice);
  }
};
</script>

<style lang="scss" src="./index.scss" scoped></style>
