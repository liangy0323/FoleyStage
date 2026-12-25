import type {
  BatchAssignSpeakerInput,
  CancelProduceQuoteInput,
  CancelTrialQuoteInput,
  ConfirmEpisodeProduceInput,
  ConfirmEpisodeProduceResult,
  ConfirmSegmentTrialInput,
  ConfirmSegmentTrialResult,
  CreateSingleEpisodeInput,
  CreateSingleEpisodeResult,
  DirectorAcceptInput,
  DirectorAcceptResult,
  DirectorDiscussInput,
  DirectorDiscussProgress,
  DirectorDiscussResult,
  DirectorStopInput,
  DirectorUndoInput,
  EpisodeLine, EpisodeSegment,
  EpisodePrepareProgress,
  EpisodeProduceProgress,
  EpisodeScriptMutationResult,
  EpisodeStudioDetail,
  ExportMixInput,
  ExportMixResult,
  ExtractCastInput,
  ExtractCastResult,
  PlanEpisodeProduceInput,
  PlanEpisodeProduceResult,
  PlanSegmentTrialInput,
  PlanSegmentTrialResult,
  PrecheckGenerateResult,
  PrepareEpisodeInput,
  PrepareEpisodeResult,
  ReadMixAudioInput,
  ReadSegmentAudioInput,
  RemoveSoundCueInput,
  SaveSoundCueInput,
  SkipPendingCuesInput,
  StopPrepareInput,
  ToggleSegmentBreakInput,
  UpdateEpisodeLineInput,
  UpdateSegmentSoundInput,
  WorkDefaultMode,
} from '@foleystage/shared';
import type { SpeechTransport } from './speech';

/**
 * 单集原稿按段落/行切分后的连续分块区间
 */
export interface ManuscriptChunk {
  /** 分块稳定键 */
  key: string;
  /** 从 0 开始的分块序号 */
  index: number;
  /** UTF-16 起始偏移 */
  startOffset: number;
  /** UTF-16 结束偏移（左闭右开） */
  endOffset: number;
  /** 本分块原文内容 */
  text: string;
}

/**
 * 模型单集首集选角结构化输出
 */
export interface CastOutput {
  openingOutline?: string | null;
  /** 建议的本剧旁白风格 */
  narratorStyle: string;
  narratorVoice?: {prompt:string;preview:string;gender:'male'|'female'|'neutral'|null;ageBand:'youth'|'young'|'middle'|'elder'|null};
  /** 识别出的候选角色清单 */
  candidates: Array<{
    name: string;
    roleType: 'lead' | 'supporting' | 'unspecified';
    storyProfile: string;
    prompt?:string;
    preview?:string;
    aliases: string[];
    gender: 'male' | 'female' | 'neutral' | null;
    ageBand: 'youth' | 'young' | 'middle' | 'elder' | null;
    evidence: string;
  }>;
}

/**
 * 模型单集单分块准备结构化输出
 */
export interface PrepareChunkOutput {
  /** 首集空白故事档案开篇建议 */
  openingOutline: string | null;
  /** 导演总体构思说明 */
  directorIntro: string;
  /** 场次列表 */
  scenes: Array<{
    id: string;
    listener: string | null;
    context: string | null;
    turningPoint: string | null;
    direction: string;
    notes: string[];
  }>;
  /** 逐句台词与演播指导 */
  lines: Array<{
    id: string;
    sceneId: string;
    speakerType: 'narrator' | 'character';
    characterId: string | null;
    speakerName: string | null;
    publicName: string | null;
    ambiguous: boolean;
    unresolvedName: string | null;
    attributionEvidence: string | null;
    body: string;
    sourceRelation: 'quote' | 'adapt' | 'inferred' | 'added';
    sourceQuote: string | null;
    expression: string | null;
    intent: string | null;
    direction: string | null;
    listeners: string[];
    trigger: {
      kind: 'line' | 'cue' | 'event';
      targetLineId: string | null;
      targetCueId: string | null;
      context: string | null;
    } | null;
    gapAfterMs: number | null;
  }>;
  /** 建议连录段 */
  segments: Array<{
    id: string;
    lineIds: string[];
    reason: string;
    carryIn: string | null;
    sceneSound: string | null;
  }>;
  /** 声音与配乐安排 */
  soundCues: Array<{
    id: string;
    kind: 'sfx' | 'ambience' | 'bgm';
    label: string;
    libraryItemId: string | null;
    startLineId: string;
    endLineId: string | null;
    anchorKind: 'start' | 'middle' | 'end';
    anchorRatio: number | null;
    offsetMs: number;
    waitBeforeLineId: string | null;
    playMode: 'once' | 'loop';
    gainDb: number;
    fadeInMs: number;
    fadeOutMs: number;
  }>;
}

/**
 * 单句台词锚定到本集原稿后的 UTF-16 范围
 */
export interface AnchoredLineRange {
  /** 台词与原稿的对应关系 */
  relation: 'quote' | 'adapt' | 'inferred' | 'added';
  /** 原稿起始偏移，推导/新增句为 null */
  startOffset: number | null;
  /** 原稿结束偏移，推导/新增句为 null */
  endOffset: number | null;
}

