<template>
  <ul class="recording-recovery" aria-label="待处理录音回执">
    <li v-for="item in items" :key="item.requestId" class="recording-recovery__item">
      <strong>
        第 {{ item.segmentNumber }} 段 · 第 {{ item.firstPosition
        }}{{ item.lastPosition === item.firstPosition ? '' : '–' + item.lastPosition }} 句 ·
        {{ item.state === 'unknown' ? '结果待核账' : '已收到录音回执' }}
      </strong>
      <span>剧本 v{{ item.scriptRev }}</span>
      <span v-if="item.startedAtMs != null"
        >开始请求 · {{ new Date(item.startedAtMs).toLocaleString('zh-CN', { hour12: false }) }}</span
      >
      <span v-else-if="item.approvedAtMs"
        >授权于 {{ new Date(item.approvedAtMs).toLocaleString('zh-CN', { hour12: false }) }} · 请求时间未记录</span
      >
      <span v-if="item.failureDetail">首次失败 · {{ item.failureDetail }}</span>
      <span>本地请求 {{ item.requestId }}</span>
      <span v-if="item.providerId">配音平台请求 {{ item.providerId }}</span>
      <span v-if="item.state === 'unknown'"
        >未收到明确结果，请先核对配音平台账单。<template v-if="!item.failureDetail && item.reason"
          >（{{ item.reason }}）</template
        ></span
      >
      <span v-else>{{ item.downloadable ? '仅重新下载已有录音，不发起合成。' : item.reason }}</span>
      <div class="recording-recovery__actions">
        <base-button
          v-if="item.downloadable"
          size="xs"
          variant="primary"
          :disabled="busy"
          @click="emit('recover', 'download', item.requestId)"
          >仅重试下载</base-button
        >
        <base-button size="xs" :disabled="busy" @click="emit('recover', 'acknowledge', item.requestId)"
          >核账处理</base-button
        >
      </div>
    </li>
  </ul>
</template>

<script setup lang="ts">
import type { EpisodeRecoveryItem } from '@foleystage/shared';

interface Props {
  items: EpisodeRecoveryItem[];
  busy: boolean;
}

interface Emits {
  recover: [action: 'download' | 'acknowledge', requestId: string];
}

defineProps<Props>();
const emit = defineEmits<Emits>();
</script>

<style scoped lang="scss">
.recording-recovery {
  display: grid;
  gap: 10px;
  list-style: none;
  max-height: 42vh;
  overflow: auto;
  padding: 0;

  &__item {
    display: grid;
    gap: 5px;
    padding: 14px;
    border: 1px solid var(--border-subtle);
    border-radius: 10px;
    background: var(--bg-field);
    color: var(--text-secondary);
    font-size: var(--font-size-sm);
    overflow-wrap: anywhere;
    user-select: text;

    strong {
      color: var(--text-primary);
      font-size: var(--font-size-md);
    }
  }

  &__actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 6px;
  }
}
</style>
