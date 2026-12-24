import type { AgentUsage } from './agent';
import type { ThinkingEffort } from './settings';
import type { WorkCharacterRoleType, WorkDefaultMode, WorkDetail } from './works';

/**
 * 单集在作品空间中的派生状态（严格遵循 PRD 3.2.9 与技术设计第 7 节）
 * - planned: 未开始（仅有原稿，尚无已发布剧本）
 * - draft: 待配音（已有剧本，尚无完整混音）
 * - ready: 已生成（当前剧本拥有匹配的完整混音）
 * - changed: 待更新（已有历史混音，但剧本或声音安排已更新）
 */
export type EpisodeStatus = 'planned' | 'draft' | 'ready' | 'changed';

/**
 * 单集准备的五个真实业务阶段
 */
export type PreparePhase = 'plan' | 'attribute' | 'voices' | 'direction' | 'sound';

/**
 * 导演台逐句配音检查的问题类型
 */
export type EpisodeIssueKind = 'speaker' | 'unbound' | 'unavailable' | 'delivery';

/**
 * 单集首集选角页提交的候选角色草稿（包含旁白样式与可选已选音色）
 */
export interface DraftCastCharacter {
  /**
   * 已存在角色 ID（旁白为 narrator，新增人物省略）
   */
  id?: string;

  /**
   * 角色称呼（非旁白不可为“旁白”）
   */
  name: string;

  /**
   * 角色戏份定位
   */
  roleType: WorkCharacterRoleType;

  /**
   * 人物性格或本剧旁白风格
   */
  storyProfile: string;

  /**
   * 角色别称列表
   */
  aliases?: string[];

  /**
   * 性别偏好
   */
  gender?: 'male' | 'female' | 'neutral' | null;

  /**
   * 年龄段偏好
   */
  ageBand?: 'youth' | 'young' | 'middle' | 'elder' | null;

  /**
   * 已选全局音色 ID（可选，未选传 null）
   */
  voiceId?: string | null;

  /**
   * 提取依据短引文（可选）
   */
  evidence?: string;
}

/**
 * 创建单集（新建作品含第 1 集，或在已有作品下新增单集）提交载荷
 */
export interface CreateSingleEpisodeInput {
  /**
   * 幂等操作编号（重试时不重复建剧或建集）
   */
  operationId?: string;

  /**
   * 已有作品 ID（向已有作品新增单集时传入；新建作品时省略）
   */
  workId?: string;

  /**
   * 新建作品资料（workId 为空时必填）
   */
  work?: {
    title: string;
    author?: string;
    synopsis?: string;
    defaultMode?: WorkDefaultMode;
    cover?: Uint8Array | null;
  };

  /**
   * 本集标题（选填，留空时由首章名或默认标题兜底）
   */
  episodeTitle?: string;

  /**
   * 本集制作方式：script 按剧本制作，faithful 忠实演播，adapt 有声剧改编
   */
  mode: WorkDefaultMode;

  /**
   * 本集原稿全文（永久保留在 manuscripts.body，绝不被后续改编覆盖）
   */
  manuscriptText: string;

  /**
   * 原始导入文件名（粘贴时为空）
   */
  fileName?: string;

  /**
   * 本轮确认的旁白调整与勾选角色（跳过角色页时省略）
   */
  cast?: DraftCastCharacter[];
}

/**
 * 单集创建落库结果
 */
export interface CreateSingleEpisodeResult {
  workId: string;
  episodeId: string;
  episodeNumber: number;
  title: string;
}

/**
 * 首集原稿角色初稿提取入参（只截取前 4,000 字）
 */
export interface ExtractCastInput {
  operationId: string;
  workId?: string;
  workTitle: string;
  mode: WorkDefaultMode;
  excerpt: string;
  providerId?: string;
  model?: string;
  effort?: ThinkingEffort | null;
}

/**
 * 模型基于原稿提取出的单条角色候选
 */
