<template>
  <button
    v-if="!activeModel || modelOptions.length === 0"
    type="button"
    class="chat-model-empty"
    :disabled="props.disabled"
    aria-label="前往配置模型"
    title="前往设置添加或配置聊天模型"
    @click="handleOpenModelSettings"
  >
    <base-icon icon="Cpu" :size="14" aria-hidden="true" />
    <span>前往配置模型</span>
  </button>

  <base-select
    v-else
    class="chat-model"
    :disabled="props.disabled"
    size="sm"
    variant="ghost"
    placement="top"
    aria-label="聊天模型"
    :options="modelOptions"
    :dropdown-min-width="240"
    :model-value="activeModelId"
    @update:model-value="handleChange"
  >
    <template #selected="{ option }">
      <span class="chat-model__name" :title="option.label">
        <provider-logo :provider="resolveProvider(option.value)" />
        <span>{{ option.label }}</span>
      </span>
    </template>
    <template #option="{ option }">
      <span class="chat-model__name">
        <provider-logo :provider="resolveProvider(option.value)" />
        <span>{{ option.label }}</span>
      </span>
      <span v-if="option.description" class="chat-model__id">{{ option.description }}</span>
    </template>
    <template #footer="{ close }">
      <button type="button" class="chat-model__manage" @click="handleManageModels(close)">
        <base-icon icon="Settings" :size="13" aria-hidden="true" />
        <span>管理模型…</span>
      </button>
    </template>
  </base-select>
</template>

<script setup lang="ts">
import ProviderLogo from '@/components/business/provider-logo/index.vue';
import { toast } from '@/composables';
import { useAppStore, useSettingsStore } from '@/stores';

/**
 * 聊天模型紧凑选择器入参
 */
interface Props {
  /**
   * 是否禁用模型切换交互
   */
  disabled?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  disabled: false,
});

const appStore = useAppStore();
const settings = useSettingsStore();
const { models, activeModel, activeModelId, modelOptions } = storeToRefs(settings);

const resolveProvider = (id: unknown): string => models.value.find((item) => item.id === id)?.provider ?? String(id);

const handleOpenModelSettings = (): void => {
  appStore.openSettings('models');
};

const handleManageModels = (close: () => void): void => {
  close();
  appStore.openSettings('models');
};

const handleChange = async (id: unknown): Promise<void> => {
  if (typeof id !== 'string' || !id || id === activeModelId.value) {
    return;
  }

  try {
    await settings.activateModel(id);
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : '切换聊天模型失败，请重试。';
    toast.error(message);
  }
};
</script>

<style lang="scss" src="./index.scss" scoped></style>
