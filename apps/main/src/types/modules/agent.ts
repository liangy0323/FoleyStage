import type { z } from 'zod';
import type { commandSchema, eventSchema, receiptSchema, readSchema } from '@/agent/protocol';

/**
 * 每个执行进程只承担一个任务轮次，宿主通过进程身份关联操作编号。
 */
export type AgentTask = Extract<z.infer<typeof commandSchema>, { type: 'start' }>;
/**
 * 执行进程发出的受控事件。
 */
export type AgentEvent = z.infer<typeof eventSchema>;
/**
 * 服务商实际回执的用量与追踪编号。
 */
export type Receipt = z.infer<typeof receiptSchema>;
/**
 * 只读工具允许访问的档案分区和页码。
 */
export type ReadInput = z.infer<typeof readSchema>;
