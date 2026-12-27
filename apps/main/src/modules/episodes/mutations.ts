import { logDiagnostic } from '@/infrastructure/logging';
import { estimateRecordingLineMs } from '@/utils/modules/recording-boundaries';
import { RECORDING_POLICIES } from '@/utils/modules/recording-policies';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type {
  BatchAssignSpeakerInput,
  CreateSingleEpisodeInput,
  CreateSingleEpisodeResult,
  DraftCastCharacter,
  EpisodeLine,
  EpisodeScriptMutationResult,
  EpisodeSegment,
  EpisodeSoundCue,
  EpisodeStudioDetail,
  RemoveSoundCueInput,
  SaveSoundCueInput,
  SkipPendingCuesInput,
  ToggleSegmentBreakInput,
  UpdateEpisodeLineInput,
  UpdateSegmentSoundInput,
} from '@foleystage/shared';
import { SpeechError } from '@/infrastructure/audio';
import { transaction } from '@/infrastructure/database';
import { storeCover, unlinkManagedFile } from '@/infrastructure/storage';
import { syncWorkBookMdCopy } from '@/modules/books/archive';
import { applyDraftCastInTx } from '@/modules/characters';
import { detectManuscriptKind, suggestEpisodeTitleFromBody } from '@/modules/director/prepare-helpers';
import { planBoundaries } from '@/modules/production/segment-limits';
import { detectManagedImage, RESERVED_NARRATOR_NAME, rootOf, WorkError } from '@/modules/works/shared';
import { insertPublishedScriptInTx, readEpisodeDetailInternal } from './snapshot';

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const idSchema = z.string().trim().min(1).max(160);
const modeSchema = z.enum(['adapt', 'faithful', 'script']);
const roleTypeSchema = z.enum(['narrator', 'lead', 'supporting', 'unspecified']);
const genderSchema = z.enum(['male', 'female', 'neutral']);
const ageBandSchema = z.enum(['youth', 'young', 'middle', 'elder']);
const imageBytesSchema = z.custom<Uint8Array>(
  (val) => val instanceof Uint8Array || Buffer.isBuffer(val),
  '图片格式无效，请选择 JPG、PNG 或 WebP 图片。'
);

const draftCastSchema: z.ZodType<DraftCastCharacter> = z.strictObject({
  id: idSchema.optional(),
  name: z.string().trim().min(1, '请填写角色名称。').max(64),
  roleType: roleTypeSchema,
  storyProfile: z.string().trim().max(500).default(''),
  aliases: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  gender: genderSchema.nullish(),
  ageBand: ageBandSchema.nullish(),
  voiceId: idSchema.nullish(),
  voiceAdvice: z
    .strictObject({ prompt: z.string().max(500), preview: z.string().max(200), usedOutline: z.boolean() })
    .optional(),
  evidence: z.string().trim().max(400).optional(),
});

const createSingleEpisodeSchema = z
  .strictObject({
    operationId: idSchema.optional(),
    workId: idSchema.optional(),
    work: z
      .strictObject({
        title: z.string().trim().min(1, '请填写作品名称。').max(120),
        author: z.string().trim().max(120).optional().default(''),
        synopsis: z.string().trim().max(2000).optional().default(''),
        defaultMode: modeSchema.optional(),
        speechEngine: z.enum(['qwen', 'ark'], { error: '请选择整部有声剧使用的配音引擎。' }),
        cover: imageBytesSchema.nullish(),
        outlineMd: z.string().trim().max(200_000).optional(),
      })
      .optional(),
    episodeTitle: z.string().trim().max(120).optional().default(''),
    mode: modeSchema,
    manuscriptText: z
      .string()
      .refine((v) => v.trim().length > 0, '请粘贴或导入非空的本集原稿。')
      .refine((v) => v.length <= 2_000_000, '单集原稿不能超过 2,000,000 字。'),
    fileName: z.string().trim().max(256).optional().default(''),
    cast: z.array(draftCastSchema).max(60).optional(),
  })
  .refine((data) => Boolean(data.workId) !== Boolean(data.work), '创建单集须指定已有作品或提供新作品资料。');

const updateLineSchema = z
  .strictObject({
    workId: idSchema,
    episodeId: idSchema,
    baseScriptRev: z.number().int().positive(),
    lineId: idSchema,
    characterId: idSchema.optional(),
    newCharacterName: z.string().trim().min(1).max(64).optional(),
    direction: z.string().trim().min(1, '请填写具体的演播指导。').max(1000).optional(),
  })
  .refine((data) => !(data.characterId && data.newCharacterName), '选择已有角色与新建角色不能同时提交。')
  .refine(
    (data) => data.characterId !== undefined || data.newCharacterName !== undefined || data.direction !== undefined,
    '未提供需要保存的台词改动。'
  );

