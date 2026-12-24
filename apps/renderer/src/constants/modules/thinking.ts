import type { ThinkingEffort } from '@foleystage/shared';

/**
 * 思考强度枚举的界面中文展示文案（仅用于渲染展示，能力档位统一来自共享 getThinkingCapability）
 */
export const THINKING_EFFORT_LABELS: Readonly<Record<ThinkingEffort, string>> = {
  off: '关闭',
  on: '开启',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最高',
};
