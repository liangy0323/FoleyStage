<template>
  <div ref="scrollbarRef" class="base-scrollbar">
    <div
      ref="wrapRef"
      class="base-scrollbar__wrap"
      :class="[props.wrapClass, { 'base-scrollbar__wrap--hidden-default': !props.native }]"
      :style="computedWrapStyle"
      :tabindex="props.tabindex"
      @scroll="handleScroll"
      @transitionend="handleScheduleUpdate"
      @animationend="handleScheduleUpdate"
    >
      <component
        :is="props.tag"
        ref="viewRef"
        class="base-scrollbar__view"
        :class="props.viewClass"
        :style="props.viewStyle"
      >
        <slot />
      </component>
    </div>

    <template v-if="!props.native">
      <scrollbar-thumb :move="moveX" :ratio="ratioX" :size="sizeWidth" :always="props.always" />
      <scrollbar-thumb :move="moveY" :ratio="ratioY" :size="sizeHeight" :always="props.always" vertical />
    </template>
  </div>
</template>

<script setup lang="ts">
import type { CSSProperties, StyleValue } from 'vue';

import type { ScrollbarDirection, ScrollbarScrollPayload } from '@/types';
import { formatCssUnit, SCROLLBAR_CONTEXT_KEY, SCROLLBAR_GAP } from './scrollbar-context';
import ScrollbarThumb from './scrollbar-thumb.vue';

/**
 * 父组件传入的展示与交互参数
 */
interface Props {
  /**
   * 容器高度，数字按像素解析
   */
  height?: string | number;

  /**
   * 内容视口允许的最大高度
   */
  maxHeight?: string | number;

  /**
   * 是否保留浏览器原生滚动条
   */
  native?: boolean;

  /**
   * 是否在未悬停时仍显示滑块
   */
  always?: boolean;

  /**
   * 是否跳过内容尺寸监听
   */
  noresize?: boolean;

  /**
   * 滑块最短像素长度
   */
  minSize?: number;

  /**
   * 内容节点使用的标签
   */
  tag?: string;

  /**
   * 滚动视口附加类名
   */
  wrapClass?: string;

  /**
   * 滚动视口附加样式
   */
  wrapStyle?: StyleValue;

  /**
   * 滚动内容附加类名
   */
  viewClass?: string;

  /**
   * 滚动内容附加样式
   */
  viewStyle?: StyleValue;

  /**
   * 触发边缘事件的像素阈值
   */
  distance?: number;

  /**
   * 键盘焦点顺序
   */
  tabindex?: string | number;
}

const props = withDefaults(defineProps<Props>(), {
  height: '',
  maxHeight: '',
  native: false,
  always: false,
  noresize: false,
  minSize: 20,
  tag: 'div',
  wrapClass: '',
  wrapStyle: '',
  viewClass: '',
  viewStyle: '',
  distance: 0,
  tabindex: undefined,
});

/**
 * 对外通知的事件及参数顺序
 */
interface Emits {
  /**
   * 滚动位置变化
   */
  scroll: [payload: ScrollbarScrollPayload];

  /**
   * 滚动触及边缘
   */
  endReach: [direction: ScrollbarDirection];

  /**
   * 向下滚动触底通知，供长列表按需监听加载下一页
   */
  reachBottom: [];
}

const emits = defineEmits<Emits>();

const scrollbarRef = useTemplateRef<HTMLDivElement>('scrollbarRef');
const wrapRef = useTemplateRef<HTMLDivElement>('wrapRef');
const viewRef = useTemplateRef<HTMLElement>('viewRef');

const moveX = ref(0);
const moveY = ref(0);
const sizeWidth = ref('');
const sizeHeight = ref('');
const ratioX = ref(1);
const ratioY = ref(1);

let resizeObserver: ResizeObserver | null = null;
let rafId = 0;
let lastScrollTop = 0;
let lastScrollLeft = 0;
let activeDirection: ScrollbarDirection | '' = '';
const reachedEdges: Record<ScrollbarDirection, boolean> = {
  top: false,
  bottom: false,
  left: false,
  right: false,
};

