<template>
  <transition name="base-scrollbar-fade">
    <div
      v-show="shouldShowBar"
      ref="trackRef"
      class="base-scrollbar__bar"
      :class="`base-scrollbar__bar--${bar.key}`"
      @mousedown="handleTrackMousedown"
      @click.stop
    >
      <div ref="thumbRef" class="base-scrollbar__thumb" :style="thumbStyle" @mousedown="handleThumbMousedown" />
    </div>
  </transition>
</template>

<script setup lang="ts">
import { BAR_MAP, renderThumbStyle, SCROLLBAR_CONTEXT_KEY } from './scrollbar-context';

/**
 * 父组件传入的展示与交互参数
 */
interface Props {
  /**
   * 是否沿纵向滚动
   */
  vertical?: boolean;

  /**
   * 滑块沿滚动方向的长度
   */
  size: string;

  /**
   * 滑块相对自身的位移百分比
   */
  move: number;

  /**
   * 实际滚动与滑块位移的换算系数
   */
  ratio: number;

  /**
   * 是否在未悬停时仍显示滑块
   */
  always?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  vertical: false,
  always: false,
});

const scrollbar = inject(SCROLLBAR_CONTEXT_KEY, null);
const trackRef = useTemplateRef<HTMLDivElement>('trackRef');
const thumbRef = useTemplateRef<HTMLDivElement>('thumbRef');

const isVisible = ref(false);
const dragAnchor: Partial<Record<'X' | 'Y', number>> = {};

let isCursorDown = false;
let isCursorOutside = false;
let baseScrollHeight = 0;
let baseScrollWidth = 0;
let originalOnSelectStart: typeof document.onselectstart = null;

const bar = computed(() => BAR_MAP[props.vertical ? 'vertical' : 'horizontal']);
const thumbStyle = computed(() => renderThumbStyle(props.size, props.move, bar.value));
const shouldShowBar = computed(() => Boolean(props.size) && (props.always || isVisible.value));

const getOffsetRatio = (): number => {
  const track = trackRef.value;
  const thumb = thumbRef.value;
  const wrap = scrollbar?.wrapElement.value;
  if (!track || !thumb || !wrap) {
    return 1;
  }

  const trackSize = track[bar.value.offset];
  const thumbSize = thumb[bar.value.offset];
  const scrollSize = wrap[bar.value.scrollSize];
  if (trackSize <= 0 || thumbSize <= 0 || scrollSize <= 0 || props.ratio <= 0) {
    return 1;
  }

  return trackSize ** 2 / scrollSize / props.ratio / thumbSize;
};

const restoreSelectStart = (): void => {
  if (typeof document !== 'undefined' && document.onselectstart !== originalOnSelectStart) {
    document.onselectstart = originalOnSelectStart;
  }
};

const handleDocumentMousemove = (event: MouseEvent): void => {
  const track = trackRef.value;
  const thumb = thumbRef.value;
  const wrap = scrollbar?.wrapElement.value;
  if (!isCursorDown || !track || !thumb || !wrap) {
    return;
  }

  const prevAnchor = dragAnchor[bar.value.axis];
  if (!prevAnchor) {
    return;
  }

  const trackSize = track[bar.value.offset];
  if (trackSize <= 0) {
    return;
  }

  const offset = event[bar.value.client] - track.getBoundingClientRect()[bar.value.direction];
  const thumbClickPosition = thumb[bar.value.offset] - prevAnchor;
  const positionPercent = ((offset - thumbClickPosition) * 100 * getOffsetRatio()) / trackSize;

  if (bar.value.scroll === 'scrollLeft') {
    wrap.scrollLeft = (positionPercent * baseScrollWidth) / 100;
  } else {
    wrap.scrollTop = (positionPercent * baseScrollHeight) / 100;
  }
};

const handleDocumentMouseup = (): void => {
  isCursorDown = false;
  dragAnchor[bar.value.axis] = 0;
  document.removeEventListener('mousemove', handleDocumentMousemove);
  document.removeEventListener('mouseup', handleDocumentMouseup);
  restoreSelectStart();
  if (isCursorOutside) {
    isVisible.value = false;
  }
};

