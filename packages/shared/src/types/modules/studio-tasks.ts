import type {
  ConfirmProductionJobInput,
  EpisodePrepareProgress,
  ExportMixInput,
  PrepareEpisodeInput,
  ProductionJobSnapshot,
} from './episodes';

export type StudioTaskMode = 'prepare' | 'record' | 'remix' | 'export';
export type StudioTaskStatus = 'queued' | 'running' | 'stopping' | 'paused' | 'done' | 'failed' | 'cancelled';

/** 所有启动参数均由主进程重新校验。配音只接受已明确确认的报价编号。 */
export type StartStudioTask =
  | { mode: 'prepare'; input: PrepareEpisodeInput }
  | { mode: 'record' | 'remix'; input: ConfirmProductionJobInput }
  | { mode: 'export'; input: ExportMixInput & { operationId: string } };

export interface StudioTaskSnapshot {
  id: string;
  workId: string;
  episodeId: string;
  title: string;
  mode: StudioTaskMode;
  status: StudioTaskStatus;
  attempt: number;
  seq: number;
  createdAtMs: number;
  updatedAtMs: number;
  runningSince: number | null;
  elapsedMs: number;
  percent: number | null;
  step: string;
  reason?: string;
  locked?: boolean;
  /** 已结束的失败轮次不能复用导演操作编号。重试保留任务编号，续跑保留断点编号。 */
  prepareOperationId?: string;
  prepare?: EpisodePrepareProgress;
  production?: ProductionJobSnapshot;
  exportSteps?: string[];
  exportTotal?: number;
  exportId?: string;
  mixRev?: number;
  scriptRev?: number;
  flaggedCount?: number;
}

export interface StudioTaskControl {
  id: string;
  attempt: number;
  action: 'pause' | 'resume' | 'cancel';
}

export interface StudioTasksAPI {
  list: () => Promise<StudioTaskSnapshot[]>;
  start: (task: StartStudioTask) => Promise<StudioTaskSnapshot>;
  control: (input: StudioTaskControl) => Promise<StudioTaskSnapshot>;
  clearCompleted: () => Promise<string[]>;
  onChange: (listener: (task: StudioTaskSnapshot) => void) => () => void;
}
