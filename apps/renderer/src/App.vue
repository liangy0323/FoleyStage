<template>
  <router-view />
  <global-audio-player />
  <base-toast />
  <base-confirm />
</template>

<script setup lang="ts">
import GlobalAudioPlayer from '@/components/business/global-audio-player/index.vue';
import { installRecordingRoute } from '@/router/recording-route';
import { getEpisodesService } from '@/services';
import { useStudioTasksStore } from '@/stores/modules/studio-tasks';

const router = useRouter();
const tasks = useStudioTasksStore();
onScopeDispose(
  installRecordingRoute(router, async (workId, episodeId) => {
    await tasks.connect();
    return tasks.activeFor(workId, episodeId) ?? getEpisodesService().getActiveProductionJob(workId, episodeId);
  })
);

onErrorCaptured((error) => {
  if (import.meta.env.DEV) {
    console.error('渲染视图捕获未处理异常：', error);
  }
  return false;
});
</script>
