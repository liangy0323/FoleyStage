<template>
  <studio-progress
    v-if="exporting"
    mode="export"
    :title="workTitle + ' / 第 ' + episodeIndex + ' 集 · ' + episodeTitle"
    :note="formatLabels[format] + ' · 混音 v' + mixRev"
    :step-index="Math.max(0, steps.length - 1)"
    :export-steps="steps"
    :export-total="totalSteps"
    :locked="writing"
    :stopping="stopping"
    status="running"
    @stop="handleCancelExport"
  />
  <base-dialog
    v-else
    :model-value="true"
    title="导出成片"
    :width="560"
    align-center
    :show-close="!exporting"
    :close-on-click-modal="!exporting"
    :close-on-press-escape="!exporting"
    @update:model-value="!exporting && emits('close')"
  >
    <div class="export-dialog">
      <div class="export-dialog__summary">
        <strong>{{ props.workTitle }} · 第 {{ props.episodeIndex }} 集 {{ props.episodeTitle }}</strong>
        <p class="u-tabular">
          当前导出混音版本 {{ props.mixRev }} · 总时长
          {{ formatAudioDuration(Math.max(1, Math.round(props.durationMs / 1000))) }} · 纯本地渲染交付，不新增语音请求
        </p>
      </div>

      <label class="export-dialog__field">
        <span>输出格式</span>
        <base-segmented
          :model-value="format"
          :options="formatOptions"
          :disabled="exporting"
          aria-label="输出格式"
          @update:model-value="handleFormatChange"
        />
        <small v-if="format === 'stems'">
          导出同起点、等长三轨 WAV（01-人声含场景声、02-音效、03-配乐），采用统一增益保持比例不变。
        </small>
      </label>

      <label class="export-dialog__field">
        <span>响度标准</span>
        <base-segmented
          :model-value="loudnessValue"
          :options="loudnessOptions"
          :disabled="exporting"
          aria-label="响度标准"
          @update:model-value="handleLoudnessChange"
        />
      </label>

      <div class="export-dialog__row">
        <div>
          <strong>同时导出同名 LRC 同步字幕</strong>
          <small>按最终绝对时间和角色公开称呼生成；关闭字幕不会删除旧字幕文件。</small>
        </div>
        <base-switch v-model="withLrc" :disabled="exporting" aria-label="导出同名 LRC 字幕" />
      </div>

      <label class="export-dialog__field">
        <span>文件名称</span>
        <base-input
          v-model="baseName"
          maxlength="96"
          :disabled="exporting"
          aria-label="导出文件名称"
          placeholder="输入导出基名（同名文件将自动编号，不会覆盖旧文件）"
        />
      </label>

      <div class="export-dialog__field">
        <span>导出目录</span>
        <div class="export-dialog__dir">
          <base-input
            v-model="destinationDir"
            :disabled="exporting"
            aria-label="导出目录"
            placeholder="请选择本机可写目录"
          />
          <base-button size="sm" :disabled="exporting" @click="handlePickDir">
            <base-icon icon="FolderOpen" :size="14" aria-hidden="true" />选择目录
          </base-button>
        </div>
      </div>

      <p v-if="errorMessage" class="export-dialog__error" role="alert">{{ errorMessage }}</p>

      <div v-if="lastResult" class="export-dialog__result" role="status">
        <header>
          <strong>导出完成</strong>
          <base-button size="xs" variant="secondary" @click="handleReveal(lastResult.primaryFilePath)">
            打开所在目录
          </base-button>
        </header>
        <ul>
          <li v-for="file in lastResult.exportRecord.files" :key="file.fullPath">
            <span :title="file.fullPath">{{ file.path }}</span>
            <small class="u-tabular">{{ formatFileSize(file.bytes) }}</small>
          </li>
        </ul>
      </div>

      <div v-else-if="props.history.length" class="export-dialog__history">
        <header>历史导出记录（共 {{ props.history.length }} 次）</header>
        <ul>
          <li v-for="item in props.history.slice(0, 3)" :key="item.id">
            <span class="u-tabular">版本 {{ item.mixRev }} · {{ formatLabels[item.format] }}</span>
            <small>{{ item.files[0]?.path || '' }}</small>
          </li>
        </ul>
      </div>
    </div>

    <template #footer>
      <base-button :disabled="exporting" @click="emits('close')">{{ lastResult ? '关闭' : '取消' }}</base-button>
      <base-button
        variant="primary"
        :loading="exporting"
        :disabled="!destinationDir.trim() || !baseName.trim()"
        @click="handleExport"
      >
        {{ errorMessage ? '重试导出' : lastResult ? '再次导出' : '开始导出' }}
      </base-button>
    </template>
  </base-dialog>
