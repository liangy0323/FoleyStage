<template>
  <div
    class="base-crystal-loading"
    :style="{ backgroundColor: props.backgroundColor, '--canvas-size': canvasSize }"
    role="status"
    :aria-label="props.label || '加载中'"
  >
    <div class="base-crystal-loading__visual" aria-hidden="true">
      <canvas v-if="!fallback" ref="canvas" @webglcontextlost.prevent="handleLost" />
      <base-loading v-else :size="36" />
    </div>
    <span v-if="props.label" class="base-crystal-loading__title">{{ props.label }}</span>
  </div>
</template>

<script setup lang="ts">
/**
 * 覆盖最近的定位容器，画布尺寸与覆盖范围相互独立
 */
interface Props {
  /**
   * 遮罩背景色，支持 CSS 颜色和主题变量
   */
  backgroundColor?: string;

  /**
   * 正方形画布的期望边长（CSS 像素），空间不足时自动缩小
   */
  canvasSize?: number;

  /**
   * 球体下方的状态文字，留空时仅显示动画
   */
  label?: string;
}

const props = withDefaults(defineProps<Props>(), {
  backgroundColor: 'transparent',
  canvasSize: 220,
  label: '',
});

const canvasSize = computed(() => `${Number.isFinite(props.canvasSize) ? Math.max(1, props.canvasSize) : 220}px`);
const canvas = useTemplateRef<HTMLCanvasElement>('canvas');
const fallback = ref(false);
let dispose: (() => void) | undefined;

const handleLost = (): void => {
  dispose?.();
  dispose = undefined;
  fallback.value = true;
};

onMounted(async () => {
  try {
    const { mountCrystalizedBall } = await import('@/engine/crystalized-ball');
    if (canvas.value) dispose = mountCrystalizedBall(canvas.value);
  } catch {
    handleLost();
  }
});

onBeforeUnmount(() => dispose?.());
</script>

<style lang="scss" scoped>
.base-crystal-loading {
  position: absolute;
  inset: 0;
  z-index: 2;
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  gap: 12px;
  width: 100%;
  height: 100%;
  overflow: hidden;
  border-radius: var(--radius-lg);
  color: var(--color-primary);

  &__visual {
    display: grid;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
    place-items: center;
    width: min(100%, var(--canvas-size));
    aspect-ratio: 1;
    min-height: 0;
    contain: size;
    pointer-events: none;
  }

  canvas {
    display: block;
    width: 100%;
    height: 100%;
    min-width: 0;
    min-height: 0;
  }

  &__title {
    flex-shrink: 0;
    font-size: var(--font-size-base);
    font-weight: 500;
    color: var(--text-primary);
    letter-spacing: 0.08em;
  }
}
</style>
