<template>
  <div
    ref="triggerWrapRef"
    class="base-select"
    :class="[
      `base-select--${props.size}`,
      `base-select--${props.variant}`,
      {
        'base-select--open': isOpen,
        'base-select--disabled': props.disabled,
      },
    ]"
  >
    <div
      ref="triggerRef"
      class="base-select__trigger"
      role="combobox"
      :tabindex="props.disabled ? -1 : 0"
      :aria-expanded="isOpen"
      :aria-controls="listboxId"
      :aria-disabled="props.disabled"
      :aria-label="props.ariaLabel"
      @click="handleToggle"
      @keydown="handleTriggerKeydown"
    >
      <span class="base-select__value" :class="{ 'base-select__value--placeholder': !selectedOption }">
        <slot v-if="selectedOption" name="selected" :option="selectedOption">
          {{ selectedOption.label }}
        </slot>
        <template v-else>{{ props.placeholder }}</template>
      </span>

      <span class="base-select__suffix">
        <base-icon
          v-if="!shouldShowClearButton"
          icon="ChevronDown"
          :size="14"
          class="base-select__arrow"
          :class="{ 'base-select__arrow--open': isOpen }"
          aria-hidden="true"
        />
      </span>
    </div>

    <button
      v-if="shouldShowClearButton"
      type="button"
      class="base-select__clear"
      aria-label="清空已选项"
      @click="handleClear"
    >
      <base-icon icon="X" :size="13" aria-hidden="true" />
    </button>

    <teleport to="body">
      <transition name="base-select-fade">
        <div
          v-if="isOpen"
          :id="listboxId"
          ref="dropdownRef"
          class="base-select-dropdown"
          :class="{ 'base-select-dropdown--upward': isOpenUpward }"
          role="listbox"
          :style="dropdownStyle"
        >
          <div v-if="props.filterable" class="base-select-dropdown__search">
            <base-icon icon="Search" :size="13" class="base-select-dropdown__search-icon" aria-hidden="true" />
            <input
              ref="searchInputRef"
              v-model="keyword"
              type="text"
              class="base-select-dropdown__search-input"
              :placeholder="props.filterPlaceholder"
              @keydown="handleTriggerKeydown"
            />
          </div>

          <base-scrollbar ref="scrollbarRef" :max-height="props.maxHeight">
            <div class="base-select-dropdown__list">
              <template v-if="filteredOptions.length > 0">
                <div
                  v-for="(option, index) in filteredOptions"
                  :key="String(option.value)"
                  role="option"
                  class="base-select-dropdown__option"
                  :aria-selected="isSelected(option)"
                  :aria-disabled="option.disabled || undefined"
                  :class="{
                    'base-select-dropdown__option--selected': isSelected(option),
                    'base-select-dropdown__option--hovered': index === activeIndex,
                    'base-select-dropdown__option--disabled': option.disabled,
                  }"
                  @mouseenter="activeIndex = index"
                  @click="handleSelect(option)"
                >
                  <span class="base-select-dropdown__option-main">
                    <slot name="option" :option="option" :selected="isSelected(option)">
                      <span class="base-select-dropdown__option-label">{{ option.label }}</span>
                      <span v-if="option.description" class="base-select-dropdown__option-desc">
                        {{ option.description }}
                      </span>
                    </slot>
                  </span>
                  <base-icon
                    v-if="isSelected(option)"
                    icon="Check"
                    :size="14"
                    class="base-select-dropdown__check"
                    aria-hidden="true"
                  />
                </div>
              </template>
              <div v-else class="base-select-dropdown__empty">
                <slot name="empty" :close="closeDropdown">{{ props.emptyText }}</slot>
              </div>
            </div>
          </base-scrollbar>

          <div v-if="$slots.footer" class="base-select-dropdown__footer">
            <slot name="footer" :close="closeDropdown" />
          </div>
        </div>
      </transition>
    </teleport>
  </div>
</template>

<script setup lang="ts">
import type { CSSProperties } from 'vue';

import type BaseScrollbar from '@/components/base/base-scrollbar/index.vue';
import { useClickOutside, useEscapeStack, useZIndex } from '@/composables';
import type { SelectOption, SelectValue } from '@/types';

const modelValue = defineModel<SelectValue>({ default: null });

/**
 * 父组件传入的展示与交互参数
 */
