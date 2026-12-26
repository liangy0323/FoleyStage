import type { ComputedRef, Ref } from 'vue';
import type { SpeechCandidateCleanupResult, SpeechInput } from '@foleystage/shared';

import type { SelectedAudioFile } from './audio-recorder';
import type { SegmentedOption, SelectOption } from './ui';
import type { AudioPlayerController } from './ui-composables';

/**
 * 声线筛选条件：male 男声，female 女声，neutral 中性
 */
export type CharacterGender = 'male' | 'female' | 'neutral';

/**
 * 声音年龄段：youth 少年，young 青年，middle 中年，elder 老年
 */
export type CharacterAgeGroup = 'youth' | 'young' | 'middle' | 'elder';

/**
 * 音色来源分类：design 我的音色（文生设计），clone 音色克隆
 */
export type VoiceSource = 'design' | 'clone' | 'preset';

/**
 * 预留的角色戏份类型（供未来角色绑定入口复用，不实现有声剧角色业务）
 */
export type VoiceRoleType = 'narrator' | 'lead' | 'supporting' | 'unspecified';

/**
 * 个人音色共用的本地资料与试听样音摘要
 */
export interface VoiceSampleProfile {
  /**
   * 远端或演示分配的 Voice ID
   */
  remoteVoiceId: string;

  /**
   * 试镜台词原文
   */
  previewText: string;

  /**
   * 试听样音时长（秒）
   */
  previewDurationSec: number;

  /**
   * 本地可播放的样音 ObjectURL 或资源地址
   */
  previewAudioUrl?: string;

  /**
   * 自定义头像 ObjectURL 或资源地址
   */
  coverUrl?: string;

  /**
   * 最近更新时间文案
   */
  updatedAt: string;
}

/**
 * 克隆音色专属档案元数据
 */
export interface VoiceCloneProfile extends VoiceSampleProfile {
  /**
   * 参考干声原始文件名
   */
  sourceAudioName: string;

  /**
   * 工作区内的参考干声路径
   */
  sourceAudioPath: string;

  /**
   * 参考干声时长（秒）
   */
  sourceDurationSec: number;

  /**
   * 参考干声文件字节数
   */
  sourceSizeBytes: number;

  /**
   * 是否开启音量归一化
   */
  needVolumeNormalization: boolean;
}

/**
 * 设计音色专属档案元数据
 */
export interface VoiceDesignProfile extends VoiceSampleProfile {
  /**
   * 作者确认的声音描述原文
   */
  prompt: string;

  /**
   * 可选关联作品标识（预留未来绑定复用）
   */
  linkedNovelId?: string;

  /**
   * 可选关联作品名称快照
   */
  linkedNovelTitle?: string;

  /**
   * 可选关联角色标识
   */
  linkedCharacterId?: string;

  /**
   * 可选关联角色名称快照
   */
  linkedCharacterName?: string;
}

/**
 * 音色库统一档案条目（覆盖我的音色与音色克隆）
 */
export interface VoiceActorOption {
  /** 火山内置音色的官方头像。 */
  avatarUrl?: string;
  previewOnly?: boolean;
  workspaceId?: string;
  /**
   * 稳定唯一标识（同名音色按此区分）
   */
  id: string;

  /**
   * 界面展示名称
   */
  label: string;

  /**
   * 合成声线的服务提供方名称
   */
  provider: string;

  /**
   * 声线性别分类
   */
  gender: CharacterGender;

  /**
   * 声线年龄段分类
   */
  ageGroup?: CharacterAgeGroup;

  /**
   * 音色风格与适用场景简介
   */
  style: string;

  /**
   * 音色来源分类
   */
  source: VoiceSource;

  /**
   * 语种标识
   */
  language?: 'zh' | 'en';

  /**
   * 演播定位分类
   */
  voiceCategory?: 'natural' | 'broadcast';

  /**
   * 音色对应的远端 Voice ID
   */
  remoteVoiceId?: string;

  /**
   * 音色本地试听音频地址
   */
  previewAudioUrl?: string;

  /**
   * 设计音色专属元数据
   */
  designMeta?: VoiceDesignProfile;

  /**
   * 克隆音色专属元数据
   */
  cloneMeta?: VoiceCloneProfile;
}

/**
 * 音色在作品角色中的绑定记录，用于详情跳转与删除影响提示
 */
export interface VoiceBindingRef {
  /**
   * 作品稳定标识
   */
  dramaId: string;

  /**
   * 作品名称
   */
  dramaTitle: string;

  /**
   * 角色稳定标识
   */
  characterId: string;

