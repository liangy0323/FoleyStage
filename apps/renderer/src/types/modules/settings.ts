import type { ComputedRef, Ref } from 'vue';
import type { AppRuntimeInfo } from '@foleystage/shared';

/**
 * 导出音频格式：wav 无损母带，mp3 发行，flac 无损压缩，stems 分轨打包
 */
export type ExportFormat = 'wav' | 'mp3' | 'flac' | 'stems';

/**
 * 响度标准化目标：-16 适合播客，-14 适合视频，raw 保持原始电平
 */
export type LoudnessTarget = '-16' | '-14' | 'raw';

/**
 * 设置中心左侧导航分区标识
 */
export type SettingsTabId = 'models' | 'speech' | 'proxy' | 'export' | 'storage' | 'about';

/**
 * 单个模型服务商的网络代理策略：direct 直连，global 走全局代理，custom 走独立代理地址
 */
export type ProxyMode = 'direct' | 'global' | 'custom';

/**
 * 编剧与导演大模型支持的预设服务商标识
 */
export type LlmPresetId = 'deepseek' | 'kimi' | 'doubao' | 'glm' | 'minimax' | 'gemini' | 'ollama' | 'custom';

/**
 * 预设服务商与用户新增模型的统一标识
 */
export type LlmProviderId = LlmPresetId | `model-${string}`;

/**
 * 大模型接口通信协议族
 */
export type LlmProtocol = 'openai-chat' | 'openai-responses' | 'anthropic' | 'ollama';

/**
 * 连通性测试运行状态
 */
export type ConnectionTestStatus = 'idle' | 'testing' | 'ok' | 'error';

/**
 * 检查更新运行状态：idle 初始，checking 检查中，current 已是最新，available 有新版本，error 检查失败
 */
export type UpdateCheckStatus = 'idle' | 'checking' | 'current' | 'available' | 'error';

/**
 * 单个聊天模型配置项
 */
export interface LlmProviderConfig {
  /**
   * 配置稳定标识
   */
  id: LlmProviderId;

  /**
   * 新增模型所属的服务商预设标识，预设条目此项为空
   */
  presetId?: LlmPresetId;

  /**
   * 面向用户的显示名称
   */
  label: string;

  /**
   * 底层协议类型
   */
  protocol: LlmProtocol;

  /**
   * 接口基础地址
   */
  baseUrl: string;

  /**
   * 模型 ID
   */
  model: string;

  /**
   * 仅保存在当前内存会话中的演示密钥，绝不写入 Web 存储、文件或日志
   */
  apiKey: string;

  /**
   * 是否必须填写密钥（本机 Ollama 允许免密）
   */
  requiresKey: boolean;

  /**
   * 网络代理策略
   */
  proxyMode: ProxyMode;

  /**
   * 独立代理地址
   */
  customProxyUrl: string;

  /**
   * 最近一次模拟连通测试状态
   */
  lastTestStatus: ConnectionTestStatus;

  /**
   * 最近一次模拟连通测试反馈文案
   */
  lastTestMessage: string;
}

/**
 * 新增聊天模型时的表单提交载荷
 */
export interface AddLlmModelInput {
  /**
   * 显示名称（可为空，为空时沿用模型 ID）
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
   * 演示密钥（云端服务可先留空，后续补填）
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
 * 修改已有聊天模型配置时的增量更新载荷
 */
export type LlmProviderPatch = Partial<
  Pick<LlmProviderConfig, 'baseUrl' | 'model' | 'apiKey' | 'proxyMode' | 'customProxyUrl'>
>;

/**
 * 百炼千问语音服务配置
 */
export interface QwenTtsConfig {
  /**
   * 阿里云百炼北京地域的业务空间 ID
   */
  workspaceId: string;

  /**
   * 仅存于当前内存会话中的演示密钥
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

  /**
   * 最近一次模拟连通测试状态
   */
  lastTestStatus: ConnectionTestStatus;

  /**
   * 最近一次模拟连通测试反馈文案
   */
  lastTestMessage: string;
}

/**
 * 百炼千问表单可编辑字段集合
 */
export type QwenTtsEditableFields = Pick<QwenTtsConfig, 'workspaceId' | 'apiKey' | 'proxyMode' | 'customProxyUrl'>;

/**
 * 音频导出默认参数配置
 */
export interface ExportSettingsConfig {
  /**
   * 默认音频格式
   */
  defaultFormat: ExportFormat;

  /**
   * 默认响度标准化目标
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
 * 模拟连通性检测返回结果
 */
export interface ConnectionTestResult {
  /**
   * 本次检测是否通过
   */
  ok: boolean;

  /**
   * 明确标注模拟属性的反馈文案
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
   * 明确标注模拟属性的结果提示
   */
  message: string;
}

/**
 * 设置页外部能力适配接口，便于后续替换为 Electron 主进程真实服务
 */
export interface SettingsService {
  /**
   * 读取应用真实版本与运行时信息（优先走 window.electronAPI.app.getInfo）
   */
  getAppRuntimeInfo: () => Promise<AppRuntimeInfo | null>;

  /**
   * 执行聊天模型连通性模拟检测（不发起真实云端请求）
   */
  testLlmConnection: (config: LlmProviderConfig, globalProxyUrl: string) => Promise<ConnectionTestResult>;

  /**
   * 执行百炼千问语音服务连通性模拟检测（仅检查输入，不保存配置、不生成语音）
   */
  testQwenConnection: (config: QwenTtsEditableFields, globalProxyUrl: string) => Promise<ConnectionTestResult>;

  /**
   * 执行缓存模拟清理（不触碰真实磁盘文件）
   */
  clearAudioCache: (currentBytes: number) => Promise<ClearCacheResult>;

  /**
   * 执行更新检查模拟（不访问发布服务，不下载安装）
   */
  checkForUpdates: (currentVersion: string) => Promise<UpdateCheckResult>;
}

/**
 * 百炼千问语音服务编辑草稿控制器返回契约
 */
export interface SpeechDraftController {
  /**
   * 已保存的语音服务配置
   */
  qwenTts: Ref<QwenTtsConfig>;

  /**
   * 当前是否已完成有效保存
   */
  isQwenReady: ComputedRef<boolean>;

  /**
   * 全局代理地址
   */
  globalProxyUrl: Ref<string>;

  /**
   * 全局代理地址是否合法
   */
  isGlobalProxyValid: ComputedRef<boolean>;

  /**
   * 正在编辑中的草稿字段
   */
  draft: Ref<QwenTtsEditableFields>;

  /**
   * 是否处于已配置后的显式编辑态
   */
  isEditing: Ref<boolean>;

  /**
   * 每次进入编辑态递增的会话键，用于重置密码隐藏状态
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
   * 当前模拟连通测试状态
   */
  testStatus: Ref<ConnectionTestStatus>;

  /**
   * 当前模拟连通测试反馈文案
   */
  testMessage: Ref<string>;

  /**
   * 从只读态进入编辑态
   */
  startEdit: () => void;

  /**
   * 增量修改草稿并清除旧测试结果
   */
  updateDraft: (patch: Partial<QwenTtsEditableFields>) => void;

  /**
   * 更新草稿代理策略
   */
  setProxyMode: (mode: ProxyMode | null) => void;

  /**
   * 取消编辑并恢复已保存配置
   */
  cancelEdit: () => void;

  /**
   * 显式保存当前草稿
   */
  saveDraft: () => void;

  /**
   * 仅使用本次输入或已保存配置执行模拟测试，不保存配置
   */
  runConnectionTest: () => Promise<void>;
}
