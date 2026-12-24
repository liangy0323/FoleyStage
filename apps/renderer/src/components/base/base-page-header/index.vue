<template>
  <header class="base-page-header">
    <base-button
      v-if="props.backLabel"
      variant="icon"
      size="sm"
      :title="props.backLabel"
      :aria-label="props.backLabel"
      @click="emits('back')"
    >
      <base-icon icon="ChevronLeft" :size="16" aria-hidden="true" />
    </base-button>
    <slot>
      <span class="base-page-header__title" :title="props.title">{{ props.title }}</span>
      <span v-if="props.meta" class="base-page-header__meta u-tabular">{{ props.meta }}</span>
    </slot>
    <div v-if="$slots.actions" class="base-page-header__actions">
      <slot name="actions" />
    </div>
  </header>
</template>

<script setup lang="ts">
/**
 * 父组件传入的展示与交互参数
 */
interface Props {
  /**
   * 面向用户的标题
   */
  title?: string;

  /**
   * 标题右侧的辅助信息
   */
  meta?: string;

  /**
   * 返回按钮的可访问名称，省略时隐藏
   */
  backLabel?: string;
}

const props = defineProps<Props>();

/**
 * 对外通知的事件及参数顺序
 */
interface Emits {
  /**
   * 返回上一层
   */
  back: [];
}

const emits = defineEmits<Emits>();
</script>

<style lang="scss" scoped>
.base-page-header {
  display: flex;
  align-items: center;
  flex: none;
  gap: 10px;
  min-height: var(--layout-page-header-min-height);
  padding-block: var(--space-4);
  padding-inline: var(--page-header-padding, var(--space-6));
  background-color: var(--page-header-background, transparent);
  border-bottom: 1px solid var(--page-header-border, transparent);

  &__title,
  &__meta {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  &__title {
    font-size: var(--font-size-base);
    font-weight: 600;
    color: var(--text-primary);
  }

  &__meta {
    font-size: var(--font-size-sm);
    color: var(--text-secondary);
  }

  &__actions {
    display: flex;
    align-items: center;
    flex: none;
    gap: 8px;
    margin-left: auto;
  }
}
</style>
