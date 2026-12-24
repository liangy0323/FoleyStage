/**
 * 作品来源标识（当前版本固定为自带原稿 imported）
 */
export type WorkOrigin = 'imported';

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
  status?: 'planned' | 'draft' | 'ready' | 'changed';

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
  voiceSource: WorkCharacterVoiceSource | null;
}

/**
 * 作品列表与工作台共用的摘要视图模型
 */
export interface WorkSummary {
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

  /**
   * 可选的封面图片字节（PNG / JPEG / WebP，未传或 null 时使用默认封面）
   */
  cover?: Uint8Array | null;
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
 * 作品管理桥接接口（主进程与预加载统一契约）
 */
export interface WorksAPI {
  /**
   * 读取全部本地已保存作品摘要（按 updated_at DESC, id ASC 排序）
   */
  list: () => Promise<WorkSummary[]>;

  /**
   * 按作品 ID 读取作品空间完整资料（只读查询，绝不更新 updated_at）
   */
  get: (id: string) => Promise<WorkDetail | null>;

  /**
   * 在单个数据库事务内创建空作品与本剧独立旁白，并返回完整作品详情
   */
  create: (input: CreateWorkInput) => Promise<WorkDetail>;

  /**
   * 更新作品名称、作者、简介或封面；无实质变化时不刷新编辑时间
   */
  update: (input: UpdateWorkInput) => Promise<WorkDetail>;

  /**
   * 按作品 ID 永久删除作品及其附属数据，不影响同名其他作品与全局资源
   */
  delete: (id: string) => Promise<void>;

  /**
   * 新增或更新本剧角色（含旁白称呼、风格与别称），返回最新作品详情
   */
  saveCharacter: (input: SaveCharacterInput) => Promise<WorkDetail>;

  /**
   * 为本剧角色绑定或解除全局音色引用（自动校验未归档），返回最新作品详情
   */
  bindCharacterVoice: (input: BindCharacterVoiceInput) => Promise<WorkDetail>;

  /**
   * 删除本剧未被引用的非旁白角色，返回最新作品详情
   */
  deleteCharacter: (input: DeleteCharacterInput) => Promise<WorkDetail>;
}
