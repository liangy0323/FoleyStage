<template>
  <div class="settings-row">
    <div class="settings-row__label">
      <div>{{ props.label }}</div>
      <p v-if="props.description" class="settings-row__description">{{ props.description }}</p>
    </div>
    <div class="settings-row__control">
      <slot />
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 父组件传入的展示与交互参数
 */
interface Props {
  /**
   * 设置项名称
   */
  label: string;

  /**
   * 设置项的用途或当前状态说明
   */
  description?: string;
}

const props = defineProps<Props>();
</script>

<style lang="scss" scoped>
.settings-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
  min-height: clamp(58px, 8vh, 70px);
  padding: clamp(10px, 4vh - 18px, 18px) 0;
  border-top: 1px solid var(--border-subtle);

  &__label {
    font-size: var(--font-size-reading);
    font-weight: 500;
  }

  &__description {
    margin-top: 4px;
    font-size: var(--font-size-md);
    font-weight: 400;
    color: var(--text-secondary);
    overflow-wrap: anywhere;
  }

  &__control {
    display: flex;
    justify-content: flex-end;
    align-items: center;
    gap: 12px;
    flex: none;
    max-width: 64%;
  }

  @container (max-width: 700px) {
    flex-direction: column;
    align-items: stretch;
    gap: 10px;

    &__control {
      justify-content: flex-start;
      max-width: 100%;
      flex-wrap: wrap;
    }
  }
}
</style>
