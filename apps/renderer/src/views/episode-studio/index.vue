<template>
  <studio-progress
    v-if="task"
    :key="task.id"
    :job="task"
    :mode="task.mode === 'record' ? 'record_and_mix' : task.mode === 'remix' ? 'remix_only' : task.mode"
    :title="task.title"
    :note="
      task.mode === 'prepare'
        ? '原稿 ' + (detail?.episode.charCount ?? 0).toLocaleString() + ' 字'
        : task.mode === 'export'
          ? '混音 v' + task.mixRev
          : task.step
    "
    :step-index="task.prepare?.stepIndex ?? task.production?.stepIndex ?? 0"
    :status="task.status === 'paused' || task.status === 'failed' ? task.status : 'running'"
    :completed-chunks="task.prepare?.completedChunks"
    :total-chunks="task.prepare?.totalChunks"
    :reason="task.reason"
    :draft="task.prepare?.draft"
    :updated-at="task.updatedAtMs"
    :message="task.step"
    :recording="task.production?.recording"
    :done-segments="task.production?.doneSegments"
    :total-segments="task.production?.totalSegments"
    :generating-effects="task.production?.state === 'running_sfx'"
    :effects="task.production?.effects"
    :done-effects="task.production?.doneEffects"
    :export-steps="task.exportSteps"
    :export-total="task.exportTotal"
    :locked="task.locked"
    :stopping="task.status === 'stopping'"
    @stop="handleStop"
    @retry="handleRetry"
    @open-settings="app.openSettings('models')"
    @back="handleBack"
  />
  <episode-stage v-else-if="status === 'ready' && detail" :key="episodeKey" :detail="detail" @reload="handleReload" />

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
import { useAppStore } from '@/stores';
import { useStudioTasksStore } from '@/stores/modules/studio-tasks';
import { toast } from '@/composables';
import type { EpisodeStudioDetail } from '@foleystage/shared';
import type { SectionLoadStatus } from '@/types';

import EpisodeStage from './episode-stage.vue';
import StudioProgress from './studio-progress.vue';

const route = useRoute();
const router = useRouter();
const tasks = useStudioTasksStore();
const app = useAppStore();

const dramaId = computed<string>(() => String(route.params.dramaId ?? '').trim());
const episodeId = computed<string>(() => String(route.params.episodeId ?? '').trim());
const episodeKey = computed<string>(() => `${dramaId.value}:${episodeId.value}`);
const active = computed(() => tasks.activeFor(dramaId.value, episodeId.value));
const inspecting = ref('');
const task = computed(() => {
  const t = active.value;
  if (t && inspecting.value === t.id && (t.status === 'paused' || t.status === 'failed')) return;
  return t;
});

const detail = ref<EpisodeStudioDetail | null>(null);
const status = ref<SectionLoadStatus>('loading');
const errorMessage = ref('');
let loadSeq = 0;
let disposed = false;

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
    await tasks.connect();
    if (seq !== loadSeq || disposed) return;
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

const handleStop = () => {
  const t = task.value;
  if (!t) return;
  if (t.mode === 'export' || t.status === 'queued') void tasks.cancel(t);
  else void tasks.pause(t);
};
const handleRetry = () => {
  const t = task.value;
  if (!t) return;
  if (t.status === 'failed' && (t.mode !== 'prepare' || detail.value?.episode.scriptRev)) void tasks.open(t, 'inspect');
  else void tasks.resume(t);
};
watch(
  () => route.query.action,
  (action) => {
    if (action === 'progress') {
      inspecting.value = '';
      const query = { ...route.query };
      delete query.action;
      delete query.task;
      void router.replace({ path: route.path, query });
      return;
    }
    if (
      action === 'resume' ||
      action === 'inspect' ||
      action === 'record' ||
      action === 'export' ||
      action === 'review'
    ) {
      inspecting.value = String(route.query.task || active.value?.id || '');
    }
  },
  { immediate: true }
);
watch(
  task,
  (next, prev) => {
    if (next) {
      if (next.status === 'running' || next.status === 'queued') inspecting.value = '';
      tasks.foreground = next.id;
      if (next.mode === 'export' && next.status === 'failed' && prev?.id === next.id) {
        inspecting.value = next.id;
      }
      return;
    }
    if (!prev) return;
    tasks.foreground = '';
    if (prev.workId !== dramaId.value || prev.episodeId !== episodeId.value) return;
    const result = tasks.tasks.find((t) => t.id === prev.id);
    if (!result && prev.mode === 'prepare') {
      status.value = 'loading';
      handleBack();
      return;
    }
    if (prev.mode === 'export') {
      tasks.exportResult = result ?? { ...prev, status: 'cancelled', step: '已取消导出，未写入成片。' };
    } else if (result?.status === 'done' && result.mode !== 'prepare') {
      toast.success(result.step);
    }
    void handleLoad(false);
  },
  { immediate: true, flush: 'sync' }
);
onBeforeUnmount(() => {
  disposed = true;
  loadSeq++;
  tasks.exportResult = undefined;
  if (tasks.foreground === task.value?.id) tasks.foreground = '';
});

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
