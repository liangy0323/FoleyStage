import type { ZIndexController } from '@/types';

let currentZIndex = 0;

/**
 * 全局弹层层级管理器：为弹窗、下拉面板等浮层分配单调递增的相对 z-index。
 */
export const useZIndex = (): ZIndexController => {
  const nextZIndex = (): number => {
    currentZIndex += 1;
    return currentZIndex;
  };

  const getCurrentZIndex = (): number => currentZIndex;

  return {
    nextZIndex,
    getCurrentZIndex,
  };
};
