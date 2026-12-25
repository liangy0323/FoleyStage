import type { ComputedRef, Ref } from 'vue';
import type { RouteLocationRaw } from 'vue-router';
import type { WorkDefaultMode, WorkOrigin } from '@foleystage/shared';

/**
 * 侧栏一级导航路由标识：home 工作台，dramas 有声剧，voice-design 音色设计，assets 素材
 */
export type SidebarNavKey = 'home' | 'dramas' | 'voice-design' | 'assets';

/**
 * 工作台区块加载状态：idle 初始，loading 读取中，ready 已就绪，error 读取失败
 */
export type SectionLoadStatus = 'idle' | 'loading' | 'ready' | 'error';

/**
 * 新建有声剧的制作范围意图：book 默认确认分集，single 默认作为一集
 */
export type CreateDramaScope = 'book' | 'single';

/**
 * 音色设计页进入意图：browse 默认进入我的音色列表，design 自动打开新建音色弹窗
 */
export type VoiceDesignIntent = 'browse' | 'design';

/**
 * 工作台快捷入口标识：book 整本导入，single 单集制作，voice-design 音色设计
 */
export type EntryCardId = 'book' | 'single' | 'voice-design';

/**
 * 创作平台入口的文案与插画
 */
export interface EntryCardItem {
  /**
   * 用于查找与关联的稳定标识
   */
  id: EntryCardId;

  /**
   * 入口插画的资源地址
   */
  art: string;

  /**
   * 面向用户的标题
   */
  title: string;

  /**
   * 创作入口的辅助说明
   */
  desc: string;

  /**
   * 入口操作文案
   */
  cta: string;
}

/**
 * 作品单集摘要，供工作台续作判定与侧栏最近编辑共用
 */
export interface WorkbenchEpisodeSummary {
  /**
   * 单集稳定标识
   */
  id: string;

  /**
   * 从 1 开始的集号
   */
  index: number;

  /**
   * 单集完整标题（含集号与集名）
   */
  title: string;

  /**
   * 展示用的时长文本（未录制时可为空字符串）
   */
  durationText: string;

  /**
   * 是否为整本预建后尚未开始制作的单集
   */
  planned?: boolean;

  /**
   * 该集最近一次实际编辑的完整毫秒时间戳
   */
  editedAtMs?: number;

  /**
   * 当前已发布的剧本版本（未准备完成时为 null）
   */
  scriptRev?: number | null;

  /**
   * 当前已发布的混音版本（未生成混音时为 null）
   */
  mixRev?: number | null;

  /**
   * 单集制作状态：planned 未开始，draft 待配音，ready 已生成，changed 待更新
   */
  status?: 'planned' | 'draft' | 'ready' | 'changed';

  /**
   * 本集原稿字数
   */
  charCount?: number;

  /**
   * 本集原稿开头摘要
   */
  excerpt?: string;
}

/**
 * 工作台作品摘要，单部作品只保留一条主记录
 */
export interface WorkbenchDramaSummary {
  /**
   * 作品稳定标识
   */
  id: string;

  /**
   * 作品标题
   */
  title: string;

  /**
   * 原作者署名（选填）
   */
  author?: string;

  /**
   * 作品简介（选填）
   */
  synopsis?: string;

  /**
   * 作品来源标识
   */
  origin?: WorkOrigin;

  /**
   * 默认制作方式
   */
  defaultMode?: WorkDefaultMode;

  /**
   * 自定义封面地址，缺省时按作品标识映射固定默认封面
   */
  coverUrl?: string;

  /**
   * 是否已设置自定义封面（用于更多菜单显示恢复默认封面）
   */
  hasCustomCover?: boolean;

  /**
   * 当前故事档案版本号（空作品初始为 0）
   */
  bookRev?: number;

  /**
   * 本剧角色总数（含唯一旁白）
   */
  characterCount?: number;

  /**
   * 本剧有效单集总数
   */
  episodeCount?: number;

  /**
   * 是否存在待确认分集的整本原稿
   */
  hasPendingManuscript?: boolean;

  /**
   * 作品创建毫秒时间戳
   */
  createdAtMs: number;

  /**
   * 作品最近有效编辑毫秒时间戳（浏览与试听不更新此字段）
   */
  updatedAtMs: number;

  /**
   * 最近一次实际编辑的单集标识，修改作品简介不改变此字段
   */
  lastEditedEpisodeId?: string;

  /**
   * 本剧下属全部已保存单集
   */
  episodes: WorkbenchEpisodeSummary[];
}

