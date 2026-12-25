import type { ComputedRef, Ref } from 'vue';
import type {
  BatchAssignSpeakerInput,
  CancelProduceQuoteInput,
  CancelProductionJobInput,
  CancelTrialQuoteInput,
  ConfirmEpisodeProduceInput,
  ConfirmEpisodeProduceResult,
  ConfirmProductionJobInput,
  ConfirmProductionJobResult,
  ConfirmSegmentTrialInput,
  ConfirmSegmentTrialResult,
  CreateSingleEpisodeInput,
  CreateSingleEpisodeResult,
  DirectorAcceptInput,
  DirectorAcceptResult,
  DirectorDiscussInput,
  DirectorDiscussProgress,
  DirectorDiscussResult,
  DirectorLineChange,
  DirectorProposal,
  DirectorStopInput,
  DirectorUndoInput,
  DraftCastCharacter,
  EpisodeDirectorContext,
  EpisodeDirectorMessage,
  EpisodeExportFormat,
  EpisodeExportSummary,
  EpisodeIssueItem,
  EpisodeIssueKind,
  EpisodeLine,
  EpisodeLineSource,
  EpisodeLineTrigger,
  EpisodeLoudnessLufs,
  EpisodeMixSummary,
  EpisodePrepareProgress,
  EpisodePrepareRunSummary,
  EpisodeProduceProgress,
  EpisodesAPI,
  EpisodeScene,
  EpisodeScriptMutationResult,
  EpisodeSegment,
  EpisodeSoundCue,
  EpisodeStatus,
  EpisodeStudioDetail,
  ExportedFileItem,
  ExportMixInput,
  ExportMixResult,
  ExtractCastCandidate,
  ExtractCastInput,
  ExtractCastResult,
  PlanEpisodeProduceInput,
  PlanEpisodeProduceResult,
  PlanProductionJobInput,
  PlanProductionJobResult,
  PlanSegmentTrialInput,
  PlanSegmentTrialResult,
  PrecheckGenerateResult,
  PrepareEpisodeInput,
  PrepareEpisodeResult,
  PreparePhase,
  ProduceSegmentPlanItem,
  ProductionJobEffectItem,
  ProductionJobEffectsSummary,
  ProductionJobEvent,
  ProductionJobMode,
  ProductionJobScope,
  ProductionJobSnapshot,
  ProductionJobState,
  ReadMixAudioInput,
  ReadSegmentAudioInput,
  RemoveSoundCueInput,
  ResumeProductionJobInput,
  ResumeProductionJobResult,
  SaveSoundCueInput,
  SegmentRecordingSummary,
  SkipPendingCuesInput,
  StopPrepareInput,
  StopProductionJobInput,
  ToggleSegmentBreakInput,
  TrialReferenceDisclosure,
  UpdateEpisodeLineInput,
  UpdateSegmentSoundInput,
  WorkCharacterSummary,
} from '@foleystage/shared';

import type { AiPromptSendOptions } from './settings';
import type { AudioPlayerController } from './ui-composables';
import type { VoiceActorOption } from './voice';

