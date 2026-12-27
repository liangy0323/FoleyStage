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
        :key="preset.provider"
        type="button"
        class="model-start__option"
        @click="handleOpenPreset(preset.provider)"
      >
        <provider-logo :provider="preset.provider" :size="28" />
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
              @click="handleSelectModel(item.id)"
            >
              <provider-logo :provider="item.provider" :size="18" />
              <span class="model-panel__name">{{ item.label }}</span>
              <span
                v-if="item.id === activeModelId"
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
        <provider-logo :provider="current.provider" :size="24" />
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
            :disabled="isActive || isSaving"
            :aria-label="'启用 ' + current.label"
            @update:model-value="handleActivate"
          />
        </label>
      </header>

      <h3 class="model-panel__title">基础配置</h3>
      <div class="model-panel__identity">
        <label class="model-panel__field">
          显示名称
          <base-input
            v-model="draft.label"
            aria-label="显示名称"
            maxlength="60"
            :disabled="isSaving"
            placeholder="选填，默认使用模型 ID"
          />
        </label>
        <label class="model-panel__field">
          模型 ID
          <base-input
            v-model="draft.model"
            aria-label="模型 ID"
            maxlength="120"
            :disabled="isSaving"
            placeholder="填写服务商提供的模型 ID"
          />
        </label>
      </div>

      <label class="model-panel__field">
        接口地址（Base URL）
        <base-input
          v-model="draft.baseUrl"
          aria-label="接口地址"
          :disabled="isSaving"
          placeholder="https://api.example.com/v1"
        />
      </label>

      <div v-if="current.provider !== 'ollama'" class="model-panel__field">
        <div class="model-panel__field-head">
          <label for="model-key">API Key</label>
          <span v-if="current.hasKey && !draft.clearKey" class="model-panel__key-badge">已安全保存（••••••••）</span>
          <span v-else-if="draft.clearKey" class="model-panel__key-badge model-panel__key-badge--warn">
            保存后清除已存密钥
          </span>
          <base-button
            v-if="current.hasKey && !draft.clearKey"
            size="xs"
            variant="ghost"
            :disabled="isSaving"
            @click="handleMarkClearKey"
          >
            清除密钥
          </base-button>
          <base-button
            v-else-if="draft.clearKey"
            size="xs"
            variant="ghost"
            :disabled="isSaving"
            @click="draft.clearKey = false"
          >
            撤销清除
          </base-button>
        </div>
        <base-input
          id="model-key"
          :key="`${current.id}-${keyInputResetToken}`"
          v-model="draft.apiKey"
          aria-label="API Key"
          type="password"
          show-password
          autocomplete="off"
          :disabled="isSaving"
          :placeholder="keyPlaceholder"
          @update:model-value="handleKeyInput"
        />
        <span v-if="needsKeyReauthHint" class="model-panel__hint model-panel__hint--error">
          接口地址已更改，保存前需重新填写 API Key 或点击「清除密钥」。
        </span>
      </div>
      <div v-else class="model-panel__field">
        <span>API Key</span>
        <span class="model-panel__hint">本机 Ollama 免密运行，无需填写 API Key。</span>
      </div>

      <div class="model-panel__field">
        网络代理
        <base-segmented
          class="model-panel__proxy"
          :model-value="draft.proxyMode"
          :options="props.proxyOptions"
          :disabled="isSaving"
          aria-label="代理策略"
          @update:model-value="handleChangeProxy"
        />
        <span
          v-if="draft.proxyMode === 'global'"
          class="model-panel__hint"
          :class="{ 'model-panel__hint--error': !isGlobalProxyValid }"
        >
          {{ isGlobalProxyValid ? globalProxyUrl : '全局代理地址缺失或无效，请前往「网络代理」修正' }}
        </span>
        <base-input
          v-if="draft.proxyMode === 'custom'"
          v-model="draft.customProxyUrl"
          aria-label="独立代理地址"
          :disabled="isSaving"
          placeholder="http://127.0.0.1:7897"
        />
      </div>

      <div v-if="draftCapability.levels.length > 0" class="model-panel__field">
        <div class="model-panel__field-head">
          <span>默认思考强度</span>
          <span v-if="defaultEffortLabel" class="model-panel__hint"> 模型参考默认：{{ defaultEffortLabel }} </span>
        </div>
        <base-segmented
          v-if="!isModelTextDirty"
          class="model-panel__proxy"
          :model-value="current.effort ?? 'default'"
          :options="effortSegmentedOptions"
          :disabled="isSaving"
          aria-label="默认思考强度"
          @update:model-value="handleChangeEffort"
        />
        <span v-else class="model-panel__hint"> 支持档位：{{ draftLevelsLabel }}（保存模型 ID 后可调整思考强度） </span>
      </div>

      <p v-if="saveError" role="alert" class="model-panel__hint model-panel__hint--error model-panel__error-line">
        {{ saveError }}
      </p>

      <footer class="model-panel__footer">
        <span
          role="status"
          class="model-panel__hint"
          :class="{
            'model-panel__result': !isDirty && (testState.status === 'ok' || testState.status === 'error'),
            'model-panel__hint--error': testState.status === 'error',
            'model-panel__hint--ok': testState.status === 'ok',
          }"
        >
          {{ footerStatusText }}
        </span>

        <base-button v-if="!current.preset" size="sm" variant="ghost" :disabled="isSaving" @click="handleRemoveModel">
          <base-icon icon="Trash2" :size="14" aria-hidden="true" />
          移除
        </base-button>

        <base-button v-if="isDirty" size="sm" variant="ghost" :disabled="isSaving" @click="handleCancelDraft">
          取消
        </base-button>

        <base-button
          v-if="isDirty"
          size="sm"
          variant="primary"
          :loading="isSaving"
          :disabled="!canSaveDraft"
          @click="handleSaveDraft"
        >
          保存修改
        </base-button>

        <base-button
          size="sm"
          :disabled="isDirty || isSaving"
          :loading="testState.status === 'testing'"
          @click="handleTestConnection"
        >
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
import { getThinkingCapability } from '@foleystage/shared';
import type { ChatModelSettings, ModelFields, ModelProvider, ThinkingEffort } from '@foleystage/shared';

