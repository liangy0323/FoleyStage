import { MODEL_PRESETS, PRESET_PROVIDERS, getThinkingCapability } from '@foleystage/shared';
import type {
  AppRuntimeInfo,
  ChatModelSettings,
  ConnectionCheck,
  PresetProvider,
  ServiceProxy,
  SettingsChange,
  SettingsSnapshot,
} from '@foleystage/shared';

import { DEFAULT_WORKSPACE_ROOT } from '@/constants';
import type { ConnectionTestResult, SettingsService, UpdateCheckResult } from '@/types';
import { isValidHttpUrl, normalizeWorkspaceRoot } from '@/utils';

const wait = (ms: number): Promise<void> =>
  ms > 0 ? new Promise<void>((resolve) => setTimeout(resolve, ms)) : Promise.resolve();

/**
 * 清洗 Electron IPC 包装后的错误前缀，仅保留主进程 SettingsError 的可读中文说明
 */
export const extractSettingsErrorMessage = (error: unknown, fallback: string): string => {
  if (!(error instanceof Error) || !error.message.trim()) {
    return fallback;
  }
  const stripped = error.message
    .replace(/^Error invoking remote method '[^']+':\s*/i, '')
    .replace(/^(?:SettingsError|Error):\s*/i, '')
    .trim();
  return stripped || fallback;
};

/**
 * 根据共享 MODEL_PRESETS 构造单个未配置预设模板（仅用于初始占位与内存模拟）
 */
export const createPresetModelTemplate = (provider: PresetProvider): ChatModelSettings => {
  const [label, model, baseUrl] = MODEL_PRESETS[provider];
  return {
    id: provider,
    label,
    provider,
    model,
    baseUrl,
    preset: true,
    configured: false,
    hasKey: false,
    proxyMode: ['gemini', 'openai', 'anthropic'].includes(provider) ? 'global' : 'direct',
    customProxyUrl: '',
    effort: null,
    capability: getThinkingCapability(provider, model),
  };
};

/**
 * 构造初始未读取前的空快照模板（严格对齐 S2 初始默认值，不代表已读取成功）
 */
export const createDefaultSettingsSnapshot = (): SettingsSnapshot => ({
  models: PRESET_PROVIDERS.map(createPresetModelTemplate),
  activeModelId: null,
  globalProxyUrl: 'http://127.0.0.1:7897',
  ark: {
    hasKey: false,
    hasAccessKeys: false,
    catalogCount: 0,
    avatarCount: 0,
    sampleCount: 0,
    proxyMode: 'direct',
    customProxyUrl: '',
  },
  speech: {
    workspaceId: '',
    hasKey: false,
    proxyMode: 'direct',
    customProxyUrl: '',
  },
  workRoot: DEFAULT_WORKSPACE_ROOT,
  exportFormat: 'wav',
  loudnessTarget: -16,
  withLrc: true,
  skipStartupCheck: false,
});

/**
 * 深拷贝设置快照，确保外部引用不会意外修改内部状态
 */
export const cloneSettingsSnapshot = (snapshot: SettingsSnapshot): SettingsSnapshot => ({
  ...snapshot,
  ark: { ...snapshot.ark },
  speech: { ...snapshot.speech },
  models: snapshot.models.map((item) => ({
    ...item,
    capability: {
      levels: [...item.capability.levels],
      defaultLevel: item.capability.defaultLevel,
    },
  })),
});

/**
 * 校验单个服务配置的代理策略，返回可读错误文案（为空表示通过）
 */
export const validateProxyConfig = (
  proxyMode: ServiceProxy['proxyMode'],
  customProxyUrl: string,
  globalProxyUrl: string
): string => {
  if (proxyMode === 'global' && !isValidHttpUrl(globalProxyUrl)) {
    return '已选择全局代理，请先在「网络代理」填写有效的 HTTP 或 HTTPS 地址';
  }
  if (proxyMode === 'custom' && !isValidHttpUrl(customProxyUrl)) {
    return '请填写有效的 HTTP 或 HTTPS 独立代理地址';
  }
  return '';
};

