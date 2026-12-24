<template>
  <section v-if="showStarter" class="model-start" aria-labelledby="model-start-title">
    <header class="model-start__header">
      <h2 id="model-start-title">添加第一个聊天模型</h2>
      <base-button variant="secondary" size="sm" @click="handleOpenPreset('custom')">
        <base-icon icon="Plus" :size="15" aria-hidden="true" />
        自定义模型
      </base-button>
    </header>
    <div class="model-start__options">
      <button
        v-for="preset in starterPresets"
        :key="preset.id"
        type="button"
        class="model-start__option"
        @click="handleOpenPreset(preset.id)"
      >
        <provider-logo :provider="preset.id" :size="28" />
        <span class="model-start__name">
          {{ preset.label }}
          <span class="model-start__id" :title="preset.model">{{ preset.model.replace(/-\d{6}$/, '') }}</span>
        </span>
        <base-icon icon="Plus" :size="16" class="model-start__plus" aria-hidden="true" />
      </button>
    </div>
    <p class="model-start__hint">选择服务商后自动填入模型 ID 和接口地址。首个添加的模型将自动启用。</p>
  </section>

  <section v-else class="model-panel" aria-label="聊天模型">
    <div class="model-panel__sidebar">
      <base-scrollbar class="model-panel__scroll">
        <div
          class="model-panel__list"
          role="tablist"
          aria-label="模型配置"
          aria-orientation="vertical"
          @keydown="handleOptionNavigation"
        >
          <template v-for="group in groups" :key="group.title">
            <div v-if="group.items.length > 0" class="model-panel__group">{{ group.title }}</div>
            <button
              v-for="item in group.items"
              :id="'model-tab-' + item.id"
              :key="item.id"
              type="button"
              role="tab"
              class="model-panel__item"
              :aria-selected="current.id === item.id"
              :tabindex="current.id === item.id ? 0 : -1"
              aria-controls="model-config"
              :title="item.label"
              @click="selectedId = item.id"
            >
              <provider-logo :provider="item.presetId ?? item.id" :size="18" />
              <span class="model-panel__name">{{ item.label }}</span>
              <span
                v-if="item.id === activeLlmProviderId"
                class="model-panel__dot"
                role="img"
                title="启用中"
                aria-label="启用中"
              />
            </button>
          </template>
        </div>
      </base-scrollbar>
    </div>

    <div id="model-config" class="model-panel__config" role="tabpanel" :aria-labelledby="'model-tab-' + current.id">
      <header class="model-panel__head">
        <provider-logo :provider="current.presetId ?? current.id" :size="24" />
        <h2 class="model-panel__name" :title="current.label">{{ current.label }}</h2>
        <label
          class="model-panel__activation"
          :class="{ 'model-panel__activation--enabled': isActive }"
          :title="isActive ? '启用其他模型后，此模型会自动关闭' : '设为全局启用的聊天模型'"
        >
          {{ isActive ? '启用中' : '未启用' }}
          <base-switch
            class="model-panel__switch"
            :model-value="isActive"
            :disabled="isActive"
            :aria-label="'启用 ' + current.label"
            @update:model-value="handleActivate"
          />
        </label>
      </header>

      <h3 class="model-panel__title">基础配置</h3>
      <label class="model-panel__field">
        模型 ID
        <base-input
          :model-value="current.model"
          aria-label="模型 ID"
          placeholder="填写服务商提供的模型 ID"
          @update:model-value="updateLlmProvider(current.id, { model: $event })"
        />
      </label>

      <label class="model-panel__field">
        接口地址（Base URL）
        <base-input
          :model-value="current.baseUrl"
          aria-label="接口地址"
          placeholder="https://api.example.com/v1"
          @update:model-value="updateLlmProvider(current.id, { baseUrl: $event })"
        />
      </label>

      <div class="model-panel__field">
        <label for="model-key">API Key</label>
        <base-input
          id="model-key"
          :key="current.id"
          :model-value="current.apiKey"
          aria-label="API Key"
          type="password"
          show-password
          autocomplete="off"
          :placeholder="current.requiresKey ? '仅限演示密钥，不写入本地文件或存储' : '本机 Ollama 可留空'"
          @update:model-value="updateLlmProvider(current.id, { apiKey: $event })"
        />
      </div>

      <div class="model-panel__field">
        网络代理
        <base-segmented
          class="model-panel__proxy"
          :model-value="current.proxyMode"
          :options="props.proxyOptions"
          aria-label="代理策略"
          @update:model-value="handleChangeProxy"
        />
        <span
          v-if="current.proxyMode === 'global'"
          class="model-panel__hint"
          :class="{ 'model-panel__hint--error': !isGlobalProxyValid }"
        >
          {{ isGlobalProxyValid ? globalProxyUrl : '全局代理地址缺失或无效，请前往「网络代理」修正' }}
        </span>
        <base-input
          v-if="current.proxyMode === 'custom'"
          :model-value="current.customProxyUrl"
          aria-label="独立代理地址"
          placeholder="http://127.0.0.1:7897"
          @update:model-value="updateLlmProvider(current.id, { customProxyUrl: $event })"
        />
      </div>

      <footer class="model-panel__footer">
        <span
          role="status"
          class="model-panel__hint"
          :class="{
            'model-panel__hint--error': current.lastTestStatus === 'error',
            'model-panel__hint--ok': current.lastTestStatus === 'ok',
          }"
        >
          {{ current.lastTestMessage || '仅模拟检测，不发起真实云端请求' }}
        </span>
        <base-button v-if="current.presetId" size="sm" variant="ghost" @click="handleRemoveModel">
          <base-icon icon="Trash2" :size="14" aria-hidden="true" />
          移除
        </base-button>
        <base-button size="sm" :loading="current.lastTestStatus === 'testing'" @click="handleTestConnection">
          测试连通
        </base-button>
      </footer>
    </div>
  </section>

  <add-model-dialog
    v-model="adding"
    :initial-preset="initialPreset"
    :proxy-options="props.proxyOptions"
    @created="handleCreated"
  />