const batchAssignSchema = z.strictObject({
  includeAssigned: z.boolean().optional(),
  workId: idSchema,
  episodeId: idSchema,
  baseScriptRev: z.number().int().positive(),
  lineIds: z.array(idSchema).min(1).max(500),
  characterId: idSchema,
});

const saveSoundCueSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  baseScriptRev: z.number().int().positive(),
  cueId: idSchema.optional(),
  kind: z.enum(['sfx', 'bgm']),
  libraryItemId: idSchema,
  startLineId: idSchema,
  endLineId: idSchema.nullish(),
  anchorKind: z.enum(['start', 'middle', 'end']),
  waitBeforeNextLine: z.boolean().optional().default(false),
  playMode: z.enum(['once', 'loop']).optional(),
  gainDb: z.number().min(-40).max(12),
  fadeInMs: z.number().int().min(0).max(10000),
  fadeOutMs: z.number().int().min(0).max(10000),
});

const removeSoundCueSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  baseScriptRev: z.number().int().positive(),
  cueId: idSchema,
});

const toggleSegmentBreakSchema = z.strictObject({
  fitLimits: z.boolean().optional(),
  workId: idSchema,
  episodeId: idSchema,
  baseScriptRev: z.number().int().positive(),
  lineId: idSchema,
});

const updateSegmentSoundSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  baseScriptRev: z.number().int().positive(),
  segmentId: idSchema,
  sceneSound: z.string().trim().max(500).nullable(),
});

const skipPendingCuesSchema = z.strictObject({
  generateCueIds: z.array(idSchema).min(1).optional(),
  workId: idSchema,
  episodeId: idSchema,
  baseScriptRev: z.number().int().positive(),
});

export const createSingleEpisode = async (
  db: DatabaseSync,
  rawInput: CreateSingleEpisodeInput,
  verifyImage?: (bytes: Buffer) => void
): Promise<CreateSingleEpisodeResult> => {
  const parsed = createSingleEpisodeSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new WorkError(parsed.error.issues[0]?.message || '单集原稿信息无效，请检查后重试。');
  }
  const input = parsed.data;
  const root = rootOf(db);
  const operationHash = digest({
    workId: input.workId ?? null,
    workTitle: input.work?.title ?? null,
    speechEngine: input.work?.speechEngine,
    episodeTitle: input.episodeTitle,
    mode: input.mode,
    manuscriptHash: digest(input.manuscriptText),
  });

  if (input.operationId) {
    const existingOp = db
      .prepare('SELECT kind, input_hash, result_json FROM operation_results WHERE operation_id = ?')
      .get(input.operationId);
    if (existingOp) {
      if (existingOp.kind !== 'create_episode' || existingOp.input_hash !== operationHash) {
        throw new WorkError('操作编号与当前单集内容冲突，请重新提交。');
      }
      const saved = JSON.parse(String(existingOp.result_json));
      return {
        workId: String(saved.workId),
        episodeId: String(saved.episodeId),
        episodeNumber: Number(saved.episodeNumber),
        title: String(saved.title),
      };
    }
  }

  let coverAssetId: string | null = null;
  let storedNewCover = false;
  if (input.work?.cover) {
    const buffer = Buffer.from(input.work.cover);
    const { ext } = detectManagedImage(buffer);
    verifyImage?.(buffer);
    try {
      const prevExists = db
        .prepare("SELECT id FROM assets WHERE kind = 'image' AND sha256 = ?")
        .get(createHash('sha256').update(buffer).digest('hex'));
      coverAssetId = await storeCover(db, root, buffer, ext);
      storedNewCover = !prevExists;
    } catch (error) {
      if (error instanceof SpeechError) throw new WorkError(error.message, { cause: error });
      throw error;
    }
  }

  let syncedOutlineMd: string | null = null;
  let createdResult: CreateSingleEpisodeResult;
  try {
    createdResult = transaction(db, () => {
      const now = Date.now();
      let workId = input.workId ?? '';

      if (input.work) {
        workId = randomUUID();
        const initialOutline = input.work.outlineMd?.trim() || null;
        syncedOutlineMd = initialOutline;
        const initialBookRev = initialOutline ? 1 : 0;
        db.prepare(
          `INSERT INTO works(id, origin, default_mode, speech_engine, title, author, cover_asset_id, synopsis, outline_md, created_at, updated_at, book_rev, book_evidence_json)
           VALUES (?, 'imported', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{"schemaVersion":1}')`
        ).run(
          workId,
          input.work.defaultMode ?? input.mode,
          input.work.speechEngine,
          input.work.title,
          input.work.author ? input.work.author : null,
          coverAssetId,
          input.work.synopsis ? input.work.synopsis : null,
          initialOutline,
          now,
          now,
          initialBookRev
        );
        if (initialOutline) {
          db.prepare(
            `INSERT INTO story_notes(work_id, id, kind, body, book_rev, updated_at)
             VALUES (?, ?, 'outline', ?, 1, ?)`
          ).run(workId, randomUUID(), initialOutline, now);
        }
      } else {
        const existingWork = db.prepare('SELECT id FROM works WHERE id = ?').get(workId);
        if (!existingWork) {
          throw new WorkError('未找到所属作品，可能已被删除。');
        }
      }

      if (input.cast?.length) {
        applyDraftCastInTx(db, workId, input.cast);
      }

      const episodeNumber =
        Number(db.prepare('SELECT coalesce(max(number), 0) AS n FROM episodes WHERE work_id = ?').get(workId)?.n ?? 0) +
        1;
      const episodeTitle =
        input.episodeTitle.trim() ||
        suggestEpisodeTitleFromBody(input.manuscriptText, input.work ? input.work.title : '未命名');
      const manuscriptId = randomUUID();
      const episodeId = randomUUID();
      const kind = detectManuscriptKind(input.manuscriptText);

      db.prepare(
        `INSERT INTO manuscripts(work_id, id, kind, title, import_scope, file_name, body, pending_review, created_at)
         VALUES (?, ?, ?, ?, 'episode', ?, ?, 0, ?)`
      ).run(workId, manuscriptId, kind, episodeTitle, input.fileName || null, input.manuscriptText, now);

      db.prepare(
        `INSERT INTO episodes(work_id, id, number, title, mode, script_rev, updated_at, last_edited_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`
      ).run(workId, episodeId, episodeNumber, episodeTitle, input.mode, now, now);

      db.prepare(
        `INSERT INTO sources(work_id, episode_id, rev, manuscript_id, start_offset, end_offset, created_at)
         VALUES (?, ?, 1, ?, 0, ?, ?)`
      ).run(workId, episodeId, manuscriptId, input.manuscriptText.length, now);

      db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(now, workId);

      const result: CreateSingleEpisodeResult = {
        workId,
        episodeId,
        episodeNumber,
        title: episodeTitle,
      };

      if (input.operationId) {
        db.prepare(
          `INSERT INTO operation_results(operation_id, kind, input_hash, work_id, result_json)
           VALUES (?, 'create_episode', ?, ?, ?)`
        ).run(input.operationId, operationHash, workId, JSON.stringify({ schemaVersion: 1, ...result }));
      }

      return result;
    });
  } catch (error) {
    if (storedNewCover && coverAssetId) {
      const orphan = db.prepare('SELECT relative_path FROM assets WHERE id = ?').get(coverAssetId);
      db.prepare('DELETE FROM assets WHERE id = ?').run(coverAssetId);
      if (orphan?.relative_path) {
        await unlinkManagedFile(root, String(orphan.relative_path)).catch(() => undefined);
      }
    }
    throw error;
  }

  if (syncedOutlineMd) {
    await syncWorkBookMdCopy(root, createdResult.workId, syncedOutlineMd);
  }
  return createdResult;
};

