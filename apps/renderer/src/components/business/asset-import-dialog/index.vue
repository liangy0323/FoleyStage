<template>
  <base-dialog
    v-model="isOpen"
    :title="dialogTitle"
    :width="560"
    align-center
    destroy-on-close
    :show-close="!saving"
    :close-on-click-modal="!saving"
    :close-on-press-escape="!saving"
    @closed="handleReset"
  >
    <div class="asset-import">
      <div v-if="!props.lockKind" class="asset-import__mode">
        <base-segmented v-model="kind" :options="kindOptions" size="sm" />
        <span class="asset-import__path">
          归档目录：<code>{{ kind === 'sfx' ? '工作根目录\\imports\\sfx\\' : '工作根目录\\imports\\bgm\\' }}</code>
        </span>
      </div>

      <div
        class="asset-dropzone"
        :class="{ 'asset-dropzone--over': isDragging, 'asset-dropzone--filled': Boolean(pickedFileName) }"
        @dragover.prevent="isDragging = true"
        @dragleave.prevent="isDragging = false"
        @drop.prevent="handleDrop"
      >
        <input
          ref="fileInputRef"
          type="file"
          hidden
          accept=".ogg,.wav,.mp3,.m4a,.flac,.aac,.opus,audio/*"
          @change="handleFileChange"
        />
        <div class="asset-dropzone__icon">
          <base-icon :icon="pickedFileName ? 'CheckCircle2' : 'Upload'" :size="20" aria-hidden="true" />
        </div>
        <div class="asset-dropzone__text">
          <strong>{{ pickedFileName || '拖入或选择本地音频文件（OGG / WAV / MP3 / M4A / FLAC）' }}</strong>
          <span v-if="pickedFileName" class="u-tabular">
            {{ pickedFormat }} · {{ pickedSizeLabel }} · 时长约 {{ formatDur(pickedDurationSec) }}
          </span>
          <span v-else>单个文件不超过 128 MB，保存到本机，不改动原文件</span>
        </div>
        <div class="asset-dropzone__ops">
          <base-button
            v-if="pickedAudioUrl && pickedDurationSec > 0"
            variant="ghost"
            size="sm"
            :aria-label="isPreviewPlaying ? '暂停试听已选音频' : '试听已选音频'"
            @click="handleTogglePreview"
          >
            <base-icon :icon="isPreviewPlaying ? 'Pause' : 'Play'" :size="14" aria-hidden="true" />
            <span>{{ isPreviewPlaying ? '暂停' : '试听' }}</span>
          </base-button>
          <base-button variant="secondary" size="sm" :disabled="saving" @click="fileInputRef?.click()">
            {{ pickedFileName ? '重新选择' : '选择文件' }}
          </base-button>
        </div>
      </div>

      <div class="asset-field">
        <label class="asset-field__label" for="asset-import-name">
          {{ kind === 'sfx' ? '音效名称' : '配乐名称' }} <span class="asset-field__req">*</span>
        </label>
        <base-input
          id="asset-import-name"
          v-model="assetName"
          clearable
          :disabled="saving"
          :placeholder="kind === 'sfx' ? '例如：瓷碗 · 落地摔碎' : '例如：雨巷残灯（钢琴循环）'"
        />
      </div>

      <template v-if="kind === 'sfx'">
        <div class="asset-import__grid">
          <div class="asset-field">
            <label class="asset-field__label">音效分类</label>
            <base-select
              v-model="sfxCategory"
              :disabled="saving"
              :options="sfxCategoryOptions"
              :dropdown-min-width="140"
              aria-label="音效分类"
            />
          </div>

          <div class="asset-field">
            <label class="asset-field__label">播放模式</label>
            <div class="asset-field__switch-row">
              <base-switch v-model="isLoop" :disabled="saving" aria-label="设为循环音效" />
              <span>{{ isLoop ? '循环铺底（自动无缝循环）' : '单次触发（动作/拟音落点）' }}</span>
            </div>
          </div>
        </div>

        <div class="asset-field">
          <label class="asset-field__label" for="asset-import-kw">匹配关键词（逗号或空格分隔）</label>
          <base-input
            id="asset-import-kw"
            v-model="keywordsText"
            clearable
            :disabled="saving"
            placeholder="例如：瓷碗摔碎, 摔碗, 碎裂"
          />
        </div>
      </template>

      <template v-else>
        <div class="asset-import__grid">
          <div class="asset-field">
            <label class="asset-field__label">情绪分类</label>
            <base-select
              v-model="bgmMood"
              :disabled="saving"
              :options="bgmMoodOptions"
              :dropdown-min-width="140"
              aria-label="情绪分类"
            />
          </div>

          <div class="asset-field">
            <label class="asset-field__label">循环铺底</label>
            <div class="asset-field__switch-row">
              <base-switch v-model="isLoop" :disabled="saving" aria-label="允许循环铺底" />
              <span>{{ isLoop ? '适合段落循环铺底' : '单次播放' }}</span>
            </div>
          </div>
        </div>

        <div class="asset-field">
          <label class="asset-field__label" for="asset-import-scene">适用场景说明</label>
          <base-input
            id="asset-import-scene"
            v-model="sceneHint"
            clearable
            :disabled="saving"
            placeholder="例如：深夜对峙、线索浮现或破案试探段落"
          />
        </div>
      </template>
    </div>

    <template #footer="{ close }">
      <div class="asset-import__foot">
        <span class="asset-import__hint">
          {{ pickedFileName ? '导入后直接排入素材列表顶部' : '请选择或拖入音频文件' }}
        </span>
        <div class="asset-import__actions">
          <base-button variant="ghost" :disabled="saving" @click="close">取消</base-button>
          <base-button
            variant="secondary"
            :disabled="!canSubmit"
            :loading="saving && continueAfterSave"
            @click="handleSubmit(true)"
          >
            保存并继续导入
          </base-button>
          <base-button
            variant="primary"
            :disabled="!canSubmit"
            :loading="saving && !continueAfterSave"
            @click="handleSubmit(false)"
          >
            <base-icon v-if="!saving" icon="Check" :size="14" aria-hidden="true" />
            <span>确认导入</span>
          </base-button>
        </div>
      </div>
    </template>
  </base-dialog>