</template>

<script setup lang="ts">
import ProviderLogo from '@/components/business/provider-logo/index.vue';
import { confirmDialog, toast } from '@/composables';
import { useSettingsStore } from '@/stores';
import type { LlmPresetId, LlmProviderId, ProxyMode, SegmentedOption } from '@/types';
import { handleOptionNavigation } from '@/utils';
import AddModelDialog from './add-model-dialog.vue';

/**
 * 父组件传入的展示与交互参数
 */
interface Props {
  /**
   * 与语音服务共用的代理选项
   */
  proxyOptions: readonly SegmentedOption<ProxyMode>[];
}

const props = defineProps<Props>();
const adding = defineModel<boolean>('adding', { required: true });
const browsingPresets = defineModel<boolean>('browsingPresets', { required: true });

const settings = useSettingsStore();
const { llmProviders, activeLlmProviderId, activeLlmProvider, globalProxyUrl, isGlobalProxyValid, needsFirstModel } =
  storeToRefs(settings);
const { setActiveLlmProvider, updateLlmProvider, testLlmConnection, removeLlmModel } = settings;

const starterPresets = settings.llmPresets.filter((preset) => preset.id !== 'ollama' && preset.id !== 'custom');
const showStarter = computed<boolean>(() => needsFirstModel.value && !browsingPresets.value);

const initialPreset = ref<LlmPresetId | undefined>(undefined);
const selectedId = ref<LlmProviderId>(activeLlmProviderId.value);

const current = computed(() => settings.getLlmProvider(selectedId.value) ?? activeLlmProvider.value);
const isActive = computed(() => current.value.id === activeLlmProviderId.value);

const groups = computed(() => [
  { title: '我的模型', items: llmProviders.value.filter((item) => Boolean(item.presetId)) },
  { title: '预设服务商', items: llmProviders.value.filter((item) => !item.presetId) },
]);

const handleOpenPreset = (id: LlmPresetId): void => {
  initialPreset.value = id;
  adding.value = true;
};

const handleChangeProxy = (mode: ProxyMode | null): void => {
  if (mode) updateLlmProvider(current.value.id, { proxyMode: mode });
};

const handleActivate = (enabled: boolean): void => {
  if (!enabled || isActive.value) return;
  setActiveLlmProvider(current.value.id);
  toast.success(`已启用聊天模型：${current.value.label}`);
};

const handleCreated = (id: LlmProviderId): void => {
  browsingPresets.value = false;
  selectedId.value = id;
  toast.success(id === activeLlmProviderId.value ? '已添加并自动启用为当前聊天模型' : '模型已添加');
};

const handleTestConnection = (): void => {
  void testLlmConnection(current.value.id);
};

const handleRemoveModel = async (): Promise<void> => {
  const { id, label } = current.value;
  const confirmed = await confirmDialog({
    title: '移除模型',
    message: `确定移除「${label}」的本地配置吗？移除不会删除作品或历史对话。`,
    type: 'warning',
    confirmText: '确认移除',
  });
  if (!confirmed) return;
  removeLlmModel(id);
  selectedId.value = activeLlmProviderId.value;
  if (needsFirstModel.value) {
    browsingPresets.value = false;
  }
  toast.info(`已移除模型「${label}」`);
};

watch(adding, (isOpen) => {
  if (!isOpen) {
    initialPreset.value = undefined;
  }
});

const revealSelection = (): void => {
  document.getElementById(`model-tab-${selectedId.value}`)?.scrollIntoView({ block: 'nearest' });
};

onMounted(revealSelection);
watch([selectedId, showStarter], revealSelection, { flush: 'post' });
</script>

<style lang="scss" src="./model-panel.scss" scoped></style>
