import { DEFAULT_WORKSPACE_ROOT } from '@/constants';
import type { SettingsTabId } from '@/types';
import { normalizeWorkspaceRoot } from '@/utils';

/**
 * 桌面端外壳与导航低频状态 Store
 *
 * 管理侧栏折叠状态、设置中心开关与本次运行记住的上次栏目、本地工作根目录路径。
 */
export const useAppStore = defineStore('app', () => {
  const isSidebarCollapsed = ref(false);
  const isSettingsOpen = ref(false);
  const settingsTab = ref<SettingsTabId>('models');
  const workspaceRoot = ref(DEFAULT_WORKSPACE_ROOT);

  const toggleSidebar = (): void => {
    isSidebarCollapsed.value = !isSidebarCollapsed.value;
  };

  const setSidebarCollapsed = (collapsed: boolean): void => {
    isSidebarCollapsed.value = collapsed;
  };

  const openSettings = (tab?: SettingsTabId): void => {
    if (tab) {
      settingsTab.value = tab;
    }
    isSettingsOpen.value = true;
  };

  const closeSettings = (): void => {
    isSettingsOpen.value = false;
  };

  const setSettingsTab = (tab: SettingsTabId): void => {
    settingsTab.value = tab;
  };

  const setWorkspaceRoot = (rawPath: string): void => {
    workspaceRoot.value = normalizeWorkspaceRoot(rawPath);
  };

  const resetWorkspaceRoot = (): void => {
    workspaceRoot.value = DEFAULT_WORKSPACE_ROOT;
  };

  const resetShellState = (): void => {
    isSidebarCollapsed.value = false;
    isSettingsOpen.value = false;
    settingsTab.value = 'models';
    workspaceRoot.value = DEFAULT_WORKSPACE_ROOT;
  };

  return {
    isSidebarCollapsed,
    isSettingsOpen,
    settingsTab,
    workspaceRoot,
    toggleSidebar,
    setSidebarCollapsed,
    openSettings,
    closeSettings,
    setSettingsTab,
    setWorkspaceRoot,
    resetWorkspaceRoot,
    resetShellState,
  };
});