export type {
  BatchAssignSpeakerInput,
  CancelProduceQuoteInput,
  CancelProductionJobInput,
  CancelTrialQuoteInput,
  ConfirmEpisodeProduceInput,
  ConfirmEpisodeProduceResult,
  ConfirmProductionJobInput,
  ConfirmProductionJobResult,
  ConfirmSegmentTrialInput,
  ConfirmSegmentTrialResult,
  CreateSingleEpisodeInput,
  CreateSingleEpisodeResult,
  DirectorAcceptInput,
  DirectorAcceptResult,
  DirectorDiscussInput,
  DirectorDiscussProgress,
  DirectorDiscussResult,
  DirectorLineChange,
  DirectorProposal,
  DirectorStopInput,
  DirectorUndoInput,
  DraftCastCharacter,
  EpisodeDirectorContext,
  EpisodeDirectorMessage,
  EpisodeExportFormat,
  EpisodeExportSummary,
  EpisodeIssueItem,
  EpisodeIssueKind,
  EpisodeLine,
  EpisodeLineSource,
  EpisodeLineTrigger,
  EpisodeLoudnessLufs,
  EpisodeMixSummary,
  EpisodePrepareProgress,
  EpisodePrepareRunSummary,
  EpisodeProduceProgress,
  EpisodesAPI,
  EpisodeScene,
  EpisodeScriptMutationResult,
  EpisodeSegment,
  EpisodeSoundCue,
  EpisodeStatus,
  EpisodeStudioDetail,
  ExportedFileItem,
  ExportMixInput,
  ExportMixResult,
  ExtractCastCandidate,
  ExtractCastInput,
  ExtractCastResult,
  PlanEpisodeProduceInput,
  PlanEpisodeProduceResult,
  PlanProductionJobInput,
  PlanProductionJobResult,
  PlanSegmentTrialInput,
  PlanSegmentTrialResult,
  PrecheckGenerateResult,
  PrepareEpisodeInput,
  PrepareEpisodeResult,
  PreparePhase,
  ProduceSegmentPlanItem,
  ProductionJobEffectItem,
  ProductionJobEffectsSummary,
  ProductionJobEvent,
  ProductionJobMode,
  ProductionJobScope,
  ProductionJobSnapshot,
  ProductionJobState,
  ReadMixAudioInput,
  ReadSegmentAudioInput,
  RemoveSoundCueInput,
  ResumeProductionJobInput,
  ResumeProductionJobResult,
  SaveSoundCueInput,
  SegmentRecordingSummary,
  SkipPendingCuesInput,
  StopPrepareInput,
  StopProductionJobInput,
  ToggleSegmentBreakInput,
  TrialReferenceDisclosure,
  UpdateEpisodeLineInput,
  UpdateSegmentSoundInput,
};

/**
 * 渲染端单集制作服务契约（默认直连主进程 window.electronAPI.episodes）
 */
export type EpisodesService = EpisodesAPI;

/**
 * 首集选角复核页中的单个角色候选项
 */
export interface RoleReviewCandidate {
  role: WorkCharacterSummary;
  evidence: string;
  selected: boolean;
}

/**
 * 导演台 5 步准备进度视图状态
 */
export interface StudioPrepareViewState {
  draft?: { speaker: string; excerpt: string; count: number };
  updatedAt?: number;
  operationId: string;
  attempt: number;
  stepIndex: number;
  status: 'running' | 'paused' | 'succeeded' | 'failed' | 'cancelled';
  completedChunks: number;
  totalChunks: number | null;
  reason: string | null;
  message: string;
}

/**
 * 导演台顶部按类别聚合的问题跳转项
 */
export interface StudioIssueGroup {
  kind: EpisodeIssueKind;
  label: string;
  count: number;
  unit: '句' | '人' | '段';
  first: number;
}

/**
 * 导演台展示用连录段头部摘要
 */
export interface SegmentHeadView extends EpisodeSegment {
  number: number;
  names: string;
  durationSec: number;
}

/**
 * 声音安排编辑弹框上下文状态
 */
export interface StudioMixEditorState {
  kind: 'sfx' | 'bgm';
  startIndex: number;
  endIndex: number;
  cue?: EpisodeSoundCue;
}

/**
 * 声音安排弹框提交载荷
 */
export interface MixDialogSavePayload {
  libraryItemId: string;
  startLineId: string;
  endLineId: string | null;
  anchorKind: 'start' | 'middle' | 'end';
  waitBeforeNextLine: boolean;
  playMode: 'once' | 'loop';
  gainDb: number;
  fadeInMs: number;
  fadeOutMs: number;
}

/**
 * 单段试制弹框当前状态
 */
export interface StudioTrialState {
  segment: SegmentHeadView;
  forceRerecord: boolean;
  loading: boolean;
  submitting: boolean;
  jobId: string;
  plan: PlanSegmentTrialResult | null;
  error: string;
}

