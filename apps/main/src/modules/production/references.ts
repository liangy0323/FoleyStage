import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { sha, waveInfo } from '@/infrastructure/audio';
import { readAudio } from '@/infrastructure/storage';
import { MAX_REF_BYTES, MAX_REF_DURATION_MS } from './schemas';

const detectSupportedMime = (
  bytes: Buffer,
  relativePath: string
): 'audio/wav' | 'audio/mpeg' | 'audio/ogg;codecs=opus' | null => {
  const ext = relativePath.toLowerCase().split('.').pop() ?? '';
  if (
    ext === 'wav' ||
    (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WAVE')
  ) {
    return 'audio/wav';
  }
  if (ext === 'mp3') return 'audio/mpeg';
  if (ext === 'ogg' || ext === 'opus') return 'audio/ogg;codecs=opus';
  return null;
};

/**
 * 核验并解析角色绑定音色对应的合法可上传参考干声（严格区分试听权与上传权，绝不越权上传内置样音）。
 */
export const resolveAuthorizedVoiceRef = async (
  db: DatabaseSync,
  root: string,
  workspaceId: string,
  characterName: string,
  voiceId: string
): Promise<
  | {
      ok: true;
      refId: string;
      voiceId: string;
      voiceName: string;
      voiceVersion: string;
      assetId: string;
      sha256: string;
      durationMs: number;
      bytes: number;
      mime: 'audio/wav' | 'audio/mpeg' | 'audio/ogg;codecs=opus';
      source: 'design' | 'clone' | 'builtin' | 'derived';
      rightsRef: string;
    }
  | {
      ok: false;
      code: 'RIGHTS' | 'REFERENCE';
      message: string;
    }
> => {
  const voiceRow = db
    .prepare(
      `SELECT id, kind, name, version, workspace_id, sample_asset_id, clone_source_id, job_id, rights_ref, archived_at
       FROM voices WHERE id = ? AND speech_engine='qwen' AND id NOT IN (SELECT voice_id FROM voice_cloud_deletions)`
    )
    .get(voiceId);

  if (!voiceRow || voiceRow.archived_at !== null) {
    return { ok: false, code: 'REFERENCE', message: `角色「${characterName}」所选音色已删除或不可用，请重新选声。` };
  }
  const voiceName = String(voiceRow.name);
  const voiceKind = String(voiceRow.kind);
  const voiceWorkspace = voiceRow.workspace_id === null ? null : String(voiceRow.workspace_id);

  if (voiceWorkspace && voiceWorkspace !== workspaceId) {
    return {
      ok: false,
      code: 'RIGHTS',
      message: `角色「${characterName}」的音色「${voiceName}」属于其他百炼业务空间（${voiceWorkspace}），请切回原空间或更换音色。`,
    };
  }

  const latestRef = db
    .prepare(
      `SELECT r.id, r.asset_id, r.duration_ms, r.bytes, r.mime, r.source, r.rights_ref, r.revoked_at,
              a.sha256, a.relative_path
       FROM voice_refs r
       JOIN assets a ON a.id = r.asset_id
       WHERE r.voice_id = ?
       ORDER BY r.rowid DESC LIMIT 1`
    )
    .get(voiceId);

  if (latestRef) {
    if (latestRef.revoked_at !== null) {
      return {
        ok: false,
        code: 'RIGHTS',
        message: `角色「${characterName}」的音色「${voiceName}」参考音频上传授权已撤销，请重新授权或更换音色。`,
      };
    }
    try {
      const bytes = await readAudio(db, root, String(latestRef.asset_id));
      const actualSha = sha(bytes);
      if (actualSha !== String(latestRef.sha256)) {
        return {
          ok: false,
          code: 'REFERENCE',
          message: `角色「${characterName}」的参考音频已损坏，请重新保存音色或更换音色。`,
        };
      }
      if (bytes.length > MAX_REF_BYTES || Number(latestRef.duration_ms) > MAX_REF_DURATION_MS) {
        return {
          ok: false,
          code: 'REFERENCE',
          message: `角色「${characterName}」的参考音频超出千问 Next 限制（须不超过 30 秒且不超过 10 MB）。`,
        };
      }
      return {
        ok: true,
        refId: String(latestRef.id),
        voiceId,
        voiceName,
        voiceVersion: String(voiceRow.version),
        assetId: String(latestRef.asset_id),
        sha256: actualSha,
        durationMs: Number(latestRef.duration_ms),
        bytes: bytes.length,
        mime: String(latestRef.mime) as 'audio/wav' | 'audio/mpeg' | 'audio/ogg;codecs=opus',
        source: String(latestRef.source) as 'design' | 'clone' | 'builtin' | 'derived',
        rightsRef: String(latestRef.rights_ref),
      };
    } catch {
      return {
        ok: false,
        code: 'REFERENCE',
        message: `角色「${characterName}」缺少本地参考音频文件，无法上传至千问 Next。`,
      };
    }
  }

  if (voiceKind === 'builtin') {
    return {
      ok: false,
      code: 'RIGHTS',
      message: `角色「${characterName}」绑定的旧版音色「${voiceName}」已停用，请先更换为个人设计或克隆音色后再试制。`,
    };
  }

  const candidateAssetIds =
    voiceKind === 'cloned'
      ? [voiceRow.sample_asset_id, voiceRow.clone_source_id].filter((id): id is string => Boolean(id))
      : [voiceRow.sample_asset_id].filter((id): id is string => Boolean(id));

  const rightsRef =
    (voiceRow.rights_ref ? String(voiceRow.rights_ref) : '') ||
    (voiceRow.job_id ? `generation_jobs/${String(voiceRow.job_id)}` : '');

  if (!rightsRef) {
    return {
      ok: false,
      code: 'RIGHTS',
      message: `角色「${characterName}」的音色「${voiceName}」缺少有效权利授权记录，无法上传参考音频。`,
    };
  }

  let lastReason = `角色「${characterName}」的音色「${voiceName}」缺少可用的本地参考音频文件。`;
  for (const assetId of candidateAssetIds) {
    const assetRow = db
      .prepare("SELECT id, sha256, relative_path FROM assets WHERE id = ? AND kind = 'audio'")
      .get(assetId);
    if (!assetRow) continue;
    try {
      const bytes = await readAudio(db, root, String(assetRow.id));
      const mime = detectSupportedMime(bytes, String(assetRow.relative_path));
      if (!mime) {
        lastReason = `角色「${characterName}」的参考音频格式不受千问 Next 支持（需 WAV / MP3 / OGG Opus）。`;
        continue;
      }
      if (bytes.length > MAX_REF_BYTES) {
        lastReason = `角色「${characterName}」的参考音频超过 10 MB 上限，无法上传。`;
        continue;
      }
      let durationMs = 0;
      if (mime === 'audio/wav') {
        durationMs = Math.round(waveInfo(bytes).seconds * 1000);
      } else {
        durationMs = Math.max(1000, Math.round((bytes.length / 16000) * 1000));
      }
      if (durationMs < 1 || durationMs > MAX_REF_DURATION_MS) {
        lastReason = `角色「${characterName}」的参考音频时长为 ${(durationMs / 1000).toFixed(1)} 秒，超出千问 Next 30 秒上限。`;
        continue;
      }
      const refId = `ref-${voiceId}-${randomUUID().slice(0, 8)}`;
      const source = voiceKind === 'cloned' ? 'clone' : 'design';
      db.prepare(
        `INSERT INTO voice_refs(id, voice_id, asset_id, duration_ms, bytes, mime, source, rights_ref)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(refId, voiceId, String(assetRow.id), durationMs, bytes.length, mime, source, rightsRef);

      return {
        ok: true,
        refId,
        voiceId,
        voiceName,
        voiceVersion: String(voiceRow.version),
        assetId: String(assetRow.id),
        sha256: String(assetRow.sha256),
        durationMs,
        bytes: bytes.length,
        mime,
        source,
        rightsRef,
      };
    } catch {
      lastReason = `角色「${characterName}」的本地参考音频不可读取或已损坏。`;
    }
  }

  return { ok: false, code: 'REFERENCE', message: lastReason };
};
