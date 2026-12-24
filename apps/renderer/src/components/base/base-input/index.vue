<template>
  <span
    class="base-input"
    :class="[$attrs.class, `base-input--${props.size}`]"
    :style="$attrs.style as StyleValue"
    :data-invalid="props.invalid || undefined"
  >
    <span v-if="$slots.prefix" class="base-input__addon">
      <slot name="prefix" />
    </span>

    <input
      v-bind="getInputAttrs()"
      v-model="value"
      class="base-input__native"
      :type="props.showPassword && isPasswordVisible ? 'text' : props.type"
      :disabled="props.disabled"
      :readonly="props.readonly"
      :aria-invalid="props.invalid || undefined"
    />

    <base-button
      v-if="props.clearable && value && !props.disabled && !props.readonly"
      variant="icon"
      size="xs"
      aria-label="清空输入"
      @click="handleClear"
    >
      <base-icon icon="X" :size="13" aria-hidden="true" />
    </base-button>

    <base-button
      v-if="props.showPassword"
      variant="icon"
      size="xs"
      :disabled="props.disabled"
      :aria-label="isPasswordVisible ? '隐藏密码' : '显示密码'"
      @click="handleTogglePassword"
    >
      <base-icon :icon="isPasswordVisible ? 'EyeOff' : 'Eye'" :size="14" aria-hidden="true" />
    </base-button>

    <span v-if="$slots.suffix" class="base-input__addon">
      <slot name="suffix" />
    </span>
  </span>
</template>

<script setup lang="ts">
import type { StyleValue } from 'vue';

const value = defineModel<string>({ required: true });

/**
 * 父组件传入的展示与交互参数
 */
interface Props {
  /**
   * 控件的尺寸规格
   */
  size?: 'sm' | 'md';

  /**
   * 输入框原生语义类型
   */
  type?: 'text' | 'url' | 'password' | 'search';

  /**
   * 是否允许一键清空
   */
  clearable?: boolean;

  /**
   * 是否提供密码可见性切换
   */
  showPassword?: boolean;

  /**
   * 是否显示校验错误状态
   */
  invalid?: boolean;

  /**
   * 是否禁止交互
   */
  disabled?: boolean;

  /**
   * 是否允许选中但禁止编辑
   */
  readonly?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  size: 'md',
  type: 'text',
  clearable: false,
  showPassword: false,
  invalid: false,
  disabled: false,
  readonly: false,
});

defineOptions({ inheritAttrs: false });

const isPasswordVisible = ref(false);
const attrs = useAttrs();

const getInputAttrs = (): Record<string, unknown> =>
  Object.fromEntries(Object.entries(attrs).filter(([name]) => name !== 'class' && name !== 'style'));

const handleClear = (): void => {
  value.value = '';
};

const handleTogglePassword = (): void => {
  isPasswordVisible.value = !isPasswordVisible.value;
};
</script>

<style lang="scss" src="./index.scss" scoped></style>
