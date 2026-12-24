<template>
  <span
    class="base-spark-loading"
    :style="loadingStyle"
    :role="props.label ? 'status' : undefined"
    :aria-label="props.label || undefined"
    :aria-hidden="props.label ? undefined : true"
  >
    <svg class="base-spark-loading__svg" viewBox="0 0 56 56" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient :id="gradientId" gradientUnits="userSpaceOnUse" x1="0" y1="-14" x2="0" y2="14">
          <stop class="base-spark-loading__highlight" offset="0%" stop-color="currentColor" />
          <stop offset="100%" stop-color="currentColor" />
        </linearGradient>
        <path
          :id="starId"
          d="M 0,-14 C 0.7,-14 1,-13.4 1.2,-12.6 C 2.9,-5.6 5.6,-2.9 12.6,-1.2 C 13.4,-1 14,-0.7 14,0 C 14,0.7 13.4,1 12.6,1.2 C 5.6,2.9 2.9,5.6 1.2,12.6 C 1,13.4 0.7,14 0,14 C -0.7,14 -1,13.4 -1.2,12.6 C -2.9,5.6 -5.6,2.9 -12.6,1.2 C -13.4,1 -14,0.7 -14,0 C -14,-0.7 -13.4,-1 -12.6,-1.2 C -5.6,-2.9 -2.9,-5.6 -1.2,-12.6 C -1,-13.4 -0.7,-14 0,-14 Z"
        />
      </defs>
      <use class="base-spark-loading__star base-spark-loading__star--first" :href="starReference" :fill="starFill" />
      <use class="base-spark-loading__star base-spark-loading__star--second" :href="starReference" :fill="starFill" />
    </svg>
  </span>
</template>

<script setup lang="ts">
/**
 * 父组件传入的展示与交互参数
 */
interface Props {
  /**
   * 控件的尺寸规格
   */
  size?: number;

  /**
   * 图标或加载指示器的绘制颜色
   */
  color?: string;

  /**
   * 加载动效的单次循环时长
   */
  duration?: number;

  /**
   * 无障碍状态标签
   */
  label?: string;
}

const props = withDefaults(defineProps<Props>(), {
  size: 24,
  color: 'var(--color-primary)',
  duration: 2000,
  label: '加载中',
});

const instanceId = useId();
const starId = `base-spark-loading-star-${instanceId}`;
const gradientId = `base-spark-loading-fill-${instanceId}`;
const starReference = `#${starId}`;
const starFill = `url(#${gradientId})`;

const loadingStyle = computed(() => ({
  width: `${Number.isFinite(props.size) ? Math.max(1, props.size) : 24}px`,
  height: `${Number.isFinite(props.size) ? Math.max(1, props.size) : 24}px`,
  color: props.color,
  '--base-spark-loading-duration': `${Number.isFinite(props.duration) ? Math.max(120, props.duration) : 2000}ms`,
}));
</script>

<style lang="scss" src="./index.scss" scoped></style>
