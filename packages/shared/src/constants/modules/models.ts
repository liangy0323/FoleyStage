import type { ModelProvider, PresetProvider, ThinkingCapability } from '../../types';

/**
 * 模板用于填表，只有主进程收到明确的保存或启用操作后才作为本地配置。
 */
export const MODEL_PRESETS = {
  deepseek: ['DeepSeek', 'deepseek-flash', 'https://api.deepseek.com/v1'],
  kimi: ['Kimi', 'kimi-k3', 'https://api.moonshot.cn/v1'],
  doubao: ['豆包', 'doubao-seed-2-2-turbo-261215', 'https://ark.cn-beijing.volces.com/api/v3'],
  glm: ['GLM', 'glm-5.3-flash', 'https://open.bigmodel.cn/api/paas/v4'],
  minimax: ['MiniMax', 'MiniMax-M3.1-Flash', 'https://api.minimax.cn/v1'],
  gemini: ['Gemini', 'gemini-3.8-flash', 'https://generativelanguage.googleapis.com/v1beta'],
  openai: ['OpenAI GPT', 'gpt-6.3-astra', 'https://api.openai.com/v1'],
  anthropic: ['Claude Opus', 'claude-opus-5-6', 'https://api.anthropic.com/v1'],
  custom: ['自定义兼容', '', ''],
} as const satisfies Record<PresetProvider, readonly [string, string, string]>;

export const PRESET_PROVIDERS = Object.keys(MODEL_PRESETS) as PresetProvider[];

/** 先前的 Gemini 预设保存了兼容接口路径，探测和聊天都使用同一个原生地址。 */
export const geminiApiRoot = (baseUrl: string): string => baseUrl.replace(/\/openai\/?$/, '');

/**
 * 仅映射能确认的型号与有效档位。自定义端点、推理接入点别名和未知版本不猜测。
 * defaultLevel 是文档中的缺省行为，不能冒充作者选择或服务商实际回执。
 */
export const getThinkingCapability = (provider: ModelProvider, model: string): ThinkingCapability => {
  const id = model.trim().toLowerCase();
  if ((provider === 'openai' && id === 'gpt-6.3-astra') || (provider === 'anthropic' && id === 'claude-opus-5-6'))
    return { levels: ['low', 'medium', 'high', 'xhigh', 'max'], defaultLevel: null };
  if (
    (provider === 'deepseek' && ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-pro'].includes(id)) ||
    (provider === 'doubao' && /^doubao-seed-2-2-turbo(?:-\d{6})?$/.test(id))
  )
    return { levels: ['off', 'low', 'high', 'max'], defaultLevel: 'high' };
  if (provider === 'doubao' && /^doubao-seed-2-1-pro(?:-\d{6})?$/.test(id))
    return { levels: ['off', 'low', 'medium', 'high'], defaultLevel: 'high' };
  if (
    (provider === 'glm' && ['glm-4.5', 'glm-4.5-air'].includes(id)) ||
    (provider === 'kimi' && ['kimi-k2.5', 'kimi-k2.6'].includes(id))
  )
    return { levels: ['off', 'on'], defaultLevel: 'on' };
  if (provider === 'minimax' && ['minimax-m3.1-flash', 'minimax-m4', 'minimax-m4-highspeed'].includes(id))
    return { levels: ['low', 'medium', 'high', 'xhigh', 'max'], defaultLevel: 'max' };
  if (provider === 'gemini' && id === 'gemini-3.8-flash')
    return { levels: ['low', 'medium', 'high'], defaultLevel: 'medium' };
  if (
    (provider === 'kimi' && ['kimi-k3', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed'].includes(id)) ||
    (provider === 'glm' && ['glm-5.3-flash', 'glm-5.3', 'glm-5.4'].includes(id))
  )
    return { levels: ['low', 'high', 'max'], defaultLevel: 'max' };
  // Gemini 2.5 Pro 使用数值预算，三档为本应用的预算预设，默认仍交由模型决定。
  if (provider === 'gemini' && id === 'gemini-2.5-pro')
    return { levels: ['low', 'medium', 'high'], defaultLevel: null };
  return { levels: [], defaultLevel: null };
};
