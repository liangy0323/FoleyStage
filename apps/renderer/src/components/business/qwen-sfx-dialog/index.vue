<template>
  <base-dialog
    :model-value="!app.isSettingsOpen"
    title="千问生成音效"
    :width="540"
    align-center
    :show-close="!busy"
    :close-on-click-modal="!busy"
    :close-on-press-escape="!busy"
    @update:model-value="handleClose"
  >
    <div class="qwen-sfx">
      <small v-if="props.context" class="qwen-sfx__context" :title="props.context">
        当前台词 · {{ props.context }}
      </small>
      <div class="qwen-sfx__row">
        <label>
          音效名称
          <base-input v-model="name" :maxlength="128" placeholder="选填，默认取描述开头" :disabled="busy" />
        </label>
        <label>
          分类
          <base-select v-model="category" :disabled="busy" :options="categories" aria-label="音效分类" />
        </label>
      </div>
      <label>
        声音描述
        <textarea
          v-model="prompt"
          aria-label="声音描述"
          maxlength="500"
          :disabled="busy"
          placeholder="写明声音来源、动作、次数、远近和空间感。仅生成音效，不含人声和配乐。"
        />
      </label>
      <div class="qwen-sfx__examples">
        <base-button v-for="item in examples" :key="item.kind" size="xs" :disabled="busy" @click="handleExample(item)">
          {{ item.name }}
        </base-button>
      </div>
      <div class="qwen-sfx__row">
        <div class="qwen-sfx__duration">
          <span>目标时长 <small>1–120 秒</small></span>
          <div>
            <base-segmented v-model="seconds" :options="durations" size="sm" :disabled="busy" aria-label="快捷时长" />
            <label>
              <input
                v-model.number="seconds"
                type="number"
                min="1"
                max="120"
                step="1"
                aria-label="目标秒数"
                :aria-invalid="!validSeconds"
                :disabled="busy"
              />
              秒
            </label>
          </div>
        </div>
        <label>
          播放模式
          <base-segmented v-model="mode" size="sm" :options="modes" :disabled="busy" aria-label="播放模式" />
        </label>
      </div>
      <div v-if="busy"><task-time :task-id="saving?'':jobId" :fallback="saving?'正在保存音效':'正在核对生成条件'" /></div>
      <small v-else-if="settings.isQwenReady">千问 Next · 仅发送声音描述和目标时长，实际时长以生成结果为准。</small>
      <small v-else
        >请先配置百炼千问。<base-button variant="secondary" size="xs" @click="app.openSettings('speech')"
          >去配置</base-button
        ></small
      >
      <div v-if="!validSeconds" role="alert" class="qwen-sfx__error">请输入 1 到 120 之间的整数秒数。</div>
      <div v-else-if="error || issue" role="alert" class="qwen-sfx__error">
        {{ error || (issue && explainJob(issue)) }}
        <small v-if="issue?.requestId" class="qwen-sfx__receipt">百炼请求编号 {{ issue.requestId }}</small>
        <base-button v-if="retryDownload" size="xs" :disabled="!canGenerate" @click="handleGenerate(true)"
          >重新生成</base-button
        >
      </div>
      <div v-if="candidate" class="qwen-sfx__preview">
        <base-icon icon="AudioWaveform" :size="18" aria-hidden="true" />
        <strong :title="alreadySaved?.name || name.trim()">{{ alreadySaved?.name || name.trim() || '音效试听' }}</strong>
        <span class="u-tabular">
          {{ playing ? `${player.currentTime.value.toFixed(1)} / ` : '' }}{{ candidate.durationSec.toFixed(1) }} 秒
        </span>
        <base-button size="sm" :disabled="busy" @click="handleListen">
          {{ playing ? '暂停' : '试听样音' }}
        </base-button>
        <sfx-download-button :job-id="candidate.id" :name="alreadySaved?.name || candidateName" :disabled="busy" />
      </div>
    </div>

    <template #footer>
      <base-button
        class="qwen-sfx__generate"
        :disabled="!canGenerate"
        :loading="generating"
        @click="handleGenerate(false)"
      >
        <base-icon v-if="!generating" icon="Sparkles" :size="14" aria-hidden="true" />{{
          retryDownload ? '重试下载' : issue || candidate ? '重新生成' : '生成试听'
        }}
      </base-button>
      <base-button :disabled="busy" @click="handleClose">取消</base-button>
      <base-button
        variant="primary"
        :loading="saving"
        :disabled="busy || !candidate || Boolean(alreadySaved && !props.context)"
        @click="handleSave"
      >
        {{
          alreadySaved ? (props.context ? '选用已有音效' : '已在素材库') : props.context ? '入库并选用' : '保存到素材库'
        }}
      </base-button>
    </template>
  </base-dialog>
</template>

<script setup lang="ts">
import TaskTime from '@/components/business/task-time.vue';
import type { SpeechJob } from '@foleystage/shared';
import SfxDownloadButton from '@/components/business/sfx-download-button/index.vue';
import { confirmDialog, toast, useAudioPlayer } from '@/composables';
import { desktopBridge } from '@/services/modules/desktop';
import { audioUrl, explainJob, speechError } from '@/services/modules/desktop-voice';
import { SFX_CATEGORIES } from '@/services';
import { useAppStore, useSettingsStore, useAssetLibraryStore } from '@/stores';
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
const durations = [2, 4, 8, 60].map((value) => ({ label: `${value} 秒`, value }));
const modes = ['单次', '循环'].map((value) => ({ label: value, value }));

