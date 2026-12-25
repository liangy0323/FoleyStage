import { app } from 'electron';
import { createMainContainer } from '@/bootstrap/container';
import type { MainContainer } from '@/types';
import { registerAgentHandlers } from './modules/agent';
import { registerAppHandlers } from './modules/app';
import { registerEpisodesHandlers } from './modules/episodes';
import { registerFileHandlers } from './modules/file';
import { registerLibraryHandlers } from './modules/library';
import { registerSettingsHandlers } from './modules/settings';
import { registerSpeechHandlers } from './modules/speech';
import { registerWindowHandlers } from './modules/window';
import { registerWorksHandlers } from './modules/works';

/**
 * 应用就绪后注册一次，通过统一 MainContainer 装配所有业务模块，重建主窗口时沿用现有服务与处理器。
 */
export const registerIpcHandlers = (): MainContainer => {
  const stopByWorkCallbacks: Array<(workId: string) => void> = [];
  const container = createMainContainer({
    onStopByWork: (workId) => {
      for (const stop of stopByWorkCallbacks) stop(workId);
    },
  });

  registerAppHandlers();
  registerWindowHandlers();
  registerFileHandlers();
  registerSettingsHandlers(container.settings);
  const agent = registerAgentHandlers(container.settings);
  stopByWorkCallbacks.push(agent.stopByWork);
  registerEpisodesHandlers(container.episodes);
  registerSpeechHandlers(container.speech);
  registerLibraryHandlers(container.library);
  registerWorksHandlers(container.works);

  app.once('before-quit', () => {
    container.dispose();
  });

  return container;
};
