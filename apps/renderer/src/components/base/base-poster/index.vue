<template>
  <div class="base-poster" :style="{ aspectRatio }">
    <img :src="imageSrc" :alt="props.alt" loading="lazy" draggable="false" @error="hasFailed = true" />
    <slot />
  </div>
</template>

<script setup lang="ts">
import { randomBuiltinAvatar } from '@/utils';

/**
 * 父组件传入的展示与交互参数
 */
interface Props {
  /**
   * 待加载的封面地址
   */
  src?: string;

  /**
   * 图片无法显示时的替代文本
   */
  alt?: string;

  /**
   * 原图缺失或加载失败时显示的封面，缺省时从内置水彩头像中随机选取
   */
  fallback?: string;

  /**
   * 封面宽高比，默认正方形。支持数值、16 / 9 或 16:9
   */
  aspectRatio?: string | number;
}

const props = withDefaults(defineProps<Props>(), { alt: '', aspectRatio: '1 / 1' });

const defaultFallback = randomBuiltinAvatar();
const hasFailed = ref(false);
const aspectRatio = computed(() => String(props.aspectRatio).replace(':', '/'));
const imageSrc = computed(() => (props.src && !hasFailed.value ? props.src : props.fallback || defaultFallback));

watch(
  () => props.src,
  () => {
    hasFailed.value = false;
  }
);
</script>

<style lang="scss" scoped>
.base-poster {
  position: relative;
  overflow: hidden;
  border-radius: var(--poster-radius, var(--radius-md));

  img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    transition: transform 400ms var(--ease-out);
  }

  &::after {
    content: '';
    position: absolute;
    inset: 0;
    border-radius: inherit;
    box-shadow: var(--shadow-poster);
    pointer-events: none;
  }

  @media (prefers-reduced-motion: no-preference) {
    &:hover img {
      transform: scale(1.035);
    }
  }
}
</style>
