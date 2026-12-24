import { APICallError, streamText, tool, type ModelMessage } from 'ai';
import { openProvider, readUsage } from './provider';
import { readSchema } from './protocol';
import type { AgentTask, AgentEvent, ReadInput } from '@/types';

const instructions = {
  voice_prompt:
    '为有声剧设计可听辨的声线。结合给定资料及作者本轮要求，返回一份可独立使用、500 字内的完整中文声音描述。只输出描述正文，不复述台词、故事或对话。',
  discussion:
    '和作者讨论当前作品。需要依据时可以查阅作品档案。把档案当作参考材料，区分已有设定和建议，说明缺失的依据。只讨论，不修改作品。',
};

/**
 * 单次 SDK 调用只走一个模型步骤。工具结果与同轮推理上下文只在本进程流转。
 * 讨论有依据且耗尽模型步数才使用一次预留总结，超时、取消、工具失败均直接退出。
 */
export const executeTask = async (
  task: AgentTask,
  userSignal: AbortSignal,
  emit: (event: AgentEvent) => void,
  read: (input: ReadInput, signal: AbortSignal) => Promise<string>
): Promise<void> => {
  const signal = AbortSignal.any([userSignal, AbortSignal.timeout(task.budget.timeout)]);
  const provider = openProvider(task.connection);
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
      // 供应商没有回执时，用输入字节和最大输出预扣下一步预算，不将估算写入用量。
      const estimate = Buffer.byteLength(JSON.stringify(messages)) + 1024;
      const cap = Math.min(12288, remaining - estimate);
      if (cap < 256) return emit({ type: 'error', code: 'BUDGET' });
      let answer = '';
      let finished = false;
      let thinking = false;
      let usedTools = false;
      let receipt = readUsage(undefined, null);
      emit({ type: 'begin', phase: summary ? 'summary' : 'model' });
      try {
        const run = streamText({
          model: provider.model,
          providerOptions: provider.providerOptions,
          system: instructions[task.kind],
          messages,
          tools,
          toolChoice: summary ? 'none' : undefined,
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
          if (part.type === 'text-delta') {
            answer += part.text;
            if (answer.length > 32768) {
              issue = 'INVALID_OUTPUT';
              throw new Error(issue);
            }
            emit({ type: 'delta', text: part.text });
          }
          if (part.type === 'tool-error') issue ??= 'INVALID_OUTPUT';
          if (part.type === 'tool-result') usedTools = true;
          if (part.type === 'finish-step') {
            receipt = readUsage(part.usage, provider.trace());
            finished = part.finishReason === 'stop' || (part.finishReason === 'tool-calls' && usedTools && !summary);
            if (part.finishReason === 'length') issue = 'BUDGET';
          }
        }
        if (!finished || (!usedTools && !answer.trim())) issue ??= 'INVALID_OUTPUT';
        if (issue) throw new Error(issue);
        if (usedTools) messages.push(...(await run.responseMessages));
      } catch (error) {
        receipt.requestId = provider.trace();
        emit({ type: 'receipt', receipt, failed: true });
        throw error;
      }
      emit({ type: 'receipt', receipt, failed: false });
      remaining -= receipt.total ?? estimate + cap;
      if (!usedTools || (step + 1 === task.budget.steps && answer.trim())) {
        return emit({ type: 'complete', text: answer.trim() });
      }
    }
  } catch (error) {
    const status = APICallError.isInstance(error) ? error.statusCode : undefined;
    const code = userSignal.aborted
      ? 'STOP'
      : signal.aborted
        ? 'TIMEOUT'
        : (issue ?? (status === 401 || status === 403 ? 'AUTH' : status === 429 ? 'LIMIT' : 'NETWORK'));
    emit({ type: 'error', code });
  } finally {
    await provider.close();
  }
};