const name = ref(props.prefill ?? '');
const category = ref<SfxCategory>('日常');
const prompt = ref(props.prefill ? `${props.prefill}。只保留动作和自然余响，无人声和配乐。` : '');
const seconds = ref(4);
const validSeconds = computed(() => Number.isInteger(seconds.value) && seconds.value >= 1 && seconds.value <= 120);
const mode = ref('单次');
const saving = ref(false);
const candidate = shallowRef<SfxCandidatePreview | undefined>(undefined);

const app = useAppStore();
const settings = useSettingsStore();
const error = ref('');
const generating = ref(false);
const issue = shallowRef<SpeechJob>();
const retryDownload = computed(() => issue.value?.state === 'received');
const jobId=ref('');
const busy = computed(() => saving.value || generating.value);
const canGenerate = computed(() => validSeconds.value && !!prompt.value.trim() && settings.isQwenReady && !busy.value);
const candidateName = computed(
  () => name.value.trim() || [...(candidate.value?.input.prompt ?? '')].slice(0, 18).join('')
);
const alreadySaved = computed(() =>
  candidate.value ? assetStore.sfxItems.find((item) => item.id === candidate.value?.id) : undefined
);
let disposed = false;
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

const handleListen = (): void => {
  const item = candidate.value;
  if (!item || busy.value) return;
  player.playTrack({
    inline: true,
    id: item.id,
    title: name.value.trim() || '音效试听',
    duration: item.durationSec,
    audioUrl: item.url,
    badge: '千问生成',
  });
};

const handleGenerate = async (fresh: boolean): Promise<void> => {
  if (!canGenerate.value) return;
  // 只把描述和目标时长送入预检，台词、素材名称和分类始终留在本地。
  const input: SfxCandidatePreview['input'] = { kind: 'sfx', prompt: prompt.value.trim(), seconds: seconds.value };
  jobId.value='';
  generating.value = true;
  error.value = '';
  try {
    const api = desktopBridge().speech;
    let job: SpeechJob;
    if (retryDownload.value && issue.value && !fresh) {
      // 重试绑定原回执，切换空间或配置也不能转成新生成。
      jobId.value=issue.value.id;
      job = await api.recover(issue.value.id);
    } else {
      let retryJobId = issue.value?.id;
      let plan = await api.plan(input, retryJobId ? { retryJobId } : !!candidate.value);
      // 重新打开后命中的是旧记录，直接询问是否新生成，避免把旧失败显示成本轮失败。
      if (!retryJobId && plan.job.state === 'unknown' && !disposed) {
        issue.value = plan.job;
        retryJobId = plan.job.id;
        plan = await api.plan(input, { retryJobId });
      }
      job = plan.job;
      jobId.value=job.id;
      if (job.state === 'planned') {
        const ok =
          !disposed &&
          (await confirmDialog({
            title: retryJobId || candidate.value ? '确认重新生成音效' : '确认生成音效',
            type: retryJobId ? 'warning' : 'info',
            message: [
              '约 ' +
                input.seconds +
                ' 秒 · ' +
                [...input.prompt].slice(0, 52).join('') +
                ([...input.prompt].length > 52 ? '…' : ''),
              retryJobId ? '相同内容上次未取得音频，原请求可能已计费。继续将发起一次新的付费生成。' : plan.notice,
            ].join('\n'),
            confirmText: retryJobId ? '确认重新生成' : '确认生成',
          }));
        if (!ok || disposed) {
          await api.cancel(job.id);
          return;
        }
        job = await api.confirm({ jobId: job.id, input, approveCost: true, retryJobId });
      } else if (job.state === 'received' && !disposed) {
        issue.value = job;
        job = await api.recover(job.id);
      }
    }
    if (disposed) return;
    issue.value = job.state === 'received' || job.state === 'unknown' ? job : undefined;
    if (job.state !== 'ready' || !job.hasAudio) {
      error.value = explainJob(job);
      return;
    }
    const bytes = await api.sample({ jobId: job.id });
    if (disposed) return;
    resetCandidate();
    candidate.value = { id: job.id, input, url: audioUrl(bytes), durationSec: (job.durationMs ?? 0) / 1000 };
  } catch (err) {
    error.value = speechError(err, '请求未完成，请先核对百炼账单。');
  } finally {
    generating.value = false;
  }
};

const handleClose = (): void => {
  if (!busy.value && !app.isSettingsOpen) emits('close');
};

const handleSave = async (): Promise<void> => {
  const item = candidate.value;
  if (!item || busy.value) return;
  if (alreadySaved.value) {
    if (props.context) {
      emits('saved', alreadySaved.value);
      emits('close');
    }
    return;
  }
  saving.value = true;
  error.value = '';
  try {
    const id = await desktopBridge().speech.save({
      jobId: item.id,
      input: item.input,
      name: candidateName.value,
      effect: { category: category.value, keywords: [category.value], loop: mode.value === '循环' },
    });
    await assetStore.loadCatalog();
    const saved = assetStore.sfxItems.find((row) => row.id === id);
    if (!saved || assetStore.loadFailed) throw new Error('音效已入库，读取列表失败。请重试保存，无需重新生成。');
    if (disposed) return;
    emits('saved', saved);
    emits('close');
    toast.success('音效已保存到素材库');
  } catch (err) {
    error.value = speechError(err, '音效保存失败，请重试');
  } finally {
    saving.value = false;
  }
};

watch(
  [prompt, seconds],
  () => {
    resetCandidate();
    issue.value = undefined;
    error.value = '';
  },
  { flush: 'sync' }
);
onBeforeUnmount(() => {
  disposed = true;
  resetCandidate();
});
</script>

<style lang="scss" src="./index.scss" scoped></style>
