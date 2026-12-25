import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { LibraryAPI, LibraryItem } from '@foleystage/shared';
import type { SettingsService } from '@/modules/settings';
import { deletePersonalVoices, listPersonalVoices, qwenTransport } from '@/modules/voices';
import { listWorks } from '@/modules/works/repository';
import { readAudio, readBuiltinCatalog } from '@/infrastructure/storage';
import type { SpeechTransport } from '@/types';
import { libraryManagement } from './management';
import { readStudioCounts } from './studio-counts';

export const createLibrary = (
  db: DatabaseSync,
  settings?: Pick<SettingsService, 'speechConnection'>,
  client: SpeechTransport = qwenTransport
): LibraryAPI => ({
  ...libraryManagement(db),
  async packStatus() {
    return readBuiltinCatalog().size > 0;
  },
  deletePersonalVoices: (raw) => deletePersonalVoices(db, raw, settings, client),
  async audio(raw) {
    const id = z.string().min(1).max(256).parse(raw);
    const row = db
      .prepare(
        'SELECT l.asset_id,p.work_root FROM library_items l JOIN preferences p ON p.id=1 WHERE l.id=? AND l.removed_at IS NULL'
      )
      .get(id);
    if (!row?.asset_id) throw new Error('缺少音频文件。');
    return readAudio(db, String(row.work_root), String(row.asset_id));
  },
  async stats() {
    return readStudioCounts(db);
  },
  voices: () => listPersonalVoices(db),
  async assets() {
    const builtins = readBuiltinCatalog();
    return db
      .prepare(
        "SELECT l.*, json_extract(j.receipt_json,'$.wave') AS waveform FROM library_items l LEFT JOIN generation_jobs j ON j.id=l.job_id WHERE l.removed_at IS NULL ORDER BY l.added_at DESC,l.sort_order,l.id"
      )
      .all()
      .map(
        (row): LibraryItem => ({
          id: String(row.id),
          kind: row.kind as LibraryItem['kind'],
          source: row.source as LibraryItem['source'],
          name: String(row.name),
          groupName: String(row.group_name),
          keywords: JSON.parse(String(row.keywords)),
          sceneHint: String(row.scene_hint ?? ''),
          description: String(row.description ?? ''),
          objectName: String(row.object_name ?? ''),
          actionName: String(row.action_name ?? ''),
          loop: !!row.loop,
          durationMs: Number(row.duration_ms),
          fileName: String(row.file_name),
          format: String(row.format),
          sizeLabel: String(row.size_label),
          addedAt: Number(row.added_at),
          hasAudio: !!row.asset_id && (row.source !== 'builtin' || builtins.has(String(row.id))),
          wave:
            row.source === 'builtin'
              ? (builtins.get(String(row.id))?.wave ?? [])
              : JSON.parse(String(row.waveform ?? '[]')),
        })
      );
  },
  async activity() {
    return db
      .prepare('SELECT local_day,work_id,episode_id,kind FROM activity')
      .all()
      .map((row) => ({
        dateKey: String(row.local_day),
        dramaId: String(row.work_id),
        episodeId: String(row.episode_id),
        kind: row.kind === 'script' ? ('writing' as const) : ('producing' as const),
      }));
  },
  async works() {
    return listWorks(db);
  },
});
