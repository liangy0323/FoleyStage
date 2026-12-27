import type { AgentUsage } from './agent';
import type { DraftCastCharacter, EpisodeStatus } from './episodes';
import type { SpeechEngine, ThinkingEffort } from './settings';
export type WorkOrigin = 'imported';

/** 已保存剧集状态叠加校对、回执和当前任务后，作品空间可展示的阶段。 */
export type EpisodeStageStatus =
  | EpisodeStatus
  | 'review'
  | 'preparing'
  | 'recording'
  | 'exporting'
  | 'queued'
  | 'paused'
  | 'failed';

/**
 * 作品默认制作方式：adapt 有声剧改编，faithful 忠实演播，script 按剧本制作
 */
export type WorkDefaultMode = 'adapt' | 'faithful' | 'script';

/**
 * 作品内角色类型：narrator 旁白，lead 主角，supporting 配角，unspecified 未指定
 */
export type WorkCharacterRoleType = 'narrator' | 'lead' | 'supporting' | 'unspecified';

/**
 * 作品内角色绑定的音色来源分类
 */
export type WorkCharacterVoiceSource = 'design' | 'preset' | 'clone';

/** 旧版千问内置音色仍依赖参考干声，不能当作火山的 speaker ID。 */
export type WorkVoiceReference =
  | { engine: 'qwen'; service: 'bailian'; source: WorkCharacterVoiceSource; reference: 'audio' }
  | { engine: 'ark'; service: 'volcengine-ark'; source: 'preset'; reference: 'speaker' };

/**
 * 作品下属单集摘要（供作品列表、工作台最近创作、侧栏最近编辑与作品空间共用）
 */
export interface WorkEpisodeSummary {
  /**
   * 单集稳定标识
   */
  id: string;

  /**
   * 从 1 开始的集号
   */
  index: number;

  /**
   * 单集标题
   */
  title: string;

  /**
   * 最近一次实际编辑的 Unix 毫秒时间戳（整本预建集为 undefined）
   */
  editedAtMs?: number;

  /**
   * 是否为预建后尚未开始制作的单集
   */
  planned: boolean;

  /**
   * 已有混音时格式化后的时长文本（无混音时为空字符串）
   */
  durationText: string;

  /**
   * 已有混音的时长毫秒数（无混音时为 0）
   */
  durationMs: number;

  /**
   * 当前生效剧本版本（未准备完成时为 null）
   */
  scriptRev?: number | null;

  /**
   * 当前生效混音版本（尚未混音时为 null）
   */
  mixRev?: number | null;

  /**
   * 单集状态：planned 未开始，draft 待配音，ready 已生成，changed 待更新
   */
  status?: EpisodeStatus;
  /** 不含运行中任务的最后可用阶段。 */
  stage?: EpisodeStageStatus;
  /** 当前版仍需核查的台词数。 */
  flaggedCount?: number;
  /** 有待处理回执的剧集不可直接删除或重新录制。 */
  pendingReceipt?: boolean;

  /**
   * 原稿字数（有原稿时填充）
   */
  charCount?: number;

  /**
   * 原稿开头摘要（供作品空间单集行展示）
   */
  excerpt?: string;
}

/**
 * 作品角色摘要（每个作品创建时通过数据库触发器自动携带唯一旁白）
 */
export interface WorkCharacterSummary {
  voiceAdvice?: { prompt: string; preview: string; usedOutline: boolean };
  evidence?: string;
  /**
   * 作品内角色标识（本剧旁白固定为 narrator）
   */
  id: string;

  /**
   * 角色称呼
   */
  name: string;

  /**
   * 角色戏份类型
   */
  roleType: WorkCharacterRoleType;

  /**
   * 人物性格或本剧旁白风格
   */
  storyProfile: string;

  /**
   * 角色别称列表（来源于 character_aliases 表）
   */
  aliases: string[];

