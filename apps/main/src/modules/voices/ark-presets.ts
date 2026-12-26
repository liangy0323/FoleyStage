import type { DatabaseSync } from 'node:sqlite';
import { ARK_AVATAR_BASE, type ArkPreset } from '@foleystage/shared';
import catalog from './ark-presets.json';

export const ARK_MODEL = 'doubao-seed-audio-1-5-261128';

// 来源 https://docs.volcengine.com/docs/doubao-voice/tone-list-3?lang=zh 的 2.0 表。未发布年龄，不推测。
export const arkPresets: ArkPreset[] = catalog.map(([speaker, name, scene, language]) => ({
  id: 'ark:' + speaker,
  name,
  speaker,
  gender: speaker.includes('_female_') ? 'female' : 'male',
  scene,
  language,
}));

/** 仅发布官方目录的静态 PNG，排除签名、重定向参数和目录外路径。 */
export function arkAvatarUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.startsWith(ARK_AVATAR_BASE) || value.length > 1024 || !URL.canParse(value))
    return;
  const url = new URL(value);
  if (url.href.startsWith(ARK_AVATAR_BASE) && /^[^/\\?#]+\.png$/i.test(url.href.slice(ARK_AVATAR_BASE.length)))
    return url.href;
}

/** 头像跟随本机同步记录，不修改跨作品共享的静态目录。 */
export function listArkPresets(db: DatabaseSync): ArkPreset[] {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('ark_speaker_samples') WHERE name='avatar_url'").get())
    return arkPresets;
  const rows = db.prepare('SELECT voice_id,avatar_url FROM ark_speaker_samples WHERE avatar_url IS NOT NULL').all();
  const avatars = new Map(rows.map((row) => [String(row.voice_id), arkAvatarUrl(row.avatar_url)]));
  return arkPresets.map((item) => ({ ...item, avatarUrl: avatars.get(item.id) }));
}

const byId = new Map(arkPresets.map((item) => [item.id, item]));
export const findArkPreset = (id: string): ArkPreset | undefined => byId.get(id);

/** 只在作者确认选角的事务中保存实际使用的内置音色，不创建云端音色或参考音。 */
export function bindPresetInTx(db: DatabaseSync, preset: ArkPreset): void {
  db.prepare(
    `INSERT INTO voices(id,kind,name,speech_engine,model,remote_id,version,gender,style,language,created_at)
    VALUES(?,'builtin',?,'ark',?,?,'1',?,?,?,?) ON CONFLICT(id) DO NOTHING`
  ).run(preset.id, preset.name, ARK_MODEL, preset.speaker, preset.gender, preset.scene, preset.language, Date.now());
}
