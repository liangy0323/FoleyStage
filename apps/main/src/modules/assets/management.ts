import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { parseBuffer } from 'music-metadata';
import { z } from 'zod';
import type { LibraryAPI, LibraryItem } from '@foleystage/shared';
import { SpeechError, waveInfo } from '@/infrastructure/audio';
import { transaction } from '@/infrastructure/database';
import { storeAudio } from '@/infrastructure/storage';
import { updatePersonalVoice } from '@/modules/voices';

const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !s.includes('\0'));
const bytes = (max: number) => z.instanceof(Uint8Array).refine((b) => b.byteLength > 0 && b.byteLength <= max);
const kindSchema = z.enum(['sfx', 'bgm']);
const localSchema = z.strictObject({
  kind: kindSchema,
  name: text(256),
  groupName: text(80),
  keywords: z.array(text(64)).max(50),
  sceneHint: z.string().trim().max(500),
  loop: z.boolean(),
  fileName: text(256).refine((s) => !/[/\\:]/.test(s)),
  audio: bytes(128 * 1024 * 1024),
});

const rootOf = (db: DatabaseSync): string =>
  String(db.prepare('SELECT work_root FROM preferences WHERE id=1').get()?.work_root);

const checkRoot = (db: DatabaseSync, root: string): void => {
  if (root !== rootOf(db)) throw new SpeechError('工作目录已改变，请重新保存。');
};

async function audioDuration(data: Buffer, ext: string): Promise<number> {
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
    updateVoice: (raw) => updatePersonalVoice(db, raw),
    async importAsset(raw) {
      const { audio, ...fields } = localSchema.parse(raw);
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
