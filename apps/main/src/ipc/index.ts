import { registerAppHandlers } from './modules/app';
import { registerFileHandlers } from './modules/file';
import { registerThemeHandlers } from './modules/theme';
import { registerWindowHandlers } from './modules/window';

/**
 * 应用就绪后注册一次，重建主窗口时沿用现有处理器。
 */
export const registerIpcHandlers = (): void => {
  registerAppHandlers();
  registerThemeHandlers();
  registerWindowHandlers();
  registerFileHandlers();
};
