import { confirmDialog, toast } from '@/composables';
import { extractWorkErrorMessage, getEpisodesService } from '@/services';
import { useWorkbenchStore } from '@/stores';
import { useStudioTasksStore } from '@/stores/modules/studio-tasks';
import type {
  DirectorProposal,
  EpisodeMixSummary,
  EpisodeSegment,
  EpisodeStudioDetail,
  PlanEpisodeProduceResult,
  PlanProductionJobResult,
  PlanSegmentTrialResult,
  ProductionJobEvent,
  ProductionJobSnapshot,
} from '@foleystage/shared';
import type {
  AudioPlayerController,
  SegmentHeadView,
  StudioProduceProgressState,
  StudioProduceState,
  StudioTrialState,
  UseEpisodeStudioReturn,
} from '@/types';

const ACTIVE_PRODUCTION_STATES = new Set<ProductionJobSnapshot['state']>([
  'running_sfx',
  'verifying_scope',
  'running_speech',
  'mixing',
]);

const RESUMABLE_PRODUCTION_STATES = new Set<ProductionJobSnapshot['state']>([
  'paused',
  'stopped',
  'scope_changed',
  'failed',
]);

const mapPlanToEpisodeResult = (plan: PlanProductionJobResult): PlanEpisodeProduceResult => {
  if (!plan.ok) return plan;
  const ep = plan.episode!;
  return {
    ok: true,
    mode: ep.mode,
    cast: plan.cast,
    quoteId: plan.jobId,
    engine: plan.engine,
    priceVersion: plan.priceVersion,
    model: plan.model,
    workspaceId: plan.workspaceId,
    expiresAtMs: plan.expiresAtMs,
    estimatedMicros: plan.estimatedMicros,
    recordSegments: ep.recordSegments,
    reuseSegments: ep.reuseSegments,
    newLineCount: ep.newLineCount,
    reusedLineCount: ep.reusedLineCount,
    references: ep.references,
    pendingCueLabels: ep.pendingCueLabels,
  };
};

const mapPlanToTrialResult = (plan: PlanProductionJobResult): PlanSegmentTrialResult => {
  if (!plan.ok) return plan;
  const trial = plan.trial!;
  return {
    ok: true,
    quoteId: plan.jobId,
    requestId: trial.reusedRecording?.requestId ?? plan.jobId,
    cast: plan.cast,
    reused: trial.reused,
    reusedRecording: trial.reusedRecording,
    segmentId: trial.segmentId,
    segmentNumber: trial.segmentNumber,
    firstPosition: trial.firstPosition,
    lastPosition: trial.lastPosition,
    lineCount: trial.lineCount,
    sceneSound: trial.sceneSound,
    engine: plan.engine,
    priceVersion: plan.priceVersion,
    model: plan.model,
    workspaceId: plan.workspaceId,
    expiresAtMs: plan.expiresAtMs,
    estimatedMicros: plan.estimatedMicros,
    references: trial.references,
    compiledPreview: trial.compiledPreview,
  };
};

/**
 * 导演台试制、整集制作、成片回听与历史恢复子逻辑（薄订阅层）：
 * 所有多步制作编排（音效去重生成、范围复核、人声录制、本地混音、断点恢复）均由主进程统一驱动；
 * 页面离开仅退订事件与释放本地试听音频，绝不中止已确认执行的后台制作任务。
 */
export const useStudioProduction = (deps: {
  detail: Ref<EpisodeStudioDetail>;
  work: ComputedRef<EpisodeStudioDetail['work']>;
  episode: ComputedRef<EpisodeStudioDetail['episode']>;
  segments: ComputedRef<EpisodeSegment[]>;
  lineIndexById: ComputedRef<Map<string, number>>;
  issues: ComputedRef<number[]>;
  dialog: Ref<'' | 'source' | 'batch' | 'scene' | 'history' | 'export'>;
  isMutating: Ref<boolean>;
  undoTargetRev: Ref<number | null>;
  directorProposal: Ref<DirectorProposal | null>;
  player: AudioPlayerController;
  onReload: () => Promise<void>;
  locate: (index: number, scrollIntoView?: boolean, quoteTarget?: boolean) => void;
}): Pick<
  UseEpisodeStudioReturn,
  | 'mixes'
  | 'canRemixOnly'
  | 'selectedMix'
  | 'mixAudioPlaying'
  | 'mixAudioLoading'
  | 'mixAudioElapsedSec'
  | 'mixAudioDurationSec'
  | 'isCheckingGenerate'
  | 'effectBatch'
  | 'stopEffects'
  | 'trialState'
  | 'produceState'
  | 'produceProgress'
  | 'resumableProductionJob'
  | 'playingSegmentId'
  | 'goToSounds'
  | 'handleGeneratePrecheck'
  | 'handleRefreshProducePlan'
  | 'handleSkipPendingCuesInProduce'
  | 'handleCancelProduce'
  | 'handleConfirmProduce'
  | 'handleStopProduction'
  | 'handleResumeProduction'
  | 'handleDismissResumableJob'
  | 'handleToggleMixPlay'
  | 'handleSeekMix'
  | 'handleRecovery'
  | 'handleSelectMixVersion'
  | 'handleExportCompleted'
  | 'openSegmentTrial'
  | 'handleRefreshTrialPlan'
  | 'handleCancelTrial'
  | 'handleConfirmTrial'
  | 'handlePlaySegmentTrial'
