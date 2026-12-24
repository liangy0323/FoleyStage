import { Agent, ProxyAgent, request } from 'undici';
import { z } from 'zod';
import type { SpeechBuiltin, SpeechInput } from '@foleystage/shared';
import type { SpeechConnection, SpeechTransport, SpeechReply } from '@/types';
import { workspaceId } from '@/core/settings-validation';

export const PLUS = 'qwen-audio-3.1-tts-plus';
export const NEXT = 'qwen-audio-3.1-tts-next';
/** 北京区 Plus 目录。只取文档样音，不把试听权当作 Next 参考音频上传权。 */
const voices = [
  ['longanlingxin_v3.1', '龙安灵心', 'female', '6a4b3c2d1e0f9279'],
  ['xunanchuan_v3.1', '许南川', 'male', '6a4b3c2d1e0f927e'],
  ['longanhuan_v3.1', '龙安欢', 'female', '6a4b3c2d1e0f9273'],
  ['longanfengyue_v3.1', '龙安风悦', 'female', '6a4b3c2d1e0f9270'],
] as const;
export const builtinCatalog = (): SpeechBuiltin[] =>
  voices.map(([remoteId, name, gender]) => ({ id: remoteId, remoteId, name, gender, model: PLUS }));
export const sampleUrl = (id: string): string => {
  const row = voices.find(([key]) => key === id);
  if (!row) throw new Error('NO_SAMPLE');
  return 'https://g-adoc.alcasset.com/media/maas_docs/sfm-cn/zh/audios/' + row[3] + '.wav';
};

/** 只从百炼及阿里云 OSS 下载，不跟随跳转，不携带百炼鉴权头。 */
export const checkedUrl = (raw: string): string => {
  const url = new URL(raw);
  // 百炼的部分签名链接使用 HTTP。仅为已知的结果桶升级协议，实际请求始终走 HTTPS。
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
      /^(?:[a-z0-9-]+\.)?oss-(?:[a-z]{2}-[a-z0-9]+|accelerate)\.aliyuncs\.com$/.test(url.hostname) ||
      voices.some(([id]) => sampleUrl(id) === url.href)
    )
  )
    throw new Error('INVALID_URL');
  return url.href;
};
const readBytes = async (body: AsyncIterable<Uint8Array>, limit: number) => {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > limit) throw new Error('LIMIT');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
};
const transport = (proxy: string | null) => (proxy ? new ProxyAgent(proxy) : new Agent());
export const qwenTransport: SpeechTransport = {
  async post(config, action, body, signal) {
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
        dispatcher,
        signal,
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + config.apiKey },
        body: JSON.stringify(body),
      });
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
  async download(url, proxy, signal) {
    const dispatcher = transport(proxy);
    try {
      const res = await request(checkedUrl(url), { method: 'GET', dispatcher, signal });
      if (res.statusCode !== 200) throw new Error('DOWNLOAD');
      return await readBytes(res.body, 32 * 1024 * 1024);
    } finally {
      await dispatcher.destroy();
    }
  },
};
const responseSchema = z.object({
  request_id: z
    .string()
    .regex(/^[a-zA-Z0-9._:-]{1,200}$/)
    .optional(),
  code: z.string().nullish(),
  output: z
    .object({
      voice_id: z
        .string()
        .regex(/^[a-zA-Z0-9._:-]{1,256}$/)
        .optional(),
      target_model: z.string().optional(),
      preview_audio: z.object({ data: z.string().optional() }).nullish(),
      finish_reason: z.string().nullish(),
      audio: z.object({ url: z.string().optional(), expires_at: z.int().positive().optional() }).nullish(),
    })
    .nullish(),
  usage: z
    .object({
      characters: z.int().nonnegative().optional(),
      duration: z.number().nonnegative().optional(),
      count: z.int().nonnegative().optional(),
      input_tokens: z.int().nonnegative().optional(),
      output_tokens: z.int().nonnegative().optional(),
      total_tokens: z.int().nonnegative().optional(),
    })
    .nullish(),
});

/** 服务已接受但无可验证结果时一律待核账。只有明确拒绝的请求允许重新报价。 */
export const parseReply = (kind: SpeechInput['kind'], status: number, body: unknown): SpeechReply => {
  const data = responseSchema.safeParse(body).data;
  const receipt = { requestId: data?.request_id ?? null, usage: (data?.usage ?? {}) as Record<string, number> };
  if ([400, 401, 403, 404, 413, 422, 429].includes(status) && data?.code)
    return { ...receipt, error: status === 429 ? 'LIMIT' : status === 401 || status === 403 ? 'AUTH' : 'REJECTED' };
  const unknown = { ...receipt, error: 'UNKNOWN' as const };
  const output = data?.output;
  if (status !== 200 || !data?.request_id || data.code || !output) return { ...unknown, reason: 'INVALID_RESPONSE' };
  if (kind === 'clone' || kind === 'design') {
    if (!output.voice_id || (output.target_model && output.target_model !== PLUS)) return unknown;
    const raw = output.preview_audio?.data;
    return {
      ...receipt,
      remoteId: output.voice_id,
      wav: raw && /^[a-zA-Z0-9+/]+={0,2}$/.test(raw) ? Buffer.from(raw, 'base64') : undefined,
    };
  }
  if (!output.audio?.url) return { ...unknown, reason: 'MISSING_AUDIO' };
  if (output.finish_reason !== 'stop' && !(kind === 'sfx' && output.finish_reason == null && data.usage?.duration))
    return { ...unknown, reason: 'INCOMPLETE_AUDIO' };
  try {
    return { ...receipt, url: checkedUrl(output.audio.url), expires: output.audio.expires_at };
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
  const body = create
    ? {
        model: 'voice-enrollment',
        input: {
          action: 'create_voice',
          target_model: PLUS,
          prefix: 'fs' + id.slice(0, 8),
          ...(input.kind === 'design'
            ? { voice_prompt: input.prompt, preview_text: input.previewText }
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
