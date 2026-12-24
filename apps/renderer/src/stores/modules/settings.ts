import type { AppRuntimeInfo } from '@foleystage/shared';

import { DEFAULT_WORKSPACE_ROOT, FALLBACK_APP_VERSION } from '@/constants';
import { getSettingsService, validateProxyConfig } from '@/services';
import type {
  AddLlmModelInput,
  ConnectionTestResult,
  ExportSettingsConfig,
  LlmPresetId,
  LlmProviderConfig,
  LlmProviderId,
  LlmProviderPatch,
  QwenTtsConfig,
  QwenTtsEditableFields,
  SettingsTabId,
  StartupCheckItem,
  UpdateCheckStatus,
} from '@/types';
import { isValidHttpUrl } from '@/utils';
import { useAppStore } from './app';

const MINIMAX_CN_BASE_URL = 'https://api.minimaxi.com/v1';
const INITIAL_CACHE_BYTES = 184_320_000;
const DEFAULT_GLOBAL_PROXY_URL = 'http://127.0.0.1:7897';

const createLlmPresets = (): readonly (LlmProviderConfig & { id: LlmPresetId })[] => [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    protocol: 'openai-chat',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    apiKey: '',
    requiresKey: true,
    proxyMode: 'direct',
    customProxyUrl: '',
    lastTestStatus: 'idle',
    lastTestMessage: '',
  },
  {
    id: 'kimi',
    label: 'Kimi',
    protocol: 'openai-chat',
    baseUrl: 'https://api.moonshot.cn/v1',
    model: 'moonshot-v1-32k',
    apiKey: '',
    requiresKey: true,
    proxyMode: 'direct',
    customProxyUrl: '',
    lastTestStatus: 'idle',
    lastTestMessage: '',
  },
  {
    id: 'doubao',
    label: '豆包',
    protocol: 'openai-chat',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    model: 'doubao-seed-2-2-turbo-261215',
    apiKey: '',
    requiresKey: true,
    proxyMode: 'direct',
    customProxyUrl: '',
    lastTestStatus: 'idle',
    lastTestMessage: '',
  },
  {
    id: 'glm',
    label: 'GLM',
    protocol: 'openai-chat',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4.5',
    apiKey: '',
    requiresKey: true,
    proxyMode: 'direct',
    customProxyUrl: '',
    lastTestStatus: 'idle',
    lastTestMessage: '',
  },
  {
    id: 'minimax',
    label: 'MiniMax',
    protocol: 'openai-chat',
    baseUrl: MINIMAX_CN_BASE_URL,
    model: 'MiniMax-M1',
    apiKey: '',
    requiresKey: true,
    proxyMode: 'direct',
    customProxyUrl: '',
    lastTestStatus: 'idle',
    lastTestMessage: '',
  },
  {
    id: 'gemini',
    label: 'Gemini',
    protocol: 'openai-chat',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-2.5-pro',
    apiKey: '',
    requiresKey: true,
    proxyMode: 'global',
    customProxyUrl: '',
    lastTestStatus: 'idle',
    lastTestMessage: '',
  },
  {
    id: 'ollama',
    label: 'Ollama（本机）',
    protocol: 'ollama',
    baseUrl: 'http://127.0.0.1:11434',
    model: 'qwen3:14b',
    apiKey: '',
    requiresKey: false,
    proxyMode: 'direct',
    customProxyUrl: '',
    lastTestStatus: 'idle',
    lastTestMessage: '',
  },
  {
    id: 'custom',
    label: '自定义兼容',
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.com/v1',
    model: '',
    apiKey: '',
    requiresKey: true,
    proxyMode: 'direct',
    customProxyUrl: '',
    lastTestStatus: 'idle',
    lastTestMessage: '',
  },
];

const createInitialQwenTts = (): QwenTtsConfig => ({
  workspaceId: '',
  apiKey: '',
  proxyMode: 'direct',
  customProxyUrl: '',
  lastTestStatus: 'idle',
  lastTestMessage: '',
});

const createInitialExportConfig = (): ExportSettingsConfig => ({
  defaultFormat: 'wav',
  defaultLoudness: '-16',
  exportLrcSubtitle: true,
});