  /**
   * 角色名称
   */
  characterName: string;
}

/**
 * 新建设计音色提交参数
 */
export interface CreateDesignedVoiceInput {
  jobId?: string;
  /**
   * 音色展示名称
   */
  label: string;

  /**
   * 声音描述原文（1 至 500 字）
   */
  prompt: string;

  /**
   * 试镜台词原文（15 至 200 字）
   */
  previewText: string;

  /**
   * 声线性别
   */
  gender: CharacterGender;

  /**
   * 声线年龄段
   */
  ageGroup: CharacterAgeGroup;

  /**
   * 复用已试听结果时的演示远端标识
   */
  remoteVoiceId?: string;

  /**
   * 复用已试听结果时的本地样音地址
   */
  previewAudioUrl?: string;

  /**
   * 试听时长（秒）
   */
  previewDurationSec?: number;

  /**
   * 预留关联作品标识
   */
  linkedNovelId?: string;

  /**
   * 预留关联作品名称
   */
  linkedNovelTitle?: string;

  /**
   * 预留关联角色标识
   */
  linkedCharacterId?: string;

  /**
   * 预留关联角色名称
   */
  linkedCharacterName?: string;
}

/**
 * 新建克隆音色提交参数
 */
export interface CreateClonedVoiceInput {
  label: string;
  gender: CharacterGender;
  ageGroup: CharacterAgeGroup;
  style: string;
  /** 试镜任务及生成时的原始快照，用于保存时再次核对。 */
  jobId: string;
  input: Extract<SpeechInput, { kind: 'clone' }>;
}

/**
 * 编辑个人音色资料或头像的更新字段
 */
export interface UpdateVoiceProfileInput {
  /**
   * 新的音色名称
   */
  label?: string;

  /**
   * 新的声线性别
   */
  gender?: CharacterGender;

  /**
   * 新的声线年龄段
   */
  ageGroup?: CharacterAgeGroup;

  /**
   * 新的风格说明
   */
  style?: string;

  /**
   * 新的自定义头像地址，显式传 undefined 表示恢复默认头像
   */
  coverUrl?: string;
}

/**
 * 新建音色弹窗试听生成产物
 */
export interface VoiceTrialResult {
  jobId?: string;
  /**
   * 对应的设计父任务 ID（当经由 audition 子任务补试听时指向原 design 任务）
   */
  parentJobId?: string;
  /**
   * 分配的远端音色标识，保存到我的音色时直接复用
   */
  remoteVoiceId: string;

  /**
   * 本地可播放的样音 ObjectURL
   */
  previewAudioUrl: string;

  /**
   * 样音时长（秒）
   */
  previewDurationSec: number;

  /**
   * 本次试听对应的描述与台词指纹，用于检测改动后失效
   */
  fingerprint: string;

  /**
   * 生成时间戳（毫秒）
   */
  createdAt?: number;
}

/**
 * 音色设计试听生成入参（支持普通生成、换一个新候选、unknown 确认重试与下载续传）
 */
export interface VoiceDesignTrialOptions {
  onJob?: (id: string) => void;
  prompt: string;
  previewText: string;
  gender: CharacterGender;
  ageGroup: CharacterAgeGroup;
  regenerate?: boolean;
  retryJobId?: string;
  recoverJobId?: string;
}

/**
 * 音色设计弹窗内可对比切换的单条候选样音
 */
export interface VoiceDesignCandidate extends VoiceTrialResult {
  uid: string;
  index: number;
}

/**
 * 音色克隆试听台词快捷模板
 */
export interface VoicePreviewTemplate {
  /**
   * 模板短标题
   */
  label: string;

  /**
   * 模板台词正文
   */
  text: string;
}

/**
 * 音色库查询与操作适配接口，隔离前端交互与未来主进程/百炼服务
 */
export interface VoiceLibraryService {
  readonly readOnlyProfiles?: boolean;
  /**
   * 读取全部音色档案与模拟角色绑定快照
   */
  fetchCatalog: () => Promise<{
    voices: VoiceActorOption[];
    bindings: Record<string, VoiceBindingRef[]>;
  }>;

  /**
   * 校验并执行一次追加页拉取（用于验证分页加载失败与重试恢复）
   */
  loadNextPage: (source: VoiceSource, nextOffset: number) => Promise<void>;

  /**
   * 读取当前个人音色总数（设计 + 克隆），供工作台共享统计
   */
  getPersonalVoiceCount: () => number;

  /**
   * 预检并确认创建，已有结果可直接复用；支持换一个新候选、核对后重试与续传下载
   */
  generateDesignTrial: (input: VoiceDesignTrialOptions) => Promise<VoiceTrialResult>;

