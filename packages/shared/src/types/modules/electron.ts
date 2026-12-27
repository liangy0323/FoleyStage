/**
 * 窗口 IPC 通道。get-state 读取状态，minimize 最小化，maximize 切换最大化，toggle-always-on-top 切换置顶，
 * state-changed 推送窗口状态，close 关闭窗口，set-close-guard / close-requested / confirm-close 协同忙碌关闭保护。
 */
export type WindowChannel =
  | 'window:get-state'
  | 'window:minimize'
  | 'window:maximize'
  | 'window:toggle-always-on-top'
  | 'window:state-changed'
  | 'window:close'
  | 'window:set-close-guard'
  | 'window:close-requested'
  | 'window:confirm-close';

/**
 * 应用信息 IPC 通道。get-info 查询应用和 Electron 的运行时信息。
 */
export type AppChannel = 'app:get-info';

/**
 * 分别用于打开文件、选择目录、选择保存位置和在系统文件管理器中定位文件。
 */
export type FileChannel = 'file:pick-open' | 'file:pick-directory' | 'file:pick-save' | 'file:reveal-in-folder';

/**
 * 作品列表、创建、编辑、永久删除及作品内角色与音色绑定 IPC 通道。
 */
export type WorksChannel =
  | 'works:import-metrics'
  | 'works:list'
  | 'works:get'
  | 'works:create'
  | 'works:update'
  | 'works:configure-engine'
  | 'works:delete'
  | 'works:delete-episode'
  | 'works:save-character'
  | 'works:bind-character-voice'
  | 'works:delete-character'
  | 'works:apply-cast'
  | 'works:import-book'
  | 'works:get-manuscripts'
  | 'works:confirm-book-plan'
  | 'works:update-reading-plan'
  | 'works:create-episode-from-plan'
  | 'works:research-book'
  | 'works:story-history'
  | 'works:story-discuss'
  | 'works:story-stop'
  | 'works:story-accept';

/**
 * 单集创建、选角提取、五步准备与导演台核对 IPC 通道。
 */
export type EpisodesChannel =
  | 'episodes:create-single'
  | 'studio-tasks:list'
  | 'studio-tasks:start'
  | 'studio-tasks:control'
  | 'studio-tasks:clear'
  | 'studio-tasks:change'
  | 'episodes:get'
  | 'episodes:director-report'
  | 'episodes:extract-cast'
  | 'episodes:prepare'
  | 'episodes:stop-prepare'
  | 'episodes:prepare-progress'
  | 'episodes:update-line'
  | 'episodes:batch-assign'
  | 'episodes:review-speakers'
  | 'episodes:precheck-generate'
  | 'episodes:director-discuss'
  | 'episodes:director-stop'
  | 'episodes:director-progress'
  | 'episodes:director-accept'
  | 'episodes:director-undo'
  | 'episodes:toggle-segment-break'
  | 'episodes:update-segment-sound'
  | 'episodes:plan-segment-trial'
  | 'episodes:confirm-segment-trial'
  | 'episodes:cancel-trial-quote'
  | 'episodes:segment-audio'
  | 'episodes:skip-pending-cues'
  | 'episodes:plan-produce'
  | 'episodes:confirm-produce'
  | 'episodes:cancel-produce-quote'
  | 'episodes:produce-progress'
  | 'episodes:plan-production-job'
  | 'episodes:confirm-production-job'
  | 'episodes:cancel-production-job'
  | 'episodes:stop-production-job'
  | 'episodes:get-production-job'
  | 'episodes:get-active-production-job'
  | 'episodes:resume-production-job'
  | 'episodes:production-job-event'
  | 'episodes:player-open'
  | 'episodes:player-list-changed'
  | 'episodes:player-action'
  | 'episodes:mix-audio'
  | 'episodes:recover'
  | 'episodes:export-mix'
  | 'episodes:cancel-export';

/**
 * 主进程与安全桥接层约定的全部通道。
 */