</template>

<script setup lang="ts">
import { speechError } from '@/services/modules/desktop-voice';
import { toast, useAudioPlayer } from '@/composables';
import { BGM_MOODS, SFX_CATEGORIES } from '@/services';
import { useAssetLibraryStore } from '@/stores';
import type {
  AssetLibraryTab,
  BgmAssetItem,
  BgmMood,
  SegmentedOption,
  SelectOption,
  SfxAssetItem,
  SfxCategory,
} from '@/types';

const isOpen = defineModel<boolean>({ default: false });

/**
 * 父组件传入的导入类型和预填参数
 */
interface Props {
  /**
   * 初始导入类型
   */
  initialKind?: AssetLibraryTab;

  /**
   * 是否锁定类型不允许切换
   */
  lockKind?: boolean;

  /**
   * 预填素材名称
   */
  prefillName?: string;

  /**
   * 预填检索关键词
   */
  prefillKeyword?: string;
}

const props = withDefaults(defineProps<Props>(), {
  initialKind: 'sfx',
  lockKind: false,
  prefillName: '',
  prefillKeyword: '',
});

/**
 * 导入成功后的向上事件通知
 */
interface Emits {
  /**
   * 成功导入一条音效
   */
  'imported-sfx': [item: SfxAssetItem];

  /**
   * 成功导入一首背景音乐
   */
  'imported-bgm': [item: BgmAssetItem];
}

const emits = defineEmits<Emits>();

const assetStore = useAssetLibraryStore();
const player = useAudioPlayer();
const previewTrackId = 'asset-import-preview';

const fileInputRef = useTemplateRef<HTMLInputElement>('fileInputRef');
const kind = ref<AssetLibraryTab>(props.initialKind);
const isDragging = ref(false);
const assetName = ref('');
const sfxCategory = ref<SfxCategory>('日常');
const bgmMood = ref<BgmMood>('悬疑');
const keywordsText = ref('');
const sceneHint = ref('');
const isLoop = ref(false);

const pickedFile = shallowRef<File | undefined>(undefined);
const saving = ref(false);
const continueAfterSave = ref(false);
const pickedFileName = computed<string>(() => pickedFile.value?.name ?? '');
const pickedFormat = ref('');
const pickedSizeLabel = ref('');
const pickedDurationSec = ref(0);
const pickedAudioUrl = ref<string | undefined>(undefined);

