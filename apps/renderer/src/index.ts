import './assets/styles/index.scss';

import App from './App.vue';
import { router } from './router';
import { applyDevFixtureScenario } from './services';
import { useAppStore, useSettingsStore, useVoiceLibraryStore, useWorkbenchStore } from './stores';
import type { DevFixtureScenario, SettingsTabId } from '@/types';

const app = createApp(App);
const pinia = createPinia();

app.use(pinia);
app.use(router);

if (
  import.meta.env.DEV &&
  typeof window !== 'undefined' &&
  !window.electronAPI &&
  new URLSearchParams(window.location.search).has('fixtures')
) {
  const appStore = useAppStore(pinia);
  const workbenchStore = useWorkbenchStore(pinia);
  const voiceStore = useVoiceLibraryStore(pinia);
  const settingsStore = useSettingsStore(pinia);

  const seedSingleModel = async (): Promise<void> => {
    await settingsStore.addModel('deepseek', {
      label: 'DeepSeek 演示',
      model: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'demo-key-deepseek-session',
      proxyMode: 'direct',
      customProxyUrl: '',
    });
    await settingsStore.saveSpeech({
      workspaceId: 'ws-demo-beijing-01',
      apiKey: 'demo-key-qwen-session',
      proxyMode: 'direct',
      customProxyUrl: '',
    });
    settingsStore.dismissStartupCheck(true);
  };

  const seedMultiModels = async (): Promise<void> => {
    await seedSingleModel();
    await settingsStore.addModel('glm', {
      label: 'GLM 4.5',
      model: 'glm-4.5',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      apiKey: 'demo-key-glm-session',
      proxyMode: 'direct',
      customProxyUrl: '',
    });
    await settingsStore.addModel('kimi', {
      label: 'Kimi 长文本',
      model: 'moonshot-v1-32k',
      baseUrl: 'https://api.moonshot.cn/v1',
      apiKey: 'demo-key-kimi-session',
      proxyMode: 'direct',
      customProxyUrl: '',
    });
    await settingsStore.addModel('gemini', {
      label: 'Gemini Pro',
      model: 'gemini-2.5-pro',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: 'demo-key-gemini-session',
      proxyMode: 'global',
      customProxyUrl: '',
    });
  };

  window.__FOLEYSTAGE_DEV__ = {
    applyScenario: async (scenario: DevFixtureScenario): Promise<void> => {
      await applyDevFixtureScenario(scenario, {
        reloadWorkbench: () => workbenchStore.loadAll(),
        reloadSettings: () => settingsStore.loadSettings(),
        reloadVoices: () => voiceStore.loadCatalog(),
        resetSettings: () => settingsStore.resetSettingsState(),
        seedSingleModel,
        seedMultiModels,
      });
    },
    openSettings: (tab?: SettingsTabId): void => {
      appStore.openSettings(tab);
    },
    closeSettings: (): void => {
      appStore.closeSettings();
    },
    setStartupCheckOpen: (open: boolean): void => {
      if (open) {
        settingsStore.openStartupCheck();
      } else {
        settingsStore.dismissStartupCheck(false);
      }
    },
  };
}

if ('foleyPlayer' in window) {
  void import('./views/player.vue').then(({ default: Player }) => createApp(Player).mount('#root'));
} else app.mount('#root');