</template>

<script setup lang="ts">
import StudioProgress from './studio-progress.vue';
import { toast } from '@/composables';
import { extractWorkErrorMessage, getEpisodesService } from '@/services';
import { useSettingsStore } from '@/stores';
import type {
  EpisodeExportFormat,
  EpisodeExportSummary,
  EpisodeLoudnessLufs,
  EpisodeStudioDetail,
  ExportMixResult,
} from '@foleystage/shared';
import type { SegmentedOption } from '@/types';
import { formatAudioDuration, formatFileSize } from '@/utils';

interface Props {
  workId: string;
  episodeId: string;
  workTitle: string;
  episodeIndex: number;
  episodeTitle: string;
  mixRev: number;
  durationMs: number;
  sceneAudio: boolean;
  history: EpisodeExportSummary[];
}

interface Emits {
  close: [];
  exported: [detail: EpisodeStudioDetail];
  busy: [active: boolean];
}

const props = defineProps<Props>();
const emits = defineEmits<Emits>();

const settingsStore = useSettingsStore();

const format = ref<EpisodeExportFormat>(props.sceneAudio ? 'wav' : settingsStore.snapshot.exportFormat);
const loudness = ref<EpisodeLoudnessLufs>(props.sceneAudio ? null : settingsStore.snapshot.loudnessTarget);
const withLrc = ref<boolean>(settingsStore.snapshot.withLrc);
const baseName = ref<string>(`${props.workTitle}-第${props.episodeIndex}集-${props.episodeTitle}`);
const defaultDir = (): string => {
  const root = settingsStore.snapshot.workRoot.trim();
  if (!root) return '';
  const sep = root.includes('\\') ? '\\' : '/';
  return `${root.replace(/[\\/]+$/, '')}${sep}exports`;
};
const destinationDir = ref<string>(defaultDir());
const exporting = ref(false);
const steps = ref<string[]>([]);
const stopping = ref(false);
const totalSteps = computed(() => 4 + Number(loudness.value !== null) + Number(withLrc.value));
const writing = computed(() => steps.value.length >= totalSteps.value);
let operationId = '';
const unsubscribe = window.electronAPI?.onTaskStatus((id, label) => {
  if (operationId && id === operationId) steps.value.push(label);
});
onBeforeUnmount(() => unsubscribe?.());

const handleCancelExport = async () => {
  if (writing.value || stopping.value || !operationId) return;
  const id = operationId;
  stopping.value = true;
  try {
    const accepted = await getEpisodesService().cancelExport(id);
    if (!accepted && operationId === id) stopping.value = false;
  } catch {
    if (operationId === id) {
      stopping.value = false;
      toast.error('取消请求未送达，请重试。');
    }
  }
};
const errorMessage = ref('');
const lastResult = ref<ExportMixResult | null>(null);

const formatLabels: Record<EpisodeExportFormat, string> = {
  wav: 'WAV 无损',
  mp3_320: 'MP3 320k',
  flac: 'FLAC 无损',
  stems: '分轨 WAV 包',
};

const formatOptions: readonly SegmentedOption<EpisodeExportFormat>[] = [
  { label: 'WAV', value: 'wav' },
  { label: 'MP3 320', value: 'mp3_320' },
  { label: 'FLAC', value: 'flac' },
  ...(props.sceneAudio ? [] : [{ label: '分轨包', value: 'stems' as const }]),
];

