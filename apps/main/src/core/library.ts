import { avatarUrl, libraryManagement } from './library-management';
import { readAudio } from '@/speech/files';
import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import type { LibraryAPI, LibraryItem, SavedVoice } from '@foleystage/shared';
import { readStudioCounts } from './workspace-repository';
import { readBuiltinCatalog } from './builtin-library';
import { transaction } from './database';

export const createLibrary = (db: DatabaseSync): LibraryAPI => ({
  ...libraryManagement(db),
  async packStatus() {
    return readBuiltinCatalog().size > 0;
  },
  async deletePersonalVoices(raw) {
    const ids = [...new Set(z.array(z.uuid()).min(1).parse(raw))];
    // 只移除个人音色。voice_detach 在同一事务内解除绑定，原录音及计费回执保留。
    return transaction(db, () => {
      const count = db.prepare('SELECT count(*) AS n FROM characters WHERE voice_id=?');
      const remove = db.prepare(
        "UPDATE voices SET archived_at=? WHERE id=? AND kind IN ('designed','cloned') AND archived_at IS NULL"
      );
      const now = Date.now();
      let detachedBindingCount = 0;
      for (const id of ids) {
        detachedBindingCount += Number(count.get(id)?.n);
        if (remove.run(now, id).changes !== 1) throw new Error('音色不可删除或已移除。');
      }
      return { deletedIds: ids, detachedBindingCount };
    });
  },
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
  async voices() {
    const rows = db
      .prepare(
        `SELECT v.id,v.name,v.avatar_asset_id,v.remote_id,v.workspace_id,v.model,v.gender,v.age_band,v.style,v.preview_text,v.created_at,v.original_prompt,
 v.kind,a.relative_path AS source_path,v.clone_file_name,v.clone_duration_ms,v.clone_bytes,v.normalized,
 (SELECT json_extract(j.receipt_json,'$.durationMs') FROM generation_jobs j WHERE j.result_asset_id=v.sample_asset_id AND (j.id=v.job_id OR j.parent_id=v.job_id) LIMIT 1) AS duration
 FROM voices v LEFT JOIN assets a ON a.id=v.clone_source_id WHERE v.kind IN ('designed','cloned') AND v.archived_at IS NULL ORDER BY v.created_at DESC,v.rowid DESC`
      )
      .all();
    const items = rows.map(
      (row): SavedVoice => ({
        id: String(row.id),
        name: String(row.name),
        remoteId: String(row.remote_id),
        model: String(row.model),
        workspaceId: String(row.workspace_id),
        gender: row.gender as SavedVoice['gender'],
        age: row.age_band as SavedVoice['age'],
        style: String(row.style ?? ''),
        previewText: String(row.preview_text ?? ''),
        durationMs: Number(row.duration ?? 0),
        createdAt: Number(row.created_at),
        prompt: String(row.original_prompt ?? ''),
        clone:
          row.kind === 'cloned'
            ? {
                fileName: String(row.clone_file_name),
                relativePath: String(row.source_path ?? ''),
                durationMs: Number(row.clone_duration_ms),
                size: Number(row.clone_bytes),
                normalized: !!row.normalized,
              }
            : null,
      })
    );
    // 头像独立存储，丢失某张头像时回退到默认图，不影响样音和其他资料。
    for (const [index, row] of rows.entries()) {
      if (row.avatar_asset_id)
        items[index].avatarUrl = await avatarUrl(db, String(row.avatar_asset_id)).catch(() => undefined);
    }
    const bindings = db
      .prepare(
        'SELECT c.voice_id,c.work_id,w.title,c.id,c.name FROM characters c JOIN works w ON w.id=c.work_id WHERE c.voice_id IS NOT NULL'
      )
      .all()
      .map((row) => ({
        voiceId: String(row.voice_id),
        dramaId: String(row.work_id),
        dramaTitle: String(row.title),
        characterId: String(row.id),
        characterName: String(row.name),
      }));
    return { items, bindings };
  },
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
    const episodes = db.prepare(`SELECT e.id,e.title,e.number,e.last_edited_at,m.duration_ms
 FROM episodes e LEFT JOIN mixes m ON m.work_id=e.work_id AND m.episode_id=e.id AND m.rev=e.mix_rev
 WHERE e.archived_at IS NULL AND e.work_id=? ORDER BY e.last_edited_at DESC,e.number`);
    return db
      .prepare('SELECT id,title,created_at,updated_at FROM works ORDER BY updated_at DESC,id')
      .all()
      .map((w) => {
        const list = episodes.all(w.id).map((ep) => {
          const sec = Math.floor(Number(ep.duration_ms) / 1000);
          return {
            id: String(ep.id),
            title: String(ep.title),
            index: Number(ep.number),
            planned: ep.last_edited_at === null,
            editedAtMs: ep.last_edited_at === null ? undefined : Number(ep.last_edited_at),
            durationText: ep.duration_ms
              ? [Math.floor(sec / 60), sec % 60].map((n) => String(n).padStart(2, '0')).join(':')
              : '',
          };
        });
        return {
          id: String(w.id),
          title: String(w.title),
          createdAtMs: Number(w.created_at),
          updatedAtMs: Number(w.updated_at),
          episodes: list,
          lastEditedEpisodeId: list.find((ep) => !ep.planned)?.id,
        };
      });
  },
});
