import type { AgentProgress, AgentRequest } from '@foleystage/shared';

const errors: Record<string, string> = {
  CONFIG: '请检查聊天模型 ID、接口地址、密钥及参数设置。',
  AUTH: '模型鉴权失败，请检查 API Key。',
  MODEL_CHANGED: '模型或思考档位已变更，请重试。',
  NETWORK: '模型请求失败，请检查网络、模型和接口地址。',
  LIMIT: '模型服务繁忙或超出额度，请稍后重试。',
  TIMEOUT: '等待模型响应超时，请重试。',
  INVALID_OUTPUT: '没有收到完整的模型回复，请重试。',
  BUDGET: '已达到本轮生成上限，请精简要求后重试。',
  PROCESS_EXIT: 'AI 执行进程意外退出，请重试。',
  STALE: '角色或作品资料已更新，请重新打开。',
};

/**
 * 先订阅后发起，避免丢失首段。取消和卸载时只影响此次操作。
 */
export const runVoicePrompt = async (
  input: Extract<AgentRequest, { kind: 'voice_prompt' }>,
  signal: AbortSignal,
  report: (event: AgentProgress) => void
): Promise<string> => {
  const api = window.electronAPI?.agent;
  if (!api) throw new Error('请在幕声桌面端打开 AI 整理提示词。');
  signal.throwIfAborted();
  const unsubscribe = api.onProgress((event) => {
    if (!signal.aborted && event.operationId === input.operationId && event.attempt === 1) report(event);
  });
  const stop = () => {
    void api.stop({ operationId: input.operationId, attempt: 1 }).catch(() => {
      /* 窗口销毁时主进程同时回收任务 */
    });
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    const result = await api.start(input).catch(() => {
      throw new Error('无法启动 AI 整理，请检查模型配置后重试。');
    });
    signal.throwIfAborted();
    if (result.state !== 'succeeded') throw new Error(errors[result.reason] ?? '整理未完成，请重试。');
    return result.text;
  } finally {
    signal.removeEventListener('abort', stop);
    unsubscribe();
  }
};
