import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { DraftCastCharacter } from '@foleystage/shared';
import { RESERVED_NARRATOR_NAME, WorkError, assertBindableVoice, rootOf } from '@/core/works';

const safeWorkDir = (workRoot: string, workId: string): string => {
  if (!workId || workId.includes('..') || /[\\/:*?"<>|]/.test(workId)) {
    throw new WorkError('作品标识无效。');
  }
  return path.join(workRoot, 'projects', workId);
};

/**
 * 返回作品故事档案副本路径：`<workRoot>/projects/<workId>/book.md`。
 */
export const workBookMdPath = (workRoot: string, workId: string): string =>
  path.join(safeWorkDir(workRoot, workId), 'book.md');

/**
 * 将权威数据库稿 works.outline_md 原子同步至 `<workRoot>/projects/<workId>/book.md` 可重建副本。
 */
export const syncWorkBookMdCopy = async (workRoot: string, workId: string, outlineMd: string | null): Promise<void> => {
  const trimmed = outlineMd?.trim();
  if (!trimmed) return;
  const dir = safeWorkDir(workRoot, workId);
  const target = path.join(dir, 'book.md');
  const tmp = path.join(dir, `.book-${randomUUID()}.tmp`);
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(tmp, trimmed + '\n', 'utf8');
    await rename(tmp, target);
  } catch {
    await unlink(tmp).catch(() => undefined);
  }
};

/**
 * 核对受管副本 `<workRoot>/projects/<workId>/book.md`：若已被外部删除或内容落后，立即按 works.outline_md 无损重建。
 */
export const ensureWorkBookMdCopy = async (db: DatabaseSync, workId: string): Promise<boolean> => {
  const row = db.prepare('SELECT outline_md FROM works WHERE id = ?').get(workId);
  const outlineMd = row?.outline_md ? String(row.outline_md).trim() : '';
  if (!outlineMd) return false;
  const target = workBookMdPath(rootOf(db), workId);
  const expected = outlineMd + '\n';
  try {
    const existing = await readFile(target, 'utf8');
    if (existing === expected) return false;
  } catch {
    // 副本缺失，按数据库权威稿重建
  }
  await syncWorkBookMdCopy(rootOf(db), workId, outlineMd);
  return true;
};

/**
 * 删除作品时顺带清理可重建的 `<workRoot>/projects/<workId>/book.md` 副本。
 */
export const removeWorkBookMdCopy = async (workRoot: string, workId: string): Promise<void> => {
  try {
    const target = workBookMdPath(workRoot, workId);
    await rm(target, { force: true });
  } catch {
    // 忽略已缺失的副本文件
  }
};

/**
 * 在已有事务内应用已确认的角色与音色草稿（绝不新增第二位旁白，按姓名/ID 增量合并，保留既有角色）。
 */
export const applyDraftCastInTx = (
  db: DatabaseSync,
  workId: string,
  cast: ReadonlyArray<DraftCastCharacter> | undefined
): void => {
  if (!cast?.length) return;

  const existingChars = db
    .prepare('SELECT id, name FROM characters WHERE work_id = ?')
    .all(workId)
    .map((row) => ({ id: String(row.id), name: String(row.name) }));
  const existingById = new Set(existingChars.map((c) => c.id));
  const existingByName = new Map(existingChars.map((c) => [c.name, c.id]));

  for (const role of cast) {
    const saveAdvice=(id:string)=>{
      if(role.voiceAdvice) db.prepare(`INSERT INTO character_voice_advice(work_id,character_id,prompt,preview,used_outline)
        VALUES(?,?,?,?,?) ON CONFLICT(work_id,character_id) DO NOTHING`)
        .run(workId,id,role.voiceAdvice.prompt,role.voiceAdvice.preview,Number(role.voiceAdvice.usedOutline));
    };
    const aliases = [...new Set((role.aliases ?? []).map((a) => a.trim()).filter(Boolean))];
    const voiceId = role.voiceId || null;
    if (voiceId) assertBindableVoice(db, voiceId);

    if (role.roleType === 'narrator' || role.id === 'narrator') {
      db.prepare(
        `UPDATE characters SET name = ?, story_profile = coalesce(?, story_profile), voice_id = coalesce(?, voice_id)
         WHERE work_id = ? AND id = 'narrator'`
      ).run(role.name.trim() || '旁白', role.storyProfile.trim() || null, voiceId, workId);
      db.prepare("UPDATE characters SET gender=coalesce(gender,?),age_band=coalesce(age_band,?) WHERE work_id=? AND id='narrator'")
        .run(role.gender??null,role.ageBand??null,workId);
      saveAdvice('narrator');
      if (aliases.length > 0) {
        db.prepare("DELETE FROM character_aliases WHERE work_id = ? AND character_id = 'narrator'").run(workId);
        const insAlias = db.prepare(
          "INSERT OR IGNORE INTO character_aliases(work_id, character_id, alias) VALUES (?, 'narrator', ?)"
        );
        for (const alias of aliases) insAlias.run(workId, alias);
      }
      continue;
    }

    const cleanName = role.name.trim();
    if (!cleanName) continue;
    if (cleanName === RESERVED_NARRATOR_NAME || aliases.includes(RESERVED_NARRATOR_NAME)) {
      throw new WorkError('「旁白」是全剧自带的角色，请换一个姓名或别称。');
    }

    const matchedId =
      (role.id && existingById.has(role.id) ? role.id : undefined) ?? existingByName.get(cleanName);

    if (matchedId) {
      saveAdvice(matchedId);
      db.prepare(
        `UPDATE characters
         SET name = ?, role_type = ?, story_profile = coalesce(?, story_profile),
             gender = coalesce(?, gender), age_band = coalesce(?, age_band),
             voice_id = coalesce(?, voice_id)
         WHERE work_id = ? AND id = ?`
      ).run(
        cleanName,
        role.roleType,
        role.storyProfile.trim() || null,
        role.gender ?? null,
        role.ageBand ?? null,
        voiceId,
        workId,
        matchedId
      );
      if (aliases.length > 0) {
        const insAlias = db.prepare(
          'INSERT OR IGNORE INTO character_aliases(work_id, character_id, alias) VALUES (?, ?, ?)'
        );
        for (const alias of aliases) insAlias.run(workId, matchedId, alias);
      }
    } else {
      const newCharId = randomUUID();
      db.prepare(
        `INSERT INTO characters(work_id, id, name, role_type, story_profile, gender, age_band, evidence, voice_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        workId,
        newCharId,
        cleanName,
        role.roleType,
        role.storyProfile.trim() || null,
        role.gender ?? null,
        role.ageBand ?? null,
        role.evidence?.trim() || null,
        voiceId
      );
      saveAdvice(newCharId);
      existingById.add(newCharId);
      existingByName.set(cleanName, newCharId);
      if (aliases.length > 0) {
        const insAlias = db.prepare(
          'INSERT OR IGNORE INTO character_aliases(work_id, character_id, alias) VALUES (?, ?, ?)'
        );
        for (const alias of aliases) insAlias.run(workId, newCharId, alias);
      }
    }
  }
};