export const updateEpisodeLine = async (
  db: DatabaseSync,
  rawInput: UpdateEpisodeLineInput
): Promise<EpisodeStudioDetail> => {
  const parsed = updateLineSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new WorkError(parsed.error.issues[0]?.message || '修改台词参数无效。');
  }
  const input = parsed.data;

  if (input.newCharacterName === RESERVED_NARRATOR_NAME) {
    throw new WorkError('「旁白」是全剧自带的角色，请直接选择本剧旁白。');
  }

  const current = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
  if (!current || current.episode.scriptRev === null || current.episode.sourceRev === null) {
    throw new WorkError('当前单集尚未准备好剧本，无法修改台词。');
  }
  if (current.episode.scriptRev !== input.baseScriptRev) {
    throw new WorkError('剧本版本已更新，请刷新后重试。');
  }
  const targetLine = current.lines.find((line) => line.id === input.lineId);
  if (!targetLine) {
    throw new WorkError('未找到要修改的台词。');
  }

  transaction(db, () => {
    if (
      db
        .prepare('SELECT script_rev FROM episodes WHERE work_id=? AND id=? AND archived_at IS NULL')
        .get(input.workId, input.episodeId)?.script_rev !== input.baseScriptRev
    )
      throw new WorkError('剧本版本已更新，请刷新后再校对。');
    let nextCharacterId = targetLine.characterId;
    let nextPublicName = targetLine.publicName;
    let nextUnresolvedName = targetLine.unresolvedName;

    if (input.newCharacterName) {
      const existing = db
        .prepare('SELECT id, name FROM characters WHERE work_id = ? AND name = ?')
        .get(input.workId, input.newCharacterName);
      if (existing) {
        nextCharacterId = String(existing.id);
        nextPublicName = String(existing.name);
      } else {
        const newId = randomUUID();
        db.prepare(
          `INSERT INTO characters(work_id, id, name, role_type)
           VALUES (?, ?, ?, 'unspecified')`
        ).run(input.workId, newId, input.newCharacterName);
        nextCharacterId = newId;
        nextPublicName = input.newCharacterName;
      }
      nextUnresolvedName = null;
    } else if (input.characterId !== undefined) {
      const existing = db
        .prepare('SELECT id, name FROM characters WHERE work_id = ? AND id = ?')
        .get(input.workId, input.characterId);
      if (!existing) throw new WorkError('未找到目标角色，可能已被删除。');
      nextCharacterId = String(existing.id);
      nextPublicName = String(existing.name);
      nextUnresolvedName = null;
    }

    const nextDirection = input.direction !== undefined ? input.direction.trim() : targetLine.direction;
    const nextManualFields = new Set(targetLine.manualFields);
    if (input.direction !== undefined) nextManualFields.add('direction');
    if (input.characterId || input.newCharacterName) nextManualFields.add('speaker');

    const updatedLines = current.lines.map((line) =>
      line.id === input.lineId
        ? {
            ...line,
            characterId: nextCharacterId,
            publicName: nextPublicName,
            unresolvedName: nextUnresolvedName,
            direction: nextDirection,
            manualFields: [...nextManualFields],
            listeners:
              nextCharacterId === line.characterId
                ? line.listeners
                : line.listeners.filter((id) => id !== nextCharacterId),
          }
        : line
    );

    const bookRev = Number(db.prepare('SELECT book_rev FROM works WHERE id = ?').get(input.workId)?.book_rev ?? 0);

    insertPublishedScriptInTx(db, {
      workId: input.workId,
      episodeId: input.episodeId,
      sourceRev: current.episode.sourceRev!,
      bookRev,
      mode: current.episode.mode,
      context: current.context ?? { schemaVersion: 1, intro: '', sceneNotes: {} },
      scenes: current.scenes,
      lines: updatedLines,
      segments: current.segments,
      soundCues: current.soundCues,
    });
  });

  const refreshed = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
  if (!refreshed) throw new WorkError('单集已不存在。');
  const updated = refreshed.lines.find((line) => line.id === input.lineId);
  logDiagnostic('review', 'line-updated', {
    meta: {
      workId: input.workId,
      episodeId: input.episodeId,
      scriptRev: refreshed.episode.scriptRev,
      lineId: input.lineId,
      characterId: updated?.characterId,
    },
  });
  return refreshed;
};

