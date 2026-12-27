<template>
  <aside v-if="visible.length" ref="center" class="task-center" aria-label="后台任务">
    <transition name="task-pop">
      <section v-if="open" id="task-panel" class="task-center__panel" aria-label="任务列表">
        <header class="task-center__header">
          <strong>任务中心</strong>
          <span v-if="pending.length">{{ pending.length }} 项未完成</span>
          <button class="task-center__icon" aria-label="关闭任务列表" @click="handleClose">
            <base-icon icon="X" :size="16" />
          </button>
        </header>
        <div class="task-center__list">
          <article
            v-for="job in sorted"
            :key="job.id"
            class="task-center__item"
            :class="'task-center__item--' + job.status"
          >
            <div class="task-center__row">
              <base-icon :icon="icons[job.mode]" :size="15" />
              <strong>{{ jobLabels[job.mode] }}</strong>
              <span class="task-center__state">{{ status[job.status] }}</span>
              <time class="u-tabular">{{ taskClock(job, now) }}</time>
            </div>
            <button class="task-center__title" :title="job.title" @click="handleView(job)">{{ job.title }}</button>
            <template v-if="isPending(job)">
              <div
                class="task-center__track"
                role="progressbar"
                :aria-label="job.title"
                :aria-valuenow="job.percent ?? undefined"
                aria-valuemin="0"
                aria-valuemax="100"
              >
                <i :style="{ width: (job.percent ?? 0) + '%' }" />
              </div>
              <div class="task-center__row">
                <span class="task-center__detail" :title="job.step">{{ job.step }}</span>
                <span v-if="job.percent !== null" class="u-tabular">{{ job.percent }}%</span>
                <button
                  v-if="!job.locked && (job.status === 'running' || job.status === 'paused')"
                  class="task-center__icon"
                  :aria-label="job.status === 'paused' ? '继续任务' : '暂停任务'"
                  :title="job.status === 'paused' ? '继续任务' : '暂停任务'"
                  @click="job.status === 'paused' ? jobs.resume(job) : jobs.pause(job)"
                >
                  <base-icon :icon="job.status === 'paused' ? 'Play' : 'Pause'" :size="13" />
                </button>
                <button
                  v-if="job.status === 'paused' || job.status === 'queued'"
                  class="task-center__link task-center__link--muted"
                  @click="jobs.cancel(job)"
                >
                  取消
                </button>
                <button class="task-center__link" @click="handleView(job)">查看进度</button>
              </div>
            </template>
            <div v-else class="task-center__row">
              <span class="task-center__detail" :title="job.step">{{ result(job) }}</span>
              <button
                v-if="job.status === 'failed' && job.reason !== 'RECEIPT'"
                class="task-center__link task-center__link--muted"
                @click="jobs.cancel(job)"
              >
                取消
              </button>
              <button class="task-center__link" @click="handleView(job)">
                {{ nextAction(job) }}
              </button>
            </div>
          </article>
        </div>
        <footer class="task-center__footer">
          <span>清除记录不影响作品</span>
          <button v-if="completed.length" class="task-center__link task-center__link--muted" @click="handleClear">
            清除已完成
          </button>
        </footer>
      </section>
    </transition>
    <transition name="task-pop">
      <button v-if="notice && !open" class="task-center__notice" role="status" @click="handleView(notice)">
        <base-icon :icon="notice.status === 'failed' ? 'CircleAlert' : 'CheckCircle2'" :size="17" />
        <span class="task-center__message">
          <span :title="notice.title">{{ notice.title }}</span>
          <strong>{{ notice.status === 'failed' ? '需要处理' : result(notice) }}</strong>
        </span>
        <b>{{ nextAction(notice) }}</b>
      </button>
    </transition>
    <button
      ref="trigger"
      class="task-center__trigger"
      aria-label="任务中心"
      :aria-expanded="open"
      aria-controls="task-panel"
      :class="{ 'task-center__trigger--warning': attention }"
      @click="open = !open"
    >
      <svg class="task-center__ring" viewBox="0 0 48 48" aria-hidden="true">
        <circle cx="24" cy="24" r="22" pathLength="100" :stroke-dasharray="percent + ' 100'" />
      </svg>
      <base-crystal-loading :canvas-size="48" :animated="running" aria-hidden="true">
        <template #fallback><base-icon icon="ListChecks" :size="22" /></template>
      </base-crystal-loading>
      <span v-if="pending.length || attention" :key="pending.length" class="task-center__badge">{{
        pending.length || '!'
      }}</span>
      <span v-else class="task-center__badge task-center__badge--done" aria-hidden="true"
        ><base-icon icon="Check" :size="12" :stroke-width="3"
      /></span>
      <span v-if="!open" class="task-center__hint" aria-hidden="true">任务中心</span>
    </button>
  </aside>
