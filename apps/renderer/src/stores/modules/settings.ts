import { MODEL_PRESETS } from '@foleystage/shared';
import type {
  AppRuntimeInfo,
  ChatModelSettings,
  ModelFields,
  ModelProvider,
  SettingsChange,
  SettingsSnapshot,
  ArkSpeechDraft,
  SpeechEngine,
  SpeechDraft,
  StudioPreferences,
  ThinkingEffort,
} from '@foleystage/shared';

import { DEFAULT_WORKSPACE_ROOT } from '@/constants';
import { createDefaultSettingsSnapshot, getSettingsService } from '@/services';
import type {
  AddLlmModelInput,
  ConnectionTestResult,
  ExportSettingsConfig,
  LoudnessTarget,
  ModelConnectionState,
  SelectOption,
  SettingsLoadStatus,
  SettingsTabId,
  StartupCheckItem,
  UpdateCheckStatus,
} from '@/types';
import { isValidHttpUrl } from '@/utils';

import { useAppStore } from './app';

const PRESET_PROVIDERS = Object.keys(MODEL_PRESETS) as ModelProvider[];

const loudnessToUi = (value: StudioPreferences['loudnessTarget']): LoudnessTarget =>
  value === -16 ? '-16' : value === -14 ? '-14' : 'raw';

const loudnessFromUi = (value: LoudnessTarget): StudioPreferences['loudnessTarget'] =>
  value === '-16' ? -16 : value === '-14' ? -14 : null;

/**
 * 设置中心、全局 AI 输入栏与启动环境检测共用的唯一状态仓库。
 *
 * 所有模型、思考强度、代理、语音与应用偏好均经由 settingsService 读写主进程 S2 快照，
 * 前端严禁缓存明文密钥或回落虚假成功，并按提交顺序串行化 apply 避免响应倒序覆盖。
 */
