<template>
  <div class="app-settings">
    <aside class="app-settings__sidebar" aria-label="设置">
      <button type="button" class="app-settings__back" @click="emits('close')">
        <base-icon icon="ArrowLeft" :size="16" aria-hidden="true" />
        返回工作区
      </button>

      <base-scrollbar class="app-settings__menu">
        <div role="tablist" aria-label="设置分类" aria-orientation="vertical" @keydown="handleOptionNavigation">
          <template v-for="tab in tabs" :key="tab.id">
            <div v-if="tab.group" class="app-settings__group">{{ tab.group }}</div>
            <button
              :id="'settings-tab-' + tab.id"
              ref="tabRefs"
              role="tab"
              aria-controls="settings-panel"
              :aria-selected="settingsTab === tab.id"
              :tabindex="settingsTab === tab.id ? 0 : -1"
              type="button"
              class="app-settings__tab"
              @click="settingsTab = tab.id"
            >
              <base-icon :icon="tab.icon" :size="19" :stroke-width="1.8" aria-hidden="true" />
              {{ tab.label }}
            </button>
          </template>
        </div>
      </base-scrollbar>
    </aside>

    <main class="app-settings__workspace" aria-label="应用设置">
      <base-scrollbar :key="settingsTab">
        <div
          id="settings-panel"
          role="tabpanel"
          :aria-labelledby="'settings-tab-' + settingsTab"
          class="app-settings__content"
        >
          <header class="app-settings__head">
            <div>
              <h1>{{ currentTab.label }}</h1>
              <p>{{ currentTab.description }}</p>
            </div>

            <div v-if="settingsTab === 'models'" class="app-settings__actions">
              <base-button
                v-if="needsFirstModel"
                variant="ghost"
                size="sm"
                @click="isBrowsingPresets = !isBrowsingPresets"
              >
                {{ isBrowsingPresets ? '返回快捷添加' : '查看预设列表' }}
              </base-button>
              <base-button v-if="!needsFirstModel || isBrowsingPresets" variant="primary" @click="isAddingModel = true">
                <base-icon icon="Plus" :size="16" aria-hidden="true" />
                新增模型
              </base-button>
            </div>
          </header>

          <model-panel
            v-if="settingsTab === 'models'"
            v-model:adding="isAddingModel"
            v-model:browsing-presets="isBrowsingPresets"
            :proxy-options="proxyModeOptions"
          />

          <speech-panel v-else-if="settingsTab === 'speech'" :proxy-options="proxyModeOptions" />

          <template v-else-if="settingsTab === 'proxy'">
            <section class="settings-section">
              <h2>全局代理</h2>
              <settings-row label="代理地址" :description="globalProxyDescription">
                <base-input
                  class="settings-section__input"
                  :model-value="globalProxyUrl"
                  :invalid="isGlobalProxyInvalidNotice"
                  aria-label="全局代理地址"
                  placeholder="http://127.0.0.1:7897"
                  @update:model-value="updateGlobalProxy"
                />
              </settings-row>
            </section>

            <section class="settings-section">
              <h2>服务连接方式</h2>
              <settings-row
                v-for="item in connections"
                :key="item.id"
                :label="item.label"
                :description="item.description"
              >
                <span v-if="item.hasMissingGlobalProxy" class="settings-section__warning">全局地址无效</span>
                <base-button size="sm" variant="ghost" @click="settingsTab = item.tab">
                  {{ proxyLabel(item.proxyMode) }}
                  <base-icon icon="ChevronRight" :size="15" aria-hidden="true" />
                </base-button>
              </settings-row>

              <settings-row label="联网检索" description="创作时可检索背景资料">
                <span class="settings-section__muted">默认开启</span>
              </settings-row>
            </section>
          </template>

          <section v-else-if="settingsTab === 'export'" class="settings-section">
            <h2>成片与字幕</h2>
            <settings-row label="音频格式" description="分轨打包保留人声（含随段场景声）、独立音效与背景音乐">
              <base-segmented
                :model-value="exportConfig.defaultFormat"
                :options="exportFormatOptions"
                aria-label="默认音频格式"
                @update:model-value="handleExportFormatChange"
              />
            </settings-row>

            <settings-row label="响度标准化" description="统一成片的整体音量">
              <base-segmented
                :model-value="exportConfig.defaultLoudness"
                :options="loudnessOptions"
                aria-label="默认响度目标"
                @update:model-value="handleLoudnessChange"
              />
            </settings-row>

            <settings-row label="同步导出字幕" description="根据最终混音时间轴生成同名 .lrc 文件">
              <base-switch
                :model-value="exportConfig.exportLrcSubtitle"
                aria-label="同步导出同名 .lrc 时间轴字幕"
                @update:model-value="handleLrcSubtitleToggle"
              />
            </settings-row>
          </section>

          <template v-else-if="settingsTab === 'storage'">
            <section class="settings-section">
              <h2>本地工作目录</h2>
              <settings-row label="根目录" description="演示模式下仅更新路径预览，不触碰真实磁盘文件">
                <base-input
                  class="settings-section__input"
                  :model-value="workspaceRoot"
                  aria-label="工作根目录"
                  @change="handleWorkspaceRootChange"
                />
                <base-button size="sm" variant="secondary" @click="handleResetWorkspaceRoot">恢复默认</base-button>
              </settings-row>
              <settings-row
                v-for="dir in workspaceSubDirs"
                :key="dir.name"
                :label="dir.label"
                :description="dir.purpose"
              >
                <span class="settings-section__path">{{ dir.path }}</span>
              </settings-row>
            </section>

            <section class="settings-section">
              <h2>缓存管理</h2>
              <settings-row
                label="临时音频缓存"
                :description="cacheError || '清理试听与中间切片，保留工程原稿、参考干声、已入库素材与成片'"
              >
                <span class="settings-section__muted u-tabular">
                  {{ formattedCacheSize }}{{ lastCacheClearedAt ? ` · ${lastCacheClearedAt}清理` : '' }}
                </span>
                <base-button
                  size="sm"
                  variant="secondary"
                  :loading="isClearingCache"
                  :disabled="cacheBytes === 0"
                  @click="handleClearCache"
                >
                  {{ cacheBytes === 0 ? '已清理' : '清理缓存' }}
                </base-button>
              </settings-row>
            </section>
          </template>

          <section v-else class="settings-section">
            <h2>应用信息</h2>
            <settings-row label="FoleyStage 幕声" :description="aboutVersionSummary">
              <span
                v-if="updateMessage"
                role="status"
                class="settings-section__status"
                :class="{
                  'settings-section__status--ok': updateStatus === 'current' || updateStatus === 'available',
                  'settings-section__status--error': updateStatus === 'error',
                }"
              >
                {{ updateMessage }}
              </span>
              <base-button
                size="sm"
                variant="secondary"
                :loading="updateStatus === 'checking'"
                @click="handleCheckUpdates"
              >
                <base-icon v-if="updateStatus !== 'checking'" icon="RefreshCw" :size="15" aria-hidden="true" />
                {{ updateStatus === 'checking' ? '检查中…' : updateStatus === 'error' ? '重试检查' : '检查更新' }}
              </base-button>
            </settings-row>

            <settings-row label="运行环境" :description="`${readyCheckCount} / ${startupChecks.length} 项已就绪`">
              <base-button size="sm" variant="secondary" @click="openStartupCheck">
                <base-icon icon="ShieldCheck" :size="15" aria-hidden="true" />
                运行环境检测
              </base-button>
            </settings-row>

            <settings-row
              label="音频与隐私"
              description="原稿、工程与参考干声保存在本地工作目录。本阶段不上传原稿或参考干声；正式客户端在上传样音或发起付费合成前会明确说明用途、内容与费用，经授权后执行。"
            />
          </section>
        </div>
      </base-scrollbar>
    </main>
  </div>
