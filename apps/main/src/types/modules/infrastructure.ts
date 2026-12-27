import type { DatabaseSync } from 'node:sqlite';
import type { LibraryAPI, WorksAPI } from '@foleystage/shared';
import type { EpisodesMainService } from './episodes';

/**
 * 进程内后台任务的运行生命周期状态
 */
export type JobStatus = 'running' | 'stopping' | 'completed' | 'killed' | 'failed';

/**
 * 后台任务的只读状态快照（按单调序号推进，供页面重连与去重消费）
 */
export interface JobSnapshot<TMeta = Record<string, unknown>> {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly ownerKey: string | null;
  readonly status: JobStatus;
  readonly seq: number;
  readonly progress: string;
  readonly detail: string | null;
  readonly meta: TMeta | null;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly finishedAt: number | null;
}

/**
 * 后台任务事件流条目
 */
export interface JobEventRecord<TMeta = Record<string, unknown>> {
  readonly type: 'registered' | 'progress' | 'stopping' | 'settled';
  readonly seq: number;
  readonly job: JobSnapshot<TMeta>;
}

/**
 * 暴露给任务执行函数的进度写入句柄
 */
export interface JobHandle<TMeta = Record<string, unknown>> {
  readonly id: string;
  updateProgress: (progress: string, meta?: TMeta) => void;
}

/**
 * 后台任务终态返回结构
 */
export interface JobRunnerOutcome {
  status: 'completed' | 'killed' | 'failed';
  detail?: string;
}

/**
 * 向主进程 JobRegistry 注册一项后台任务所需的完整规格
 */
export interface JobSpec<TMeta = Record<string, unknown>> {
  id?: string;
  kind: string;
  label: string;
  ownerKey?: string;
  meta?: TMeta;
  run: (handle: JobHandle<TMeta>, signal: AbortSignal) => Promise<JobRunnerOutcome | void>;
}

/**
 * 进程内统一后台任务注册表公开契约（仅管生命周期、进度序号与取消，不涉具体业务授权）
 */
export interface JobRegistryService {
  start: <TMeta = Record<string, unknown>>(spec: JobSpec<TMeta>) => JobSnapshot<TMeta>;
  get: <TMeta = Record<string, unknown>>(id: string) => JobSnapshot<TMeta> | null;
  list: (filter?: { kind?: string; ownerKey?: string; activeOnly?: boolean }) => JobSnapshot[];
  findActiveByOwner: (ownerKey: string, kind?: string) => JobSnapshot | null;
  cancel: (id: string, reason?: string) => boolean;
  cancelByOwner: (ownerKey: string, reason?: string) => number;
  subscribe: (
    filter: { id?: string; ownerKey?: string; kind?: string },
    listener: (event: JobEventRecord) => void
  ) => () => void;
  dispose: () => void;
}

/**
 * 脱敏结构化诊断日志条目（禁止写入密钥、原稿正文、签名链接或音频字节）
 */
export interface DiagnosticLogEntry {
  readonly timestamp: number;
  readonly scope: string;
  readonly event: string;
  readonly durationMs?: number;
  readonly meta?: Record<string, string | number | boolean | null>;
}

/** 本地调试跟踪只在主进程异步调用范围中传递。 */
export interface ProductionTraceContext {
  traceId: string;
  workId?: string;
  episodeId?: string;
}

export type ProductionLogFields = NonNullable<DiagnosticLogEntry['meta']>;

/**
 * 主进程统一依赖装配容器公开接口
 */
export interface MainContainer {
  readonly db: DatabaseSync;
  readonly jobs: JobRegistryService;
  readonly settings: import('@/modules/settings').SettingsService;
  readonly speech: import('@/modules/voices').SpeechService;
  readonly library: LibraryAPI;
  readonly works: WorksAPI;
  readonly episodes: EpisodesMainService;
  readonly stopByWork: (workId: string) => void;
  readonly dispose: () => void;
}
