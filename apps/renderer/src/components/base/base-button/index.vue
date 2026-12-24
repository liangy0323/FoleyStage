<template>
  <button
    :type="props.type"
    class="base-button"
    :class="[`base-button--${props.variant}`, `base-button--${props.size}`]"
    :disabled="props.disabled || props.loading"
    :aria-busy="props.loading || undefined"
  >
    <base-loading v-if="props.loading" :size="13" color="currentColor" aria-hidden="true" />
    <slot />
  </button>
</template>

<script setup lang="ts">
/**
 * 父组件传入的展示与交互参数
 */
interface Props {
  /**
   * 原生按钮语义类型
   */
  type?: 'button' | 'submit' | 'reset';

  /**
   * 按钮的外观变体
   */
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'icon';

  /**
   * 控件的尺寸规格
   */
  size?: 'xs' | 'sm' | 'md';

  /**
   * 是否禁止交互
   */
  disabled?: boolean;

  /**
   * 是否显示处理中状态并防止重复提交
   */
  loading?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  type: 'button',
  variant: 'secondary',
  size: 'md',
  disabled: false,
  loading: false,
});
</script>

<style lang="scss" src="./index.scss" scoped></style>
