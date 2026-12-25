import type { PerformanceGuideValidationSummary } from '@/types';

export const PERFORMANCE_GUIDE_VERSION = 'performance-guide@1.0.0';

const GENERIC_DIRECTIONS = new Set(['平静', '正常', '普通', '默认', '无', '正常读', '自然', '平淡', '朗读']);

/**
 * 演播指导与接话关系的核心提示词约束，供剧本规划与导演台共用。
 */
export const PERFORMANCE_DIRECTION_RULES =
  '每句必须给出具体、演员可执行的演播指导 direction（写明听见了什么、说给谁、节奏、停顿、重音或收声方式），不要用“平静”“正常”等空泛标签替代。为每场写清 listener、context、turningPoint 与 direction。';

/**
 * 判断演播指导是否空泛不可执行（禁止将“平静”“正常”等空词作为有效指导或提案）。
 */
export const isWeakDirection = (direction: string | null | undefined): boolean => {
  const clean = direction?.trim() ?? '';
  return clean.length < 3 || GENERIC_DIRECTIONS.has(clean);
};

/**
 * 校验一组台词的演播指导可执行性。
 */
export const validateLineDeliveries = (
  lines: ReadonlyArray<{ id: string; direction: string | null | undefined }>
): PerformanceGuideValidationSummary => {
  const weakLineIds: string[] = [];
  for (const line of lines) {
    if (isWeakDirection(line.direction)) weakLineIds.push(line.id);
  }
  return {
    total: lines.length,
    weakLineIds,
    ok: weakLineIds.length === 0,
  };
};

export const performanceGuideRegressionSample = {
  description: '识别空泛指导并放行具体可执行的演播指导',
  validDirection: '听见身后脚步后猛地停顿半拍，压低声音冲门缝方向反问，尾音收紧',
  weakDirections: ['平静', '正常', '无', ''],
};
