import type { ComputedRef, Ref } from 'vue';
import type { RouteLocationRaw } from 'vue-router';
import type {
  ApplyCastInput,
  BindCharacterVoiceInput,
  BookPlanPart,
  ConfirmBookPlanInput,
  ConfirmBookPlanResult,
  CreateEpisodeFromPlanInput,
  CreateEpisodeFromPlanResult,
  CreateWorkInput,
  DeleteCharacterInput,
  ImportBookInput,
  ImportBookResult,
  ResearchBookInput,
  ResearchBookResult,
  SaveCharacterInput,
  StoryAcceptInput,
  StoryDiscussInput,
  StoryDiscussResult,
  StoryStopInput,
  UpdateReadingPlanInput,
  UpdateWorkInput,
  WorkBookManuscript,
  WorkCharacterRoleType,
  WorkCharacterSummary,
  WorkCharacterVoiceSource,
  WorkDefaultMode,
  WorkDetail,
  WorkEpisodeSummary,
  WorkOrigin,
  WorksAPI,
  WorkStoryMessage,
  WorkSummary,
} from '@foleystage/shared';

export type {
  ApplyCastInput,
  BindCharacterVoiceInput,
  BookPlanPart,
  ConfirmBookPlanInput,
  ConfirmBookPlanResult,
  CreateEpisodeFromPlanInput,
  CreateEpisodeFromPlanResult,
  CreateWorkInput,
  DeleteCharacterInput,
  ImportBookInput,
  ImportBookResult,
  ResearchBookInput,
  ResearchBookResult,
  SaveCharacterInput,
  StoryAcceptInput,
  StoryDiscussInput,
  StoryDiscussResult,
  StoryStopInput,
  UpdateReadingPlanInput,
  UpdateWorkInput,
  WorkBookManuscript,
  WorkCharacterRoleType,
  WorkCharacterSummary,
  WorkCharacterVoiceSource,
  WorkDefaultMode,
  WorkDetail,
  WorkEpisodeSummary,
  WorkOrigin,
  WorkStoryMessage,
  WorkSummary,
};

/**
 * 角色管理新增与编辑弹窗的表单草稿模型
 */
export interface CharacterDraft {
  /**
   * 已有角色 ID（新增时为 undefined）
   */
  id?: string;

  /**
   * 角色姓名或本剧旁白称呼
   */
  name: string;

  /**
   * 角色戏份类型
   */
  roleType: WorkCharacterRoleType;

  /**
   * 性格描述或本剧旁白风格
   */
  storyProfile: string;

  /**
   * 以逗号分隔的别称输入文本
   */
  aliasesText: string;

  /**
   * 当前预览头像地址（已有 Data URL、本地上传 blob URL 或空字符串）
   */
  avatarPreviewUrl: string;

  /**
   * 是否显式更改或移除了头像（仅在变更时向主进程提交 avatar 字段）
   */
  avatarDirty: boolean;
}

/**
 * 渲染端作品管理服务适配接口（正式桌面端默认直连 window.electronAPI.works）
 */
export type WorksService = WorksAPI;

/**
 * 原稿本地识别出的单个分集范围（UTF-16 左闭右开区间）
 */
export interface ManuscriptPart {
  /**
   * 起始偏移（含）
   */
  start: number;

  /**
   * 结束偏移（不含）
   */
  end: number;

  /**
   * 识别出的章节标题或“未命名”
   */
  title: string;
}

/**
 * 本地解析后的原稿快照（原字符串与换行保持不变）
 */
export interface ParsedManuscript {
  /**
   * 原始正文全文
   */
  body: string;

  /**
   * 连续覆盖全文的建议分集区间
   */
  parts: ManuscriptPart[];
}

/**
 * 新建页的入口模式（空字符串表示从有声剧列表新建进入）
 */
export type WorkCreateEntry = '' | '整本导入' | '单集制作';

/**
 * 有声剧列表页单行展示视图模型
 */
export interface DramaHubRow {
  /**
   * 作品基础摘要
   */
  drama: import('./workbench').WorkbenchDramaSummary;

  /**
   * 应续作的有效单集（无续作集时为 undefined）
   */
  episode?: import('./workbench').WorkbenchEpisodeSummary;

  /**
   * 格式化后的最近更新时间文案
   */
  updatedAtLabel: string;

  /**
   * 悬停展示的完整更新时间
   */
  updatedAtFull: string;

  /**
   * 列表行内显示的集数或当前续作集文案
   */
  episodeMetaText: string;

  /**
   * 进入作品空间的目标路由
   */
  detailRoute: RouteLocationRaw;

  /**
   * 右侧主按钮（继续制作或进入作品）的目标路由
   */
  actionRoute: RouteLocationRaw;
}

/**
 * 有声剧列表组合逻辑返回契约
 */
export interface DramaHubController {
  /**
   * 全部已保存作品摘要
   */
  works: Ref<import('./workbench').WorkbenchDramaSummary[]>;

  /**
   * 作品列表区块的加载与失败状态
   */
  worksSection: Ref<import('./workbench').WorkbenchSectionState>;

  /**
   * 搜索关键词
   */
  keyword: Ref<string>;

  /**
   * 筛选并排序后的展示行列表
   */
  rows: ComputedRef<DramaHubRow[]>;

  /**
   * 是否为加载成功后的真正零作品空态
   */
  isEmpty: ComputedRef<boolean>;

  /**
   * 清空搜索条件
   */
  handleResetFilters: () => void;