  /**
   * 角色声线性别偏好（可选）
   */
  gender: 'male' | 'female' | 'neutral' | null;

  /**
   * 角色年龄段偏好（可选）
   */
  ageBand: 'youth' | 'young' | 'middle' | 'elder' | null;

  /**
   * 自定义头像 Data URL（旁白固定共用专属头像，其余角色缺省按作品/角色映射水彩头像）
   */
  avatarUrl?: string;

  /**
   * 是否保存了自定义头像
   */
  hasCustomAvatar: boolean;

  /**
   * 已绑定的全局音色标识（未绑定或音色已移除时为 null）
   */
  voiceId: string | null;

  /**
   * 已绑定全局音色的当前展示名称（未绑定时为 null）
   */
  voiceName: string | null;

  /**
   * 已绑定全局音色的来源分类（未绑定时为 null）
   */
  voicePreviewOnly?: boolean;
  voiceSource: WorkCharacterVoiceSource | null;
  voiceReference?: WorkVoiceReference;
}

/**
 * 作品列表与工作台共用的摘要视图模型
 */
export interface WorkSummary {
  /** 全部剧集共用。首次成功录音后永久锁定。 */
  speechEngine: SpeechEngine;
  speechEngineLocked: boolean;

  /**
   * 作品全局唯一标识
   */
  id: string;

  /**
   * 作品名称
   */
  title: string;

  /**
   * 原作者署名（选填，缺省为空字符串）
   */
  author: string;

  /**
   * 作品简介（选填，缺省为空字符串）
   */
  synopsis: string;

  /**
   * 作品来源（当前恒为 imported）
   */
  origin: WorkOrigin;

  /**
   * 作品默认制作方式
   */
  defaultMode: WorkDefaultMode;

  /**
   * 已保存的自定义封面 Data URL（未设置或读取失败时为 undefined，界面按作品 ID 映射默认图）
   */
  coverUrl?: string;

  /**
   * 数据库是否登记了自定义封面（用于决定更多菜单是否显示“恢复默认封面”）
   */
  hasCustomCover: boolean;

  /**
   * 创建时间（Unix 毫秒）
   */
  createdAtMs: number;

  /**
   * 最近有效编辑时间（Unix 毫秒，浏览与试听不改变此值）
   */
  updatedAtMs: number;

  /**
   * 当前故事档案版本号（空作品初始为 0）
   */
  bookRev: number;

  /**
   * 本剧已保存角色总数（含唯一旁白）
   */
  characterCount: number;

  /**
   * 本剧有效单集总数
   */
  episodeCount: number;

  /**
   * 是否存在待确认分集的整本原稿
   */
  hasPendingManuscript: boolean;

  /**
   * 本剧最近一次实际编辑且仍有效的单集 ID
   */
  lastEditedEpisodeId?: string;

  /**
   * 本剧下属全部有效单集摘要
   */
  episodes: WorkEpisodeSummary[];
}

/**
 * 作品空间详情视图模型
 */
export interface WorkDetail extends WorkSummary {
  /**
   * 当前故事档案 Markdown 正文（bookRev 为 0 时为 null）
   */
  outlineMd: string | null;

  /**
   * 本剧全部已保存角色列表（旁白固定排在首位）
   */
  characters: WorkCharacterSummary[];

  /**
   * 本剧已有混音单集的合计时长（秒）
   */
  totalDurationSec: number;

  /**
   * 本剧已保存的整本/单集原稿总数（用于控制“原稿目录”栏目显隐）
   */
  manuscriptCount: number;
}

/**
 * 创建空作品的提交载荷（S7.1 不包含整本上传与 AI 解析）
 */
export interface CreateWorkInput {
  /**
   * 幂等操作编号（同一草稿重试传入相同编号避免重复建剧）
   */
  operationId?: string;

  /**
   * 作品名称（必填，去除首尾空白后非空）
   */
  title: string;

  /**
   * 作者署名（选填）
   */
  author?: string;

