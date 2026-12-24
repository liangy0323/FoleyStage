import type { CSSProperties, InjectionKey } from 'vue';

import type { ScrollbarBarConfig, ScrollbarContext } from '@/types';

/**
 * 滚动条轨道两端留白总像素（上 2px + 下 2px）
 */
export const SCROLLBAR_GAP = 4;

/**
 * 垂直与水平滚动条的属性映射表
 */
export const BAR_MAP = {
  vertical: {
    offset: 'offsetHeight',
    scroll: 'scrollTop',
    scrollSize: 'scrollHeight',
    size: 'height',
    key: 'vertical',
    axis: 'Y',
    client: 'clientY',
    direction: 'top',
  },
  horizontal: {
    offset: 'offsetWidth',
    scroll: 'scrollLeft',
    scrollSize: 'scrollWidth',
    size: 'width',
    key: 'horizontal',
    axis: 'X',
    client: 'clientX',
    direction: 'left',
  },
} as const;

/**
 * 滚动条上下文注入键
 */
export const SCROLLBAR_CONTEXT_KEY: InjectionKey<ScrollbarContext> = Symbol('base-scrollbar-context');

/**
 * 将数字或带单位字符串规范化为 CSS 尺寸值
 */
export const formatCssUnit = (value?: string | number): string => {
  if (value === undefined || value === null || value === '') {
    return '';
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? `${value}px` : '';
  }

  return /^\d+(\.\d+)?$/.test(value.trim()) ? `${value.trim()}px` : value;
};

/**
 * 生成滑块尺寸与位移的内联样式
 */
export const renderThumbStyle = (size: string, move: number, bar: ScrollbarBarConfig): CSSProperties => ({
  [bar.size]: size,
  transform: `translate${bar.axis}(${move}%)`,
});
