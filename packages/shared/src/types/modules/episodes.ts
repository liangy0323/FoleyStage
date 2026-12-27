import type { AgentUsage } from './agent';
import type { EpisodeExportFormat, EpisodeLoudnessLufs, SpeechEngine, ThinkingEffort } from './settings';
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
export type EpisodeIssueKind = 'speaker' | 'unbound' | 'unavailable' | 'delivery' | 'segment';

/**
 * 单集首集选角页提交的候选角色草稿（包含旁白样式与可选已选音色）
 */
export interface DraftCastCharacter {
  voiceAdvice?: { prompt: string; preview: string; usedOutline: boolean };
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
    speechEngine: SpeechEngine;
    cover?: Uint8Array | null;
    outlineMd?: string;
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
 * 角色初稿提取入参（单集取前 4,000 字；整本仅采样勾选的前 3 集各前 4,000 字）
 */
export interface ExtractCastInput {
  operationId: string;
  workId?: string;
  workTitle: string;
  mode: WorkDefaultMode;
  /** 单段摘要（向后兼容单集首集调用） */
  excerpt?: string;
  /** 整本前最多 3 集采样摘要（每段截断至 4,000 字） */
  excerpts?: string[];
  /** 可选故事档案摘要，辅助旁白风格与角色性格提取 */
  outlineMd?: string;
  providerId?: string;
  model?: string;
  effort?: ThinkingEffort | null;
}

/**
 * 模型基于原稿提取出的单条角色候选
 */
export interface ExtractCastCandidate {
  voiceAdvice?: DraftCastCharacter['voiceAdvice'];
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
      openingOutline?: string | null;
      narratorStyle: string;
      narrator?: Pick<DraftCastCharacter, 'gender' | 'ageBand' | 'voiceAdvice'>;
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
  /**
   * 新任务省略，默认按场编排。仅历史协议回放指定，恢复时以检查点为准。
   */
  compactPlan?: boolean;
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
  draft?: { speaker: string; excerpt: string; count: number };
  updatedAt?: number;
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
 * 已落盘且与当前剧本兼容的本段录音摘要（单段试制与后续整集复用共用）
 */
export interface SegmentRecordingSummary {
  legacyMultiVoice?: boolean;
  requestId: string;
  assetId: string;
  durationMs: number;
  createdAtMs: number;
}

/**
 * 导演稿的连录段规划
 */
export interface EpisodeSegment {
  limit?: { reason: string; cuts: number[] };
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
  recording: SegmentRecordingSummary | null;
  candidate?: SegmentRecordingSummary;
}

/**
 * 独立音效、环境声与配乐安排
 */
export interface EpisodeSoundCue {
  autoGenerate?: boolean;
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
  prepareRunId?: string;
  acceptedDirections?: string[];
  schemaVersion: 1;
  intro: string;
  sceneNotes: Record<string, string[]>;
  /** 按场次保存原句分组与声源。开场、正文和演法沿用可编辑的场次和台词。 */
  performance?: Record<
    string,
    {
      chunkIndex: number;
      ending: string;
      voices: { characterId: string; description: string }[];
      beats: { lineIds: string[]; sourceIds: number[] }[];
    }
  >;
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
 * 单集导演台持久化的对话消息（对应 conversation 表 scope = 'director'）
 */
export interface EpisodeDirectorMessage {
  id: string;
  speaker: 'author' | 'assistant';
  body: string;
  createdAtMs: number;
}

/**
 * AI 导演提案中针对单句演播指导的改动项
 */
export interface DirectorLineChange {
  lineId: string;
  linePosition: number;
  speakerName: string;
  previousDirection: string | null;
  direction: string;
  expression?: string | null;
  intent?: string | null;
  gapAfterMs?: number | null;
  overwritesManual: boolean;
}

/**
 * AI 导演对已有声音安排的局部调整，按 cueId 定位。
 */
export interface DirectorSoundChange {
  cueId: string;
  remove?: boolean;
  gainDb?: number;
  offsetMs?: number;
  fadeInMs?: number;
  fadeOutMs?: number;
}

/**
 * AI 导演针对当前剧本版本生成的局部演法调整提案（未采纳绝不落正式稿）
 */
export interface DirectorProposal {
  soundChanges?: (DirectorSoundChange & { label: string })[];
  id: string;
  baseScriptRev: number;
  kind: 'delivery';
  reason: string;
  warning: string | null;
  changes: DirectorLineChange[];
  affectedLineIds: string[];
  rerecordSegmentIds: string[];
  conflicts: string[];
}

/**
 * 与 AI 导演发起讨论或演法调整请求的入参
 */
export interface DirectorDiscussInput {
  operationId: string;
  workId: string;
  episodeId: string;
  baseScriptRev: number;
  request: string;
  /**
   * 选中的稳定台词 ID 列表；空数组表示讨论整集
   */
  selectedLineIds: string[];
  providerId?: string;
  model?: string;
  effort?: ThinkingEffort | null;
}

/**
 * 停止当前正在执行的 AI 导演对话
 */
export interface DirectorStopInput {
  workId: string;
  episodeId: string;
  operationId?: string;
}

/**
 * 主进程实时推送的 AI 导演流式阶段事件
 */
export interface DirectorDiscussProgress {
  operationId: string;
  workId: string;
  episodeId: string;
  phase: 'thinking' | 'streaming' | 'validating';
}

/**
 * AI 导演讨论返回结果（只讨论时 proposal 为 null；停止/失败/过期绝不写库）
 */
export type DirectorDiscussResult =
  | {
      state: 'succeeded';
      authorMessage: EpisodeDirectorMessage;
      assistantMessage: EpisodeDirectorMessage;
      proposal: DirectorProposal | null;
      usage: AgentUsage;
    }
  | {
      state: 'cancelled' | 'failed' | 'stale';
      code: 'CONFIG' | 'AUTH' | 'LIMIT' | 'NETWORK' | 'TIMEOUT' | 'INVALID_OUTPUT' | 'STOP' | 'STALE';
      message: string;
      usage: AgentUsage;
    };

/**
 * 采纳 AI 导演演法提案的入参（强制校对 baseScriptRev 防覆盖之后手改）
 */
export interface DirectorAcceptInput {
  soundChanges?: DirectorSoundChange[];
  workId: string;
  episodeId: string;
  baseScriptRev: number;
  proposalId: string;
  changes: Array<{
    lineId: string;
    direction: string;
    expression?: string | null;
    intent?: string | null;
    gapAfterMs?: number | null;
  }>;
}

/**
 * 采纳演法提案结果（返回新版本详情及可供撤销回退的上一版本号）
 */
export interface DirectorAcceptResult {
  detail: EpisodeStudioDetail;
  previousScriptRev: number;
}

/**
 * 撤销演法或声音安排调整入参（服务端以新版本恢复 targetScriptRev 快照，不回写历史）
 */
export interface DirectorUndoInput {
  workId: string;
  episodeId: string;
  currentScriptRev: number;
  targetScriptRev: number;
}

/**
 * 剧本单次编辑通用返回（附带上一版本号供一键撤销）
 */
export interface EpisodeScriptMutationResult {
  detail: EpisodeStudioDetail;
  previousScriptRev: number;
}

/**
 * 新增或更新一条独立音效/配乐安排
 */
export interface SaveSoundCueInput {
  workId: string;
  episodeId: string;
  baseScriptRev: number;
  /**
   * 编辑已有安排时传入；新增时省略
   */
  cueId?: string;
  kind: 'sfx' | 'bgm';
  libraryItemId: string;
  startLineId: string;
  endLineId?: string | null;
  anchorKind: 'start' | 'middle' | 'end';
  waitBeforeNextLine?: boolean;
  playMode?: 'once' | 'loop';
  gainDb: number;
  fadeInMs: number;
  fadeOutMs: number;
}

/**
 * 移除一条独立音效或配乐安排
 */
export interface RemoveSoundCueInput {
  workId: string;
  episodeId: string;
  baseScriptRev: number;
  cueId: string;
}

/**
 * 在指定台词前手动拆段或取消手动拆段
 */
export interface ToggleSegmentBreakInput {
  fitLimits?: boolean;
  workId: string;
  episodeId: string;
  baseScriptRev: number;
  lineId: string;
}

/**
 * 更新或清空指定连录段的随段场景声音描述
 */
export interface UpdateSegmentSoundInput {
  workId: string;
  episodeId: string;
  baseScriptRev: number;
  segmentId: string;
  sceneSound: string | null;
}

/**
 * 单段试制报价预检入参
 */
export interface PlanSegmentTrialInput {
  workId: string;
  episodeId: string;
  baseScriptRev: number;
  segmentId: string;
  /**
   * 已有兼容试制录音时，是否明确申请重新录制新候选
   */
  forceRerecord?: boolean;
}

/**
 * 单段试制预检中待上传的参考音频披露项
 */
export interface TrialReferenceDisclosure {
  slot: number;
  characterId: string;
  characterName: string;
  voiceId: string;
  voiceName: string;
  source: 'design' | 'clone' | 'builtin' | 'derived';
  durationMs: number;
  bytes: number;
  rightsRef: string;
}

/** 基于主进程本次已核验报价的选角清单，沿用连录段实际切点。 */
export interface RecordingCast {
  estimatedMs: number | null;
  members: {
    characterId: string;
    name: string;
    voiceId: string;
    voiceName: string;
    lines: {
      lineId: string;
      position: number;
      body: string;
      segmentNumber: number;
      firstPosition: number;
      lastPosition: number;
      recorded: boolean;
      change: 'added' | 'reassigned' | 'voice' | 'text' | null;
    }[];
  }[];
}

/**
 * 单段试制报价预检结果（未通过直接给出阻塞清单，绝不发起云端请求）
 */
export type PlanSegmentTrialResult =
  | {
      ok: true;
      cast?: RecordingCast;
      quoteId: string;
      requestId: string;
      reused: boolean;
      reusedRecording: SegmentRecordingSummary | null;
      segmentId: string;
      segmentNumber: number;
      firstPosition: number;
      lastPosition: number;
      lineCount: number;
      sceneSound: string | null;
      engine?: 'ark' | 'qwen';
      priceVersion?: string;
      model: string;
      workspaceId: string;
      expiresAtMs: number;
      estimatedMicros: number | null;
      references: TrialReferenceDisclosure[];
      compiledPreview: string;
    }
  | {
      ok: false;
      firstIssueLineId?: string | null;
      code: 'CONFIG' | 'PRECHECK' | 'RIGHTS' | 'REFERENCE' | 'LIMIT' | 'IN_FLIGHT' | 'STALE';
      message: string;
      issues: string[];
      recovery?: EpisodeRecoveryItem[];
    };

/**
 * 确认执行单段试制入参（必须双项明确授权：计费授权 + 参考上传授权）
 */
export interface ConfirmSegmentTrialInput {
  workId: string;
  episodeId: string;
  quoteId: string;
  approveCost: boolean;
  consentToUpload: boolean;
}

/**
 * 单段试制执行结果
 */
export type ConfirmSegmentTrialResult =
  | {
      state: 'ready';
      detail: EpisodeStudioDetail;
      recording: SegmentRecordingSummary;
      providerRequestId: string | null;
    }
  | {
      state: 'failed' | 'unknown' | 'received' | 'expired';
      code: string;
      message: string;
      providerRequestId: string | null;
    };

/**
 * 取消尚未发送的试制报价
 */
export interface CancelTrialQuoteInput {
  workId: string;
  episodeId: string;
  quoteId: string;
}

/**
 * 读取已落盘单段试制音频的入参
 */
export interface ReadSegmentAudioInput {
  workId: string;
  episodeId: string;
  requestId: string;
}

/**
 * 单集已落盘的历史混音母带摘要（用于底部播放器与版本切换回听，解绑音色后旧版仍可听）
 */
export interface EpisodeMixSummary {
  rev: number;
  scriptRev: number;
  durationMs: number;
  createdAtMs: number;
  isCurrent: boolean;
}

/**
 * 跳过未匹配素材（pending -> skipped）的入参
 */
export interface SkipPendingCuesInput {
  generateCueIds?: string[];
  workId: string;
  episodeId: string;
  baseScriptRev: number;
}

/**
 * 整集配音 / 局部返录 / 更新混音报价预检入参
 */
export interface PlanEpisodeProduceInput {
  workId: string;
  episodeId: string;
  baseScriptRev: number;
}

/**
 * 整集预检中的单段新录或复用摘要
 */
export interface ProduceSegmentPlanItem {
  legacyMultiVoice?: boolean;
  segmentId: string;
  segmentNumber: number;
  firstPosition: number;
  lastPosition: number;
  lineCount: number;
  sceneSound: string | null;
  characterNames: string[];
  reused: boolean;
  reusedDurationMs: number | null;
}

/**
 * 整集配音 / 局部返录 / 更新混音预检结果（零云端请求）
 */
export type PlanEpisodeProduceResult =
  | {
      ok: true;
      cast?: RecordingCast;
      mode: 'record_and_mix' | 'remix_only';
      quoteId: string;
      engine?: 'ark' | 'qwen';
      priceVersion?: string;
      model: string;
      workspaceId: string;
      expiresAtMs: number;
      estimatedMicros: number | null;
      recordSegments: ProduceSegmentPlanItem[];
      reuseSegments: ProduceSegmentPlanItem[];
      newLineCount: number;
      reusedLineCount: number;
      references: TrialReferenceDisclosure[];
      pendingCueLabels: string[];
    }
  | {
      ok: false;
      code: 'CONFIG' | 'PRECHECK' | 'RIGHTS' | 'REFERENCE' | 'LIMIT' | 'IN_FLIGHT' | 'STALE';
      message: string;
      firstIssueLineId: string | null;
      issues: string[];
      recovery?: EpisodeRecoveryItem[];
    };

/**
 * 确认执行整集配音或仅更新混音入参
 */
export interface ConfirmEpisodeProduceInput {
  workId: string;
  episodeId: string;
  baseScriptRev: number;
  mode: 'record_and_mix' | 'remix_only';
  quoteId?: string;
  approveCost?: boolean;
  consentToUpload?: boolean;
}

/**
 * 主进程实时推送的整集配音与本地混音进度
 */
export interface EpisodeProduceProgress {
  workId: string;
  episodeId: string;
  mode: 'record_and_mix' | 'remix_only';
  step: 'check' | 'record' | 'mix' | 'done';
  stepIndex: number;
  doneSegments: number;
  totalSegments: number;
  doneLines: number;
  totalLines: number;
  message?: string;
}

/**
 * 整集配音 / 局部返录 / 更新混音执行结果（支持部分成功保留已录段）
 */
export type ConfirmEpisodeProduceResult =
  | {
      state: 'ready';
      detail: EpisodeStudioDetail;
      mix: EpisodeMixSummary;
      recordedCount: number;
      reusedCount: number;
    }
  | {
      state: 'partial' | 'failed' | 'unknown' | 'expired';
      code: string;
      message: string;
      completedSegments: number;
      totalSegments: number;
      providerRequestId: string | null;
      detail: EpisodeStudioDetail | null;
    };

/**
 * 取消尚未提交的整集配音报价
 */
export interface CancelProduceQuoteInput {
  workId: string;
  episodeId: string;
  quoteId: string;
}

/**
 * 读取指定混音版本母带音频的入参
 */
export interface ReadMixAudioInput {
  workId: string;
  episodeId: string;
  mixRev: number;
}

/**
 * 外部成片交付清单中的单个已落盘文件
 */
export interface ExportedFileItem {
  type: 'audio' | 'stem_speech' | 'stem_sfx' | 'stem_bgm' | 'lrc';
  /** 相对于导出目标目录的路径 */
  path: string;
  /** 完整绝对路径（便于前端定位文件） */
  fullPath: string;
  bytes: number;
  sha256: string;
}

/**
 * 历史导出记录摘要
 */
export interface EpisodeExportSummary {
  id: string;
  mixRev: number;
  format: EpisodeExportFormat;
  loudnessTarget: EpisodeLoudnessLufs;
  withLrc: boolean;
  subtitlePath: string | null;
  files: ExportedFileItem[];
  createdAtMs: number;
}

/**
 * 执行本地成片导出的入参（零语音请求，纯本地交付）
 */
export interface ExportMixInput {
  operationId?: string;
  workId: string;
  episodeId: string;
  mixRev: number;
  format: EpisodeExportFormat;
  loudnessLufs: EpisodeLoudnessLufs;
  withLrc: boolean;
  destinationDir: string;
  baseName?: string;
}

/**
 * 本地成片导出结果
 */
export interface ExportMixResult {
  exportRecord: EpisodeExportSummary;
  destinationDir: string;
  primaryFilePath: string;
  measuredLufs: number | null;
  appliedGainDb: number;
  detail: EpisodeStudioDetail;
}

/**
 * 恢复历史版本、续传录音或确认已核账。
 */
export type EpisodeRecoveryInput = { workId: string; episodeId: string } & (
  | { action: 'adopt' | 'discard'; requestId: string; baseScriptRev: number }
  | { action: 'restore'; mixRev: number; baseScriptRev: number; baseMixRev: number }
  | { action: 'download' | 'acknowledge'; requestId: string }
);

/** 仅暴露处理单笔录音所需的定位信息，不传回下载地址或密文。 */
export interface EpisodeRecoveryItem {
  requestId: string;
  providerId: string | null;
  state: 'received' | 'unknown';
  segment: string;
  scriptRev: number;
  segmentNumber: number;
  firstPosition: number;
  lastPosition: number;
  startedAtMs: number | null;
  failureDetail: string | null;
  approvedAtMs: number | null;
  downloadable: boolean;
  reason: string | null;
}

export interface SpeakerReviewLine {
  lineId: string;
  level: 'clear' | 'check' | 'conflict' | 'unassigned';
  reason: string;
  suggestedId?: string;
  /** 人工保留了有疑点的判断，仍须确认本次范围。 */
  kept?: boolean;
  confirmed: boolean;
  changed?: boolean;
}

export interface SpeakerReview {
  confirmed: boolean;
  flaggedCount: number;
  lines: SpeakerReviewLine[];
}

export type ReviewSpeakersInput = { workId: string; episodeId: string; baseScriptRev: number } & (
  | { action: 'confirm'; segmentId?: string }
  | { action: 'keep'; lineId: string }
  | { action: 'split'; lineId: string; offset: number; firstCharacterId: string; secondCharacterId: string }
);

/** 单集导演台完整持久化视图模型。 */
export interface EpisodeStudioDetail {
  speakerReview?: SpeakerReview;
  /** 整本分集时，台词出处使用整本原稿的 UTF-16 偏移。 */
  manuscriptStart?: number;
  recovery?: EpisodeRecoveryItem[];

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
  directorMessages: EpisodeDirectorMessage[];
  mixes: EpisodeMixSummary[];
  exports: EpisodeExportSummary[];
  canRemixOnly: boolean;
  pendingPrepareRun: EpisodePrepareRunSummary | null;
  activeProductionJob?: ProductionJobSnapshot | null;
}

/**
 * 统一后台制作流水线的制作范围
 */
export type ProductionJobScope = 'trial' | 'episode';

/**
 * 统一后台制作流水线的执行模式
 */
export type ProductionJobMode = 'record_and_mix' | 'remix_only' | 'trial_record' | 'trial_reuse';

/**
 * 统一后台制作流水线的持久化状态机
 */
export type ProductionJobState =
  | 'planned'
  | 'running_sfx'
  | 'verifying_scope'
  | 'running_speech'
  | 'mixing'
  | 'succeeded'
  | 'paused'
  | 'stopped'
  | 'scope_changed'
  | 'failed'
  | 'cancelled';

/**
 * 统一后台制作流水线中的单条去重音效条目
 */
export interface ProductionJobEffectItem {
  ordinal: number;
  promptKey: string;
  cueIds: string[];
  label: string;
  prompt: string;
  seconds: number;
  generationJobId: string | null;
  retryJobId: string | null;
  libraryItemId: string | null;
  state: 'planned' | 'sending' | 'received' | 'ready' | 'attached' | 'failed' | 'unknown' | 'cancelled';
  errorMessage: string | null;
}

/**
 * 制作预检阶段的音效汇总统计（主进程统一去重与回执核对）
 */
export interface ProductionJobEffectsSummary {
  cueCount: number;
  uniqueCount: number;
  newRequestCount: number;
  retryRequestCount: number;
  reuseOrRecoverCount: number;
  items: ProductionJobEffectItem[];
}

/**
 * 规划统一后台制作任务入参（支持单段试制与整集制作/返录/纯混音）
 */
export interface PlanProductionJobInput {
  workId: string;
  episodeId: string;
  baseScriptRev: number;
  scope: ProductionJobScope;
  segmentId?: string;
  forceRerecord?: boolean;
}

/**
 * 规划统一后台制作任务结果（零云端计费请求）
 */
export type PlanProductionJobResult =
  | {
      ok: true;
      cast?: RecordingCast;
      engine: 'ark' | 'qwen';
      priceVersion: string;
      jobId: string;
      scope: ProductionJobScope;
      mode: ProductionJobMode;
      workId: string;
      episodeId: string;
      baseScriptRev: number;
      model: string;
      workspaceId: string;
      expiresAtMs: number;
      estimatedMicros: number | null;
      effects: ProductionJobEffectsSummary;
      trial?: {
        segmentId: string;
        segmentNumber: number;
        firstPosition: number;
        lastPosition: number;
        lineCount: number;
        sceneSound: string | null;
        reused: boolean;
        reusedRecording: SegmentRecordingSummary | null;
        compiledPreview: string;
        references: TrialReferenceDisclosure[];
      };
      episode?: {
        mode: 'record_and_mix' | 'remix_only';
        recordSegments: ProduceSegmentPlanItem[];
        reuseSegments: ProduceSegmentPlanItem[];
        newLineCount: number;
        reusedLineCount: number;
        references: TrialReferenceDisclosure[];
        pendingCueLabels: string[];
      };
    }
  | {
      ok: false;
      code: 'CONFIG' | 'PRECHECK' | 'RIGHTS' | 'REFERENCE' | 'LIMIT' | 'IN_FLIGHT' | 'STALE';
      message: string;
      firstIssueLineId: string | null;
      issues: string[];
      activeJobId?: string | null;
      recovery?: EpisodeRecoveryItem[];
    };

/**
 * 统一后台制作任务的可查询与可重连状态快照（seq 单调递增）
 */
export interface ProductionJobSnapshot {
  startedAtMs?: number;
  recording?: {
    segmentNumber: number;
    firstPosition: number;
    lastPosition: number;
    characters: string[];
    excerpt: string;
    startedAtMs: number;
    stage: 'submitting' | 'waiting' | 'downloading' | 'saving';
    downloadedBytes?: number;
  };
  jobId: string;
  workId: string;
  episodeId: string;
  scope: ProductionJobScope;
  segmentId: string | null;
  mode: ProductionJobMode;
  state: ProductionJobState;
  stopping: boolean;
  seq: number;
  baseScriptRev: number;
  currentScriptRev: number;
  stepIndex: number;
  doneEffects: number;
  totalEffects: number;
  doneSegments: number;
  totalSegments: number;
  doneLines: number;
  totalLines: number;
  reusedLines: number;
  activeTaskId: string | null;
  message: string;
  reasonCode: string | null;
  errorMessage: string | null;
  failedCueId: string | null;
  mixRev: number | null;
  recordedCount: number;
  reusedCount: number;
  effects: ProductionJobEffectItem[];
  createdAtMs: number;
  updatedAtMs: number;
  finishedAtMs: number | null;
}

/**
 * 主进程主动广播的统一后台制作任务事件
 */
export interface ProductionJobEvent {
  type: 'started' | 'progress' | 'stopping' | 'settled';
  seq: number;
  snapshot: ProductionJobSnapshot;
  detail?: EpisodeStudioDetail | null;
}

/**
 * 确认启动统一后台制作任务入参
 */
export interface ConfirmProductionJobInput {
  workId: string;
  episodeId: string;
  jobId: string;
  approveCost: boolean;
  consentToUpload: boolean;
}

/**
 * 确认启动统一后台制作任务回执（立即返回活跃任务快照，后台异步执行）
 */
export type ConfirmProductionJobResult =
  | {
      ok: true;
      snapshot: ProductionJobSnapshot;
    }
  | {
      ok: false;
      code: string;
      message: string;
      snapshot?: ProductionJobSnapshot | null;
    };

/**
 * 取消尚未启动的统一后台制作报价
 */
export interface CancelProductionJobInput {
  workId: string;
  episodeId: string;
  jobId: string;
}

/**
 * 主动停止执行中的统一后台制作任务（停止后续未提交计费请求，保留已提交回执与已完成资产）
 */
export interface StopProductionJobInput {
  workId: string;
  episodeId: string;
  jobId: string;
}

/**
 * 恢复中断或失败的统一后台制作任务入参
 */
export interface ResumeProductionJobInput {
  workId: string;
  episodeId: string;
  jobId?: string;
}

/**
 * 恢复中断或失败制作任务的结果：优先免费续传已返回回执，涉及新增计费或范围变化时要求重新确认
 */
export type ResumeProductionJobResult =
  | {
      action: 'recovered_free';
      recoveredCount: number;
      snapshot: ProductionJobSnapshot | null;
      detail: EpisodeStudioDetail;
      message: string;
    }
  | {
      action: 'replan_required';
      plan: PlanProductionJobResult;
      detail: EpisodeStudioDetail;
      message: string;
    }
  | {
      action: 'already_running';
      snapshot: ProductionJobSnapshot;
      detail: EpisodeStudioDetail;
    };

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
  includeAssigned?: boolean;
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
export interface DirectorReportInput {
  /**
   * 本段旁白对照所用的转折句，按本集台词序号从 1 开始计数，仅生成文本。
   */
  narrationTurn?: number;
  /** 从 1 开始的连录段闭区间，按所选版本定位。 */
  range?: [number, number];
  workId: string;
  episodeId: string;
  segmentId?: string;
  mixRev?: number;
}

export interface EpisodesAPI {
  readDirectorReport: (input: DirectorReportInput) => Promise<string>;
  recover: (input: EpisodeRecoveryInput) => Promise<EpisodeStudioDetail>;
  createSingle: (input: CreateSingleEpisodeInput) => Promise<CreateSingleEpisodeResult>;
  get: (workId: string, episodeId: string) => Promise<EpisodeStudioDetail | null>;
  extractCast: (input: ExtractCastInput) => Promise<ExtractCastResult>;
  prepare: (input: PrepareEpisodeInput) => Promise<PrepareEpisodeResult>;
  stopPrepare: (input: StopPrepareInput) => Promise<boolean>;
  onPrepareProgress: (listener: (progress: EpisodePrepareProgress) => void) => () => void;
  updateLine: (input: UpdateEpisodeLineInput) => Promise<EpisodeStudioDetail>;
  batchAssignSpeaker: (input: BatchAssignSpeakerInput) => Promise<EpisodeStudioDetail>;
  reviewSpeakers: (input: ReviewSpeakersInput) => Promise<EpisodeStudioDetail>;
  precheckGenerate: (workId: string, episodeId: string) => Promise<PrecheckGenerateResult>;
  directorDiscuss: (input: DirectorDiscussInput) => Promise<DirectorDiscussResult>;
  directorStop: (input: DirectorStopInput) => Promise<boolean>;
  onDirectorProgress: (listener: (progress: DirectorDiscussProgress) => void) => () => void;
  directorAccept: (input: DirectorAcceptInput) => Promise<DirectorAcceptResult>;
  directorUndo: (input: DirectorUndoInput) => Promise<EpisodeStudioDetail>;

