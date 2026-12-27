import { APICallError, streamText, tool, type ModelMessage } from 'ai';
import { maxAnswerLengthForKind, maxOutputTokensForKind } from '../guards';
import { resolvePromptForTask } from '../prompts';
import { openProvider, readUsage } from '../providers';
import { readSchema } from '../tools';
import type { AgentTask, AgentEvent, ReadInput } from '@/types';

const requestErrorCode = (error: unknown): Extract<AgentEvent, { type: 'error' }>['code'] => {
  const status = APICallError.isInstance(error) ? error.statusCode : undefined;
  if (status === 401 || status === 403) return 'AUTH';
  if (status === 429) return 'LIMIT';
  if (status === 400 || status === 404 || status === 422) return 'CONFIG';
  return 'NETWORK';
};

/**
 * 单次 SDK 调用只走一个模型步骤。工具结果与同轮推理上下文只在本进程流转。
 * 系统提示词完全由显式 task.kind 与 task.planFormat 解析，绝不检查 JSON 字符串前缀。
 * 讨论有依据且耗尽模型步数才使用一次预留总结，超时、取消、工具失败均直接退出。
 */
export const executeTask = async (
  task: AgentTask,
  userSignal: AbortSignal,
  emit: (event: AgentEvent) => void,
  read: (input: ReadInput, signal: AbortSignal) => Promise<string>
): Promise<void> => {
  const signal = AbortSignal.any([userSignal, AbortSignal.timeout(task.budget.timeout)]);
  const jsonObject = task.kind !== 'discussion' && task.kind !== 'voice_prompt';
  const provider = openProvider(task.connection, jsonObject);
  const resolvedPrompt = resolvePromptForTask(task.kind, { planFormat: task.planFormat });
  const system = resolvedPrompt.systemPrompt;
  const messages: ModelMessage[] = [{ role: 'user', content: task.context }];
  const seen = new Set<string>();
  let evidence = false;
  let summarizing = false;
  let remaining = task.budget.tokens;
  let issue: Extract<AgentEvent, { type: 'error' }>['code'] | undefined;
  const tools =
    task.kind === 'discussion'
      ? {
          readWork: tool({
            description: '按页查阅本剧已采纳的大纲 outline 或角色资料 cast，从第 0 页开始。',
            inputSchema: readSchema,
            execute: async (input) => {
              signal.throwIfAborted();
              const key = input.section + '/' + input.page;
              if (summarizing) issue = 'INVALID_OUTPUT';
              else if (seen.has(key)) issue = 'REPEATED_TOOL';
              else if (seen.size >= task.budget.tools) issue = 'BUDGET';
              if (issue) throw new Error(issue);
              seen.add(key);
              const content = await read(input, signal);
              if (content.trim()) evidence = true;
              return content || '此页没有可用资料';
            },
          }),
        }
      : undefined;
  try {
    for (let step = 0; step <= task.budget.steps; step++) {
      signal.throwIfAborted();
      const summary = step === task.budget.steps;
      summarizing = summary;
      if (summary && (!tools || !evidence)) return emit({ type: 'error', code: 'BUDGET' });
      const estimate = Buffer.byteLength(JSON.stringify(messages)) + 1024;
      const maxCap = maxOutputTokensForKind(task.kind, task.planFormat);
      const cap = Math.min(maxCap, remaining - estimate);
      if (cap < 256) return emit({ type: 'error', code: 'BUDGET' });
      const answerLimit = maxAnswerLengthForKind(task.kind);
      let answer = '';
      let finished = false;
      let thinking = false;
      let usedTools = false;
      let receipt = readUsage(undefined, null);
      emit({ type: 'begin', phase: summary ? 'summary' : 'model', outputBudget: cap });
      try {
        const omitTools = summary && task.connection.provider === 'glm';
        const commentary = new Set<string>();
        const run = streamText({
          model: provider.model,
          providerOptions: provider.providerOptions,
          system,
          messages,
          tools: omitTools ? undefined : tools,
          toolChoice: summary && !omitTools ? 'none' : undefined,
          abortSignal: signal,
          maxRetries: 0,
          maxOutputTokens: cap,
          onError: () => {
            /* 错误由下方事件循环统一脱敏 */
          },
        });
        for await (const part of run.fullStream) {
          signal.throwIfAborted();
          if (part.type === 'error') throw part.error;
          if (part.type === 'abort') throw new Error('abort');
          if (part.type === 'reasoning-delta' && !thinking) {
            thinking = true;
            emit({ type: 'thinking' });
          }
          // Responses 一步内可能先输出进度说明再输出最终消息，前者不能拼进 JSON。
          if (part.type === 'text-start' && part.providerMetadata?.openai?.phase === 'commentary')
            commentary.add(part.id);
          if (part.type === 'text-delta' && !commentary.has(part.id)) {
            answer += part.text;
            if (answer.length > answerLimit) {
              issue = 'INVALID_OUTPUT';
              throw new Error(issue);
            }
            emit({ type: 'delta', text: part.text });
          }
          if (part.type === 'tool-error') issue ??= 'INVALID_OUTPUT';
          if (part.type === 'tool-result') usedTools = true;
          if (part.type === 'finish-step') {
            receipt = readUsage(part.usage, provider.trace());
            receipt.finishReason = part.finishReason;
            finished = part.finishReason === 'stop' || (part.finishReason === 'tool-calls' && usedTools && !summary);
            if (part.finishReason === 'length') {
              receipt.outputLimit = true;
              issue = 'BUDGET';
            }
          }
        }
        if (!finished || (!usedTools && !answer.trim())) issue ??= 'INVALID_OUTPUT';
        if (issue) throw new Error(issue);
        if (usedTools) messages.push(...(await run.responseMessages));
      } catch (error) {
        receipt.visibleChars = Array.from(answer).length;
        receipt.requestId = provider.trace();
        emit({ type: 'receipt', receipt, failed: true });
        throw error;
      }
      receipt.visibleChars = Array.from(answer).length;
      emit({ type: 'receipt', receipt, failed: false });
      remaining -= receipt.total ?? estimate + cap;
      if (!usedTools) {
        return emit({ type: 'complete', text: answer.trim() });
      }
    }
  } catch (error) {
    const code = userSignal.aborted ? 'STOP' : signal.aborted ? 'TIMEOUT' : (issue ?? requestErrorCode(error));
    emit({ type: 'error', code });
  } finally {
    await provider.close();
  }
};
