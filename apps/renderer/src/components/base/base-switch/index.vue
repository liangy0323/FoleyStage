<template>
  <input
    :checked="isChecked"
    class="base-switch"
    type="checkbox"
    role="switch"
    :disabled="props.disabled"
    :aria-label="props.ariaLabel"
    @change="handleChange"
  />
</template>

<script setup lang="ts">
const isChecked = defineModel<boolean>({ required: true });

/**
 * 父组件传入的展示与交互参数
 */
interface Props {
  /**
   * 是否禁止交互
   */
  disabled?: boolean;

  /**
   * 读屏使用的控件名称
   */
  ariaLabel?: string;
}

const props = withDefaults(defineProps<Props>(), {
  disabled: false,
  ariaLabel: undefined,
});

const handleChange = (event: Event): void => {
  const input = event.currentTarget as HTMLInputElement;
  isChecked.value = input.checked;
  input.checked = isChecked.value;
};
</script>

<style lang="scss" scoped>
.base-switch {
  appearance: none;
  display: inline-grid;
  align-items: center;
  flex: none;
  width: 34px;
  height: 20px;
  margin: 0;
  padding: 2px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-pill);
  background-color: var(--bg-subtle);
  cursor: pointer;
  transition:
    background-color var(--duration-fast) ease,
    border-color var(--duration-fast) ease;

  &::before {
    content: '';
    width: 14px;
    height: 14px;
    border-radius: var(--radius-circle);
    background-color: var(--text-secondary);
    transition:
      transform var(--duration-fast) var(--ease-out),
      background-color var(--duration-fast) ease;
  }

  &:checked {
    border-color: var(--color-primary);
    background-color: var(--color-primary);

    &::before {
      background-color: var(--color-primary-contrast);
      transform: translateX(14px);
    }
  }

  &:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
}
</style>
