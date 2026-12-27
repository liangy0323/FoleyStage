<template>
  <section class="studio-progress" :aria-label="heading">
    <div class="studio-progress__body">
      <div ref="orb" class="studio-progress__orb" aria-hidden="true">
        <base-crystal-loading v-if="running && !queued" :canvas-size="240" />
        <span v-else class="studio-progress__mark">
          <base-icon
            :icon="queued ? 'Clock' : status === 'succeeded' ? 'Check' : status === 'failed' ? 'CircleAlert' : 'Pause'"
            :size="36"
          />
        </span>
      </div>
      <h2 aria-live="polite">{{ heading }}</h2>
      <p class="studio-progress__title" :title="title">{{ title }}</p>
      <div class="studio-progress__card">
        <header class="studio-progress__head">
          <base-icon icon="AudioLines" :size="18" />
          <strong>{{ phase }}</strong>
          <span class="studio-progress__count u-tabular">{{ countLabel }}</span>
          <span class="studio-progress__clock u-tabular"> <base-icon icon="Clock" :size="13" />{{ elapsed }} </span>
        </header>
        <div
          class="studio-progress__track"
          role="progressbar"
          :aria-label="phase"
          aria-valuemin="0"
          :aria-valuemax="100"
          :aria-valuenow="progressPercent ?? undefined"
        >
          <span :style="{ width: (progressPercent ?? 0) + '%' }" />
        </div>
        <div class="studio-progress__window">
          <ol
            class="studio-progress__list"
            :style="{ transform: 'translateY(calc(-1 * var(--row-height) * ' + offset + '))' }"
          >
            <li
              v-for="(item, i) in rows"
              :key="i"
              class="studio-progress__row"
              :class="{ 'studio-progress__row--current': i === current, 'studio-progress__row--done': i < current }"
              :aria-current="i === current ? 'step' : undefined"
              :aria-hidden="i < offset || i >= offset + 5"
            >
              <base-icon v-if="i < current" icon="Check" :size="14" />
              <span v-else class="studio-progress__dot" />
              <span class="studio-progress__label" :title="item.label">{{ item.label }}</span>
              <span :key="item.detail" class="studio-progress__detail" :title="item.detail">
                <span v-if="i === current && recording" class="studio-progress__excerpt">{{ recording.excerpt }}</span>
                <template v-else-if="i === current && draft && stepIndex === 0 && mode === 'prepare'">
                  <strong class="studio-progress__speaker">{{ draft.speaker || '待确认' }}</strong> {{ draft.excerpt }}
                </template>
                <template v-else>{{ item.detail }}</template>
              </span>
              <span v-if="i === current && running && !queued" class="studio-progress__wave" aria-hidden="true"
                ><i v-for="n in 5" :key="n"
              /></span>
            </li>
          </ol>
        </div>
        <footer class="studio-progress__footer">
          <span class="studio-progress__phase" :title="footer">{{ footer }}</span>
          <span v-if="recording" class="u-tabular">
            <template v-if="recording.stage === 'downloading' && recording.downloadedBytes"
              >{{ (recording.downloadedBytes / 1024).toFixed(1) }} KB ·
            </template>
            {{
              recording.firstPosition === recording.lastPosition
                ? '第 ' + recording.firstPosition + ' 句'
                : '第 ' + recording.firstPosition + '–' + recording.lastPosition + ' 句'
            }}
            · {{ recording.stage === 'waiting' ? '已等待' : '本段已用' }} {{ segmentSeconds }} 秒
          </span>
          <span v-else-if="idle >= 15" class="u-tabular">{{ idle }} 秒未更新</span>
          <span v-else-if="footer !== note" :title="note">{{ note }}</span>
        </footer>
      </div>
      <div v-if="running" class="studio-progress__actions">
        <button
          type="button"
          class="studio-progress__stop"
          :aria-label="stopLabel"
          :title="stopLabel"
          :disabled="stopping || locked"
          @click="emits('stop')"
        >
          <base-icon icon="Square" :size="13" fill="currentColor" />
        </button>
        <button v-if="job" type="button" class="studio-progress__minimize" :disabled="leaving" @click="handleMinimize">
          <base-icon icon="Minimize2" :size="16" />后台运行
        </button>
      </div>
      <p v-if="job && running" class="studio-progress__hint">右下角可查看进度，完成后会提醒你</p>
      <p v-if="stopping || locked" class="studio-progress__notice" role="status">{{ stopLabel }}</p>
      <p v-else-if="recording?.stage === 'waiting' && segmentSeconds >= 15" class="studio-progress__notice">
        配音服务尚未返回结果，请勿重复提交
      </p>
      <div v-if="!running && status !== 'succeeded'" class="studio-progress__notice" role="alert">
        <p>{{ message || '任务尚未完成，已保留进度。' }}</p>
        <div class="studio-progress__actions">
          <base-button
            v-if="reason === 'CONFIG' && mode === 'prepare'"
            variant="primary"
            size="sm"
            @click="emits('open-settings')"
            >前往配置模型</base-button
          >
          <base-button :variant="reason === 'CONFIG' ? 'secondary' : 'primary'" size="sm" @click="emits('retry')">
            <base-icon icon="Play" :size="14" />{{ retryLabel }}
          </base-button>
          <base-button v-if="job && reason !== 'RECEIPT'" size="sm" @click="tasks.cancel(job)">取消任务</base-button>
          <base-button variant="ghost" size="sm" @click="emits('back')">返回作品空间</base-button>
        </div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import type { ProductionJobSnapshot, StudioTaskSnapshot } from '@foleystage/shared';