const OPPOSITE_DIRECTION: Record<ScrollbarDirection, ScrollbarDirection> = {
  top: 'bottom',
  bottom: 'top',
  left: 'right',
  right: 'left',
};

provide(SCROLLBAR_CONTEXT_KEY, {
  scrollbarElement: scrollbarRef,
  wrapElement: wrapRef,
});

const computedWrapStyle = computed<StyleValue>(() => {
  const inlineStyle: CSSProperties = {};
  const height = formatCssUnit(props.height);
  const maxHeight = formatCssUnit(props.maxHeight);
  if (height) {
    inlineStyle.height = height;
  }
  if (maxHeight) {
    inlineStyle.maxHeight = maxHeight;
  }
  return [props.wrapStyle, inlineStyle];
});

const syncThumbPosition = (wrap: HTMLDivElement): void => {
  const offsetHeight = wrap.offsetHeight - SCROLLBAR_GAP;
  const offsetWidth = wrap.offsetWidth - SCROLLBAR_GAP;

  moveY.value = offsetHeight > 0 ? ((wrap.scrollTop * 100) / offsetHeight) * ratioY.value : 0;
  moveX.value = offsetWidth > 0 ? ((wrap.scrollLeft * 100) / offsetWidth) * ratioX.value : 0;
};

const update = (): void => {
  const wrap = wrapRef.value;
  if (!wrap) {
    return;
  }

  const offsetHeight = wrap.offsetHeight - SCROLLBAR_GAP;
  const offsetWidth = wrap.offsetWidth - SCROLLBAR_GAP;

  if (offsetHeight > 0 && wrap.scrollHeight > wrap.clientHeight) {
    const originalHeight = offsetHeight ** 2 / wrap.scrollHeight;
    const clampedHeight = Math.min(Math.max(originalHeight, props.minSize), offsetHeight);
    const originalTrack = offsetHeight - originalHeight;
    const clampedTrack = offsetHeight - clampedHeight;
    ratioY.value =
      originalTrack > 0 && clampedTrack > 0 && clampedHeight > 0
        ? originalHeight / originalTrack / (clampedHeight / clampedTrack)
        : 1;
    sizeHeight.value = clampedHeight + SCROLLBAR_GAP < offsetHeight ? `${clampedHeight}px` : '';
  } else {
    ratioY.value = 1;
    sizeHeight.value = '';
  }

  if (offsetWidth > 0 && wrap.scrollWidth > wrap.clientWidth) {
    const originalWidth = offsetWidth ** 2 / wrap.scrollWidth;
    const clampedWidth = Math.min(Math.max(originalWidth, props.minSize), offsetWidth);
    const originalTrack = offsetWidth - originalWidth;
    const clampedTrack = offsetWidth - clampedWidth;
    ratioX.value =
      originalTrack > 0 && clampedTrack > 0 && clampedWidth > 0
        ? originalWidth / originalTrack / (clampedWidth / clampedTrack)
        : 1;
    sizeWidth.value = clampedWidth + SCROLLBAR_GAP < offsetWidth ? `${clampedWidth}px` : '';
  } else {
    ratioX.value = 1;
    sizeWidth.value = '';
  }

  if (activeDirection) {
    reachedEdges[activeDirection] = false;
  }
  syncThumbPosition(wrap);
};

const handleScheduleUpdate = (): void => {
  if (rafId !== 0) {
    return;
  }

  rafId = requestAnimationFrame(() => {
    rafId = 0;
    update();
  });
};

