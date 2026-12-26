import { ARK_MODEL, bindPresetInTx, findArkPreset } from '@/modules/voices/ark-presets';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  BindCharacterVoiceInput,
  DeleteCharacterInput,
  DraftCastCharacter,
  SaveCharacterInput,
  WorkCharacterRoleType,
  WorkCharacterSummary,
} from '@foleystage/shared';
import { z } from 'zod';
import { transaction } from '@/infrastructure/database';
import { SpeechError } from '@/infrastructure/audio';
import { storeCharacterAvatar } from '@/infrastructure/storage';
import { describeVoiceReference } from '@/modules/voices/binding';
import type { ReclaimableManagedFile } from '@/types';
import {
  checkRoot,
  collectUnreferencedAssetsInTx,
  detectManagedImage,
  formatZodError,
  imageBytesSchema,
  nonEmptyText,
  optionalText,
  readImageDataUrl,
  RESERVED_NARRATOR_NAME,
  rootOf,
  safeIdSchema,
  unlinkReclaimableFiles,
  WorkError,
  workIdSchema,
} from '@/modules/works/shared';

const nonNarratorRoleTypeSchema = z.enum(['lead', 'supporting', 'unspecified']);
const characterGenderSchema = z.enum(['male', 'female', 'neutral']);
const characterAgeBandSchema = z.enum(['youth', 'young', 'middle', 'elder']);
const characterIdSchema = safeIdSchema('角色标识');
const voiceIdSchema = safeIdSchema('音色标识');

const saveCharacterSchema = z.strictObject({
  workId: workIdSchema,
  id: characterIdSchema.optional(),
  name: nonEmptyText(64, '角色姓名'),
  roleType: nonNarratorRoleTypeSchema.optional(),
  storyProfile: optionalText(500, '角色描述').optional(),
  aliases: z.array(optionalText(64, '角色别称')).max(20, '别称数量不能超过 20 个。').optional(),
  gender: characterGenderSchema.nullish(),
  ageBand: characterAgeBandSchema.nullish(),
  avatar: imageBytesSchema.nullish(),
});

const bindCharacterVoiceSchema = z.strictObject({
  workId: workIdSchema,
  characterId: characterIdSchema,
  voiceId: voiceIdSchema.nullable(),
});

const deleteCharacterSchema = z.strictObject({
  workId: workIdSchema,
  characterId: characterIdSchema,
});

const normalizeAliases = (raw: readonly string[] | undefined): string[] => {
  if (!raw?.length) return [];
  const unique = new Set<string>();
  for (const item of raw) {
    const trimmed = item.trim();
    if (trimmed) unique.add(trimmed);
  }
  return [...unique];
};

export const assertBindableVoice = (db: DatabaseSync, workId: string, voiceId: string): void => {
  const engine = db.prepare('SELECT speech_engine FROM works WHERE id=?').get(workId)?.speech_engine;
  const preset = findArkPreset(voiceId);
  if (preset && engine !== 'ark') throw new WorkError('所选音色与作品配音引擎不匹配，请重新选择。');
  if (preset) bindPresetInTx(db, preset);
  const voice = db
    .prepare(
      'SELECT kind,speech_engine,remote_id,model FROM voices WHERE id = ? AND id NOT IN (SELECT voice_id FROM voice_cloud_deletions) AND archived_at IS NULL'
    )
    .get(voiceId);
  if (!voice) throw new WorkError('所选音色不存在或已移除，请重新选择。');
  if (voice.speech_engine !== engine) throw new WorkError('所选音色与作品配音引擎不匹配，请重新选择。');
  if (voice.kind === 'builtin' && voice.speech_engine === 'ark') {
    if (voice.model !== ARK_MODEL || !preset || voice.remote_id !== preset.speaker)
      throw new WorkError('火山内置音色版本不匹配，请重新选声。');
    return;
  }
  if (voice.kind === 'builtin') throw new WorkError('该旧版音色已停用，请选择我的音色或音色克隆。');
  const ref = db.prepare('SELECT revoked_at FROM voice_refs WHERE voice_id=? ORDER BY rowid DESC LIMIT 1').get(voiceId);
  if (ref && ref.revoked_at !== null) {
    throw new WorkError('该音色仅可试听，缺少有效的配音参考授权，请重新选择。');
  }
};