export interface ExtractCastCandidate {
  name: string;
  roleType: Exclude<WorkCharacterRoleType, 'narrator'>;
  storyProfile: string;
  aliases: string[];
  gender: 'male' | 'female' | 'neutral' | null;
  ageBand: 'youth' | 'young' | 'middle' | 'elder' | null;
  evidence: string;
}

/**
 * 首集角色提取返回结果
 */
export type ExtractCastResult =
  | {
      ok: true;
      narratorStyle: string;
      candidates: ExtractCastCandidate[];
      usage: AgentUsage;
    }
  | {
      ok: false;
      code: 'CONFIG' | 'AUTH' | 'LIMIT' | 'NETWORK' | 'TIMEOUT' | 'INVALID_OUTPUT' | 'STOP';
      message: string;
    };

/**
 * 发起或继续单集 5 步准备任务的入参
 */
export interface PrepareEpisodeInput {
  operationId: string;
  workId: string;
  episodeId: string;
  /**
   * 显式恢复暂停任务时传入上次轮次
   */
  resumeAttempt?: number;
}

/**
 * 停止正在执行的单集准备任务入参
 */
export interface StopPrepareInput {
  workId: string;
  episodeId: string;
  operationId?: string;
}

/**
 * 主进程实时推送的 5 步单集准备进度事件
 */
export interface EpisodePrepareProgress {
  operationId: string;
  workId: string;
  episodeId: string;
  attempt: number;
  phase: PreparePhase;
  stepIndex: number;
  status: 'running' | 'paused' | 'succeeded' | 'failed' | 'cancelled';
  completedChunks: number;
  totalChunks: number | null;
  message?: string;
}

/**
 * 单集准备任务结束回执
 */
export type PrepareEpisodeResult =
  | {
      state: 'succeeded';
      scriptRev: number;
      usage: AgentUsage;
    }
  | {
      state: 'paused' | 'failed' | 'cancelled' | 'stale';
      reason: string;
      message: string;
      attempt: number;
      completedChunks: number;
      totalChunks: number | null;
      usage: AgentUsage;
    };

/**
 * 已发布剧本的场景摘要
 */
export interface EpisodeScene {
  id: string;
  listener: string | null;
  context: string | null;
  turningPoint: string | null;
  direction: string;
}

/**
 * 台词与原稿的逐字/改编出处引用（UTF-16 区间 [startOffset, endOffset)）
 */
export interface EpisodeLineSource {
  ordinal: number;
  relation: 'quote' | 'adapt' | 'inferred' | 'added';
  manuscriptId: string | null;
  startOffset: number | null;
  endOffset: number | null;
}

/**
 * 台词的表演触发来源
 */
export interface EpisodeLineTrigger {
  ordinal: number;
  kind: 'line' | 'cue' | 'event';
  targetLineId: string | null;
  targetCueId: string | null;
  context: string | null;
}

/**
 * 已发布剧本的单句演播记录
 */
export interface EpisodeLine {
  id: string;
  position: number;
  sceneId: string;
  characterId: string | null;
  body: string;
  publicName: string | null;
  expression: string | null;
  intent: string | null;
  unresolvedName: string | null;
  attributionEvidence: string | null;
  direction: string | null;
  gapAfterMs: number | null;
  manualFields: string[];
  listeners: string[];
  triggers: EpisodeLineTrigger[];
  sources: EpisodeLineSource[];
}

/**
 * 导演稿的连录段规划
 */
export interface EpisodeSegment {
  id: string;
  firstLineId: string;
  lastLineId: string;
  firstPosition: number;
  lastPosition: number;
  lineIds: string[];
  reason: string;
  carryIn: string | null;
  sceneSound: string | null;
  lockedBefore: boolean;
  estimatedMs: number | null;
}

/**
 * 独立音效、环境声与配乐安排
 */
export interface EpisodeSoundCue {
  id: string;
  kind: 'sfx' | 'ambience' | 'bgm';
  label: string;
  assetId: string | null;
  libraryItemId: string | null;
  libraryItemName: string | null;
  startLineId: string;
  endLineId: string | null;
  anchorKind: 'start' | 'middle' | 'end';
  anchorRatio: number | null;
  offsetMs: number;
  waitBeforeLineId: string | null;
  playMode: 'once' | 'loop';
  decision: 'pending' | 'matched' | 'skipped';
  gainDb: number;
  fadeInMs: number;
  fadeOutMs: number;
}

