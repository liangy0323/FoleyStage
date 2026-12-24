import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { parseBuffer } from 'music-metadata';
import { z } from 'zod';
import type { LibraryAPI, LibraryItem } from '@foleystage/shared';
import { readMedia, SpeechError, storeAudio, storeAvatar, waveInfo } from '@/speech/files';
import { transaction } from './database';

const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !s.includes('\0'));
const bytes = (max: number) => z.instanceof(Uint8Array).refine((b) => b.byteLength > 0 && b.byteLength <= max);
const kindSchema = z.enum(['sfx', 'bgm']);
const profile = z.strictObject({
  id: z.uuid(),
  name: text(128).optional(),
  gender: z.enum(['male', 'female', 'neutral']).optional(),
  age: z.enum(['youth', 'young', 'middle', 'elder']).optional(),
  style: z.string().trim().max(500).optional(),
  avatar: bytes(256 * 1024).nullish(),
});
const local = z.strictObject({
  kind: kindSchema,
  name: text(256),
  groupName: text(80),
  keywords: z.array(text(64)).max(50),
  sceneHint: z.string().trim().max(500),
  loop: z.boolean(),
  fileName: text(256).refine((s) => !/[/\\:]/.test(s)),
  audio: bytes(128 * 1024 * 1024),
});
const rootOf = (db: DatabaseSync) =>
  String(db.prepare('SELECT work_root FROM preferences WHERE id=1').get()?.work_root);
const checkRoot = (db: DatabaseSync, root: string) => {
  if (root !== rootOf(db)) throw new SpeechError('工作目录已改变，请重新保存。');
};

export const avatarUrl = async (db: DatabaseSync, id: string): Promise<string> => {
  const data = await readMedia(db, rootOf(db), id, 'image');
  return 'data:image/png;base64,' + data.toString('base64');
};

// 用户导入的文件不适用云端流式长度修正。以文件内容为准，不信任客户端传入的时长和格式。
async function audioDuration(data: Buffer, ext: string) {
  if (ext === 'wav') return waveInfo(data).seconds;
  const meta = await parseBuffer(data, undefined, { duration: true, skipCovers: true }).catch(() => null);
  const fmt = meta?.format;
  const codec = fmt?.codec ?? '';
  const valid = {
    mp3: fmt?.container === 'MPEG' && /Layer 3/i.test(codec),
    ogg: data.toString('latin1', 0, 4) === 'OggS' && /vorbis|opus|flac/i.test(codec),
    opus: data.toString('latin1', 0, 4) === 'OggS' && /opus/i.test(codec),
    flac: fmt?.container === 'FLAC',
    m4a: data.toString('latin1', 4, 8) === 'ftyp' && /mp4a|aac|alac/i.test(codec),
    aac: /aac/i.test(codec),
  };
  if (
    !Object.hasOwn(valid, ext) ||
    !valid[ext as keyof typeof valid] ||
    !fmt?.sampleRate ||
    !fmt.numberOfChannels ||
    !fmt.duration ||
    !Number.isFinite(fmt.duration) ||
    fmt.duration <= 0
  )
    throw new SpeechError('音频损坏或格式与扩展名不符，请重新选择。');
  return fmt.duration;
}

export function libraryManagement(db: DatabaseSync): Pick<LibraryAPI, 'updateVoice' | 'importAsset' | 'removeAssets'> {
  return {
    async updateVoice(raw) {
      const patch = profile.parse(raw);
      const where = "WHERE id=? AND kind IN ('designed','cloned') AND archived_at IS NULL";
      if (!db.prepare('SELECT id FROM voices ' + where).get(patch.id)) throw new Error('音色不可编辑');
      const root = rootOf(db);
      let avatarId: string | null = null;
      if (patch.avatar) {
        const image = Buffer.from(patch.avatar);
        if (
          image.length < 33 ||
          image.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
          image.readUInt32BE(16) !== 160 ||
          image.readUInt32BE(20) !== 160
        )
          throw new SpeechError('头像格式无效。');
        avatarId = await storeAvatar(db, root, image);
      }
      checkRoot(db, root);
      const result = db
        .prepare(
          `UPDATE voices SET name=coalesce(?,name), gender=coalesce(?,gender),
        age_band=coalesce(?,age_band),style=coalesce(?,style),
        avatar_asset_id=CASE WHEN ? THEN ? ELSE avatar_asset_id END ${where}`
        )
        .run(
          patch.name ?? null,
          patch.gender ?? null,
          patch.age ?? null,
          patch.style ?? null,
          Number(patch.avatar !== undefined),
          avatarId,
          patch.id
        );
      if (result.changes !== 1) throw new Error('音色已移除');
    },
    async importAsset(raw) {
      const { audio, ...fields } = local.parse(raw);
      const root = rootOf(db);
      const data = Buffer.from(audio);
      const ext = path.extname(fields.fileName).slice(1).toLowerCase();
      const durationMs = Math.max(1, Math.round((await audioDuration(data, ext)) * 1000));
      const assetId = await storeAudio(db, root, 'imports/' + fields.kind, data, ext);
      checkRoot(db, root);
      const item: LibraryItem = {
        ...fields,
        id: randomUUID(),
        source: 'local',
        durationMs,
        addedAt: Date.now(),
        description: '',
        objectName: '',
        actionName: '',
        format: ext.toUpperCase(),
        hasAudio: true,
        wave: [],
        sizeLabel:
          data.length >= 1048576
            ? (data.length / 1048576).toFixed(2) + ' MB'
            : Math.max(1, Math.round(data.length / 1024)) + ' KB',
      };
      db.prepare(
        `INSERT INTO library_items(id,kind,source,name,group_name,keywords,scene_hint,loop,duration_ms,file_name,format,size_label,asset_id,added_at)
        VALUES(?,?,'local',?,?,?,?,?,?,?,?,?,?,?)`
      ).run(
        item.id,
        item.kind,
        item.name,
        item.groupName,
        JSON.stringify(item.keywords),
        item.sceneHint,
        Number(item.loop),
        item.durationMs,
        item.fileName,
        item.format,
        item.sizeLabel,
        assetId,
        item.addedAt
      );
      return item;
    },
    async removeAssets(rawKind, rawIds) {
      const kind = kindSchema.parse(rawKind);
      const ids = [...new Set(z.array(text(256)).min(1).parse(rawIds))];
      return transaction(db, () => {
        const remove = db.prepare('UPDATE library_items SET removed_at=? WHERE id=? AND kind=? AND removed_at IS NULL');
        const now = Date.now();
        for (const id of ids) if (remove.run(now, id, kind).changes !== 1) throw new Error('素材已移除或类型不一致');
        return ids;
      });
    },
  };
}
