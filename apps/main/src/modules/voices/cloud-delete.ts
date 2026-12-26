import { listArkPresets } from './ark-presets';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { LibraryAPI, SavedVoice, SpeechCandidateCleanupResult } from '@foleystage/shared';
import type { SettingsService } from '@/modules/settings';
import type { SpeechTransport } from '@/types';
import { transaction } from '@/infrastructure/database';
import { SpeechError } from '@/infrastructure/audio';
import { readMedia, storeAvatar } from '@/infrastructure/storage';
import { PLUS, qwenTransport } from './qwen';

const deleting = new Set<string>();

const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !s.includes('\0'));
const bytes = (max: number) => z.instanceof(Uint8Array).refine((b) => b.byteLength > 0 && b.byteLength <= max);
const profileSchema = z.strictObject({
  id: z.uuid(),
  name: text(128).optional(),
  gender: z.enum(['male', 'female', 'neutral']).optional(),
  age: z.enum(['youth', 'young', 'middle', 'elder']).optional(),
  style: z.string().trim().max(500).optional(),
  avatar: bytes(256 * 1024).nullish(),
});

const rootOf = (db: DatabaseSync): string =>
  String(db.prepare('SELECT work_root FROM preferences WHERE id=1').get()?.work_root);

const checkRoot = (db: DatabaseSync, root: string): void => {
  if (root !== rootOf(db)) throw new SpeechError('工作目录已改变，请重新保存。');
};

export const voiceAvatarUrl = async (db: DatabaseSync, id: string): Promise<string> => {
  const data = await readMedia(db, rootOf(db), id, 'image');
  return 'data:image/png;base64,' + data.toString('base64');
};

export const updatePersonalVoice = async (
  db: DatabaseSync,
  raw: Parameters<LibraryAPI['updateVoice']>[0]
): Promise<void> => {
  const patch = profileSchema.parse(raw);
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
};

export const listPersonalVoices = async (db: DatabaseSync): Promise<Awaited<ReturnType<LibraryAPI['voices']>>> => {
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
  for (const [index, row] of rows.entries()) {
    if (row.avatar_asset_id)
      items[index].avatarUrl = await voiceAvatarUrl(db, String(row.avatar_asset_id)).catch(() => undefined);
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
  return { items, bindings, presets: listArkPresets(db) };
};

export const deletePersonalVoices = async (
  db: DatabaseSync,
  raw: readonly string[],
  settings?: Pick<SettingsService, 'speechConnection'>,
  client: SpeechTransport = qwenTransport
): Promise<Awaited<ReturnType<LibraryAPI['deletePersonalVoices']>>> => {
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
            db.prepare('INSERT INTO voice_cloud_deletions VALUES(?,?,?)').run(id, receipt.data.request_id, Date.now());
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
};

const cleaningJobs = new Set<string>();

/** 保存事务与异步云端删除共用同一候选互斥标记。 */
export const isCleaningCandidate = (id: string): boolean => cleaningJobs.has(id);

/**
 * 安全清理未采用的云端设计候选音色（结合 S7-029 与 job_cloud_deletions 审计表）：
 * 五重保护：仅限 design + ready + remote_id 非空、尚未清理、未保存到 voices、未被 characters 引用、且匹配原业务空间与模型。
 * 绝不误删已保存/已绑定/被他剧引用的音色，且完整保留 generation_jobs 与 billing_records 核账记录。
 */
export const cleanupUnadoptedDesignCandidates = async (
  db: DatabaseSync,
  rawJobIds: unknown,
  settings?: Pick<SettingsService, 'speechConnection'>,
  client: SpeechTransport = qwenTransport
): Promise<SpeechCandidateCleanupResult> => {
  const inputIds = [...new Set(z.array(z.uuid()).min(1).max(30).parse(rawJobIds))];
  const cleanedIds: string[] = [];
  const skippedIds: string[] = [];
  const failures: Array<{ jobId: string; message: string }> = [];

  for (const requestedId of inputIds) {
    const rawRow = db
      .prepare('SELECT id, kind, parent_id, workspace_id, model, state, remote_id FROM generation_jobs WHERE id = ?')
      .get(requestedId);
    if (!rawRow) {
      skippedIds.push(requestedId);
      continue;
    }

    const targetRow =
      rawRow.kind === 'audition' && rawRow.parent_id
        ? db
            .prepare('SELECT id, kind, workspace_id, model, state, remote_id FROM generation_jobs WHERE id = ?')
            .get(String(rawRow.parent_id))
        : rawRow;

    if (!targetRow || targetRow.kind !== 'design' || targetRow.state !== 'ready' || !targetRow.remote_id) {
      skippedIds.push(requestedId);
      continue;
    }

    const jobId = String(targetRow.id);
    const remoteId = String(targetRow.remote_id);
    const wsId = String(targetRow.workspace_id);

    if (cleaningJobs.has(jobId)) {
      skippedIds.push(requestedId);
      continue;
    }

    const alreadyCleaned = db.prepare('SELECT 1 FROM job_cloud_deletions WHERE job_id = ?').get(jobId);
    if (alreadyCleaned) {
      skippedIds.push(requestedId);
      continue;
    }

    // 保护已入库音色与任何作品角色正在引用的音色（即使曾归档也不经由候选清理通道误触）
    const savedOrBound = db
      .prepare(
        `SELECT 1 FROM voices WHERE job_id = ? OR (workspace_id = ? AND remote_id = ?)
         UNION ALL
         SELECT 1 FROM characters c JOIN voices v ON v.id = c.voice_id
         WHERE v.job_id = ? OR (v.workspace_id = ? AND v.remote_id = ?)
         LIMIT 1`
      )
      .get(jobId, wsId, remoteId, jobId, wsId, remoteId);
    if (savedOrBound) {
      skippedIds.push(requestedId);
      continue;
    }

    cleaningJobs.add(jobId);
    try {
      const config = await settings?.speechConnection();
      if (!config || config.workspaceId !== wsId || String(targetRow.model) !== PLUS) {
        failures.push({ jobId: requestedId, message: '业务空间或模型与创建时不一致，无法清理此云端候选。' });
        continue;
      }

      const res = await client.post(
        config,
        'customization',
        { model: 'voice-enrollment', input: { action: 'delete_voice', voice_id: remoteId } },
        AbortSignal.timeout(30000)
      );
      const receipt = z
        .object({
          request_id: z.string().min(1),
          code: z.string().nullish(),
          output: z.strictObject({}).nullish(),
        })
        .safeParse(res.body);

      if (res.status === 401 || res.status === 403) {
        failures.push({ jobId: requestedId, message: '无云端删除权限，请核对百炼密钥。' });
        continue;
      }
      if (
        !receipt.success ||
        !(
          (res.status === 200 && receipt.data.output && !receipt.data.code) ||
          ([400, 404].includes(res.status) && receipt.data.code === 'VoiceNotFound')
        )
      ) {
        failures.push({ jobId: requestedId, message: '云端清理结果未确认，请核对百炼音色目录后重试。' });
        continue;
      }

      db.prepare(
        'INSERT OR IGNORE INTO job_cloud_deletions(job_id, remote_id, request_id, deleted_at) VALUES (?, ?, ?, ?)'
      ).run(jobId, remoteId, receipt.data.request_id, Date.now());
      cleanedIds.push(requestedId);
    } catch {
      failures.push({ jobId: requestedId, message: '云端清理请求中断，请稍后重试。' });
    } finally {
      cleaningJobs.delete(jobId);
    }
  }

  return { cleanedIds, skippedIds, failures };
};