interface Props {
  /**
   * 按显示顺序排列的选项
   */
  options: readonly SelectOption[];

  /**
   * 未选择时的提示
   */
  placeholder?: string;

  /**
   * 控件的尺寸规格
   */
  size?: 'sm' | 'md';

  /**
   * 选框的外观变体
   */
  variant?: 'default' | 'ghost';

  /**
   * 是否禁止交互
   */
  disabled?: boolean;

  /**
   * 是否允许一键清空
   */
  clearable?: boolean;

  /**
   * 是否允许输入文字筛选
   */
  filterable?: boolean;

  /**
   * 筛选输入框的占位文案
   */
  filterPlaceholder?: string;

  /**
   * 筛选无匹配项时的提示
   */
  emptyText?: string;

  /**
   * 内容视口允许的最大高度
   */
  maxHeight?: number;

  /**
   * 下拉层最小宽度
   */
  dropdownMinWidth?: number;

  /**
   * 相对触发元素的浮层位置
   */
  placement?: 'auto' | 'top' | 'bottom';

  /**
   * 读屏使用的控件名称
   */
  ariaLabel?: string;
}

const props = withDefaults(defineProps<Props>(), {
  placeholder: '请选择',
  size: 'md',
  variant: 'default',
  disabled: false,
  clearable: false,
  filterable: false,
  filterPlaceholder: '搜索选项…',
  emptyText: '暂无可选项',
  maxHeight: 240,
  dropdownMinWidth: undefined,
  placement: 'auto',
  ariaLabel: undefined,
});

/**
 * 对外通知的事件及参数顺序
 */
interface Emits {
  /**
   * 选项值改变
   */
  change: [value: SelectValue, option: SelectOption | null];

  /**
   * 清空当前选择
   */
  clear: [];

  /**
   * 下拉层显示状态改变
   */
  visibleChange: [visible: boolean];
}

const emits = defineEmits<Emits>();

const { nextZIndex } = useZIndex();

const listboxId = `base-select-listbox-${useId()}`;
const triggerWrapRef = useTemplateRef<HTMLDivElement>('triggerWrapRef');
const triggerRef = useTemplateRef<HTMLDivElement>('triggerRef');
const dropdownRef = useTemplateRef<HTMLDivElement>('dropdownRef');
const searchInputRef = useTemplateRef<HTMLInputElement>('searchInputRef');
const scrollbarRef = useTemplateRef<InstanceType<typeof BaseScrollbar>>('scrollbarRef');

const isOpen = ref(false);
const isOpenUpward = ref(false);
const keyword = ref('');
const activeIndex = ref(-1);
const dropdownZIndex = ref(0);
const dropdownStyle = ref<CSSProperties>({});

const selectedOption = computed<SelectOption | null>(() => {
  return props.options.find((option) => option.value === modelValue.value) ?? null;
});

const filteredOptions = computed<SelectOption[]>(() => {
  const query = keyword.value.trim().toLowerCase();
  if (!props.filterable || !query) {
    return [...props.options];
  }

  return props.options.filter(
    (option) =>
      option.label.toLowerCase().includes(query) ||
      Boolean(option.description?.toLowerCase().includes(query)) ||
      Boolean(option.group?.toLowerCase().includes(query))
  );
});

const shouldShowClearButton = computed<boolean>(() => {
  return Boolean(props.clearable && !props.disabled && selectedOption.value);
});

const isSelected = (option: SelectOption): boolean => option.value === modelValue.value;

const updateDropdownPosition = (): void => {
  const triggerEl = triggerWrapRef.value;
  if (!triggerEl) {
    return;
  }

  const rect = triggerEl.getBoundingClientRect();
  const estimatedHeight = Math.min(props.maxHeight + (props.filterable ? 48 : 16), 320);
  const spaceBelow = window.innerHeight - rect.bottom;
  const openUpward =
    props.placement === 'top' || (props.placement === 'auto' && spaceBelow < estimatedHeight && rect.top > spaceBelow);

  isOpenUpward.value = openUpward;
  const minWidth = Math.max(rect.width, props.dropdownMinWidth ?? 0);
  const clampedLeft = Math.min(rect.left, Math.max(8, window.innerWidth - minWidth - 8));

  dropdownStyle.value = {
    position: 'fixed',
    left: `${clampedLeft}px`,
    minWidth: `${minWidth}px`,
    maxWidth: `${Math.max(minWidth, window.innerWidth - 16)}px`,
    zIndex: `calc(var(--z-overlay-stack) + ${dropdownZIndex.value})`,
    ...(openUpward ? { bottom: `${window.innerHeight - rect.top + 6}px` } : { top: `${rect.bottom + 6}px` }),
  };
};

