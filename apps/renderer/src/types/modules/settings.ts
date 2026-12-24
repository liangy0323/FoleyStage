import type { ComputedRef, Ref } from 'vue';
import type {
  AppRuntimeInfo,
  ChatModelSettings,
  ConnectionCheck,
  ModelFields,
  ModelProvider,
  ServiceProxy,
  SettingsChange,
  SettingsSnapshot,
  SpeechDraft,
  StudioPreferences,
  ThinkingCapability,
  ThinkingEffort,
} from '@foleystage/shared';

export type {
  ChatModelSettings,
  ConnectionCheck,
  ModelFields,
  ModelProvider,
  ServiceProxy,
  SettingsChange,
  SettingsSnapshot,
  SpeechDraft,
  StudioPreferences,
  ThinkingCapability,
  ThinkingEffort,
};

/**
 * 导出音频格式：与共享 StudioPreferences['exportFormat'] 完全一致
 */
export type ExportFormat = StudioPreferences['exportFormat'];

/**
 * 响度标准化界面分段选项：-16 播客，-14 视频，raw 保持原始电平（对应共享 null）
 */
export type LoudnessTarget = '-16' | '-14' | 'raw';

/**
 * 设置中心左侧导航分区标识
 */
export type SettingsTabId = 'models' | 'speech' | 'proxy' | 'export' | 'storage' | 'about';

/**
 * 单个模型或语音服务的网络代理策略
 */
export type ProxyMode = ServiceProxy['proxyMode'];

/**
 * 预设服务商标识别名（复用共享 ModelProvider）
 */
export type LlmPresetId = ModelProvider;

/**
 * 聊天模型唯一标识（预设为服务商名，个人新增为 model-*）
 */
export type LlmProviderId = string;

/**
 * 连通性测试运行状态
 */
export type ConnectionTestStatus = 'idle' | 'testing' | 'ok' | 'error';

/**
 * 设置快照读取状态：idle 初始，loading 读取中，ready 已就绪，error 读取失败
 */
export type SettingsLoadStatus = 'idle' | 'loading' | 'ready' | 'error';

/**
 * 检查更新运行状态：idle 初始，checking 检查中，current 已是最新，available 有新版本，error 检查失败
 */
export type UpdateCheckStatus = 'idle' | 'checking' | 'current' | 'available' | 'error';

/**
 * 单条模型在前端会话中的连通性检测状态（仅瞬态，不落库）
 */
export interface ModelConnectionState {
  /**
   * 最近一次连通测试状态
   */
  status: ConnectionTestStatus;

  /**
   * 最近一次连通测试反馈文案
   */
  message: string;
}

/**
 * 新增聊天模型时的表单提交载荷
 */
export interface AddLlmModelInput {
  /**
   * 显示名称（可为空，为空时主进程沿用模型 ID）
   */
  label: string;

  /**
   * 模型 ID
   */
  model: string;

  /**
   * 接口基础地址
   */
  baseUrl: string;

  /**
   * 临时输入的密钥（可选；绝不持久化到 Web 存储）
   */
  apiKey: string;

  /**
   * 代理策略
   */
  proxyMode: ProxyMode;

  /**
   * 独立代理地址
   */
  customProxyUrl: string;
}

/**
 * 模型编辑区本地草稿状态（隔离未提交输入与主进程真实快照，密钥仅短期留存并在提交/取消后清空）
 */
export interface ModelEditDraft {
  /**
   * 正在编辑的模型 ID
   */
  model: string;

  /**
   * 正在编辑的接口基础地址
   */
  baseUrl: string;

  /**
   * 本次新输入的替代密钥（已保存密钥永不回显，默认为空）
   */
  apiKey: string;

  /**
   * 是否显式请求清除已保存密钥（提交时发送空串 apiKey: ''）
   */
  clearKey: boolean;

  /**
   * 正在编辑的代理策略
   */
  proxyMode: ProxyMode;

  /**
   * 正在编辑的独立代理地址
   */
  customProxyUrl: string;
}

/**
 * 百炼千问语音服务草稿表单字段（已保存密钥永不回显，留空表示保留原密钥）
 */
export interface QwenSpeechDraftForm {
  /**
   * 阿里云百炼北京地域的业务空间 ID 或地址
   */
  workspaceId: string;

  /**
   * 本次新输入的 API Key（已配置后编辑默认为空，仅新填时随草稿传入）
   */
  apiKey: string;

  /**
   * 网络代理策略
   */
  proxyMode: ProxyMode;

  /**
   * 独立代理地址
   */
  customProxyUrl: string;
}

/**
 * 音频导出默认参数视图模型
 */
export interface ExportSettingsConfig {
  /**
   * 默认音频格式
   */
  defaultFormat: ExportFormat;

  /**
   * 默认响度标准化目标（界面分段值）
   */
  defaultLoudness: LoudnessTarget;

  /**
   * 是否同步导出同名 .lrc 时间轴字幕
   */
  exportLrcSubtitle: boolean;
}

/**
 * 启动环境检测单项标识
 */
export type StartupCheckId = 'workspace' | 'audio' | 'llm' | 'tts';

/**
 * 启动环境检测单项状态：ready 已就绪，missing 待配置
 */
export type StartupCheckStatus = 'ready' | 'missing';

/**
 * 启动环境检测结果条目
 */
export interface StartupCheckItem {
  /**
   * 检测项稳定标识
   */
  id: StartupCheckId;

  /**
   * 检测项标题
   */
  title: string;

