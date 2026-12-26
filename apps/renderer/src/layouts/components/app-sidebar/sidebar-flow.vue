<template>
  <div class="sidebar-flow" aria-hidden="true">
    <div class="sidebar-flow__surface">
      <canvas v-if="isFallback" ref="still" :width="SIZE * 2" :height="SIZE * 2" />
      <canvas
        v-show="!isFallback"
        ref="canvas"
        @webglcontextlost.prevent="handleLost"
        @webglcontextrestored="handleRestored"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { createSidebarFlow } from '@/engine/sidebar-flow';
import { drawStill, SIZE } from '@/engine/sidebar-flow/particles';

interface Props {
  paused?: boolean;
}

const props = defineProps<Props>();
const FRAME_MS = 1000 / 30;
const canvas = useTemplateRef<HTMLCanvasElement>('canvas');
const still = useTemplateRef<HTMLCanvasElement>('still');
const isFallback = ref(false);

const reducedMotion =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;

let renderer: ReturnType<typeof createSidebarFlow> = null;
let frame = 0;
let elapsed = 0;
let lastDraw = 0;
let nextDraw = 0;
let resizeObserver: ResizeObserver | null = null;

const stop = (): void => {
  if (frame !== 0 && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(frame);
  }
  frame = 0;
};

const tick = (now: number): void => {
  if (!renderer) return;
  if (now >= nextDraw) {
    elapsed = elapsed + Math.min(now - lastDraw, 100);
    lastDraw = now;
    nextDraw = Math.max(nextDraw + FRAME_MS, now);
    renderer.renderAt(elapsed / 1000);
  }
  frame = requestAnimationFrame(tick);
};

// 折叠、页面不可见或空间不足时暂停绘制，恢复时接续原相位；图形能力不可用时安静降级不影响导航。
const sync = (): void => {
  stop();
  const el = canvas.value;
  if (
    !el ||
    typeof document === 'undefined' ||
    document.hidden ||
    isFallback.value ||
    !el.clientWidth ||
    !el.clientHeight
  ) {
    return;
  }

  try {
    renderer ??= createSidebarFlow(el);
  } catch {
    renderer = null;
  }

  if (!renderer) {
    isFallback.value = true;
    return;
  }

  const ratio = Math.max(2, Math.min(window.devicePixelRatio || 1, 3));
  renderer.resize(Math.round(el.clientWidth * ratio), Math.round(el.clientHeight * ratio));
  renderer.renderAt(elapsed / 1000);
  if (props.paused || reducedMotion?.matches) return;

  lastDraw = performance.now();
  nextDraw = lastDraw + FRAME_MS;
  frame = requestAnimationFrame(tick);
};

const handleLost = (): void => {
  stop();
  renderer?.dispose();
  renderer = null;
  isFallback.value = true;
};

const handleRestored = (): void => {
  isFallback.value = false;
  void nextTick(sync);
};

watch(() => props.paused, sync);

watch(still, (el) => {
  if (el) {
    try {
      drawStill(el);
    } catch {
      // 静态画布上下文亦不可用时安静忽略，避免影响侧栏交互
    }
  }
});

onMounted(() => {
  if (canvas.value && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(sync);
    resizeObserver.observe(canvas.value);
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', sync);
  }
  reducedMotion?.addEventListener('change', sync);
  sync();
});

onBeforeUnmount(() => {
  stop();
  resizeObserver?.disconnect();
  resizeObserver = null;
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', sync);
  }
  reducedMotion?.removeEventListener('change', sync);
  renderer?.dispose();
  renderer = null;
});
</script>

<style lang="scss" scoped>
.sidebar-flow {
  position: relative;
  flex: 1;
  pointer-events: none;

  &__surface {
    position: absolute;
    inset: auto 0 0;
    height: min(100%, var(--layout-sidebar-width));
    mask-image: linear-gradient(transparent 8%, var(--mask-opaque) 26%, var(--mask-opaque) 74%, transparent 96%);
  }

  canvas {
    display: block;
    width: 100%;
    height: 100%;
  }
}
</style>