import { taskClock, useStudioTasksStore } from '@/stores/modules/studio-tasks';

interface Props {
  job?: StudioTaskSnapshot;
  mode: 'prepare' | 'record_and_mix' | 'remix_only' | 'export';
  title: string;
  note: string;
  stepIndex: number;
  status: 'running' | 'paused' | 'succeeded' | 'failed' | 'cancelled';
  startedAtMs?: number;
  recording?: ProductionJobSnapshot['recording'];
  generatingEffects?: boolean;
  effects?: ProductionJobSnapshot['effects'];
  doneEffects?: number;
  draft?: { speaker: string; excerpt: string; count: number };
  completedChunks?: number;
  totalChunks?: number | null;
  doneSegments?: number;
  totalSegments?: number;
  stopping?: boolean;
  locked?: boolean;
  reason?: string | null;
  message?: string;
  updatedAt?: number;
  exportSteps?: string[];
  exportTotal?: number;
}
const props = withDefaults(defineProps<Props>(), {
  completedChunks: 0,
  doneSegments: 0,
  totalSegments: 0,
  doneEffects: 0,
  effects: () => [],
  exportSteps: () => [],
  exportTotal: 0,
});
interface Emits {
  stop: [];
  retry: [];
  back: [];
  'open-settings': [];
}
const emits = defineEmits<Emits>();
const tasks = useStudioTasksStore();
const orb = useTemplateRef<HTMLElement>('orb');
const queued = computed(() => props.job?.status === 'queued');
const leaving = ref(false);
const handleMinimize = async () => {
  const node = orb.value;
  const id = props.job?.id;
  if (!node || !id || leaving.value) return;
  leaving.value = true;
  try {
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches && node.animate) {
      const rect = node.getBoundingClientRect();
      const x = innerWidth - 48 - rect.x - rect.width / 2;
      const y = innerHeight - 48 - rect.y - rect.height / 2;
      await node
        .animate(
          [{ transform: 'scale(1)' }, { transform: 'translate(' + x + 'px,' + y + 'px) scale(.24)', opacity: 0.4 }],
          { duration: 400, easing: 'cubic-bezier(.5,0,.35,1)' }
        )
        .finished.catch(() => undefined);
    }
    if (orb.value === node && tasks.foreground === id && props.job?.id === id && running.value) emits('back');
  } finally {
    leaving.value = false;
  }
};
const running = computed(() => props.status === 'running');
const now = ref(Date.now());
const start = now.value;
const timer = window.setInterval(() => {
  if (running.value) now.value = Date.now();
}, 1000);
onBeforeUnmount(() => window.clearInterval(timer));
const secondsSince = (at: number) => Math.max(0, Math.floor((now.value - at) / 1000));
const elapsed = computed(() => {
  if (props.job) return taskClock(props.job, now.value);
  const seconds = secondsSince(props.startedAtMs ?? start);
  return [Math.floor(seconds / 60), seconds % 60].map((n) => String(n).padStart(2, '0')).join(':');
});
const idle = computed(() =>
  running.value && props.mode === 'prepare' && props.updatedAt ? secondsSince(props.updatedAt) : 0
);
const footer = computed(() => {
  if (queued.value) return '等待同类任务完成';
  if (!running.value || (props.mode === 'prepare' && !props.draft && props.stepIndex === 0)) return props.note;
  return props.message || props.note;
});
const segmentSeconds = computed(() => (props.recording ? secondsSince(props.recording.startedAtMs) : 0));
const stopLabel = computed(() => {
  if (queued.value) return '取消排队';
  if (props.locked) return '正在写入文件，请稍候';
  if (props.mode === 'export') return props.stopping ? '正在取消导出…' : '取消导出';
  if (props.mode === 'prepare') return props.stopping ? '正在停止准备…' : '停止准备';
  return props.stopping ? '正在停止后续制作…' : '停止后续制作';
});
const retryLabel = computed(() => {
  if (props.mode === 'prepare') return props.completedChunks > 0 || props.status === 'paused' ? '继续准备' : '重新准备';
  if (props.status === 'failed') return '检查本集';
  return props.mode === 'export' ? '继续导出' : '继续制作';
});
const prepareSteps = [
  { label: '剧本规划', detail: '按原稿顺序编排，核对通过后逐段保存' },
  { label: '台词归属', detail: '核对旁白与角色对白' },
  { label: '角色音色', detail: '检查出场角色的配音' },
  { label: '演播指导', detail: '整理情绪、停顿与接话' },
  { label: '音效配乐', detail: '核对声音落点与起止位置' },
];
const mixing = computed(() => (props.mode === 'remix_only' ? props.stepIndex === 1 : props.stepIndex === 2));
const phase = computed(() => {
  if (props.mode === 'prepare') return prepareSteps[props.stepIndex]?.label ?? '剧本准备';
  if (props.mode === 'export') return '成片导出';
  if (props.generatingEffects) return '独立音效';
  if (mixing.value) return '本地混音';
  return props.stepIndex === 0 ? '配音检查' : '人声合成';
});