/**
 * 整集配音 / 局部返录 / 更新混音确认弹框状态
 */
export interface StudioProduceState {
  loading: boolean;
  skippingCues: boolean;
  submitting: boolean;
  jobId: string;
  plan: PlanEpisodeProduceResult | null;
  error: string;
}

/**
 * 整集配音与本地混音连续真实进度状态
 */
export interface StudioProduceProgressState {
  jobId: string;
  mode: 'record_and_mix' | 'remix_only';
  stepIndex: number;
  doneSegments: number;
  totalSegments: number;
  doneLines: number;
  totalLines: number;
  reusedLines: number;
  stopping: boolean;
  message: string;
}

/**
 * 导演台组合逻辑返回值契约
 */
export interface UseEpisodeStudioReturn {
  work: ComputedRef<EpisodeStudioDetail['work']>;
  episode: ComputedRef<EpisodeStudioDetail['episode']>;
  lines: ComputedRef<EpisodeLine[]>;
  scenes: ComputedRef<EpisodeScene[]>;
  segments: ComputedRef<EpisodeSegment[]>;
  mixes: ComputedRef<EpisodeMixSummary[]>;
  canRemixOnly: ComputedRef<boolean>;
  selectedMix: ComputedRef<EpisodeMixSummary | null>;
  mixAudioPlaying: Ref<boolean>;
  mixAudioLoading: Ref<boolean>;
  mixAudioElapsedSec: Ref<number>;
  mixAudioDurationSec: ComputedRef<number>;
  segmentHeads: ComputedRef<Map<number, SegmentHeadView>>;
  soundSummary: ComputedRef<{ effects: number; segments: number }>;
  cuesByLineIndex: ComputedRef<Map<number, EpisodeSoundCue[]>>;
  pendingSounds: ComputedRef<EpisodeSoundCue[]>;
  pendingEffects: ComputedRef<EpisodeSoundCue[]>;
  scheduledEffects: ComputedRef<EpisodeSoundCue[]>;
  focusedCueId: Ref<string>;
  cuePosition: ComputedRef<number>;
  focusSound: (step: number) => void;
  setSoundChoice: (cues: EpisodeSoundCue[], remove?: boolean) => Promise<void>;
  goToSounds: () => Promise<void>;
  effectBatch: Ref<{
    count: number;
    requests: number;
    message: string;
    running: boolean;
    retries: number;
    task: string;
  }>;
  stopEffects: () => void;
  cueEndIndex: (cue: EpisodeSoundCue) => number;
  currentSceneIndex: ComputedRef<number>;
  currentSceneNotes: ComputedRef<string[]>;
  formattedScriptText: ComputedRef<string>;
  who: (line: EpisodeLine) => WorkCharacterSummary | undefined;
  flags: ComputedRef<EpisodeIssueKind[][]>;
  issues: ComputedRef<number[]>;
  lineStatus: ComputedRef<string[]>;
  groups: ComputedRef<StudioIssueGroup[]>;
  current: Ref<number>;
  quoted: Ref<boolean>;
  range: Ref<[number, number]>;
  dialog: Ref<'' | 'source' | 'batch' | 'scene' | 'history' | 'export'>;
  showCast: Ref<boolean>;
  isMutating: Ref<boolean>;
  isCheckingGenerate: Ref<boolean>;
  directorDraft: Ref<string>;
  directorMessages: ComputedRef<EpisodeDirectorMessage[]>;
  directorBusy: Ref<boolean>;
  directorPhase: Ref<'' | 'thinking' | 'streaming' | 'validating'>;
  directorProposal: Ref<DirectorProposal | null>;
  proposalIsStale: ComputedRef<boolean>;
  proposalRangeLabel: ComputedRef<string>;
  proposalImpactLabel: ComputedRef<string>;
  proposalManualChanges: ComputedRef<DirectorLineChange[]>;
  canUndoDirector: ComputedRef<boolean>;
  mixEditor: Ref<StudioMixEditorState | null>;
  sceneSegment: Ref<SegmentHeadView | null>;
  sceneSoundDraft: Ref<string>;
  trialState: Ref<StudioTrialState | null>;
  produceState: Ref<StudioProduceState | null>;
  produceProgress: Ref<StudioProduceProgressState | null>;
  resumableProductionJob: Ref<ProductionJobSnapshot | null>;
  playingSegmentId: Ref<string>;
  canToggleBreak: ComputedRef<boolean>;
  isCurrentLineManualBreak: ComputedRef<boolean>;
  batch: Ref<{ speaker: string; roleId: string } | null>;
  batchRows: ComputedRef<number[]>;
  batchRole: ComputedRef<WorkCharacterSummary | undefined>;
  checkedBatchIds: Ref<string[]>;
  prepareState: Ref<StudioPrepareViewState | null>;
  player: AudioPlayerController;
  locate: (index: number, scrollIntoView?: boolean, quoteTarget?: boolean) => void;
  quote: (index: number, extend?: boolean) => void;
  clearSelection: () => void;
  jump: (dir: 1 | -1) => void;
  focusIssue: (kind: EpisodeIssueKind) => void;
  openBatch: () => void;
  applyBatch: () => Promise<void>;
  handleAssign: (lineIndex: number, characterId: string) => Promise<void>;
  handleAddSpeaker: (lineIndex: number, name: string) => Promise<void>;
  confirmDelivery: (direction: string) => Promise<void>;
  handleBindVoice: (characterId: string, voice: VoiceActorOption) => Promise<void>;
  handleCastUpdated: () => Promise<void>;
  handlePreviewCue: (cue: EpisodeSoundCue) => Promise<void>;
  handleGeneratePrecheck: () => Promise<void>;
  handleRefreshProducePlan: () => Promise<void>;
  handleSkipPendingCuesInProduce: () => Promise<void>;
  handleCancelProduce: () => Promise<void>;
  handleConfirmProduce: (approveCost: boolean, consentToUpload: boolean) => Promise<void>;
  handleStopProduction: () => Promise<void>;
  handleResumeProduction: () => Promise<void>;
  handleDismissResumableJob: () => void;
  handleToggleMixPlay: () => Promise<void>;
  handleSeekMix: (seconds: number) => void;
  handleRecovery: (action: 'restore' | 'download' | 'acknowledge', requestId?: string) => Promise<void>;
  handleSelectMixVersion: (mixRev: number) => void;
  handleExportCompleted: (detail: EpisodeStudioDetail) => Promise<void>;
  handleStopPrepare: () => Promise<void>;
  handleRetryPrepare: () => Promise<void>;
  handleBackToWork: () => void;
  handleOpenModelSettings: () => void;
  handleDirectorDiscuss: (text: string, options: AiPromptSendOptions) => Promise<void>;
  handleDirectorStop: () => Promise<void>;
  handleDiscardProposal: () => void;
  handleAcceptProposal: () => Promise<void>;
  handleUndoDirector: () => Promise<void>;
  openMixEditor: (kind: 'sfx' | 'bgm', startIndex?: number, cue?: EpisodeSoundCue) => void;
  closeMixEditor: () => void;
  handleSaveMixCue: (payload: MixDialogSavePayload) => Promise<void>;
  handleRemoveMixCue: () => Promise<void>;
  handleToggleSegmentBreak: (fitLimits?: boolean) => Promise<void>;
  openSceneSoundDialog: (seg: SegmentHeadView) => void;
  handleSaveSceneSound: () => Promise<void>;
  openSegmentTrial: (seg: SegmentHeadView, forceRerecord?: boolean) => Promise<void>;
  handleRefreshTrialPlan: () => Promise<void>;
  handleCancelTrial: () => Promise<void>;
  handleConfirmTrial: (approveCost: boolean, consentToUpload: boolean) => Promise<void>;
  handlePlaySegmentTrial: (seg: SegmentHeadView) => Promise<void>;
}