  /**
   * 作品简介（选填）
   */
  synopsis?: string;

  /**
   * 默认制作方式（选填，默认 adapt）
   */
  defaultMode?: WorkDefaultMode;
  speechEngine: SpeechEngine;

  /**
   * 可选的封面图片字节（PNG / JPEG / WebP，未传或 null 时使用默认封面）
   */
  cover?: Uint8Array | null;

  /**
   * 联网查书已确认采用的首版故事档案 Markdown（可选）
   */
  outlineMd?: string;
}

/**
 * 编辑作品基本信息的提交载荷
 */
export interface UpdateWorkInput {
  /**
   * 目标作品 ID
   */
  id: string;

  /**
   * 新作品名称（可选，提供时须非空）
   */
  title?: string;

  /**
   * 新作者署名（可选，空串表示清空）
   */
  author?: string;

  /**
   * 新作品简介（可选，空串表示清空）
   */
  synopsis?: string;

  /**
   * 封面修改：undefined 保持原封面，null 恢复默认封面，Uint8Array 替换为新封面
   */
  cover?: Uint8Array | null;
}

/**
 * 新增或编辑作品内角色（含本剧旁白）的提交载荷
 */
export interface SaveCharacterInput {
  /**
   * 所属作品 ID
   */
  workId: string;

  /**
   * 角色 ID（缺省为新增非旁白角色，传入 'narrator' 为编辑本剧旁白）
   */
  id?: string;

  /**
   * 角色姓名或本剧旁白称呼（非空；非旁白不可使用保留名称“旁白”）
   */
  name: string;

  /**
   * 角色戏份定位（编辑旁白时恒定保持 narrator）
   */
  roleType?: Exclude<WorkCharacterRoleType, 'narrator'>;

  /**
   * 性格描述或本剧旁白风格（选填）
   */
  storyProfile?: string;

  /**
   * 角色别称列表（选填，非旁白不可包含保留名称“旁白”）
   */
  aliases?: string[];

  /**
   * 声线性别偏好（可选）
   */
  gender?: 'male' | 'female' | 'neutral' | null;

  /**
   * 声线年龄段偏好（可选）
   */
  ageBand?: 'youth' | 'young' | 'middle' | 'elder' | null;

  /**
   * 头像修改（仅非旁白生效）：undefined 保持原图，null 移除自定义头像，Uint8Array 替换头像
   */
  avatar?: Uint8Array | null;
}

/**
 * 为作品内角色绑定或解绑全局音色的提交载荷
 */
export interface BindCharacterVoiceInput {
  /**
   * 所属作品 ID
   */
  workId: string;

  /**
   * 目标角色 ID（可为 'narrator' 或其他角色 ID）
   */
  characterId: string;

  /**
   * 目标全局音色 ID（传入 null 表示解除绑定）
   */
  voiceId: string | null;
}

/**
 * 删除作品内非旁白角色的提交载荷
 */
export interface DeleteCharacterInput {
  /**
   * 所属作品 ID
   */
  workId: string;

  /**
   * 目标角色 ID（严禁删除 narrator）
   */
  characterId: string;
}

/**
 * 整本原稿的分集目录条目（严格对应 reading_plan 表）
 */
export interface BookPlanPart {
  startOffset: number;
  endOffset: number;
  title: string;
  excluded: boolean;
  episodeId: string | null;
}

/**
 * 整本原稿记录及其分集目录
 */
export interface WorkBookManuscript {
  id: string;
  workId: string;
  kind: 'prose' | 'script' | 'mixed';
  title: string;
  fileName: string;
  body: string;
  pendingReview: boolean;
  createdAtMs: number;
  parts: BookPlanPart[];
}

/**
 * 整本导入提交载荷（支持暂时跳过、仅做首段、确认全量预建）
 */