export type IpcChannel =
  | 'library:voices'
  | 'library:update-voice'
  | 'library:delete-voices'
  | 'library:stats'
  | 'library:works'
  | 'library:activity'
  | WorksChannel
  | EpisodesChannel
  | 'speech:plan'
  | 'speech:confirm'
  | 'speech:cancel'
  | 'speech:history'
  | 'speech:recover'
  | 'speech:sample'
  | 'speech:save'
  | 'speech:cleanup-candidates'
  | 'agent:start'
  | 'agent:resume'
  | 'agent:stop'
  | 'agent:progress'
  | 'agent:pending'
  | AppChannel
  | WindowChannel
  | FileChannel
  | 'settings:read'
  | 'settings:preflight-speech'
  | 'settings:apply'
  | 'settings:inspect-local'
  | 'settings:clear-cache'
  | 'settings:check-updates'
  | 'settings:test';

/**
 * 应用运行时基础信息与本机硬件摘要
 */
export interface AppRuntimeInfo {
  /**
   * 应用名称
   */
  name: string;

  /**
   * 应用版本号
   */
  version: string;

  /**
   * 当前 Electron 内核版本
   */
  electronVersion: string;

  /**
   * Chromium 内核版本。
   */
  chromeVersion: string;

  /**
   * Electron 内嵌 Node.js 版本。
   */
  nodeVersion: string;

  /**
   * 当前操作系统平台标识（如 win32 / darwin / linux）
   */
  platform: string;

  /**
   * 当前 CPU 架构标识（如 x64 / arm64）
   */
  arch?: string;

  /**
   * 本机处理器型号名称（已清洗多余空白）
   */
  cpuModel?: string;

  /**
   * 本机逻辑 CPU 核心数
   */
  cpuCores?: number;

  /**
   * 本机物理内存总量（GB，保留一位小数）
   */
  totalMemoryGb?: number;
}

/**
 * 应用信息 API（渲染进程可用）
 */
export interface AppAPI {
  /**
   * 获取当前应用与 Electron 运行时信息
   */
  getInfo: () => Promise<AppRuntimeInfo>;
}

/**
 * 主进程报告的窗口状态，供自定义标题栏同步按钮。
 */
export interface WindowState {
  /**
   * 窗口当前是否已最大化。
   */
  isMaximized: boolean;

  /**
   * 窗口当前是否置顶。
   */
  isAlwaysOnTop: boolean;
}

/**
 * 窗口关闭保护原因：none 为空闲直退，busy 为忙碌时二次确认。
 */
export type WindowCloseGuardReason = 'none' | 'busy';

/**
 * 需要拦截关闭并提示用户确认的活跃任务类型。
 */
export type ActiveWindowCloseGuardReason = Exclude<WindowCloseGuardReason, 'none'>;

/**
 * 窗口操作 API（渲染进程可用）
 */
export interface WindowAPI {
  /**
   * 读取当前主窗口的按钮状态。请求来源无效时拒绝调用。
   */
  getState: () => Promise<WindowState>;

  /**
   * 订阅最大化和置顶状态变更。返回的注销函数只移除本次订阅，调用方应在组件卸载时执行。
   */
  onStateChanged: (listener: (state: WindowState) => void) => () => void;

  /**
   * 最小化当前窗口
   */
  minimize: () => Promise<void>;

  /**
   * 最大化或还原当前窗口
   */
  maximize: () => Promise<void>;

  /**
   * 在普通窗口与置顶窗口之间切换。
   */
  toggleAlwaysOnTop: () => Promise<void>;

  /**
   * 关闭当前窗口
   */
  close: () => Promise<void>;

  /**
   * 向主进程同步当前窗口的高成本任务状态（空闲传 `none`）。
   */
  setCloseGuard: (reason: WindowCloseGuardReason) => Promise<void>;

  /**
   * 订阅主进程在忙碌状态下拦截到的窗口关闭请求。
   */
  onCloseRequested: (listener: (reason: ActiveWindowCloseGuardReason) => void) => () => void;

  /**
   * 用户在二次确认后放行窗口关闭。
   */
  confirmClose: () => Promise<void>;
}

/**
 * 系统文件对话框中的一组可选文件类型。
 */
export interface FileDialogFilter {
  /**
   * 对话框中显示的分类名。
   */
  name: string;
  /**
   * 不带点号的扩展名，星号表示全部文件。
   */
  extensions: string[];
}

/**
 * 选择目录时可指定窗口标题与起始位置。
 */
export interface FilePickDirectoryOptions {
  /**
   * 留空时使用系统默认标题。
   */
  title?: string;
  /**
   * 初始目录或文件路径。
   */
  defaultPath?: string;
}

/**
 * 保存对话框允许限定扩展名。
 */
