import type {
  ConfirmProductionJobInput,
  ExportMixInput,
  StartStudioTask,
  StudioTaskControl,
  StudioTaskSnapshot,
} from '@foleystage/shared';

export interface StudioTaskEntry {
  snapshot: StudioTaskSnapshot;
  output?: ExportMixInput;
  approval?: ConfirmProductionJobInput;
  controller?: AbortController;
  stop?: 'pause' | 'cancel';
}

export interface StudioTaskManager {
  list: () => StudioTaskSnapshot[];
  start: (task: StartStudioTask) => StudioTaskSnapshot;
  control: (input: StudioTaskControl) => StudioTaskSnapshot;
  clearCompleted: () => string[];
  stopByWork: (workId: string) => void;
  removeEpisode: (workId: string, episodeId: string) => void;
  dispose: () => void;
}
