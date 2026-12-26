import type { DatabaseSync } from 'node:sqlite';
import type { CharacterContextItem } from '@/types';

/**
 * 读取作品现有角色及别名列表，按创建时间稳定排序。
 */
export const readWorkCharactersContext = (db: DatabaseSync, workId: string): CharacterContextItem[] => {
  const aliasesByChar = new Map<string, string[]>();
  for (const row of db.prepare('SELECT character_id, alias FROM character_aliases WHERE work_id = ?').all(workId)) {
    const cid = String(row.character_id);
    const list = aliasesByChar.get(cid) ?? [];
    list.push(String(row.alias));
    aliasesByChar.set(cid, list);
  }
  return db
    .prepare(
      'SELECT id, name, role_type, story_profile, voice_id,gender,age_band FROM characters WHERE work_id = ? ORDER BY rowid ASC'
    )
    .all(workId)
    .map((row) => {
      const id = String(row.id);
      return {
        id,
        name: String(row.name),
        roleType: String(row.role_type),
        gender: row.gender ? String(row.gender) : undefined,
        ageBand: row.age_band ? String(row.age_band) : undefined,
        storyProfile: String(row.story_profile ?? ''),
        aliases: aliasesByChar.get(id) ?? [],
        voiceId: row.voice_id === null ? null : String(row.voice_id),
      };
    });
};

/**
 * 按当前片段出场相关性压缩角色表：
 * 出场角色与旁白保留完整设定；未出场角色仅保留最小 ID/姓名/别名防撞名。
 */
export const compactCastForText = (
  cast: ReadonlyArray<CharacterContextItem>,
  activeText: string,
  strictOnlyActive = false
): Array<Record<string, unknown>> => {
  const isRelevant = (item: CharacterContextItem): boolean =>
    item.roleType === 'narrator' || [item.name, ...item.aliases].some((name) => name && activeText.includes(name));

  if (strictOnlyActive) {
    return cast
      .filter((item) => item.roleType === 'lead' || isRelevant(item))
      .map((item) => ({
        id: item.id,
        name: item.name,
        roleType: item.roleType,
        storyProfile: item.storyProfile,
        aliases: item.aliases,
      }));
  }

  return cast.map((item) =>
    isRelevant(item)
      ? {
          id: item.id,
          name: item.name,
          roleType: item.roleType,
          storyProfile: item.storyProfile,
          aliases: item.aliases,
        }
      : { id: item.id, name: item.name, aliases: item.aliases }
  );
};