/**
 * 规整后的连续无间隙连录段
 */
export interface NormalizedSegment {
  /** 段稳定标识 */
  id: string;
  /** 段首句 ID */
  firstLineId: string;
  /** 段尾句 ID */
  lastLineId: string;
  /** 连录理由 */
  reason: string;
  /** 承接前情状态 */
  carryIn: string | null;
  /** 随段场景声说明 */
  sceneSound: string | null;
  /** 段前是否锁定切点 */
  lockedBefore: boolean;
  /** 预估时长（毫秒） */
  estimatedMs: number;
}

/**
 * 主进程调度独立 Agent Worker 进程所需的最小接口契约
 */
export interface WorkerLike {
  postMessage: (message: unknown) => void;
  on: (event: 'message', listener: (data: unknown) => void) => unknown;
  once(event: 'exit', listener: () => void): unknown;
  once(event: 'error', listener: () => void): unknown;
  kill: () => boolean | void;
}

/**
 * 创建单集服务时的依赖与调参选项
 */
export interface EpisodesServiceOptions {
  /** 启动独立执行进程或测试替身 */
  launchWorker: () => WorkerLike;
  /** 可选分块字符上限（默认 1200，测试可缩小以验证多块断点） */
  maxChunkChars?: number;
  /** 可选封面图片解码校验 */
  verifyImage?: (bytes: Buffer) => void;
  /** 可选千问语音传输替身（默认直连正式 qwenTransport） */
  codec?: import('@/types').SecretCodec;
  speechTransport?: SpeechTransport;
  /** 可选试制报价有效期毫秒数（默认 10 分钟，单测可设极短验证过期拦截） */
  quoteTtlMs?: number;
}

/**
 * 单块准备验收后写入 episode_drafts 的检查点载荷
 */
export interface ChunkCheckpointData {
  chunkKey: string;
  chunkIndex: number;
  parsed: PrepareChunkOutput;
  anchors: AnchoredLineRange[];
}

/**
 * 单集准备中途保存在 episode_drafts.pending_json 中的可恢复载荷
 */
export interface DraftPendingPayload {
  schemaVersion: 1;
  runId: string;
  sourceRev: number;
  mode: WorkDefaultMode;
  totalChunks: number;
  ranges?: [number, number][];
  removed?: string[];
  chunks: Record<string, ChunkCheckpointData>;
}

/**
 * 模型 AI 导演讨论与局部演法提案的结构化输出
 */
export interface DirectorOutput {
  mode: 'discuss' | 'propose';
  reply: string;
  proposal: {
    soundChanges?: import('@foleystage/shared').DirectorSoundChange[];
    reason: string;
    warning: string | null;
    changes: Array<{
      lineId: string;
      direction: string;
      expression: string | null;
      intent: string | null;
      gapAfterMs: number | null;
    }>;
  } | null;
}

/**
 * 统一解码到 48 kHz 立体声浮点 PCM 的音频缓冲
 */
export interface DecodedStereoPcm {
  sampleRate: number;
  channels: 2;
  frames: number;
  durationMs: number;
  samples: Float32Array;
}

/**
 * MixPlan v1 中引用的本地音频资产时长清单
 */
export interface MixPlanAssetInput {
  id: string;
  durationMs: number;
}

/**
 * MixPlan v1 中按序排程的单段人声条目
 */
export interface MixPlanSpeechEntry {
  segmentId: string;
  requestId: string;
  assetId: string;
  startMs: number;
  endMs: number;
  gainDb: number;
  lineIds: string[];
}

/**
 * MixPlan v1 中的段内相对句级时间标记
 */
export interface MixPlanMarkEntry {
  requestId: string;
  lineId: string;
  startMs: number;
  endMs: number;
  quality: 'estimated' | 'aligned' | 'verified';
}

/**
 * MixPlan v1 中已解析绝对起止时间的独立音效/环境声/配乐条目
 */
export interface MixPlanCueEntry {
  cueId: string;
  kind: 'sfx' | 'ambience' | 'bgm';
  assetId: string;
  anchor: { lineId: string; edge: 'start' | 'middle' | 'end'; offsetMs: number };
  until?: { lineId: string; edge: 'end'; offsetMs: number };
  waitBeforeLine?: string;
  startMs: number;
  endMs: number;
  trimInMs: number;
  trimOutMs: number;
  playMode: 'once' | 'loop';
  gainDb: number;
  fadeInMs: number;
  fadeOutMs: number;
}

/**
 * 落入 mixes.render_plan_json 的确定性 MixPlan v1 文档
 */
export interface MixPlanDocument {
  schemaVersion: 1;
  workId: string;
  episodeId: string;
  scriptRev: number;
  mixRev: number;
  rendererVersion: string;
  sampleRateHz: number;
  channels: number;
  durationMs: number;
  assets: MixPlanAssetInput[];
  speech: MixPlanSpeechEntry[];
  marks: MixPlanMarkEntry[];
  cues: MixPlanCueEntry[];
  skippedCueIds: string[];
}