export const batchAssignEpisodeSpeaker = async (
  db: DatabaseSync,
  rawInput: BatchAssignSpeakerInput
): Promise<EpisodeStudioDetail> => {
  const parsed = batchAssignSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new WorkError(parsed.error.issues[0]?.message || '批量归属参数无效。');
  }
  const input = parsed.data;
  const current = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
  if (!current || current.episode.scriptRev === null || current.episode.sourceRev === null) {
    throw new WorkError('当前单集尚未准备好剧本。');
  }
  if (current.episode.scriptRev !== input.baseScriptRev) {
    throw new WorkError('剧本版本已更新，请刷新后重试。');
  }

  const idSet = new Set(input.lineIds);
  if (current.lines.filter((line) => idSet.has(line.id)).length !== idSet.size)
    throw new WorkError('待分配的台词已变动，请刷新后重试。');
  transaction(db, () => {
    if (
      db
        .prepare('SELECT script_rev FROM episodes WHERE work_id=? AND id=? AND archived_at IS NULL')
        .get(input.workId, input.episodeId)?.script_rev !== input.baseScriptRev
    )
      throw new WorkError('剧本版本已更新，请刷新后再校对。');
    const charRow = db
      .prepare('SELECT id, name FROM characters WHERE work_id = ? AND id = ?')
      .get(input.workId, input.characterId);
    if (!charRow) throw new WorkError('未找到目标角色。');
    const charName = String(charRow.name);

    const updatedLines = current.lines.map((line) =>
      idSet.has(line.id) && (input.includeAssigned || line.characterId === null)
        ? {
            ...line,
            characterId: input.characterId,
            publicName: input.includeAssigned ? charName : line.publicName || charName,
            manualFields: [...new Set([...line.manualFields, 'speaker'])],
            listeners: line.listeners.filter((id) => id !== input.characterId),
            unresolvedName: null,
          }
        : line
    );

    const bookRev = Number(db.prepare('SELECT book_rev FROM works WHERE id = ?').get(input.workId)?.book_rev ?? 0);

    insertPublishedScriptInTx(db, {
      workId: input.workId,
      episodeId: input.episodeId,
      sourceRev: current.episode.sourceRev!,
      bookRev,
      mode: current.episode.mode,
      context: current.context ?? { schemaVersion: 1, intro: '', sceneNotes: {} },
      scenes: current.scenes,
      lines: updatedLines,
      segments: current.segments,
      soundCues: current.soundCues,
    });
  });

  const refreshed = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
  if (!refreshed) throw new WorkError('单集已不存在。');
  for (const line of current.lines) {
    if (idSet.has(line.id) && (input.includeAssigned || line.characterId === null)) {
      logDiagnostic('review', 'batch-assigned', {
        meta: {
          workId: input.workId,
          episodeId: input.episodeId,
          scriptRev: refreshed.episode.scriptRev,
          lineId: line.id,
          characterId: input.characterId,
        },
      });
    }
  }
  return refreshed;
};