/**
 * 工作室概况左侧三项资产统计快照
 */
export interface StudioStatsSnapshot {
  /**
   * 已保存的现有有声剧总数（含尚未添加单集的作品）
   */
  dramaCount: number;

  /**
   * BGM 首数（含内置基础包与已入库素材）
   */
  bgmCount: number;

  /**
   * 音效条数（含内置基础包与已入库素材）
   */
  sfxCount: number;

  /**
   * 已保存的个人音色总数（设计音色 + 克隆音色，排除内置声音）
   */
  voiceCount: number;
}

/**
 * 创作足迹记录类型：writing 编写剧本，producing 制作有声剧
 */
export type CreationActivityKind = 'writing' | 'producing';

/**
 * 单条原始创作活动记录，按本地日期、作品、单集与动作类型去重计数
 */
export interface CreationActivityEvent {
  /**
   * 活动发生的本地自然日（YYYY-MM-DD）或完整时间戳解析后的本地日期键
   */
  dateKey: string;

  /**
   * 所属作品标识（删除作品时按此字段移除记录）
   */
  dramaId: string;

  /**
   * 所属单集标识
   */
  episodeId: string;

  /**
   * 创作行为类型
   */
  kind: CreationActivityKind;
}

/**
 * 同一本地自然日按作品、单集与行为去重后的创作计数
 */
export interface DailyActivity {
  /**
   * 当日编写过剧本的不同（作品，单集）数
   */
  writing: number;

  /**
   * 当日制作过有声剧的不同（作品，单集）数
   */
  producing: number;
}

/**
 * 工作台创作足迹查询结果
 */
export interface CreationActivitySnapshot {
  /**
   * 按本地日期汇总后的原始活动事件集合
   */
  events: CreationActivityEvent[];

  /**
   * 当前展示数据是否为演示样例（用于明确标注“示例数据”）
   */
  isDemoData: boolean;
}

/**
 * 最近创作卡片展示数据，区分作品入口与续作入口
 */
export interface RecentWorkCard {
  /**
   * 作品稳定标识
   */
  id: string;

  /**
   * 作品标题
   */
  title: string;

  /**
   * 封面地址，缺省时使用固定默认封面
   */
  coverUrl?: string;

  /**
   * 本地时区格式化后的最近更新时间文案
   */
  updatedAt: string;

  /**
   * 悬停展示的完整更新时间（精确到秒）
   */
  updatedAtFull: string;

  /**
   * 上次编辑的单集标题，无续作集时展示总集数或暂无单集
   */
  latestUnit: string;

  /**
   * 点击作品主体时的目标路由
   */
  route: RouteLocationRaw;

  /**
   * 继续创作或进入作品按钮的目标路由
   */
  quickRoute: RouteLocationRaw;

  /**
   * 按钮文案：继续制作或进入作品
   */
  quickLabel: '继续制作' | '进入作品';
}

/**
 * 侧栏最近编辑单集导航条目，按单集而非按作品展示
 */
export interface RecentEpisodeNav {
  /**
   * 所属作品标识
   */
  dramaId: string;

  /**
   * 所属作品标题
   */
  dramaTitle: string;

  /**
   * 作品封面地址
   */
  coverUrl?: string;

  /**
   * 单集标识
   */
  episodeId: string;

  /**
   * 从 1 开始的集号
   */
  episodeIndex: number;

  /**
   * 单集完整标题
   */
  episodeTitle: string;

  /**
   * 展示用的时长文本
   */
  durationText: string;

  /**
   * 单集最近编辑毫秒时间戳
   */
  editedAtMs: number;
}

/**
 * 创作足迹中的一个本地自然日网格单元
 */
export interface ActivityDay {
  /**
   * 本地日历日期键（YYYY-MM-DD）
   */
  key: string;

  /**
   * 包含星期的日期文案
   */
  date: string;

  /**
   * 以周一为零的行号（0-6）
   */
  row: number;

  /**
   * 从左至右的周列索引
   */
  column: number;

  /**
   * 从 0 到 4 的着色强度档位
   */
  level: number;

  /**
   * 当天创作数量的提示文案
   */
  detail: string;
}

/**
 * 截至指定日期的连续 365 天创作分布
 */
export interface ActivityCalendar {
  /**
   * 稀疏排列的月份标注及起始列
   */
  months: {
    /**
     * 从左至右的周列索引
     */
    column: number;

    /**
     * 月份短标签
     */
    label: string;
  }[];

  /**
   * 按本地日期升序排列的 365 个日记录
   */
  days: ActivityDay[];

