import type { DatabaseSync } from 'node:sqlite';
import type { CharacterVoiceSummary, VoiceSynthesisConstraints } from '@/types';

export const NEXT_VOICE_CONSTRAINTS: VoiceSynthesisConstraints = {
  maxRefsPerSegment: 3,
  maxSegmentSeconds: 120,
};

/**
 * 读取作品角色已绑定音色的可公开声线特征（绝不读取参考音频二进制或敏感路径）。
 */
export const readBoundVoicesContext = (
  db: DatabaseSync,
  workId: string,
  characterIds?: readonly string[]
): CharacterVoiceSummary[] => {
  const rows = db
    .prepare(
      `SELECT c.id AS character_id, v.id AS voice_id, v.name AS voice_name, v.gender, v.age_band, v.style
       FROM characters c
       JOIN voices v ON v.id = c.voice_id
       WHERE c.work_id = ? AND v.archived_at IS NULL`
    )
    .all(workId);
  const allowed = characterIds?.length ? new Set(characterIds) : null;
  const out: CharacterVoiceSummary[] = [];
  for (const row of rows) {
    const characterId = String(row.character_id);
    if (allowed && !allowed.has(characterId)) continue;
    out.push({
      characterId,
      voiceId: String(row.voice_id),
      voiceName: String(row.voice_name),
      gender: row.gender === null ? null : String(row.gender),
      ageBand: row.age_band === null ? null : String(row.age_band),
      style: String(row.style ?? ''),
    });
  }
  return out;
};
