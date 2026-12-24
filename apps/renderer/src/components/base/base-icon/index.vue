<template>
  <component
    :is="iconComponent"
    v-if="iconComponent"
    v-bind="$attrs"
    class="base-icon"
    :class="props.customClass"
    :size="props.size"
    :color="props.color"
    :stroke-width="props.strokeWidth"
    @click="emits('click', $event)"
  />
</template>

<script setup lang="ts">
import type { Component } from 'vue';

import { isLucideIconName, lucideIcons } from './icons';

/**
 * 父组件传入的展示与交互参数
 */
interface Props {
  /**
   * 已登记的 PascalCase 图标名，或由调用方直接传入的图标组件
   */
  icon: string | Component;

  /**
   * 图标宽高（px 或合法 SVG 尺寸）
   */
  size?: number | string;

  /**
   * 描边颜色，默认继承父级文本色
   */
  color?: string;

  /**
   * 描边粗细
   */
  strokeWidth?: number | string;

  /**
   * 额外样式类
   */
  customClass?: string;
}

const props = withDefaults(defineProps<Props>(), {
  size: 16,
  color: 'currentColor',
  strokeWidth: 1.85,
  customClass: '',
});

/**
 * 对外通知的事件及参数顺序
 */
interface Emits {
  /**
   * 转发点击事件
   */
  click: [event: MouseEvent];
}

const emits = defineEmits<Emits>();

defineOptions({ inheritAttrs: false });

const iconComponent = computed<Component | undefined>(() => {
  if (typeof props.icon !== 'string') {
    return props.icon;
  }
  return isLucideIconName(props.icon) ? lucideIcons[props.icon] : undefined;
});
</script>

<style lang="scss" scoped>
.base-icon {
  flex-shrink: 0;
  vertical-align: middle;
}
</style>
