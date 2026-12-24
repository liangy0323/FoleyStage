<template>
  <section class="creation-heatmap" aria-label="创作足迹">
    <div v-if="props.status === 'error'" class="creation-heatmap__state" role="alert">
      <base-icon icon="CircleAlert" :size="18" class="creation-heatmap__state-icon" aria-hidden="true" />
      <p class="creation-heatmap__state-title">暂时无法读取</p>
      <p class="creation-heatmap__state-desc">{{ props.errorMessage || '创作足迹加载失败，请重试。' }}</p>
      <base-button size="sm" variant="secondary" @click="emits('retry')">
        <base-icon icon="RefreshCw" :size="14" aria-hidden="true" />
        重试
      </base-button>
    </div>

    <div v-else-if="props.status === 'loading'" class="creation-heatmap__state" role="status">
      <base-loading :size="20" />
      <p class="creation-heatmap__state-desc">正在读取创作足迹…</p>
    </div>

    <template v-else-if="calendar.activeDays > 0">
      <div class="creation-heatmap__heading">
        <div class="creation-heatmap__summary">
          <span class="creation-heatmap__title">创作足迹</span>
          <span class="creation-heatmap__days">
            近一年活跃 <strong class="u-tabular">{{ calendar.activeDays }}</strong> 天
          </span>
        </div>

        <div class="creation-heatmap__meta">
          <span v-if="isActivityDemo" class="creation-heatmap__note">示例数据</span>
          <span class="creation-heatmap__legend" aria-hidden="true">
            少
            <i v-for="level in [0, 1, 2, 3, 4]" :key="level" :data-level="level" />
            多
          </span>
        </div>
      </div>

      <div class="creation-heatmap__chart-wrap">
        <div class="creation-heatmap__chart">
          <div class="creation-heatmap__months" aria-hidden="true">
            <span v-for="month in calendar.months" :key="month.column" :style="{ gridColumn: month.column + 1 }">
              {{ month.label }}
            </span>
          </div>
          <div class="creation-heatmap__week" aria-hidden="true">
            <span v-for="label in ['二', '四', '六']" :key="label">{{ label }}</span>
          </div>
          <div class="creation-heatmap__grid" role="group" aria-label="每日创作记录，使用方向键浏览">
            <button
              v-for="(day, index) in calendar.days"
              :key="day.key"
              v-memo="[day, active === index, cursor === index]"
              class="creation-heatmap__cell"
              type="button"
              :data-level="day.level"
              :style="{ gridColumn: day.column + 1, gridRow: day.row + 1 }"
              :aria-label="`${day.date}，${day.detail}`"
              :aria-current="index === calendar.days.length - 1 ? 'date' : undefined"
              :tabindex="index === cursor ? 0 : -1"
              @pointerenter="active = index"
              @pointerleave="active = null"
              @focus="cursor = active = index"
              @click="active = index"
              @blur="active = null"
              @keydown="handleNavigate($event, index)"
            >
              <span
                v-if="active === index"
                class="creation-heatmap__tooltip"
                :class="{
                  'creation-heatmap__tooltip--start': day.column < 13,
                  'creation-heatmap__tooltip--end': day.column > 39,
                }"
                role="tooltip"
                aria-hidden="true"
              >
                <strong>{{ day.date }}</strong>
                <span>{{ day.detail }}</span>
              </span>
            </button>
          </div>
        </div>
      </div>
    </template>

    <base-empty
      v-else
      class="creation-heatmap__empty"
      size="sm"
      :image-width="90"
      title="暂无创作足迹"
      description="开始制作第一集，就能点亮第一格。"
    />
  </section>
</template>

<script setup lang="ts">
import { useWorkbenchStore } from '@/stores';
import type { SectionLoadStatus } from '@/types';
import { buildCalendar, localDateKey } from '@/utils';

/**
 * 父组件传入的展示与交互参数
 */
interface Props {
  /**
   * 当前创作足迹区块的加载状态
   */
  status: SectionLoadStatus;

  /**
   * 读取失败时的错误说明
   */
  errorMessage?: string;
}

const props = withDefaults(defineProps<Props>(), {
  errorMessage: '',
});

/**
 * 对外通知的事件及参数顺序
 */
interface Emits {
  /**
   * 失败时触发重试读取
   */
  retry: [];
}

const emits = defineEmits<Emits>();

const workbenchStore = useWorkbenchStore();
const { dailyActivityMap, isActivityDemo } = storeToRefs(workbenchStore);

const today = ref(new Date());
const active = ref<number | null>(null);
let midnightTimer: ReturnType<typeof setTimeout> | undefined;

const calendar = computed(() =>
  buildCalendar(today.value, (date) => dailyActivityMap.value[localDateKey(date)] ?? { writing: 0, producing: 0 })
);

const cursor = ref(calendar.value.days.length - 1);

const handleNavigate = (event: KeyboardEvent, index: number): void => {
  if (event.key === 'Escape') {
    active.value = null;
    return;
  }
  const delta = { ArrowLeft: -7, ArrowRight: 7, ArrowUp: -1, ArrowDown: 1 }[event.key];
  if (delta === undefined) return;
  event.preventDefault();
  const target = (event.currentTarget as HTMLElement).parentElement?.children[index + delta];
  if (target instanceof HTMLElement) target.focus();
};

const scheduleMidnightRefresh = (): void => {
  const now = new Date();
  today.value = now;
  const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const delayMs = Math.max(1000, nextMidnight.getTime() - now.getTime() + 50);
  midnightTimer = setTimeout(scheduleMidnightRefresh, delayMs);
};

onMounted(scheduleMidnightRefresh);

onBeforeUnmount(() => {
  if (midnightTimer !== undefined) {
    clearTimeout(midnightTimer);
    midnightTimer = undefined;
  }
});
</script>

<style lang="scss" src="./index.scss" scoped></style>