  /**
   * 安全清理未保存/未绑定的云端设计候选音色
   */
  cleanupDesignCandidates?: (jobIds: readonly string[]) => Promise<SpeechCandidateCleanupResult>;

  /**
   * 生成或解析指定音色的本地可播放试听地址
   */
  ensurePlayableAudioUrl: (voice: VoiceActorOption) => string | Promise<string>;

  /**
   * 保存新设计的音色到我的音色顶部
   */
  createDesignedVoice: (input: CreateDesignedVoiceInput) => Promise<VoiceActorOption>;

  /**
   * 保存新克隆的音色到音色克隆顶部
   */
  createClonedVoice: (input: CreateClonedVoiceInput) => Promise<VoiceActorOption>;

  /**
   * 更新个人音色基础资料或头像
   */
  updateVoiceProfile: (id: string, patch: UpdateVoiceProfileInput) => Promise<VoiceActorOption | undefined>;

  /**
   * 按唯一标识删除一个或多个个人音色并解除本地模拟绑定
   */
  deletePersonalVoices: (ids: readonly string[]) => Promise<{
    deletedIds: string[];
    failures?: { id: string; message: string }[];
    detachedBindingCount: number;
  }>;
}

/**
 * 音色设计页顶部页签展示项
 */
export interface VoiceTabItem {
  /**
   * 页签来源标识
   */
  value: VoiceSource;

  /**
   * 页签文案
   */
  label: string;

  /**
   * 该来源当前总量（不受筛选与分页影响）
   */
  count: number;
}

/**
 * 音色设计列表页组合逻辑返回契约
 */
export interface VoiceDesignListController {
  loadingVoice: Ref<string>;
  /**
   * 共享音频播放器控制器
   */
  player: AudioPlayerController;

  /**
   * 是否完成音色库首次加载
   */
  isReady: ComputedRef<boolean>;

  /**
   * 首次加载是否失败
   */
  loadFailed: ComputedRef<boolean>;

  /**
   * 重试加载音色库
   */
  retryCatalog: () => Promise<void>;

  /**
   * 当前激活页签
   */
  activeTab: Ref<VoiceSource>;
  engine: Ref<import('@foleystage/shared').SpeechEngine>;

  /**
   * 三个来源页签配置与总数
   */
  tabs: ComputedRef<readonly VoiceTabItem[]>;

  /**
   * 新建音色弹窗开关
   */
  isDesignDialogOpen: Ref<boolean>;

  /**
   * 详情与编辑弹窗开关
   */
  isDetailOpen: Ref<boolean>;

  /**
   * 当前正在查看或编辑的音色
   */
  editingVoice: Ref<VoiceActorOption | undefined>;

  /**
   * 当前页签下未筛选的全部音色
   */
  voices: ComputedRef<VoiceActorOption[]>;

  /**
   * 当前页签筛选后且已分页加载的可见列表
   */
  rows: ComputedRef<VoiceActorOption[]>;

  /**
   * 是否仍有下一页可加载
   */
  hasMore: ComputedRef<boolean>;

  /**
   * 是否正在追加下一页
   */
  isLoadingMore: Ref<boolean>;

  /**
   * 追加下一页失败时的提示文案
   */
  appendError: Ref<string>;

  /**
   * 加载下一页（每次追加 18 条）
   */
  loadMore: () => Promise<void>;

  /**
   * 重试失败的下一页追加
   */
  retryLoadMore: () => Promise<void>;

  /**
   * 批量模式下已勾选的音色 ID 集合
   */
  selectedIds: Ref<Set<string>>;

  /**
   * 当前已加载且已选中的个人音色数组
   */
  selected: ComputedRef<VoiceActorOption[]>;

  /**
   * 当前已加载个人音色是否已全选
   */
  allSelected: ComputedRef<boolean>;

  /**
   * 切换全选当前已加载项
   */
  toggleAll: () => void;

  /**
   * 切换单条音色选中状态（用于整卡点击与键盘 Space）
   */
  toggleCardSelection: (voice: VoiceActorOption) => void;

  /**
   * 是否处于批量操作模式
   */
  batching: Ref<boolean>;

  /**
   * 进入批量操作模式
   */
  beginBatch: () => void;

  /**
   * 退出批量操作模式并清空选择
   */
  exitBatch: () => void;

  /**
   * 单个或批量删除音色
   */
  remove: (single?: VoiceActorOption) => Promise<void>;

  /**
   * 年龄段筛选值
   */
  age: Ref<string>;