</template>

<script setup lang="ts">
import { confirmDialog, toast, useEscapeStack } from '@/composables';
import { useAppStore, useSettingsStore } from '@/stores';
import type { ExportFormat, LoudnessTarget, LucideIconName, ProxyMode, SegmentedOption, SettingsTabId } from '@/types';
import { formatStorageSize, handleOptionNavigation } from '@/utils';
import ModelPanel from './model-panel.vue';
import SettingsRow from './settings-row.vue';
import SpeechPanel from './speech-panel.vue';

/**
 * 对外通知的事件及参数顺序
 */
interface Emits {
  /**
   * 请求关闭设置中心并返回原工作区
   */
  close: [];
}

const emits = defineEmits<Emits>();

const appStore = useAppStore();
const { workspaceRoot, settingsTab } = storeToRefs(appStore);

const settingsStore = useSettingsStore();
const {
  activeLlmProvider,
  qwenTts,
  globalProxyUrl,
  isGlobalProxyValid,
  exportConfig,
  cacheBytes,
  lastCacheClearedAt,
  isClearingCache,
  cacheError,
  startupChecks,
  readyCheckCount,
  needsFirstModel,
  appVersion,
  appRuntimeInfo,
  updateStatus,
  updateMessage,
} = storeToRefs(settingsStore);
const {
  updateGlobalProxy,
  updateWorkspaceRoot,
  resetWorkspaceRoot,
  updateExportConfig,
  clearAudioCache,
  checkForUpdates,
  resetUpdateCheck,
  openStartupCheck,
  loadAppRuntimeInfo,
} = settingsStore;