import ProviderLogo from '@/components/business/provider-logo/index.vue';
import { confirmDialog, toast } from '@/composables';
import { THINKING_EFFORT_LABELS } from '@/constants';
import { useSettingsStore } from '@/stores';
import type { ModelEditDraft, ProxyMode, SegmentedOption } from '@/types';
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
const {
  models,
  personalModels,
  presetModels,
  activeModelId,
  activeModel,
  globalProxyUrl,
  isGlobalProxyValid,
  needsFirstModel,
} = storeToRefs(settings);

const starterPresets = settings.presetTemplates.filter((preset) => preset.provider !== 'custom');
const showStarter = computed<boolean>(() => needsFirstModel.value && !browsingPresets.value);

const initialPreset = ref<ModelProvider | undefined>(undefined);
const selectedId = ref<string>(activeModelId.value ?? models.value[0]?.id ?? 'deepseek');
const isSaving = ref(false);
const saveError = ref('');
const keyInputResetToken = ref(0);

const current = computed<ChatModelSettings>(
  () => settings.getModelById(selectedId.value) ?? activeModel.value ?? models.value[0]
);
const isActive = computed<boolean>(() => current.value.id === activeModelId.value);
const testState = computed(() => settings.getModelTestState(current.value.id));

const groups = computed(() => [
  { title: '我的模型', items: personalModels.value },
  { title: '预设服务商', items: presetModels.value },
]);

const createDraftFromModel = (item: ChatModelSettings): ModelEditDraft => ({
  label: item.label,
  model: item.model,
  baseUrl: item.baseUrl,
  apiKey: '',
  clearKey: false,
  proxyMode: item.proxyMode,
  customProxyUrl: item.customProxyUrl,
});

const draft = ref<ModelEditDraft>(createDraftFromModel(current.value));

const syncDraftFromCurrent = (): void => {
  draft.value = createDraftFromModel(current.value);
  saveError.value = '';
  keyInputResetToken.value += 1;
};

const draftCapability = computed(() => getThinkingCapability(current.value.provider, draft.value.model));
const defaultEffortLabel = computed<string>(() =>
  draftCapability.value.defaultLevel ? THINKING_EFFORT_LABELS[draftCapability.value.defaultLevel] : ''
);
const draftLevelsLabel = computed<string>(() =>
  draftCapability.value.levels.map((level) => THINKING_EFFORT_LABELS[level]).join(' / ')
);

const effortSegmentedOptions = computed<readonly SegmentedOption<string>[]>(() => [
  { value: 'default', label: '模型默认' },
  ...current.value.capability.levels.map((level) => ({
    value: level,
    label: THINKING_EFFORT_LABELS[level],
  })),
]);

const isModelTextDirty = computed<boolean>(() => draft.value.model.trim() !== current.value.model);
const isBaseUrlDirty = computed<boolean>(() => draft.value.baseUrl.trim() !== current.value.baseUrl);
const isDirty = computed<boolean>(
  () =>
    draft.value.label !== current.value.label ||
    draft.value.model !== current.value.model ||
    draft.value.baseUrl !== current.value.baseUrl ||
    draft.value.apiKey.trim().length > 0 ||
    draft.value.clearKey ||
    draft.value.proxyMode !== current.value.proxyMode ||
    (draft.value.proxyMode === 'custom' && draft.value.customProxyUrl !== current.value.customProxyUrl)
);

const needsKeyReauthHint = computed<boolean>(
  () =>
    current.value.provider !== 'ollama' &&
    isBaseUrlDirty.value &&
    current.value.hasKey &&
    !draft.value.apiKey.trim() &&
    !draft.value.clearKey
);

