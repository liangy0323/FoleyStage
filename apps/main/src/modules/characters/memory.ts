import type { DatabaseSync } from 'node:sqlite';

/**
 * 读取指定作品（或特定角色集合）当前有效的已确认长期演播记忆（revoked_at IS NULL）。
 * 尚无记录时诚实返回空数组，绝不伪造长期演法。
 */
export const readActiveActingMemory = (
  db: DatabaseSync,
  workId: string,
  characterIds?: readonly string[]
): Array<{
  characterId: string;
  rev: number;
  guidance: string;
  evidence: string;
  relatedCharacterId: string | null;
  approvedAt: number;
}> => {
  const rows = db
    .prepare(
      `SELECT character_id, rev, guidance, evidence, related_character_id, approved_at
       FROM acting_memory
       WHERE work_id = ? AND revoked_at IS NULL
       ORDER BY character_id ASC, rev DESC`
    )
    .all(workId);
  const allowed = characterIds?.length ? new Set(characterIds) : null;
  const result: Array<{
    characterId: string;
    rev: number;
    guidance: string;
    evidence: string;
    relatedCharacterId: string | null;
    approvedAt: number;
  }> = [];
  for (const row of rows) {
    const characterId = String(row.character_id);
    if (allowed && !allowed.has(characterId)) continue;
    result.push({
      characterId,
      rev: Number(row.rev),
      guidance: String(row.guidance),
      evidence: String(row.evidence),
      relatedCharacterId: row.related_character_id === null ? null : String(row.related_character_id),
      approvedAt: Number(row.approved_at),
    });
  }
  return result;
};
