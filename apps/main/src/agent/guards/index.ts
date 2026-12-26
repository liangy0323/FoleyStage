import type { AgentTask } from '@/types';

/**
 * 各类 Agent 任务的单轮输出 Token 与响应文本安全上限（防失控输出，具体预算仍受调用方 budget 约束）。
 */
export const maxOutputTokensForKind = (kind: AgentTask['kind'], format?: AgentTask['planFormat']): number =>
  kind === 'prepare' ? (format === 'performance' ? 22000 : 16384) : kind === 'cleanup' ? 1024 : 12288;

export const maxAnswerLengthForKind = (kind: AgentTask['kind']): number =>
  kind === 'prepare' ? 131072 : kind === 'director' ? 65536 : 32768;

/**
 * 通用讨论与音色整理默认预算规格。
 */
export const defaultBudgetForKind = (
  kind: 'discussion' | 'voice_prompt'
): { steps: number; tools: number; tokens: number; timeout: number } =>
  kind === 'discussion'
    ? { steps: 5, tools: 8, tokens: 96000, timeout: 120000 }
    : { steps: 1, tools: 0, tokens: 32000, timeout: 90000 };
