<template>
  <base-dialog
    :model-value="true"
    title="千问生成音效"
    :width="540"
    align-center
    :show-close="!saving"
    :close-on-click-modal="!saving"
    :close-on-press-escape="!saving"
    @update:model-value="handleClose"
  >
    <div class="qwen-sfx">
      <small v-if="props.context" class="qwen-sfx__context" :title="props.context">
        当前台词 · {{ props.context }}
      </small>
      <div class="qwen-sfx__row">
        <label>
          音效名称
          <base-input v-model="name" placeholder="例如 木门轻敲两下" :disabled="saving" />
        </label>
        <label>
          分类
          <base-select v-model="category" :disabled="saving" :options="categories" aria-label="音效分类" />
        </label>
      </div>
      <label>
        声音描述
        <textarea
          v-model="prompt"
          aria-label="声音描述"
          maxlength="500"
          :disabled="saving"
          placeholder="写明声音来源、动作、次数、远近和空间感。仅生成音效，不含人声和配乐。"
        />
      </label>
      <div class="qwen-sfx__examples">
        <base-button
          v-for="item in examples"
          :key="item.kind"
          size="xs"
          :disabled="saving"
          @click="handleExample(item)"
        >
          {{ item.name }}
        </base-button>
      </div>
      <div class="qwen-sfx__row">
        <label>
          目标时长
          <base-segmented v-model="seconds" :options="durations" size="sm" :disabled="saving" aria-label="目标时长" />
        </label>
        <label>
          播放模式
          <base-segmented v-model="mode" size="sm" :options="modes" :disabled="saving" aria-label="播放模式" />
        </label>
      </div>
      <small>离线演示 · 仅生成本地合成样音供试听与保存，不会调用百炼服务或产生费用。</small>
      <div v-if="candidate" class="qwen-sfx__preview">
        <base-icon icon="AudioWaveform" :size="18" aria-hidden="true" />
        <strong class="u-tabular">
          {{ name }} · {{ playing ? `${player.currentTime.value.toFixed(1)} / ` : '' }}{{ candidate.durationSec }} 秒
        </strong>
        <base-button size="sm" :disabled="saving" @click="handleListen">
          {{ playing ? '暂停' : '试听样音' }}
        </base-button>
      </div>
    </div>

    <template #footer>
      <base-button class="qwen-sfx__generate" :disabled="!valid || saving" @click="handleGenerate">
        <base-icon icon="Sparkles" :size="14" aria-hidden="true" />{{ candidate ? '重新生成' : '生成试听' }}
      </base-button>
      <base-button :disabled="saving" @click="handleClose">取消</base-button>
      <base-button variant="primary" :loading="saving" :disabled="!candidate || !valid" @click="handleSave">
        {{ props.context ? '入库并选用' : '保存到素材库' }}
      </base-button>
    </template>
  </base-dialog>
</template>

<script setup lang="ts">
import { toast, useAudioPlayer } from '@/composables';
import { makeSfxPreview } from '@/engine/sfx-preview';
import { inferSfxPreviewKind, SFX_CATEGORIES } from '@/services';
import { useAssetLibraryStore } from '@/stores';
import type { SfxAssetItem, SfxCandidatePreview, SfxCategory } from '@/types';

/**
 * 父组件传入的预填参数（保留后续导演台场景复用接口）
 */
interface Props {
  /**
   * 预填的声音名称或要求
   */
  prefill?: string;

  /**
   * 仅本地展示的调用上下文说明，独立音效不携带台词上传
   */
  context?: string;
}

/**
 * 弹窗关闭与入库完成事件
 */
interface Emits {
  /**
   * 请求关闭弹窗
   */
  close: [];

  /**
   * 候选音效确认保存到素材库后派发
   */
  saved: [item: SfxAssetItem];
}

const props = defineProps<Props>();
const emits = defineEmits<Emits>();

const assetStore = useAssetLibraryStore();
const player = useAudioPlayer();

const examples = [
  {
    kind: 'door' as const,
    name: '木门轻敲两下',
    category: '门窗' as SfxCategory,
    seconds: 2,
    prompt: '近处的旧木门被轻敲两下，间隔半秒，第二下略重。只保留短促的木头共鸣，无人声和配乐。',
  },
  {
    kind: 'rain' as const,
    name: '窗外细雨',
    category: '天气' as SfxCategory,
    seconds: 8,
    prompt: '室内听见窗外绵密的细雨，远近层次轻微起伏。不要雷声、人声或音乐。',
  },
  {
    kind: 'steps' as const,
    name: '走廊脚步',
    category: '脚步' as SfxCategory,
    seconds: 4,
    prompt: '空走廊中缓慢的脚步，鞋底接触硬地面，左右脚轻重交替。无人声和音乐。',
  },
] as const;

