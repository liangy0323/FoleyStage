import './assets/styles/index.scss';

import App from './App.vue';
import { router } from './router';
import { applyDevFixtureScenario } from './services';
import { useAppStore, useAssetLibraryStore, useSettingsStore, useVoiceLibraryStore, useWorkbenchStore } from './stores';
import type { DevFixtureScenario, SettingsTabId } from './types';

const app = createApp(App);
const pinia = createPinia();

app.use(pinia);
app.use(router);

if (import.meta.env.DEV && typeof window !== 'undefined') {
  const appStore = useAppStore(pinia);
  const workbenchStore = useWorkbenchStore(pinia);
  const voiceStore = useVoiceLibraryStore(pinia);
  const assetStore = useAssetLibraryStore(pinia);
  const settingsStore = useSettingsStore(pinia);

  const seedSingleModel = (): void => {
    settingsStore.addLlmModel('deepseek', {
      label: 'DeepSeek 演示',
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'demo-key-deepseek-session',
      proxyMode: 'direct',
      customProxyUrl: '',
    });
    settingsStore.saveQwenTts({
      workspaceId: 'ws-demo-beijing-01',
      apiKey: 'demo-key-qwen-session',
      proxyMode: 'direct',
      customProxyUrl: '',
    });
    settingsStore.dismissStartupCheck(true);
  };

  const seedMultiModels = (): void => {
    seedSingleModel();
    settingsStore.addLlmModel('kimi', {
      label: 'Kimi 长文本',
      model: 'moonshot-v1-32k',
      baseUrl: 'https://api.moonshot.cn/v1',
      apiKey: 'demo-key-kimi-session',
      proxyMode: 'direct',
      customProxyUrl: '',
    });
    settingsStore.addLlmModel('gemini', {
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
        reloadVoices: () => voiceStore.loadCatalog(),
        reloadAssets: () => assetStore.loadCatalog(),
        resetSettings: () => settingsStore.resetSettings(),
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
        settingsStore.dismissStartupCheck(true);
      }
    },
  };
}

app.mount('#root');