  toggleSegmentBreak: (input: ToggleSegmentBreakInput) => Promise<EpisodeScriptMutationResult>;
  updateSegmentSound: (input: UpdateSegmentSoundInput) => Promise<EpisodeScriptMutationResult>;
  planSegmentTrial: (input: PlanSegmentTrialInput) => Promise<PlanSegmentTrialResult>;
  confirmSegmentTrial: (input: ConfirmSegmentTrialInput) => Promise<ConfirmSegmentTrialResult>;
  cancelTrialQuote: (input: CancelTrialQuoteInput) => Promise<boolean>;
  readSegmentAudio: (input: ReadSegmentAudioInput) => Promise<Uint8Array>;
  skipPendingCues: (input: SkipPendingCuesInput) => Promise<EpisodeScriptMutationResult>;
  planEpisodeProduce: (input: PlanEpisodeProduceInput) => Promise<PlanEpisodeProduceResult>;
  confirmEpisodeProduce: (input: ConfirmEpisodeProduceInput) => Promise<ConfirmEpisodeProduceResult>;
  cancelProduceQuote: (input: CancelProduceQuoteInput) => Promise<boolean>;
  onProduceProgress: (listener: (progress: EpisodeProduceProgress) => void) => () => void;
  planProductionJob: (input: PlanProductionJobInput) => Promise<PlanProductionJobResult>;
  confirmProductionJob: (input: ConfirmProductionJobInput) => Promise<ConfirmProductionJobResult>;
  cancelProductionJob: (input: CancelProductionJobInput) => Promise<boolean>;
  stopProductionJob: (input: StopProductionJobInput) => Promise<boolean>;
  getProductionJob: (jobId: string) => Promise<ProductionJobSnapshot | null>;
  getActiveProductionJob: (workId: string, episodeId: string) => Promise<ProductionJobSnapshot | null>;
  resumeProductionJob: (input: ResumeProductionJobInput) => Promise<ResumeProductionJobResult>;
  onProductionJobEvent: (listener: (event: ProductionJobEvent) => void) => () => void;
  readMixAudio: (input: ReadMixAudioInput) => Promise<Uint8Array>;
  cancelExport: (operationId: string) => Promise<boolean>;
  exportMix: (input: ExportMixInput) => Promise<ExportMixResult>;
}