const kindOptions: readonly SegmentedOption<AssetLibraryTab>[] = [
  { value: 'sfx', label: '导入音效' },
  { value: 'bgm', label: '导入背景音乐' },
];

const sfxCategoryOptions: readonly SelectOption[] = SFX_CATEGORIES.map((category) => ({
  value: category,
  label: category,
}));
const bgmMoodOptions: readonly SelectOption[] = BGM_MOODS.map((mood) => ({ value: mood, label: mood }));

const dialogTitle = computed<string>(() => (kind.value === 'sfx' ? '外部导入音效' : '外部导入背景音乐'));
const isPreviewPlaying = computed<boolean>(() => player.isTrackPlaying(previewTrackId));
const canSubmit = computed<boolean>(
  () => Boolean(assetName.value.trim()) && pickedDurationSec.value > 0 && !saving.value
);

const formatSize = (bytes: number): string =>
  bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(2)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

const formatDur = (sec: number): string => {
  if (!sec || sec <= 0) return '读取中…';
  if (sec >= 60) {
    const seconds = Math.round(sec);
    const mins = Math.floor(seconds / 60);
    const rem = seconds % 60;
    return `${mins}:${String(rem).padStart(2, '0')}`;
  }
  return `${sec.toFixed(1)}s`;
};

const guessCategoryFromName = (name: string): SfxCategory => {
  if (/雨|雷|风|雪|晴/.test(name)) return '天气';
  if (/火|街|海|溪|夜|市集|车流|森林/.test(name)) return '环境';
  if (/鸟|猫|狗|马|鹰|狼/.test(name)) return '动物';
  if (/步|跑|走|鞋|阶/.test(name)) return '脚步';
  if (/门|窗|锁|闩/.test(name)) return '门窗';
  if (/刀|剑|拳|打|箭|枪/.test(name)) return '打斗';
  if (/心跳|呼吸|叹|笑|哭/.test(name)) return '人物';
  if (/转场|重音|掠过|冲击/.test(name)) return '转场';
  if (/车|汽|火车|鸣笛|警笛/.test(name)) return '交通';
  if (/衣|布|袖|领/.test(name)) return '衣料';
  return '日常';
};

const clearPickedFile = (revokeUrl = true): void => {
  if (player.isTrackActive(previewTrackId)) {
    player.closePlayer();
  }
  if (revokeUrl && pickedAudioUrl.value?.startsWith('blob:')) {
    URL.revokeObjectURL(pickedAudioUrl.value);
  }
  pickedAudioUrl.value = undefined;
  pickedFile.value = undefined;
  pickedFormat.value = '';
  pickedSizeLabel.value = '';
  pickedDurationSec.value = 0;
  isDragging.value = false;
};

let autoName = '';
const acceptAudioFile = (file: File): void => {
  if (saving.value) return;
  if (file.size > 128 * 1024 * 1024) {
    toast.warning('请选择不超过 128 MB 的音频文件');
    return;
  }
  if (file.size <= 0) {
    toast.warning('所选音频文件为空，请重新选择');
    return;
  }
  if (!/\.(ogg|wav|mp3|m4a|flac|aac|opus)$/i.test(file.name)) {
    toast.warning('请选择常见音频文件（OGG / WAV / MP3 / M4A / FLAC）');
    return;
  }

  clearPickedFile(true);
  const objectUrl = URL.createObjectURL(file);
  pickedAudioUrl.value = objectUrl;
  pickedFile.value = file;
  pickedSizeLabel.value = formatSize(file.size);
  const ext = file.name.split('.').pop()?.toUpperCase() || 'AUDIO';
  pickedFormat.value = `${ext} 本地`;
  pickedDurationSec.value = 0;

  const baseName = file.name.replace(/\.[^.]+$/, '').trim();
  if ((!assetName.value.trim() || assetName.value === autoName) && baseName) {
    autoName = baseName;
    assetName.value = baseName;
  }
  if (kind.value === 'sfx' && !props.prefillKeyword) {
    sfxCategory.value = guessCategoryFromName(assetName.value || baseName);
  }

  if (typeof Audio !== 'undefined') {
    const probe = new Audio(objectUrl);
    const invalid = (): void => {
      if (pickedAudioUrl.value !== objectUrl) return;
      clearPickedFile(true);
      toast.warning('无法读取或播放这段音频，请重新选择有效音频文件');
    };
    probe.addEventListener('error', invalid, { once: true });
    probe.addEventListener(
      'loadedmetadata',
      () => {
        if (pickedAudioUrl.value !== objectUrl) return;
        if (Number.isFinite(probe.duration) && probe.duration > 0) {
          pickedDurationSec.value = Math.max(0.1, Number(probe.duration.toFixed(1)));
        } else {
          invalid();
        }
      },
      { once: true }
    );
  }
};

