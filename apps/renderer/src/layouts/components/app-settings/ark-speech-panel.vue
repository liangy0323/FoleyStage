<template>
  <section class="speech-panel" aria-label="火山方舟">
    <header class="speech-panel__row">
      <div>
        <h2 class="speech-panel__heading">
          火山方舟
          <span class="speech-panel__state" :class="{ 'speech-panel__state--ready': settings.isArkReady }">
            {{ settings.isArkReady ? '已配置' : '待配置' }}
          </span>
        </h2>
        <p class="speech-panel__hint">北京 · Seed-Audio 1.5 · 内置音色</p>
      </div>
      <div class="speech-panel__actions">
        <template v-if="editing">
          <base-button v-if="ark.hasKey" size="sm" variant="ghost" :disabled="busy" @click="reset">取消</base-button>
          <base-button size="sm" :disabled="!canSave" :loading="busy" @click="handleSave">保存</base-button>
        </template>
        <template v-else-if="!removing">
          <base-button size="sm" variant="ghost" :disabled="busy" @click="removing = true">删除密钥</base-button>
          <base-button size="sm" variant="secondary" :disabled="busy" @click="editing = true">编辑</base-button>
        </template>
      </div>
    </header>
    <details class="speech-panel__guide">
      <summary>如何获取火山 API Key 和 AK/SK？</summary>
      <ol>
        <li>
          进入<a :href="SPEECH_SETUP_LINKS.arkKey" target="_blank" rel="noopener noreferrer">火山方舟北京控制台</a
          >，为已开通 Seed-Audio 1.5 的项目创建 API Key，用于配音。
        </li>
        <li>
          进入<a :href="SPEECH_SETUP_LINKS.iam" target="_blank" rel="noopener noreferrer">访问控制 IAM</a
          >，选择子用户，授权豆包语音<a :href="SPEECH_SETUP_LINKS.speakers" target="_blank" rel="noopener noreferrer"
            >查询音色列表（ListSpeakers）</a
          >。只需查询权限。
        </li>
        <li>
          在该用户的「访问密钥」中创建并复制同一对 Access Key ID 和 Secret Access
          Key。请勿使用主账号密钥或把密钥发给他人。
        </li>
        <li>填好三项并保存后，会自动同步官方头像和试听。同步失败可点击「同步内置音色」重试，不会发起配音。</li>
      </ol>
    </details>
    <div v-if="editing" class="speech-panel__fields">
      <div class="speech-panel__field">
        <label for="ark-speech-key">方舟 API Key</label>
        <base-input
          id="ark-speech-key"
          v-model="apiKey"
          aria-label="方舟 API Key"
          type="password"
          autocomplete="off"
          :disabled="busy"
          :placeholder="ark.hasKey ? '留空保留现有密钥，输入新值替换' : '输入火山方舟北京地域 API Key'"
        />
        <p class="speech-panel__hint">用于方舟音频生成。以下 AK/SK 仅用于同步官方音色和试听，三项均在本机加密保存。</p>
      </div>
      <div class="speech-panel__field">
        <label for="ark-access-key">Access Key ID（AK）</label>
        <base-input
          id="ark-access-key"
          v-model="accessKeyId"
          aria-label="Access Key ID"
          type="password"
          autocomplete="off"
          :disabled="busy"
          :placeholder="ark.hasAccessKeys ? '留空保留原密钥对' : '输入子用户的 Access Key ID'"
        />
      </div>
      <div class="speech-panel__field">
        <label for="ark-secret-key">Secret Access Key（SK）</label>
        <base-input
          id="ark-secret-key"
          v-model="secretAccessKey"
          aria-label="Secret Access Key"
          type="password"
          autocomplete="off"
          :disabled="busy"
          :placeholder="ark.hasAccessKeys ? '更换时请同时填写 AK 和 SK' : '输入同一密钥对的 Secret Access Key'"
        />
        <p v-if="partialPair" class="speech-panel__hint speech-panel__hint--error">请同时填写 AK 和 SK。</p>
      </div>
      <div class="speech-panel__row">
        <div>
          网络代理
          <p
            v-if="proxyMode === 'global' && !settings.isGlobalProxyValid"
            class="speech-panel__hint speech-panel__hint--error"
          >
            请先配置全局代理地址
          </p>
        </div>
        <base-segmented
          :model-value="proxyMode"
          :options="props.proxyOptions"
          aria-label="方舟代理策略"
          :disabled="busy"
          @update:model-value="handleProxy"
        />
      </div>
      <label v-if="proxyMode === 'custom'" class="speech-panel__field">
        独立代理地址
        <base-input v-model="customProxyUrl" :disabled="busy" placeholder="http://127.0.0.1:7897" />
      </label>
    </div>
    <div v-else-if="removing" class="speech-panel__row">
      <p>删除本机火山 API Key、AK/SK 和同步记录？已保存的录音仍可播放。</p>
      <div class="speech-panel__actions">
        <base-button size="sm" variant="ghost" :disabled="busy" @click="removing = false">取消</base-button>
        <base-button size="sm" variant="secondary" :loading="busy" @click="handleRemove">确认删除</base-button>
      </div>
    </div>
    <template v-else>
      <dl class="speech-panel__summary">
        <dt>方舟 API Key</dt>
        <dd aria-label="方舟密钥已隐藏">••••••••</dd>
        <dt>访问密钥 AK/SK</dt>
        <dd>{{ ark.hasAccessKeys ? '已加密保存' : '未配置，请点击编辑补充' }}</dd>
        <dt>网络代理</dt>
        <dd>
          {{ props.proxyOptions.find((item) => item.value === ark.proxyMode)?.label }}
          <span v-if="ark.proxyMode === 'custom'">{{ ark.customProxyUrl }}</span>
        </dd>
      </dl>
      <div class="speech-panel__row">
        <div class="speech-panel__hint" role="status">
          <span v-if="syncing">正在同步火山官方头像和试听…</span>
          <template v-else>
            <span v-if="ark.catalogCount">
              已同步 {{ ark.catalogCount }} 个内置音色 · {{ ark.avatarCount }} 张官方头像 ·
              {{ ark.sampleCount }} 条官方试听
            </span>
            <span v-else-if="!arkSyncError">尚未同步内置音色，音色库检查未通过。</span>
            <p v-if="arkSyncError" class="speech-panel__hint--error">{{ arkSyncError }}</p>
          </template>
        </div>
        <base-button
          size="sm"
          variant="secondary"
          :loading="syncing"
          :disabled="busy || !ark.hasAccessKeys"
          @click="handleSync"
          >同步内置音色</base-button
        >
      </div>
      <div class="speech-panel__row">
        <p class="speech-panel__hint" role="status" :class="{ 'speech-panel__hint--error': check && !check.ok }">
          {{ check?.message || '仅检查本地密钥和代理配置，不向云端发送请求。' }}
        </p>
        <base-button size="sm" variant="secondary" :loading="busy && !syncing" :disabled="syncing" @click="handleCheck"
          >检查配置</base-button
        >
      </div>
    </template>
  </section>
