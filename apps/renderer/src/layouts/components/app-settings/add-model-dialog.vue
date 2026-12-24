<template>
  <base-dialog v-model="visible" title="新增模型" :width="560" align-center @closed="handleReset">
    <form id="add-model" class="model-form" @submit.prevent="handleSubmit">
      <div class="model-form__pair">
        <div class="model-form__field">
          服务商
          <base-select
            :model-value="preset.id"
            :options="providerOptions"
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
          <base-input v-model="draft.label" maxlength="60" placeholder="选填，默认使用模型 ID" />
        </label>
      </div>

      <label class="model-form__field">
        模型 ID
        <base-input v-model="draft.model" maxlength="120" placeholder="填写服务商提供的模型 ID" />
      </label>

      <label class="model-form__field">
        接口地址（Base URL）
        <base-input v-model="draft.baseUrl" placeholder="https://api.example.com/v1" />
      </label>

      <label v-if="preset.requiresKey" class="model-form__field">
        API Key
        <base-input
          :key="preset.id"
          v-model="draft.apiKey"
          type="password"
          show-password
          autocomplete="off"
          placeholder="可稍后填写演示密钥，请勿输入真实密钥"
        />
      </label>

      <div class="model-form__field">
        网络代理
        <base-segmented
          class="model-form__proxy"
          :model-value="draft.proxyMode"
          :options="props.proxyOptions"
          aria-label="新增模型代理策略"
          @update:model-value="handleSelectProxy"
        />
      </div>

      <label v-if="draft.proxyMode === 'custom'" class="model-form__field">
        独立代理地址
        <base-input v-model="draft.customProxyUrl" placeholder="http://127.0.0.1:7897" />
      </label>

      <p v-if="errorMessage" role="alert" class="model-form__error">{{ errorMessage }}</p>
    </form>

    <template #footer>
      <base-button variant="ghost" @click="visible = false">取消</base-button>
      <base-button variant="primary" type="submit" form="add-model">保存模型</base-button>
    </template>
  </base-dialog>
</template>

<script setup lang="ts">
import ProviderLogo from '@/components/business/provider-logo/index.vue';
import { useSettingsStore } from '@/stores';
import type { AddLlmModelInput, LlmPresetId, LlmProviderId, ProxyMode, SegmentedOption, SelectValue } from '@/types';

/**
 * 父组件传入的展示与交互参数
 */
interface Props {
  /**
   * 从首次添加快捷卡或自定义入口传入的预选服务商
   */
  initialPreset?: LlmPresetId;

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
  created: [id: LlmProviderId];
}

const props = defineProps<Props>();
const emits = defineEmits<Emits>();
const visible = defineModel<boolean>({ required: true });

const settings = useSettingsStore();
const providerOptions = settings.llmPresets.map(({ id, label }) => ({ value: id, label }));
const preset = ref(settings.llmPresets[0]);
const errorMessage = ref('');

const createDraftForPreset = (target: (typeof settings.llmPresets)[number]): AddLlmModelInput => ({
  label: '',
  model: target.model,
  baseUrl: target.id === 'custom' ? '' : target.baseUrl,
  apiKey: '',
  proxyMode: target.proxyMode,
  customProxyUrl: '',
});

const draft = ref<AddLlmModelInput>(createDraftForPreset(preset.value));

const handleSelectPreset = (id: SelectValue): void => {
  const next = settings.llmPresets.find((item) => item.id === id);
  if (!next || next.id === preset.value.id) return;
  preset.value = next;
  // 切换服务商时保留已填显示名称，重新填入预设模型和地址，并清空先前密钥与独立代理。
  draft.value = { ...createDraftForPreset(next), label: draft.value.label };
  errorMessage.value = '';
};

const handleSelectProxy = (mode: ProxyMode | null): void => {
  if (mode) draft.value.proxyMode = mode;
};

const handleReset = (): void => {
  preset.value = settings.llmPresets[0];
  draft.value = createDraftForPreset(preset.value);
  errorMessage.value = '';
};

watch(visible, (open) => {
  if (!open) return;
  const target = settings.llmPresets.find((item) => item.id === props.initialPreset) ?? settings.llmPresets[0];
  preset.value = target;
  draft.value = createDraftForPreset(target);
  errorMessage.value = '';
});

const handleSubmit = (): void => {
  try {
    const id = settings.addLlmModel(preset.value.id, draft.value);
    emits('created', id);
    visible.value = false;
  } catch (reason) {
    errorMessage.value = reason instanceof Error ? reason.message : '模型保存失败';
  }
};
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

  &__error {
    font-size: var(--font-size-md);
    color: var(--color-danger);
  }
}
</style>