const handleTogglePreview = (): void => {
  if (!pickedAudioUrl.value || pickedDurationSec.value <= 0) return;
  player.playTrack({
    id: previewTrackId,
    title: assetName.value.trim() || pickedFileName.value,
    subtitle: `${pickedFormat.value} · ${pickedSizeLabel.value}`,
    badge: '导入试听',
    duration: pickedDurationSec.value,
    audioUrl: pickedAudioUrl.value,
    inline: true,
  });
};

const handleFileChange = (event: Event): void => {
  const input = event.currentTarget as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (file) acceptAudioFile(file);
};

const handleDrop = (event: DragEvent): void => {
  isDragging.value = false;
  const file = event.dataTransfer?.files?.[0];
  if (file) acceptAudioFile(file);
};

const resetFormForNextImport = (): void => {
  assetName.value = '';
  keywordsText.value = '';
  sceneHint.value = '';
  isLoop.value = kind.value === 'bgm';
  sfxCategory.value = '日常';
  bgmMood.value = '悬疑';
};

const handleSubmit = async (keepOpen: boolean): Promise<void> => {
  const file = pickedFile.value;
  if (saving.value || !file || !pickedDurationSec.value) return;
  const name = assetName.value.trim();
  if (!name) {
    toast.warning('请填写素材名称');
    return;
  }

  if (player.isTrackActive(previewTrackId)) {
    player.closePlayer();
  }

  saving.value = true;
  continueAfterSave.value = keepOpen;
  try {
    const parsedKeywords = keywordsText.value
      .split(/[,，、\s]+/)
      .map((kw) => kw.trim())
      .filter(Boolean);

    if (kind.value === 'sfx') {
      const created = await assetStore.importSfxAsset(
        {
          name,
          category: sfxCategory.value,
          keywords: parsedKeywords,
          loop: isLoop.value,
          durationSec: pickedDurationSec.value,
          fileName: pickedFileName.value || `${sfxCategory.value}_${name}.ogg`,
          format: pickedFormat.value || '本地音频',
          sizeLabel: pickedSizeLabel.value || '本地导入',
          audioUrl: pickedAudioUrl.value,
        },
        file
      );
      clearPickedFile(created.audioUrl !== pickedAudioUrl.value);
      toast.success(`已导入音效「${created.name}」`);
      emits('imported-sfx', created);
    } else {
      const created = await assetStore.importBgmAsset(
        {
          name,
          mood: bgmMood.value,
          sceneHint: sceneHint.value,
          keywords: parsedKeywords,
          loop: isLoop.value,
          durationSec: pickedDurationSec.value,
          fileName: pickedFileName.value || `${bgmMood.value}_${name}.m4a`,
          format: pickedFormat.value || '本地音频',
          sizeLabel: pickedSizeLabel.value || '本地导入',
          audioUrl: pickedAudioUrl.value,
        },
        file
      );
      clearPickedFile(created.audioUrl !== pickedAudioUrl.value);
      toast.success(`已导入配乐「${created.name}」`);
      emits('imported-bgm', created);
    }

    if (keepOpen) {
      resetFormForNextImport();
    } else {
      isOpen.value = false;
    }
  } catch (error) {
    toast.error(speechError(error, '素材导入失败，请检查文件后重试'));
  } finally {
    saving.value = false;
    continueAfterSave.value = false;
  }
};

const handleReset = (): void => {
  clearPickedFile(true);
};

watch(isOpen, (nowOpen) => {
  if (!nowOpen) return;
  kind.value = props.initialKind;
  autoName = '';
  assetName.value = props.prefillName;
  keywordsText.value = props.prefillKeyword;
  sceneHint.value = '';
  isLoop.value = props.initialKind === 'bgm';
  sfxCategory.value = props.prefillName ? guessCategoryFromName(props.prefillName) : '日常';
  bgmMood.value = '悬疑';
});

onBeforeUnmount(handleReset);
</script>

<style lang="scss" src="./index.scss" scoped></style>
