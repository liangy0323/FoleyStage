import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import type { LanguageModel, LanguageModelUsage } from 'ai';
import { Agent, ProxyAgent } from 'undici';
import type { AgentTask, Receipt } from '@/types';

const numeric = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

/**
 * 兼容接口有时会将缺失项补为 0，优先取原始回执；不记录 SDK 自产的响应编号。
 */
export const readUsage = (usage: LanguageModelUsage | undefined, requestId: string | null): Receipt => {
  const raw = usage?.raw;
  const google = raw && ('promptTokenCount' in raw || 'candidatesTokenCount' in raw || 'totalTokenCount' in raw);
  const baseInput = numeric(google ? raw.promptTokenCount : (raw?.input_tokens ?? raw?.prompt_tokens));
  const input =
    baseInput === null
      ? null
      : baseInput + (numeric(raw?.cache_read_input_tokens) ?? 0) + (numeric(raw?.cache_creation_input_tokens) ?? 0);
  const candidates = numeric(raw?.candidatesTokenCount);
  const output = google
    ? candidates === null
      ? null
      : candidates + (numeric(raw?.thoughtsTokenCount) ?? 0)
    : numeric(raw?.output_tokens ?? raw?.completion_tokens);
  const total =
    numeric(google ? raw.totalTokenCount : raw?.total_tokens) ??
    (input !== null && output !== null ? input + output : null);
  const details = raw?.output_tokens_details ?? raw?.completion_tokens_details;
  const reasoning = numeric(
    google
      ? raw.thoughtsTokenCount
      : details && typeof details === 'object' && 'reasoning_tokens' in details
        ? details.reasoning_tokens
        : raw?.reasoning_tokens
  );
  return { input, output, reasoning, total, requestId };
};

/**
 * 只对已确认型号覆盖请求。模型默认不伪造档位，开关型不发送强度。
 */
const effortBody = ({ provider, effort }: AgentTask['connection']): Record<string, unknown> => {
  if (!effort || provider === 'custom' || provider === 'ollama' || provider === 'minimax') return {};
  if (effort === 'off' || effort === 'on') return { thinking: { type: effort === 'off' ? 'disabled' : 'enabled' } };
  if (provider === 'kimi') return { reasoning_effort: effort };
  return { thinking: { type: 'enabled' }, reasoning_effort: effort };
};

/**
 * 每次运行独享调度器。禁止重定向携带凭据；只保留可公开的服务商追踪编号。
 */
export const openProvider = (
  config: AgentTask['connection'],
  jsonObject = false
): {
  model: LanguageModel;
  providerOptions?:
    | { google: { thinkingConfig: { thinkingBudget: number } } }
    | { openai: { store: false; reasoningEffort?: string } }
    | { anthropic: { effort: string } };
  trace: () => string | null;
  close: () => Promise<void>;
} => {
  const dispatcher = config.proxyUrl ? new ProxyAgent(config.proxyUrl) : new Agent();
  let trace: string | null = null;
  const send: typeof fetch = async (url, options) => {
    trace = null;
    const init = { ...options, dispatcher, redirect: 'error' as const };
    const response = await fetch(url, init);
    const id =
      response.headers.get('x-request-id') ??
      response.headers.get('request-id') ??
      response.headers.get('x-goog-request-id');
    if (id && /^[\w.:/-]{1,200}$/.test(id)) trace = id;
    return response;
  };
  const common = { trace: () => trace, close: () => dispatcher.destroy() };
  const settings = { baseURL: config.baseUrl, apiKey: config.apiKey, fetch: send };
  if (config.provider === 'openai') {
    return {
      ...common,
      model: createOpenAI(settings).responses(config.model),
      providerOptions: { openai: { store: false, ...(config.effort ? { reasoningEffort: config.effort } : {}) } },
    };
  }
  if (config.provider === 'anthropic') {
    return {
      ...common,
      model: createAnthropic(settings)(config.model),
      providerOptions: config.effort ? { anthropic: { effort: config.effort } } : undefined,
    };
  }
  const google = config.provider === 'gemini';
  const baseURL =
    config.provider === 'ollama' && !config.baseUrl.endsWith('/v1') ? config.baseUrl + '/v1' : config.baseUrl;
  const model = google
    ? createGoogleGenerativeAI({ baseURL: baseURL.replace(/\/openai$/, ''), apiKey: config.apiKey, fetch: send })(
        config.model
      )
    : createOpenAICompatible({
        name: config.provider,
        apiKey: config.apiKey || undefined,
        baseURL,
        fetch: send,
        includeUsage: true,
        transformRequestBody: (body) => ({
          ...body,
          ...effortBody(config),
          ...(jsonObject && config.provider === 'deepseek' ? { response_format: { type: 'json_object' } } : {}),
        }),
      }).chatModel(config.model);
  const budget = config.effort === 'high' ? 8192 : config.effort === 'medium' ? 4096 : 1024;
  const providerOptions =
    google && config.effort ? { google: { thinkingConfig: { thinkingBudget: budget } } } : undefined;
  return { model, providerOptions, ...common };
};
