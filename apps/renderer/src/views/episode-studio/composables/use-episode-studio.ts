import { useAudioPlayer } from '@/composables';
import { useAppStore, useAssetLibraryStore, useVoiceLibraryStore } from '@/stores';
import type { EpisodeLine, EpisodeSegment, EpisodeStudioDetail } from '@foleystage/shared';
import type { UseEpisodeStudioReturn } from '@/types';
import { useStudioDirector } from './use-studio-director';
import { useStudioPrepare } from './use-studio-prepare';
import { useStudioProduction } from './use-studio-production';
import { useStudioScriptEdit } from './use-studio-script-edit';
import { useStudioSoundCues } from './use-studio-sound-cues';

/**
 * 单集导演台编排层：装配准备流程、剧本核对编辑、声音安排、AI 导演对话与试制/整集制作五大子 composable，
 * 对视图层保持统一的 UseEpisodeStudioReturn 契约。
 */
export const useEpisodeStudio = (
  initialDetail: Ref<EpisodeStudioDetail>,
  onReload: () => Promise<void>
): UseEpisodeStudioReturn => {
  const router = useRouter();
  const appStore = useAppStore();
  const voiceStore = useVoiceLibraryStore();
  const assetStore = useAssetLibraryStore();
  const player = useAudioPlayer();

  const detail = initialDetail;
  const scrollRef = useTemplateRef<HTMLElement>('scroll');
  const chatRef = useTemplateRef<HTMLElement>('chat');

  const current = ref(0);
  const quoted = ref(false);
  const anchor = ref(0);
  const range = ref<[number, number]>([0, 0]);
  const dialog = ref<'' | 'source' | 'batch' | 'scene' | 'history' | 'export'>('');
  const showCast = ref(false);
  const isMutating = ref(false);
  const undoTargetRev = ref<number | null>(null);

  const work = computed(() => detail.value.work);
  const episode = computed(() => detail.value.episode);
  const lines = computed<EpisodeLine[]>(() => detail.value.lines);
  const scenes = computed(() => detail.value.scenes);
  const segments = computed<EpisodeSegment[]>(() => detail.value.segments);

  const scriptEdit = useStudioScriptEdit({
    detail,
    work,
    episode,
    lines,
    scenes,
    segments,
    scrollRef,
    current,
    quoted,
    anchor,
    range,
    dialog,
    isMutating,
    undoTargetRev,
    onReload,
  });

  const soundCues = useStudioSoundCues({
    detail,
    work,
    episode,
    lines,
    lineIndexById: scriptEdit.lineIndexById,
    scrollRef,
    current,
    quoted,
    range,
    isMutating,
    undoTargetRev,
    player,
    locate: scriptEdit.locate,
  });

  const director = useStudioDirector({
    detail,
    work,
    episode,
    lines,
    segments,
    lineIndexById: scriptEdit.lineIndexById,
    chatRef,
    quoted,
    range,
    isMutating,
    undoTargetRev,
    locate: scriptEdit.locate,
  });

  const production = useStudioProduction({
    detail,
    work,
    episode,
    segments,
    lineIndexById: scriptEdit.lineIndexById,
    issues: scriptEdit.issues,
    scheduledEffects: soundCues.scheduledEffects,
    dialog,
    isMutating,
    undoTargetRev,
    directorProposal: director.directorProposal,
    player,
    onReload,
    locate: scriptEdit.locate,
    showCue: soundCues.showCue,
    focusSound: soundCues.focusSound,
  });

  const prepare = useStudioPrepare({
    detail,
    work,
    episode,
    issues: scriptEdit.issues,
    onReload,
    locate: scriptEdit.locate,
  });

  const handleBackToWork = (): void => {
    void router.push({ name: 'drama-detail', params: { dramaId: work.value.id } });
  };

  const handleOpenModelSettings = (): void => {
    appStore.openSettings('models');
  };

  let unsubscribeProgress: (() => void) | null = null;
  let unsubscribeDirectorProgress: (() => void) | null = null;
  let unsubscribeProduceProgress: (() => void) | null = null;

  onMounted(() => {
    player.closePlayer();
    void voiceStore.ensureLoaded();
    void assetStore.ensureLoaded();

    unsubscribeProgress = prepare.subscribePrepareProgress();
    unsubscribeDirectorProgress = director.subscribeDirectorProgress();
    unsubscribeProduceProgress = production.subscribeProduceProgress();

    if (!prepare.initPrepareOnMount()) {
      scriptEdit.locate(scriptEdit.issues.value[0] ?? 0, false);
      director.scrollChatBottom();
      void production.reconnectOnMount();
    }
  });

  watch(
    () => episode.value.scriptRev,
    (nextRev, prevRev) => {
      if (prevRev !== null && nextRev !== null && nextRev !== prevRev) {
        if (production.playingSegmentId.value) {
          const rec = segments.value.find((seg) => seg.id === production.playingSegmentId.value)?.recording;
          if (rec && player.isTrackActive('segment-trial-' + rec.requestId)) player.closePlayer();
          production.playingSegmentId.value = '';
        }
        if (undoTargetRev.value !== null && undoTargetRev.value !== prevRev) {
          undoTargetRev.value = null;
        }
      }
    }
  );

  onBeforeUnmount(() => {
    production.cleanupProduction();
    unsubscribeProgress?.();
    unsubscribeProgress = null;
    unsubscribeDirectorProgress?.();
    unsubscribeDirectorProgress = null;
    unsubscribeProduceProgress?.();
    unsubscribeProduceProgress = null;
    prepare.stopPrepareIfRunning();
    director.stopDirectorIfBusy();
  });

  return {
    work,
    episode,
    lines,
    scenes,
    segments,
    mixes: production.mixes,
    canRemixOnly: production.canRemixOnly,
    selectedMix: production.selectedMix,
    mixAudioPlaying: production.mixAudioPlaying,
    mixAudioLoading: production.mixAudioLoading,
    mixAudioElapsedSec: production.mixAudioElapsedSec,
    mixAudioDurationSec: production.mixAudioDurationSec,
    segmentHeads: scriptEdit.segmentHeads,
    soundSummary: soundCues.soundSummary,
    pendingSounds: soundCues.pendingSounds,
    pendingEffects: soundCues.pendingEffects,
    scheduledEffects: soundCues.scheduledEffects,
    focusedCueId: soundCues.focusedCueId,
    focusSound: soundCues.focusSound,
    setSoundChoice: soundCues.setSoundChoice,
    cuePosition: soundCues.cuePosition,
    goToSounds: production.goToSounds,
    effectBatch: production.effectBatch,
    stopEffects: production.stopEffects,
    cuesByLineIndex: soundCues.cuesByLineIndex,
    cueEndIndex: soundCues.cueEndIndex,
    currentSceneIndex: scriptEdit.currentSceneIndex,
    currentSceneNotes: scriptEdit.currentSceneNotes,
    formattedScriptText: scriptEdit.formattedScriptText,
    who: scriptEdit.who,
    flags: scriptEdit.flags,
    issues: scriptEdit.issues,
    lineStatus: scriptEdit.lineStatus,
    groups: scriptEdit.groups,
    current,
    quoted,
    range,
    dialog,
    showCast,
    isMutating,
    isCheckingGenerate: production.isCheckingGenerate,
    directorDraft: director.directorDraft,
    directorMessages: director.directorMessages,
    directorBusy: director.directorBusy,
    directorPhase: director.directorPhase,
    directorProposal: director.directorProposal,
    proposalIsStale: director.proposalIsStale,
    proposalRangeLabel: director.proposalRangeLabel,
    proposalImpactLabel: director.proposalImpactLabel,
    proposalManualChanges: director.proposalManualChanges,
    canUndoDirector: director.canUndoDirector,
    mixEditor: soundCues.mixEditor,
    sceneSegment: scriptEdit.sceneSegment,
    sceneSoundDraft: scriptEdit.sceneSoundDraft,
    trialState: production.trialState,
    produceState: production.produceState,
    produceProgress: production.produceProgress,
    resumableProductionJob: production.resumableProductionJob,
    playingSegmentId: production.playingSegmentId,
    canToggleBreak: scriptEdit.canToggleBreak,
    isCurrentLineManualBreak: scriptEdit.isCurrentLineManualBreak,
    batch: scriptEdit.batch,
    batchRows: scriptEdit.batchRows,
    batchRole: scriptEdit.batchRole,
    checkedBatchIds: scriptEdit.checkedBatchIds,
    prepareState: prepare.prepareState,
    player,
    locate: scriptEdit.locate,
    quote: scriptEdit.quote,
    clearSelection: scriptEdit.clearSelection,
    jump: scriptEdit.jump,
    focusIssue: scriptEdit.focusIssue,
    openBatch: scriptEdit.openBatch,
    applyBatch: scriptEdit.applyBatch,
    handleAssign: scriptEdit.handleAssign,
    handleAddSpeaker: scriptEdit.handleAddSpeaker,
    confirmDelivery: scriptEdit.confirmDelivery,
    handleBindVoice: scriptEdit.handleBindVoice,
    handleCastUpdated: scriptEdit.handleCastUpdated,
    handlePreviewCue: soundCues.handlePreviewCue,
    handleGeneratePrecheck: production.handleGeneratePrecheck,
    handleRefreshProducePlan: production.handleRefreshProducePlan,
    handleSkipPendingCuesInProduce: production.handleSkipPendingCuesInProduce,
    handleCancelProduce: production.handleCancelProduce,
    handleConfirmProduce: production.handleConfirmProduce,
    handleStopProduction: production.handleStopProduction,
    handleResumeProduction: production.handleResumeProduction,
    handleDismissResumableJob: production.handleDismissResumableJob,
    handleToggleMixPlay: production.handleToggleMixPlay,
    handleSeekMix: production.handleSeekMix,
    handleRecovery: production.handleRecovery,
    handleSelectMixVersion: production.handleSelectMixVersion,
    handleExportCompleted: production.handleExportCompleted,
    handleStopPrepare: prepare.handleStopPrepare,
    handleRetryPrepare: prepare.handleRetryPrepare,
    handleBackToWork,
    handleOpenModelSettings,
    handleDirectorDiscuss: director.handleDirectorDiscuss,
    handleDirectorStop: director.handleDirectorStop,
    handleDiscardProposal: director.handleDiscardProposal,
    handleAcceptProposal: director.handleAcceptProposal,
    handleUndoDirector: director.handleUndoDirector,
    openMixEditor: soundCues.openMixEditor,
    closeMixEditor: soundCues.closeMixEditor,
    handleSaveMixCue: soundCues.handleSaveMixCue,
    handleRemoveMixCue: soundCues.handleRemoveMixCue,
    handleToggleSegmentBreak: scriptEdit.handleToggleSegmentBreak,
    openSceneSoundDialog: scriptEdit.openSceneSoundDialog,
    handleSaveSceneSound: scriptEdit.handleSaveSceneSound,
    openSegmentTrial: production.openSegmentTrial,
    handleRefreshTrialPlan: production.handleRefreshTrialPlan,
    handleCancelTrial: production.handleCancelTrial,
    handleConfirmTrial: production.handleConfirmTrial,
    handlePlaySegmentTrial: production.handlePlaySegmentTrial,
  };
};
