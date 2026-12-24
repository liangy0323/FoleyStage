<template>
  <div class="base-empty" :class="`base-empty--${props.size}`" role="status">
    <div class="base-empty__visual" :style="{ width: visualWidth }" aria-hidden="true">
      <slot name="icon">
        <img :src="emptySoundstageImg" alt="" class="base-empty__img" draggable="false" />
      </slot>
    </div>

    <div class="base-empty__body">
      <p v-if="props.title || $slots.title" class="base-empty__title">
        <slot name="title">{{ props.title }}</slot>
      </p>
      <p v-if="props.description || $slots.description" class="base-empty__desc">
        <slot name="description">{{ props.description }}</slot>
      </p>
    </div>

    <div v-if="$slots.default" class="base-empty__actions">
      <slot />
    </div>
  </div>
</template>

<script setup lang="ts">
import emptySoundstageImg from '@/assets/images/home/empty-soundstage.webp';
import type { BaseEmptySize } from '@/types';

/**
 * 父组件传入的展示与交互参数
 */
interface Props {
  /**
   * 面向用户的标题
   */
  title?: string;

  /**
   * 补充说明文字
   */
  description?: string;

  /**
   * 控件的尺寸规格
   */
  size?: BaseEmptySize;

  /**
   * 数值按 px 处理，也可传入 CSS 宽度，图片高度由原始比例决定
   */
  imageWidth?: number | string;
}

const props = withDefaults(defineProps<Props>(), {
  title: '暂无内容',
  description: '',
  size: 'md',
});

const visualWidth = computed(() => (typeof props.imageWidth === 'number' ? `${props.imageWidth}px` : props.imageWidth));
</script>

<style lang="scss" src="./index.scss" scoped></style>
