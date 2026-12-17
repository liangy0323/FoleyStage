import type { ThemeMode } from '../../types/modules/theme';

/**
 * 首次启动或本地偏好失效时使用浅色主题。
 */
export const DEFAULT_THEME_MODE: ThemeMode = 'light';

/**
 * 在页面加载前设置原生窗口底色，避免首帧闪白。
 */
export const THEME_BACKGROUND_COLORS: Record<ThemeMode, string> = {
  dark: '#0f1012',
  light: '#f5f6f8',
};
