<template>
  <section
    v-if="mode === 'prepare' && status === 'running'"
    class="studio-progress prepare"
    aria-label="本集剧本准备进度"
  >
    <div class="prepare__body">
      <div class="prepare__orb" aria-hidden="true">
        <base-crystal-loading :canvas-size="240" />
      </div>
      <h2>正在准备本集剧本</h2>
      <p class="prepare__meta">
        <span :title="title">{{ title }}</span>
        <span>{{ note }}</span>
      </p>

      <ol class="prepare__steps" aria-label="制作步骤">
        <li
          v-for="(item, i) in stages"
          :key="item.name"
          :class="{ current: step === i, done: step > i }"
          :aria-current="step === i ? 'step' : undefined"
        >
          <span><base-icon :icon="step > i ? 'Check' : item.icon" :size="18" /></span>
          {{ item.name }}
        </li>
      </ol>

      <div class="prepare__panel">
        <div class="prepare__status">
          <div class="prepare__wave" aria-hidden="true">
            <i v-for="n in 5" :key="n" />
          </div>

          <strong aria-live="polite">{{ message || stages[step]?.action }}</strong>
          <span class="prepare__time u-tabular"
            ><base-icon icon="Clock" :size="13" /><task-time :pulse="updatedAt"
          /></span>
        </div>
        <div class="prepare__detail" :key="detail">
          <span v-if="line && step === 0" class="prepare__speaker">{{ line.speaker || '待确认' }}</span>
          <span :title="detail">{{ detail }}</span>
        </div>
        <div v-if="total" class="prepare__foot">
          <div
            class="prepare__track"
            role="progressbar"
            aria-label="剧本分段进度"
            :aria-valuenow="done"
            :aria-valuemin="0"
            :aria-valuemax="total"
          >
            <i v-for="n in Math.min(total, 60)" :key="n" :class="{ filled: n <= filled, running: n === filled + 1 }" />
          </div>
          <span class="u-tabular"
            >已验收 <b>{{ done }}</b> / {{ total }} 段</span
          >
        </div>
      </div>

      <div class="prepare__actions">
        <base-button class="prepare__stop" variant="secondary" @click="emits('stop')">
          <span aria-hidden="true" />停止准备
        </base-button>
      </div>
    </div>
  </section>
  <section v-else class="studio-progress" aria-label="单集制作进度">
    <div class="studio-progress__body">
      <div class="studio-progress__ball" aria-hidden="true">
        <base-crystal-loading :canvas-size="260" />
      </div>
      <h2 aria-live="polite">{{ heading }}</h2>
      <p :title="props.title">{{ props.title }}</p>
      <div v-if="recording" class="studio-progress__segment">
        <strong>{{ range }} · {{ recording.characters.join('、') }}</strong>
        <div class="studio-progress__excerpt" :title="recording.excerpt">{{ recording.excerpt }}</div>
        <div class="studio-progress__phase u-tabular">
          {{ message
          }}<template v-if="recording.stage === 'downloading' && recording.downloadedBytes">
            · 已下载 {{ (recording.downloadedBytes / 1024).toFixed(1) }} KB</template
          >
          · 本段已用 {{ segmentSeconds }} 秒
        </div>
        <small v-if="recording.stage === 'waiting' && segmentSeconds >= 15">千问尚未返回结果，请勿重复提交</small>
      </div>
      <div v-else-if="mode !== 'prepare'" class="studio-progress__phase">{{ message }}</div>
      <ol>
        <li
          v-for="(label, i) in stepLabels"
          :key="label"
          :class="{
            'is-active': props.status === 'running' && props.stepIndex === i,
            'is-done': props.stepIndex > i || props.status === 'succeeded',
          }"
          :aria-current="props.status === 'running' && props.stepIndex === i ? 'step' : undefined"
        >
          <base-icon v-if="i < props.stepIndex || props.status === 'succeeded'" icon="Check" :size="16" />
          <base-loading
            v-else-if="props.status === 'running' && i === props.stepIndex"
            :size="16"
            color="currentColor"
          />
          <span v-else class="studio-progress__pending" />
          {{ label }}
          <small
            v-if="props.mode === 'record_and_mix' && i === 1 && props.totalSegments > 0 && props.stepIndex >= 1"
            class="u-tabular"
          >
            已保存 {{ props.doneSegments }} / {{ props.totalSegments }} 段
          </small>
        </li>
      </ol>

      <progress
        v-if="props.mode === 'record_and_mix' && props.totalSegments > 0 && props.stepIndex >= 1"
        class="studio-progress__meter"
        aria-label="人声合成进度"
        :max="props.totalSegments"
        :value="props.doneSegments"
      />

      <div
        v-if="props.mode === 'prepare' && props.status !== 'running' && props.status !== 'succeeded'"
        class="studio-progress__notice"
        role="alert"
      >
        <p>{{ props.message || '本集准备尚未完成，已保留原稿，可随时重试。' }}</p>
        <div class="studio-progress__actions">
          <base-button v-if="props.reason === 'CONFIG'" variant="primary" size="sm" @click="emits('open-settings')">
            前往配置模型
          </base-button>
          <base-button :variant="props.reason === 'CONFIG' ? 'secondary' : 'primary'" size="sm" @click="emits('retry')">
            <base-icon icon="RefreshCw" :size="14" aria-hidden="true" />
            {{ props.completedChunks > 0 ? '继续准备' : '重新准备' }}
          </base-button>
          <base-button variant="ghost" size="sm" @click="emits('back')">返回作品空间</base-button>
        </div>
      </div>

      <div v-if="props.mode !== 'prepare' && props.status === 'running'" class="studio-progress__actions">
        <base-button variant="secondary" size="sm" :disabled="props.stopping" @click="emits('stop')">
          {{ props.stopping ? '正在停止后续制作…' : '停止后续制作' }}
        </base-button>
      </div>

      <footer>
        <span v-if="mode !== 'prepare' && startedAtMs" class="u-tabular"
          >总用时 {{ secondsSince(startedAtMs) }} 秒</span
        >
        <span class="u-tabular">{{ props.note }}</span>
        <span v-if="props.mode === 'prepare' && props.totalChunks && props.totalChunks > 1" class="u-tabular">
          已验收 {{ props.completedChunks }} / {{ props.totalChunks }} 段
        </span>
      </footer>
    </div>
  </section>
