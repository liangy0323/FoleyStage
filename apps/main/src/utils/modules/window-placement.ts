import { MAIN_DEFAULT_HEIGHT, MAIN_DEFAULT_WIDTH, MAIN_MIN_HEIGHT, MAIN_MIN_WIDTH } from '@/constants';
import type { WindowArea, WindowPlacement } from '@/types';

const validArea = (value: unknown): value is WindowArea & { maximized?: boolean } => {
  if (!value || typeof value !== 'object') return false;
  const area = value as WindowArea;
  return [area.x, area.y, area.width, area.height].every(Number.isSafeInteger) && area.width > 0 && area.height > 0;
};

/**
 * 将保存的窗口放回与它重叠最多的屏幕，缺失的副屏回退到主屏。坐标均为 DIP。
 */
export const restoreWindowPlacement = (value: unknown, primary: WindowArea, areas: WindowArea[]): WindowPlacement => {
  const saved = validArea(value) ? value : undefined;
  let display = primary;
  let overlap = 0;
  if (saved) {
    for (const area of areas) {
      const width = Math.max(0, Math.min(saved.x + saved.width, area.x + area.width) - Math.max(saved.x, area.x));
      const height = Math.max(0, Math.min(saved.y + saved.height, area.y + area.height) - Math.max(saved.y, area.y));
      if (width * height > overlap) {
        display = area;
        overlap = width * height;
      }
    }
  }
  const minWidth = Math.min(MAIN_MIN_WIDTH, display.width);
  const minHeight = Math.min(MAIN_MIN_HEIGHT, display.height);
  const width = Math.min(display.width, Math.max(minWidth, saved?.width ?? MAIN_DEFAULT_WIDTH));
  const height = Math.min(display.height, Math.max(minHeight, saved?.height ?? MAIN_DEFAULT_HEIGHT));
  const x =
    overlap && saved
      ? Math.max(display.x, Math.min(saved.x, display.x + display.width - width))
      : display.x + Math.round((display.width - width) / 2);
  const y =
    overlap && saved
      ? Math.max(display.y, Math.min(saved.y, display.y + display.height - height))
      : display.y + Math.round((display.height - height) / 2);
  return { x, y, width, height, minWidth, minHeight, maximized: saved?.maximized === true };
};