const generateModelId = (): LlmProviderId => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `model-${crypto.randomUUID()}`;
  }
  return `model-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
};

/**
 * 设置中心与运行环境检测会话 Store
 *
 * 本阶段仅在 Pinia 内存中保存当前会话状态，绝不向 Web 存储、磁盘文件或日志写入任何密钥。
 */
export const useSettingsStore = defineStore('settings', () => {
  const appStore = useAppStore();

  const llmPresets = createLlmPresets();
  const activeLlmProviderId = ref<LlmProviderId>('deepseek');
  const llmProviders = ref<LlmProviderConfig[]>(llmPresets.map((preset) => ({ ...preset })));
  const qwenTts = ref<QwenTtsConfig>(createInitialQwenTts());
  const globalProxyUrl = ref(DEFAULT_GLOBAL_PROXY_URL);
  const exportConfig = ref<ExportSettingsConfig>(createInitialExportConfig());
  const cacheBytes = ref(INITIAL_CACHE_BYTES);
  const lastCacheClearedAt = ref('');
  const isClearingCache = ref(false);
  const cacheError = ref('');

  const startupDismissed = ref(false);
  const isStartupCheckOpen = ref(false);

  const appRuntimeInfo = ref<AppRuntimeInfo | null>(null);
  const isAppInfoLoaded = ref(false);
  const updateStatus = ref<UpdateCheckStatus>('idle');
  const updateLatestVersion = ref('');
  const updateMessage = ref('');

  const llmTestTokens = new Map<LlmProviderId, number>();
  let updateCheckSeq = 0;

  const activeLlmProvider = computed<LlmProviderConfig>(
    () => llmProviders.value.find((item) => item.id === activeLlmProviderId.value) ?? llmProviders.value[0]
  );

  /**
   * 个人已添加模型优先于内置预设展示，供 AI 助手与设置中心共用同一份选项列表
   */
  const modelOptions = computed(() =>
    [...llmProviders.value]
      .sort((left, right) => Number(Boolean(right.presetId)) - Number(Boolean(left.presetId)))
      .map(({ id, label, model }) => ({
        value: id,
        label,
        description: model && model !== label ? model : undefined,
      }))
  );

  const personalModels = computed<LlmProviderConfig[]>(() =>
    llmProviders.value.filter((item) => Boolean(item.presetId))
  );

  const isLlmReady = computed<boolean>(() => {
    const provider = activeLlmProvider.value;
    if (!provider) return false;
    if (!provider.baseUrl.trim() || !provider.model.trim()) return false;
    return !provider.requiresKey || provider.apiKey.trim().length > 0;
  });

  /**
   * 只要用户添加过个人模型，或在预设服务商中填写过密钥 / 启用了免密本机模型，即视为已配置过模型。
   */
  const hasConfiguredLlm = computed<boolean>(() => {
    return (
      isLlmReady.value || llmProviders.value.some((item) => Boolean(item.presetId) || item.apiKey.trim().length > 0)
    );
  });

  const needsFirstModel = computed<boolean>(() => !hasConfiguredLlm.value);

  const isQwenReady = computed<boolean>(
    () => qwenTts.value.workspaceId.trim().length > 0 && qwenTts.value.apiKey.trim().length > 0
  );

  const isGlobalProxyValid = computed<boolean>(() => isValidHttpUrl(globalProxyUrl.value));

  const appVersion = computed<string>(() => appRuntimeInfo.value?.version || FALLBACK_APP_VERSION);

  const startupChecks = computed<StartupCheckItem[]>(() => {
    const root = appStore.workspaceRoot || DEFAULT_WORKSPACE_ROOT;
    const llm = activeLlmProvider.value;
    const proxyHint = llm.proxyMode === 'direct' ? '直连' : llm.proxyMode === 'global' ? '全局代理' : '独立代理';

    return [
      {
        id: 'workspace',
        title: '本地工作根目录',
        status: root.trim().length > 0 ? 'ready' : 'missing',
        statusLabel: root.trim().length > 0 ? '可读写（演示）' : '未设置',
        detail: `${root}（含 projects / voices / cache）`,
        hint: '工程、原稿与参考干声默认保存在本地目录，后续接入真实磁盘校验。',
        targetTab: 'storage',
        actionLabel: '查看目录',
      },
      {
        id: 'audio',
        title: '本地音频与导出引擎',
        status: 'ready',
        statusLabel: '已就绪（演示）',
        detail: 'WAV / MP3 320k / FLAC / 分轨导出与 .lrc 时间轴字幕配置就绪',
        hint: '导出引擎链路将在音频模块接入后连通真实混音与封装。',
        targetTab: 'export',
      },
      {
        id: 'llm',
        title: '编剧与导演聊天模型',
        status: isLlmReady.value ? 'ready' : 'missing',
        statusLabel: isLlmReady.value ? `已就绪 · ${llm.label}` : '待配置',
        detail: isLlmReady.value
          ? `${llm.label} · ${llm.model}（${proxyHint}）`
          : `当前默认 ${llm.label} 尚未填写演示 API Key`,
        hint: '未配置云端服务时仍可查看本地作品、编辑已有剧本和浏览素材。',
        targetTab: 'models',
        actionLabel: '去配置模型',
      },
      {
        id: 'tts',
        title: '百炼千问配音与音色设计',
        status: isQwenReady.value ? 'ready' : 'missing',
        statusLabel: isQwenReady.value ? '已配置（会话演示）' : '待配置',
        detail: isQwenReady.value
          ? `阿里云百炼北京 · 业务空间 ${qwenTts.value.workspaceId}`
          : '尚未填写阿里云百炼北京地域的业务空间 ID 与演示密钥',
        hint: '本阶段仅作交互演示，不上传样音、不请求云端、不产生费用。',
        targetTab: 'speech',
        actionLabel: '去配置语音',
      },
    ];
  });

  const readyCheckCount = computed<number>(() => startupChecks.value.filter((item) => item.status === 'ready').length);
  const missingCheckCount = computed<number>(
    () => startupChecks.value.filter((item) => item.status === 'missing').length
  );
  const isAllEnvironmentReady = computed<boolean>(() => missingCheckCount.value === 0);
  const shouldPromptOnStartup = computed<boolean>(() => !startupDismissed.value && missingCheckCount.value > 0);

  const getLlmProvider = (id: LlmProviderId): LlmProviderConfig | undefined =>
    llmProviders.value.find((item) => item.id === id);

  const loadAppRuntimeInfo = async (): Promise<void> => {
    if (isAppInfoLoaded.value) return;
    const info = await getSettingsService().getAppRuntimeInfo();
    appRuntimeInfo.value = info;
    isAppInfoLoaded.value = true;
  };

  const setActiveLlmProvider = (id: LlmProviderId): void => {
    if (!llmProviders.value.some((item) => item.id === id)) return;
    activeLlmProviderId.value = id;
  };

  const addLlmModel = (presetId: LlmPresetId, input: AddLlmModelInput): LlmProviderId => {
    const preset = llmPresets.find((item) => item.id === presetId);
    if (!preset) throw new Error('请选择模型服务商');

    const model = input.model.trim();
    if (!model) throw new Error('请填写模型 ID');
    if (model.length > 120) throw new Error('模型 ID 不能超过 120 个字符');

    const rawLabel = input.label.trim();
    if (rawLabel.length > 60) throw new Error('显示名称不能超过 60 个字符');
    const label = rawLabel || model;
    if (llmProviders.value.some((item) => item.label === label)) {
      throw new Error('名称已存在，请使用不同的显示名称');
    }

    if (!isValidHttpUrl(input.baseUrl)) {
      throw new Error('请填写有效的 HTTP 或 HTTPS 接口地址');
    }

    if (input.proxyMode === 'custom' && !isValidHttpUrl(input.customProxyUrl)) {
      throw new Error('请填写有效的 HTTP 或 HTTPS 独立代理地址');
    }

    const id = generateModelId();
    const isFirstAddedModel = personalModels.value.length === 0;
    llmProviders.value.push({
      ...preset,
      id,
      presetId,
      label,
      model,
      baseUrl: input.baseUrl.trim(),
      apiKey: input.apiKey.trim(),
      proxyMode: input.proxyMode,
      customProxyUrl: input.proxyMode === 'custom' ? input.customProxyUrl.trim() : '',
      lastTestStatus: 'idle',
      lastTestMessage: '',
    });

    if (isFirstAddedModel) {
      activeLlmProviderId.value = id;
    }
    return id;
  };

  const removeLlmModel = (id: LlmProviderId): void => {
    const index = llmProviders.value.findIndex((item) => item.id === id && Boolean(item.presetId));
    if (index < 0) return;

    llmProviders.value.splice(index, 1);
    llmTestTokens.delete(id);

    if (activeLlmProviderId.value === id) {
      const nextPersonal = llmProviders.value.find((item) => Boolean(item.presetId));
      activeLlmProviderId.value = nextPersonal?.id ?? 'deepseek';
    }
  };

  const updateLlmProvider = (id: LlmProviderId, patch: LlmProviderPatch): void => {
    const target = getLlmProvider(id);
    if (!target) return;
    Object.assign(target, patch);
    // 修改配置立即清除旧测试状态，并递增令牌防止迟到的旧检测覆盖当前结果。
    llmTestTokens.set(id, (llmTestTokens.get(id) ?? 0) + 1);
    target.lastTestStatus = 'idle';
    target.lastTestMessage = '';
  };

  const testLlmConnection = async (id: LlmProviderId): Promise<ConnectionTestResult> => {
    const target = getLlmProvider(id);
    if (!target) {
      return { ok: false, message: '未找到对应的模型配置' };
    }
    if (target.lastTestStatus === 'testing') {
      return { ok: false, message: '正在检测中，请稍候' };
    }

    const token = (llmTestTokens.get(id) ?? 0) + 1;
    llmTestTokens.set(id, token);
    target.lastTestStatus = 'testing';
    target.lastTestMessage = '正在执行模拟连通检测…';

    try {
      const result = await getSettingsService().testLlmConnection({ ...target }, globalProxyUrl.value);
      if (llmTestTokens.get(id) !== token) {
        return result;
      }
      const latest = getLlmProvider(id);
      if (latest) {
        latest.lastTestStatus = result.ok ? 'ok' : 'error';
        latest.lastTestMessage = result.message;
      }
      return result;
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : '模拟检测发生异常，请重试';
      if (llmTestTokens.get(id) === token) {
        const latest = getLlmProvider(id);
        if (latest) {
          latest.lastTestStatus = 'error';
          latest.lastTestMessage = message;
        }
      }
      return { ok: false, message };
    }
  };

  const saveQwenTts = (input: QwenTtsEditableFields): void => {
    const workspaceId = input.workspaceId.trim();
    const apiKey = input.apiKey.trim();
    if (!workspaceId || !apiKey) {
      throw new Error('请填写业务空间 ID 和 API Key');
    }
    const customProxyUrl = input.proxyMode === 'custom' ? input.customProxyUrl.trim() : qwenTts.value.customProxyUrl;
    const proxyError = validateProxyConfig(input.proxyMode, customProxyUrl, globalProxyUrl.value);
    if (proxyError) {
      throw new Error(proxyError);
    }

    qwenTts.value = {
      workspaceId,
      apiKey,
      proxyMode: input.proxyMode,
      customProxyUrl,
      lastTestStatus: 'idle',
      lastTestMessage: '',
    };
  };

  /**
   * 仅测试传入的语音服务输入（草稿或已保存配置），绝不修改已保存状态、不生成语音。
   */
  const testQwenConnection = async (input: QwenTtsEditableFields): Promise<ConnectionTestResult> => {
    try {
      return await getSettingsService().testQwenConnection(
        {
          workspaceId: input.workspaceId,
          apiKey: input.apiKey,
          proxyMode: input.proxyMode,
          customProxyUrl: input.customProxyUrl,
        },
        globalProxyUrl.value
      );
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error && error.message ? error.message : '模拟语音检测发生异常，请重试',
      };
    }
  };

  const updateGlobalProxy = (nextUrl: string): void => {
    globalProxyUrl.value = nextUrl.trim();
  };

  const updateWorkspaceRoot = (nextRoot: string): void => {
    appStore.setWorkspaceRoot(nextRoot);
  };

  const resetWorkspaceRoot = (): void => {
    appStore.resetWorkspaceRoot();
  };

  const updateExportConfig = (patch: Partial<ExportSettingsConfig>): void => {
    Object.assign(exportConfig.value, patch);
  };

  const clearAudioCache = async (): Promise<number> => {
    if (isClearingCache.value || cacheBytes.value === 0) return 0;
    isClearingCache.value = true;
    cacheError.value = '';
    try {
      const result = await getSettingsService().clearAudioCache(cacheBytes.value);
      cacheBytes.value = result.remainingBytes;
      lastCacheClearedAt.value = result.clearedAtLabel;
      return result.freedBytes;
    } catch (error) {
      cacheError.value = error instanceof Error && error.message ? error.message : '缓存清理失败，请重试';
      throw error;
    } finally {
      isClearingCache.value = false;
    }
  };

  const checkForUpdates = async (): Promise<void> => {
    if (updateStatus.value === 'checking') return;
    const seq = ++updateCheckSeq;
    updateStatus.value = 'checking';
    updateLatestVersion.value = '';
    updateMessage.value = '正在检查更新（模拟）…';

    try {
      const result = await getSettingsService().checkForUpdates(appVersion.value);
      if (seq !== updateCheckSeq) return;
      updateStatus.value = result.status;
      updateLatestVersion.value = result.latestVersion ?? '';
      updateMessage.value = result.message;
    } catch (error) {
      if (seq !== updateCheckSeq) return;
      updateStatus.value = 'error';
      updateLatestVersion.value = '';
      updateMessage.value = error instanceof Error && error.message ? error.message : '检查更新失败，请重试';
    }
  };

  const resetUpdateCheck = (): void => {
    updateCheckSeq += 1;
    updateStatus.value = 'idle';
    updateLatestVersion.value = '';
    updateMessage.value = '';
  };

  const openStartupCheck = (): void => {
    isStartupCheckOpen.value = true;
  };

  const dismissStartupCheck = (remember = true): void => {
    isStartupCheckOpen.value = false;
    if (remember) {
      startupDismissed.value = true;
    }
  };

  const jumpToSettingsFromCheck = (tab: SettingsTabId = 'models'): void => {
    dismissStartupCheck(true);
    appStore.openSettings(tab);
  };

  const resetSettings = (): void => {
    llmTestTokens.clear();
    updateCheckSeq += 1;
    activeLlmProviderId.value = 'deepseek';
    llmProviders.value = llmPresets.map((preset) => ({ ...preset }));
    qwenTts.value = createInitialQwenTts();
    globalProxyUrl.value = DEFAULT_GLOBAL_PROXY_URL;
    exportConfig.value = createInitialExportConfig();
    cacheBytes.value = INITIAL_CACHE_BYTES;
    lastCacheClearedAt.value = '';
    isClearingCache.value = false;
    cacheError.value = '';
    startupDismissed.value = false;
    isStartupCheckOpen.value = false;
    updateStatus.value = 'idle';
    updateLatestVersion.value = '';
    updateMessage.value = '';
  };

  return {
    llmPresets,
    activeLlmProviderId,
    activeLlmProvider,
    modelOptions,
    llmProviders,
    personalModels,
    qwenTts,
    globalProxyUrl,
    isGlobalProxyValid,
    exportConfig,
    cacheBytes,
    lastCacheClearedAt,
    isClearingCache,
    cacheError,
    startupDismissed,
    isStartupCheckOpen,
    appRuntimeInfo,
    appVersion,
    updateStatus,
    updateLatestVersion,
    updateMessage,
    isLlmReady,
    hasConfiguredLlm,
    needsFirstModel,
    isQwenReady,
    startupChecks,
    readyCheckCount,
    missingCheckCount,
    isAllEnvironmentReady,
    shouldPromptOnStartup,
    getLlmProvider,
    loadAppRuntimeInfo,
    setActiveLlmProvider,
    addLlmModel,
    removeLlmModel,
    updateLlmProvider,
    testLlmConnection,
    saveQwenTts,
    testQwenConnection,
    updateGlobalProxy,
    updateWorkspaceRoot,
    resetWorkspaceRoot,
    updateExportConfig,
    clearAudioCache,
    checkForUpdates,
    resetUpdateCheck,
    openStartupCheck,
    dismissStartupCheck,
    jumpToSettingsFromCheck,
    resetSettings,
  };
});