</template>

<script setup lang="ts">
import type { ProductionJobSnapshot } from '@foleystage/shared';
import TaskTime from '@/components/business/task-time.vue';
const stages = [
  { name: '剧本规划', icon: 'FileText', action: '规划本集表演剧本', detail: '' },
  { name: '台词归属', icon: 'Users', action: '核对旁白与台词归属', detail: '逐句核对说话人，标出归属不清的对白' },
  { name: '角色音色', icon: 'Mic', action: '检查出场角色的音色', detail: '对照配音阵容，检查旁白和角色是否已选声' },
  { name: '演播指导', icon: 'AudioLines', action: '整理演播指导', detail: '梳理情绪变化、停顿和角色之间的接话' },
  { name: '音效配乐', icon: 'Music', action: '整理音效与配乐', detail: '核对音效落点和配乐的起止位置' },
] as const;

const step = computed(() => props.stepIndex);
const done = computed(() => props.completedChunks);
const total = computed(() => props.totalChunks ?? 0);
const filled = computed(() => Math.floor((done.value * Math.min(total.value, 60)) / (total.value || 1)));
const line = computed(() => props.draft);
const detail = computed(
  () => line.value?.excerpt || stages[step.value]?.detail || '按原稿顺序编排，核对通过后逐段保存'
);
const PREPARE_STEP_LABELS = [
  '规划本集表演剧本',
  '核对旁白与台词归属',
  '检查出场角色的音色',
  '整理情绪、停顿与接话',
  '整理音效与配乐',
] as const;

const PRODUCE_STEP_LABELS = ['核对配音条件与参考音频', '合成并下载新录片段', '本地合成整集多轨母带'] as const;

const REMIX_STEP_LABELS = ['核对可复用录音与声音素材', '本地合成整集多轨母带'] as const;

interface Props {
  startedAtMs?: number;
  recording?: ProductionJobSnapshot['recording'];
  generatingEffects?: boolean;
  draft?: { speaker: string; excerpt: string; count: number };
  updatedAt?: number;
  mode?: 'prepare' | 'record_and_mix' | 'remix_only';
  title: string;
  note: string;
  stepIndex: number;
  status: 'running' | 'paused' | 'succeeded' | 'failed' | 'cancelled';
  completedChunks?: number;
  totalChunks?: number | null;
  doneSegments?: number;
  totalSegments?: number;
  stopping?: boolean;
  reason?: string | null;
  message?: string;
}

const props = withDefaults(defineProps<Props>(), {
  mode: 'prepare',
  completedChunks: 0,
  totalChunks: null,
  doneSegments: 0,
  totalSegments: 0,
  stopping: false,
  reason: null,
  message: '',
});

interface Emits {
  stop: [];
  retry: [];
  back: [];
  'open-settings': [];
}

const emits = defineEmits<Emits>();

const stepLabels = computed<readonly string[]>(() => {
  if (props.mode === 'record_and_mix') return PRODUCE_STEP_LABELS;
  if (props.mode === 'remix_only') return REMIX_STEP_LABELS;
  return PREPARE_STEP_LABELS;
});

const now = ref(Date.now());
let timer: number | undefined;
onMounted(() => {
  if (props.mode !== 'prepare')
    timer = window.setInterval(() => {
      now.value = Date.now();
    }, 1000);
});
onBeforeUnmount(() => window.clearInterval(timer));

const secondsSince = (start: number): number => Math.max(0, Math.floor((now.value - start) / 1000));
const segmentSeconds = computed(() => (props.recording ? secondsSince(props.recording.startedAtMs) : 0));
const range = computed(() => {
  const segment = props.recording;
  if (!segment) return '';
  return segment.firstPosition === segment.lastPosition
    ? '第 ' + segment.firstPosition + ' 句'
    : '第 ' + segment.firstPosition + '–' + segment.lastPosition + ' 句';
});

const heading = computed<string>(() => {
  if (props.generatingEffects) return '正在准备独立音效';
  if (props.recording) return '正在录制第 ' + props.recording.segmentNumber + ' 段';
  if (props.mode === 'record_and_mix') {
    if (props.stepIndex === 0) return '正在检查配音条件';
    if (props.stepIndex === 1) return '正在生成配音';
    return '正在完成本地混音';
  }
  if (props.mode === 'remix_only') {
    return props.stepIndex === 0 ? '正在核对可复用录音' : '正在更新本地混音';
  }
  if (props.status === 'running') return '正在准备本集剧本';
  if (props.reason === 'CONFIG') return '尚未配置聊天模型';
  if (props.reason === 'INCOMPLETE_COVERAGE') return '本集准备未完整覆盖原稿';
  if (props.status === 'cancelled' || props.reason === 'STOP') return '已停止本集准备';
  return '本集准备已暂停';
});
</script>

<style lang="scss" src="./studio-progress.scss" scoped></style>

<style lang="scss" scoped src="./prepare-progress.scss"></style>
