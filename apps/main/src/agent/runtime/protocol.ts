import { z } from 'zod';
import type { AgentRequest } from '@foleystage/shared';
import { readSchema } from '../tools';

const id = z.string().trim().min(1).max(160);
const count = z.int().nonnegative();
const effort = z.enum(['off', 'on', 'low', 'medium', 'high', 'xhigh', 'max']).nullable();
const selection = { providerId: id, model: id, effort };
const base = { ...selection, operationId: z.uuid(), request: z.string().trim().min(1).max(4000) };

/**
 * 页面只能提交业务目标，不能传系统指令、工具名、任意消息历史或网络配置。
 */
export const requestSchema: z.ZodType<AgentRequest> = z.discriminatedUnion('kind', [
  z.strictObject({ ...base, kind: z.literal('discussion'), workId: id }),
  z.strictObject({
    ...base,
    kind: z.literal('voice_prompt'),
    name: z.string().max(256),
    gender: id,
    age: id,
    preview: z.string().max(1000),
    draft: z.string().max(8192),
    roleDraft: z
      .strictObject({
        workId: id.optional(),
        title: z.string().max(256),
        profile: z.string().max(500),
        evidence: z.string().max(400),
        outline: z.string().max(2500),
      })
      .optional(),
    character: z.strictObject({ workId: id, id }).optional(),
  }),
]);

/**
 * 轮次必须显式指定，停止时不能猜测当前执行者。
 */
export const refSchema = z.strictObject({ operationId: base.operationId, attempt: z.int().positive() });

/**
 * 进程间只发送当前轮次需要的连接信息，默认档不向服务商传任何覆盖值。
 */
export const commandSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('start'),
    connection: z.strictObject({
      provider: z.enum([
        'deepseek',
        'kimi',
        'doubao',
        'glm',
        'minimax',
        'gemini',
        'openai',
        'anthropic',
        'ollama',
        'custom',
      ]),
      model: id,
      effort,
      baseUrl: z.url(),
      apiKey: z.string(),
      proxyUrl: z.url().nullable(),
    }),
    kind: z.enum([
      'discussion',
      'voice_prompt',
      'cast',
      'cleanup',
      'prepare',
      'director',
      'research',
      'story_profile',
      'story',
    ]),
    planFormat: z.enum(['full', 'indexed_script', 'compact', 'performance']).optional(),
    promptVersion: z.string().max(80).optional(),
    context: z.string().max(128000),
    budget: z.strictObject({
      steps: count.min(1).max(12),
      tools: count.max(16),
      tokens: count.min(256).max(200000),
      timeout: count.min(1).max(600000),
    }),
  }),
  z.strictObject({ type: z.literal('stop') }),
  z.strictObject({ type: z.literal('data'), seq: count, content: z.string().max(32000) }),
]);

/**
 * 只接受供应商实报的计数，缺失值保留为空。
 */
export const receiptSchema = z.strictObject({
  reasoning: count.nullable().optional(),
  visibleChars: count.optional(),
  finishReason: z
    .enum(['stop', 'length', 'content-filter', 'tool-calls', 'error', 'other', 'unknown', 'interrupted'])
    .optional(),
  outputLimit: z.boolean().optional(),
  input: count.nullable(),
  output: count.nullable(),
  total: count.nullable(),
  requestId: z
    .string()
    .regex(/^[\w.:/-]{1,200}$/)
    .nullable(),
});

/**
 * 主进程对工作进程输出再次校验。失败原因使用白名单，拒绝透传 SDK 异常。
 */
export const eventSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('begin'), phase: z.enum(['model', 'summary']), outputBudget: count.optional() }),
  z.strictObject({ type: z.literal('thinking') }),
  z.strictObject({ type: z.literal('delta'), text: z.string().max(131072) }),
  z.strictObject({ type: z.literal('read'), seq: count, input: readSchema }),
  z.strictObject({ type: z.literal('receipt'), receipt: receiptSchema, failed: z.boolean() }),
  z.strictObject({ type: z.literal('complete'), text: z.string().trim().min(1).max(131072) }),
  z.strictObject({
    type: z.literal('error'),
    code: z.enum([
      'TIMEOUT',
      'STOP',
      'BUDGET',
      'NETWORK',
      'INVALID_OUTPUT',
      'REPEATED_TOOL',
      'CONFIG',
      'AUTH',
      'LIMIT',
    ]),
  }),
]);
