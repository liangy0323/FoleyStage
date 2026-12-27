/**
 * IPC 通信通道常量表
 *
 * 主进程、Preload 与渲染进程统一引用该常量，避免硬编码字符串漂移。
 */
export const IPC_CHANNELS = {
  LIBRARY_VOICES: 'library:voices',
  LIBRARY_UPDATE_VOICE: 'library:update-voice',
  LIBRARY_DELETE_VOICES: 'library:delete-voices',
  LIBRARY_STATS: 'library:stats',
  LIBRARY_WORKS: 'library:works',
  LIBRARY_ACTIVITY: 'library:activity',
  WORKS_LIST: 'works:list',
  WORKS_GET: 'works:get',
  WORKS_CREATE: 'works:create',
  WORKS_UPDATE: 'works:update',
  WORKS_CONFIGURE_ENGINE: 'works:configure-engine',
  WORKS_DELETE: 'works:delete',
  WORKS_DELETE_EPISODE: 'works:delete-episode',
  WORKS_SAVE_CHARACTER: 'works:save-character',
  WORKS_BIND_CHARACTER_VOICE: 'works:bind-character-voice',
  WORKS_DELETE_CHARACTER: 'works:delete-character',
  WORKS_APPLY_CAST: 'works:apply-cast',
  WORKS_IMPORT_BOOK: 'works:import-book',
  WORKS_GET_MANUSCRIPTS: 'works:get-manuscripts',
  WORKS_CONFIRM_BOOK_PLAN: 'works:confirm-book-plan',
  WORKS_UPDATE_READING_PLAN: 'works:update-reading-plan',
  WORKS_CREATE_EPISODE_FROM_PLAN: 'works:create-episode-from-plan',
  WORKS_RESEARCH_BOOK: 'works:research-book',
  WORKS_STORY_HISTORY: 'works:story-history',
  WORKS_STORY_DISCUSS: 'works:story-discuss',
  WORKS_STORY_STOP: 'works:story-stop',
  WORKS_STORY_ACCEPT: 'works:story-accept',
  EPISODES_CREATE_SINGLE: 'episodes:create-single',
  STUDIO_TASKS_LIST: 'studio-tasks:list',
  STUDIO_TASKS_START: 'studio-tasks:start',
  STUDIO_TASKS_CONTROL: 'studio-tasks:control',
  STUDIO_TASKS_CLEAR: 'studio-tasks:clear',
  STUDIO_TASKS_CHANGE: 'studio-tasks:change',
  EPISODES_GET: 'episodes:get',
  EPISODES_EXTRACT_CAST: 'episodes:extract-cast',
  EPISODES_PREPARE: 'episodes:prepare',
  EPISODES_STOP_PREPARE: 'episodes:stop-prepare',
  TASK_STATUS: 'app:task-status',
  EPISODES_PREPARE_PROGRESS: 'episodes:prepare-progress',
  EPISODES_UPDATE_LINE: 'episodes:update-line',
  EPISODES_BATCH_ASSIGN: 'episodes:batch-assign',
  EPISODES_REVIEW_SPEAKERS: 'episodes:review-speakers',
  EPISODES_PRECHECK_GENERATE: 'episodes:precheck-generate',
  EPISODES_DIRECTOR_DISCUSS: 'episodes:director-discuss',
  EPISODES_DIRECTOR_STOP: 'episodes:director-stop',
  EPISODES_DIRECTOR_PROGRESS: 'episodes:director-progress',
  EPISODES_DIRECTOR_ACCEPT: 'episodes:director-accept',
  EPISODES_DIRECTOR_UNDO: 'episodes:director-undo',

  EPISODES_TOGGLE_SEGMENT_BREAK: 'episodes:toggle-segment-break',
  EPISODES_UPDATE_SEGMENT_SOUND: 'episodes:update-segment-sound',
  EPISODES_PLAN_SEGMENT_TRIAL: 'episodes:plan-segment-trial',
  EPISODES_CONFIRM_SEGMENT_TRIAL: 'episodes:confirm-segment-trial',
  EPISODES_CANCEL_TRIAL_QUOTE: 'episodes:cancel-trial-quote',
  EPISODES_SEGMENT_AUDIO: 'episodes:segment-audio',
  EPISODES_SKIP_PENDING_CUES: 'episodes:skip-pending-cues',
  EPISODES_PLAN_PRODUCE: 'episodes:plan-produce',
  EPISODES_CONFIRM_PRODUCE: 'episodes:confirm-produce',
  EPISODES_CANCEL_PRODUCE_QUOTE: 'episodes:cancel-produce-quote',
  EPISODES_PRODUCE_PROGRESS: 'episodes:produce-progress',
  EPISODES_PLAN_PRODUCTION_JOB: 'episodes:plan-production-job',
  EPISODES_CONFIRM_PRODUCTION_JOB: 'episodes:confirm-production-job',
  EPISODES_CANCEL_PRODUCTION_JOB: 'episodes:cancel-production-job',
  EPISODES_STOP_PRODUCTION_JOB: 'episodes:stop-production-job',
  EPISODES_GET_PRODUCTION_JOB: 'episodes:get-production-job',
  EPISODES_GET_ACTIVE_PRODUCTION_JOB: 'episodes:get-active-production-job',
  EPISODES_RESUME_PRODUCTION_JOB: 'episodes:resume-production-job',
  EPISODES_PRODUCTION_JOB_EVENT: 'episodes:production-job-event',
  EPISODES_RECOVER: 'episodes:recover',
  EPISODES_DIRECTOR_REPORT: 'episodes:director-report',
  PLAYER_OPEN: 'episodes:player-open',
  PLAYER_LIST_CHANGED: 'episodes:player-list-changed',
  WORKS_IMPORT_METRICS: 'works:import-metrics',
  PLAYER_ACTION: 'episodes:player-action',
  EPISODES_MIX_AUDIO: 'episodes:mix-audio',
  EPISODES_EXPORT_MIX: 'episodes:export-mix',
  EPISODES_CANCEL_EXPORT: 'episodes:cancel-export',
  SPEECH_PLAN: 'speech:plan',
  SPEECH_CONFIRM: 'speech:confirm',
  SPEECH_CANCEL: 'speech:cancel',
  SPEECH_HISTORY: 'speech:history',
  SPEECH_RECOVER: 'speech:recover',
  SPEECH_SAMPLE: 'speech:sample',

  SPEECH_SAVE: 'speech:save',
  SPEECH_CLEANUP_CANDIDATES: 'speech:cleanup-candidates',
  AGENT_START: 'agent:start',
  AGENT_RESUME: 'agent:resume',
  AGENT_STOP: 'agent:stop',
  AGENT_PROGRESS: 'agent:progress',
  AGENT_PENDING: 'agent:pending',
  SETTINGS_READ: 'settings:read',
  SETTINGS_PREFLIGHT_SPEECH: 'settings:preflight-speech',
  SETTINGS_APPLY: 'settings:apply',
  SETTINGS_INSPECT_LOCAL: 'settings:inspect-local',
  SETTINGS_CLEAR_CACHE: 'settings:clear-cache',
  SETTINGS_CHECK_UPDATES: 'settings:check-updates',
  SETTINGS_TEST: 'settings:test',

  /**
   * 获取应用运行时信息（名称、版本、Electron 版本与平台）
   */
  APP_GET_INFO: 'app:get-info',

  /**
   * 获取当前窗口的最大化和置顶状态。
   */
  WINDOW_GET_STATE: 'window:get-state',

  /**
   * 最小化当前窗口
   */
  WINDOW_MINIMIZE: 'window:minimize',

  /**
   * 切换最大化或还原当前窗口
   */
  WINDOW_MAXIMIZE: 'window:maximize',

  /**
   * 切换当前窗口的置顶状态。
   */
  WINDOW_TOGGLE_ALWAYS_ON_TOP: 'window:toggle-always-on-top',

  /**
   * 向所属渲染进程同步最大化和置顶状态。
   */
  WINDOW_STATE_CHANGED: 'window:state-changed',

  /**
   * 关闭当前窗口
   */
  WINDOW_CLOSE: 'window:close',

  /**
   * 上报当前渲染进程是否存在正在进行的任务，用于关闭窗口前保护
   */
  WINDOW_SET_CLOSE_GUARD: 'window:set-close-guard',

  /**
   * 主进程在忙碌状态拦截关闭后，通知渲染进程弹出退出确认框
   */
  WINDOW_CLOSE_REQUESTED: 'window:close-requested',

  /**
   * 用户确认中断当前忙碌任务并关闭窗口
   */
  WINDOW_CONFIRM_CLOSE: 'window:confirm-close',

  /**
   * 弹出单选或多选文件对话框。
   */
  FILE_PICK_OPEN: 'file:pick-open',
  /**
   * 选择一个目录，允许在对话框中新建目录。
   */
  FILE_PICK_DIRECTORY: 'file:pick-directory',
  /**
   * 选择保存位置，不写入文件。
   */
  FILE_PICK_SAVE: 'file:pick-save',
  /**
   * 在系统文件管理器中定位已有文件。
   */
  FILE_REVEAL_IN_FOLDER: 'file:reveal-in-folder',
} as const;

/**
 * 标识当前应用的端口转发消息，避免与其他窗口消息混淆。
 */
export const PORT_BRIDGE_TAG = '__foleystage_port__' as const;
