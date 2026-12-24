<template>
  <span class="base-loading" :style="loadingStyle" role="status" aria-label="加载中">
    <svg class="base-loading__svg" viewBox="0 0 36 36" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <defs>
        <linearGradient :id="gradientId" x1="0%" y1="100%" x2="100%" y2="100%">
          <stop stop-color="currentColor" stop-opacity="0" offset="0%" />
          <stop stop-color="currentColor" stop-opacity="0.45" offset="42%" />
          <stop stop-color="currentColor" offset="100%" />
        </linearGradient>
      </defs>
      <path
        d="M34 18C34 9.163 26.837 2 18 2 11.66 2 6.181 5.688 3.591 11.035"
        :stroke="gradientStroke"
        stroke-width="3.6"
        stroke-linecap="round"
        fill="none"
      />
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
}

const props = withDefaults(defineProps<Props>(), {
  size: 20,
  color: 'var(--color-primary)',
});

const gradientId = `base-loading-${useId()}`;
const gradientStroke = computed(() => `url(#${gradientId})`);
const loadingStyle = computed(() => ({
  width: `${props.size}px`,
  height: `${props.size}px`,
  color: props.color,
}));
</script>

<style lang="scss" scoped>
.base-loading {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;

  &__svg {
    width: 100%;
    height: 100%;
    animation: base-loading-spin 0.85s linear infinite;
  }
}

@keyframes base-loading-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .base-loading__svg {
    animation-duration: 2s;
  }
}
</style>
