<template>
  <base-dialog
    :model-value="true"
    :title="(props.cue ? '调整' : '添加') + (isBgm ? '配乐' : '音效')"
    :width="540"
    align-center
    :show-close="!props.busy"
    :close-on-click-modal="!props.busy"
    :close-on-press-escape="!props.busy"
    @update:model-value="!props.busy && emits('close')"
  >
    <div class="mix-panel">
      <div class="mix-panel__context">第 {{ startIdx + 1 }} 句 · {{ props.lines[startIdx]?.body }}</div>
      <small v-if="props.cue && !props.cue.assetId && !libraryItemId" class="mix-panel__pending">
        待匹配 · {{ props.cue.label }}（{{isBgm?'请选择已有配乐或外部导入':'可用千问生成、外部导入或选择已有素材'}}）
      </small>

      <div class="mix-panel__row">
        <base-select
          v-model="libraryItemId"
          :options="options"
          :disabled="props.busy"
          aria-label="选择素材"
          placeholder="从素材库选择"
        />
        <base-button :disabled="!selectedItem || props.busy" @click="handleListen">
          <base-icon :icon="isPlaying ? 'Pause' : 'Play'" :size="14" aria-hidden="true" />
          {{ isPlaying ? '暂停' : '试听' }}
        </base-button>
      </div>

      <div class="mix-panel__row">
        <base-button v-if="!isBgm" variant="primary" :disabled="props.busy" @click="generating = true">
          <base-icon icon="Sparkles" :size="14" aria-hidden="true" />千问生成音效
        </base-button>
        <base-button :disabled="props.busy" @click="importing = true">
          <base-icon icon="Upload" :size="14" aria-hidden="true" />外部导入
        </base-button>
      </div>

      <div class="mix-panel__row">
        <label>
          {{ isBgm ? '从第几句' : '落在哪一句' }}
          <base-select v-model="startIdx" :options="positions" :disabled="props.busy" aria-label="起始台词" />
        </label>
        <label v-if="isBgm">
          到第几句
          <base-select v-model="endIdx" :options="endPositions" :disabled="props.busy" aria-label="结束台词" />
        </label>
      </div>

      <div class="mix-panel__row">
        <label>
          {{ isBgm ? '进入' : '播放时机' }}
          <base-segmented v-model="timing" size="sm" :options="timingOptions" :disabled="props.busy" aria-label="播放时机" />
        </label>
        <label v-if="isBgm">
          退出
          <base-segmented v-model="exitMode" size="sm" :options="exitOptions" :disabled="props.busy" aria-label="退出方式" />
        </label>
      </div>

      <label>
        {{ isBgm ? '配乐强度' : '音效强度' }}
        <base-segmented v-model="level" size="sm" :options="levelOptions" :disabled="props.busy" aria-label="声音强度" />
      </label>

      <small v-if="overlapWarning" class="mix-panel__warn">{{ overlapWarning }}</small>

      <small>
        {{ isBgm ? '跨段连续播放，对白时自动压低背景音乐。' : '独立于人声轨，可随时更换素材或调整位置。' }}
        修改仅影响混音，无需重录人声。
      </small>
    </div>

    <template #footer>
      <base-button
        v-if="props.cue"
        variant="ghost"
        class="mix-panel__remove"
        :disabled="props.busy"
        @click="emits('remove')"
      >
        移除本{{ isBgm ? '段配乐' : '处音效' }}
      </base-button>
      <base-button :disabled="props.busy" @click="emits('close')">取消</base-button>
      <base-button variant="primary" :loading="props.busy" :disabled="!canSave" @click="handleSave">应用</base-button>
    </template>
  </base-dialog>

  <qwen-sfx-dialog
    v-if="generating"
    :prefill="props.cue?.label"
    :context="props.lines[startIdx]?.body"
    @close="generating = false"
    @saved="handleGeneratedSfx"
  />

  <asset-import-dialog
    v-model="importing"
    :initial-kind="props.kind"
    lock-kind
    :prefill-name="props.cue && !props.cue.assetId ? props.cue.label : ''"
    @imported-bgm="handleImportedAsset"
    @imported-sfx="handleImportedAsset"
  />
</template>

