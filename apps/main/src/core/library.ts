import { avatarUrl, libraryManagement } from './library-management';
import { readAudio } from '@/speech/files';
import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import type { LibraryAPI, LibraryItem, SavedVoice } from '@foleystage/shared';
import { readStudioCounts } from './workspace-repository';
import { readBuiltinCatalog } from './builtin-library';
import { transaction } from './database';
import { listWorks } from './works';

import type { SettingsService } from '@/core/settings-service';
import type { SpeechTransport } from '@/types';
import { PLUS, qwenTransport } from '@/speech/qwen';

const deleting = new Set<string>();
export const createLibrary = (
  db: DatabaseSync,
  settings?: Pick<SettingsService, 'speechConnection'>,
  client: SpeechTransport = qwenTransport
): LibraryAPI => ({
  ...libraryManagement(db),
  async packStatus() {
    return readBuiltinCatalog().size > 0;
  },
  async deletePersonalVoices(raw) {
    const ids = [...new Set(z.array(z.uuid()).min(1).parse(raw))];
    const lookup = db.prepare(`SELECT v.kind,v.workspace_id,v.remote_id,v.model,d.request_id,
      EXISTS(SELECT 1 FROM generation_jobs g WHERE g.id=v.job_id AND g.workspace_id=v.workspace_id
        AND g.kind='design' AND g.model=v.model AND g.remote_id=v.remote_id AND g.state='ready') AS verified
      FROM voices v LEFT JOIN voice_cloud_deletions d ON d.voice_id=v.id
      WHERE v.id=? AND v.archived_at IS NULL AND v.kind IN ('designed','cloned')`);
    if (ids.some((id) => !lookup.get(id) || deleting.has(id))) throw new Error('音色已移除、正在删除或不可删除。');
    const deletedIds: string[] = [];
    const failures: { id: string; message: string }[] = [];
    let detachedBindingCount = 0;
    ids.forEach((id) => deleting.add(id));
    try {
      for (const id of ids) {
        const row = lookup.get(id);
        if (!row) {
          failures.push({ id, message: '音色已变更，请刷新。' });
          continue;
        }
        let reason = '本地移除失败，请重试。';
        try {
          if (row.kind === 'designed') {
            if (!row.request_id) {
              reason = '请核对原业务空间与语音服务配置。';
              const config = await settings?.speechConnection();
              if (
                !config ||
                !row.workspace_id ||
                config.workspaceId !== row.workspace_id ||
                row.model !== PLUS ||
                !row.verified ||
                !row.remote_id
              )
                throw new Error();
              reason = '云端结果未确认，请核对百炼音色后重试。';
              const res = await client.post(
                config,
                'customization',
                { model: 'voice-enrollment', input: { action: 'delete_voice', voice_id: row.remote_id } },
                AbortSignal.timeout(30000)
              );
              const receipt = z
                .object({
                  request_id: z.string().min(1),
                  code: z.string().optional(),
                  output: z.strictObject({}).optional(),
                })
                .safeParse(res.body);
              if (res.status === 401 || res.status === 403) reason = '无云端删除权限，请核对密钥。';
              if (
                !receipt.success ||
                !(
                  (res.status === 200 && receipt.data.output && !receipt.data.code) ||
                  ([400, 404].includes(res.status) && receipt.data.code === 'VoiceNotFound')
                )
              )
                throw new Error();
              reason = '云端已删除，请重试本地清理。';
              db.prepare('INSERT INTO voice_cloud_deletions VALUES(?,?,?)').run(
                id,
                receipt.data.request_id,
                Date.now()
              );
            }
            reason = '云端已删除，请重试本地清理。';
          }
          detachedBindingCount += transaction(db, () => {
            const n = Number(db.prepare('SELECT count(*) AS n FROM characters WHERE voice_id=?').get(id)?.n);
            if (
              db.prepare('UPDATE voices SET archived_at=? WHERE id=? AND archived_at IS NULL').run(Date.now(), id)
                .changes !== 1
            )
              throw new Error();
            return n;
          });
          deletedIds.push(id);
        } catch {
          failures.push({ id, message: reason });
        }
      }
    } finally {
      ids.forEach((id) => deleting.delete(id));
    }
    return { deletedIds, detachedBindingCount, ...(failures.length ? { failures } : {}) };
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
        `SELECT EXISTS(SELECT 1 FROM voice_cloud_deletions WHERE voice_id=v.id) AS cloud_deleted,v.id,v.name,v.avatar_asset_id,v.remote_id,v.workspace_id,v.model,v.gender,v.age_band,v.style,v.preview_text,v.created_at,v.original_prompt,
 (SELECT revoked_at IS NOT NULL FROM voice_refs WHERE voice_id = v.id ORDER BY rowid DESC LIMIT 1) AS revoked,
 v.kind,a.relative_path AS source_path,v.clone_file_name,v.clone_duration_ms,v.clone_bytes,v.normalized,
 (SELECT json_extract(j.receipt_json,'$.durationMs') FROM generation_jobs j WHERE j.result_asset_id=v.sample_asset_id AND (j.id=v.job_id OR j.parent_id=v.job_id) LIMIT 1) AS duration
 FROM voices v LEFT JOIN assets a ON a.id=v.clone_source_id WHERE v.kind IN ('designed','cloned') AND v.archived_at IS NULL ORDER BY v.created_at DESC,v.rowid DESC`
      )
      .all();
    const items = rows.map(
      (row): SavedVoice => ({
        ...(row.revoked || row.cloud_deleted ? { previewOnly: true } : {}),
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
    return listWorks(db);
  },
});