export const useSettingsStore = defineStore('settings', () => {
  const appStore = useAppStore();

  const snapshot = ref<SettingsSnapshot>(createDefaultSettingsSnapshot());
  const loadStatus = ref<SettingsLoadStatus>('idle');
  const loadError = ref('');
  const isMutating = ref(false);

  const modelTestStates = reactive<Record<string, ModelConnectionState>>({});
  const modelTestTokens = new Map<string, number>();

  const cacheBytes = ref(0);
  const cacheRevision = ref('');
  const workspaceReady = ref(false);
  const audioReady = ref(false);
  let inspectionSeq = 0;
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

  let readSeq = 0;
  let commitSeq = 0;
  let applyQueue: Promise<void> = Promise.resolve();
  let updateCheckSeq = 0;

  const commitSnapshot = (next: SettingsSnapshot): void => {
    commitSeq += 1;
    snapshot.value = next;
    loadStatus.value = 'ready';
    loadError.value = '';
    startupDismissed.value = next.skipStartupCheck;
    appStore.setWorkspaceRoot(next.workRoot || DEFAULT_WORKSPACE_ROOT);
  };

  const enqueueApply = (change: SettingsChange): Promise<SettingsSnapshot> => {
    const run = applyQueue.then(async () => {
      isMutating.value = true;
      try {
        const next = await getSettingsService().applySettings(change);
        const previousRoot = snapshot.value.workRoot;
        commitSnapshot(next);
        if (previousRoot !== next.workRoot) await refreshLocal();
        if (change.type === 'globalProxy')
          for (const model of next.models) if (model.proxyMode === 'global') clearModelTestState(model.id);
        return next;
      } finally {
        isMutating.value = false;
      }
    });
    applyQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  const presetTemplates = PRESET_PROVIDERS.map((provider) => {
    const [label, model, baseUrl] = MODEL_PRESETS[provider];
    return {
      provider,
      label,
      model,
      baseUrl,
      proxyMode: (['gemini', 'openai', 'anthropic'].includes(provider)
        ? 'global'
        : 'direct') as ChatModelSettings['proxyMode'],
    };
  });

  const models = computed<ChatModelSettings[]>(() => snapshot.value.models);
  const personalModels = computed<ChatModelSettings[]>(() => models.value.filter((item) => !item.preset));
  const presetModels = computed<ChatModelSettings[]>(() => models.value.filter((item) => item.preset));
  const configuredModels = computed<ChatModelSettings[]>(() => models.value.filter((item) => item.configured));

  const activeModelId = computed<string | null>(() => snapshot.value.activeModelId);
  const activeModel = computed<ChatModelSettings | null>(() => {
    if (!activeModelId.value) return null;
    return models.value.find((item) => item.id === activeModelId.value) ?? null;
  });

  const needsFirstModel = computed<boolean>(() => activeModelId.value === null);
  const hasConfiguredModel = computed<boolean>(() => activeModel.value !== null);

  const isLlmReady = computed<boolean>(() => {
    const current = activeModel.value;
    if (!current || !current.baseUrl.trim() || !current.model.trim()) return false;
    return (
      (current.provider === 'ollama' || current.hasKey) && (current.proxyMode !== 'global' || isGlobalProxyValid.value)
    );
  });

  /**
   * 仅列出已配置模型（个人模型排在预设之前），供全局 AI 输入框与设置共用切换
   */
  const modelOptions = computed<SelectOption[]>(() =>
    configuredModels.value.map(({ id, label, model }) => ({
      value: id,
      label,
      description: model && model !== label ? model : undefined,
    }))
  );

  const speech = computed<SettingsSnapshot['speech']>(() => snapshot.value.speech);
  const ark = computed(() => snapshot.value.ark);
  const isArkReady = computed(
    () =>
      ark.value.hasKey &&
      ark.value.hasAccessKeys &&
      ark.value.sampleCount > 0 &&
      (ark.value.proxyMode !== 'global' || isGlobalProxyValid.value)
  );
  const isQwenReady = computed<boolean>(
    () =>
      speech.value.workspaceId.trim().length > 0 &&
      speech.value.hasKey &&
      (speech.value.proxyMode !== 'global' || isGlobalProxyValid.value)
  );

  const globalProxyUrl = computed<string>(() => snapshot.value.globalProxyUrl);
  const isGlobalProxyValid = computed<boolean>(() => isValidHttpUrl(globalProxyUrl.value));

  const exportConfig = computed<ExportSettingsConfig>(() => ({
    defaultFormat: snapshot.value.exportFormat,
    defaultLoudness: loudnessToUi(snapshot.value.loudnessTarget),
    exportLrcSubtitle: snapshot.value.withLrc,
  }));

  const appVersion = computed<string>(() => appRuntimeInfo.value?.version || '');

  const startupChecks = computed<StartupCheckItem[]>(() => {
    const root = snapshot.value.workRoot || DEFAULT_WORKSPACE_ROOT;
    const llm = activeModel.value;
    const proxyHint = llm?.proxyMode === 'global' ? '全局代理' : llm?.proxyMode === 'custom' ? '独立代理' : '直连';

    return [
      {
        id: 'workspace',
        title: '本地工作根目录',
        status: workspaceReady.value ? 'ready' : 'missing',
        statusLabel: workspaceReady.value ? '可读写' : '不可读写',
        detail: `${root}（含 projects / voices / imports / cache）`,
        hint: '修改根目录仅影响后续新增文件，不会自动迁移已有文件。',
        targetTab: 'storage',
        actionLabel: '查看目录',
      },
      {
        id: 'audio',
        title: '本地音频处理',
        status: audioReady.value ? 'ready' : 'missing',
        statusLabel: audioReady.value ? '已就绪' : '不可用',
        detail: '检测 WAV 播放支持和本机离线音频渲染。',
        hint: '此项不包含扬声器和成片导出测试。',
        targetTab: 'export',
      },
      {
        id: 'llm',
        title: '编剧与导演聊天模型',
        status: isLlmReady.value ? 'ready' : 'missing',
        statusLabel: isLlmReady.value && llm ? `已配置 · ${llm.label}` : '待配置',
        detail:
          isLlmReady.value && llm
            ? `${llm.label} · ${llm.model}（${proxyHint}）`
            : llm
              ? `当前默认 ${llm.label} 的密钥、型号或代理配置不完整`
              : '尚未添加或启用聊天模型',
        hint: '未配置云端服务时仍可浏览本地作品、音色与素材，设置页可随时补填。',
        targetTab: 'models',
        actionLabel: '去配置模型',
      },
      {
        id: 'tts',
        title: '配音引擎',
        status: isQwenReady.value || isArkReady.value ? 'ready' : 'missing',
        statusLabel: isQwenReady.value || isArkReady.value ? '已配置' : '待配置',
        detail:
          [isQwenReady.value && '百炼千问', isArkReady.value && '火山方舟'].filter(Boolean).join('、') ||
          '请配置百炼千问或火山方舟',
        hint: '密钥经桌面安全存储加密保存，连接检测仅在手动点击后触发。',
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
  const shouldPromptOnStartup = computed<boolean>(
    () => loadStatus.value === 'ready' && !startupDismissed.value && missingCheckCount.value > 0
  );

  const getModelById = (id: string): ChatModelSettings | undefined => models.value.find((item) => item.id === id);

  const getModelTestState = (id: string): ModelConnectionState =>
    modelTestStates[id] ?? { status: 'idle', message: '' };

  const clearModelTestState = (id: string): void => {
    modelTestTokens.set(id, (modelTestTokens.get(id) ?? 0) + 1);
    delete modelTestStates[id];
  };

  const refreshLocal = async (): Promise<void> => {
    const seq = ++inspectionSeq;
    try {
      const result = await getSettingsService().inspectLocal();
      if (seq !== inspectionSeq || result.workRoot !== snapshot.value.workRoot) return;
      workspaceReady.value = result.workspaceReady;
      audioReady.value = result.audioReady;
      cacheBytes.value = result.cacheBytes ?? 0;
      cacheRevision.value = result.cacheRevision;
      lastCacheClearedAt.value = result.cacheClearedAt ? new Date(result.cacheClearedAt).toLocaleString() : '';
      cacheError.value = result.cacheBytes === null ? '无法读取缓存，请检查工作目录及权限。' : '';
    } catch {
      if (seq !== inspectionSeq) return;
      workspaceReady.value = false;
      audioReady.value = false;
      cacheBytes.value = 0;
      cacheRevision.value = '';
      lastCacheClearedAt.value = '';
      cacheError.value = '读取本地环境失败，请重试。';
    }
  };

  const loadSettings = async (): Promise<boolean> => {
    const seq = ++readSeq;
    const baseCommit = commitSeq;
    loadStatus.value = 'loading';
    loadError.value = '';
    try {
      const next = await getSettingsService().readSettings();
      if (seq !== readSeq || baseCommit !== commitSeq) return true;
      commitSnapshot(next);
      await refreshLocal();
      return true;
    } catch (error) {
      if (seq !== readSeq || baseCommit !== commitSeq) return false;
      loadStatus.value = 'error';
      loadError.value = error instanceof Error && error.message ? error.message : '读取应用设置失败，请重试。';
      return false;
    }
  };

  const ensureLoaded = async (): Promise<boolean> => {
    if (loadStatus.value === 'ready') return true;
    return loadSettings();
  };

  const loadAppRuntimeInfo = async (): Promise<void> => {
    if (isAppInfoLoaded.value) return;
    const info = await getSettingsService().getAppRuntimeInfo();
    appRuntimeInfo.value = info;
    isAppInfoLoaded.value = Boolean(info);
  };

  const addModel = async (provider: ModelProvider, input: AddLlmModelInput): Promise<string> => {
    const previousIds = new Set(models.value.map((item) => item.id));
    const fields: ModelFields = {
      model: input.model.trim(),
      baseUrl: input.baseUrl.trim(),
      proxyMode: input.proxyMode,
      customProxyUrl: input.proxyMode === 'custom' ? input.customProxyUrl.trim() : '',
    };
    const trimmedKey = input.apiKey.trim();
    if (trimmedKey) {
      fields.apiKey = trimmedKey;
    }

    const next = await enqueueApply({
      type: 'addModel',
      provider,
      label: input.label.trim(),
      fields,
    });
    const created = next.models.find((item) => !item.preset && !previousIds.has(item.id));
    return created?.id ?? next.activeModelId ?? '';
  };

  const updateModel = async (id: string, fields: Partial<ModelFields>): Promise<SettingsSnapshot> => {
    clearModelTestState(id);
    return enqueueApply({
      type: 'updateModel',
      id,
      fields,
    });
  };

  const activateModel = async (id: string): Promise<SettingsSnapshot> => enqueueApply({ type: 'activateModel', id });

  const removeModel = async (id: string): Promise<SettingsSnapshot> => {
    clearModelTestState(id);
    return enqueueApply({ type: 'removeModel', id });
  };

  const setThinkingEffort = async (effort: ThinkingEffort | null, id?: string): Promise<SettingsSnapshot | null> => {
    const targetId = id ?? activeModelId.value;
    if (!targetId) return null;
    const target = getModelById(targetId);
    if (!target) return null;
    return enqueueApply({
      type: 'setEffort',
      id: target.id,
      model: target.model,
      effort,
    });
  };

  const testModelConnection = async (id: string): Promise<ConnectionTestResult> => {
    const currentState = getModelTestState(id);
    if (currentState.status === 'testing') {
      return { ok: false, message: '正在检测中，请稍候。' };
    }
    const token = (modelTestTokens.get(id) ?? 0) + 1;
    modelTestTokens.set(id, token);
    modelTestStates[id] = { status: 'testing', message: '正在检测连接…' };

    try {
      const result = await getSettingsService().testConnection({ type: 'model', id });
      if (modelTestTokens.get(id) === token) {
        modelTestStates[id] = {
          status: result.ok ? 'ok' : 'error',
          message: result.message,
        };
      }
      return result;
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : '连接检测失败，请稍后重试。';
      if (modelTestTokens.get(id) === token) {
        modelTestStates[id] = { status: 'error', message };
      }
      return { ok: false, message };
    }
  };

  const saveArk = (draft: ArkSpeechDraft): Promise<SettingsSnapshot> => enqueueApply({ type: 'saveArk', draft });
  const syncArkSpeakers = (): Promise<SettingsSnapshot> => enqueueApply({ type: 'syncArkSpeakers' });
  const removeArk = (): Promise<SettingsSnapshot> => enqueueApply({ type: 'removeArk' });
  const preflightSpeech = (engine: SpeechEngine): Promise<ConnectionTestResult> =>
    getSettingsService().preflightSpeech(engine);

  const saveSpeech = async (draft: SpeechDraft): Promise<SettingsSnapshot> =>
    enqueueApply({
      type: 'saveSpeech',
      draft,
    });

  const testSpeechConnection = async (draft?: SpeechDraft): Promise<ConnectionTestResult> =>
    getSettingsService().testConnection(draft ? { type: 'speech', draft } : { type: 'speech' });

  const updateGlobalProxy = async (url: string): Promise<SettingsSnapshot> =>
    enqueueApply({
      type: 'globalProxy',
      url: url.trim(),
    });

  const updatePreferences = async (patch: Partial<StudioPreferences>): Promise<SettingsSnapshot> =>
    enqueueApply({
      type: 'preferences',
      patch,
    });

  const updateExportConfig = async (patch: Partial<ExportSettingsConfig>): Promise<SettingsSnapshot> => {
    const prefPatch: Partial<StudioPreferences> = {};
    if (patch.defaultFormat !== undefined) prefPatch.exportFormat = patch.defaultFormat;
    if (patch.defaultLoudness !== undefined) prefPatch.loudnessTarget = loudnessFromUi(patch.defaultLoudness);
    if (patch.exportLrcSubtitle !== undefined) prefPatch.withLrc = patch.exportLrcSubtitle;
    return updatePreferences(prefPatch);
  };

  const updateWorkspaceRoot = async (workRoot: string): Promise<SettingsSnapshot> =>
    updatePreferences({ workRoot: workRoot.trim() || DEFAULT_WORKSPACE_ROOT });

  const resetWorkspaceRoot = async (): Promise<SettingsSnapshot> =>
    updatePreferences({ workRoot: DEFAULT_WORKSPACE_ROOT });

  const clearAudioCache = async (revision = cacheRevision.value): Promise<number> => {
    if (isClearingCache.value || cacheBytes.value === 0) return 0;
    isClearingCache.value = true;
    cacheError.value = '';
    try {
      const freed = await getSettingsService().clearAudioCache(revision);
      await refreshLocal();
      return freed;
    } catch (error) {
      await refreshLocal();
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
    updateMessage.value = '正在检查更新…';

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
      if (loadStatus.value === 'ready' && !snapshot.value.skipStartupCheck) {
        void updatePreferences({ skipStartupCheck: true }).catch(() => {
          startupDismissed.value = snapshot.value.skipStartupCheck;
          loadError.value = '未能保存跳过选择，下次启动将重新检测。';
        });
      }
    }
  };

  const jumpToSettingsFromCheck = (tab: SettingsTabId = 'models'): void => {
    dismissStartupCheck(true);
    appStore.openSettings(tab);
  };

  const resetSettingsState = (): void => {
    readSeq += 1;
    commitSeq += 1;
    updateCheckSeq += 1;
    applyQueue = Promise.resolve();
    modelTestTokens.clear();
    for (const key of Object.keys(modelTestStates)) {
      delete modelTestStates[key];
    }
    snapshot.value = createDefaultSettingsSnapshot();
    loadStatus.value = 'idle';
    loadError.value = '';
    isMutating.value = false;
    inspectionSeq++;
    cacheRevision.value = '';
    workspaceReady.value = false;
    audioReady.value = false;
    cacheBytes.value = 0;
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
    snapshot,
    loadStatus,
    loadError,
    isMutating,
    presetTemplates,
    models,
    personalModels,
    presetModels,
    configuredModels,
    activeModelId,
    activeModel,
    modelOptions,
    needsFirstModel,
    hasConfiguredModel,
    isLlmReady,
    speech,
    isQwenReady,
    ark,
    isArkReady,
    saveArk,
    removeArk,
    syncArkSpeakers,
    preflightSpeech,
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
    startupChecks,
    readyCheckCount,
    missingCheckCount,
    isAllEnvironmentReady,
    shouldPromptOnStartup,
    getModelById,
    getModelTestState,
    clearModelTestState,
    loadSettings,
    ensureLoaded,
    loadAppRuntimeInfo,
    addModel,
    updateModel,
    activateModel,
    removeModel,
    setThinkingEffort,
    testModelConnection,
    saveSpeech,
    testSpeechConnection,
    updateGlobalProxy,
    updatePreferences,
    updateExportConfig,
    updateWorkspaceRoot,
    resetWorkspaceRoot,
    clearAudioCache,
    cacheRevision,
    refreshLocal,
    checkForUpdates,
    resetUpdateCheck,
    openStartupCheck,
    dismissStartupCheck,
    jumpToSettingsFromCheck,
    resetSettingsState,
  };
});