/**
 * 主进程单集单段试制、整集配音与本地混音子服务接口
 */
export interface EpisodeProductionService {
  stopByWork: (workId: string) => void;
  dispose: () => void;
  planSegmentTrial: (rawInput: PlanSegmentTrialInput) => Promise<PlanSegmentTrialResult>;
  cancelTrialQuote: (rawInput: CancelTrialQuoteInput) => boolean;
  confirmSegmentTrial: (rawInput: ConfirmSegmentTrialInput) => Promise<ConfirmSegmentTrialResult>;
  readSegmentAudio: (rawInput: ReadSegmentAudioInput) => Promise<Uint8Array>;
  planEpisodeProduce: (rawInput: PlanEpisodeProduceInput) => Promise<PlanEpisodeProduceResult>;
  confirmEpisodeProduce: (
    rawInput: ConfirmEpisodeProduceInput,
    onProgress: (event: EpisodeProduceProgress) => void
  ) => Promise<ConfirmEpisodeProduceResult>;
  cancelProduceQuote: (rawInput: CancelProduceQuoteInput) => boolean;
  recover: (input: import('@foleystage/shared').EpisodeRecoveryInput) => Promise<EpisodeStudioDetail>;
  readMixAudio: (rawInput: ReadMixAudioInput) => Promise<Uint8Array>;
}

/**
 * 主进程单集创建、选角、五步准备、导演台改句、试制与整集配音服务接口
 */
export interface EpisodesMainService {
  stopByWork: (workId: string) => void;
  dispose: () => void;
  stopPrepare: (rawInput: StopPrepareInput) => boolean;
  createSingle: (rawInput: CreateSingleEpisodeInput) => Promise<CreateSingleEpisodeResult>;
  get: (workId: string, episodeId: string) => Promise<EpisodeStudioDetail | null>;
  extractCast: (rawInput: ExtractCastInput) => Promise<ExtractCastResult>;
  prepare: (
    rawInput: PrepareEpisodeInput,
    onProgress: (event: EpisodePrepareProgress) => void
  ) => Promise<PrepareEpisodeResult>;
  updateLine: (rawInput: UpdateEpisodeLineInput) => Promise<EpisodeStudioDetail>;
  batchAssignSpeaker: (rawInput: BatchAssignSpeakerInput) => Promise<EpisodeStudioDetail>;
  precheckGenerate: (workId: string, episodeId: string) => Promise<PrecheckGenerateResult>;
  directorDiscuss: (
    rawInput: DirectorDiscussInput,
    onProgress: (event: DirectorDiscussProgress) => void
  ) => Promise<DirectorDiscussResult>;
  directorStop: (rawInput: DirectorStopInput) => boolean;
  directorAccept: (rawInput: DirectorAcceptInput) => Promise<DirectorAcceptResult>;
  directorUndo: (rawInput: DirectorUndoInput) => Promise<EpisodeStudioDetail>;
  saveSoundCue: (rawInput: SaveSoundCueInput) => Promise<EpisodeScriptMutationResult>;
  removeSoundCue: (rawInput: RemoveSoundCueInput) => Promise<EpisodeScriptMutationResult>;
  toggleSegmentBreak: (rawInput: ToggleSegmentBreakInput) => Promise<EpisodeScriptMutationResult>;
  updateSegmentSound: (rawInput: UpdateSegmentSoundInput) => Promise<EpisodeScriptMutationResult>;
  skipPendingCues: (rawInput: SkipPendingCuesInput) => Promise<EpisodeScriptMutationResult>;
  planSegmentTrial: (rawInput: PlanSegmentTrialInput) => Promise<PlanSegmentTrialResult>;
  confirmSegmentTrial: (rawInput: ConfirmSegmentTrialInput) => Promise<ConfirmSegmentTrialResult>;
  cancelTrialQuote: (rawInput: CancelTrialQuoteInput) => boolean;
  readSegmentAudio: (rawInput: ReadSegmentAudioInput) => Promise<Uint8Array>;
  planEpisodeProduce: (rawInput: PlanEpisodeProduceInput) => Promise<PlanEpisodeProduceResult>;
  confirmEpisodeProduce: (
    rawInput: ConfirmEpisodeProduceInput,
    onProgress: (event: EpisodeProduceProgress) => void
  ) => Promise<ConfirmEpisodeProduceResult>;
  cancelProduceQuote: (rawInput: CancelProduceQuoteInput) => boolean;
  recover: (input: import('@foleystage/shared').EpisodeRecoveryInput) => Promise<EpisodeStudioDetail>;
  readMixAudio: (rawInput: ReadMixAudioInput) => Promise<Uint8Array>;
  exportMix: (rawInput: ExportMixInput) => Promise<ExportMixResult>;
}

export type ProductionLine = Pick<EpisodeLine, 'id'|'position'|'body'|'gapAfterMs'|'characterId'|'triggers'>;
export type ProductionBoundary = Pick<EpisodeSegment, 'id'|'firstLineId'|'lastLineId'|'carryIn'|'sceneSound'|'reason'|'lockedBefore'|'estimatedMs'>;