</template>
<script setup lang="ts">
import { useStudioTasksStore, isPending, taskClock, jobLabels } from '@/stores/modules/studio-tasks';
import type { StudioTaskSnapshot } from '@foleystage/shared';

const jobs = useStudioTasksStore();
const { visible, notice } = storeToRefs(jobs);
const center = useTemplateRef<HTMLElement>('center');
const trigger = useTemplateRef<HTMLButtonElement>('trigger');
const open = ref(false);
const now = ref(Date.now());
const pending = computed(() => visible.value.filter(isPending));
const running = computed(() => pending.value.some((job) => job.status === 'running' || job.status === 'stopping'));
const completed = computed(() => visible.value.filter((job) => job.status === 'done'));
const sorted = computed(() => [
  ...pending.value,
  ...visible.value.filter((job) => job.status === 'failed'),
  ...completed.value,
]);
const attention = computed(() => visible.value.some((job) => job.status === 'failed' || job.status === 'paused'));
const percent = computed(() =>
  pending.value.length ? pending.value.reduce((sum, j) => sum + (j.percent ?? 0), 0) / pending.value.length : 100
);
const icons = { prepare: 'FileText', record: 'AudioLines', remix: 'SlidersHorizontal', export: 'Download' } as const;
const status = {
  running: '进行中',
  stopping: '停止中',
  paused: '已暂停',
  queued: '排队中',
  done: '已完成',
  failed: '需处理',
  cancelled: '已取消',
};
const nextAction = (job: StudioTaskSnapshot) =>
  job.status === 'failed' ? '检查本集' : job.mode === 'prepare' ? '校对台词' : '查看本集';
const result = (job: StudioTaskSnapshot) =>
  job.status === 'failed'
    ? job.step
    : job.mode === 'prepare'
      ? '剧本已就绪 · ' + (job.flaggedCount ?? 0) + ' 句重点核对'
      : job.mode === 'export'
        ? '成片已导出'
        : '录音已就绪 · 混音 v' + job.mixRev;
let timer: ReturnType<typeof setTimeout> | undefined;
let clock: ReturnType<typeof setInterval> | undefined;
watch(notice, (job) => {
  clearTimeout(timer);
  if (job)
    timer = setTimeout(() => {
      notice.value = undefined;
    }, 5500);
});
watch(visible, (list) => {
  if (!list.length) open.value = false;
});
watch(open, (shown) => {
  clearInterval(clock);
  if (!shown) return;
  now.value = Date.now();
  clock = setInterval(() => {
    now.value = Date.now();
  }, 1000);
  notice.value = undefined;
});
const handleClear = () => jobs.clearCompleted();
const handleClose = () => {
  open.value = false;
  trigger.value?.focus();
};
const handleView = (job: StudioTaskSnapshot) => {
  open.value = false;
  notice.value = undefined;
  void jobs.open(job);
};
const handleOutside = (event: PointerEvent) => {
  if (!center.value?.contains(event.target as Node)) open.value = false;
};
const handleKeydown = (event: KeyboardEvent) => {
  if (open.value && event.key === 'Escape' && !event.defaultPrevented) handleClose();
};
onMounted(() => {
  document.addEventListener('pointerdown', handleOutside);
  document.addEventListener('keydown', handleKeydown);
});
onBeforeUnmount(() => {
  clearTimeout(timer);
  clearInterval(clock);
  document.removeEventListener('pointerdown', handleOutside);
  document.removeEventListener('keydown', handleKeydown);
});
</script>
<style scoped lang="scss" src="./index.scss" />
