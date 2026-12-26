import type { DatabaseSync } from 'node:sqlite';

import type { LibraryAPI } from '@foleystage/shared';
import type { SettingsService } from '@/modules/settings';
import { deletePersonalVoices, listPersonalVoices, qwenTransport } from '@/modules/voices';
import { listWorks } from '@/modules/works/repository';

import type { SpeechTransport } from '@/types';
import { updatePersonalVoice } from '@/modules/voices';
import { readStudioCounts } from './studio-counts';

export const createLibrary = (
  db: DatabaseSync,
  settings?: Pick<SettingsService, 'speechConnection'>,
  client: SpeechTransport = qwenTransport
): LibraryAPI => ({
  updateVoice: (raw) => updatePersonalVoice(db, raw),
  deletePersonalVoices: (raw) => deletePersonalVoices(db, raw, settings, client),
  async stats() {
    return readStudioCounts(db);
  },
  voices: () => listPersonalVoices(db),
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
