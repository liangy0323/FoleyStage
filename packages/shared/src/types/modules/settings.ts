/**
 * 设置桥只传递公开配置。密钥只在新填或替换时单向传入。
 */
export type ModelProvider =
  | 'deepseek'
  | 'kimi'
  | 'doubao'
  | 'glm'
  | 'minimax'
  | 'gemini'
  | 'openai'
  | 'anthropic'
  | 'ollama'
  | 'custom';
/** 已保存的本机配置仍可使用，不再提供新建入口。 */
export type PresetProvider = Exclude<ModelProvider, 'ollama'>;
export type ThinkingEffort = 'off' | 'on' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * 模型默认对应 null，不占用滑块档位。未知型号返回空数组。
 */
export interface ThinkingCapability {
  levels: readonly ThinkingEffort[];
  defaultLevel: ThinkingEffort | null;
}

/**
 * 与界面保持一致，custom 在数据库内对应 independent。
 */
export interface ServiceProxy {
  proxyMode: 'direct' | 'global' | 'custom';
  customProxyUrl: string;
}

/**
 * 新增或编辑时的模型字段。省略 apiKey 表示沿用，空串表示清除。
 */
export interface ModelFields extends ServiceProxy {
  /** 编辑时可修改显示名称，留空则使用模型 ID。 */
  label?: string;
  model: string;
  baseUrl: string;
  apiKey?: string;
}

/**
 * 预设与个人配置共用，密钥状态不能作为连通性依据。
 */
export interface ChatModelSettings extends Omit<ModelFields, 'apiKey'> {
  id: string;
  provider: ModelProvider;
  label: string;
  preset: boolean;
  configured: boolean;
  hasKey: boolean;
  effort: ThinkingEffort | null;
  capability: ThinkingCapability;
}

/**
 * 千问整份草稿显式保存，测试草稿不改变生效配置。
 */
export interface SpeechDraft extends ServiceProxy {
  workspaceId: string;
  apiKey?: string;
}

/** 作品使用的配音引擎，与导演使用的聊天模型独立。 */
export type SpeechEngine = 'qwen' | 'ark';

/** 方舟北京不需要百炼业务空间。省略密钥仅保留已保存值，删除须单独提交。 */
export interface ArkSpeechDraft extends ServiceProxy {
  apiKey?: string;
  accessKeys?: { accessKeyId: string; secretAccessKey: string };
}

export type EpisodeExportFormat = 'wav' | 'mp3_320' | 'flac' | 'stems';
export type EpisodeLoudnessLufs = -16 | -14 | null;

/**
 * 仅作为下次导出、启动及创建工作目录时的默认值。
 */
export interface StudioPreferences {
  workRoot: string;
  exportFormat: EpisodeExportFormat;
  loudnessTarget: EpisodeLoudnessLufs;
  withLrc: boolean;
  skipStartupCheck: boolean;
}

/**
 * 所有页面统一读取主进程保存后的快照。
 */
export interface SettingsSnapshot extends StudioPreferences {
  models: ChatModelSettings[];
  activeModelId: string | null;
  globalProxyUrl: string;
  speech: Omit<SpeechDraft, 'apiKey'> & { hasKey: boolean };
  ark: ServiceProxy & {
    hasKey: boolean;
    hasAccessKeys: boolean;
    catalogCount: number;
    avatarCount: number;
    sampleCount: number;
  };
}

/**
 * 每次只提交一项明确的用户操作。切换默认项与修改思考档位互不影响。
 */
export type SettingsChange =
  | { type: 'addModel'; provider: ModelProvider; label: string; fields: ModelFields }
  | { type: 'updateModel'; id: string; fields: Partial<ModelFields> }
  | { type: 'activateModel' | 'removeModel'; id: string }
  | { type: 'setEffort'; id: string; model: string; effort: ThinkingEffort | null }
  | { type: 'saveSpeech'; draft: SpeechDraft }
  | { type: 'saveArk'; draft: ArkSpeechDraft }
  | { type: 'syncArkSpeakers' }
  | { type: 'removeArk' }
  | { type: 'globalProxy'; url: string }
  | { type: 'preferences'; patch: Partial<StudioPreferences> };

/**
 * 不允许直接指定探测 URL 或任意请求体。
 */
export type ConnectionCheck = { type: 'model'; id: string } | { type: 'speech'; draft?: SpeechDraft };

/**
 * 设置接口不返回解密值、上游响应正文或代理凭据。
 */
export interface LocalInspection {
  workRoot: string;
  workspaceReady: boolean;
  cacheBytes: number | null;
  cacheClearedAt: number | null;
  cacheRevision: string;
}

export interface ReleaseCheck {
  status: 'error' | 'available' | 'current';
  latestVersion?: string;
  message: string;
}

export interface SettingsAPI {
  preflightSpeech: (engine: SpeechEngine) => Promise<{ ok: boolean; message: string }>;
  inspectLocal: () => Promise<LocalInspection>;
  clearCache: (revision: string) => Promise<number>;
  checkUpdates: () => Promise<ReleaseCheck>;
  read: () => Promise<SettingsSnapshot>;
  apply: (change: SettingsChange) => Promise<SettingsSnapshot>;
  test: (input: ConnectionCheck) => Promise<{ ok: boolean; message: string }>;
}