export const saveEpisodeSoundCue = async (
  db: DatabaseSync,
  rawInput: SaveSoundCueInput
): Promise<EpisodeScriptMutationResult> => {
  const parsed = saveSoundCueSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new WorkError(parsed.error.issues[0]?.message || '声音安排参数无效。');
  }
  const input = parsed.data;
  const current = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
  if (!current || current.episode.scriptRev === null || current.episode.sourceRev === null) {
    throw new WorkError('当前单集尚未准备好剧本，无法调整声音安排。');
  }
  if (current.episode.scriptRev !== input.baseScriptRev) {
    throw new WorkError('剧本版本已更新，请刷新后重试。');
  }

  const libRow = db
    .prepare('SELECT id, kind, name, asset_id FROM library_items WHERE id = ? AND removed_at IS NULL')
    .get(input.libraryItemId);
  if (!libRow || libRow.asset_id === null || String(libRow.kind) !== input.kind) {
    throw new WorkError('所选素材不存在或类型不匹配，请重新选择。');
  }

  const lineIndexById = new Map(current.lines.map((line, idx) => [line.id, idx]));
  const startIdx = lineIndexById.get(input.startLineId);
  if (startIdx === undefined) {
    throw new WorkError('声音起始台词不存在。');
  }

  let endLineId: string | null = null;
  let endIdx = startIdx;
  if (input.kind === 'bgm') {
    const targetEndId = input.endLineId || input.startLineId;
    const resolvedEnd = lineIndexById.get(targetEndId);
    if (resolvedEnd === undefined || resolvedEnd < startIdx) {
      throw new WorkError('配乐结束句不能早于起始句。');
    }
    endLineId = targetEndId;
    endIdx = resolvedEnd;
  }

  let waitBeforeLineId: string | null = null;
  if (input.kind === 'sfx' && input.waitBeforeNextLine) {
    if (startIdx >= current.lines.length - 1) {
      throw new WorkError('最后一句之后没有后续台词，无法设为“等音效结束再接”。');
    }
    waitBeforeLineId = current.lines[startIdx + 1].id;
  }

  if (input.kind === 'bgm') {
    for (const existing of current.soundCues) {
      if (existing.kind !== 'bgm' || existing.id === input.cueId) continue;
      const exStart = lineIndexById.get(existing.startLineId);
      const exEnd = existing.endLineId ? lineIndexById.get(existing.endLineId) : exStart;
      if (exStart !== undefined && exEnd !== undefined && !(endIdx < exStart || startIdx > exEnd)) {
        throw new WorkError('这几句已有配乐，请先调整覆盖范围或更换原曲。');
      }
    }
  }

  const newCue: EpisodeSoundCue = {
    id:
      input.cueId && current.soundCues.some((c) => c.id === input.cueId)
        ? input.cueId
        : `cue-${randomUUID().slice(0, 8)}`,
    kind: input.kind,
    label: String(libRow.name),
    assetId: String(libRow.asset_id),
    libraryItemId: String(libRow.id),
    libraryItemName: String(libRow.name),
    startLineId: input.startLineId,
    endLineId,
    anchorKind: input.kind === 'bgm' ? 'start' : input.waitBeforeNextLine ? 'end' : input.anchorKind,
    anchorRatio: input.kind === 'sfx' && input.anchorKind === 'middle' && !input.waitBeforeNextLine ? 0.5 : null,
    offsetMs: 0,
    waitBeforeLineId,
    playMode: input.playMode ?? (input.kind === 'bgm' ? 'loop' : 'once'),
    decision: 'matched',
    gainDb: input.gainDb,
    fadeInMs: input.fadeInMs,
    fadeOutMs: input.fadeOutMs,
  };

  const scheduled = current.soundCues.find((c) => c.id === newCue.id && c.autoGenerate);
  if (scheduled && input.kind === 'sfx') {
    Object.assign(newCue, {
      ...scheduled,
      assetId: newCue.assetId,
      libraryItemId: newCue.libraryItemId,
      libraryItemName: newCue.libraryItemName,
      decision: 'matched',
      autoGenerate: false,
    });
    waitBeforeLineId = scheduled.waitBeforeLineId;
  }
  const nextCues = current.soundCues.some((c) => c.id === newCue.id)
    ? current.soundCues.map((c) => (c.id === newCue.id ? newCue : c))
    : [...current.soundCues, newCue];

  let nextSegments = current.segments.map((seg) => ({ ...seg }));
  if (waitBeforeLineId) {
    const waitIdx = lineIndexById.get(waitBeforeLineId)!;
    const targetSegIdx = nextSegments.findIndex(
      (seg) => seg.firstPosition <= waitIdx + 1 && seg.lastPosition >= waitIdx + 1
    );
    if (targetSegIdx >= 0 && nextSegments[targetSegIdx].firstLineId !== waitBeforeLineId) {
      const orig = nextSegments[targetSegIdx];
      const leftLines = current.lines.slice(orig.firstPosition - 1, waitIdx);
      const rightLines = current.lines.slice(waitIdx, orig.lastPosition);
      const calcMs = (slice: EpisodeLine[]): number => slice.reduce((sum, l) => sum + estimateRecordingLineMs(l), 0);
      nextSegments = [
        ...nextSegments.slice(0, targetSegIdx),
        {
          ...orig,
          lastLineId: leftLines[leftLines.length - 1].id,
          lastPosition: waitIdx,
          lineIds: leftLines.map((l) => l.id),
          estimatedMs: calcMs(leftLines),
        },
        {
          id: `seg-${randomUUID().slice(0, 8)}`,
          firstLineId: rightLines[0].id,
          lastLineId: rightLines[rightLines.length - 1].id,
          firstPosition: waitIdx + 1,
          lastPosition: orig.lastPosition,
          lineIds: rightLines.map((l) => l.id),
          reason: '等待独立音效结束后接话',
          carryIn: current.context?.performance ? '承接上段的情绪、节奏和环境底声，保持同一场景。' : orig.carryIn,
          sceneSound: current.context?.performance ? null : orig.sceneSound,
          lockedBefore: false,
          estimatedMs: calcMs(rightLines),
          recording: null,
        },
        ...nextSegments.slice(targetSegIdx + 1),
      ];
    }
  }

  transaction(db, () => {
    const bookRev = Number(db.prepare('SELECT book_rev FROM works WHERE id = ?').get(input.workId)?.book_rev ?? 0);
    insertPublishedScriptInTx(db, {
      workId: input.workId,
      episodeId: input.episodeId,
      sourceRev: current.episode.sourceRev!,
      bookRev,
      mode: current.episode.mode,
      context: current.context ?? { schemaVersion: 1, intro: '', sceneNotes: {} },
      scenes: current.scenes,
      lines: current.lines,
      segments: nextSegments,
      soundCues: nextCues,
      activityKind: 'production',
    });
  });

  const refreshed = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
  if (!refreshed) throw new WorkError('单集已不存在。');
  return { detail: refreshed, previousScriptRev: input.baseScriptRev };
};