  /**
   * 性别筛选值
   */
  gender: Ref<string>;

  /**
   * 年龄段下拉选项
   */
  ageOptions: readonly SelectOption[];

  /**
   * 性别下拉选项
   */
  genderOptions: readonly SelectOption[];

  /**
   * 搜索关键词
   */
  keyword: Ref<string>;

  /**
   * 重置当前筛选与搜索
   */
  reset: () => void;

  /**
   * 跳转到克隆音色两步向导
   */
  openClone: () => void;

  /**
   * 打开详情或编辑弹窗
   */
  openDetail: (voice: VoiceActorOption) => void;

  /**
   * 试听或暂停指定音色
   */
  preview: (voice: VoiceActorOption) => Promise<void>;
}

/**
 * 新建音色克隆向导组合逻辑返回契约
 */
export interface VoiceCloneCreateController {
  /**
   * 试镜台词快捷模板
   */
  previewTemplates: readonly VoicePreviewTemplate[];

  /**
   * 试镜台词最大字数
   */
  previewMaxChars: number;

  /**
   * 性别分段选项
   */
  genderOptions: readonly SegmentedOption<CharacterGender>[];

  /**
   * 年龄段分段选项
   */
  ageGroupOptions: readonly SegmentedOption<CharacterAgeGroup>[];

  /**
   * 当前全局播放器激活轨
   */
  currentTrack: AudioPlayerController['currentTrack'];

  /**
   * 当前步骤：1 采集声音，2 试听与保存
   */
  step: Ref<1 | 2>;

  /**
   * 是否正在执行复刻过渡
   */
  isCloning: Ref<boolean>;

  /**
   * 复刻过渡提示文案
   */
  cloneJob: Ref<string>;
  cloningStepText: Ref<string>;

  /**
   * 已采集的参考干声文件
   */
  sourceAudio: Ref<SelectedAudioFile | null>;

  /**
   * 参考干声校验错误文案
   */
  sourceAudioError: Ref<string>;
  pendingDownload: Ref<string>;

  /**
   * 是否正在读取本地音频元数据
   */
  isReadingAudio: Ref<boolean>;

  /**
   * 合法授权勾选状态（更换、重录或移除音源后强制重置为 false）
   */
  isAuthorized: Ref<boolean>;

  /**
   * 是否展示未勾选授权的校验错误
   */
  hasAuthError: Ref<boolean>;

  /**
   * 音色名称
   */
  label: Ref<string>;

  /**
   * 声线性别
   */
  gender: Ref<CharacterGender>;

  /**
   * 声线年龄段
   */
  ageGroup: Ref<CharacterAgeGroup>;

  /**
   * 音色名称缺失错误状态
   */
  hasLabelError: Ref<boolean>;

  /**
   * 风格与适用角色说明
   */
  styleDesc: Ref<string>;

  /**
   * 是否启用音量归一化
   */
  needVolumeNormalization: Ref<boolean>;

  /**
   * 试镜台词正文
   */
  previewText: Ref<string>;

  /**
   * 试镜台词有效字数
   */
  previewCharCount: ComputedRef<number>;

  /**
   * 是否正在提交保存
   */
  isSubmitting: Ref<boolean>;

  /**
   * 是否正在试听参考干声
   */
  isSourcePlaying: ComputedRef<boolean>;

  /**
   * 是否正在试听复刻样音
   */
  isTrialPlaying: ComputedRef<boolean>;

  /**
   * 选择本地参考干声文件
   */
  handleSelectSourceFile: (file: File) => Promise<void>;

  /**
   * 接收录音面板生成的 WAV 干声
   */
  handleRecordedAudio: (payload: import('./audio-recorder').RecordedAudioPayload) => void;

  /**
   * 移除参考干声并重置授权勾选
   */
  handleClearSourceAudio: () => void;

  /**
   * 试听或暂停参考干声
   */
  handleTogglePlaySource: () => void;

  /**
   * 校验后进入第二步复刻
   */
  handleNextStep: () => Promise<void>;

  /**
   * 返回第一步保留全部已填内容
   */
  handlePreviousStep: () => void;

  /**
   * 填入预设试镜台词模板
   */
  handleApplyPreviewTemplate: (text: string) => void;

  /**
   * 试听或暂停复刻样音
   */
  handleTogglePlayTrial: () => void;

  /**
   * 保存克隆音色并返回音色克隆页签
   */
  handleSaveVoice: () => Promise<void>;

  /**
   * 取消并返回音色克隆页签
   */
  handleCancel: () => void;
}
