import { getEpisodesService } from '@/services';
import { useAppStore, useSettingsStore, useWorkbenchStore } from '@/stores';
import type { EpisodePrepareProgress, EpisodeStudioDetail } from '@foleystage/shared';
import type { StudioPrepareViewState, UseEpisodeStudioReturn } from '@/types';

const createOperationId = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `prep-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

/**
 * 导演台首次准备子逻辑：驱动 5 步准备状态、进度事件订阅、停止与断点续传、缺模型返回自动恢复。
 */
export const useStudioPrepare = (deps: {
  detail: Ref<EpisodeStudioDetail>;
  work: ComputedRef<EpisodeStudioDetail['work']>;
  episode: ComputedRef<EpisodeStudioDetail['episode']>;
  issues: ComputedRef<number[]>;
  onReload: () => Promise<void>;
  locate: (index: number, scrollIntoView?: boolean, quoteTarget?: boolean) => void;
}): Pick<UseEpisodeStudioReturn, 'prepareState' | 'handleStopPrepare' | 'handleRetryPrepare'> & {
  runPrepare: (resume?: { operationId: string; attempt: number }) => Promise<void>;
  subscribePrepareProgress: () => () => void;
  initPrepareOnMount: () => boolean;
  stopPrepareIfRunning: () => void;
} => {
  const route = useRoute();
  const appStore = useAppStore();
  const settingsStore = useSettingsStore();
  const workbenchStore = useWorkbenchStore();

  const prepareState = ref<StudioPrepareViewState | null>(null);
  let activePrepOp = '';
  let activePrepAttempt = 0;

  const runPrepare = async (resume?: { operationId: string; attempt: number }): Promise<void> => {
    const operationId = resume?.operationId ?? createOperationId();
    const nextAttempt = resume ? resume.attempt + 1 : 1;
    activePrepOp = operationId;
    activePrepAttempt = nextAttempt;

    prepareState.value = {
      operationId,
      attempt: nextAttempt,
      stepIndex: 0,
      status: 'running',
      completedChunks: deps.detail.value.pendingPrepareRun?.completedChunks ?? 0,
      totalChunks: deps.detail.value.pendingPrepareRun?.totalChunks ?? null,
      reason: null,
      message: '',
    };

    const result = await getEpisodesService().prepare({
      operationId,
      workId: deps.work.value.id,
      episodeId: deps.episode.value.id,
      resumeAttempt: resume?.attempt,
      compactPlan: !resume && route.query.plan === 'compact',
    });

    if (activePrepOp !== operationId || activePrepAttempt !== nextAttempt) return;

    activePrepOp = '';
    if (result.state === 'succeeded') {
      prepareState.value = null;
      await deps.onReload();
      await workbenchStore.syncAfterEpisodeChange(true, true);
      deps.locate(deps.issues.value[0] ?? 0);
      return;
    }

    prepareState.value = {
      operationId,
      attempt: result.attempt,
      stepIndex: prepareState.value?.stepIndex ?? 0,
      status: result.state === 'stale' ? 'failed' : result.state,
      completedChunks: result.completedChunks,
      totalChunks: result.totalChunks,
      reason: result.reason,
      message: result.message,
    };
    await deps.onReload();
  };

  const handleStopPrepare = async (): Promise<void> => {
    if (!prepareState.value || prepareState.value.status !== 'running') return;
    await getEpisodesService().stopPrepare({
      workId: deps.work.value.id,
      episodeId: deps.episode.value.id,
      operationId: prepareState.value.operationId,
    });
  };

  const handleRetryPrepare = async (): Promise<void> => {
    const pending = deps.detail.value.pendingPrepareRun;
    if (pending && pending.state === 'paused') {
      await runPrepare({ operationId: pending.operationId, attempt: pending.attempt });
    } else if (prepareState.value?.status === 'paused' && prepareState.value.reason !== 'CONFIG') {
      await runPrepare({ operationId: prepareState.value.operationId, attempt: prepareState.value.attempt });
    } else {
      await runPrepare();
    }
  };

  const subscribePrepareProgress = (): (() => void) =>
    getEpisodesService().onPrepareProgress((event: EpisodePrepareProgress) => {
      if (event.workId !== deps.work.value.id || event.episodeId !== deps.episode.value.id) return;
      if (event.operationId !== activePrepOp || event.attempt !== activePrepAttempt) return;
      prepareState.value = {
        operationId: event.operationId,
        attempt: event.attempt,
        stepIndex: event.stepIndex,
        status: event.status,
        completedChunks: event.completedChunks,
        totalChunks: event.totalChunks,
        reason: prepareState.value?.reason ?? null,
        message: event.message ?? '',
        draft: event.draft,
        updatedAt: event.updatedAt,
      };
    });

  const initPrepareOnMount = (): boolean => {
    if (deps.episode.value.scriptRev !== null) return false;
    const pending = deps.detail.value.pendingPrepareRun;
    if (pending && pending.state === 'paused') {
      prepareState.value = {
        operationId: pending.operationId,
        attempt: pending.attempt,
        stepIndex: 0,
        status: 'paused',
        completedChunks: pending.completedChunks,
        totalChunks: pending.totalChunks,
        reason: pending.reasonCode,
        message: pending.message,
      };
    } else {
      void runPrepare();
    }
    return true;
  };

  const stopPrepareIfRunning = (): void => {
    if (prepareState.value?.status === 'running') {
      void getEpisodesService().stopPrepare({
        workId: deps.work.value.id,
        episodeId: deps.episode.value.id,
        operationId: prepareState.value.operationId,
      });
    }
  };

  watch(
    () => appStore.isSettingsOpen,
    (isOpen, wasOpen) => {
      if (
        wasOpen &&
        !isOpen &&
        deps.episode.value.scriptRev === null &&
        prepareState.value?.reason === 'CONFIG' &&
        settingsStore.activeModel?.configured
      ) {
        void runPrepare();
      }
    }
  );

  return {
    prepareState,
    handleStopPrepare,
    handleRetryPrepare,
    runPrepare,
    subscribePrepareProgress,
    initPrepareOnMount,
    stopPrepareIfRunning,
  };
};
