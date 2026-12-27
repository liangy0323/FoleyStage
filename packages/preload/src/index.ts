import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { IPC_CHANNELS } from '@foleystage/shared';
import type {
  ActiveWindowCloseGuardReason,
  AgentProgress,
  DirectorDiscussProgress,
  EpisodePrepareProgress,
  EpisodeProduceProgress,
  IpcBridge,
  ProductionJobEvent,
  StudioTaskSnapshot,
  WindowCloseGuardReason,
  WindowState,
} from '@foleystage/shared';

/**
 * 单独订阅或注销时只更新确认能力，保留主进程已有的忙碌状态。
 */
const syncCloseGuard = (reason?: WindowCloseGuardReason): Promise<void> =>
  ipcRenderer.invoke(
    IPC_CHANNELS.WINDOW_SET_CLOSE_GUARD,
    reason,
    ipcRenderer.listenerCount(IPC_CHANNELS.WINDOW_CLOSE_REQUESTED) > 0
  );

/**
 * 订阅接口同步返回注销函数，单独报告同步失败，避免页面卸载时产生未处理的拒绝。
 */
const syncCloseSubscription = (): void => {
  void syncCloseGuard().catch((error: unknown) => console.error('同步关闭确认订阅失败。', error));
};

/**
 * 仅桥接约定好的操作，订阅回调不向页面传递原始事件或发送方。
 */