export const removeEpisodeSoundCue = async (
  db: DatabaseSync,
  rawInput: RemoveSoundCueInput
): Promise<EpisodeScriptMutationResult> => {
  const parsed = removeSoundCueSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new WorkError(parsed.error.issues[0]?.message || '移除声音安排参数无效。');
  }
  const input = parsed.data;
  const current = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
  if (!current || current.episode.scriptRev === null || current.episode.sourceRev === null) {
    throw new WorkError('当前单集尚未准备好剧本。');
  }
  if (current.episode.scriptRev !== input.baseScriptRev) {
    throw new WorkError('剧本版本已更新，请刷新后重试。');
  }
  if (!current.soundCues.some((c) => c.id === input.cueId)) {
    throw new WorkError('未找到要移除的声音安排。');
  }

  const nextCues = current.soundCues.filter((c) => c.id !== input.cueId);
  const nextLines = current.lines.map((line) => ({
    ...line,
    triggers: line.triggers.filter((t) => !(t.kind === 'cue' && t.targetCueId === input.cueId)),
  }));

  transaction(db, () => {
    const bookRev = Number(db.prepare('SELECT book_rev FROM works WHERE id = ?').get(input.workId)?.book_rev ?? 0);
    insertPublishedScriptInTx(db, {
      workId: input.workId,
      episodeId: input.episodeId,
      sourceRev: current.episode.sourceRev!,
      bookRev,
      mode: current.episode.mode,
      context: current.context ?? { schemaVersion: 1, intro: '', sceneNotes: {} },
      scenes: current.scenes,
      lines: nextLines,
      segments: current.segments,
      soundCues: nextCues,
      activityKind: 'production',
    });
  });

  const refreshed = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
  if (!refreshed) throw new WorkError('单集已不存在。');
  return { detail: refreshed, previousScriptRev: input.baseScriptRev };
};

