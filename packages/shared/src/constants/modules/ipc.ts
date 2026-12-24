/**
 * IPC 通信通道常量表
 *
 * 主进程、Preload 与渲染进程统一引用该常量，避免硬编码字符串漂移。
 */
export const IPC_CHANNELS = {
  LIBRARY_AUDIO: 'library:audio',
  LIBRARY_VOICES: 'library:voices',
  LIBRARY_UPDATE_VOICE: 'library:update-voice',
  LIBRARY_IMPORT_ASSET: 'library:import-asset',
  LIBRARY_REMOVE_ASSETS: 'library:remove-assets',
  LIBRARY_PACK_STATUS: 'library:pack-status',
  LIBRARY_DELETE_VOICES: 'library:delete-voices',
  LIBRARY_ASSETS: 'library:assets',
  LIBRARY_STATS: 'library:stats',
  LIBRARY_WORKS: 'library:works',
  LIBRARY_ACTIVITY: 'library:activity',
  WORKS_LIST: 'works:list',
  WORKS_GET: 'works:get',
  WORKS_CREATE: 'works:create',
  WORKS_UPDATE: 'works:update',
  WORKS_DELETE: 'works:delete',
  WORKS_SAVE_CHARACTER: 'works:save-character',
  WORKS_BIND_CHARACTER_VOICE: 'works:bind-character-voice',
  WORKS_DELETE_CHARACTER: 'works:delete-character',
  EPISODES_CREATE_SINGLE: 'episodes:create-single',
  EPISODES_GET: 'episodes:get',
  EPISODES_EXTRACT_CAST: 'episodes:extract-cast',
  EPISODES_PREPARE: 'episodes:prepare',
  EPISODES_STOP_PREPARE: 'episodes:stop-prepare',
  EPISODES_PREPARE_PROGRESS: 'episodes:prepare-progress',
  EPISODES_UPDATE_LINE: 'episodes:update-line',
  EPISODES_BATCH_ASSIGN: 'episodes:batch-assign',
  EPISODES_PRECHECK_GENERATE: 'episodes:precheck-generate',
  SPEECH_BUILTINS: 'speech:builtins',
  SPEECH_PLAN: 'speech:plan',
  SPEECH_CONFIRM: 'speech:confirm',
  SPEECH_CANCEL: 'speech:cancel',
  SPEECH_HISTORY: 'speech:history',
  SPEECH_RECOVER: 'speech:recover',
  SPEECH_SAMPLE: 'speech:sample',
  SPEECH_DOWNLOAD_SFX: 'speech:download-sfx',
  SPEECH_SAVE: 'speech:save',
  AGENT_START: 'agent:start',
  AGENT_RESUME: 'agent:resume',
  AGENT_STOP: 'agent:stop',
  AGENT_PROGRESS: 'agent:progress',
  AGENT_PENDING: 'agent:pending',
  SETTINGS_READ: 'settings:read',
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
