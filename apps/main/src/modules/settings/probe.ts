import { Agent, ProxyAgent, request } from 'undici';
import { geminiApiRoot, type ConnectionCheck, type SettingsAPI } from '@foleystage/shared';
import type { SettingsService } from './service';
import { SettingsError, parseProbe } from './validation';

/**
 * 只探测模型目录或百炼音色列表，不发送聊天、试听、克隆或合成请求。
 */
const probeDirectory = async (service: SettingsService, input: ConnectionCheck): Promise<string> => {
  const speech = input.type === 'speech';
  const config = speech ? await service.speechConnection(input.draft) : await service.chatConnection(input.id);
  const google = 'provider' in config && config.provider === 'gemini';
  const ollama = 'provider' in config && config.provider === 'ollama' && !config.baseUrl.endsWith('/v1');
  const url =
    'workspaceId' in config
      ? 'https://' + config.workspaceId + '.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/customization'
      : google
        ? geminiApiRoot(config.baseUrl) + '/models?pageSize=1000'
        : config.baseUrl + (ollama ? '/api/tags' : '/models');
  const dispatcher = config.proxyUrl ? new ProxyAgent(config.proxyUrl) : new Agent();
  try {
    const response = await request(url, {
      dispatcher,
      method: speech ? 'POST' : 'GET',
      headers: {
        accept: 'application/json',
        ...('provider' in config && config.provider === 'anthropic'
          ? { 'x-api-key': config.apiKey, 'anthropic-version': '2023-06-01' }
          : google
            ? { 'x-goog-api-key': config.apiKey }
            : config.apiKey
              ? { authorization: 'Bearer ' + config.apiKey }
              : {}),
        ...(speech ? { 'content-type': 'application/json' } : {}),
      },
      body: speech
        ? JSON.stringify({ model: 'voice-enrollment', input: { action: 'list_voice', page_index: 0, page_size: 1 } })
        : undefined,
      signal: AbortSignal.timeout(12000),
    });
    const status = response.statusCode;
    if (status === 401 || status === 403) throw new SettingsError('鉴权失败，请检查 API Key 和服务权限。');
    if (status === 429) throw new SettingsError('请求受限，请稍后再试。');
    if (status === 404 || status === 405) throw new SettingsError('服务未提供此目录接口，请核对地址，暂时无法验证。');
    if (status < 200 || status >= 300) throw new SettingsError('目录请求失败，HTTP ' + status + '。');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) throw new SettingsError('目录响应过大，无法验证。');
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (speech) {
      if (!Array.isArray(body?.output?.voice_list)) throw new SettingsError('未收到有效的百炼音色目录。');
      return '百炼音色目录可访问，未生成语音。';
    }
    const list = ollama || google ? body?.models : body?.data;
    if (!Array.isArray(list)) throw new SettingsError('未收到有效的模型目录。');
    if (!('model' in config)) throw new SettingsError('未收到有效的模型配置。');
    const id = google ? config.model.replace(/^models\//, '') : config.model;
    const found = list.some(
      (entry) => entry?.id === id || entry?.name === id || (google && entry?.name === 'models/' + id)
    );
    if (!found) throw new SettingsError('服务可连接，但目录未列出当前模型。请核对模型 ID 或接入点权限。');
    return '模型目录可访问，已找到当前模型。尚未验证生成权限。';
  } finally {
    await dispatcher.destroy();
  }
};

/**
 * 每个服务只允许一项检测在途。所有失败都只返回经过筛选的说明。
 */
export const createConnectionCheck = (service: SettingsService): SettingsAPI['test'] => {
  const pending = new Set<string>();
  return async (raw) => {
    let id: string | undefined;
    try {
      const input = parseProbe(raw);
      const key = input.type === 'model' ? 'model:' + input.id : 'speech';
      if (pending.has(key)) return { ok: false, message: '正在检测该服务，请稍候。' };
      id = key;
      pending.add(key);
      return { ok: true, message: await probeDirectory(service, input) };
    } catch (error) {
      const message =
        error instanceof SettingsError
          ? error.message
          : error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)
            ? '连接超时，请检查代理和网络。'
            : '无法验证服务，请检查地址、代理和网络。';
      return { ok: false, message };
    } finally {
      if (id) pending.delete(id);
    }
  };
};
