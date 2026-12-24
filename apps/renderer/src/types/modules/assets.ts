import type { ComputedRef, Ref } from 'vue';

import type BasePage from '@/components/base/base-page/index.vue';
import type { LucideIconName, SelectOption } from './ui';
import type { AudioPlayerController } from './ui-composables';

/**
 * 标准化 11 大类音效分类
 */
export type SfxCategory =
  | '环境'
  | '天气'
  | '动物'
  | '脚步'
  | '门窗'
  | '日常'
  | '打斗'
  | '人物'
  | '转场'
  | '交通'
  | '衣料';

/**
 * 标准化 12 类背景音乐情绪分类
 */
export type BgmMood =
  | '平静'
  | '欢快'
  | '抒情'
  | '治愈'
  | '紧张'
  | '悬疑'
  | '悲伤'
  | '悲壮'
  | '宏伟'
  | '励志'
  | '动感'
  | '幽默';

/**
 * 通用素材来源：builtin 内置基础包，local 外部导入
 */
export type AssetSourceKind = 'builtin' | 'local';

/**
 * 音效专属来源：在通用来源基础上额外支持 qwen 千问生成
 */
export type SfxSourceKind = AssetSourceKind | 'qwen';

/**
 * 素材库激活页签：sfx 音效，bgm 背景音乐
 */
export type AssetLibraryTab = 'sfx' | 'bgm';

/**
 * 音频生成示例预设分类标识
 */
export type SfxPreviewPresetKind =
  | 'door'
  | 'rain'
  | 'steps'
  | 'campfire'
  | 'thunder'
  | 'sword'
  | 'heartbeat'
  | 'paper'
  | 'generic'
  | 'bgm';

/**
 * 单条音效资产记录
 */
export interface SfxAssetItem {
  /**
   * 稳定唯一标识
   */
  id: string;

  /**
   * 展示名称（如「木门 · 缓慢吱响」）
   */
  name: string;

  /**
   * 归属 11 大类之一
   */
  category: SfxCategory;

  /**
   * 声音主体对象
   */
  object: string;

  /**
   * 声音动作或形态
   */
  action: string;

  /**
   * 检索与匹配中文关键词
   */
  keywords: string[];

  /**
   * 英文参考词（用于搜索）
   */
  enKeyword?: string;

  /**
   * 千问生成音效时作者确认的声音描述原文
   */
  prompt?: string;

  /**
   * 是否支持循环播放
   */
  loop: boolean;

  /**
   * 音频时长（秒）
   */
  durationSec: number;

  /**
   * 声道数（1 单声道 / 2 立体声）
   */
  channels: 1 | 2;

  /**
   * 关联图标名
   */
  icon: LucideIconName;

  /**
   * 来源分类
   */
  source: SfxSourceKind;

  /**
   * 本地相对文件名
   */
  fileName: string;

  /**
   * 编码格式说明
   */
  format: string;

  /**
   * 文件体积文案
   */
  sizeLabel: string;

  /**
   * 是否有本地真实可播放音频（无真实音频绝不标为可播放）
   */
  playable: boolean;

  /**
   * 本地真实可播放的音频 ObjectURL
   */
  audioUrl?: string;

  /**
   * 轻量可视化波形采样（0-100）
   */
  wave: number[];

  /**
   * 入库时间或来源说明文案
   */
  addedAt: string;
}

/**
 * 单条背景音乐资产记录
 */
export interface BgmAssetItem {
  /**
   * 稳定唯一标识
   */
  id: string;

  /**
   * 曲名
   */
  name: string;

  /**
   * 归属 12 情绪分类之一
   */
  mood: BgmMood;

  /**
   * 音频时长（秒）
   */
  durationSec: number;

  /**
   * 是否适合循环铺底
   */
  loop: boolean;

  /**
   * 适用剧情场景说明
   */
  sceneHint: string;

  /**
   * 检索与自动匹配关键词
   */
  keywords: string[];

  /**
   * 来源分类（背景音乐不支持千问生成）
   */
  source: AssetSourceKind;

  /**
   * 本地相对文件名
   */
  fileName: string;

  /**
   * 编码格式说明
   */
  format: string;

  /**
   * 文件体积文案
   */
  sizeLabel: string;