const startDrag = (event: MouseEvent): void => {
  const wrap = scrollbar?.wrapElement.value;
  if (!wrap) {
    return;
  }

  event.stopImmediatePropagation();
  isCursorDown = true;
  baseScrollHeight = wrap.scrollHeight;
  baseScrollWidth = wrap.scrollWidth;
  document.addEventListener('mousemove', handleDocumentMousemove);
  document.addEventListener('mouseup', handleDocumentMouseup);
  originalOnSelectStart = document.onselectstart;
  document.onselectstart = () => false;
};

const handleThumbMousedown = (event: MouseEvent): void => {
  event.stopPropagation();
  if (event.ctrlKey || event.button === 1 || event.button === 2) {
    return;
  }

  window.getSelection()?.removeAllRanges();
  startDrag(event);

  const target = event.currentTarget;
  if (!(target instanceof HTMLDivElement)) {
    return;
  }

  dragAnchor[bar.value.axis] =
    target[bar.value.offset] - (event[bar.value.client] - target.getBoundingClientRect()[bar.value.direction]);
};

const handleTrackMousedown = (event: MouseEvent): void => {
  const track = trackRef.value;
  const thumb = thumbRef.value;
  const wrap = scrollbar?.wrapElement.value;
  if (!track || !thumb || !wrap) {
    return;
  }

  const trackSize = track[bar.value.offset];
  if (trackSize <= 0) {
    return;
  }

  const offset = Math.abs(track.getBoundingClientRect()[bar.value.direction] - event[bar.value.client]);
  const thumbHalf = thumb[bar.value.offset] / 2;
  const positionPercent = ((offset - thumbHalf) * 100 * getOffsetRatio()) / trackSize;
  wrap[bar.value.scroll] = (positionPercent * wrap[bar.value.scrollSize]) / 100;
};

const handleContainerMousemove = (): void => {
  isCursorOutside = false;
  isVisible.value = Boolean(props.size);
};

const handleContainerMouseleave = (): void => {
  isCursorOutside = true;
  isVisible.value = isCursorDown;
};

watch(
  () => scrollbar?.scrollbarElement.value,
  (nextElement, prevElement) => {
    prevElement?.removeEventListener('mousemove', handleContainerMousemove);
    prevElement?.removeEventListener('mouseleave', handleContainerMouseleave);
    nextElement?.addEventListener('mousemove', handleContainerMousemove);
    nextElement?.addEventListener('mouseleave', handleContainerMouseleave);
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  const container = scrollbar?.scrollbarElement.value;
  container?.removeEventListener('mousemove', handleContainerMousemove);
  container?.removeEventListener('mouseleave', handleContainerMouseleave);
  document.removeEventListener('mousemove', handleDocumentMousemove);
  document.removeEventListener('mouseup', handleDocumentMouseup);
  restoreSelectStart();
});
</script>

<style lang="scss" scoped>
.base-scrollbar {
  &__bar {
    position: absolute;
    right: 2px;
    bottom: 2px;
    z-index: 2;
    border-radius: var(--radius-pill);

    &--vertical {
      top: 2px;
      width: 6px;

      .base-scrollbar__thumb {
        width: 100%;
      }
    }

    &--horizontal {
      left: 2px;
      height: 6px;

      .base-scrollbar__thumb {
        height: 100%;
      }
    }
  }

  &__thumb {
    position: relative;
    display: block;
    border-radius: var(--radius-pill);
    background-color: var(--border-strong);
    cursor: pointer;
    transition: background-color var(--duration-fast) ease;

    &:hover {
      background-color: var(--text-muted);
    }
  }
}

.base-scrollbar-fade-enter-active,
.base-scrollbar-fade-leave-active {
  transition: opacity var(--duration-fast) ease;
}

.base-scrollbar-fade-enter-from,
.base-scrollbar-fade-leave-to {
  opacity: 0;
}
</style>