const categories = SFX_CATEGORIES.map((value) => ({ label: value, value }));
const durations = [2, 4, 8].map((value) => ({ label: `${value} 秒`, value }));
const modes = ['单次', '循环'].map((value) => ({ label: value, value }));

const name = ref(props.prefill ?? '');
const category = ref<SfxCategory>('日常');
const prompt = ref(props.prefill ? `${props.prefill}。只保留动作和自然余响，无人声和配乐。` : '');
const seconds = ref(4);
const mode = ref('单次');
const saving = ref(false);
const candidate = shallowRef<SfxCandidatePreview | undefined>(undefined);

const valid = computed<boolean>(() => Boolean(name.value.trim()) && Boolean(prompt.value.trim()));
const playing = computed<boolean>(() => Boolean(candidate.value && player.isTrackPlaying(candidate.value.id)));

const handleExample = (item: (typeof examples)[number]): void => {
  name.value = item.name;
  prompt.value = item.prompt;
  category.value = item.category;
  seconds.value = item.seconds;
  mode.value = item.kind === 'rain' ? '循环' : '单次';
};

const initial = examples.find((item) => item.name === props.prefill);
if (initial) handleExample(initial);

onMounted(() => player.closePlayer());

const resetCandidate = (): void => {
  if (!candidate.value) return;
  if (player.isTrackActive(candidate.value.id)) {
    player.closePlayer();
  }
  if (candidate.value.url.startsWith('blob:')) {
    URL.revokeObjectURL(candidate.value.url);
  }
  candidate.value = undefined;
};

const handleGenerate = (): void => {
  if (!valid.value || saving.value) return;
  resetCandidate();
  const matchedExample = examples.find((item) => item.prompt === prompt.value.trim());
  const kind = matchedExample?.kind ?? inferSfxPreviewKind(`${name.value} ${category.value} ${prompt.value}`);
  const file = makeSfxPreview(kind, seconds.value, `${name.value}|${prompt.value}`, `${name.value.trim()}.wav`);
  const id =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `qwen-sfx-${Date.now()}`;
  const url =
    typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
      ? URL.createObjectURL(file)
      : `mock-qwen-sfx://${id}.wav`;

  candidate.value = {
    id,
    file,
    url,
    durationSec: seconds.value,
  };
};

const handleListen = (): void => {
  const item = candidate.value;
  if (!item) return;
  player.playTrack({
    inline: true,
    id: item.id,
    title: name.value.trim() || '演示音效',
    duration: item.durationSec,
    audioUrl: item.url,
    badge: '千问音效 · 离线演示',
  });
};

const handleClose = (): void => {
  if (!saving.value) emits('close');
};

const handleSave = async (): Promise<void> => {
  if (!candidate.value || !valid.value || saving.value) return;
  saving.value = true;
  const { file, durationSec } = candidate.value;
  const savedUrl =
    typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
      ? URL.createObjectURL(file)
      : `mock-qwen-sfx://saved-${Date.now()}.wav`;

  try {
    const item = await assetStore.importSfxAsset(
      {
        name: name.value.trim(),
        prompt: prompt.value.trim(),
        category: category.value,
        durationSec,
        keywords: [category.value],
        loop: mode.value === '循环',
        audioUrl: savedUrl,
        fileName: `${name.value.trim()}.wav`,
        format: 'WAV 本地演示',
        sizeLabel: `${Math.max(1, Math.ceil(file.size / 1024))} KB`,
      },
      file
    );
    emits('saved', item);
    emits('close');
    toast.success('演示音效已保存到素材库');
  } catch {
    if (savedUrl.startsWith('blob:')) URL.revokeObjectURL(savedUrl);
    toast.error('音效保存失败，请重试');
  } finally {
    saving.value = false;
  }
};

// 修改声音描述或目标时长立即作废旧候选样音，需重新生成后才可保存。
watch([prompt, seconds], resetCandidate);
onBeforeUnmount(resetCandidate);
</script>

<style lang="scss" src="./index.scss" scoped></style>