const closeDropdown = (shouldRestoreFocus = false): void => {
  if (!isOpen.value) {
    return;
  }

  isOpen.value = false;
  keyword.value = '';
  activeIndex.value = -1;
  emits('visibleChange', false);
  if (shouldRestoreFocus) {
    triggerRef.value?.focus({ preventScroll: true });
  }
};

const openDropdown = (): void => {
  if (props.disabled || isOpen.value) {
    return;
  }

  dropdownZIndex.value = nextZIndex();
  isOpen.value = true;
  activeIndex.value = filteredOptions.value.findIndex((item) => isSelected(item) && !item.disabled);
  updateDropdownPosition();
  emits('visibleChange', true);

  void nextTick(() => {
    scrollbarRef.value?.update();
    if (props.filterable) {
      searchInputRef.value?.focus();
    }
  });
};

const handleToggle = (): void => {
  if (isOpen.value) {
    closeDropdown();
  } else {
    openDropdown();
  }
};

const handleSelect = (option: SelectOption): void => {
  if (option.disabled) {
    return;
  }

  const isChanged = option.value !== modelValue.value;
  modelValue.value = option.value;
  if (isChanged) {
    emits('change', option.value, option);
  }
  closeDropdown(true);
};

const handleClear = (): void => {
  if (props.disabled) {
    return;
  }

  modelValue.value = null;
  emits('change', null, null);
  emits('clear');
  closeDropdown(true);
};

const moveActiveIndex = (step: 1 | -1): void => {
  const list = filteredOptions.value;
  if (list.length === 0) {
    activeIndex.value = -1;
    return;
  }

  let cursor = activeIndex.value;
  for (let i = 0; i < list.length; i += 1) {
    cursor = (cursor + step + list.length) % list.length;
    if (!list[cursor]?.disabled) {
      activeIndex.value = cursor;
      return;
    }
  }
};

const handleTriggerKeydown = (event: KeyboardEvent): void => {
  if (props.disabled) {
    return;
  }

  if (!isOpen.value && (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault();
    openDropdown();
    return;
  }

  if (event.key === 'ArrowDown') {
    event.preventDefault();
    if (!isOpen.value) {
      openDropdown();
      return;
    }
    moveActiveIndex(1);
    return;
  }

  if (event.key === 'ArrowUp') {
    event.preventDefault();
    if (!isOpen.value) {
      openDropdown();
      return;
    }
    moveActiveIndex(-1);
    return;
  }

  if (event.key === 'Enter' && isOpen.value) {
    const targetOption = filteredOptions.value[activeIndex.value];
    if (targetOption && !targetOption.disabled) {
      event.preventDefault();
      handleSelect(targetOption);
    }
  }
};

const handleViewportChange = (): void => {
  if (isOpen.value) {
    updateDropdownPosition();
  }
};

const focus = (): void => {
  triggerRef.value?.focus();
};

useEscapeStack(isOpen, () => closeDropdown(true));
useClickOutside(
  () => [triggerWrapRef.value, dropdownRef.value],
  isOpen,
  () => closeDropdown(false)
);

watch(isOpen, (opened) => {
  if (typeof window === 'undefined') {
    return;
  }

  if (opened) {
    window.addEventListener('resize', handleViewportChange);
    window.addEventListener('scroll', handleViewportChange, true);
  } else {
    window.removeEventListener('resize', handleViewportChange);
    window.removeEventListener('scroll', handleViewportChange, true);
  }
});

watch(filteredOptions, () => {
  if (!isOpen.value) {
    return;
  }
  activeIndex.value = filteredOptions.value.findIndex((item) => !item.disabled);
  void nextTick(() => {
    scrollbarRef.value?.update();
  });
});

onBeforeUnmount(() => {
  if (typeof window !== 'undefined') {
    window.removeEventListener('resize', handleViewportChange);
    window.removeEventListener('scroll', handleViewportChange, true);
  }
});

defineExpose({
  open: openDropdown,
  close: closeDropdown,
  focus,
});
</script>

<style lang="scss" src="./index.scss" scoped></style>