const tabs: ReadonlyArray<{
  id: SettingsTabId;
  label: string;
  icon: LucideIconName;
  group?: string;
  description: string;
}> = [
  {
    id: 'models',
    group: 'AI 服务',
    label: '模型管理',
    icon: 'Cpu',
    description: '管理故事档案、剧本改编和 AI 导演共用的聊天模型。',
  },
  {
    id: 'speech',
    label: '语音服务',
    icon: 'AudioLines',
    description: '配置配音、场景声音、独立音效生成、音色设计与音色克隆使用的百炼千问服务。',
  },
  {
    id: 'proxy',
    label: '网络代理',
    icon: 'Globe',
    description: '管理全局代理地址，查看并快速定位各项服务的连接方式。',
  },
  {
    id: 'export',
    group: '应用',
    label: '导出设置',
    icon: 'FolderOutput',
    description: '设置单集导出的默认参数，单集导出时仍可单独调整。',
  },
  {
    id: 'storage',
    label: '存储管理',
    icon: 'FolderOpen',
    description: '管理本地工作目录路径与临时音频缓存。',
  },
  {
    id: 'about',
    group: '其他',
    label: '关于幕声',
    icon: 'Info',
    description: '查看应用版本、检查更新与本机运行环境检测。',
  },
];

const proxyModeOptions: readonly SegmentedOption<ProxyMode>[] = [
  { value: 'direct', label: '直连' },
  { value: 'global', label: '全局代理' },
  { value: 'custom', label: '独立代理' },
];

const exportFormatOptions: readonly SegmentedOption<ExportFormat>[] = [
  { value: 'wav', label: 'WAV 母带' },
  { value: 'mp3', label: 'MP3 320k' },
  { value: 'flac', label: 'FLAC 无损' },
  { value: 'stems', label: '分轨打包' },
];

const loudnessOptions: readonly SegmentedOption<LoudnessTarget>[] = [
  { value: '-16', label: '-16 LUFS（播客）' },
  { value: '-14', label: '-14 LUFS（视频）' },
  { value: 'raw', label: '保持原始电平' },
];

const isAddingModel = ref(false);
const isBrowsingPresets = ref(false);
const tabRefs = useTemplateRef<HTMLButtonElement[]>('tabRefs');
const triggerElement = typeof document !== 'undefined' ? document.activeElement : null;

useEscapeStack(true, () => emits('close'));

const currentTab = computed(() => tabs.find((item) => item.id === settingsTab.value) ?? tabs[0]);
const formattedCacheSize = computed(() => formatStorageSize(cacheBytes.value));

const hasServiceUsingGlobalProxy = computed<boolean>(
  () => activeLlmProvider.value.proxyMode === 'global' || qwenTts.value.proxyMode === 'global'
);

const isGlobalProxyInvalidNotice = computed<boolean>(
  () =>
    (globalProxyUrl.value.trim().length > 0 && !isGlobalProxyValid.value) ||
    (hasServiceUsingGlobalProxy.value && !isGlobalProxyValid.value)
);

const globalProxyDescription = computed<string>(() => {
  if (isGlobalProxyInvalidNotice.value) {
    return '请填写有效的 HTTP 或 HTTPS 代理地址（如 http://127.0.0.1:7897）';
  }
  return '仅对已选择「全局代理」的服务生效，修改后自动保存';
});

