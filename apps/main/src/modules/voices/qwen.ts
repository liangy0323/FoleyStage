import { Agent, ProxyAgent, request } from 'undici';
import { z } from 'zod';
import { compileVoiceDesignPrompt, type SpeechInput } from '@foleystage/shared';
import type { SpeechConnection, SpeechReply, SpeechTransport } from '@/types';
import { workspaceId } from '@/modules/settings';

export const PLUS = 'qwen-audio-3.1-tts-plus';
export const NEXT = 'qwen-audio-3.1-tts-next';

const CONNECT_TIMEOUT_MS = 15_000;
const HEADERS_TIMEOUT_MS = 95_000;
const BODY_TIMEOUT_MS = 95_000;

const PRE_CONNECT_ERROR_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'UND_ERR_PROXY',
]);

/**
 * 判断网络异常是否明确发生在请求送达百炼服务端之前（DNS、TCP 建连、TLS 握手或代理隧道失败）。
 * 此类失败可安全归类为 failed（明确未扣费、未占云端名额），区别于发包后超时/断连的 unknown。
 */
export const isPreConnectNetworkError = (error: unknown): boolean => {
  let cursor: unknown = error;
  for (let depth = 0; depth < 4 && cursor && typeof cursor === 'object'; depth++) {
    const code = (cursor as { code?: unknown }).code;
    if (typeof code === 'string' && PRE_CONNECT_ERROR_CODES.has(code)) return true;
    cursor = (cursor as { cause?: unknown }).cause;
  }
  return false;
};

/** 只从百炼及阿里云 OSS 下载，不跟随跳转，不携带百炼鉴权头。 */
export const checkedUrl = (raw: string): string => {
  const url = new URL(raw);
  if (
    url.protocol === 'http:' &&
    /^dashscope-result-[a-z0-9-]+\.oss-[a-z]{2}-[a-z0-9]+\.aliyuncs\.com$/.test(url.hostname)
  )
    url.protocol = 'https:';
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    !(
      url.hostname === 'dashscope.aliyuncs.com' ||
      /^(?:[a-z0-9-]+\.)?oss-(?:[a-z]{2}-[a-z0-9]+|accelerate)\.aliyuncs\.com$/.test(url.hostname)
    )
  )
    throw new Error('INVALID_URL');
  return url.href;
};

const readBytes = async (
  body: AsyncIterable<Uint8Array>,
  limit: number,
  onBytes?: (bytes: number) => void
): Promise<Buffer> => {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > limit) throw new Error('LIMIT');
    chunks.push(chunk);
    onBytes?.(size);
  }
  return Buffer.concat(chunks);
};

const transport = (proxy: string | null): ProxyAgent | Agent => {
  const options = {
    connectTimeout: CONNECT_TIMEOUT_MS,
    headersTimeout: HEADERS_TIMEOUT_MS,
    bodyTimeout: BODY_TIMEOUT_MS,
  };
  return proxy ? new ProxyAgent({ uri: proxy, ...options }) : new Agent(options);
};

export const qwenTransport: SpeechTransport = {
  async post(config, action, body, signal, options) {
    const dispatcher = transport(config.proxyUrl);
    try {
      const url =
        'https://' +
        workspaceId(config.workspaceId) +
        '.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/' +
        action;
      const response = await request(url, {
        method: 'POST',
        idempotent: false,
        // 人声连录由录制层统一设置响应期限。独立音效使用原等待上限。
        headersTimeout: options?.purpose === 'recording' ? 0 : HEADERS_TIMEOUT_MS,
        bodyTimeout: BODY_TIMEOUT_MS,
        dispatcher,
        signal,
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + config.apiKey },
        body: JSON.stringify(body),
      });
      // 进度通知异常也要继续读取已发出的付费请求回执。
      try {
        options?.onHeaders?.();
      } catch {
        /* 以实际响应为准。 */
      }
      const bytes = await readBytes(response.body, action === 'customization' ? 24 * 1024 * 1024 : 1024 * 1024);
      let result: unknown = null;
      try {
        result = JSON.parse(bytes.toString('utf8'));
      } catch {
        /* 非 JSON 不推断为生成成功 */
      }
      return { status: response.statusCode, body: result };
    } finally {
      await dispatcher.destroy();
    }
  },
  async download(url, proxy, signal, onBytes) {
    const dispatcher = transport(proxy);
    try {
      const res = await request(checkedUrl(url), { method: 'GET', dispatcher, signal });
      if (res.statusCode !== 200) throw new Error('DOWNLOAD');
      return await readBytes(res.body, 32 * 1024 * 1024, onBytes);
    } finally {
      await dispatcher.destroy();
    }
  },
};

const responseHeader = z.object({
  request_id: z
    .string()
    .regex(/^[a-zA-Z0-9._:-]{1,200}$/)
    .nullish(),
  code: z.string().nullish(),
});

