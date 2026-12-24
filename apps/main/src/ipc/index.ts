import { registerAgentHandlers } from './modules/agent';
import { registerAppHandlers } from './modules/app';
import { registerLibraryHandlers } from './modules/library';
import { registerFileHandlers } from './modules/file';
import { registerSettingsHandlers } from './modules/settings';
import { registerSpeechHandlers } from './modules/speech';
import { registerWindowHandlers } from './modules/window';

/**
 * 应用就绪后注册一次，重建主窗口时沿用现有处理器。
 */
export const registerIpcHandlers = (): void => {
  registerAppHandlers();
  registerWindowHandlers();
  registerFileHandlers();
  const settings = registerSettingsHandlers();
  registerAgentHandlers(settings);
  registerSpeechHandlers(settings);
  registerLibraryHandlers();
};
