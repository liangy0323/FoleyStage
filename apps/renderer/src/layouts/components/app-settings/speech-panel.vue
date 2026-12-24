<template>
  <section class="speech-panel" aria-label="百炼千问">
    <header class="speech-panel__row">
      <div>
        <h2 class="speech-panel__heading">
          百炼千问
          <span class="speech-panel__state" :class="{ 'speech-panel__state--ready': isQwenReady }">
            {{ isQwenReady ? '已配置' : '待配置' }}
          </span>
        </h2>
        <p class="speech-panel__hint">阿里云百炼 · 北京</p>
      </div>

      <base-button v-if="isReadOnly" size="sm" variant="secondary" @click="startEdit">编辑</base-button>
      <div v-else class="speech-panel__actions">
        <span v-if="isEditing && isDirty" class="speech-panel__state">未保存</span>
        <base-button v-if="isEditing" size="sm" variant="ghost" @click="cancelEdit">取消</base-button>
        <base-button size="sm" :variant="canSave ? 'primary' : 'secondary'" :disabled="!canSave" @click="handleSave">
          保存
        </base-button>
      </div>
    </header>

    <dl v-if="isReadOnly" class="speech-panel__summary">
      <dt>业务空间 ID</dt>
      <dd>{{ qwenTts.workspaceId }}</dd>
      <dt>API Key</dt>
      <dd aria-label="密钥已隐藏">••••••••</dd>
      <dt>网络代理</dt>
      <dd>
        {{ proxyLabel(qwenTts.proxyMode) }}
        <span v-if="qwenTts.proxyMode === 'custom'">{{ qwenTts.customProxyUrl }}</span>
        <span v-else-if="qwenTts.proxyMode === 'global'">
          {{ isGlobalProxyValid ? globalProxyUrl : '（全局代理地址无效）' }}
        </span>
      </dd>
    </dl>

    <template v-else>
      <div class="speech-panel__fields">
        <label class="speech-panel__field">
          业务空间 ID
          <base-input
            :model-value="draft.workspaceId"
            aria-label="业务空间 ID"
            placeholder="输入阿里云百炼北京地域的业务空间 ID"
            @update:model-value="updateDraft({ workspaceId: $event })"
          />
        </label>

        <div class="speech-panel__field">
          <label for="speech-key">API Key</label>
          <base-input
            id="speech-key"
            :key="editSessionKey"
            :model-value="draft.apiKey"
            aria-label="API Key"
            type="password"
            show-password
            autocomplete="off"
            placeholder="输入演示密钥，不写入本地文件或存储"
            @update:model-value="updateDraft({ apiKey: $event })"
          />
          <p class="speech-panel__hint">演示密钥仅保存在当前内存会话中，请勿输入真实密钥。</p>
        </div>
      </div>

      <div class="speech-panel__fields">
        <div class="speech-panel__row">
          <div>
            网络代理
            <p
              class="speech-panel__hint"
              :class="{ 'speech-panel__hint--error': draft.proxyMode === 'global' && !isGlobalProxyValid }"
            >
              {{
                draft.proxyMode === 'global'
                  ? isGlobalProxyValid
                    ? globalProxyUrl
                    : '全局代理地址缺失或无效，请前往「网络代理」修正'
                  : '仅对百炼千问语音服务生效'
              }}
            </p>
          </div>
          <base-segmented
            :model-value="draft.proxyMode"
            :options="props.proxyOptions"
            aria-label="代理策略"
            @update:model-value="setProxyMode"
          />
        </div>

        <label v-if="draft.proxyMode === 'custom'" class="speech-panel__field">
          独立代理地址
          <base-input
            :model-value="draft.customProxyUrl"
            aria-label="独立代理地址"
            placeholder="http://127.0.0.1:7897"
            @update:model-value="updateDraft({ customProxyUrl: $event })"
          />
        </label>
      </div>
    </template>

    <div class="speech-panel__row">
      <div>
        连通性测试
        <p
          class="speech-panel__hint"
          role="status"
          :class="{
            'speech-panel__hint--error': testStatus === 'error',
            'speech-panel__hint--ok': testStatus === 'ok',
          }"
        >
          {{ testMessage || '仅检查本次输入，不保存配置、不请求云端、不生成语音。' }}
        </p>
      </div>
      <base-button variant="secondary" size="sm" :loading="testStatus === 'testing'" @click="runConnectionTest">
        测试连通
      </base-button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { toast } from '@/composables';
import type { ProxyMode, SegmentedOption } from '@/types';
import { useSpeechDraft } from './composables/use-speech-draft';

/**
 * 父组件传入的展示与交互参数
 */
interface Props {
  /**
   * 与聊天模型共用的代理选项
   */
  proxyOptions: readonly SegmentedOption<ProxyMode>[];
}

const props = defineProps<Props>();

const {
  qwenTts,
  isQwenReady,
  globalProxyUrl,
  isGlobalProxyValid,
  draft,
  isEditing,
  editSessionKey,
  isReadOnly,
  isDirty,
  canSave,
  testStatus,
  testMessage,
  startEdit,
  updateDraft,
  setProxyMode,
  cancelEdit,
  saveDraft,
  runConnectionTest,
} = useSpeechDraft();

const proxyLabel = (mode: ProxyMode): string =>
  props.proxyOptions.find((option) => option.value === mode)?.label ?? mode;

const handleSave = (): void => {
  try {
    saveDraft();
    toast.success('语音配置已保存（仅当前会话有效）');
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '语音配置保存失败');
  }
};
</script>

<style lang="scss" src="./speech-panel.scss" scoped></style>
