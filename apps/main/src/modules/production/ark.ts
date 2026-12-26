import { Agent, ProxyAgent, request, type Dispatcher } from 'undici';
import { z } from 'zod';
import { waveInfo } from '@/infrastructure/audio';
import type { ArkSegmentPlan, ArkReceipt, ArkResult, RecordingConnection } from '@/types';
import { ARK_MODEL } from './audio-request';

const endpoint = 'https://ark.cn-beijing.volces.com/api/v3/contents/generations';
const field = z.string().regex(/^[a-zA-Z0-9._:-]{1,180}$/u);
const reply = z.object({
  id: field.optional(),
  error: z.object({ code: field, request_id: field.optional() }).optional(),
  content: z.object({ audios: z.array(z.object({ url: z.string().min(1) })).length(1) }).optional(),
  usage: z.object({ duration_ms: z.number().nonnegative().nullish() }).optional(),
});

async function readLimited(body: Dispatcher.ResponseData['body'], limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > limit) throw new Error('LIMIT');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** 仅下载回执中的音频，不附加 API Key，不跟随重定向。 */
export async function downloadArkAudio(url: string, dispatcher: Dispatcher, signal: AbortSignal): Promise<Buffer> {
  const target = new URL(url);
  if (
    target.protocol !== 'https:' ||
    target.port ||
    target.username ||
    target.password ||
    target.hash ||
    !/(?:^|\.)(volces\.com|volcengine\.com|volcengineapi\.com|byteimg\.com|ibyteimg\.com|bytedance\.com|volccdn\.com)$/u.test(
      target.hostname
    )
  )
    throw new Error('INVALID_AUDIO_URL');
  const res = await request(target, { method: 'GET', dispatcher, signal });
  if (res.statusCode !== 200) {
    res.body.destroy();
    throw new Error('DOWNLOAD');
  }
  const audio = await readLimited(res.body, 64 * 1024 * 1024);
  if (waveInfo(audio).rate !== 48000) throw new Error('SAMPLE_RATE');
  return audio;
}

/** 供确认后的单次派发使用。写回执失败或下载中断均不允许再次 POST。 */
export async function sendArkRecording(
  config: Extract<RecordingConnection, { engine: 'ark' }>,
  plan: ArkSegmentPlan,
  saveReceipt: (receipt: ArkReceipt) => Promise<void>,
  signal: AbortSignal,
  injected?: Dispatcher
): Promise<ArkResult> {
  if (config.engine !== 'ark' || plan.accountScope !== config.accountScope || plan.request.model !== ARK_MODEL)
    return { state: 'failed', providerRequestId: null, code: 'STALE' };
  const dispatcher =
    injected ??
    (config.proxyUrl
      ? new ProxyAgent({ uri: config.proxyUrl, connectTimeout: 15000 })
      : new Agent({ connectTimeout: 15000 }));
  try {
    const res = await request(endpoint, {
      method: 'POST',
      dispatcher,
      idempotent: false,
      headersTimeout: 0,
      bodyTimeout: 95000,
      signal: AbortSignal.any([signal, AbortSignal.timeout(600000)]),
      headers: { authorization: 'Bearer ' + config.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify(plan.request),
    });
    const parsed = reply.safeParse(JSON.parse((await readLimited(res.body, 1024 * 1024)).toString('utf8')));
    if (!parsed.success) return { state: 'unknown', providerRequestId: null, code: 'INVALID_RESPONSE' };
    const { id, error, content, usage } = parsed.data;
    const providerRequestId = id ?? error?.request_id ?? null;
    if (error && !content && [400, 401, 403, 404, 422, 429].includes(res.statusCode))
      return { state: 'failed', providerRequestId, code: error.code };
    if (res.statusCode !== 200 || error || !content)
      return { state: 'unknown', providerRequestId, code: error?.code ?? 'INVALID_RESPONSE' };
    const url = content.audios[0].url;
    const durationMs = usage?.duration_ms ?? null;
    try {
      await saveReceipt({ providerRequestId, url, durationMs });
    } catch {
      return { state: 'received', providerRequestId, code: 'RECEIPT' };
    }
    try {
      const audio = await downloadArkAudio(url, dispatcher, AbortSignal.any([signal, AbortSignal.timeout(120000)]));
      return { state: 'ready', providerRequestId, audio, durationMs };
    } catch {
      return { state: 'received', providerRequestId, code: 'DOWNLOAD' };
    }
  } catch {
    return { state: 'unknown', providerRequestId: null, code: 'NO_RESPONSE' };
  } finally {
    if (!injected) await dispatcher.destroy();
  }
}