const canSaveDraft = computed<boolean>(
  () =>
    isDirty.value &&
    draft.value.model.trim().length > 0 &&
    draft.value.baseUrl.trim().length > 0 &&
    !needsKeyReauthHint.value
);

const keyPlaceholder = computed<string>(() => {
  if (draft.value.clearKey) return '已标记清除，输入新密钥可改为替换';
  if (current.value.hasKey) return '已安全保存，留空保持不变，输入新密钥即可替换';
  return '填写 API Key（经桌面安全存储加密保存）';
});

const footerStatusText = computed<string>(() => {
  if (isDirty.value) return '存在未保存修改，请先保存后再测试连通';
  if (testState.value.message) return testState.value.message;
  return '测试连通仅查询模型目录，不发起推理。';
});

const handleOpenPreset = (provider: ModelProvider): void => {
  initialPreset.value = provider;
  adding.value = true;
};

const handleSelectModel = (id: string): void => {
  if (id === selectedId.value) return;
  selectedId.value = id;
  syncDraftFromCurrent();
};

const handleMarkClearKey = (): void => {
  draft.value.clearKey = true;
  draft.value.apiKey = '';
  saveError.value = '';
};

const handleKeyInput = (value: string): void => {
  if (value.trim()) {
    draft.value.clearKey = false;
  }
  saveError.value = '';
};

const handleChangeProxy = (mode: ProxyMode | null): void => {
  if (mode) {
    draft.value.proxyMode = mode;
    saveError.value = '';
  }
};

const handleCancelDraft = (): void => {
  syncDraftFromCurrent();
};

const handleSaveDraft = async (): Promise<void> => {
  if (!canSaveDraft.value || isSaving.value) return;
  isSaving.value = true;
  saveError.value = '';

  const fields: Partial<ModelFields> = {
    model: draft.value.model.trim(),
    baseUrl: draft.value.baseUrl.trim(),
    proxyMode: draft.value.proxyMode,
    customProxyUrl: draft.value.proxyMode === 'custom' ? draft.value.customProxyUrl.trim() : '',
  };
  if (draft.value.label !== current.value.label) fields.label = draft.value.label.trim();

  // 已保存密钥只通过 hasKey 展示遮罩，未改动密钥时省略 apiKey，显式清空传空串。
  if (current.value.provider !== 'ollama') {
    const trimmedKey = draft.value.apiKey.trim();
    if (trimmedKey) {
      fields.apiKey = trimmedKey;
    } else if (draft.value.clearKey) {
      fields.apiKey = '';
    }
  }

  try {
    await settings.updateModel(current.value.id, fields);
    syncDraftFromCurrent();
    toast.success('模型配置已保存');
  } catch (error) {
    saveError.value = error instanceof Error ? error.message : '模型配置保存失败';
  } finally {
    isSaving.value = false;
  }
};

const handleActivate = async (enabled: boolean): Promise<void> => {
  if (!enabled || isActive.value || isSaving.value) return;
  try {
    await settings.activateModel(current.value.id);
    toast.success(`已启用聊天模型：${current.value.label}`);
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '切换模型失败');
  }
};

const handleChangeEffort = async (value: string | null): Promise<void> => {
  if (!value || isModelTextDirty.value) return;
  const nextEffort: ThinkingEffort | null = value === 'default' ? null : (value as ThinkingEffort);
  if (nextEffort === current.value.effort) return;
  try {
    await settings.setThinkingEffort(nextEffort, current.value.id);
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '更新思考强度失败');
  }
};

const handleCreated = (id: string): void => {
  browsingPresets.value = false;
  if (id) {
    selectedId.value = id;
    syncDraftFromCurrent();
  }
  toast.success(id === activeModelId.value ? '已添加并自动启用为当前聊天模型' : '模型已添加');
};

const handleTestConnection = (): void => {
  if (isDirty.value || isSaving.value) return;
  void settings.testModelConnection(current.value.id);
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
  try {
    await settings.removeModel(id);
    selectedId.value = activeModelId.value ?? models.value[0]?.id ?? 'deepseek';
    syncDraftFromCurrent();
    if (needsFirstModel.value) {
      browsingPresets.value = false;
    }
    toast.info(`已移除模型「${label}」`);
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '移除模型失败');
  }
};

watch(adding, (isOpen) => {
  if (!isOpen) {
    initialPreset.value = undefined;
  }
});

watch(
  () => current.value.id,
  () => {
    syncDraftFromCurrent();
  }
);

watch(activeModelId, (nextId) => {
  if (nextId && !settings.getModelById(selectedId.value)) {
    selectedId.value = nextId;
    syncDraftFromCurrent();
  }
});

const revealSelection = (): void => {
  document.getElementById(`model-tab-${selectedId.value}`)?.scrollIntoView({ block: 'nearest' });
};

onMounted(revealSelection);
onBeforeUnmount(() => {
  draft.value.apiKey = '';
});
watch([selectedId, showStarter], revealSelection, { flush: 'post' });
</script>

<style lang="scss" src="./model-panel.scss" scoped></style>
