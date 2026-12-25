import type { DatabaseSync } from 'node:sqlite';
import type { PerformanceMemoryEntry } from '@/types';

/**
 * 读取已确认生效的长期演播记忆（acting_memory WHERE revoked_at IS NULL）。
 * 尚无记录时诚实返回空数组，绝不伪造演播记忆。
 */
export const readPerformanceMemoryContext = (
  db: DatabaseSync,
  workId: string,
  characterIds?: readonly string[],
  limit = 20
): PerformanceMemoryEntry[] => {
  const rows = db
    .prepare(
      `SELECT character_id, rev, guidance, evidence, related_character_id
       FROM acting_memory
       WHERE work_id = ? AND revoked_at IS NULL
       ORDER BY character_id ASC, rev DESC`
    )
    .all(workId);
  const allowed = characterIds?.length ? new Set(characterIds) : null;
  const out: PerformanceMemoryEntry[] = [];
  for (const row of rows) {
    const characterId = String(row.character_id);
    if (allowed && !allowed.has(characterId)) continue;
    out.push({
      characterId,
      rev: Number(row.rev),
      guidance: String(row.guidance),
      evidence: String(row.evidence),
      relatedCharacterId: row.related_character_id === null ? null : String(row.related_character_id),
    });
    if (out.length >= limit) break;
  }
  return out;
};
