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
        <base-button v-if="isEditing" size="sm" variant="ghost" :disabled="isSaving" @click="cancelEdit">
          取消
        </base-button>
        <base-button
          size="sm"
          :variant="canSave ? 'primary' : 'secondary'"
          :disabled="!canSave"
          :loading="isSaving"
          @click="handleSave"
        >
          保存
        </base-button>
      </div>
    </header>

    <details class="speech-panel__guide">
      <summary>如何获取千问 API Key 和业务空间 ID？</summary>
      <ol>
        <li>进入阿里云百炼，选择中国内地（北京），在目标业务空间开通所需的语音模型。</li>
        <li>
          按<a :href="SPEECH_SETUP_LINKS.qwenKey" target="_blank" rel="noopener noreferrer">创建 API Key 指引</a
          >获取密钥，确保它能访问该空间。
        </li>
        <li>
          按<a :href="SPEECH_SETUP_LINKS.workspace" target="_blank" rel="noopener noreferrer">业务空间 ID 指引</a
          >复制同一空间的 ID，填入下方并保存。点击「测试连通」检查配置。
        </li>
      </ol>
    </details>

    <dl v-if="isReadOnly" class="speech-panel__summary">
      <dt>业务空间 ID</dt>
      <dd>{{ speech.workspaceId }}</dd>
      <dt>API Key</dt>
      <dd aria-label="密钥已隐藏">••••••••</dd>
      <dt>网络代理</dt>
      <dd>
        {{ proxyLabel(speech.proxyMode) }}
        <span v-if="speech.proxyMode === 'custom'">{{ speech.customProxyUrl }}</span>
        <span v-else-if="speech.proxyMode === 'global'">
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
            :disabled="isSaving"
            aria-label="业务空间 ID"
            placeholder="输入阿里云百炼北京地域的业务空间 ID 或地址"
            @update:model-value="updateDraft({ workspaceId: $event })"
          />
        </label>

        <div class="speech-panel__field">
          <label for="speech-key">API Key</label>
          <base-input
            id="speech-key"
            :key="editSessionKey"
            :model-value="draft.apiKey"
            :disabled="isSaving"
            aria-label="API Key"
            type="password"
            show-password
            autocomplete="off"
            :placeholder="speech.hasKey ? '已安全保存（••••••••），留空保持现有密钥' : '输入百炼 API Key'"
            @update:model-value="updateDraft({ apiKey: $event })"
          />
          <p class="speech-panel__hint">密钥仅在保存时写入桌面安全存储，不向渲染层回显明文。</p>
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
            :disabled="isSaving"
            aria-label="代理策略"
            @update:model-value="setProxyMode"
          />
        </div>

        <label v-if="draft.proxyMode === 'custom'" class="speech-panel__field">
          独立代理地址
          <base-input
            :model-value="draft.customProxyUrl"
            :disabled="isSaving"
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
          {{ testMessage || '仅在手动点击后测试本次输入或已保存配置，不修改生效配置、不生成语音。' }}
        </p>
      </div>
      <base-button
        variant="secondary"
        size="sm"
        :disabled="isSaving"
        :loading="testStatus === 'testing'"
        @click="runConnectionTest"
      >
        测试连通
      </base-button>
    </div>
  </section>
  <ark-speech-panel :proxy-options="props.proxyOptions" />
</template>

<script setup lang="ts">
import { SPEECH_SETUP_LINKS } from '@foleystage/shared';
import { toast } from '@/composables';
import type { ProxyMode, SegmentedOption } from '@/types';

import { useSpeechDraft } from './composables/use-speech-draft';
import ArkSpeechPanel from './ark-speech-panel.vue';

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
  speech,
  isQwenReady,
  globalProxyUrl,
  isGlobalProxyValid,
  draft,
  isEditing,
  isSaving,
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

const handleSave = async (): Promise<void> => {
  try {
    await saveDraft();
    toast.success('语音配置已保存');
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '语音配置保存失败');
  }
};
</script>

<style lang="scss" src="./speech-panel.scss" scoped></style>