export interface ImportBookInput {
  operationId?: string;
  workId?: string;
  work?: {
    title: string;
    author?: string;
    synopsis?: string;
    defaultMode?: WorkDefaultMode;
    speechEngine: SpeechEngine;
    cover?: Uint8Array | null;
    outlineMd?: string;
  };
  mode: WorkDefaultMode;
  manuscriptText: string;
  fileName?: string;
  action: 'skip' | 'first' | 'confirm';
  parts: Array<{
    startOffset: number;
    endOffset: number;
    title: string;
    excluded?: boolean;
  }>;
  cast?: DraftCastCharacter[];
}

/**
 * 整本导入落库结果
 */
export interface ImportBookResult {
  workId: string;
  manuscriptId: string;
  createdEpisodeIds: string[];
  firstEpisodeId: string | null;
  pendingReview: boolean;
}

/**
 * 从作品空间恢复并确认待处理整本分集目录的入参
 */
export interface ConfirmBookPlanInput {
  operationId?: string;
  workId: string;
  manuscriptId: string;
  parts: Array<{
    startOffset: number;
    endOffset: number;
    title: string;
    excluded?: boolean;
    episodeId?: string | null;
  }>;
  cast?: DraftCastCharacter[];
}

/**
 * 确认待处理分集目录结果
 */
export interface ConfirmBookPlanResult {
  work: WorkDetail;
  createdEpisodeIds: string[];
}

/**
 * 在作品空间「原稿目录」更新未使用分集切分的入参
 */
export interface UpdateReadingPlanInput {
  workId: string;
  manuscriptId: string;
  parts: Array<{
    startOffset: number;
    endOffset: number;
    title: string;
    excluded?: boolean;
    episodeId?: string | null;
  }>;
}

/**
 * 从原稿目录点击某分集创建或打开单集的入参
 */
export interface CreateEpisodeFromPlanInput {
  operationId?: string;
  workId: string;
  manuscriptId: string;
  startOffset: number;
}

/**
 * 从原稿目录创建或打开单集的结果
 */
export interface CreateEpisodeFromPlanResult {
  workId: string;
  episodeId: string;
  episodeNumber: number;
  title: string;
  alreadyExisted: boolean;
}

/**
 * 批量增量保存已确认角色阵容的入参（角色管理从原稿提取后使用）
 */
export interface ApplyCastInput {
  workId: string;
  cast: DraftCastCharacter[];
}

/**
 * 联网查书入参（严格仅传书名与作者，绝不上传原稿正文）
 */
export interface ResearchBookInput {
  /** 仅取核对过的公开简介，创建页随后用同一套故事档案表单整理。 */
  lookupOnly?: boolean;
  /** 提供原稿时只提交给用户选定的模型，不走公开书目检索。 */
  manuscript?: { text: string; outline: string; part: number; total: number; fromLookup?: boolean };
  operationId: string;
  title: string;
  author: string;
  providerId?: string;
  model?: string;
  effort?: ThinkingEffort | null;
}

/**
 * 作者可逐项校对的作品资料。缺少依据的字段留空。
 */
export interface StoryProfile {
  summary: string;
  tone: string;
  people: {
    name: string;
    gender: string;
    age: string;
    relation: string;
    evidence: string;
  }[];
  notes: string;
}

/**
 * 联网查书结果（无可靠公开资料时 found=false 且不编造剧情）
 */
export type ResearchBookResult =
  | {
      ok: true;
      found: boolean;
      /** 仅从用户提供的稿件整理时返回，供创建页直接核对。 */
      profile?: StoryProfile;
      summary: string;
      outlineMd: string;
      sourceNote: string;
      usage: AgentUsage;
    }
  | {
      ok: false;
      code: 'CONFIG' | 'AUTH' | 'LIMIT' | 'NETWORK' | 'TIMEOUT' | 'INVALID_OUTPUT' | 'STOP' | 'BUDGET' | 'VALIDATION';
      message: string;
    };