<script setup lang="ts">
import AssetImportDialog from '@/components/business/asset-import-dialog/index.vue';
import QwenSfxDialog from '@/components/business/qwen-sfx-dialog/index.vue';
import { toast, useAudioPlayer } from '@/composables';
import { useAssetLibraryStore } from '@/stores';
import type { EpisodeLine, EpisodeSoundCue } from '@foleystage/shared';
import type { BgmAssetItem, MixDialogSavePayload, SegmentedOption, SfxAssetItem } from '@/types';

interface Props {
  lines: EpisodeLine[];
  existingCues: EpisodeSoundCue[];
  kind: 'sfx' | 'bgm';
  startIndex: number;
  endIndex: number;
  cue?: EpisodeSoundCue;
  busy?: boolean;
}

interface Emits {
  close: [];
  save: [payload: MixDialogSavePayload];
  remove: [];
}

const props = withDefaults(defineProps<Props>(), {
  cue: undefined,
  busy: false,
});
const emits = defineEmits<Emits>();

const assetStore = useAssetLibraryStore();
const player = useAudioPlayer();

const isBgm = props.kind === 'bgm';
const importing = ref(false);
const generating = ref(false);

const startIdx = ref(props.startIndex);
const endIdx = ref(Math.max(props.startIndex, props.endIndex));

const items = computed<Array<SfxAssetItem | BgmAssetItem>>(() =>
  isBgm ? assetStore.bgmItems : assetStore.sfxItems
);

const options = computed(() =>
  items.value.map((item) => ({
    label: `${item.name}${item.source === 'qwen' ? ' · 千问生成' : ''}`,
    value: item.id,
  }))
);

const initialItemId = (): string => {
  if (props.cue?.libraryItemId) return props.cue.libraryItemId;
  if (props.cue?.label) {
    const exact = items.value.find((item) => item.name === props.cue?.label);
    if (exact) return exact.id;
  }
  return '';
};

const libraryItemId = ref(initialItemId());

const selectedItem = computed(() => items.value.find((item) => item.id === libraryItemId.value));
const currentTrackId = computed(() =>
  selectedItem.value ? `${isBgm ? 'asset-bgm-' : 'asset-sfx-'}${selectedItem.value.id}` : ''
);
const isPlaying = computed(() => Boolean(currentTrackId.value) && player.isTrackPlaying(currentTrackId.value));

const positions = computed(() =>
  props.lines.map((line, idx) => ({
    label: `第 ${idx + 1} 句 · ${line.body.slice(0, 14)}`,
    value: idx,
  }))
);

const endPositions = computed(() => positions.value.slice(startIdx.value));

const inferTiming = (): string => {
  if (isBgm) {
    return (props.cue?.fadeInMs ?? 600) > 0 ? '淡入' : '开始';
  }
  if (props.cue?.waitBeforeLineId) return '等音效结束再接';
  if (props.cue?.anchorKind === 'middle') return '句中';
  if (props.cue?.anchorKind === 'end') return '句尾';
  return '句前';
};

const inferExit = (): string => ((props.cue?.fadeOutMs ?? 800) > 0 ? '淡出' : '停止');

const inferLevel = (): string => {
  const db = props.cue?.gainDb ?? (isBgm ? -9 : 0);
  if (isBgm) {
    if (db <= -11) return '轻衬';
    if (db >= -7) return '突出';
    return '标准';
  }
  if (db <= -4) return '轻衬';
  if (db >= 2) return '突出';
  return '标准';
};

const timing = ref<string>(inferTiming());
const exitMode = ref<string>(inferExit());
const level = ref<string>(inferLevel());

const timingOptions = computed<SegmentedOption<string>[]>(() => {
  if (isBgm) {
    return [
      { label: '淡入', value: '淡入' },
      { label: '开始', value: '开始' },
    ];
  }
  const hasNext = startIdx.value < props.lines.length - 1;
  return [
    { label: '句前', value: '句前' },
    { label: '句中', value: '句中' },
    { label: '句尾', value: '句尾' },
    ...(hasNext ? [{ label: '等音效结束再接', value: '等音效结束再接' }] : []),
  ];
});

const exitOptions: SegmentedOption<string>[] = [
  { label: '淡出', value: '淡出' },
  { label: '停止', value: '停止' },
];

const levelOptions: SegmentedOption<string>[] = [
  { label: '轻衬', value: '轻衬' },
  { label: '标准', value: '标准' },
  { label: '突出', value: '突出' },
];