  /**
   * 重试读取本地作品列表
   */
  handleRetry: () => void;

  /**
   * 跳转到新建有声剧页面
   */
  handleCreateDrama: () => void;
}

/**
 * 新建有声剧页组合逻辑返回契约（以原稿导入为核心，完整还原原型交互状态）
 */
export interface WorkCreateController {
  /**
   * 所属已有作品（仅从作品空间「新增单集」进入时非空）
   */
  existingWork: Ref<WorkDetail | null>;

  /**
   * 已有作品是否正在读取
   */
  isLoadingWork: Ref<boolean>;

  /**
   * 是否处于首集「先选角色与音色」审核步骤
   */
  reviewingCast: Ref<boolean>;

  /**
   * 是否处于整本「确认分集」步骤
   */
  reviewingBook: Ref<boolean>;

  /**
   * 当前编辑中的整本分集草案（确认分集页使用）
   */
  bookParts: Ref<BookPlanPart[]>;

  /**
   * 联网查书已确认采用的首版故事档案 Markdown（改书名自动清空）
   */
  adoptedOutlineMd: Ref<string>;

  /**
   * 入口名称（'整本导入' | '单集制作' | ''）
   */
  entry: ComputedRef<WorkCreateEntry>;

  /**
   * 作品名称（新建作品必填；新增单集时用作本集标题）
   */
  title: Ref<string>;

  /**
   * 首集标题（仅新建作品“作为一集”时展示，选填）
   */
  episodeTitle: Ref<string>;

  /**
   * 作者署名（选填）
   */
  author: Ref<string>;

  /**
   * 作品简介（选填）
   */
  synopsis: Ref<string>;

  /**
   * 粘贴或文件读入的原始正文
   */
  raw: Ref<string>;

  /**
   * 当前导入的原稿文件名（手贴正文时为空串）
   */
  fileName: Ref<string>;

  /**
   * 制作方式（按剧本制作 / 忠实演播 / 有声剧改编）
   */
  mode: Ref<WorkDefaultMode>;

  /**
   * 是否按整本原稿进入分集确认（false 表示作为一集）
   */
  split: Ref<boolean>;

  /**
   * 本地解析后的原稿分集建议
   */
  parsed: ComputedRef<ParsedManuscript>;

  /**
   * 是否存在非空原稿正文
   */
  hasText: ComputedRef<boolean>;

  /**
   * 当前是否处于“作为一集”状态
   */
  single: ComputedRef<boolean>;

  /**
   * 当前自定义封面预览地址（空串表示沿用默认封面）
   */
  cover: Ref<string>;

  /**
   * 默认展示的预设封面地址
   */
  defaultCover: string;

  /**
   * 本地封面图片是否正在校验解码
   */
  isCoverLoading: Ref<boolean>;

  /**
   * 原稿文件读取中或提交中状态
   */
  isReadingFile: Ref<boolean>;

  /**
   * 是否正在提交创建事务
   */
  isSubmitting: Ref<boolean>;

  /**
   * 当前是否满足提交空作品条件（非空剧名、无原稿且空闲）
   */
  canCreateEmpty: ComputedRef<boolean>;

  /**
   * 当前是否满足提交单集创建条件
   */
  canSubmitSingle: ComputedRef<boolean>;

  /**
   * 当前是否满足进入「确认分集」条件
   */
  canOpenBookReview: ComputedRef<boolean>;

  /**
   * 提交失败时展示的错误信息
   */
  errorMessage: Ref<string>;

  /**
   * 更新正文内容并根据入口/原文自动维护范围、制作方式和建议剧名
   */
  handleText: (text: string, name?: string) => void;

  /**
   * 手动切换制作范围（保留原稿与已填信息）
   */
  handleScopeChange: (scope: 'single' | 'book') => void;

  /**
   * 手动切换制作方式（保留原稿与已填信息）
   */
  handleModeChange: (nextMode: WorkDefaultMode) => void;

  /**
   * 严格校验并以 UTF-8 读取本地 TXT / Markdown 原稿文件（失败保留原有输入）
   */
  handleFile: (picked?: File) => Promise<void>;

  /**
   * 选用预设封面或清空恢复默认
   */
  handleCover: (url?: string) => void;

  /**
   * 选择并解码本地封面图片
   */
  handleUploadCover: (image: File) => Promise<void>;

  /**
   * 取消创建并返回有声剧列表或作品空间
   */
  handleCancel: () => void;

  /**
   * 提交创建空作品事务并在成功后进入作品空间（有原稿时不忽略原稿创建空作品）
   */
  handleCreateEmpty: () => Promise<void>;

  /**
   * 打开首集「角色与音色」审核步骤
   */
  handleOpenCastReview: () => void;

  /**
   * 提交单集创建事务（新建作品首集或向已有作品新增单集）并进入单集导演台
   */
  handleCreateSingleEpisode: (cast?: import('./episodes').DraftCastCharacter[]) => Promise<void>;

  /**
   * 打开整本「确认分集」审核步骤
   */
  handleOpenBookReview: () => void;

  /**
   * 提交整本导入事务（暂时跳过 / 仅制作首个选段 / 确认按勾选预建未开始剧集）
   */
  handleImportBook: (
    action: 'skip' | 'first' | 'confirm',
    cast?: import('./episodes').DraftCastCharacter[],
    opening?: string
  ) => Promise<void>;

  /**
   * 采用联网查书核对后的简介与首版故事档案（不覆盖作者已手填简介）
   */
  handleAdoptResearch: (summary: string, outlineMd: string) => void;
}