const bridge: IpcBridge = {
  reportImport: process.argv.includes('--foley-production-log')
    ? (stats) => ipcRenderer.invoke(IPC_CHANNELS.WORKS_IMPORT_METRICS, stats)
    : undefined,
  studioTasks: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.STUDIO_TASKS_LIST),
    start: (task) => ipcRenderer.invoke(IPC_CHANNELS.STUDIO_TASKS_START, task),
    control: (input) => ipcRenderer.invoke(IPC_CHANNELS.STUDIO_TASKS_CONTROL, input),
    clearCompleted: () => ipcRenderer.invoke(IPC_CHANNELS.STUDIO_TASKS_CLEAR),
    onChange(listener) {
      const handler = (_event: Electron.IpcRendererEvent, task: StudioTaskSnapshot) => listener(task);
      ipcRenderer.on(IPC_CHANNELS.STUDIO_TASKS_CHANGE, handler);
      return () => ipcRenderer.off(IPC_CHANNELS.STUDIO_TASKS_CHANGE, handler);
    },
  },
  onTaskStatus(listener) {
    const handler = (_event: Electron.IpcRendererEvent, id: string, message: string) => listener(id, message);
    ipcRenderer.on(IPC_CHANNELS.TASK_STATUS, handler);
    return () => ipcRenderer.off(IPC_CHANNELS.TASK_STATUS, handler);
  },
  library: {
    voices: () => ipcRenderer.invoke(IPC_CHANNELS.LIBRARY_VOICES),
    updateVoice: (...args) => ipcRenderer.invoke(IPC_CHANNELS.LIBRARY_UPDATE_VOICE, ...args),

    deletePersonalVoices: (ids) => ipcRenderer.invoke(IPC_CHANNELS.LIBRARY_DELETE_VOICES, ids),

    stats: () => ipcRenderer.invoke(IPC_CHANNELS.LIBRARY_STATS),
    works: () => ipcRenderer.invoke(IPC_CHANNELS.LIBRARY_WORKS),
    activity: () => ipcRenderer.invoke(IPC_CHANNELS.LIBRARY_ACTIVITY),
  },
  works: {
    configureEngine: (input) => ipcRenderer.invoke(IPC_CHANNELS.WORKS_CONFIGURE_ENGINE, input),
    list: () => ipcRenderer.invoke(IPC_CHANNELS.WORKS_LIST),
    get: (id) => ipcRenderer.invoke(IPC_CHANNELS.WORKS_GET, id),
    create: (input) => ipcRenderer.invoke(IPC_CHANNELS.WORKS_CREATE, input),
    update: (input) => ipcRenderer.invoke(IPC_CHANNELS.WORKS_UPDATE, input),
    delete: (id) => ipcRenderer.invoke(IPC_CHANNELS.WORKS_DELETE, id),
    deleteEpisode: (workId, episodeId) => ipcRenderer.invoke(IPC_CHANNELS.WORKS_DELETE_EPISODE, workId, episodeId),
    saveCharacter: (input) => ipcRenderer.invoke(IPC_CHANNELS.WORKS_SAVE_CHARACTER, input),
    bindCharacterVoice: (input) => ipcRenderer.invoke(IPC_CHANNELS.WORKS_BIND_CHARACTER_VOICE, input),
    deleteCharacter: (input) => ipcRenderer.invoke(IPC_CHANNELS.WORKS_DELETE_CHARACTER, input),
    applyCast: (input) => ipcRenderer.invoke(IPC_CHANNELS.WORKS_APPLY_CAST, input),
    importBook: (input) => ipcRenderer.invoke(IPC_CHANNELS.WORKS_IMPORT_BOOK, input),
    getManuscripts: (workId) => ipcRenderer.invoke(IPC_CHANNELS.WORKS_GET_MANUSCRIPTS, workId),
    confirmBookPlan: (input) => ipcRenderer.invoke(IPC_CHANNELS.WORKS_CONFIRM_BOOK_PLAN, input),
    updateReadingPlan: (input) => ipcRenderer.invoke(IPC_CHANNELS.WORKS_UPDATE_READING_PLAN, input),
    createEpisodeFromPlan: (input) => ipcRenderer.invoke(IPC_CHANNELS.WORKS_CREATE_EPISODE_FROM_PLAN, input),
    researchBook: (input) => ipcRenderer.invoke(IPC_CHANNELS.WORKS_RESEARCH_BOOK, input),
    storyHistory: (workId) => ipcRenderer.invoke(IPC_CHANNELS.WORKS_STORY_HISTORY, workId),
    storyDiscuss: (input) => ipcRenderer.invoke(IPC_CHANNELS.WORKS_STORY_DISCUSS, input),
    storyStop: (input) => ipcRenderer.invoke(IPC_CHANNELS.WORKS_STORY_STOP, input),
    storyAccept: (input) => ipcRenderer.invoke(IPC_CHANNELS.WORKS_STORY_ACCEPT, input),
  },
  openPlayer: (workId, episodeId) => ipcRenderer.invoke(IPC_CHANNELS.PLAYER_OPEN, workId, episodeId),
  episodes: {
    createSingle: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_CREATE_SINGLE, input),
    get: (workId, episodeId) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_GET, workId, episodeId),
    extractCast: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_EXTRACT_CAST, input),
    prepare: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_PREPARE, input),
    stopPrepare: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_STOP_PREPARE, input),
    onPrepareProgress: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, progress: EpisodePrepareProgress) => listener(progress);
      ipcRenderer.on(IPC_CHANNELS.EPISODES_PREPARE_PROGRESS, handler);
      return () => {
        ipcRenderer.off(IPC_CHANNELS.EPISODES_PREPARE_PROGRESS, handler);
      };
    },
    updateLine: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_UPDATE_LINE, input),
    batchAssignSpeaker: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_BATCH_ASSIGN, input),
    reviewSpeakers: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_REVIEW_SPEAKERS, input),
    precheckGenerate: (workId, episodeId) =>
      ipcRenderer.invoke(IPC_CHANNELS.EPISODES_PRECHECK_GENERATE, workId, episodeId),
    directorDiscuss: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_DIRECTOR_DISCUSS, input),
    directorStop: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_DIRECTOR_STOP, input),
    onDirectorProgress: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, progress: DirectorDiscussProgress) => listener(progress);
      ipcRenderer.on(IPC_CHANNELS.EPISODES_DIRECTOR_PROGRESS, handler);
      return () => {
        ipcRenderer.off(IPC_CHANNELS.EPISODES_DIRECTOR_PROGRESS, handler);
      };
    },
    directorAccept: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_DIRECTOR_ACCEPT, input),
    directorUndo: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_DIRECTOR_UNDO, input),

    toggleSegmentBreak: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_TOGGLE_SEGMENT_BREAK, input),
    updateSegmentSound: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_UPDATE_SEGMENT_SOUND, input),
    planSegmentTrial: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_PLAN_SEGMENT_TRIAL, input),
    confirmSegmentTrial: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_CONFIRM_SEGMENT_TRIAL, input),
    cancelTrialQuote: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_CANCEL_TRIAL_QUOTE, input),
    readSegmentAudio: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_SEGMENT_AUDIO, input),
    skipPendingCues: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_SKIP_PENDING_CUES, input),
    planEpisodeProduce: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_PLAN_PRODUCE, input),
    confirmEpisodeProduce: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_CONFIRM_PRODUCE, input),
    cancelProduceQuote: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_CANCEL_PRODUCE_QUOTE, input),
    onProduceProgress: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, progress: EpisodeProduceProgress) => listener(progress);
      ipcRenderer.on(IPC_CHANNELS.EPISODES_PRODUCE_PROGRESS, handler);
      return () => {
        ipcRenderer.off(IPC_CHANNELS.EPISODES_PRODUCE_PROGRESS, handler);
      };
    },
    planProductionJob: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_PLAN_PRODUCTION_JOB, input),
    confirmProductionJob: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_CONFIRM_PRODUCTION_JOB, input),
    cancelProductionJob: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_CANCEL_PRODUCTION_JOB, input),
    stopProductionJob: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_STOP_PRODUCTION_JOB, input),
    getProductionJob: (jobId) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_GET_PRODUCTION_JOB, jobId),
    getActiveProductionJob: (workId, episodeId) =>
      ipcRenderer.invoke(IPC_CHANNELS.EPISODES_GET_ACTIVE_PRODUCTION_JOB, workId, episodeId),
    resumeProductionJob: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_RESUME_PRODUCTION_JOB, input),
    onProductionJobEvent: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, event: ProductionJobEvent) => listener(event);
      ipcRenderer.on(IPC_CHANNELS.EPISODES_PRODUCTION_JOB_EVENT, handler);
      return () => {
        ipcRenderer.off(IPC_CHANNELS.EPISODES_PRODUCTION_JOB_EVENT, handler);
      };
    },
    recover: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_RECOVER, input),
    readDirectorReport: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_DIRECTOR_REPORT, input),
    readMixAudio: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_MIX_AUDIO, input),
    cancelExport: (id) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_CANCEL_EXPORT, id),
    exportMix: (input) => ipcRenderer.invoke(IPC_CHANNELS.EPISODES_EXPORT_MIX, input),
  },
  speech: {
    plan: (...args) => ipcRenderer.invoke(IPC_CHANNELS.SPEECH_PLAN, ...args),
    confirm: (...args) => ipcRenderer.invoke(IPC_CHANNELS.SPEECH_CONFIRM, ...args),
    cancel: (...args) => ipcRenderer.invoke(IPC_CHANNELS.SPEECH_CANCEL, ...args),
    history: (...args) => ipcRenderer.invoke(IPC_CHANNELS.SPEECH_HISTORY, ...args),
    recover: (...args) => ipcRenderer.invoke(IPC_CHANNELS.SPEECH_RECOVER, ...args),
    sample: (...args) => ipcRenderer.invoke(IPC_CHANNELS.SPEECH_SAMPLE, ...args),

    save: (...args) => ipcRenderer.invoke(IPC_CHANNELS.SPEECH_SAVE, ...args),
    cleanupCandidates: (jobIds) => ipcRenderer.invoke(IPC_CHANNELS.SPEECH_CLEANUP_CANDIDATES, jobIds),
  },
  agent: {
    pending: (workId) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_PENDING, workId),
    start: (input) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_START, input),
    resume: (input, attempt) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_RESUME, input, attempt),
    stop: (target) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_STOP, target),
    onProgress: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, progress: AgentProgress) => listener(progress);
      ipcRenderer.on(IPC_CHANNELS.AGENT_PROGRESS, handler);
      return () => {
        ipcRenderer.off(IPC_CHANNELS.AGENT_PROGRESS, handler);
      };
    },
  },
  settings: {
    preflightSpeech: (engine) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_PREFLIGHT_SPEECH, engine),
    inspectLocal: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_INSPECT_LOCAL),
    clearCache: (revision) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_CLEAR_CACHE, revision),
    checkUpdates: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_CHECK_UPDATES),
    read: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_READ),
    apply: (change) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_APPLY, change),
    test: (input) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_TEST, input),
  },

  /**
   * 应用运行时信息
   */
  app: {
    getInfo: () => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_INFO),
  },

  /**
   * 窗口操作
   */
  window: {
    getState: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_GET_STATE),
    /**
     * 只向渲染端传递窗口状态。注销函数通过闭包移除本次订阅注册的包装回调。
     */
    onStateChanged: (listener) => {
      const channel = IPC_CHANNELS.WINDOW_STATE_CHANGED;
      const handler = (_event: Electron.IpcRendererEvent, state: WindowState): void => listener(state);
      ipcRenderer.on(channel, handler);

      return () => {
        ipcRenderer.off(channel, handler);
      };
    },
    minimize: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_MINIMIZE),
    maximize: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_MAXIMIZE),
    toggleAlwaysOnTop: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_TOGGLE_ALWAYS_ON_TOP),
    close: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_CLOSE),
    setCloseGuard: syncCloseGuard,
    /**
     * 订阅忙碌状态下的关闭拦截通知，返回当前订阅的注销函数。
     */
    onCloseRequested: (listener) => {
      const channel = IPC_CHANNELS.WINDOW_CLOSE_REQUESTED;
      const handler = (_event: Electron.IpcRendererEvent, reason: ActiveWindowCloseGuardReason): void =>
        listener(reason);
      ipcRenderer.on(channel, handler);
      syncCloseSubscription();

      return () => {
        ipcRenderer.off(channel, handler);
        syncCloseSubscription();
      };
    },
    confirmClose: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_CONFIRM_CLOSE),
  },

  /**
   * 文件辅助操作
   */
  file: {
    getPathForFile: (file) => webUtils.getPathForFile(file),
    pickOpen: (options) => ipcRenderer.invoke(IPC_CHANNELS.FILE_PICK_OPEN, options),
    pickDirectory: (options) => ipcRenderer.invoke(IPC_CHANNELS.FILE_PICK_DIRECTORY, options),
    pickSave: (options) => ipcRenderer.invoke(IPC_CHANNELS.FILE_PICK_SAVE, options),
    revealInFolder: (filePath) => ipcRenderer.invoke(IPC_CHANNELS.FILE_REVEAL_IN_FOLDER, filePath),
  },
};

if (process.argv.includes('--foley-player')) {
  contextBridge.exposeInMainWorld('foleyPlayer', {
    onListChanged: (handler) => {
      const listener = (_: unknown, list: Parameters<typeof handler>[0]) => handler(list);
      ipcRenderer.on(IPC_CHANNELS.PLAYER_LIST_CHANGED, listener);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.PLAYER_LIST_CHANGED, listener);
    },
    load: (episodeIndex?: number) => ipcRenderer.invoke(IPC_CHANNELS.PLAYER_ACTION, 'load', episodeIndex),
    minimize: () => void ipcRenderer.invoke(IPC_CHANNELS.PLAYER_ACTION, 'minimize'),
    close: () => void ipcRenderer.invoke(IPC_CHANNELS.PLAYER_ACTION, 'close'),
  } satisfies import('@foleystage/shared').PlayerBridge);
} else contextBridge.exposeInMainWorld('electronAPI', bridge);
