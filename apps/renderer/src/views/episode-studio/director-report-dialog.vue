<template>
  <base-dialog
    :model-value="true"
    :title="title"
    :width="760"
    align-center
    @update:model-value="!$event && emit('close')"
  >
    <section class="director-report">
      <p class="director-report__hint">仅在本地整理，含剧本与请求文本。分享前请核对内容。</p>
      <pre v-if="report" class="director-report__text" tabindex="0">{{ report }}</pre>
      <p v-else role="status">{{ error || '正在读取导演稿与录制记录…' }}</p>
    </section>
    <template #footer>
      <base-button @click="emit('close')">关闭</base-button>
      <base-button variant="primary" :disabled="!report" @click="handleDownload">
        <base-icon icon="Download" :size="14" />导出 Markdown
      </base-button>
    </template>
  </base-dialog>
</template>

<script setup lang="ts">
import type { DirectorReportInput } from '@foleystage/shared';
import { extractWorkErrorMessage, getEpisodesService } from '@/services';

interface Props {
  input: DirectorReportInput;
}

interface Emits {
  close: [];
}

const props = defineProps<Props>();
const emit = defineEmits<Emits>();
const title = computed(() =>
  props.input.mixRev
    ? '导演报告 · 混音 v' + props.input.mixRev
    : props.input.segmentId
      ? '本段导演报告'
      : '整集导演报告'
);
const report = ref('');
const error = ref('');

onMounted(async () => {
  try {
    report.value = await getEpisodesService().readDirectorReport(props.input);
  } catch (e) {
    error.value = extractWorkErrorMessage(e, '读取导演报告失败，请重新打开。');
  }
});

let downloadUrl: string | undefined;
onBeforeUnmount(() => {
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
});

const handleDownload = (): void => {
  const link = document.createElement('a');
  downloadUrl ??= URL.createObjectURL(new Blob([report.value], { type: 'text/markdown;charset=utf-8' }));
  link.href = downloadUrl;
  link.download = 'director.md';
  link.click();
};
</script>

<style lang="scss" scoped>
.director-report {
  &__hint {
    color: var(--text-secondary);
    margin-bottom: 12px;
  }

  &__text {
    max-height: 60vh;
    overflow: auto;
    padding: 16px;
    border-radius: var(--radius-md);
    background: var(--bg-editor);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font: inherit;
    line-height: 1.75;
    user-select: text;
  }
}
</style>
