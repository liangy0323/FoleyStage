<template>
  <span v-if="arkSyncing" role="status">正在同步火山官方头像和试听…</span>
  <span v-else-if="arkSyncError" role="status">
    {{ arkSyncError }}
    <base-button size="xs" variant="ghost" @click="voices.syncArkCatalog(true)">重新同步</base-button>
  </span>
  <slot v-else />
</template>

<script setup lang="ts">
import { useSettingsStore, useVoiceLibraryStore } from '@/stores';

const settings = useSettingsStore();
const voices = useVoiceLibraryStore();
const { arkSyncing, arkSyncError } = storeToRefs(voices);

// 仅在打开火山音色列表时补齐旧配置，浏览其他页面不触发联网。
watch(
  () => settings.loadStatus,
  (state) => {
    if (state === 'ready') void voices.syncArkCatalog();
  },
  { immediate: true }
);
</script>