export const listWorkCharacters = async (
  db: DatabaseSync,
  workId: string,
  root: string
): Promise<WorkCharacterSummary[]> => {
  const aliasRows = db
    .prepare('SELECT character_id, alias FROM character_aliases WHERE work_id = ? ORDER BY rowid ASC')
    .all(workId);
  const aliasesByCharacter = new Map<string, string[]>();
  for (const aliasRow of aliasRows) {
    const cid = String(aliasRow.character_id);
    const list = aliasesByCharacter.get(cid);
    if (list) list.push(String(aliasRow.alias));
    else aliasesByCharacter.set(cid, [String(aliasRow.alias)]);
  }

  const characterRows = db
    .prepare(
      `SELECT
         c.id,
         c.name,
         c.role_type,
         c.story_profile, c.evidence, advice.prompt, advice.preview, advice.used_outline,
         c.gender,
         c.age_band,
         c.avatar_asset_id,
         c.voice_id,
         v.name AS voice_name,
         v.speech_engine,
         (SELECT revoked_at IS NULL FROM voice_refs WHERE voice_id = c.voice_id ORDER BY rowid DESC LIMIT 1) AS ref_available,
         v.kind AS voice_kind
       FROM characters c
       LEFT JOIN character_voice_advice advice ON advice.work_id=c.work_id AND advice.character_id=c.id
       LEFT JOIN voices v ON v.id = c.voice_id AND v.archived_at IS NULL AND v.id NOT IN (SELECT voice_id FROM voice_cloud_deletions)
       WHERE c.work_id = ?
       ORDER BY CASE WHEN c.role_type = 'narrator' THEN 0 ELSE 1 END, c.rowid ASC`
    )
    .all(workId);

  const characters: WorkCharacterSummary[] = [];
  for (const character of characterRows) {
    const charId = String(character.id);
    const roleType = String(character.role_type) as WorkCharacterRoleType;
    const avatarAssetId =
      roleType !== 'narrator' && character.avatar_asset_id ? String(character.avatar_asset_id) : null;
    const avatarUrl = avatarAssetId ? await readImageDataUrl(db, root, avatarAssetId) : undefined;
    const activeVoiceId = character.voice_id && character.voice_name ? String(character.voice_id) : null;
    const voiceReference = activeVoiceId
      ? describeVoiceReference(character.speech_engine, character.voice_kind)
      : undefined;
    const gender =
      character.gender === 'male' || character.gender === 'female' || character.gender === 'neutral'
        ? character.gender
        : null;
    const ageBand =
      character.age_band === 'youth' ||
      character.age_band === 'young' ||
      character.age_band === 'middle' ||
      character.age_band === 'elder'
        ? character.age_band
        : null;

    characters.push({
      id: charId,
      name: String(character.name),
      roleType,
      ...(character.prompt != null
        ? {
            voiceAdvice: {
              prompt: String(character.prompt),
              preview: String(character.preview),
              usedOutline: !!character.used_outline,
            },
          }
        : {}),
      ...(character.evidence ? { evidence: String(character.evidence) } : {}),
      storyProfile: String(character.story_profile ?? ''),
      aliases: aliasesByCharacter.get(charId) ?? [],
      gender,
      ageBand,
      avatarUrl,
      hasCustomAvatar: avatarAssetId !== null,
      voiceId: activeVoiceId,
      voicePreviewOnly:
        character.speech_engine !== 'ark' &&
        (character.ref_available === 0 || (character.voice_kind === 'builtin' && character.ref_available !== 1)),
      voiceName: activeVoiceId ? String(character.voice_name) : null,
      voiceSource: voiceReference?.source ?? null,
      ...(voiceReference ? { voiceReference } : {}),
    });
  }
  return characters;
};