</template>

<script setup lang="ts">
import { SPEECH_SETUP_LINKS } from '@foleystage/shared';
import { toast } from '@/composables';
import { useSettingsStore, useVoiceLibraryStore } from '@/stores';
import type { ConnectionTestResult, ProxyMode, SegmentedOption } from '@/types';

interface Props {
  proxyOptions: readonly SegmentedOption<ProxyMode>[];
}

const props = defineProps<Props>();
const settings = useSettingsStore();
const voiceStore = useVoiceLibraryStore();
const { ark } = storeToRefs(settings);
const editing = ref(!ark.value.hasKey);
const removing = ref(false);
const pending = ref(false);
const { arkSyncing: syncing, arkSyncError } = storeToRefs(voiceStore);
const busy = computed(() => pending.value || syncing.value);
const apiKey = ref('');
const accessKeyId = ref('');
const secretAccessKey = ref('');
const partialPair = computed(() => !!accessKeyId.value.trim() !== !!secretAccessKey.value.trim());
const proxyMode = ref(ark.value.proxyMode);
const customProxyUrl = ref(ark.value.customProxyUrl);
const check = ref<ConnectionTestResult | null>(null);
const canSave = computed(
  () =>
    !busy.value &&
    !partialPair.value &&
    (ark.value.hasAccessKeys || !!accessKeyId.value.trim()) &&
    (ark.value.hasKey || !!apiKey.value.trim()) &&
    (proxyMode.value !== 'global' || settings.isGlobalProxyValid) &&
    (proxyMode.value !== 'custom' || !!customProxyUrl.value.trim()) &&
    (!!apiKey.value.trim() ||
      !!accessKeyId.value.trim() ||
      proxyMode.value !== ark.value.proxyMode ||
      customProxyUrl.value !== ark.value.customProxyUrl)
);

const reset = (): void => {
  apiKey.value = '';
  accessKeyId.value = '';
  secretAccessKey.value = '';
  proxyMode.value = ark.value.proxyMode;
  customProxyUrl.value = ark.value.customProxyUrl;
  editing.value = !ark.value.hasKey;
  removing.value = false;
  check.value = null;
};

const handleProxy = (mode: ProxyMode | null): void => {
  if (mode) proxyMode.value = mode;
};

const update = async (remove: boolean): Promise<void> => {
  if (busy.value) return;
  pending.value = true;
  try {
    if (remove) await settings.removeArk();
    else
      await settings.saveArk({
        apiKey: apiKey.value.trim() || undefined,
        accessKeys: accessKeyId.value.trim()
          ? { accessKeyId: accessKeyId.value.trim(), secretAccessKey: secretAccessKey.value.trim() }
          : undefined,
        proxyMode: proxyMode.value,
        customProxyUrl: proxyMode.value === 'custom' ? customProxyUrl.value.trim() : '',
      });
    reset();
    voiceStore.arkSettingsChanged();
    toast.success(remove ? '方舟密钥已删除' : '方舟配置已保存');
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '方舟配置更新失败');
  } finally {
    pending.value = false;
  }
};

const handleSave = (): void => {
  if (canSave.value) void update(false);
};

const handleRemove = (): void => {
  if (removing.value) void update(true);
};

const handleSync = async (): Promise<void> => {
  if (busy.value || !ark.value.hasAccessKeys) return;
  check.value = null;
  await voiceStore.syncArkCatalog(true);
  if (!arkSyncError.value) await handleCheck();
};

const handleCheck = async (): Promise<void> => {
  if (busy.value) return;
  pending.value = true;
  try {
    check.value = await settings.preflightSpeech('ark');
  } catch {
    check.value = { ok: false, message: '无法读取本地配置，请重新检查。' };
  } finally {
    pending.value = false;
  }
};

watch(syncing, () => {
  check.value = null;
});
watch(() => ark.value.hasKey, reset);
</script>

<style lang="scss" src="./speech-panel.scss" scoped></style>