/**
 * 故事档案 AI 编剧对话消息（对应 conversation scope='story'）
 */
export interface WorkStoryMessage {
  id: string;
  speaker: 'author' | 'assistant';
  body: string;
  createdAtMs: number;
}

/**
 * 与 AI 编剧围绕故事档案发起讨论的入参
 */
export interface StoryDiscussInput {
  operationId: string;
  workId: string;
  baseBookRev: number;
  request: string;
  /** 可选当前未采纳草稿（支持多轮连续推敲草稿，放弃时不落正式版） */
  currentDraftMd?: string | null;
  providerId?: string;
  model?: string;
  effort?: ThinkingEffort | null;
}

/**
 * 停止当前故事档案 AI 编剧对话
 */
export interface StoryStopInput {
  workId: string;
  operationId?: string;
}

/**
 * AI 编剧讨论返回结果（未采纳绝不修改 works.outline_md）
 */
export type StoryDiscussResult =
  | {
      state: 'succeeded';
      authorMessage: WorkStoryMessage;
      assistantMessage: WorkStoryMessage;
      draftOutlineMd: string | null;
      usage: AgentUsage;
    }
  | {
      state: 'cancelled' | 'failed' | 'stale';
      code: 'CONFIG' | 'AUTH' | 'LIMIT' | 'NETWORK' | 'TIMEOUT' | 'INVALID_OUTPUT' | 'STOP' | 'BUDGET' | 'STALE';
      message: string;
      usage: AgentUsage;
    };

/**
 * 采纳 AI 编剧大纲调整入参（乐观锁校验 baseBookRev）
 */
export interface StoryAcceptInput {
  workId: string;
  baseBookRev: number;
  outlineMd: string;
}

/**
 * 作品管理桥接接口（主进程与预加载统一契约）
 */
export type ConfigureWorkEngineInput =
  | {
      action: 'change';
      workId: string;
      from: SpeechEngine;
      engine: SpeechEngine;
      bindings: { characterId: string; voiceId: string }[];
    }
  | { action: 'copy'; workId: string; engine: SpeechEngine };

export interface WorksAPI {
  configureEngine: (input: ConfigureWorkEngineInput) => Promise<WorkDetail>;
  list: () => Promise<WorkSummary[]>;
  get: (id: string) => Promise<WorkDetail | null>;
  create: (input: CreateWorkInput) => Promise<WorkDetail>;
  update: (input: UpdateWorkInput) => Promise<WorkDetail>;
  delete: (id: string) => Promise<void>;
  deleteEpisode: (workId: string, episodeId: string) => Promise<void>;
  saveCharacter: (input: SaveCharacterInput) => Promise<WorkDetail>;
  bindCharacterVoice: (input: BindCharacterVoiceInput) => Promise<WorkDetail>;
  deleteCharacter: (input: DeleteCharacterInput) => Promise<WorkDetail>;
  applyCast: (input: ApplyCastInput) => Promise<WorkDetail>;
  importBook: (input: ImportBookInput) => Promise<ImportBookResult>;
  getManuscripts: (workId: string) => Promise<WorkBookManuscript[]>;
  confirmBookPlan: (input: ConfirmBookPlanInput) => Promise<ConfirmBookPlanResult>;
  updateReadingPlan: (input: UpdateReadingPlanInput) => Promise<WorkBookManuscript>;
  createEpisodeFromPlan: (input: CreateEpisodeFromPlanInput) => Promise<CreateEpisodeFromPlanResult>;
  researchBook: (input: ResearchBookInput) => Promise<ResearchBookResult>;
  storyHistory: (workId: string) => Promise<WorkStoryMessage[]>;
  storyDiscuss: (input: StoryDiscussInput) => Promise<StoryDiscussResult>;
  storyStop: (input: StoryStopInput) => Promise<boolean>;
  storyAccept: (input: StoryAcceptInput) => Promise<WorkDetail>;
}