const normalizeHttpAddress = (raw: string, isProxy = false): string => {
  const value = raw.trim();
  const message = isProxy ? '请填写有效的 HTTP 或 HTTPS 代理地址。' : '请填写有效的 HTTP 或 HTTPS 接口地址。';
  if (!/^https?:\/\//i.test(value) || /[\s\\?#]/.test(value)) {
    throw new Error(message);
  }
  try {
    const parsed = new URL(value);
    if (parsed.username || parsed.password || (isProxy && parsed.pathname !== '/')) {
      throw new Error(message);
    }
    return parsed.href.replace(/\/+$/, '');
  } catch {
    throw new Error(message);
  }
};

const normalizeBeijingWorkspaceId = (input: string): string => {
  const raw = input.trim().toLowerCase();
  const matched = raw.match(/^https:\/\/([a-z0-9-]+)\.cn-beijing\.maas\.aliyuncs\.com(?:\/[^?#\\]*)?$/)?.[1] ?? raw;
  if (matched.startsWith('sk-') || !/^(?=.*[a-z])[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(matched)) {
    throw new Error('请填写北京业务空间 ID 或完整的北京业务空间地址，不能使用 API Key 的数字 ID。');
  }
  return matched;
};

const createSimulatedLocalMaintenance = (
  workRoot: () => string,
  options?: {
    delayMs?: number;
    updateOutcome?: 'current' | 'available' | 'error';
    availableVersion?: string;
    failClearCacheOnce?: boolean;
  }
): Pick<SettingsService, 'getAppRuntimeInfo' | 'inspectLocal' | 'clearAudioCache' | 'checkForUpdates'> => {
  const delayMs = options?.delayMs ?? 180;
  let updateOutcome = options?.updateOutcome ?? 'current';
  const availableVersion = options?.availableVersion ?? '0.2.0';
  let demoCacheBytes = 184_320_000;
  let demoClearedAt: number | null = null;
  let failClearCacheOnce = options?.failClearCacheOnce ?? false;

  return {
    async getAppRuntimeInfo(): Promise<AppRuntimeInfo | null> {
      if (typeof window === 'undefined' || !window.electronAPI?.app?.getInfo) {
        return null;
      }
      try {
        return await window.electronAPI.app.getInfo();
      } catch {
        return null;
      }
    },

    async inspectLocal() {
      return {
        workRoot: workRoot(),
        workspaceReady: true,
        audioReady: true,
        cacheBytes: demoCacheBytes,
        cacheClearedAt: demoClearedAt,
        cacheRevision: 'demo',
      };
    },
    async clearAudioCache() {
      await wait(Math.min(delayMs, 160));
      if (failClearCacheOnce) {
        failClearCacheOnce = false;
        throw new Error('模拟清理失败');
      }
      const freed = demoCacheBytes;
      demoCacheBytes = 0;
      demoClearedAt = Date.now();
      return freed;
    },

    async checkForUpdates(currentVersion: string): Promise<UpdateCheckResult> {
      await wait(delayMs);
      if (updateOutcome === 'error') {
        updateOutcome = 'current';
        return {
          status: 'error',
          message: '模拟检查失败：无法连接更新通道（未访问发布服务），请点击重试',
        };
      }
      if (updateOutcome === 'available') {
        return {
          status: 'available',
          latestVersion: availableVersion,
          message: `发现可用新版本 v${availableVersion}（模拟结果，未下载安装）`,
        };
      }
      return {
        status: 'current',
        message: `已是最新版本 v${currentVersion}（模拟结果，未访问发布服务）`,
      };
    },
  };
};

/**
 * 正式桌面端设置服务适配器：所有读写与检测直连 S2 window.electronAPI.settings，
 * 桥接不可用或主进程拒绝时如实抛错，绝不回落到虚假成功。
 */
export const createElectronSettingsService = (): SettingsService => {
  const requireSettingsBridge = (): NonNullable<Window['electronAPI']>['settings'] => {
    if (typeof window === 'undefined' || !window.electronAPI?.settings) {
      throw new Error('桌面设置服务暂不可用，请确认在桌面端运行后重试。');
    }
    return window.electronAPI.settings;
  };

  return {
    async readSettings(): Promise<SettingsSnapshot> {
      try {
        const snapshot = await requireSettingsBridge().read();
        return cloneSettingsSnapshot(snapshot);
      } catch (error) {
        throw new Error(extractSettingsErrorMessage(error, '读取应用设置失败，请重试。'), { cause: error });
      }
    },

    async applySettings(change: SettingsChange): Promise<SettingsSnapshot> {
      try {
        const snapshot = await requireSettingsBridge().apply(change);
        return cloneSettingsSnapshot(snapshot);
      } catch (error) {
        throw new Error(extractSettingsErrorMessage(error, '保存设置失败，请检查输入后重试。'), { cause: error });
      }
    },

    async preflightSpeech(engine) {
      return requireSettingsBridge().preflightSpeech(engine);
    },

    async testConnection(input: ConnectionCheck): Promise<ConnectionTestResult> {
      try {
        return await requireSettingsBridge().test(input);
      } catch (error) {
        return {
          ok: false,
          message: extractSettingsErrorMessage(error, '连接检测失败，请稍后重试。'),
        };
      }
    },

    async getAppRuntimeInfo() {
      return window.electronAPI?.app.getInfo().catch(() => null) ?? null;
    },
    async inspectLocal() {
      const inspection = await requireSettingsBridge().inspectLocal();
      let audioReady = false;
      try {
        const context = new OfflineAudioContext(1, 128, 24000);
        const source = context.createOscillator();
        source.connect(context.destination);
        source.start();
        const rendered = await context.startRendering();
        audioReady = rendered.getChannelData(0).some((n) => n !== 0) && !!new Audio().canPlayType('audio/wav');
      } catch {
        // 检测失败只影响本地音频项，不影响保存的服务配置。
      }
      return { ...inspection, audioReady };
    },
    async clearAudioCache(revision) {
      try {
        return await requireSettingsBridge().clearCache(revision);
      } catch (error) {
        throw new Error(extractSettingsErrorMessage(error, '缓存清理失败，请重试。'), { cause: error });
      }
    },
    async checkForUpdates() {
      return requireSettingsBridge().checkUpdates();
    },
  };
};

/**
 * 仅供单元测试与隔离演示注入的内存设置适配器，严格镜像 S2 主进程语义（不写磁盘、不请求网络、不回显密钥）
 */
export const createDemoSettingsService = (options?: {
  delayMs?: number;
  initialSnapshot?: SettingsSnapshot;
  failReadOnce?: boolean;
  failApplyOnce?: boolean;
  updateOutcome?: 'current' | 'available' | 'error';
  availableVersion?: string;
  failLlmTestOnce?: boolean;
  failQwenTestOnce?: boolean;
  failClearCacheOnce?: boolean;
}): SettingsService => {
  const delayMs = options?.delayMs ?? 0;
  const maintenance = createSimulatedLocalMaintenance(() => state.workRoot, options);
  let state: SettingsSnapshot = options?.initialSnapshot
    ? cloneSettingsSnapshot(options.initialSnapshot)
    : createDefaultSettingsSnapshot();
  const modelSecrets = new Map<string, string>();
  let speechSecret = state.speech.hasKey ? 'demo-stored-speech-secret' : '';
  for (const item of state.models) {
    if (item.hasKey) {
      modelSecrets.set(item.id, `demo-stored-key-${item.id}`);
    }
  }

  let failReadOnce = options?.failReadOnce ?? false;
  let failApplyOnce = options?.failApplyOnce ?? false;
  let failLlmTestOnce = options?.failLlmTestOnce ?? false;
  let failQwenTestOnce = options?.failQwenTestOnce ?? false;
  let seq = 1;

  const findModel = (id: string): ChatModelSettings => {
    const found = state.models.find((item) => item.id === id);
    if (!found) {
      throw new Error('模型配置已不存在，请刷新设置。');
    }
    return found;
  };

  const reorderModels = (list: ChatModelSettings[]): ChatModelSettings[] => [
    ...list.filter((item) => !item.preset),
    ...PRESET_PROVIDERS.map(
      (provider) => list.find((item) => item.id === provider) ?? createPresetModelTemplate(provider)
    ),
  ];

  const modelLabel = (value: string, model: string, currentId?: string): string => {
    const trimmed = value.trim();
    if (trimmed.length > 60) throw new Error('显示名称不能超过 60 个字符。');
    const label = trimmed || model;
    if (state.models.some((item) => item.id !== currentId && item.label.toLowerCase() === label.toLowerCase())) {
      throw new Error('模型名称已存在，请更换显示名称。');
    }
    return label;
  };

  const resolveProxyForTest = (service: ServiceProxy): string | null => {
    if (service.proxyMode === 'direct') return null;
    if (service.proxyMode === 'global') {
      if (!state.globalProxyUrl.trim()) throw new Error('请先在网络代理中填写全局代理地址。');
      return normalizeHttpAddress(state.globalProxyUrl, true);
    }
    return normalizeHttpAddress(service.customProxyUrl, true);
  };

  return {
    async readSettings(): Promise<SettingsSnapshot> {
      await wait(delayMs);
      if (failReadOnce) {
        failReadOnce = false;
        throw new Error('模拟读取设置失败，请点击重试。');
      }
      return cloneSettingsSnapshot(state);
    },

    async applySettings(change: SettingsChange): Promise<SettingsSnapshot> {
      await wait(delayMs);
      if (failApplyOnce) {
        failApplyOnce = false;
        throw new Error('模拟写入设置失败，已保留原配置。');
      }

      const next = cloneSettingsSnapshot(state);

      if (change.type === 'globalProxy') {
        const cleaned = change.url.trim();
        next.globalProxyUrl = cleaned ? normalizeHttpAddress(cleaned, true) : '';
        state = next;
        return cloneSettingsSnapshot(state);
      }

      if (change.type === 'preferences') {
        if (change.patch.workRoot !== undefined) {
          const rawRoot = change.patch.workRoot.trim();
          next.workRoot = rawRoot ? normalizeWorkspaceRoot(rawRoot) : DEFAULT_WORKSPACE_ROOT;
        }
        if (change.patch.exportFormat !== undefined) next.exportFormat = change.patch.exportFormat;
        if (change.patch.loudnessTarget !== undefined) next.loudnessTarget = change.patch.loudnessTarget;
        if (change.patch.withLrc !== undefined) next.withLrc = change.patch.withLrc;
        if (change.patch.skipStartupCheck !== undefined) next.skipStartupCheck = change.patch.skipStartupCheck;
        state = next;
        return cloneSettingsSnapshot(state);
      }

      if (change.type === 'syncArkSpeakers') {
        throw new Error('请在桌面端同步火山内置音色。');
      }
      if (change.type === 'removeArk') {
        next.ark = createDefaultSettingsSnapshot().ark;
        state = next;
        return cloneSettingsSnapshot(state);
      }

      if (change.type === 'saveArk') {
        const draft = change.draft;
        const proxyErr = validateProxyConfig(draft.proxyMode, draft.customProxyUrl, next.globalProxyUrl);
        if (proxyErr) throw new Error(proxyErr);
        if (!(draft.apiKey === undefined ? next.ark.hasKey : draft.apiKey.trim())) {
          throw new Error('请填写火山方舟 API Key。');
        }
        next.ark = {
          ...next.ark,
          hasKey: true,
          ...(draft.accessKeys ? { hasAccessKeys: true, catalogCount: 0, avatarCount: 0, sampleCount: 0 } : {}),
          proxyMode: draft.proxyMode,
          customProxyUrl: draft.proxyMode === 'custom' ? normalizeHttpAddress(draft.customProxyUrl, true) : '',
        };
        state = next;
        return cloneSettingsSnapshot(state);
      }

      if (change.type === 'saveSpeech') {
        const draft = change.draft;
        const workspace = normalizeBeijingWorkspaceId(draft.workspaceId);
        const proxyErr = validateProxyConfig(draft.proxyMode, draft.customProxyUrl, next.globalProxyUrl);
        if (proxyErr) throw new Error(proxyErr);
        const customUrl = draft.proxyMode === 'custom' ? normalizeHttpAddress(draft.customProxyUrl, true) : '';

        const nextKey = draft.apiKey === undefined ? speechSecret : draft.apiKey.trim();
        if (!nextKey) {
          throw new Error('请填写百炼 API Key。');
        }
        speechSecret = nextKey;
        next.speech = {
          workspaceId: workspace,
          hasKey: true,
          proxyMode: draft.proxyMode,
          customProxyUrl: customUrl,
        };
        state = next;
        return cloneSettingsSnapshot(state);
      }

      if (change.type === 'addModel') {
        if (change.provider === 'ollama') throw new Error('不再支持新增本机 Ollama 模型。');
        const modelId = change.fields.model.trim();
        if (!modelId) throw new Error('请先填写模型 ID。');
        if (modelId.length > 120) throw new Error('模型 ID 不能超过 120 个字符。');
        const label = modelLabel(change.label, modelId);
        const baseUrl = normalizeHttpAddress(change.fields.baseUrl);
        const customProxyUrl =
          change.fields.proxyMode === 'custom' ? normalizeHttpAddress(change.fields.customProxyUrl, true) : '';
        const incomingKey = change.fields.apiKey?.trim() ?? '';

        const id = `model-demo-${seq++}`;
        const created: ChatModelSettings = {
          id,
          provider: change.provider,
          label,
          model: modelId,
          baseUrl,
          preset: false,
          configured: true,
          hasKey: Boolean(incomingKey),
          proxyMode: change.fields.proxyMode,
          customProxyUrl,
          effort: null,
          capability: getThinkingCapability(change.provider, modelId),
        };
        const hadPersonal = next.models.some((item) => !item.preset);
        next.models = reorderModels([...next.models, created]);
        if (incomingKey) {
          modelSecrets.set(id, incomingKey);
        }
        if (!hadPersonal) {
          next.activeModelId = id;
        }
        state = next;
        return cloneSettingsSnapshot(state);
      }

      const current = findModel(change.id);
      const targetIndex = next.models.findIndex((item) => item.id === change.id);
      const target = next.models[targetIndex];

      if (change.type === 'activateModel') {
        target.configured = true;
        next.activeModelId = target.id;
        state = next;
        return cloneSettingsSnapshot(state);
      }

      if (change.type === 'updateModel') {
        const nextModel = (change.fields.model ?? target.model).trim();
        if (!nextModel) throw new Error('请先填写模型 ID。');
        if (change.fields.label !== undefined) {
          target.label = modelLabel(change.fields.label, nextModel, target.id);
        }
        const nextBaseUrl = normalizeHttpAddress(change.fields.baseUrl ?? target.baseUrl);
        const nextProxyMode = change.fields.proxyMode ?? target.proxyMode;
        const nextCustomProxy =
          nextProxyMode === 'custom'
            ? normalizeHttpAddress(change.fields.customProxyUrl ?? target.customProxyUrl, true)
            : '';

        const endpointChanged = nextBaseUrl !== current.baseUrl;
        if (endpointChanged && current.hasKey && change.fields.apiKey === undefined) {
          throw new Error('接口地址已更改，请重新填写或清除密钥。');
        }
        if (target.provider === 'ollama' && change.fields.apiKey && change.fields.apiKey.trim()) {
          throw new Error('本机 Ollama 无需 API Key。');
        }

        if (change.fields.apiKey !== undefined) {
          const trimmedKey = change.fields.apiKey.trim();
          if (trimmedKey) {
            modelSecrets.set(target.id, trimmedKey);
            target.hasKey = true;
          } else {
            modelSecrets.delete(target.id);
            target.hasKey = false;
          }
        }

        const modelChanged = nextModel !== current.model;
        target.model = nextModel;
        target.baseUrl = nextBaseUrl;
        target.proxyMode = nextProxyMode;
        target.customProxyUrl = nextCustomProxy;
        target.configured = true;
        target.capability = getThinkingCapability(target.provider, nextModel);
        if (modelChanged || endpointChanged) {
          target.effort = null;
        }

        state = next;
        return cloneSettingsSnapshot(state);
      }

      if (change.type === 'setEffort') {
        if (change.model !== current.model) {
          throw new Error('模型已更改，请刷新后再调整思考强度。');
        }
        if (change.effort !== null && !current.capability.levels.includes(change.effort)) {
          throw new Error('当前模型不支持此思考档位。');
        }
        if (!target.configured && change.effort !== null) {
          target.configured = true;
        }
        target.effort = change.effort;
        state = next;
        return cloneSettingsSnapshot(state);
      }

      if (change.type === 'removeModel') {
        if (current.preset) {
          throw new Error('预设模型不可移除。');
        }
        modelSecrets.delete(target.id);
        const remaining = next.models.filter((item) => item.id !== target.id);
        if (next.activeModelId === target.id) {
          const remainingPersonal = remaining.find((item) => !item.preset);
          const hasConfiguredPreset = remaining.some((item) => item.preset && item.configured);
          if (remainingPersonal) {
            next.activeModelId = remainingPersonal.id;
          } else if (hasConfiguredPreset) {
            const deepseek = remaining.find((item) => item.id === 'deepseek');
            if (deepseek) deepseek.configured = true;
            next.activeModelId = 'deepseek';
          } else {
            next.activeModelId = null;
          }
        }
        next.models = reorderModels(remaining);
        state = next;
        return cloneSettingsSnapshot(state);
      }

      return cloneSettingsSnapshot(state);
    },

    async preflightSpeech(engine) {
      const current = engine === 'ark' ? state.ark : state.speech;
      const ok =
        current.hasKey &&
        (engine !== 'ark' || (state.ark.hasAccessKeys && state.ark.sampleCount > 0)) &&
        !validateProxyConfig(current.proxyMode, current.customProxyUrl, state.globalProxyUrl);
      return { ok, message: ok ? '模拟配置已保存，未验证云端权限。' : '请检查密钥和代理配置。' };
    },

    async testConnection(input: ConnectionCheck): Promise<ConnectionTestResult> {
      await wait(delayMs);

      if (input.type === 'model') {
        const target = state.models.find((item) => item.id === input.id);
        if (!target) {
          return { ok: false, message: '未找到对应的模型配置。' };
        }
        if (!target.model.trim()) {
          return { ok: false, message: '请先填写模型 ID。' };
        }
        if (target.provider !== 'ollama' && !target.hasKey) {
          return { ok: false, message: '请先填写 API Key。' };
        }
        try {
          resolveProxyForTest(target);
        } catch (error) {
          return { ok: false, message: extractSettingsErrorMessage(error, '代理配置无效。') };
        }
        if (failLlmTestOnce) {
          failLlmTestOnce = false;
          return { ok: false, message: '模拟检测失败：连接超时（未发起真实网络请求，可重试）' };
        }
        const routeHint =
          target.proxyMode === 'direct' ? '直连' : target.proxyMode === 'global' ? '全局代理' : '独立代理';
        return {
          ok: true,
          message: `模拟连通检测通过（${target.model} · ${routeHint}，未请求云端）`,
        };
      }

      const draft = input.draft;
      const targetWorkspace = draft ? draft.workspaceId : state.speech.workspaceId;
      const targetProxy: ServiceProxy = draft ?? state.speech;
      const effectiveKey = draft?.apiKey !== undefined ? draft.apiKey.trim() : speechSecret;

      try {
        normalizeBeijingWorkspaceId(targetWorkspace);
        resolveProxyForTest(targetProxy);
      } catch (error) {
        return { ok: false, message: extractSettingsErrorMessage(error, '语音配置校验未通过。') };
      }
      if (!effectiveKey) {
        return { ok: false, message: '请填写百炼 API Key。' };
      }
      if (failQwenTestOnce) {
        failQwenTestOnce = false;
        return { ok: false, message: '模拟语音检测失败：网关暂不可达（未保存配置、未请求云端，可重试）' };
      }
      const routeHint =
        targetProxy.proxyMode === 'direct' ? '直连' : targetProxy.proxyMode === 'global' ? '全局代理' : '独立代理';
      return {
        ok: true,
        message: `模拟配置校验通过（${routeHint}，未保存配置、未请求云端、未生成语音）`,
      };
    },

    ...maintenance,
  };
};

let activeSettingsService: SettingsService = createElectronSettingsService();

/**
 * 读取当前设置服务适配器（桌面端默认使用 S2 真实桥接）
 */
export const getSettingsService = (): SettingsService => activeSettingsService;

/**
 * 替换设置服务适配器（仅用于单元测试与隔离验收场景）
 */
export const setSettingsService = (service: SettingsService): void => {
  activeSettingsService = service;
};

/**
 * 恢复为默认正式桌面端 S2 桥接适配器
 */
export const resetSettingsService = (): void => {
  activeSettingsService = createElectronSettingsService();
};
