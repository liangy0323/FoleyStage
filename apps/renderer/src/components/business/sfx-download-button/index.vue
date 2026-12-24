<template>
  <base-button
    class="sfx-download"
    :variant="props.iconOnly ? 'icon' : 'secondary'"
    :size="props.size ?? 'sm'"
    :loading="downloading"
    :disabled="props.disabled"
    title="下载 WAV"
    :aria-label="props.name ? '下载音效「' + props.name + '」' : '下载音效'"
    @click="handleDownload"
  >
    <base-icon v-if="!downloading" icon="Download" :size="15" aria-hidden="true" />
    <template v-if="!props.iconOnly">下载</template>
  </base-button>
</template>

<script setup lang="ts">
import { toast } from '@/composables';
import { desktopBridge } from '@/services/modules/desktop';
import { speechError } from '@/services/modules/desktop-voice';

interface Props {
  /** 对应已生成的音效任务 */
  jobId: string;
  /** 仅用于建议文件名 */
  name?: string;
  /** 在素材行内只显示图标 */
  iconOnly?: boolean;
  /** 与相邻的试听按钮保持一致 */
  size?: 'xs' | 'sm';
  /** 在生成或入库期间禁用 */
  disabled?: boolean;
}
const props = defineProps<Props>();
const downloading = ref(false);
const handleDownload = async (): Promise<void> => {
  if (downloading.value || props.disabled) return;
  downloading.value = true;
  try {
    const saved = await desktopBridge().speech.downloadSfx({ jobId: props.jobId, name: props.name });
    if (saved) toast.success('音效已下载');
  } catch (error) {
    toast.error(speechError(error, '音效下载失败，请重试。'));
  } finally {
    downloading.value = false;
  }
};
</script>
