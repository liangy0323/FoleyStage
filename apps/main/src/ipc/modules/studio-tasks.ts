import { IPC_CHANNELS } from '@foleystage/shared';
import type { StartStudioTask, StudioTaskControl } from '@foleystage/shared';
import { getMainWindow } from '@/infrastructure/window/window-manager';
import { getDatabase } from '@/infrastructure/database';
import { createStudioTaskManager } from '@/modules/studio-tasks';
import type { EpisodesMainService, StudioTaskManager } from '@/types';
import { handleRendererRequest } from '../renderer';

export const registerStudioTaskHandlers = (episodes: EpisodesMainService): StudioTaskManager => {
  const tasks = createStudioTaskManager(getDatabase(), episodes, (snapshot) => {
    const win = getMainWindow();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
    win.webContents.send(IPC_CHANNELS.STUDIO_TASKS_CHANGE, snapshot);
  });
  handleRendererRequest(IPC_CHANNELS.STUDIO_TASKS_LIST, () => tasks.list());
  handleRendererRequest(IPC_CHANNELS.STUDIO_TASKS_START, (_win, task: StartStudioTask) => tasks.start(task));
  handleRendererRequest(IPC_CHANNELS.STUDIO_TASKS_CONTROL, (_win, input: StudioTaskControl) => tasks.control(input));
  handleRendererRequest(IPC_CHANNELS.STUDIO_TASKS_CLEAR, () => tasks.clearCompleted());
  return tasks;
};
