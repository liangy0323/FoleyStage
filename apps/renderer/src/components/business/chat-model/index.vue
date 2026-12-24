<template>
  <base-select
    class="chat-model"
    size="sm"
    variant="ghost"
    placement="top"
    aria-label="聊天模型"
    :options="settings.modelOptions"
    :dropdown-min-width="240"
    :model-value="activeLlmProviderId"
    @update:model-value="handleChange"
  >
    <template #selected="{ option }">
      <span class="chat-model__name" :title="option.label">
        <provider-logo :provider="resolveProviderId(option.value)" />
        <span>{{ option.label }}</span>
      </span>
    </template>
    <template #option="{ option }">
      <span class="chat-model__name">
        <provider-logo :provider="resolveProviderId(option.value)" />
        <span>{{ option.label }}</span>
      </span>
      <span v-if="option.description" class="chat-model__id">{{ option.description }}</span>
    </template>
  </base-select>
</template>

<script setup lang="ts">
import ProviderLogo from '@/components/business/provider-logo/index.vue';
import { useSettingsStore } from '@/stores';

const settings = useSettingsStore();
const { llmProviders, activeLlmProviderId } = storeToRefs(settings);
const { setActiveLlmProvider } = settings;

const resolveProviderId = (id: unknown): string =>
  llmProviders.value.find((item) => item.id === id)?.presetId ?? String(id);

const handleChange = (id: unknown): void => {
  const provider = llmProviders.value.find((item) => item.id === id);
  if (provider) {
    setActiveLlmProvider(provider.id);
  }
};
</script>

<style lang="scss" scoped>
.chat-model {
  &.base-select {
    flex: 0 1 auto;
    width: max-content;
    max-width: calc(100% - 80px);
    min-width: 0;
  }

  &__name {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  &__name > span:last-child,
  &__id {
    white-space: nowrap;
    text-overflow: ellipsis;
    overflow: hidden;
  }

  &__id {
    padding-left: 24px;
    font-size: var(--font-size-xs);
    color: var(--text-secondary);
  }
}
</style>