const progress = computed(() => {
  if (props.mode === 'prepare') return [props.completedChunks, props.totalChunks ?? 0, '已验收', '段'] as const;
  if (props.mode === 'export')
    return [Math.max(0, props.exportSteps.length - 1), props.exportTotal, '已完成', '项'] as const;
  if (props.generatingEffects) return [props.doneEffects, props.effects.length, '已挂接', '项'] as const;
  return [props.doneSegments, props.totalSegments, '已保存', '段'] as const;
});
const total = computed(() => progress.value[1]);
const done = computed(() => progress.value[0]);
const progressPercent = computed(() =>
  props.job ? props.job.percent : total.value ? (done.value * 100) / total.value : null
);
const countLabel = computed(() =>
  total.value ? progress.value[2] + ' ' + done.value + ' / ' + total.value + ' ' + progress.value[3] : ''
);
const current = computed(() => {
  if (props.mode === 'prepare')
    return props.stepIndex === 0
      ? Math.min(props.completedChunks, Math.max(0, (props.totalChunks ?? 1) - 1))
      : Math.max(1, props.totalChunks ?? 1) + props.stepIndex - 1;
  if (props.mode === 'export') return done.value;
  if (props.generatingEffects) return props.doneEffects;
  return (
    props.effects.length + (mixing.value ? props.totalSegments + 1 : props.stepIndex === 0 ? 0 : 1 + props.doneSegments)
  );
});
const rows = computed(() => {
  if (props.mode === 'prepare') {
    const chunks = Array.from({ length: Math.max(1, props.totalChunks ?? 1) }, (_, i) => ({
      label: props.totalChunks ? '第 ' + (i + 1) + ' 段' : '剧本规划',
      detail:
        i < props.completedChunks
          ? '已核对并保存'
          : i === current.value
            ? !running.value && props.reason === 'INVALID_OUTPUT'
              ? '回复未通过核对，等待重新准备'
              : props.draft?.excerpt || props.message || prepareSteps[0].detail
            : '等待规划',
    }));
    return [...chunks, ...prepareSteps.slice(1)];
  }
  if (props.mode === 'export')
    return Array.from({ length: Math.max(1, props.exportTotal) }, (_, i) => ({
      label: '步骤 ' + (i + 1),
      detail: props.exportSteps[i] || (queued.value ? '等待同类任务完成' : '等待导出'),
    }));
  const effects = props.effects.map((item, i) => ({ label: '音效 ' + (i + 1), detail: item.label }));
  const segments = Array.from({ length: props.totalSegments }, (_, i) => {
    const rec = props.recording;
    if (i === props.doneSegments && rec) {
      return { label: rec.characters.join('、'), detail: rec.excerpt };
    }
    return { label: '新录 ' + (i + 1), detail: i < props.doneSegments ? '录音已保存' : '等待录制' };
  });
  return [
    ...effects,
    { label: '配音检查', detail: props.mode === 'remix_only' ? '核对可复用录音与素材' : '核对配音条件与参考音频' },
    ...segments,
    { label: '本地混音', detail: '合成整集多轨母带' },
  ];
});
const offset = computed(() => Math.max(0, Math.min(current.value - 3, rows.value.length - 5)));
const heading = computed<string>(() => {
  if (queued.value) return '等待前一个同类任务完成';
  if (props.mode !== 'prepare' && props.status === 'paused') return '任务已暂停';
  if (props.mode !== 'prepare' && props.status === 'failed') return '任务需要处理';
  if (props.mode === 'export') return '正在导出成片';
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