> & {
  subscribeProduceProgress: () => () => void;
  reconnectOnMount: () => Promise<void>;
  cleanupProduction: () => void;
} => {
  const workbenchStore = useWorkbenchStore();
  const tasks = useStudioTasksStore();

  const isCheckingGenerate = ref(false);
  const trialState = ref<StudioTrialState | null>(null);
  const produceState = ref<StudioProduceState | null>(null);
  const produceProgress = ref<StudioProduceProgressState | null>(null);
  const resumableProductionJob = ref<ProductionJobSnapshot | null>(null);
  const playingSegmentId = ref('');

  const selectedMixRev = ref<number | null>(deps.detail.value.episode.mixRev);
  const mixAudioPlaying = ref(false);
  const mixAudioLoading = ref(false);
  const mixAudioElapsedSec = ref(0);
  let mixAudioEl: HTMLAudioElement | null = null;
  let mixAudioUrl = '';
  let loadedMixRev: number | null = null;

  const effectBatch = ref({ count: 0, requests: 0, retries: 0, message: '', running: false, task: '' });
  let planVersion = 0;
  let activeBackgroundJobId = '';
  const lastSeqByJob = new Map<string, number>();

  const mixes = computed<EpisodeMixSummary[]>(() => deps.detail.value.mixes ?? []);
  const canRemixOnly = computed<boolean>(() => Boolean(deps.detail.value.canRemixOnly));

  const selectedMix = computed<EpisodeMixSummary | null>(() => {
    const list = mixes.value;
    if (!list.length) return null;
    if (selectedMixRev.value !== null) {
      const hit = list.find((m) => m.rev === selectedMixRev.value);
      if (hit) return hit;
    }
    return list.find((m) => m.isCurrent) ?? list[0] ?? null;
  });

  const mixAudioDurationSec = computed<number>(() => {
    if (!selectedMix.value) return 0;
    return Math.max(1, Math.round(selectedMix.value.durationMs / 1000));
  });

  const disposeMixAudio = (): void => {
    if (mixAudioEl) {
      mixAudioEl.pause();
      mixAudioEl.src = '';
      mixAudioEl = null;
    }
    if (mixAudioUrl) {
      URL.revokeObjectURL(mixAudioUrl);
      mixAudioUrl = '';
    }
    loadedMixRev = null;
    mixAudioPlaying.value = false;
    mixAudioElapsedSec.value = 0;
  };

  const pauseMixAudio = (): void => {
    if (mixAudioEl && !mixAudioEl.paused) {
      mixAudioEl.pause();
    }
    mixAudioPlaying.value = false;
  };

  const ensureMixAudioLoaded = async (rev: number): Promise<HTMLAudioElement | null> => {
    if (mixAudioEl && loadedMixRev === rev) return mixAudioEl;
    disposeMixAudio();
    mixAudioLoading.value = true;
    try {
      const bytes = await getEpisodesService().readMixAudio({
        workId: deps.work.value.id,
        episodeId: deps.episode.value.id,
        mixRev: rev,
      });
      const url = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: 'audio/wav' }));
      const audio = new Audio(url);
      audio.preload = 'auto';
      audio.addEventListener('timeupdate', () => {
        mixAudioElapsedSec.value = Math.floor(audio.currentTime || 0);
      });
      audio.addEventListener('ended', () => {
        mixAudioPlaying.value = false;
        mixAudioElapsedSec.value = 0;
      });
      audio.addEventListener('pause', () => {
        mixAudioPlaying.value = false;
      });
      audio.addEventListener('play', () => {
        mixAudioPlaying.value = true;
      });
      mixAudioUrl = url;
      mixAudioEl = audio;
      loadedMixRev = rev;
      return audio;
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '读取整集混音音频失败，请重试。'));
      return null;
    } finally {
      mixAudioLoading.value = false;
    }
  };

  const handleToggleMixPlay = async (): Promise<void> => {
    const target = selectedMix.value;
    if (!target || mixAudioLoading.value) return;
    if (mixAudioPlaying.value) {
      pauseMixAudio();
      return;
    }
    deps.player.closePlayer();
    const audio = await ensureMixAudioLoaded(target.rev);
    if (!audio) return;
    try {
      await audio.play();
      mixAudioPlaying.value = true;
    } catch {
      mixAudioPlaying.value = false;
    }
  };

  const handleSeekMix = (seconds: number): void => {
    const clamped = Math.max(0, Math.min(mixAudioDurationSec.value, Math.round(seconds)));
    mixAudioElapsedSec.value = clamped;
    if (mixAudioEl) {
      mixAudioEl.currentTime = clamped;
    }
  };

  const handleRecovery = async (
    action: 'adopt' | 'discard' | 'restore' | 'download' | 'acknowledge',
    requestId?: string
  ): Promise<void> => {
    const { id: episodeId, scriptRev, mixRev } = deps.episode.value;
    const workId = deps.work.value.id;
    const target = selectedMix.value;
    if (deps.isMutating.value || !scriptRev) return;
    if (action === 'adopt' || action === 'discard') {
      if (!requestId) return;
      deps.isMutating.value = true;
      try {
        const updated = await getEpisodesService().recover({
          action,
          workId,
          episodeId,
          requestId,
          baseScriptRev: scriptRev,
        });
        if (deps.work.value.id !== workId || deps.episode.value.id !== episodeId) return;
        deps.detail.value = updated;
        toast.success(action === 'adopt' ? '已采用试制录音，下次整集制作将复用此段。' : '已放弃试制，原录音不变。');
      } catch (error) {
        toast.error(extractWorkErrorMessage(error, '处理试制录音失败。'));
      } finally {
        deps.isMutating.value = false;
      }
      return;
    }
    const version = planVersion;
    const trial = trialState.value;
    const receipt = [trial?.plan, produceState.value?.plan]
      .flatMap((plan) => (plan && !plan.ok ? (plan.recovery ?? []) : []))
      .concat(deps.detail.value.recovery ?? [])
      .find((item) => item.requestId === requestId);
    if (action !== 'restore' && (!receipt || (action === 'download' && !receipt.downloadable))) return;
    if (
      action === 'restore' &&
      (!target ||
        !mixRev ||
        !(await confirmDialog({
          title: '恢复录音版本 ' + target.rev,
          message: '将同时恢复这版剧本和对应混音。原稿、其他版本与角色当前选声保持不变，不会重新合成。',
          confirmText: '恢复这一版',
        })))
    ) {
      return;
    }
    if (
      action === 'acknowledge' &&
      receipt &&
      !(await confirmDialog({
        type: 'danger',
        title: '第 ' + receipt.segmentNumber + ' 段已核对配音平台账单？',
        message:
          '请求 ' +
          (receipt.providerId || receipt.requestId) +
          '。关闭后不能再续传，本次操作不会合成或退款。重新录制可能再次收费。',
        confirmText: '已核对，关闭回执',
      }))
    ) {
      return;
    }
    if (version !== planVersion || deps.isMutating.value) return;
    deps.isMutating.value = true;
    try {
      const updated = await getEpisodesService().recover(
        action === 'restore'
          ? { action, workId, episodeId, mixRev: target!.rev, baseMixRev: mixRev!, baseScriptRev: scriptRev }
          : { action, workId, episodeId, requestId: requestId! }
      );
      if (deps.work.value.id !== workId || deps.episode.value.id !== episodeId) return;
      if (action === 'restore') {
        disposeMixAudio();
        selectedMixRev.value = updated.episode.mixRev;
        deps.directorProposal.value = null;
        deps.undoTargetRev.value = null;
      }
      deps.detail.value = updated;
      const blocked = tasks.activeFor(workId, episodeId);
      if (action !== 'restore' && blocked?.reason === 'RECEIPT' && !updated.recovery?.length) {
        await tasks.cancel(blocked);
      }
      await workbenchStore.syncAfterEpisodeChange(true, false);
      if (action === 'download' && updated.segments.some((s) => s.candidate?.requestId === requestId)) {
        if (trial) await handleCancelTrial();
        if (produceState.value) await handleCancelProduce();
        toast.success('已恢复试制录音，请在对应段回听后选择是否采用。');
        return;
      }
      if (action !== 'restore' && version === planVersion) {
        if (trial && trialState.value === trial) {
          const segment = updated.segments.find((item) => item.id === trial.segment.id);
          if (segment) {
            await openSegmentTrial({ ...trial.segment, ...segment }, action !== 'download' && trial.forceRerecord);
          } else {
            await handleCancelTrial();
          }
        } else if (produceState.value) {
          await handleRefreshProducePlan();
        } else if (updated.episode.status !== 'ready') {
          await handleGeneratePrecheck();
        }
      }
      toast.success(
        action === 'download'
          ? '录音已下载，继续制作时将复用可用录音'
          : action === 'restore'
            ? '已恢复剧本与录音'
            : '已关闭回执，未重新合成'
      );
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '录音处理失败，请重试。'));
    } finally {
      deps.isMutating.value = false;
    }
  };

  const handleSelectMixVersion = (mixRev: number): void => {
    if (selectedMixRev.value !== mixRev) {
      disposeMixAudio();
      selectedMixRev.value = mixRev;
    }
    deps.dialog.value = '';
    toast.info(`已切换到版本 ${mixRev}，点击播放即可回听`);
  };

  const handleExportCompleted = async (updated: EpisodeStudioDetail): Promise<void> => {
    deps.detail.value = updated;
    await workbenchStore.syncAfterEpisodeChange(true, false);
  };

  const handlePlaySegmentTrial = async (seg: SegmentHeadView): Promise<void> => {
    const rec = seg.recording;
    if (!rec) return;
    const trackId = `segment-trial-${rec.requestId}`;
    if (deps.player.isTrackActive(trackId)) {
      deps.player.togglePlay();
      return;
    }
    try {
      pauseMixAudio();
      const bytes = await getEpisodesService().readSegmentAudio({
        workId: deps.work.value.id,
        episodeId: deps.episode.value.id,
        requestId: rec.requestId,
      });
      const url = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: 'audio/wav' }));
      playingSegmentId.value = seg.id;
      deps.player.playTrack({
        id: trackId,
        title: `${deps.work.value.title} · 第 ${seg.number} 段试制`,
        subtitle: `第 ${seg.firstPosition}–${seg.lastPosition} 句 · ${seg.names}`,
        audioUrl: url,
        duration: Math.max(0.1, rec.durationMs / 1000),
        releaseOnClose: true,
      });
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '读取本段试制音频失败，请重试。'));
    }
  };

  const applyActiveSnapshotToUi = (snapshot: ProductionJobSnapshot): void => {
    activeBackgroundJobId = snapshot.jobId;
    resumableProductionJob.value = null;

    if (snapshot.scope === 'episode') {
      produceState.value = null;
      produceProgress.value = {
        jobId: snapshot.jobId,
        startedAtMs: snapshot.startedAtMs,
        recording: snapshot.recording,
        generatingEffects: snapshot.state === 'running_sfx',
        effects: snapshot.effects,
        doneEffects: snapshot.doneEffects,
        mode: snapshot.mode === 'remix_only' ? 'remix_only' : 'record_and_mix',
        stepIndex: snapshot.stepIndex,
        doneSegments: snapshot.doneSegments,
        totalSegments: snapshot.totalSegments,
        doneLines: snapshot.doneLines,
        totalLines: snapshot.totalLines,
        reusedLines: snapshot.reusedLines,
        stopping: snapshot.stopping,
        message: snapshot.message,
      };
      effectBatch.value = {
        ...effectBatch.value,
        running: snapshot.state === 'running_sfx',
        message: snapshot.state === 'running_sfx' ? snapshot.message : '',
        task: snapshot.activeTaskId ?? '',
      };
      return;
    }

    // 单段试制：更新试制弹框中的真实阶段反馈；若离开页面后重连进来且弹框已关闭，用进度条提示当前在途试制
    effectBatch.value = {
      ...effectBatch.value,
      running:
        snapshot.state === 'running_sfx' || snapshot.state === 'verifying_scope' || snapshot.state === 'running_speech',
      message: snapshot.message,
      task: snapshot.activeTaskId ?? '',
    };
    if (trialState.value && trialState.value.jobId === snapshot.jobId) {
      trialState.value = {
        ...trialState.value,
        submitting: true,
      };
    } else {
      resumableProductionJob.value = snapshot;
    }
  };

  const handleSettledSnapshot = async (
    snapshot: ProductionJobSnapshot,
    detail?: EpisodeStudioDetail | null
  ): Promise<void> => {
    activeBackgroundJobId = '';
    effectBatch.value = { ...effectBatch.value, running: false, message: '', task: '' };

    if (detail) {
      deps.detail.value = detail;
    } else {
      await deps.onReload();
    }

    void workbenchStore.syncAfterEpisodeChange(true, false).catch(() => undefined);

    if (snapshot.scope === 'episode') {
      produceProgress.value = null;
      produceState.value = null;

      if (snapshot.state === 'succeeded') {
        resumableProductionJob.value = null;
        disposeMixAudio();
        if (snapshot.mixRev !== null) {
          selectedMixRev.value = snapshot.mixRev;
        }
        toast.success(snapshot.message);
        return;
      }

      resumableProductionJob.value = RESUMABLE_PRODUCTION_STATES.has(snapshot.state) ? snapshot : null;
      if (snapshot.state === 'paused' || snapshot.state === 'stopped' || snapshot.state === 'scope_changed') {
        toast.info(snapshot.errorMessage || snapshot.message);
      } else {
        toast.error(snapshot.errorMessage || snapshot.message);
      }
      return;
    }

    // 单段试制终态处理
    const prevTrial = trialState.value;
    if (snapshot.state === 'succeeded') {
      resumableProductionJob.value = null;
      trialState.value = null;
      if (snapshot.mode === 'trial_reuse' && prevTrial) {
        const latestSeg = deps.detail.value.segments.find((s) => s.id === prevTrial.segment.id);
        await handlePlaySegmentTrial({
          ...prevTrial.segment,
          recording: latestSeg?.recording ?? prevTrial.segment.recording,
        });
        return;
      }
      const segNum = prevTrial?.segment.number;
      toast.success((segNum ? `第 ${segNum} 段 · ` : '') + snapshot.message);
      return;
    }

    if (snapshot.failedCueId) {
      trialState.value = null;
      resumableProductionJob.value = RESUMABLE_PRODUCTION_STATES.has(snapshot.state) ? snapshot : null;
      toast.error(snapshot.errorMessage || snapshot.message);
      return;
    }

    if (prevTrial && prevTrial.jobId === snapshot.jobId && snapshot.state === 'failed') {
      const recovery = deps.detail.value.recovery?.filter((item) => item.segment === prevTrial.segment.id);
      const message = snapshot.errorMessage || snapshot.message;
      // 失败任务已结束，不能再次提交旧报价。待核账或待下载的请求直接在本段处理。
      trialState.value = recovery?.length
        ? {
            ...prevTrial,
            jobId: '',
            submitting: false,
            plan: { ok: false, code: 'IN_FLIGHT', message, issues: [message], recovery },
          }
        : null;
      if (!recovery?.length) toast.error(message);
      resumableProductionJob.value = snapshot;
      return;
    }

    trialState.value = null;
    resumableProductionJob.value = RESUMABLE_PRODUCTION_STATES.has(snapshot.state) ? snapshot : null;
    if (snapshot.state === 'paused' || snapshot.state === 'stopped' || snapshot.state === 'scope_changed') {
      toast.info(snapshot.errorMessage || snapshot.message);
    } else {
      toast.error(snapshot.errorMessage || snapshot.message);
    }
  };

  const applyEpisodePlanResult = async (plan: PlanProductionJobResult): Promise<void> => {
    if (!plan.ok) {
      if (plan.code === 'IN_FLIGHT' && plan.activeJobId) {
        produceState.value = null;
        await reconnectOnMount();
        toast.info(plan.message);
        return;
      }
      if (plan.firstIssueLineId && plan.code === 'LIMIT') {
        produceState.value = null;
        const updated = await getEpisodesService().get(deps.work.value.id, deps.episode.value.id);
        if (updated) deps.detail.value = updated;
        deps.locate(deps.lineIndexById.value.get(plan.firstIssueLineId) ?? 0);
        toast.info(plan.message);
        return;
      }
      effectBatch.value = { count: 0, requests: 0, retries: 0, message: '', running: false, task: '' };
      produceState.value = {
        loading: false,
        skippingCues: false,
        submitting: false,
        jobId: '',
        plan: mapPlanToEpisodeResult(plan),
        error: '',
      };
      return;
    }

    effectBatch.value = {
      count: plan.effects.cueCount,
      requests: plan.effects.newRequestCount,
      retries: plan.effects.retryRequestCount,
      message: '',
      running: false,
      task: '',
    };
    produceState.value = {
      loading: false,
      skippingCues: false,
      submitting: false,
      jobId: plan.jobId,
      plan: mapPlanToEpisodeResult(plan),
      error: '',
    };
  };

  const loadProducePlan = async (): Promise<void> => {
    if (deps.episode.value.scriptRev === null) return;
    const version = ++planVersion;
    effectBatch.value = { count: 0, requests: 0, retries: 0, message: '', running: false, task: '' };
    produceState.value = {
      loading: true,
      skippingCues: false,
      submitting: false,
      jobId: '',
      plan: null,
      error: '',
    };
    try {
      const plan = await getEpisodesService().planProductionJob({
        workId: deps.work.value.id,
        episodeId: deps.episode.value.id,
        baseScriptRev: deps.episode.value.scriptRev,
        scope: 'episode',
      });
      if (!produceState.value || version !== planVersion) {
        if (plan.ok) {
          void getEpisodesService().cancelProductionJob({
            workId: deps.work.value.id,
            episodeId: deps.episode.value.id,
            jobId: plan.jobId,
          });
        }
        return;
      }
      await applyEpisodePlanResult(plan);
    } catch (error) {
      if (!produceState.value || version !== planVersion) return;
      produceState.value = {
        ...produceState.value,
        loading: false,
        error: extractWorkErrorMessage(error, '生成整集配音预览失败，请重试。'),
      };
    }
  };

  const handleGeneratePrecheck = async (): Promise<void> => {
    if (isCheckingGenerate.value || deps.episode.value.scriptRev === null || produceProgress.value) return;
    isCheckingGenerate.value = true;
    try {
      const result = await getEpisodesService().precheckGenerate(deps.work.value.id, deps.episode.value.id);
      if (!result.ok) {
        if (result.issues.some((issue) => issue.kind === 'segment')) await deps.onReload();
        const firstIdx = result.firstIssueLineId
          ? (deps.lineIndexById.value.get(result.firstIssueLineId) ?? deps.issues.value[0] ?? 0)
          : (deps.issues.value[0] ?? 0);
        deps.locate(firstIdx);
        toast.info(`还有未确认的配音条件，已定位到第 ${firstIdx + 1} 句`);
        return;
      }
      await loadProducePlan();
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '配音前复检失败，请重试。'));
    } finally {
      isCheckingGenerate.value = false;
    }
  };

  const handleRefreshProducePlan = async (): Promise<void> => {
    const prevJobId = produceState.value?.jobId;
    if (prevJobId) {
      await getEpisodesService()
        .cancelProductionJob({
          workId: deps.work.value.id,
          episodeId: deps.episode.value.id,
          jobId: prevJobId,
        })
        .catch(() => false);
    }
    await loadProducePlan();
  };

  const handleSkipPendingCuesInProduce = async (): Promise<void> => {
    const state = produceState.value;
    if (!state || state.skippingCues || state.submitting || deps.episode.value.scriptRev === null) return;
    produceState.value = { ...state, skippingCues: true, error: '' };
    try {
      if (state.jobId) {
        await getEpisodesService()
          .cancelProductionJob({
            workId: deps.work.value.id,
            episodeId: deps.episode.value.id,
            jobId: state.jobId,
          })
          .catch(() => false);
      }
      const res = await getEpisodesService().skipPendingCues({
        workId: deps.work.value.id,
        episodeId: deps.episode.value.id,
        baseScriptRev: deps.episode.value.scriptRev,
      });
      deps.detail.value = res.detail;
      deps.undoTargetRev.value = res.previousScriptRev;
      await workbenchStore.syncAfterEpisodeChange(true, false);
      await loadProducePlan();
    } catch (error) {
      if (produceState.value) {
        produceState.value = {
          ...produceState.value,
          skippingCues: false,
          error: extractWorkErrorMessage(error, '略过待匹配素材失败，请重试。'),
        };
      }
    }
  };

  const handleCancelProduce = async (): Promise<void> => {
    planVersion++;
    const state = produceState.value;
    produceState.value = null;
    if (state?.jobId && !state.submitting) {
      await getEpisodesService()
        .cancelProductionJob({
          workId: deps.work.value.id,
          episodeId: deps.episode.value.id,
          jobId: state.jobId,
        })
        .catch(() => false);
    }
  };

  const goToSounds = async (): Promise<void> => {
    await handleCancelProduce();
  };

  const handleConfirmProduce = async (approveCost: boolean, consentToUpload: boolean): Promise<void> => {
    const state = produceState.value;
    if (!state || !state.plan || !state.plan.ok || !state.jobId || state.submitting) return;
    const plan = state.plan;
    if (
      plan.pendingCueLabels.length ||
      ((effectBatch.value.requests || plan.recordSegments.length) && !approveCost) ||
      (plan.recordSegments.length && !consentToUpload)
    ) {
      return;
    }

    produceState.value = { ...state, submitting: true, error: '' };
    pauseMixAudio();
    deps.player.closePlayer();

    try {
      await tasks.start({
        mode: plan.mode === 'remix_only' ? 'remix' : 'record',
        input: {
          workId: deps.work.value.id,
          episodeId: deps.episode.value.id,
          jobId: state.jobId,
          approveCost,
          consentToUpload,
        },
      });
      produceState.value = null;
    } catch (error) {
      if (produceState.value) {
        produceState.value = {
          ...produceState.value,
          submitting: false,
          error: extractWorkErrorMessage(error, '启动整集制作失败，请重试。'),
        };
      }
    }
  };

  const openSegmentTrial = async (seg: SegmentHeadView, forceRerecord = false): Promise<void> => {
    if (deps.episode.value.scriptRev === null) return;
    const version = ++planVersion;
    effectBatch.value = { count: 0, requests: 0, retries: 0, message: '', running: false, task: '' };
    trialState.value = {
      segment: seg,
      forceRerecord,
      loading: true,
      submitting: false,
      jobId: '',
      plan: null,
      error: '',
    };
    try {
      const plan = await getEpisodesService().planProductionJob({
        workId: deps.work.value.id,
        episodeId: deps.episode.value.id,
        baseScriptRev: deps.episode.value.scriptRev,
        scope: 'trial',
        segmentId: seg.id,
        forceRerecord,
      });
      if (version !== planVersion || !trialState.value || trialState.value.segment.id !== seg.id) {
        if (plan.ok) {
          void getEpisodesService().cancelProductionJob({
            workId: deps.work.value.id,
            episodeId: deps.episode.value.id,
            jobId: plan.jobId,
          });
        }
        return;
      }
      if (!plan.ok && plan.code === 'IN_FLIGHT' && plan.activeJobId) {
        trialState.value = null;
        await reconnectOnMount();
        toast.info(plan.message);
        return;
      }
      if (plan.ok) {
        effectBatch.value = {
          count: plan.effects.cueCount,
          requests: plan.effects.newRequestCount,
          retries: plan.effects.retryRequestCount,
          message: '',
          running: false,
          task: '',
        };
      }
      trialState.value = {
        ...trialState.value,
        loading: false,
        jobId: plan.ok ? plan.jobId : '',
        plan: mapPlanToTrialResult(plan),
      };
    } catch (error) {
      if (!trialState.value || trialState.value.segment.id !== seg.id) return;
      trialState.value = {
        ...trialState.value,
        loading: false,
        error: extractWorkErrorMessage(error, '检查单段试制条件失败，请重试。'),
      };
    }
  };

  const handleRefreshTrialPlan = async (forceRerecord = false): Promise<void> => {
    if (!trialState.value) return;
    const prevJobId = trialState.value.jobId;
    if (prevJobId) {
      await getEpisodesService()
        .cancelProductionJob({
          workId: deps.work.value.id,
          episodeId: deps.episode.value.id,
          jobId: prevJobId,
        })
        .catch(() => false);
    }
    await openSegmentTrial(trialState.value.segment, forceRerecord || trialState.value.forceRerecord);
  };

  const handleCancelTrial = async (): Promise<void> => {
    planVersion++;
    const state = trialState.value;
    trialState.value = null;
    if (state?.jobId && !state.submitting) {
      await getEpisodesService()
        .cancelProductionJob({
          workId: deps.work.value.id,
          episodeId: deps.episode.value.id,
          jobId: state.jobId,
        })
        .catch(() => false);
    }
  };

  const handleConfirmTrial = async (approveCost: boolean, consentToUpload: boolean): Promise<void> => {
    const state = trialState.value;
    if (
      !state?.plan?.ok ||
      !state.jobId ||
      state.submitting ||
      (!state.plan.reused && (!approveCost || !consentToUpload)) ||
      (effectBatch.value.requests && !approveCost)
    ) {
      return;
    }

    trialState.value = { ...state, submitting: true, error: '' };
    try {
      const result = await getEpisodesService().confirmProductionJob({
        workId: deps.work.value.id,
        episodeId: deps.episode.value.id,
        jobId: state.jobId,
        approveCost,
        consentToUpload,
      });

      if (!result.ok) {
        if (trialState.value) {
          trialState.value = { ...trialState.value, submitting: false, error: result.message };
        }
        return;
      }

      const prevSeq = lastSeqByJob.get(result.snapshot.jobId) ?? 0;
      if (result.snapshot.seq > prevSeq) {
        lastSeqByJob.set(result.snapshot.jobId, result.snapshot.seq);
        applyActiveSnapshotToUi(result.snapshot);
      }
    } catch (error) {
      if (trialState.value) {
        trialState.value = {
          ...trialState.value,
          submitting: false,
          error: extractWorkErrorMessage(error, '启动单段试制失败，请核对回执。'),
        };
      }
    }
  };

  const handleStopProduction = async (): Promise<void> => {
    const jobId = produceProgress.value?.jobId || trialState.value?.jobId || activeBackgroundJobId;
    if (!jobId) return;
    try {
      const stopped = await getEpisodesService().stopProductionJob({
        workId: deps.work.value.id,
        episodeId: deps.episode.value.id,
        jobId,
      });
      if (stopped && produceProgress.value && produceProgress.value.jobId === jobId) {
        produceProgress.value = {
          ...produceProgress.value,
          stopping: true,
          message: '已请求停止，等待当前已提交请求完成后停止后续生成…',
        };
      }
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '停止制作任务失败，请重试。'));
    }
  };

  const stopEffects = (): void => {
    void handleStopProduction();
  };

  const handleResumeProduction = async (): Promise<void> => {
    if (deps.isMutating.value || produceProgress.value) return;
    const targetJob = resumableProductionJob.value;
    const targetJobId = targetJob?.jobId;
    deps.isMutating.value = true;
    try {
      const result = await getEpisodesService().resumeProductionJob({
        workId: deps.work.value.id,
        episodeId: deps.episode.value.id,
        ...(targetJobId ? { jobId: targetJobId } : {}),
      });
      if (result.action === 'already_running' && (lastSeqByJob.get(result.snapshot.jobId) ?? 0) >= result.snapshot.seq)
        return;
      deps.detail.value = result.detail;
      if (result.action === 'already_running') {
        lastSeqByJob.set(result.snapshot.jobId, result.snapshot.seq);
        applyActiveSnapshotToUi(result.snapshot);
        return;
      }
      if (result.action === 'recovered_free') {
        resumableProductionJob.value = null;
        await workbenchStore.syncAfterEpisodeChange(true, false);
        toast.success(result.message);
        return;
      }
      // 重新报价不代表已继续制作。取消确认后仍可从原暂停任务再次进入。
      if (result.plan.ok && targetJob?.reasonCode !== 'QUOTE_EXPIRED') resumableProductionJob.value = null;
      const trialId = result.plan.ok
        ? result.plan.trial?.segmentId
        : targetJob?.scope === 'trial'
          ? targetJob.segmentId
          : null;
      if (trialId && (result.plan.ok || !result.plan.activeJobId)) {
        const segIndex = deps.detail.value.segments.findIndex((s) => s.id === trialId);
        const seg = segIndex >= 0 ? deps.detail.value.segments[segIndex] : null;
        if (seg) {
          const lineById = new Map(deps.detail.value.lines.map((l) => [l.id, l]));
          const charById = new Map(deps.detail.value.work.characters.map((c) => [c.id, c]));
          const names = [
            ...new Set(
              seg.lineIds
                .map((id) => lineById.get(id)?.characterId)
                .map((cid) => (cid ? charById.get(cid)?.name : null) || '待确认')
            ),
          ].join(' · ');
          const effects = result.plan.ok ? result.plan.effects : null;
          effectBatch.value = {
            count: effects?.cueCount ?? 0,
            requests: effects?.newRequestCount ?? 0,
            retries: effects?.retryRequestCount ?? 0,
            message: '',
            running: false,
            task: '',
          };
          trialState.value = {
            segment: {
              ...seg,
              number: segIndex + 1,
              names,
              durationSec: Math.max(1, Math.round((seg.estimatedMs ?? 3000) / 1000)),
            },
            forceRerecord: false,
            loading: false,
            submitting: false,
            jobId: result.plan.ok ? result.plan.jobId : '',
            plan: mapPlanToTrialResult(result.plan),
            error: '',
          };
          return;
        }
      }
      await applyEpisodePlanResult(result.plan);
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '恢复制作任务失败，请重试。'));
    } finally {
      deps.isMutating.value = false;
    }
  };

  const handleDismissResumableJob = (): void => {
    resumableProductionJob.value = null;
  };

  const reconnectOnMount = async (): Promise<void> => {
    try {
      const snapshot = await getEpisodesService().getActiveProductionJob(deps.work.value.id, deps.episode.value.id);
      if (
        !snapshot &&
        deps.detail.value.activeProductionJob &&
        !lastSeqByJob.has(deps.detail.value.activeProductionJob.jobId)
      ) {
        await deps.onReload();
      }
      if (!snapshot) return;
      const prevSeq = lastSeqByJob.get(snapshot.jobId) ?? 0;
      if (snapshot.seq <= prevSeq) return;
      lastSeqByJob.set(snapshot.jobId, snapshot.seq);

      if (ACTIVE_PRODUCTION_STATES.has(snapshot.state)) {
        applyActiveSnapshotToUi(snapshot);
      } else if (RESUMABLE_PRODUCTION_STATES.has(snapshot.state)) {
        resumableProductionJob.value = snapshot;
      }
    } catch {
      /* 重连检查失败不影响导演台主视图展示 */
    }
  };

  const subscribeProduceProgress = (): (() => void) =>
    getEpisodesService().onProductionJobEvent((event: ProductionJobEvent) => {
      const snapshot = event.snapshot;
      if (snapshot.scope === 'episode' && tasks.tasks.some((t) => t.id === snapshot.jobId)) return;
      if (snapshot.workId !== deps.work.value.id || snapshot.episodeId !== deps.episode.value.id) return;
      const prevSeq = lastSeqByJob.get(snapshot.jobId) ?? 0;
      if (event.seq <= prevSeq) return;
      lastSeqByJob.set(snapshot.jobId, event.seq);

      if (event.type === 'settled') {
        void handleSettledSnapshot(snapshot, event.detail);
        return;
      }
      applyActiveSnapshotToUi(snapshot);
    });

  watch(
    () => deps.episode.value.mixRev,
    (nextMixRev) => {
      if (nextMixRev !== null && selectedMixRev.value === null) {
        selectedMixRev.value = nextMixRev;
      }
    }
  );

  // 页面卸载仅取消未提交规划与释放本地试听音频，绝不中止主进程中已确认执行的后台制作任务。
  const cleanupProduction = (): void => {
    planVersion++;
    disposeMixAudio();
  };

  return {
    mixes,
    canRemixOnly,
    selectedMix,
    mixAudioPlaying,
    mixAudioLoading,
    mixAudioElapsedSec,
    mixAudioDurationSec,
    isCheckingGenerate,
    effectBatch,
    stopEffects,
    trialState,
    produceState,
    produceProgress,
    resumableProductionJob,
    playingSegmentId,
    goToSounds,
    handleGeneratePrecheck,
    handleRefreshProducePlan,
    handleSkipPendingCuesInProduce,
    handleCancelProduce,
    handleConfirmProduce,
    handleStopProduction,
    handleResumeProduction,
    handleDismissResumableJob,
    handleToggleMixPlay,
    handleSeekMix,
    handleRecovery,
    handleSelectMixVersion,
    handleExportCompleted,
    openSegmentTrial,
    handleRefreshTrialPlan,
    handleCancelTrial,
    handleConfirmTrial,
    handlePlaySegmentTrial,
    subscribeProduceProgress,
    reconnectOnMount,
    cleanupProduction,
  };
};