export const toggleEpisodeSegmentBreak = async (
  db: DatabaseSync,
  rawInput: ToggleSegmentBreakInput
): Promise<EpisodeScriptMutationResult> => {
  const parsed = toggleSegmentBreakSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new WorkError(parsed.error.issues[0]?.message || '拆段参数无效。');
  }
  const input = parsed.data;
  const current = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
  if (!current || current.episode.scriptRev === null || current.episode.sourceRev === null) {
    throw new WorkError('当前单集尚未准备好剧本。');
  }
  if (current.episode.scriptRev !== input.baseScriptRev) {
    throw new WorkError('剧本版本已更新，请刷新后重试。');
  }

  const lineIdx = current.lines.findIndex((line) => line.id === input.lineId);
  if (lineIdx < 0 || (lineIdx === 0 && !input.fitLimits)) {
    throw new WorkError('首句已处于第一段开头，无需拆段。');
  }

  const calcMs = (slice: EpisodeLine[]): number => slice.reduce((sum, l) => sum + estimateRecordingLineMs(l), 0);

  const segIdx = current.segments.findIndex(
    (seg) => seg.firstPosition <= lineIdx + 1 && seg.lastPosition >= lineIdx + 1
  );
  if (segIdx < 0) throw new WorkError('未找到该句所属的连录段。');

  const targetSeg = current.segments[segIdx];
  let nextSegments: EpisodeSegment[];

  if (input.fitLimits) {
    if (!current.segments.some((seg) => seg.limit?.cuts.length)) {
      throw new WorkError('没有需要拆分的段落，请刷新剧本。');
    }
    nextSegments = current.segments;
  } else if (targetSeg.firstLineId === input.lineId) {
    if (segIdx === 0) throw new WorkError('已是第一段，无法合并。');
    const blockingCue = current.soundCues.find((c) => c.waitBeforeLineId === input.lineId);
    if (blockingCue) {
      throw new WorkError(`该句需等待音效「${blockingCue.label}」结束后再开口，请先调整该音效时机后再合并。`);
    }
    const prevSeg = current.segments[segIdx - 1];
    const combinedSound = [...new Set([prevSeg.sceneSound, targetSeg.sceneSound].filter(Boolean))].join('\n') || null;
    if (combinedSound && combinedSound.length > 500)
      throw new WorkError('合并后场景声音超过 500 字，请先精简声音指导。');
    const mergedLines = current.lines.slice(prevSeg.firstPosition - 1, targetSeg.lastPosition);
    const check = planBoundaries(
      mergedLines,
      new Map(current.work.characters.map((c) => [c.id, c.voiceId])),
      RECORDING_POLICIES[current.work.speechEngine]
    );
    if (check.reason) throw new WorkError('合并后' + check.reason + '，请保留此分段。');
    const merged: EpisodeSegment = {
      ...prevSeg,
      sceneSound: combinedSound,
      lastLineId: targetSeg.lastLineId,
      lastPosition: targetSeg.lastPosition,
      lineIds: mergedLines.map((l) => l.id),
      estimatedMs: calcMs(mergedLines),
    };
    nextSegments = [...current.segments.slice(0, segIdx - 1), merged, ...current.segments.slice(segIdx + 1)];
  } else {
    const leftLines = current.lines.slice(targetSeg.firstPosition - 1, lineIdx);
    const rightLines = current.lines.slice(lineIdx, targetSeg.lastPosition);
    const leftSeg: EpisodeSegment = {
      ...targetSeg,
      lastLineId: leftLines[leftLines.length - 1].id,
      lastPosition: lineIdx,
      lineIds: leftLines.map((l) => l.id),
      estimatedMs: calcMs(leftLines),
    };
    const rightSeg: EpisodeSegment = {
      id: `seg-${randomUUID().slice(0, 8)}`,
      firstLineId: rightLines[0].id,
      lastLineId: rightLines[rightLines.length - 1].id,
      firstPosition: lineIdx + 1,
      lastPosition: targetSeg.lastPosition,
      lineIds: rightLines.map((l) => l.id),
      reason: '手动拆分的独立表演段',
      carryIn:
        current.context?.performance && leftLines.at(-1)?.sceneId === rightLines[0].sceneId
          ? '承接上段的情绪、节奏和环境底声，保持同一场景。'
          : targetSeg.carryIn,
      sceneSound: current.context?.performance ? null : targetSeg.sceneSound,
      lockedBefore: true,
      estimatedMs: calcMs(rightLines),
      recording: null,
    };
    nextSegments = [...current.segments.slice(0, segIdx), leftSeg, rightSeg, ...current.segments.slice(segIdx + 1)];
  }

  transaction(db, () => {
    const bookRev = Number(db.prepare('SELECT book_rev FROM works WHERE id = ?').get(input.workId)?.book_rev ?? 0);
    insertPublishedScriptInTx(db, {
      workId: input.workId,
      episodeId: input.episodeId,
      sourceRev: current.episode.sourceRev!,
      bookRev,
      mode: current.episode.mode,
      context: current.context ?? { schemaVersion: 1, intro: '', sceneNotes: {} },
      scenes: current.scenes,
      lines: current.lines,
      segments: nextSegments,
      fitLimits: input.fitLimits,
      soundCues: current.soundCues,
      activityKind: 'production',
    });
  });

  const refreshed = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
  if (!refreshed) throw new WorkError('单集已不存在。');
  return { detail: refreshed, previousScriptRev: input.baseScriptRev };
};

