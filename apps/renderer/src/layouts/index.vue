<template>
  <div class="app-shell">
    <app-titlebar :is-collapsed="isSidebarCollapsed" @toggle-collapse="handleToggleSidebar">
      <template v-if="isSettingsOpen" #navigation>
        <img class="app-shell__logo" :src="foleyLogo" alt="FoleyStage" />
      </template>
    </app-titlebar>

    <!-- 保持工作区挂载，进入并退出设置时完整保留路由视图与滚动位置。 -->
    <div v-show="!isSettingsOpen" class="app-shell__body">
      <app-sidebar
        id="app-sidebar"
        :recent-episodes="recentEpisodes"
        :is-collapsed="isSidebarCollapsed"
        @open-settings="handleOpenSettings"
      />
      <main class="app-shell__workspace" aria-label="主工作区">
        <router-view :key="$route.path" />
      </main>
    </div>

    <app-settings v-if="isSettingsOpen" @close="handleCloseSettings" />
    <task-center v-show="!isSettingsOpen" />
    <startup-check-dialog />
  </div>
</template>

<script setup lang="ts">
import foleyLogo from '@/assets/images/foleystage.svg';
import StartupCheckDialog from '@/components/business/startup-check-dialog/index.vue';
import TaskCenter from '@/components/business/task-center/index.vue';
import { useStudioTasksStore } from '@/stores/modules/studio-tasks';
import { toast } from '@/composables';
import { useAppStore, useSettingsStore, useWorkbenchStore } from '@/stores';
import AppSettings from './components/app-settings/index.vue';
import AppSidebar from './components/app-sidebar/index.vue';
import AppTitlebar from './components/app-titlebar/index.vue';

const appStore = useAppStore();
const tasks = useStudioTasksStore();
void tasks.connect();
onBeforeUnmount(tasks.disconnect);
const { isSidebarCollapsed, isSettingsOpen } = storeToRefs(appStore);
const {
  toggleSidebar: handleToggleSidebar,
  openSettings: handleOpenSettings,
  closeSettings: handleCloseSettings,
} = appStore;

const workbenchStore = useWorkbenchStore();
const { recentEpisodes } = storeToRefs(workbenchStore);

const settingsStore = useSettingsStore();
const { shouldPromptOnStartup, loadError } = storeToRefs(settingsStore);
const { openStartupCheck, loadAppRuntimeInfo, ensureLoaded } = settingsStore;

watch(loadError, (message) => {
  if (message && settingsStore.loadStatus === 'ready') toast.error(message);
});

onMounted(async () => {
  void workbenchStore.ensureLoaded();
  void loadAppRuntimeInfo();
  const loaded = await ensureLoaded();
  if (!loaded && loadError.value) {
    toast.error(loadError.value);
    return;
  }
  if (shouldPromptOnStartup.value) {
    openStartupCheck();
  }
});
</script>

<style lang="scss" scoped>
.app-shell {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  overflow: hidden;
  color: var(--text-primary);

  &__logo {
    width: 24px;
    height: 24px;
    margin-left: 6px;
  }

  &__body {
    display: flex;
    flex: 1;
    min-height: 0;
  }

  &__workspace {
    position: relative;
    isolation: isolate;
    background-color: var(--bg-workspace);
    border-top: 1px solid var(--border-subtle);
    border-left: 1px solid var(--border-subtle);
    border-top-left-radius: var(--radius-md);
    flex: 1;
    min-width: 0;
    overflow: hidden;
  }
}
</style>
