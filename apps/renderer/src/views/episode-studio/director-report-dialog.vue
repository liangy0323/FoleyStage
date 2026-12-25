<template>
  <base-dialog
    :model-value="true"
    :title="title"
    :width="760"
    align-center
    @update:model-value="!$event && emit('close')"
  >
    <section class="director-report">
      <div v-if="!input.segmentId" class="director-report__range">
        <base-segmented v-model="scope" :options="scopeOptions" aria-label="报告范围" />
        <template v-if="scope === 'range'">
          <label>第 <input v-model.number="first" aria-label="起始段" type="number" min="1" /></label>
          <label>至 <input v-model.number="last" aria-label="结束段" type="number" min="1" /> 段</label>
          <base-button
            v-if="!singleSegment || turn === ''"
            size="sm"
            :disabled="!validRange || loading"
            @click="handlePreview"
            >预览选段</base-button
          >
        </template>
      </div>
      <div v-if="singleSegment" class="director-report__range">
        <label
          >旁白转折在本集第
          <input v-model.number="turn" aria-label="转折句号" type="number" min="1" placeholder="选填" /> 句</label
        >
        <base-button
          v-if="input.segmentId || turn !== ''"
          size="sm"
          :disabled="loading || !validTurn"
          @click="handlePreview"
        >
          {{ turn ? '对比演法' : '查看原报告' }}
        </base-button>
        <span>仅比较提示词，不生成配音</span>
      </div>
      <p class="director-report__hint">下方为导出预览，包含剧本文本与录制提示词。分享前请核对范围和内容。</p>
      <pre v-if="report" class="director-report__text" tabindex="0">{{ report }}</pre>
      <p v-else role="status">
        {{
          error ||
          (loading
            ? '正在读取导演稿与录制记录…'
            : singleSegment
              ? '填写转折句序号后对比演法，留空可查看原报告。'
              : '请填写起止段号，点击「预览选段」。')
        }}
      </p>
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
const scope = ref<'all' | 'range'>('all');
const scopeOptions = [
  { label: '整集', value: 'all' },
  { label: '选段', value: 'range' },
] as const;
const first = ref<number | string>(1);
const last = ref<number | string>(1);
const validRange = computed(
  () =>
    Number.isSafeInteger(first.value) &&
    Number.isSafeInteger(last.value) &&
    Number(first.value) > 0 &&
    Number(last.value) >= Number(first.value)
);
const turn = ref<number | string>('');
const singleSegment = computed(() =>
  Boolean(props.input.segmentId || (scope.value === 'range' && validRange.value && first.value === last.value))
);
const validTurn = computed(() => turn.value === '' || (Number.isSafeInteger(turn.value) && Number(turn.value) > 0));
const report = ref('');
const error = ref('');
const loading = ref(false);
let revision = 0;
let downloadUrl: string | undefined;

const invalidate = () => {
  revision++;
  loading.value = false;
  report.value = '';
  error.value = '';
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  downloadUrl = undefined;
};

const handlePreview = async () => {
  invalidate();
  const current = revision;
  const input: DirectorReportInput = { ...props.input };
  if (scope.value === 'range') {
    if (!validRange.value) return;
    input.range = [Number(first.value), Number(last.value)];
  }
  if (singleSegment.value && turn.value !== '') {
    if (!validTurn.value) return;
    input.narrationTurn = Number(turn.value);
  }
  loading.value = true;
  try {
    const text = await getEpisodesService().readDirectorReport(input);
    if (revision === current) report.value = text;
  } catch (e) {
    if (revision === current) error.value = extractWorkErrorMessage(e, '读取导演报告失败，请重新打开。');
  } finally {
    if (revision === current) loading.value = false;
  }
};

watch(turn, invalidate, { flush: 'sync' });
watch(
  [first, last],
  () => {
    turn.value = '';
    invalidate();
  },
  { flush: 'sync' }
);
watch(
  scope,
  (value) => {
    turn.value = '';
    if (value === 'all') void handlePreview();
    else invalidate();
  },
  { flush: 'sync' }
);
onMounted(handlePreview);
onBeforeUnmount(invalidate);

const handleDownload = (): void => {
  if (!report.value) return;
  const link = document.createElement('a');
  downloadUrl ??= URL.createObjectURL(new Blob([report.value], { type: 'text/markdown;charset=utf-8' }));
  link.href = downloadUrl;
  link.download = scope.value === 'range' ? `director-${first.value}-${last.value}.md` : 'director.md';
  link.click();
};
</script>

<style lang="scss" scoped>
.director-report {
  &__range {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    margin-bottom: 12px;

    input {
      width: 66px;
      padding: 6px;
      background: var(--bg-field);
      color: var(--text-primary);
      border: 1px solid var(--border-default);
      border-radius: var(--radius-sm);
    }
  }

  &__hint {
    color: var(--text-secondary);
    margin-bottom: 12px;
  }

  &__text {
    max-height: 50vh;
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