const responseSchema = responseHeader.extend({
  output: z
    .object({
      voice_id: z
        .string()
        .regex(/^[a-zA-Z0-9._:-]{1,256}$/)
        .nullish(),
      target_model: z.string().nullish(),
      preview_audio: z.object({ data: z.string().nullish() }).nullish(),
      finish_reason: z.string().nullish(),
      audio: z.object({ url: z.string().nullish(), expires_at: z.int().positive().nullish() }).nullish(),
    })
    .nullish(),
  usage: z
    .object({
      characters: z.int().nonnegative().nullish(),
      duration: z.number().nonnegative().nullish(),
      count: z.int().nonnegative().nullish(),
      input_tokens: z.int().nonnegative().nullish(),
      output_tokens: z.int().nonnegative().nullish(),
      total_tokens: z.int().nonnegative().nullish(),
    })
    .nullish(),
});

const cleanUsage = (raw: z.infer<typeof responseSchema>['usage']): Record<string, number> => {
  const out: Record<string, number> = {};
  if (!raw) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
  }
  return out;
};

/** 不记录服务消息和任意外部错误码，避免落盘原文、密钥或临时地址。 */
const responseDiagnostic = (status: number, code: string | null | undefined, fallback: string): string => {
  const prefix = 'HTTP_' + status + '_';
  if (code === 'InternalError') return prefix + 'INTERNAL_ERROR';
  if (code === 'DataInspectionFailed') return prefix + 'DATA_INSPECTION_FAILED';
  return prefix + (code ? 'PROVIDER_ERROR' : fallback);
};

/** 服务已接受但无可验证结果时一律待核账。只有明确拒绝（4xx）的请求允许直接重新报价。 */
export const parseReply = (kind: SpeechInput['kind'], status: number, body: unknown): SpeechReply => {
  const data = responseSchema.safeParse(body).data;
  const header = data ?? responseHeader.safeParse(body).data;
  const receipt = { requestId: header?.request_id ?? null, httpStatus: status, usage: cleanUsage(data?.usage) };
  if ([400, 401, 403, 404, 413, 422, 429].includes(status)) {
    const error = status === 429 ? 'LIMIT' : status === 401 || status === 403 ? 'AUTH' : 'REJECTED';
    return { ...receipt, error };
  }
  const unknown = { ...receipt, error: 'UNKNOWN' as const };
  const output = data?.output;
  if (status !== 200 || !data?.request_id || data.code || !output) {
    let detail = 'MISSING_OUTPUT';
    if (status !== 200) detail = 'UNEXPECTED_STATUS';
    else if (!data) detail = 'INVALID_SCHEMA';
    else if (!data.request_id) detail = 'MISSING_REQUEST_ID';
    return { ...unknown, reason: 'INVALID_RESPONSE', diagnostic: responseDiagnostic(status, header?.code, detail) };
  }
  if (kind === 'clone' || kind === 'design') {
    if (!output.voice_id || (output.target_model && output.target_model !== PLUS)) return unknown;
    const cleaned = output.preview_audio?.data?.replace(/\s+/g, '');
    return {
      ...receipt,
      remoteId: output.voice_id,
      wav: cleaned && /^[a-zA-Z0-9+/]+={0,2}$/.test(cleaned) ? Buffer.from(cleaned, 'base64') : undefined,
    };
  }
  if (!output.audio?.url) return { ...unknown, reason: 'MISSING_AUDIO' };
  if (output.finish_reason !== 'stop' && !(kind === 'sfx' && output.finish_reason == null && receipt.usage.duration))
    return { ...unknown, reason: 'INCOMPLETE_AUDIO' };
  try {
    return { ...receipt, url: checkedUrl(output.audio.url), expires: output.audio.expires_at ?? undefined };
  } catch {
    return { ...unknown, reason: 'UNTRUSTED_AUDIO_URL' };
  }
};

/** 试听和独立音效都走非流式回执。生成成功后可以单独重下，永远不向 Next 发送 Plus 音色 ID。 */
export const generate = async (
  client: SpeechTransport,
  config: SpeechConnection,
  id: string,
  input: SpeechInput,
  voice: string | undefined,
  mime: string | undefined,
  signal: AbortSignal
): Promise<SpeechReply> => {
  const create = input.kind === 'design' || input.kind === 'clone';
  const compiledVoicePrompt =
    input.kind === 'design'
      ? compileVoiceDesignPrompt({ gender: input.gender, age: input.age, prompt: input.prompt })
      : '';
  const body = create
    ? {
        model: 'voice-enrollment',
        input: {
          action: 'create_voice',
          target_model: PLUS,
          prefix: 'fs' + id.slice(0, 8),
          ...(input.kind === 'design'
            ? { voice_prompt: compiledVoicePrompt, preview_text: input.previewText }
            : {
                audio: 'data:' + mime + ';base64,' + Buffer.from(input.audio).toString('base64'),
                enable_volume_normalization: String(input.normalize),
              }),
        },
        ...(input.kind === 'design' ? { parameters: { sample_rate: 24000, response_format: 'wav' } } : {}),
      }
    : input.kind === 'sfx'
      ? { model: NEXT, input: { text_prompt: '约' + input.seconds + '秒的独立音效，不含人声与音乐。' + input.prompt } }
      : { model: PLUS, input: { voice, text: input.previewText, format: 'wav', sample_rate: 24000 } };
  const result = await client.post(config, create ? 'customization' : 'SpeechSynthesizer', body, signal);
  return parseReply(input.kind, result.status, result.body);
};
