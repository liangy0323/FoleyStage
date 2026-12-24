<template>
  <div
    ref="track"
    class="base-segmented"
    :data-size="props.size"
    role="radiogroup"
    :aria-orientation="props.orientation"
    :aria-disabled="props.disabled || undefined"
  >
    <span
      v-show="thumb.visible"
      aria-hidden="true"
      class="base-segmented__thumb"
      :class="{ 'base-segmented__thumb--animated': thumb.animated }"
      :style="thumbStyle"
    />
    <button
      v-for="(option, index) in props.options"
      :key="String(option.value)"
      ref="itemRefs"
      type="button"
      class="base-segmented__item"
      :class="{ 'base-segmented__item--disabled': props.disabled || option.disabled }"
      role="radio"
      :disabled="props.disabled || option.disabled"
      :aria-checked="model === option.value"
      :aria-disabled="props.disabled || option.disabled || undefined"
      :tabindex="props.disabled || option.disabled ? -1 : index === activeTabIndex ? 0 : -1"
      @click="handleSelect(index)"
      @keydown="handleNavigate"
    >
      <span class="base-segmented__label">
        <slot :option="option" :selected="model === option.value">
          <base-icon
            v-if="option.icon"
            :icon="option.icon"
            :size="14"
            class="base-segmented__icon"
            aria-hidden="true"
          />
          <span>{{ option.label }}</span>
        </slot>
      </span>
    </button>
  </div>
</template>

<script setup lang="ts" generic="T extends string | number">
import type { SegmentedOption } from '@/types';

const model = defineModel<T | null>({ required: true });

/**
 * 父组件传入的展示与交互参数
 */
interface Props {
  /**
   * 按显示顺序排列的选项
   */
  options: readonly SegmentedOption<T>[];

  /**
   * 控件的尺寸规格
   */
  size?: 'sm' | 'md' | 'lg';

  /**
   * 排列方向，横向使用左右键，纵向使用上下键
   */
  orientation?: 'horizontal' | 'vertical';

  /**
   * 是否禁止交互
   */
  disabled?: boolean;
}

const props = withDefaults(defineProps<Props>(), { size: 'md', orientation: 'horizontal', disabled: false });

const track = useTemplateRef<HTMLDivElement>('track');
const itemRefs = useTemplateRef<HTMLButtonElement[]>('itemRefs');

const thumb = reactive({
  x: 0,
  y: 0,
  width: 0,
  height: 0,
  visible: false,
  animated: false,
});

let resizeObserver: ResizeObserver | undefined;

const availableIndexes = computed(() => props.options.flatMap((option, index) => (option.disabled ? [] : [index])));
const selectedIndex = computed(() => props.options.findIndex((option) => option.value === model.value));
const activeTabIndex = computed(() => {
  if (selectedIndex.value >= 0 && !props.options[selectedIndex.value]?.disabled) {
    return selectedIndex.value;
  }
  return availableIndexes.value[0] ?? 0;
});

const thumbStyle = computed(() => ({
  width: `${thumb.width}px`,
  height: `${thumb.height}px`,
  transform: `translate3d(${thumb.x}px, ${thumb.y}px, 0)`,
}));

const updateThumb = (animate: boolean): void => {
  const activeEl = selectedIndex.value >= 0 ? itemRefs.value?.[selectedIndex.value] : undefined;
  if (!activeEl) {
    thumb.visible = false;
    return;
  }
  thumb.animated = animate;
  thumb.x = activeEl.offsetLeft;
  thumb.y = activeEl.offsetTop;
  thumb.width = activeEl.offsetWidth;
  thumb.height = activeEl.offsetHeight;
  thumb.visible = true;
};

const handleSelect = (index: number): void => {
  const nextOption = props.options[index];
  if (props.disabled || !nextOption || nextOption.disabled) return;
  model.value = nextOption.value;
  itemRefs.value?.[index]?.focus({ preventScroll: true });
};

const handleNavigate = (event: KeyboardEvent): void => {
  const indexes = availableIndexes.value;
  if (props.disabled || indexes.length === 0) return;
  const currentPos = Math.max(0, indexes.indexOf(selectedIndex.value));
  const prev = indexes[(currentPos + indexes.length - 1) % indexes.length];
  const next = indexes[(currentPos + 1) % indexes.length];
  const keys: Record<string, number | undefined> = {
    ArrowLeft: prev,
    ArrowUp: prev,
    ArrowRight: next,
    ArrowDown: next,
    Home: indexes[0],
    End: indexes[indexes.length - 1],
  };
  const targetIndex = keys[event.key];
  if (targetIndex === undefined) return;
  event.preventDefault();
  handleSelect(targetIndex);
};

watch(
  [model, () => props.options, () => props.size, () => props.orientation],
  () => {
    updateThumb(true);
  },
  { flush: 'post' }
);

onMounted(() => {
  updateThumb(false);
  if (track.value && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => updateThumb(false));
    resizeObserver.observe(track.value);
  }
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
});
</script>

<style lang="scss" src="./index.scss" scoped></style>
