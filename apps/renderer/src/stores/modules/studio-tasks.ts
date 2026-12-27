import type {
  StudioTaskSnapshot,
  StudioTaskMode,
  StudioTaskControl,
  StartStudioTask,
  ExportMixInput,
} from '@foleystage/shared';
import { toast } from '@/composables';
import { createTaskSounds } from '@/engine/studio-task-audio';
import { extractWorkErrorMessage } from '@/services';
import { desktopBridge } from '@/services/modules/desktop';
import { useWorkbenchStore } from './workbench';

export const jobLabels: Record<StudioTaskMode, string> = {
  prepare: '剧本准备',
  record: '生成配音',
  remix: '更新混音',
  export: '导出成片',
};
export const isPending = (job: StudioTaskSnapshot): boolean =>
  job.status === 'queued' || job.status === 'running' || job.status === 'paused' || job.status === 'stopping';

export const taskClock = (job: StudioTaskSnapshot, now: number): string => {
  const ms = job.elapsedMs + (job.runningSince === null ? 0 : Math.max(0, now - job.runningSince));
  const seconds = Math.floor(ms / 1000);
  return [Math.floor(seconds / 60), seconds % 60].map((n) => String(n).padStart(2, '0')).join(':');
};

/** 唯一的主进程任务订阅。历史快照只还原展示，实时终态才产生提醒。 */
export const useStudioTasksStore = defineStore('studio-tasks', () => {
  const router = useRouter();
  const workbench = useWorkbenchStore();
  const tasks = shallowRef<StudioTaskSnapshot[]>([]);
  const foreground = ref('');
  const exportResult = shallowRef<StudioTaskSnapshot>();
  const exportSettings = new Map<string, ExportMixInput>();
  const settingsFor = (taskId: string) => exportSettings.get(taskId);
  const visible = computed(() => tasks.value.filter((t) => t.id !== foreground.value));
  const notice = shallowRef<StudioTaskSnapshot>();
  const sound = createTaskSounds();
  let subscription: (() => void) | undefined;
  let loading: Promise<void> | undefined;
  const seen = new Map<string, { seq: number; attempt: number }>();
  const activeFor = (workId: string, episodeId: string) =>
    tasks.value.find(
      (t) => t.workId === workId && t.episodeId === episodeId && (isPending(t) || t.status === 'failed')
    );
  const removeIds = (ids: Set<string>) => {
    for (const id of ids) exportSettings.delete(id);
    tasks.value = tasks.value.filter((t) => !ids.has(t.id));
    if (notice.value && ids.has(notice.value.id)) notice.value = undefined;
  };
  const removeEpisode = (workId: string, episodeId: string) => {
    removeIds(new Set(tasks.value.filter((t) => t.workId === workId && t.episodeId === episodeId).map((t) => t.id)));
  };
  const apply = (task: StudioTaskSnapshot, live = false) => {
    const previous = seen.get(task.id);
    const before = tasks.value.find((t) => t.id === task.id);
    const foregroundEvent = task.id === foreground.value;
    if (
      previous &&
      (previous.attempt > task.attempt || (previous.attempt === task.attempt && previous.seq >= task.seq))
    )
      return;
    seen.set(task.id, { attempt: task.attempt, seq: task.seq });
    if (task.status === 'cancelled') {
      tasks.value = tasks.value.filter((t) => t.id !== task.id);
      if (notice.value?.id === task.id) notice.value = undefined;
      if (!foregroundEvent || task.reason === 'REMOVED') exportSettings.delete(task.id);
    } else {
      const index = tasks.value.findIndex((t) => t.id === task.id);
      tasks.value = index < 0 ? [task, ...tasks.value] : tasks.value.map((t) => (t.id === task.id ? task : t));
    }
    if (
      !live ||
      task.reason === 'REMOVED' ||
      before?.status === task.status ||
      !['done', 'failed', 'cancelled', 'paused'].includes(task.status)
    )
      return;
    sound(task);
    if (!foregroundEvent && (task.status === 'done' || task.status === 'failed')) notice.value = task;
    void workbench.syncAfterEpisodeChange(true, task.mode === 'prepare').catch(() => undefined);
  };
  const connect = (): Promise<void> => {
    if (typeof window === 'undefined' || !window.electronAPI?.studioTasks) return Promise.resolve();
    if (loading) return loading;
    const api = desktopBridge().studioTasks;
    subscription ??= api.onChange((task) => apply(task, true));
    loading = api
      .list()
      .then((list) => list.forEach((task) => apply(task)))
      .catch(() => {
        loading = undefined;
        toast.error('读取任务列表失败，请重新打开工作台。');
      });
    return loading;
  };
  const disconnect = () => {
    subscription?.();
    subscription = undefined;
    loading = undefined;
  };
  onScopeDispose(disconnect);

  const start = async (payload: StartStudioTask) => {
    await connect();
    if (payload.mode === 'export') exportSettings.set(payload.input.operationId, payload.input);
    try {
      const result = await desktopBridge().studioTasks.start(payload);
      apply(result);
      return result;
    } catch (error) {
      if (payload.mode === 'export') exportSettings.delete(payload.input.operationId);
      throw error;
    }
  };
  const open = (task: StudioTaskSnapshot, action?: string) => {
    const query: Record<string, string> = {};
    if (action) query.action = action;
    else if (task.status === 'done') {
      if (task.mode === 'export') query.action = 'export-result';
      else if (task.mode === 'prepare') query.action = 'review';
      else query.action = 'listen';
    } else if (task.status === 'failed' && task.mode !== 'prepare') query.action = 'inspect';
    else if (task.status === 'paused' || task.status === 'failed') query.action = 'progress';
    if (query.action) query.task = task.id;
    return router.push({ name: 'episode', params: { dramaId: task.workId, episodeId: task.episodeId }, query });
  };
  const change = async (task: StudioTaskSnapshot, action: StudioTaskControl['action']) => {
    try {
      const result = await desktopBridge().studioTasks.control({ id: task.id, attempt: task.attempt, action });
      apply(result);
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '任务状态更新失败，请刷新后重试。'));
    }
  };
  const pause = (task: StudioTaskSnapshot) => change(task, 'pause');
  const cancel = (task: StudioTaskSnapshot) => change(task, 'cancel');
  const resume = async (task: StudioTaskSnapshot) => {
    if (task.mode === 'record' || task.mode === 'remix') {
      await open(task, task.reason === 'RECEIPT' ? 'inspect' : 'resume');
      return;
    }
    await change(task, 'resume');
  };
  const clearCompleted = async () => {
    try {
      removeIds(new Set(await desktopBridge().studioTasks.clearCompleted()));
    } catch {
      toast.error('未能清除已完成任务。');
    }
  };
  return {
    tasks,
    visible,
    foreground,
    exportResult,
    settingsFor,
    notice,
    activeFor,
    removeEpisode,
    open,
    start,
    pause,
    resume,
    cancel,
    clearCompleted,
    connect,
    disconnect,
  };
});