  /**
   * 是否有本地真实可播放音频（无真实音频绝不标为可播放）
   */
  playable: boolean;

  /**
   * 本地真实可播放的音频 ObjectURL
   */
  audioUrl?: string;

  /**
   * 入库时间或来源说明文案
   */
  addedAt: string;
}

/**
 * 素材列表联合条目类型
 */
export type AssetLibraryItem = SfxAssetItem | BgmAssetItem;

/**
 * 导入本地音效或保存千问生成音效的入参
 */
export interface ImportSfxInput {
  /**
   * 提供提示词时表示来自千问生成流程
   */
  prompt?: string;

  /**
   * 音效名称
   */
  name: string;

  /**
   * 音效分类
   */
  category: SfxCategory;

  /**
   * 匹配关键词列表
   */
  keywords: string[];

  /**
   * 是否循环播放
   */
  loop: boolean;

  /**
   * 音频时长（秒）
   */
  durationSec: number;

  /**
   * 原始文件名
   */
  fileName: string;

  /**
   * 编码格式展示文案
   */
  format?: string;

  /**
   * 文件体积展示文案
   */
  sizeLabel?: string;

  /**
   * 本地真实可播放的音频 ObjectURL
   */
  audioUrl?: string;

  /**
   * 可选图标名称
   */
  icon?: LucideIconName;

  /**
   * 可选英文检索词
   */
  enKeyword?: string;
}

/**
 * 导入本地背景音乐入参
 */
export interface ImportBgmInput {
  /**
   * 配乐名称
   */
  name: string;

  /**
   * 情绪分类
   */
  mood: BgmMood;

  /**
   * 适用场景说明
   */
  sceneHint: string;

  /**
   * 关键词列表
   */
  keywords: string[];

  /**
   * 是否允许循环铺底
   */
  loop: boolean;

  /**
   * 音频时长（秒）
   */
  durationSec: number;

  /**
   * 原始文件名
   */
  fileName: string;

  /**
   * 编码格式展示文案
   */
  format?: string;

  /**
   * 文件体积展示文案
   */
  sizeLabel?: string;

  /**
   * 本地真实可播放的音频 ObjectURL
   */
  audioUrl?: string;
}

/**
 * 千问生成音效弹窗中的本地模拟候选样音
 */
export interface SfxCandidatePreview {
  /**
   * 候选试听临时标识
   */
  id: string;

  /**
   * 本地合成的 WAV 文件对象
   */
  file: File;

  /**
   * 供播放器回放的 ObjectURL
   */
  url: string;

  /**
   * 生成候选时的目标时长（秒）
   */
  durationSec: number;
}

/**
 * 素材库顶部页签项
 */
export interface AssetTabItem {
  /**
   * 页签类型标识
   */
  value: AssetLibraryTab;

  /**
   * 页签标题
   */
  label: string;

  /**
   * 该类型当前总条数（不受筛选与分页影响）
   */
  count: number;
}

/**
 * 素材库查询与操作适配接口，隔离前端交互与未来主进程/存储/语音服务
 */
export interface AssetLibraryService {
  /**
   * 读取当前可见的音效与背景音乐全量目录快照
   */
  fetchCatalog: () => Promise<{
    sfxItems: SfxAssetItem[];
    bgmItems: BgmAssetItem[];
  }>;

  /**
   * 校验并执行一次追加页拉取（用于验证分页加载失败与重试恢复）
   */
  loadNextPage: (tab: AssetLibraryTab, nextOffset: number) => Promise<void>;

  /**
   * 读取当前可见的 BGM 首数与音效条数，供工作台共享统计
   */
  getAssetCounts: () => { bgmCount: number; sfxCount: number };

  /**
   * 解析或按需准备内置可播素材的本地 WAV ObjectURL；不可播条目返回 undefined
   */
  resolvePlayableAudioUrl: (item: AssetLibraryItem) => string | undefined;

  /**
   * 导入本地音效或保存千问生成音效到列表顶部
   */
  importSfxAsset: (input: ImportSfxInput, file?: File) => Promise<SfxAssetItem>;

  /**
   * 导入本地背景音乐到列表顶部
   */
  importBgmAsset: (input: ImportBgmInput, file?: File) => Promise<BgmAssetItem>;

