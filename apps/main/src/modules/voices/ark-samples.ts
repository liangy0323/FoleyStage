import type { DatabaseSync } from 'node:sqlite';
import { parseBuffer } from 'music-metadata';
import { request, type Dispatcher } from 'undici';
import { SpeechError, waveInfo } from '@/infrastructure/audio';
import { cachePreview, readPreview } from '@/modules/settings/maintenance';

/** 只接受官方静态音频地址，不保存签名、凭据或用户指定的网关。 */
export function sampleUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 1024 || !URL.canParse(value)) return;
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash) return;
  if (!/^(?:lf\d+-static\.bytednsdoc\.com|portal\.volccdn\.com|lf\d+-static\.volccdn\.com)$/u.test(url.hostname))
    return;
  return url.href;
}

/** 仅在主动试听时读取缓存或下载单个已登记样例，绝不转到合成接口。 */
export async function readArkSample(
  db: DatabaseSync,
  root: string,
  id: string,
  dispatcher?: Dispatcher
): Promise<Buffer> {
  const cached = await readPreview(root, id).catch(() => undefined);
  if (cached) return cached;
  const row = db.prepare('SELECT sample_url FROM ark_speaker_samples WHERE voice_id=?').get(id);
  const url = sampleUrl(row?.sample_url);
  if (!url) throw new SpeechError('暂无官方样例，请在「设置 → 语音服务 → 火山方舟」同步内置音色。未发起合成。');
  try {
    const { statusCode, body } = await request(url, { method: 'GET', dispatcher, signal: AbortSignal.timeout(15000) });
    if (statusCode !== 200) {
      body.destroy();
      throw new Error();
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of body) {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) throw new Error();
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    // Vivi 官方样例使用 32 位浮点 WAV。仅允许试听原样解码，制作和导入仍严格校验整数 PCM。
    const { format } = await parseBuffer(bytes, undefined, { duration: true, skipCovers: true });
    if (!format.duration || !format.sampleRate) throw new Error();
    if (format.container === 'WAVE') {
      if (format.codec === 'IEEE_FLOAT' && format.bitsPerSample === 32) {
        if (bytes.readUInt32LE(4) + 8 !== bytes.length) throw new Error();
      } else waveInfo(bytes);
    } else if (format.container !== 'MPEG' || !format.codec?.endsWith('Layer 3')) throw new Error();
    await cachePreview(root, id, bytes).catch(() => undefined);
    return bytes;
  } catch {
    throw new SpeechError('官方样例下载失败，请检查网络或重新同步内置音色。未发起合成。');
  }
}
