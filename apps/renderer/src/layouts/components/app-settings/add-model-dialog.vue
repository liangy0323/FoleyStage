<template>
  <base-dialog
    v-model="visible"
    title="新增模型"
    :width="560"
    align-center
    :show-close="!isSubmitting"
    :close-on-click-modal="!isSubmitting"
    :close-on-press-escape="!isSubmitting"
    @closed="handleReset"
  >
    <form id="add-model" class="model-form" @submit.prevent="handleSubmit">
      <div class="model-form__pair">
        <div class="model-form__field">
          服务商
          <base-select
            :model-value="preset.provider"
            :options="providerOptions"
            :disabled="isSubmitting"
            aria-label="服务商"
            @update:model-value="handleSelectPreset"
          >
            <template #selected="{ option }">
              <span class="model-form__provider">
                <provider-logo :provider="String(option.value)" />
                {{ option.label }}
              </span>
            </template>
            <template #option="{ option }">
              <span class="model-form__provider">
                <provider-logo :provider="String(option.value)" />
                {{ option.label }}
              </span>
            </template>
          </base-select>
        </div>

        <label class="model-form__field">
          显示名称
          <base-input
            v-model="draft.label"
            maxlength="60"
            :disabled="isSubmitting"
            placeholder="选填，默认使用模型 ID"
          />
        </label>
      </div>

      <label class="model-form__field">
        模型 ID
        <base-input
          v-model="draft.model"
          maxlength="120"
          :disabled="isSubmitting"
          placeholder="填写服务商提供的模型 ID"
        />
        <span v-if="capabilitySummary" class="model-form__hint">{{ capabilitySummary }}</span>
      </label>

      <label class="model-form__field">
        接口地址（Base URL）
        <base-input v-model="draft.baseUrl" :disabled="isSubmitting" placeholder="https://api.example.com/v1" />
      </label>

      <label v-if="preset.provider !== 'ollama'" class="model-form__field">
        API Key
        <base-input
          :key="preset.provider"
          v-model="draft.apiKey"
          type="password"
          show-password
          autocomplete="off"
          :disabled="isSubmitting"
          placeholder="可留空稍后补填，保存后经桌面安全存储加密"
        />
      </label>

      <div class="model-form__field">
        网络代理
        <base-segmented
          class="model-form__proxy"
          :model-value="draft.proxyMode"
          :options="props.proxyOptions"
          :disabled="isSubmitting"
          aria-label="新增模型代理策略"
          @update:model-value="handleSelectProxy"
        />
      </div>

      <label v-if="draft.proxyMode === 'custom'" class="model-form__field">
        独立代理地址
        <base-input v-model="draft.customProxyUrl" :disabled="isSubmitting" placeholder="http://127.0.0.1:7897" />
      </label>

      <p v-if="errorMessage" role="alert" class="model-form__error">{{ errorMessage }}</p>
    </form>

    <template #footer>
      <base-button variant="ghost" :disabled="isSubmitting" @click="visible = false">取消</base-button>
      <base-button variant="primary" type="submit" form="add-model" :loading="isSubmitting">保存模型</base-button>
    </template>
  </base-dialog>
</template>

<script setup lang="ts">
import { getThinkingCapability } from '@foleystage/shared';
import type { ModelProvider } from '@foleystage/shared';

import ProviderLogo from '@/components/business/provider-logo/index.vue';
import { THINKING_EFFORT_LABELS } from '@/constants';
import { useSettingsStore } from '@/stores';
import type { AddLlmModelInput, ProxyMode, SegmentedOption, SelectValue } from '@/types';

/**
 * 父组件传入的展示与交互参数
 */
interface Props {
  /**
   * 从首次添加快捷卡或自定义入口传入的预选服务商
   */
  initialPreset?: ModelProvider;

  /**
   * 与设置页共用的代理选项
   */
  proxyOptions: readonly SegmentedOption<ProxyMode>[];
}

/**
 * 对外通知的事件及参数顺序
 */
interface Emits {
  /**
   * 新增成功后定位到该模型配置
   */
  created: [id: string];
}

const props = defineProps<Props>();
const emits = defineEmits<Emits>();
const visible = defineModel<boolean>({ required: true });

const settings = useSettingsStore();
const providerOptions = settings.presetTemplates.map(({ provider, label }) => ({ value: provider, label }));
const preset = ref(settings.presetTemplates[0]);
const errorMessage = ref('');
const isSubmitting = ref(false);

const createDraftForPreset = (target: (typeof settings.presetTemplates)[number]): AddLlmModelInput => ({
  label: '',
  model: target.model,
  baseUrl: target.provider === 'custom' ? '' : target.baseUrl,
  apiKey: '',
  proxyMode: target.proxyMode,
  customProxyUrl: '',
});

const draft = ref<AddLlmModelInput>(createDraftForPreset(preset.value));

const capabilitySummary = computed<string>(() => {
  const cap = getThinkingCapability(preset.value.provider, draft.value.model);
  if (!cap.levels.length) return '';
  const labels = cap.levels.map((level) => THINKING_EFFORT_LABELS[level]).join(' / ');
  return `支持思考调节：${labels}`;
});

const handleSelectPreset = (id: SelectValue): void => {
  const next = settings.presetTemplates.find((item) => item.provider === id);
  if (!next || next.provider === preset.value.provider) return;
  preset.value = next;
  draft.value = { ...createDraftForPreset(next), label: draft.value.label };
  errorMessage.value = '';
};

const handleSelectProxy = (mode: ProxyMode | null): void => {
  if (mode) draft.value.proxyMode = mode;
};

const handleReset = (): void => {
  preset.value = settings.presetTemplates[0];
  draft.value = createDraftForPreset(preset.value);
  errorMessage.value = '';
  isSubmitting.value = false;
};

watch(visible, (open) => {
  if (!open) {
    draft.value.apiKey = '';
    return;
  }
  const target =
    settings.presetTemplates.find((item) => item.provider === props.initialPreset) ?? settings.presetTemplates[0];
  preset.value = target;
  draft.value = createDraftForPreset(target);
  errorMessage.value = '';
});

const handleSubmit = async (): Promise<void> => {
  if (isSubmitting.value) return;
  isSubmitting.value = true;
  errorMessage.value = '';
  try {
    const id = await settings.addModel(preset.value.provider, draft.value);
    draft.value.apiKey = '';
    emits('created', id);
    visible.value = false;
  } catch (reason) {
    errorMessage.value = reason instanceof Error ? reason.message : '模型保存失败';
  } finally {
    isSubmitting.value = false;
  }
};

onBeforeUnmount(() => {
  draft.value.apiKey = '';
});
</script>

<style lang="scss" scoped>
.model-form {
  display: grid;
  gap: 18px;

  &__pair {
    display: grid;
    grid-template-columns: 2fr 3fr;
    gap: 14px;
  }

  &__field {
    display: flex;
    flex-direction: column;
    min-width: 0;
    gap: 7px;
    font-size: var(--font-size-md);
    color: var(--text-secondary);
  }

  &__provider {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  &__proxy {
    align-self: flex-start;
  }

  &__hint {
    font-size: var(--font-size-xs);
    color: var(--text-muted);
  }

  &__error {
    font-size: var(--font-size-md);
    color: var(--color-danger);
  }
}
</style>
