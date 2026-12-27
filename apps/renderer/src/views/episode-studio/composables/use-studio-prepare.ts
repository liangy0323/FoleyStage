import { extractWorkErrorMessage } from '@/services';
import { useStudioTasksStore } from '@/stores/modules/studio-tasks';
import type { EpisodeStudioDetail } from '@foleystage/shared';
import type { StudioPrepareViewState, UseEpisodeStudioReturn } from '@/types';

/** 页内只处理首次入队前的提示。入队后的任务、停止和恢复由全局快照驱动。 */
export const useStudioPrepare = (deps: {
  detail: Ref<EpisodeStudioDetail>;
  work: ComputedRef<EpisodeStudioDetail['work']>;
  episode: ComputedRef<EpisodeStudioDetail['episode']>;
}): Pick<UseEpisodeStudioReturn, 'prepareState' | 'handleStopPrepare' | 'handleRetryPrepare'> & {
  initPrepareOnMount: () => boolean;
} => {
  const tasks = useStudioTasksStore();
  const router = useRouter();
  const prepareState = ref<StudioPrepareViewState | null>(null);
  const current = () => tasks.activeFor(deps.work.value.id, deps.episode.value.id);
  const handleRetryPrepare = async (): Promise<void> => {
    if (prepareState.value?.status === 'running' || current()) return;
    const pending = deps.detail.value.pendingPrepareRun;
    const resume = pending?.state === 'paused' ? pending : undefined;
    const operationId = resume?.operationId ?? crypto.randomUUID();
    prepareState.value = {
      operationId,
      attempt: (resume?.attempt ?? 0) + 1,
      stepIndex: 0,
      status: 'running',
      completedChunks: resume?.completedChunks ?? 0,
      totalChunks: resume?.totalChunks ?? null,
      reason: null,
      message: '正在提交剧本准备任务…',
    };
    try {
      await tasks.start({
        mode: 'prepare',
        input: {
          operationId,
          workId: deps.work.value.id,
          episodeId: deps.episode.value.id,
          resumeAttempt: resume?.attempt,
        },
      });
    } catch (error) {
      prepareState.value = {
        ...prepareState.value,
        status: 'failed',
        message: extractWorkErrorMessage(error, '提交剧本准备任务失败，请重试。'),
      };
    }
  };
  const initPrepareOnMount = (): boolean => {
    if (deps.episode.value.scriptRev !== null) return false;
    if (current()) return true;
    const pending = deps.detail.value.pendingPrepareRun;
    if (pending) {
      prepareState.value = {
        operationId: pending.operationId,
        attempt: pending.attempt,
        stepIndex: 0,
        status: pending.state === 'failed' ? 'failed' : 'paused',
        completedChunks: pending.completedChunks,
        totalChunks: pending.totalChunks,
        reason: pending.reasonCode,
        message: pending.message,
      };
    } else if (!router.options.history.state.historyTraversal) {
      void handleRetryPrepare();
    }
    return true;
  };
  const handleStopPrepare = async (): Promise<void> => {
    const task = current();
    if (task?.mode === 'prepare') await tasks.pause(task);
  };
  return { prepareState, handleRetryPrepare, initPrepareOnMount, handleStopPrepare };
};
