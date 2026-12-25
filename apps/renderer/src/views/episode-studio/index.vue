<template>
  <episode-stage v-if="status === 'ready' && detail" :key="episodeKey" :detail="detail" @reload="handleReload" />

  <base-page v-else>
    <template #header>
      <base-page-header title="单集导演台" back-label="返回作品空间" @back="handleBack" />
    </template>

    <div v-if="status === 'loading'" class="episode-studio__state" role="status">
      <base-loading :size="20" />
      <span>正在读取本集资料…</span>
    </div>

    <base-empty
      v-else-if="status === 'error'"
      class="episode-studio__empty"
      title="暂时无法读取这一集"
      :description="errorMessage || '本地数据库读取失败，请重试。'"
    >
      <div class="episode-studio__actions">
        <base-button variant="secondary" @click="handleLoad">
          <base-icon icon="RefreshCw" :size="14" aria-hidden="true" />重试
        </base-button>
        <base-button variant="ghost" @click="handleBack">返回作品空间</base-button>
      </div>
    </base-empty>

    <base-empty
      v-else
      class="episode-studio__empty"
      title="没有找到这一集"
      description="这一集可能已被移除或所属作品不存在。"
    >
      <base-button @click="handleBack">返回有声剧列表</base-button>
    </base-empty>
  </base-page>
</template>

<script setup lang="ts">
import { extractWorkErrorMessage, getEpisodesService } from '@/services';
import type { EpisodeStudioDetail } from '@foleystage/shared';
import type { SectionLoadStatus } from '@/types';

import EpisodeStage from './episode-stage.vue';

const route = useRoute();
const router = useRouter();

const dramaId = computed<string>(() => String(route.params.dramaId ?? '').trim());
const episodeId = computed<string>(() => String(route.params.episodeId ?? '').trim());
const episodeKey = computed<string>(() => `${dramaId.value}:${episodeId.value}`);

const detail = ref<EpisodeStudioDetail | null>(null);
const status = ref<SectionLoadStatus>('loading');
const errorMessage = ref('');
let loadSeq = 0;

const handleLoad = async (silent = false): Promise<void> => {
  const seq = ++loadSeq;
  if (!dramaId.value || !episodeId.value) {
    detail.value = null;
    status.value = 'ready';
    return;
  }
  if (!silent) {
    status.value = 'loading';
    errorMessage.value = '';
  }
  try {
    const next = await getEpisodesService().get(dramaId.value, episodeId.value);
    if (seq !== loadSeq) return;
    detail.value = next;
    status.value = 'ready';
  } catch (error) {
    if (seq !== loadSeq) return;
    if (!silent) {
      detail.value = null;
      status.value = 'error';
      errorMessage.value = extractWorkErrorMessage(error, '读取单集资料失败，请重试。');
    }
  }
};

const handleReload = (): void => {
  void handleLoad(true);
};

const handleBack = (): void => {
  if (dramaId.value) {
    void router.push({ name: 'drama-detail', params: { dramaId: dramaId.value } });
  } else {
    void router.replace({ name: 'dramas' });
  }
};

watch(
  episodeKey,
  () => {
    void handleLoad(false);
  },
  { immediate: true }
);
</script>

<style lang="scss" scoped>
.episode-studio__state {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  color: var(--text-secondary);
  font-size: var(--font-size-md);
}

.episode-studio__empty {
  flex: 1;
}

.episode-studio__actions {
  display: flex;
  align-items: center;
  gap: 10px;
}
</style>