/**
 * 准备阶段产出的导演开场构思（写入 scripts.context_json，进入导演台直接展示）
 */
export interface EpisodeDirectorContext {
  schemaVersion: 1;
  intro: string;
  sceneNotes: Record<string, string[]>;
}

/**
 * 当前单集未完成/可恢复的准备任务摘要
 */
export interface EpisodePrepareRunSummary {
  operationId: string;
  attempt: number;
  state: 'running' | 'paused' | 'failed';
  reasonCode: string | null;
  message: string;
  completedChunks: number;
  totalChunks: number | null;
  updatedAtMs: number;
}

/**
 * 单集导演台完整持久化视图模型
 */
export interface EpisodeStudioDetail {
  work: WorkDetail;
  episode: {
    id: string;
    index: number;
    title: string;
    mode: WorkDefaultMode;
    scriptRev: number | null;
    mixRev: number | null;
    status: EpisodeStatus;
    updatedAtMs: number;
    lastEditedAtMs: number | null;
    studioOpenedAtMs: number | null;
    manuscriptId: string | null;
    manuscriptTitle: string;
    manuscriptBody: string;
    sourceRev: number | null;
    charCount: number;
  };
  context: EpisodeDirectorContext | null;
  scenes: EpisodeScene[];
  lines: EpisodeLine[];
  segments: EpisodeSegment[];
  soundCues: EpisodeSoundCue[];
  pendingPrepareRun: EpisodePrepareRunSummary | null;
}

/**
 * 在导演台原位修改单句说话人或演播指导（追加发布新 script_rev）
 */
export interface UpdateEpisodeLineInput {
  workId: string;
  episodeId: string;
  baseScriptRev: number;
  lineId: string;
  /**
   * 分配已有角色 ID；与 newCharacterName 互斥
   */
  characterId?: string;
  /**
   * 原位新建非旁白角色并立即归属到该句
   */
  newCharacterName?: string;
  /**
   * 更新本句演播指导（自动将 direction 写入 manual_fields）
   */
  direction?: string;
}

/**
 * 批量将同署名待确认台词指派给同一角色（不写全剧别名，仅更新本集新版本）
 */
export interface BatchAssignSpeakerInput {
  workId: string;
  episodeId: string;
  baseScriptRev: number;
  lineIds: string[];
  characterId: string;
}

/**
 * 导演台待处理问题条目
 */
export interface EpisodeIssueItem {
  kind: EpisodeIssueKind;
  lineId: string;
  lineIndex: number;
  characterId: string | null;
  message: string;
}

/**
 * 生成配音前的权威复检结果（S7.3 始终 voiceRequests = 0）
 */
export interface PrecheckGenerateResult {
  ok: boolean;
  voiceRequests: 0;
  firstIssueLineId: string | null;
  issues: EpisodeIssueItem[];
}

/**
 * 单集创建、准备与导演台剧本核对桥接接口
 */
export interface EpisodesAPI {
  createSingle: (input: CreateSingleEpisodeInput) => Promise<CreateSingleEpisodeResult>;
  get: (workId: string, episodeId: string) => Promise<EpisodeStudioDetail | null>;
  extractCast: (input: ExtractCastInput) => Promise<ExtractCastResult>;
  prepare: (input: PrepareEpisodeInput) => Promise<PrepareEpisodeResult>;
  stopPrepare: (input: StopPrepareInput) => Promise<boolean>;
  onPrepareProgress: (listener: (progress: EpisodePrepareProgress) => void) => () => void;
  updateLine: (input: UpdateEpisodeLineInput) => Promise<EpisodeStudioDetail>;
  batchAssignSpeaker: (input: BatchAssignSpeakerInput) => Promise<EpisodeStudioDetail>;
  precheckGenerate: (workId: string, episodeId: string) => Promise<PrecheckGenerateResult>;
}