export const updateEpisodeSegmentSound = async (
  db: DatabaseSync,
  rawInput: UpdateSegmentSoundInput
): Promise<EpisodeScriptMutationResult> => {
  const parsed = updateSegmentSoundSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new WorkError(parsed.error.issues[0]?.message || '场景声音参数无效。');
  }
  const input = parsed.data;
  const current = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
  if (!current || current.episode.scriptRev === null || current.episode.sourceRev === null) {
    throw new WorkError('当前单集尚未准备好剧本。');
  }
  if (current.episode.scriptRev !== input.baseScriptRev) {
    throw new WorkError('剧本版本已更新，请刷新后重试。');
  }
  if (!current.segments.some((s) => s.id === input.segmentId)) {
    throw new WorkError('未找到对应的连录段。');
  }

  const normalizedSound = input.sceneSound?.trim() || null;
  const nextSegments = current.segments.map((seg) =>
    seg.id === input.segmentId ? { ...seg, sceneSound: normalizedSound } : seg
  );

  transaction(db, () => {
    const bookRev = Number(db.prepare('SELECT book_rev FROM works WHERE id = ?').get(input.workId)?.book_rev ?? 0);
    insertPublishedScriptInTx(db, {
      workId: input.workId,
      episodeId: input.episodeId,
      sourceRev: current.episode.sourceRev!,
      bookRev,
      mode: current.episode.mode,
      context: current.context ?? { schemaVersion: 1, intro: '', sceneNotes: {} },
      scenes: current.scenes,
      lines: current.lines,
      segments: nextSegments,
      soundCues: current.soundCues,
      activityKind: 'production',
    });
  });

  const refreshed = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
  if (!refreshed) throw new WorkError('单集已不存在。');
  return { detail: refreshed, previousScriptRev: input.baseScriptRev };
};

export const skipEpisodePendingCues = async (
  db: DatabaseSync,
  rawInput: SkipPendingCuesInput
): Promise<EpisodeScriptMutationResult> => {
  const parsed = skipPendingCuesSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new WorkError(parsed.error.issues[0]?.message || '略过待匹配素材参数无效。');
  }
  const input = parsed.data;
  const current = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
  if (!current || current.episode.scriptRev === null || current.episode.sourceRev === null) {
    throw new WorkError('当前单集尚未准备好剧本。');
  }
  if (current.episode.scriptRev !== input.baseScriptRev) {
    throw new WorkError('剧本版本已更新，请刷新后重试。');
  }
  const generate = input.generateCueIds && new Set(input.generateCueIds);
  const unresolved = current.soundCues.filter((c) => c.decision === 'pending' && (!generate || !c.autoGenerate));
  if (generate && unresolved.filter((c) => c.kind !== 'bgm' && generate.has(c.id)).length !== generate.size) {
    throw new WorkError('音效已变更，请刷新后重新选择。');
  }
  if (!unresolved.length) return { detail: current, previousScriptRev: input.baseScriptRev };
  const nextCues = current.soundCues.map((cue) => {
    if (cue.decision !== 'pending' || (generate && cue.autoGenerate)) return cue;
    if (generate) return generate.has(cue.id) ? { ...cue, autoGenerate: true } : cue;
    return { ...cue, decision: 'skipped' as const, assetId: null, autoGenerate: false };
  });

  transaction(db, () => {
    const bookRev = Number(db.prepare('SELECT book_rev FROM works WHERE id = ?').get(input.workId)?.book_rev ?? 0);
    insertPublishedScriptInTx(db, {
      workId: input.workId,
      episodeId: input.episodeId,
      sourceRev: current.episode.sourceRev!,
      bookRev,
      mode: current.episode.mode,
      context: current.context ?? { schemaVersion: 1, intro: '', sceneNotes: {} },
      scenes: current.scenes,
      lines: current.lines,
      segments: current.segments,
      soundCues: nextCues,
      activityKind: 'production',
    });
  });

  const refreshed = await readEpisodeDetailInternal(db, input.workId, input.episodeId);
  if (!refreshed) throw new WorkError('单集已不存在。');
  return { detail: refreshed, previousScriptRev: input.baseScriptRev };
};