export interface FilePickSaveOptions extends FilePickDirectoryOptions {
  /**
   * 未指定时允许全部文件类型。
   */
  filters?: FileDialogFilter[];
}

/**
 * 打开文件时默认只允许单选。
 */
export interface FilePickOpenOptions extends FilePickSaveOptions {
  /**
   * 是否允许一次选中多个文件。
   */
  multiSelections?: boolean;
}

/**
 * 打开文件对话框的选择结果。
 */
export interface FilePickOpenResult {
  /**
   * 用户是否取消选择。
   */
  canceled: boolean;
  /**
   * 选中文件的绝对路径，取消时为空数组。
   */
  filePaths: string[];
}

/**
 * 目录选择结果。
 */
export interface FilePickDirectoryResult {
  /**
   * 用户是否取消选择。
   */
  canceled: boolean;
  /**
   * 选中目录的绝对路径，取消时省略。
   */
  directoryPath?: string;
}

/**
 * 保存位置选择结果，不代表文件已写入。
 */
export interface FilePickSaveResult {
  /**
   * 用户是否取消选择。
   */
  canceled: boolean;
  /**
   * 目标文件的绝对路径，取消时省略。
   */
  filePath?: string;
}

/**
 * 文件路径辅助 API（渲染进程可用）
 */
export interface FileAPI {
  /**
   * 获取拖拽 File 对象对应的本地磁盘绝对路径（经 webUtils.getPathForFile）
   */
  getPathForFile: (file: File) => string;
  /**
   * 选择单个或多个文件，不读取文件内容。
   */
  pickOpen: (options?: FilePickOpenOptions) => Promise<FilePickOpenResult>;
  /**
   * 选择一个已有或新建的目录。
   */
  pickDirectory: (options?: FilePickDirectoryOptions) => Promise<FilePickDirectoryResult>;
  /**
   * 选择目标文件名，不执行写入。
   */
  pickSave: (options?: FilePickSaveOptions) => Promise<FilePickSaveResult>;
  /**
   * 请求系统定位已有文件，路径无效时返回 false。
   */
  revealInFolder: (filePath: string) => Promise<boolean>;
}

/**
 * Preload 通过 contextBridge 暴露给渲染进程的完整桥接接口
 */
export interface IpcBridge {
  /** 仅开发版发送导入耗时和计数，不接收文件名或正文。 */
  reportImport?: (stats: {
    operationId: string;
    bytes: number;
    mode: 'book' | 'single';
    readMs: number;
    decodeMs: number;
    parseMs: number;
    chapterCount: number;
    ok: boolean;
  }) => Promise<void>;
  onTaskStatus: (listener: (id: string, message: string) => void) => () => void;
  /**
   * 受限的模型任务与进度订阅。
   */
  agent: import('./agent').AgentAPI;
  /** 千问语音使用单独的授权与回执通道。 */
  library: import('./library').LibraryAPI;
  /** 作品列表、空作品创建、编辑与永久删除。 */
  works: import('./works').WorksAPI;
  /** 单集创建、五步准备与导演台剧本核对。 */
  openPlayer: (workId: string, episodeId: string) => Promise<void>;
  episodes: import('./episodes').EpisodesAPI;
  studioTasks: import('./studio-tasks').StudioTasksAPI;
  speech: import('./speech').SpeechAPI;
  /**
   * 本机模型、语音和应用偏好。
   */
  settings: import('./settings').SettingsAPI;

  /**
   * 应用运行时信息查询
   */
  app: AppAPI;

  /**
   * 主窗口控制
   */
  window: WindowAPI;

  /**
   * 文件路径获取等本地文件辅助能力
   */
  file: FileAPI;
}

/** 播放器只接收本作品的集数、可播放状态和当前集的母带与台词。 */
export interface PlayerTrack {
  workId: string;
  title: string;
  episode: string;
  cover?: string;
  audio: Uint8Array;
  lines: Array<{ text: string; startMs: number }>;
  episodeIndex: number;
  episodes: Array<{ index: number; playable: boolean }>;
}

export interface PlayerBridge {
  onListChanged: (handler: (list: Pick<PlayerTrack, 'episodeIndex' | 'episode' | 'episodes'>) => void) => () => void;
  load: (episodeIndex?: number) => Promise<PlayerTrack>;
  minimize: () => void;
  close: () => void;
}