  /**
   * 当前状态
   */
  status: StartupCheckStatus;

  /**
   * 短状态徽标文案
   */
  statusLabel: string;

  /**
   * 当前检测详情或生效配置说明
   */
  detail: string;

  /**
   * 补充边界提示
   */
  hint: string;

  /**
   * 跳转设置处理时对应的栏目标识
   */
  targetTab: SettingsTabId;

  /**
   * 缺失项右侧动作文案
   */
  actionLabel?: string;
}

/**
 * 连通性检测返回结果
 */
export interface ConnectionTestResult {
  /**
   * 本次检测是否通过
   */
  ok: boolean;

  /**
   * 面向用户的反馈文案
   */
  message: string;
}

/**
 * 检查更新结果（明确区分已是最新、有可用版本与失败重试）
 */
export interface UpdateCheckResult {
  /**
   * 检查结论状态
   */
  status: Exclude<UpdateCheckStatus, 'idle' | 'checking'>;

  /**
   * 可用新版本号（仅 status 为 available 时提供）
   */
  latestVersion?: string;

  /**
   * 面向用户的状态说明
   */
  message: string;
}

/**
 * 清理缓存执行结果
 */
export interface ClearCacheResult {
  /**
   * 本次释放的字节数
   */
  freedBytes: number;

  /**
   * 清理完成后剩余的缓存字节数
   */
  remainingBytes: number;

  /**
   * 清理完成时间文案
   */
  clearedAtLabel: string;

  /**
   * 结果说明文案
   */
  message: string;
}

/**
 * 设置页外部能力适配接口：桌面端默认直连 S2 window.electronAPI.settings，测试环境可注入内存模拟适配器
 */
export interface SettingsService {
  /**
   * 读取主进程持久化设置快照（严禁在失败时伪造成功）
   */
  readSettings: () => Promise<SettingsSnapshot>;

  /**
   * 向主进程提交单次显式设置变更并返回最新快照
   */
  applySettings: (change: SettingsChange) => Promise<SettingsSnapshot>;

  /**
   * 主动触发指定模型或语音草稿的连接检测（仅在用户点击后调用）
   */
  testConnection: (input: ConnectionCheck) => Promise<ConnectionTestResult>;

  /**
   * 读取应用真实版本与运行时信息（优先走 window.electronAPI.app.getInfo）
   */
  getAppRuntimeInfo: () => Promise<AppRuntimeInfo | null>;

  /**
   * 执行缓存模拟清理（非本阶段范围，不触碰真实磁盘文件）
   */
  clearAudioCache: (currentBytes: number) => Promise<ClearCacheResult>;

  /**
   * 执行更新检查模拟（非本阶段范围，不访问发布服务）
   */
  checkForUpdates: (currentVersion: string) => Promise<UpdateCheckResult>;
}

/**
 * 全局统一 AI 对话输入栏提交时附带的模型与思考偏好
 */
export interface AiPromptSendOptions {
  /**
   * 当前激活的模型配置标识（未配置模型时为空字符串）
   */
  providerId: string;

  /**
   * 当前激活的模型型号 ID
   */
  model: string;

  /**
   * 当前选择的思考强度（null 表示跟随模型默认）
   */
  effort: ThinkingEffort | null;
}

/**
 * 百炼千问语音服务编辑草稿控制器返回契约
 */
export interface SpeechDraftController {
  /**
   * 已保存的语音服务公开快照（不含解密密钥）
   */
  speech: ComputedRef<SettingsSnapshot['speech']>;

  /**
   * 当前是否已完成有效保存
   */
  isQwenReady: ComputedRef<boolean>;

  /**
   * 全局代理地址
   */
  globalProxyUrl: ComputedRef<string>;

  /**
   * 全局代理地址是否合法
   */
  isGlobalProxyValid: ComputedRef<boolean>;

  /**
   * 正在编辑中的草稿字段
   */
  draft: Ref<QwenSpeechDraftForm>;

  /**
   * 是否处于已配置后的显式编辑态
   */
  isEditing: Ref<boolean>;

  /**
   * 是否正在提交保存至主进程
   */
  isSaving: Ref<boolean>;

  /**
   * 每次进入编辑态递增的会话键，用于重置密码可见性
   */
  editSessionKey: Ref<number>;

  /**
   * 当前是否展示已配置只读视图
   */
  isReadOnly: ComputedRef<boolean>;

  /**
   * 草稿与已保存配置是否存在未保存改动
   */
  isDirty: ComputedRef<boolean>;

  /**
   * 当前草稿是否满足保存条件
   */
  canSave: ComputedRef<boolean>;

  /**
   * 当前连通测试状态
   */
  testStatus: Ref<ConnectionTestStatus>;

  /**
   * 当前连通测试反馈文案
   */
  testMessage: Ref<string>;

  /**
   * 从只读态进入编辑态（不回显旧密钥）
   */
  startEdit: () => void;

  /**
   * 增量修改草稿并清除旧测试结果
   */
  updateDraft: (patch: Partial<QwenSpeechDraftForm>) => void;

  /**
   * 更新草稿代理策略
   */
  setProxyMode: (mode: ProxyMode | null) => void;

  /**
   * 取消编辑、清空临时密钥并恢复已保存配置
   */
  cancelEdit: () => void;

  /**
   * 显式保存当前草稿到主进程，成功后清空临时密钥
   */
  saveDraft: () => Promise<void>;

  /**
   * 仅在用户主动点击时执行连通检测，不修改已保存配置
   */
  runConnectionTest: () => Promise<void>;
}