const overlapWarning = computed<string>(() => {
  if (!isBgm) return '';
  const lineIndexById = new Map(props.lines.map((line, i) => [line.id, i]));
  const clash = props.existingCues.some((existing) => {
    if (existing.kind !== 'bgm' || existing.id === props.cue?.id) return false;
    const exStart = lineIndexById.get(existing.startLineId);
    const exEnd = existing.endLineId ? lineIndexById.get(existing.endLineId) : exStart;
    return exStart !== undefined && exEnd !== undefined && !(endIdx.value < exStart || startIdx.value > exEnd);
  });
  return clash ? '所选区间与本集已有配乐重叠，请调整起止台词或先编辑原有配乐。' : '';
});

const canSave = computed<boolean>(
  () => Boolean(libraryItemId.value && selectedItem.value) && !overlapWarning.value && !props.busy
);

const handleListen = async (): Promise<void> => {
  const item = selectedItem.value;
  if (!item) return;
  const track = isBgm
    ? assetStore.toBgmPlayerTrack(item as BgmAssetItem)
    : assetStore.toSfxPlayerTrack(item as SfxAssetItem);
  if (player.isTrackActive(track.id)) {
    player.togglePlay();
    return;
  }
  try {
    if (!track.audioUrl && window.electronAPI?.library?.audio) {
      const bytes = await window.electronAPI.library.audio(item.id);
      track.audioUrl = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: 'audio/wav' }));
      track.releaseOnClose = true;
    }
    if (!track.audioUrl) {
      toast.info('该素材暂无可播音频');
      return;
    }
    player.playTrack({ ...track, inline: true });
  } catch {
    toast.error('素材试听加载失败，请重试');
  }
};

const handleGeneratedSfx = (item: SfxAssetItem): void => {
  libraryItemId.value = item.id;
  generating.value = false;
};

const handleImportedAsset = (item: SfxAssetItem | BgmAssetItem): void => {
  libraryItemId.value = item.id;
  importing.value = false;
};

const handleSave = (): void => {
  const startLine = props.lines[startIdx.value];
  if (!startLine || !libraryItemId.value) return;

  const endLine = isBgm ? props.lines[Math.max(startIdx.value, endIdx.value)] : null;
  const waitBeforeNextLine = !isBgm && timing.value === '等音效结束再接';
  const anchorKind: 'start' | 'middle' | 'end' = isBgm
    ? 'start'
    : waitBeforeNextLine || timing.value === '句尾'
      ? 'end'
      : timing.value === '句中'
        ? 'middle'
        : 'start';

  const gainDb = isBgm
    ? level.value === '轻衬'
      ? -12
      : level.value === '突出'
        ? -6
        : -9
    : level.value === '轻衬'
      ? -6
      : level.value === '突出'
        ? 3
        : 0;

  const fadeInMs = isBgm && timing.value === '淡入' ? 600 : 0;
  const fadeOutMs = isBgm && exitMode.value === '淡出' ? 800 : 0;

  emits('save', {
    libraryItemId: libraryItemId.value,
    startLineId: startLine.id,
    endLineId: endLine?.id ?? null,
    anchorKind,
    waitBeforeNextLine,
    playMode: isBgm ? 'loop' : 'once',
    gainDb,
    fadeInMs,
    fadeOutMs,
  });
};

watch(startIdx, (val) => {
  if (endIdx.value < val) endIdx.value = val;
  if (!isBgm && val >= props.lines.length - 1 && timing.value === '等音效结束再接') {
    timing.value = '句尾';
  }
});

watch(libraryItemId, () => player.closePlayer());

onMounted(() => {
  void assetStore.ensureLoaded().then(() => {
    if (!libraryItemId.value) {
      libraryItemId.value = initialItemId();
    }
  });
});

onBeforeUnmount(() => player.closePlayer());
</script>

<style scoped lang="scss">
.mix-panel {
  display: grid;
  gap: 16px;
  font-size: var(--font-size-md);

  &__context {
    background: var(--bg-field);
    padding: 12px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    border-radius: var(--radius-md);
  }

  &__pending,
  &__warn {
    color: var(--color-warning);
  }

  &__row {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;

    > :first-child,
    label {
      flex: 1;
      min-width: 0;
    }
  }

  label {
    display: grid;
    gap: 8px;
  }

  small {
    color: var(--text-secondary);
    font-size: var(--font-size-sm);
  }

  &__remove {
    margin-right: auto;
    color: var(--color-danger);
  }
}
</style>
