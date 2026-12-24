import type { AppRuntimeInfo } from '@foleystage/shared';

import type {
  ClearCacheResult,
  ConnectionTestResult,
  LlmProviderConfig,
  QwenTtsEditableFields,
  SettingsService,
  UpdateCheckResult,
} from '@/types';
import { formatStorageSize, isValidHttpUrl } from '@/utils';

const wait = (ms: number): Promise<void> =>
  ms > 0 ? new Promise<void>((resolve) => setTimeout(resolve, ms)) : Promise.resolve();

/**
 * 校验单个服务配置的代理策略，返回可读错误文案（为空表示通过）
 */
export const validateProxyConfig = (
  proxyMode: 'direct' | 'global' | 'custom',
  customProxyUrl: string,
  globalProxyUrl: string
): string => {
  if (proxyMode === 'global' && !isValidHttpUrl(globalProxyUrl)) {
    return '已选择全局代理，请前往「网络代理」填写有效的 HTTP 或 HTTPS 地址';
  }
  if (proxyMode === 'custom' && !isValidHttpUrl(customProxyUrl)) {
    return '请填写有效的 HTTP 或 HTTPS 独立代理地址';
  }
  return '';
};

/**
 * 构造设置页隔离适配器：版本号直连 Electron 主进程桥接，其余连通性、更新与缓存清理均为明确标注的模拟实现。
 */
export const createDemoSettingsService = (options?: {
  delayMs?: number;
  updateOutcome?: 'current' | 'available' | 'error';
  availableVersion?: string;
  failLlmTestOnce?: boolean;
  failQwenTestOnce?: boolean;
  failClearCacheOnce?: boolean;
}): SettingsService => {
  const delayMs = options?.delayMs ?? 240;
  let updateOutcome = options?.updateOutcome ?? 'current';
  const availableVersion = options?.availableVersion ?? '0.2.0';
  let failLlmTestOnce = options?.failLlmTestOnce ?? false;
  let failQwenTestOnce = options?.failQwenTestOnce ?? false;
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

    async testLlmConnection(config: LlmProviderConfig, globalProxyUrl: string): Promise<ConnectionTestResult> {
      if (!isValidHttpUrl(config.baseUrl)) {
        return { ok: false, message: '请填写有效的 http:// 或 https:// 接口地址' };
      }
      if (!config.model.trim()) {
        return { ok: false, message: '请先填写模型 ID' };
      }
      if (config.requiresKey && !config.apiKey.trim()) {
        return { ok: false, message: '请先填写该服务商的 API Key（仅限演示密钥）' };
      }
      const proxyError = validateProxyConfig(config.proxyMode, config.customProxyUrl, globalProxyUrl);
      if (proxyError) {
        return { ok: false, message: proxyError };
      }

      await wait(delayMs);

      if (failLlmTestOnce) {
        failLlmTestOnce = false;
        return {
          ok: false,
          message: '模拟检测失败：连接超时（仅演示失败恢复，未发起真实网络请求，可重试）',
        };
      }

      const routeHint =
        config.proxyMode === 'direct' ? '直连' : config.proxyMode === 'global' ? '全局代理' : '独立代理';
      return {
        ok: true,
        message: `模拟连通检测通过（${config.model.trim()} · ${routeHint}，未请求云端）`,
      };
    },

    async testQwenConnection(config: QwenTtsEditableFields, globalProxyUrl: string): Promise<ConnectionTestResult> {
      if (!config.workspaceId.trim() || !config.apiKey.trim()) {
        return { ok: false, message: '请先填写业务空间 ID 和 API Key（仅限演示密钥）' };
      }
      const proxyError = validateProxyConfig(config.proxyMode, config.customProxyUrl, globalProxyUrl);
      if (proxyError) {
        return { ok: false, message: proxyError };
      }

      await wait(delayMs);

      if (failQwenTestOnce) {
        failQwenTestOnce = false;
        return {
          ok: false,
          message: '模拟语音检测失败：网关暂不可达（未保存配置、未请求云端，可重试）',
        };
      }

      const routeHint =
        config.proxyMode === 'direct' ? '直连' : config.proxyMode === 'global' ? '全局代理' : '独立代理';
      return {
        ok: true,
        message: `模拟配置校验通过（${routeHint}，未保存配置、未请求云端、未生成语音）`,
      };
    },

    async clearAudioCache(currentBytes: number): Promise<ClearCacheResult> {
      await wait(Math.min(delayMs, 160));
      if (failClearCacheOnce) {
        failClearCacheOnce = false;
        throw new Error('模拟清理失败：部分临时文件被占用（未触碰真实文件，可重试）');
      }
      const freedBytes = Math.max(0, currentBytes);
      return {
        freedBytes,
        remainingBytes: 0,
        clearedAtLabel: '刚刚',
        message: `已模拟清理 ${formatStorageSize(freedBytes)} 临时缓存（演示模式，未操作本地文件）`,
      };
    },

    async checkForUpdates(currentVersion: string): Promise<UpdateCheckResult> {
      await wait(delayMs);
      if (updateOutcome === 'error') {
        // 首次失败后重试自动切回最新状态，便于交互验收失败重试闭环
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

let activeSettingsService: SettingsService = createDemoSettingsService();

/**
 * 读取当前设置服务适配器
 */
export const getSettingsService = (): SettingsService => activeSettingsService;

/**
 * 替换设置服务适配器（供主进程服务接入、单元测试或开发场景切换使用）
 */
export const setSettingsService = (service: SettingsService): void => {
  activeSettingsService = service;
};

/**
 * 恢复为默认演示设置适配器
 */
export const resetSettingsService = (): void => {
  activeSettingsService = createDemoSettingsService();
};