const workspaceSubDirs = computed(() => {
  const root = workspaceRoot.value.replace(/[\\/]+$/, '');
  return [
    { name: 'projects', label: '有声剧工程', purpose: '保存有声剧工程及原稿', path: `${root}\\projects` },
    { name: 'voices', label: '音色干声', purpose: '保存音色参考干声', path: `${root}\\voices` },
    { name: 'cache', label: '临时缓存', purpose: '试听和制作过程中的临时音频', path: `${root}\\cache` },
  ];
});

const aboutVersionSummary = computed<string>(() => {
  const info = appRuntimeInfo.value;
  if (info?.electronVersion) {
    return `当前版本 v${appVersion.value} · Electron ${info.electronVersion}`;
  }
  return `当前版本 v${appVersion.value}（浏览器预览）`;
});

const proxyLabel = (mode: ProxyMode): string => proxyModeOptions.find((option) => option.value === mode)?.label ?? mode;

const connections = computed(() => [
  {
    id: 'llm',
    tab: 'models' as SettingsTabId,
    label: `聊天模型 · ${activeLlmProvider.value.label}`,
    proxyMode: activeLlmProvider.value.proxyMode,
    description:
      activeLlmProvider.value.proxyMode === 'custom'
        ? activeLlmProvider.value.customProxyUrl || '尚未填写独立代理地址'
        : undefined,
    hasMissingGlobalProxy: activeLlmProvider.value.proxyMode === 'global' && !isGlobalProxyValid.value,
  },
  {
    id: 'speech',
    tab: 'speech' as SettingsTabId,
    label: '语音服务 · 百炼千问',
    proxyMode: qwenTts.value.proxyMode,
    description:
      qwenTts.value.proxyMode === 'custom' ? qwenTts.value.customProxyUrl || '尚未填写独立代理地址' : undefined,
    hasMissingGlobalProxy: qwenTts.value.proxyMode === 'global' && !isGlobalProxyValid.value,
  },
]);

const handleWorkspaceRootChange = (event: Event): void => {
  if (!(event.target instanceof HTMLInputElement)) return;
  updateWorkspaceRoot(event.target.value);
  event.target.value = workspaceRoot.value;
};

const handleResetWorkspaceRoot = (): void => {
  resetWorkspaceRoot();
  toast.info('已恢复默认本地工作目录（演示）');
};

const handleExportFormatChange = (value: ExportFormat | null): void => {
  if (!value) return;
  updateExportConfig({ defaultFormat: value });
};

const handleLoudnessChange = (value: LoudnessTarget | null): void => {
  if (!value) return;
  updateExportConfig({ defaultLoudness: value });
};

const handleLrcSubtitleToggle = (enabled: boolean): void => {
  updateExportConfig({ exportLrcSubtitle: enabled });
};

const handleClearCache = async (): Promise<void> => {
  const confirmed = await confirmDialog({
    title: '清理临时音频缓存',
    message: `预计释放 ${formattedCacheSize.value} 的临时试听音频与中间切片。工程、剧本原稿、参考干声、已入库素材和成片将完整保留。`,
    type: 'warning',
    confirmText: '确认清理',
  });
  if (!confirmed) return;

  try {
    const freed = await clearAudioCache();
    toast.success(`已模拟清理 ${formatStorageSize(freed)} 临时缓存（未触碰真实文件）`);
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '缓存清理失败，请重试');
  }
};

const handleCheckUpdates = (): void => {
  void checkForUpdates();
};

const focusActiveTab = (): void => {
  tabRefs.value?.find((item) => item.tabIndex === 0)?.focus();
};

watch(
  settingsTab,
  () => {
    isBrowsingPresets.value = false;
    resetUpdateCheck();
    focusActiveTab();
  },
  { flush: 'post' }
);

onMounted(() => {
  void loadAppRuntimeInfo();
  focusActiveTab();
});

onUnmounted(() => {
  resetUpdateCheck();
  if (triggerElement instanceof HTMLElement && triggerElement.isConnected) {
    triggerElement.focus({ preventScroll: true });
  }
});
</script>

<style lang="scss" src="./index.scss" scoped></style>