const loudnessOptions: readonly SegmentedOption<'-16' | '-14' | 'raw'>[] = [
  { label: '-16 LUFS（推荐）', value: '-16' },
  { label: '-14 LUFS（更响）', value: '-14' },
  { label: '保持原始', value: 'raw' },
];

const loudnessValue = computed<'-16' | '-14' | 'raw'>(() =>
  loudness.value === -16 ? '-16' : loudness.value === -14 ? '-14' : 'raw'
);

const handleFormatChange = (val: EpisodeExportFormat | null): void => {
  if (val) format.value = val;
};

const handleLoudnessChange = (val: '-16' | '-14' | 'raw' | null): void => {
  if (val === '-16') loudness.value = -16;
  else if (val === '-14') loudness.value = -14;
  else if (val === 'raw') loudness.value = null;
};

const handlePickDir = async (): Promise<void> => {
  const picked = await window.electronAPI?.file?.pickDirectory?.({
    title: '选择成片导出目录',
    defaultPath: destinationDir.value || undefined,
  });
  if (picked && !picked.canceled && picked.directoryPath) {
    destinationDir.value = picked.directoryPath;
    errorMessage.value = '';
  }
};

const handleReveal = async (filePath: string): Promise<void> => {
  await window.electronAPI?.file?.revealInFolder?.(filePath).catch(() => undefined);
};

const handleExport = async (): Promise<void> => {
  if (exporting.value || !destinationDir.value.trim() || !baseName.value.trim()) return;
  operationId = crypto.randomUUID();
  steps.value = [];
  stopping.value = false;
  exporting.value = true;
  emits('busy', true);
  errorMessage.value = '';
  try {
    const result = await getEpisodesService().exportMix({
      operationId,
      workId: props.workId,
      episodeId: props.episodeId,
      mixRev: props.mixRev,
      format: format.value,
      loudnessLufs: loudness.value,
      withLrc: withLrc.value,
      destinationDir: destinationDir.value.trim(),
      baseName: baseName.value.trim(),
    });
    lastResult.value = result;
    emits('exported', result.detail);
    toast.success(`已导出至 ${result.destinationDir}`);
  } catch (error) {
    errorMessage.value = extractWorkErrorMessage(error, '导出失败，请更换目录后重试。');
  } finally {
    operationId = '';
    exporting.value = false;
    emits('busy', false);
  }
};
</script>

<style scoped lang="scss">
.export-dialog {
  display: grid;
  gap: 14px;
  font-size: var(--font-size-md);

  &__summary {
    display: grid;
    gap: 4px;
    padding: 12px 14px;
    border-radius: var(--radius-md);
    background: var(--bg-field);

    strong {
      color: var(--color-primary);
    }

    p {
      font-size: var(--font-size-xs);
      color: var(--text-secondary);
    }
  }

  &__field {
    display: grid;
    gap: 6px;

    > span {
      font-size: var(--font-size-sm);
      color: var(--text-secondary);
    }

    small {
      font-size: var(--font-size-xs);
      color: var(--text-muted);
    }
  }

  &__row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 12px;
    border-radius: var(--radius-md);
    background: var(--bg-subtle);

    strong {
      display: block;
      font-size: var(--font-size-sm);
    }

    small {
      font-size: var(--font-size-xs);
      color: var(--text-secondary);
    }
  }

  &__dir {
    display: flex;
    align-items: center;
    gap: 8px;

    > :first-child {
      flex: 1;
      min-width: 0;
    }
  }

  &__error {
    color: var(--color-danger);
    font-size: var(--font-size-sm);
  }

  &__result,
  &__history {
    display: grid;
    gap: 8px;
    padding: 12px;
    border-radius: var(--radius-md);
    background: var(--bg-subtle);

    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: var(--font-size-sm);
    }

    ul {
      list-style: none;
      margin: 0;
      padding: 0;
      display: grid;
      gap: 4px;
    }

    li {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      font-size: var(--font-size-xs);
      color: var(--text-secondary);

      span {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
    }
  }

  &__result header strong {
    color: var(--color-primary);
  }
}
</style>
