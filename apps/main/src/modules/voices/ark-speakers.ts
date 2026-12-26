import { createHash, createHmac } from 'node:crypto';
import { ProxyAgent, request } from 'undici';
import { z } from 'zod';
import type { ArkSpeechDraft } from '@foleystage/shared';
import type { ArkSpeakerLinks } from '@/types';
import { SettingsError } from '../settings/validation';
import { arkAvatarUrl, findArkPreset } from './ark-presets';
import { sampleUrl } from './ark-samples';

const host = 'open.volcengineapi.com';
const query = 'Action=ListSpeakers&Version=2025-05-20';
const region = 'cn-beijing';
const service = 'speech_saas_prod';
const limit = 30;
const pageSchema = z.object({
  Total: z.number().int().positive().max(10000),
  Speakers: z
    .array(
      z.object({
        VoiceType: z.string().min(1),
        Avatar: z.string().nullish(),
        TrialURL: z.string().nullish(),
        ShortTrialURL: z.string().nullish(),
      })
    )
    .min(1),
});

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

/** 仅签名固定的 ListSpeakers 请求，遵循火山 OpenAPI V4 的字段顺序。 */
function headersFor(keys: NonNullable<ArkSpeechDraft['accessKeys']>, body: string) {
  const time = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = time.slice(0, 8);
  const digest = hash(body);
  const fields = 'host;x-content-sha256;x-date';
  const headers = 'host:' + host + '\nx-content-sha256:' + digest + '\nx-date:' + time + '\n';
  const canonical = ['POST', '/', query, headers, fields, digest].join('\n');
  const parts = [date, region, service, 'request'];
  const scope = parts.join('/');
  let key: string | Buffer = keys.secretAccessKey;
  for (const part of parts) key = createHmac('sha256', key).update(part).digest();
  const signed = ['HMAC-SHA256', time, scope, hash(canonical)].join('\n');
  const signature = createHmac('sha256', key).update(signed).digest('hex');
  return {
    'content-type': 'application/json; charset=UTF-8',
    'x-content-sha256': digest,
    'x-date': time,
    authorization:
      'HMAC-SHA256 Credential=' +
      keys.accessKeyId +
      '/' +
      scope +
      ', SignedHeaders=' +
      fields +
      ', Signature=' +
      signature,
  };
}

/** 不传 VoiceTypes，按 Total 拉取全量，缺页或重复页不覆盖旧目录。 */
export async function fetchArkSpeakers(
  keys: NonNullable<ArkSpeechDraft['accessKeys']>,
  proxy: string | null
): Promise<Map<string, ArkSpeakerLinks>> {
  const dispatcher = proxy ? new ProxyAgent(proxy) : undefined;
  const rows = new Map<string, ArkSpeakerLinks>();
  const seen = new Set<string>();
  const deadline = AbortSignal.timeout(90000);
  let total = 0;
  try {
    for (let page = 1; ; page++) {
      const body = JSON.stringify({ ResourceIDs: ['seed-tts-2.0'], Page: page, Limit: limit });
      const response = await request('https://' + host + '/?' + query, {
        method: 'POST',
        body,
        headers: headersFor(keys, body),
        dispatcher,
        signal: AbortSignal.any([deadline, AbortSignal.timeout(15000)]),
      });
      const data = z
        .object({
          ResponseMetadata: z.object({ Error: z.object({ Code: z.string() }).nullish() }).optional(),
          Result: pageSchema.optional(),
        })
        .safeParse(await response.body.json().catch(() => null));
      const code = data.success && data.data.ResponseMetadata?.Error?.Code;
      if (
        response.statusCode === 401 ||
        response.statusCode === 403 ||
        (code && /Access|Auth|Sign|Permission|Forbidden|Key/i.test(code))
      )
        throw new SettingsError('火山拒绝查询，请核对 AK/SK、系统时间和 ListSpeakers 权限。');
      if (response.statusCode !== 200 || code || !data.success || !data.data.Result)
        throw new SettingsError('火山未返回有效的 2.0 音色列表，请检查豆包语音服务和查询权限。');
      const result = data.data.Result;
      if (total && total !== result.Total) throw new SettingsError('火山音色数量已变化，请重新同步。');
      total = result.Total;
      for (const speaker of result.Speakers) {
        if (seen.has(speaker.VoiceType)) throw new SettingsError('火山返回重复的音色，请重新同步。');
        seen.add(speaker.VoiceType);
        const preset = findArkPreset('ark:' + speaker.VoiceType);
        if (preset)
          rows.set(preset.id, {
            sampleUrl: sampleUrl(speaker.ShortTrialURL) ?? sampleUrl(speaker.TrialURL) ?? null,
            avatarUrl: arkAvatarUrl(speaker.Avatar) ?? null,
          });
      }
      if (seen.size === total) break;
      if (seen.size > total || page >= Math.ceil(total / limit))
        throw new SettingsError('音色列表不完整，请重新同步。');
    }
    if (![...rows.values()].some((row) => row.sampleUrl))
      throw new SettingsError('没有匹配到可用的官方试听地址，请检查音色版本和链接格式。');
    return rows;
  } catch (error) {
    if (error instanceof SettingsError) throw error;
    throw new SettingsError('同步火山音色失败，请检查网络与代理后重试。');
  } finally {
    await dispatcher?.close();
  }
}
