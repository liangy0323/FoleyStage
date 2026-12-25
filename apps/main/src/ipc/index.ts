import { registerAgentHandlers } from './modules/agent';
import { registerAppHandlers } from './modules/app';
import { registerEpisodesHandlers } from './modules/episodes';
import { registerLibraryHandlers } from './modules/library';
import { registerFileHandlers } from './modules/file';
import { registerSettingsHandlers } from './modules/settings';
import { registerSpeechHandlers } from './modules/speech';
import { registerWindowHandlers } from './modules/window';
import { registerWorksHandlers } from './modules/works';

/**
 * 应用就绪后注册一次，重建主窗口时沿用现有处理器。
 */
export const registerIpcHandlers = (): void => {
  registerAppHandlers();
  registerWindowHandlers();
  registerFileHandlers();
  const settings = registerSettingsHandlers();
  const agent = registerAgentHandlers(settings);
  const episodes = registerEpisodesHandlers(settings);
  registerSpeechHandlers(settings);
  registerLibraryHandlers(settings);
  registerWorksHandlers({
    settings,
    cancelWorkRuns: (workId) => {
      agent.stopByWork(workId);
      episodes.stopByWork(workId);
    },
  });
};