  /**
   * 从当前目录移除一条或多条素材（内置素材仅从目录移除，不修改基础包文件）
   */
  removeAssets: (kind: AssetLibraryTab, ids: readonly string[]) => Promise<string[]>;
}

/**
 * 素材库视图组合逻辑返回契约
 */
export interface AssetLibraryController {
  /**
   * 页面容器引用（用于滚动回顶与自动补页）
   */
  page: Readonly<Ref<InstanceType<typeof BasePage> | null>>;

  /**
   * 是否完成素材目录首次加载
   */
  isReady: ComputedRef<boolean>;

  /**
   * 首次加载是否失败
   */
  loadFailed: ComputedRef<boolean>;

  /**
   * 重试读取素材目录
   */
  retryCatalog: () => Promise<void>;

  /**
   * 当前激活页签
   */
  activeTab: Ref<AssetLibraryTab>;

  /**
   * 当前页签对应中文类型名
   */
  typeLabel: ComputedRef<string>;

  /**
   * 页签列表与各自总条数
   */
  tabOptions: ComputedRef<readonly AssetTabItem[]>;

  /**
   * 搜索关键词
   */
  keyword: Ref<string>;

  /**
   * 分类或情绪筛选值
   */
  group: Ref<string>;

  /**
   * 来源筛选值
   */
  sourceFilter: Ref<string>;

  /**
   * 播放模式筛选值
   */
  loopFilter: Ref<string>;

  /**
   * 分类或情绪下拉选项
   */
  groupOptions: ComputedRef<readonly SelectOption[]>;

  /**
   * 来源下拉选项
   */
  sourceOptions: ComputedRef<readonly SelectOption[]>;

  /**
   * 播放模式下拉选项
   */
  loopOptions: readonly SelectOption[];

  /**
   * 外部导入弹窗开关
   */
  isImportDialogOpen: Ref<boolean>;

  /**
   * 千问生成音效弹窗开关
   */
  generating: Ref<boolean>;

  /**
   * 当前是否启用了任意筛选或搜索条件
   */
  hasFilter: ComputedRef<boolean>;

  /**
   * 当前已加载的可见素材行
   */
  rows: ComputedRef<AssetLibraryItem[]>;

  /**
   * 是否仍有下一页可加载
   */
  hasMore: ComputedRef<boolean>;

  /**
   * 是否正在加载下一页
   */
  isLoadingMore: Ref<boolean>;

  /**
   * 加载下一页失败时的错误文案
   */
  appendError: Ref<string>;

  /**
   * 加载下一页（每次追加 50 条）
   */
  loadMore: () => Promise<void>;

  /**
   * 重试失败的下一页追加
   */
  retryLoadMore: () => Promise<void>;

  /**
   * 批量模式下已勾选的素材 ID 集合
   */
  selectedIds: Ref<Set<string>>;

  /**
   * 当前已加载且已选中的素材数组
   */
  selected: ComputedRef<AssetLibraryItem[]>;

  /**
   * 当前已加载素材是否已全选
   */
  allSelected: ComputedRef<boolean>;

  /**
   * 切换全选当前已加载项
   */
  toggleAll: () => void;

  /**
   * 切换单行选中状态
   */
  toggleRowSelection: (item: AssetLibraryItem) => void;

  /**
   * 是否处于批量操作模式
   */
  batching: Ref<boolean>;

  /**
   * 退出批量操作模式并清空选择
   */
  exitBatch: () => void;

  /**
   * 共享音频播放器控制器
   */
  player: AudioPlayerController;

  /**
   * 判断条目是否正在播放
   */
  playing: (item: AssetLibraryItem) => boolean;

  /**
   * 试听或暂停指定素材
   */
  play: (item: AssetLibraryItem) => void;

  /**
   * 单个或批量移除素材
   */
  remove: (single?: AssetLibraryItem) => Promise<void>;

  /**
   * 重置全部筛选与搜索条件
   */
  reset: () => void;

  /**
   * 格式化条目辅助说明（关键词/描述/场景）
   */
  description: (item: AssetLibraryItem) => string;

  /**
   * 格式化条目单行音频规格文案
   */
  spec: (item: AssetLibraryItem) => string;

  /**
   * 导入或生成保存成功后重置筛选并回到列表顶部
   */
  afterImport: () => void;
}