  /**
   * 存在创作活动的活跃天数
   */
  activeDays: number;
}

/**
 * 工作台单区块异步状态容器
 */
export interface WorkbenchSectionState {
  /**
   * 当前加载状态
   */
  status: SectionLoadStatus;

  /**
   * 失败时的可读原因
   */
  errorMessage: string;
}

/**
 * 工作台查询适配接口，未来可直接替换为主进程 IPC 服务而不改写页面组件
 */
export interface WorkbenchService {
  /**
   * 获取全部已保存作品摘要（首页最近创作与侧栏最近编辑共用同一数据源）
   */
  fetchWorks: () => Promise<WorkbenchDramaSummary[]>;

  /**
   * 获取工作室概况统计快照
   */
  fetchStudioStats: () => Promise<StudioStatsSnapshot>;

  /**
   * 获取近一年创作足迹事件
   */
  fetchCreationActivity: () => Promise<CreationActivitySnapshot>;
}

/**
 * 开发态与测试专用的场景预设标识
 */
export type DevFixtureScenario =
  | 'empty'
  | 'single-work'
  | 'multi-works'
  | 'assets-no-works'
  | 'configured-single-model'
  | 'configured-multi-models'
  | 'workbench-errors'
  | 'update-available'
  | 'update-error'
  | 'voices-56'
  | 'assets-108'
  | 'voice-append-error'
  | 'asset-append-error';

/**
 * 仅在开发环境挂载到 window 的调试验收桥接，正式界面不展示调试按钮
 */
export interface DevFixtureBridge {
  /**
   * 切换到指定验收场景并同步刷新工作台与设置状态
   */
  applyScenario: (scenario: DevFixtureScenario) => Promise<void>;

  /**
   * 打开设置中心并定位到指定栏目
   */
  openSettings: (tab?: import('./settings').SettingsTabId) => void;

  /**
   * 关闭设置中心返回工作区
   */
  closeSettings: () => void;

  /**
   * 控制启动环境检测弹窗开关
   */
  setStartupCheckOpen: (open: boolean) => void;
}

/**
 * 工作室概况左侧单条资产统计展示项
 */
export type StudioStatCardItem =
  | {
      /**
       * 目标路由名
       */
      name: 'dramas' | 'voice-design';

      /**
       * 固定展示头像
       */
      art: string;

      /**
       * 统计项名称
       */
      label: string;

      /**
       * 统计数量
       */
      value: number;

      /**
       * 数量单位
       */
      unit: string;
    }
  | {
      /**
       * 目标路由名
       */
      name: 'assets';

      /**
       * 固定展示头像
       */
      art: string;

      /**
       * 统计项名称
       */
      label: string;

      /**
       * BGM 首数
       */
      bgm: number;

      /**
       * 音效条数
       */
      sfx: number;
    };

/**
 * 工作台首页组合逻辑返回契约
 */
export interface WorkbenchController {
  /**
   * 三张常驻快捷入口卡片配置
   */
  entryCards: readonly EntryCardItem[];

  /**
   * 最近创作卡片列表（最多两部）
   */
  recentWorkCards: ComputedRef<RecentWorkCard[]>;

  /**
   * 工作室概况左侧三项资产统计
   */
  statItems: ComputedRef<readonly StudioStatCardItem[]>;

  /**
   * 最近创作区块加载与错误状态
   */
  worksSection: Ref<WorkbenchSectionState>;

  /**
   * 工作室概况统计区块加载与错误状态
   */
  statsSection: Ref<WorkbenchSectionState>;

  /**
   * 创作足迹区块加载与错误状态
   */
  activitySection: Ref<WorkbenchSectionState>;

  /**
   * 是否展示最近创作区块（空作品且无错误时隐藏）
   */
  shouldShowRecentSection: ComputedRef<boolean>;

  /**
   * 处理三张快捷入口卡片的点击与键盘触发
   */
  handleCardAction: (cardId: EntryCardId) => void;

  /**
   * 打开最近创作卡片对应的作品空间
   */
  handleOpenRecentWork: (card: RecentWorkCard) => void;

  /**
   * 打开最近创作卡片对应的续作单集或作品空间
   */
  handleContinueRecentWork: (card: RecentWorkCard) => void;

  /**
   * 重试加载最近创作区块
   */
  handleRetryWorks: () => void;

  /**
   * 重试加载工作室统计区块
   */
  handleRetryStats: () => void;

  /**
   * 重试加载创作足迹区块
   */
  handleRetryActivity: () => void;
}