export const saveWorkCharacter = async (db: DatabaseSync, rawInput: SaveCharacterInput): Promise<string> => {
  const parsed = saveCharacterSchema.safeParse(rawInput);
  if (!parsed.success) throw formatZodError(parsed.error, '角色资料格式无效，请检查后重试。');
  const input = parsed.data;
  const isNarrator = input.id === 'narrator';
  const aliases = normalizeAliases(input.aliases);

  if (!isNarrator && (input.name === RESERVED_NARRATOR_NAME || aliases.includes(RESERVED_NARRATOR_NAME))) {
    throw new WorkError('「旁白」是全剧自带的角色，请换一个姓名或别称。');
  }
  if (isNarrator && input.avatar !== undefined && input.avatar !== null) {
    throw new WorkError('本剧旁白共用固定头像，不支持上传自定义头像。');
  }

  const workRow = db.prepare('SELECT id FROM works WHERE id = ?').get(input.workId);
  if (!workRow) {
    throw new WorkError('未找到所属作品，可能已被删除。');
  }

  const root = rootOf(db);
  let nextAvatarAssetId: string | null | undefined;
  if (!isNarrator) {
    if (input.avatar === null) {
      nextAvatarAssetId = null;
    } else if (input.avatar !== undefined) {
      const buffer = Buffer.from(input.avatar);
      const { ext } = detectManagedImage(buffer);
      try {
        nextAvatarAssetId = await storeCharacterAvatar(db, root, buffer, ext);
      } catch (error) {
        if (error instanceof SpeechError) throw new WorkError(error.message, { cause: error });
        throw error;
      }
    }
  }

  let reclaimFiles: ReclaimableManagedFile[];
  try {
    reclaimFiles = transaction(db, () => {
      checkRoot(db, root);

      const existsWork = db.prepare('SELECT id FROM works WHERE id = ?').get(input.workId);
      if (!existsWork) {
        throw new WorkError('未找到所属作品，可能已被删除。');
      }

      const nextStoryProfile = input.storyProfile ? input.storyProfile : null;
      const nextGender = input.gender === undefined ? undefined : input.gender;
      const nextAgeBand = input.ageBand === undefined ? undefined : input.ageBand;

      if (input.id) {
        const existing = db
          .prepare(
            'SELECT id, name, role_type, story_profile, gender, age_band, avatar_asset_id FROM characters WHERE work_id = ? AND id = ?'
          )
          .get(input.workId, input.id);
        if (!existing) {
          throw new WorkError('未找到该角色，可能已被删除。');
        }

        const existingAliases = db
          .prepare('SELECT alias FROM character_aliases WHERE work_id = ? AND character_id = ? ORDER BY rowid ASC')
          .all(input.workId, input.id)
          .map((row) => String(row.alias));

        const prevName = String(existing.name);
        const prevRoleType = String(existing.role_type) as WorkCharacterRoleType;
        const prevProfile = existing.story_profile === null ? null : String(existing.story_profile);
        const prevGender = existing.gender === null ? null : String(existing.gender);
        const prevAgeBand = existing.age_band === null ? null : String(existing.age_band);
        const prevAvatarId = existing.avatar_asset_id === null ? null : String(existing.avatar_asset_id);

        const resolvedRoleType: WorkCharacterRoleType =
          prevRoleType === 'narrator' ? 'narrator' : (input.roleType ?? prevRoleType);
        const resolvedProfile = input.storyProfile === undefined ? prevProfile : nextStoryProfile;
        const resolvedGender = nextGender === undefined ? prevGender : nextGender;
        const resolvedAgeBand = nextAgeBand === undefined ? prevAgeBand : nextAgeBand;
        const resolvedAvatarId =
          prevRoleType === 'narrator' ? null : nextAvatarAssetId === undefined ? prevAvatarId : nextAvatarAssetId;
        const resolvedAliases = input.aliases === undefined ? existingAliases : aliases;

        const aliasesChanged =
          resolvedAliases.length !== existingAliases.length ||
          resolvedAliases.some((alias, index) => alias !== existingAliases[index]);
        const changed =
          input.name !== prevName ||
          resolvedRoleType !== prevRoleType ||
          resolvedProfile !== prevProfile ||
          resolvedGender !== prevGender ||
          resolvedAgeBand !== prevAgeBand ||
          resolvedAvatarId !== prevAvatarId ||
          aliasesChanged;

        if (!changed) {
          return [] as ReclaimableManagedFile[];
        }

        db.prepare(
          `UPDATE characters
           SET name = ?, role_type = ?, story_profile = ?, gender = ?, age_band = ?, avatar_asset_id = ?
           WHERE work_id = ? AND id = ?`
        ).run(
          input.name,
          resolvedRoleType,
          resolvedProfile,
          resolvedGender,
          resolvedAgeBand,
          resolvedAvatarId,
          input.workId,
          input.id
        );

        if (aliasesChanged) {
          db.prepare('DELETE FROM character_aliases WHERE work_id = ? AND character_id = ?').run(
            input.workId,
            input.id
          );
          const insertAlias = db.prepare('INSERT INTO character_aliases(work_id, character_id, alias) VALUES(?, ?, ?)');
          for (const alias of resolvedAliases) {
            insertAlias.run(input.workId, input.id, alias);
          }
        }

        db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(Date.now(), input.workId);

        if (prevAvatarId && prevAvatarId !== resolvedAvatarId) {
          return collectUnreferencedAssetsInTx(db, root, [prevAvatarId]);
        }
        return [] as ReclaimableManagedFile[];
      }

      const characterId = randomUUID();
      const roleType: WorkCharacterRoleType = input.roleType ?? 'unspecified';
      db.prepare(
        `INSERT INTO characters(work_id, id, name, role_type, story_profile, gender, age_band, avatar_asset_id)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        input.workId,
        characterId,
        input.name,
        roleType,
        nextStoryProfile,
        nextGender ?? null,
        nextAgeBand ?? null,
        nextAvatarAssetId ?? null
      );

      if (aliases.length > 0) {
        const insertAlias = db.prepare('INSERT INTO character_aliases(work_id, character_id, alias) VALUES(?, ?, ?)');
        for (const alias of aliases) {
          insertAlias.run(input.workId, characterId, alias);
        }
      }

      db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(Date.now(), input.workId);
      return [] as ReclaimableManagedFile[];
    });
  } catch (error) {
    if (nextAvatarAssetId) {
      try {
        const orphans = transaction(db, () => collectUnreferencedAssetsInTx(db, root, [nextAvatarAssetId]));
        await unlinkReclaimableFiles(orphans);
      } catch {
        // 保留原始写入错误。
      }
    }
    throw error;
  }

  await unlinkReclaimableFiles(reclaimFiles);
  return input.workId;
};

export const bindWorkCharacterVoice = (db: DatabaseSync, rawInput: BindCharacterVoiceInput): string => {
  const parsed = bindCharacterVoiceSchema.safeParse(rawInput);
  if (!parsed.success) throw formatZodError(parsed.error, '音色绑定参数无效，请重试。');
  const input = parsed.data;

  transaction(db, () => {
    const character = db
      .prepare('SELECT id, voice_id FROM characters WHERE work_id = ? AND id = ?')
      .get(input.workId, input.characterId);
    if (!character) {
      throw new WorkError('未找到目标角色，请刷新后重试。');
    }

    if (input.voiceId !== null) {
      assertBindableVoice(db, input.workId, input.voiceId);
    }

    const prevVoiceId = character.voice_id === null ? null : String(character.voice_id);
    if (prevVoiceId === input.voiceId) {
      return;
    }

    db.prepare('UPDATE characters SET voice_id = ? WHERE work_id = ? AND id = ?').run(
      input.voiceId,
      input.workId,
      input.characterId
    );
    db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(Date.now(), input.workId);
  });

  return input.workId;
};

export const deleteWorkCharacter = async (db: DatabaseSync, rawInput: DeleteCharacterInput): Promise<string> => {
  const parsed = deleteCharacterSchema.safeParse(rawInput);
  if (!parsed.success) throw formatZodError(parsed.error, '角色标识无效。');
  const input = parsed.data;

  if (input.characterId === 'narrator') {
    throw new WorkError('请保留作品旁白，旁白不可删除。');
  }

  const root = rootOf(db);
  let reclaimFiles: ReclaimableManagedFile[];
  try {
    reclaimFiles = transaction(db, () => {
      const existing = db
        .prepare('SELECT id, role_type, avatar_asset_id FROM characters WHERE work_id = ? AND id = ?')
        .get(input.workId, input.characterId);
      if (!existing) {
        throw new WorkError('未找到要删除的角色，可能已被移除。');
      }
      if (existing.role_type === 'narrator') {
        throw new WorkError('请保留作品旁白，旁白不可删除。');
      }

      const avatarAssetId = existing.avatar_asset_id ? String(existing.avatar_asset_id) : null;
      const deleted = db
        .prepare('DELETE FROM characters WHERE work_id = ? AND id = ?')
        .run(input.workId, input.characterId);
      if (deleted.changes !== 1) {
        throw new WorkError('删除角色失败，请刷新后重试。');
      }

      db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(Date.now(), input.workId);
      return avatarAssetId ? collectUnreferencedAssetsInTx(db, root, [avatarAssetId]) : [];
    });
  } catch (error) {
    if (error instanceof WorkError) throw error;
    const message = error instanceof Error ? error.message : '';
    if (/FOREIGN KEY/i.test(message)) {
      throw new WorkError('该角色已被剧本或录音引用，当前不可删除。', { cause: error });
    }
    throw error;
  }

  await unlinkReclaimableFiles(reclaimFiles);
  return input.workId;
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
    const saveAdvice = (id: string): void => {
      if (role.voiceAdvice) {
        db.prepare(
          `INSERT INTO character_voice_advice(work_id,character_id,prompt,preview,used_outline)
           VALUES(?,?,?,?,?) ON CONFLICT(work_id,character_id) DO NOTHING`
        ).run(workId, id, role.voiceAdvice.prompt, role.voiceAdvice.preview, Number(role.voiceAdvice.usedOutline));
      }
    };
    const aliases = [...new Set((role.aliases ?? []).map((a) => a.trim()).filter(Boolean))];
    const voiceId = role.voiceId || null;
    if (voiceId) assertBindableVoice(db, workId, voiceId);

    if (role.roleType === 'narrator' || role.id === 'narrator') {
      db.prepare(
        `UPDATE characters SET name = ?, story_profile = coalesce(?, story_profile), voice_id = coalesce(?, voice_id)
         WHERE work_id = ? AND id = 'narrator'`
      ).run(role.name.trim() || '旁白', role.storyProfile.trim() || null, voiceId, workId);
      db.prepare(
        "UPDATE characters SET gender=coalesce(gender,?),age_band=coalesce(age_band,?) WHERE work_id=? AND id='narrator'"
      ).run(role.gender ?? null, role.ageBand ?? null, workId);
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

    const matchedId = (role.id && existingById.has(role.id) ? role.id : undefined) ?? existingByName.get(cleanName);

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