const handleScroll = (): void => {
  const wrap = wrapRef.value;
  if (!wrap) {
    return;
  }

  syncThumbPosition(wrap);
  const prevTop = lastScrollTop;
  const prevLeft = lastScrollLeft;
  lastScrollTop = wrap.scrollTop;
  lastScrollLeft = wrap.scrollLeft;

  emits('scroll', {
    scrollTop: lastScrollTop,
    scrollLeft: lastScrollLeft,
  });

  if (prevTop !== lastScrollTop) {
    activeDirection = lastScrollTop > prevTop ? 'bottom' : 'top';
  } else if (prevLeft !== lastScrollLeft) {
    activeDirection = lastScrollLeft > prevLeft ? 'right' : 'left';
  }

  if (!activeDirection) {
    return;
  }

  const arrivedStates: Record<ScrollbarDirection, boolean> = {
    bottom: wrap.clientHeight + lastScrollTop >= wrap.scrollHeight - props.distance - 0.5,
    top: lastScrollTop <= props.distance && prevTop !== 0,
    right: wrap.clientWidth + lastScrollLeft >= wrap.scrollWidth - props.distance - 0.5 && prevLeft !== lastScrollLeft,
    left: lastScrollLeft <= props.distance && prevLeft !== 0,
  };

  if (props.distance > 0) {
    const opposite = OPPOSITE_DIRECTION[activeDirection];
    if (!arrivedStates[opposite] && reachedEdges[opposite]) {
      reachedEdges[opposite] = false;
    }
    if (reachedEdges[activeDirection]) {
      return;
    }
    if (arrivedStates[activeDirection]) {
      reachedEdges[activeDirection] = true;
    }
  }

  if (arrivedStates[activeDirection]) {
    emits('endReach', activeDirection);
    if (activeDirection === 'bottom' && lastScrollTop > prevTop) emits('reachBottom');
  }
};

const scrollTo = (optionsOrX: ScrollToOptions | number, yCoord?: number): void => {
  const wrap = wrapRef.value;
  if (!wrap) {
    return;
  }

  if (typeof optionsOrX === 'object') {
    wrap.scrollTo(optionsOrX);
    return;
  }

  wrap.scrollTo(optionsOrX, yCoord ?? 0);
};

const setScrollTop = (value: number): void => {
  if (!Number.isFinite(value) || !wrapRef.value) {
    return;
  }
  wrapRef.value.scrollTop = value;
};

const setScrollLeft = (value: number): void => {
  if (!Number.isFinite(value) || !wrapRef.value) {
    return;
  }
  wrapRef.value.scrollLeft = value;
};

const stopObservers = (): void => {
  resizeObserver?.disconnect();
  resizeObserver = null;
  if (typeof window !== 'undefined') {
    window.removeEventListener('resize', update);
  }
};

const startObservers = (): void => {
  stopObservers();
  if (props.noresize || props.native) {
    return;
  }

  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(update);
    if (wrapRef.value) {
      resizeObserver.observe(wrapRef.value);
    }
    if (viewRef.value) {
      resizeObserver.observe(viewRef.value);
    }
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('resize', update);
  }
};

watch(
  () => [props.noresize, props.native],
  () => {
    void nextTick(() => {
      startObservers();
      update();
    });
  }
);

watch(
  () => [props.height, props.maxHeight],
  () => {
    if (!props.native) {
      void nextTick(update);
    }
  }
);

onMounted(() => {
  startObservers();
  if (!props.native) {
    void nextTick(update);
  }
});

onUpdated(() => {
  if (!props.native) {
    update();
  }
});

onBeforeUnmount(() => {
  stopObservers();
  if (rafId !== 0) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
});

defineExpose({
  wrapRef,
  update,
  scrollTo,
  setScrollTop,
  setScrollLeft,
});
</script>

<style lang="scss" scoped>
.base-scrollbar {
  position: relative;
  height: 100%;
  overflow: hidden;

  &__wrap {
    height: 100%;
    overflow: auto;

    &--hidden-default {
      scrollbar-width: none;

      &::-webkit-scrollbar {
        display: none;
      }
    }
  }

  &__view {
    width: 100%;
    min-width: 0;
    min-height: 100%;
  }
}
</style>
