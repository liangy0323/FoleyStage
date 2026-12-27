import type { DatabaseSync } from 'node:sqlite';
import type { EpisodeStudioDetail } from '@foleystage/shared';
import type {
  AssetCandidateItem,
  BuiltAgentContext,
  CharacterContextItem,
  ContextMeta,
  ConversationHistoryEntry,
  EpisodePlanFormat,
  PerformanceMemoryEntry,
  PreviousTailItem,
} from '@/types';
import {
  BOOK_RESEARCH_PROMPT_VERSION,
  CHARACTER_EXTRACT_PROMPT_VERSION,
  DIRECTOR_CHAT_PROMPT_VERSION,
  episodePlanPromptVersion,
  MANUSCRIPT_CLEAN_PROMPT_VERSION,
  STORY_OUTLINE_PROMPT_VERSION,
  VOICE_DESIGN_PROMPT_VERSION,
  WORK_DISCUSSION_PROMPT_VERSION,
} from '../prompts';
import { compactAssetCandidates } from './asset-context';
import { readBookContext } from './book-context';
import { compactCastForText } from './character-context';
import { focusLinesAroundSelection, trimTextAtSemanticBoundary } from './episode-context';
import { compactConversationHistory, readStoryHistoryContext } from './history-context';
import { readPerformanceMemoryContext } from './performance-memory';

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');
const stringPayloadBytes = (text: string): number => Buffer.byteLength(JSON.stringify(text), 'utf8');

const measureSections = (record: Record<string, unknown>): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) continue;
    out[key] = jsonBytes(value);
  }
  return out;
};

/**
 * 1. 小说抓取杂讯/广告复核上下文。
 */
export const buildManuscriptCleanContext = (
  candidates: ReadonlyArray<{ index: number; text: string }>
): BuiltAgentContext => {
  const doc = { candidates };
  const payload = JSON.stringify(doc);
  const bytes = Buffer.byteLength(payload, 'utf8');
  return {
    payload,
    promptVersion: MANUSCRIPT_CLEAN_PROMPT_VERSION,
    meta: {
      taskKind: 'cleanup',
      promptVersion: MANUSCRIPT_CLEAN_PROMPT_VERSION,
      sources: {},
      rawBytes: bytes,
      finalBytes: bytes,
      budgetBytes: 64_000,
      trimmedSections: [],
      sectionBytes: measureSections(doc),
    },
  };
};

/**
 * 2. 公开书目联网查书上下文（严格只发书名、作者与核验摘要，绝不发原稿正文）。
 */
export const buildBookResearchContext = (input: {
  title: string;
  author: string;
  evidence: { title?: string; author?: string; url: string; excerpt: string };
}): BuiltAgentContext => {
  const trimmedSections: string[] = [];
  const rawBytes = jsonBytes(input);
  const excerpt = trimTextAtSemanticBoundary(input.evidence.excerpt, 3000);
  if (excerpt.length < input.evidence.excerpt.length) trimmedSections.push('evidence.excerpt');
  const doc = {
    title: input.title,
    author: input.author,
    evidence: { ...input.evidence, excerpt },
  };
  const payload = JSON.stringify(doc);
  return {
    payload,
    promptVersion: BOOK_RESEARCH_PROMPT_VERSION,
    meta: {
      taskKind: 'research',
      promptVersion: BOOK_RESEARCH_PROMPT_VERSION,
      sources: {},
      rawBytes,
      finalBytes: Buffer.byteLength(payload, 'utf8'),
      budgetBytes: 32_000,
      trimmedSections,
      sectionBytes: measureSections(doc),
    },
  };
};

/**
 * 3. 故事档案（book.md）AI 编剧讨论上下文。
 */
export const buildStoryOutlineContext = (
  db: DatabaseSync,
  input: {
    workId: string;
    workTitle: string;
    author: string;
    synopsis: string;
    currentOutlineMd: string;
    currentDraftMd: string | null;
    bookRev: number;
    request: string;
  }
): BuiltAgentContext => {
  const budgetBytes = 96_000;
  const trimmedSections: string[] = [];
  const characters = db
    .prepare('SELECT name, role_type, story_profile FROM characters WHERE work_id = ? ORDER BY rowid ASC LIMIT 30')
    .all(input.workId)
    .map((c) => ({
      name: String(c.name),
      roleType: String(c.role_type),
      storyProfile: String(c.story_profile ?? ''),
    }));
  const recentHistory = readStoryHistoryContext(db, input.workId, { limit: 8, maxBodyChars: 2000 });
  const rawDoc = {
    workTitle: input.workTitle,
    author: input.author,
    synopsis: input.synopsis,
    currentOutlineMd: input.currentOutlineMd,
    currentDraftMd: input.currentDraftMd,
    characters,
    recentHistory,
    request: input.request,
  };
  const rawBytes = jsonBytes(rawDoc);

  let doc = { ...rawDoc };
  let payload = JSON.stringify(doc);
  if (stringPayloadBytes(payload) > budgetBytes) {
    trimmedSections.push('recentHistory');
    doc = {
      ...doc,
      recentHistory: compactConversationHistory(recentHistory, 4, 600),
    };
    payload = JSON.stringify(doc);
  }
  if (stringPayloadBytes(payload) > budgetBytes && doc.currentOutlineMd.length > 16_000) {
    trimmedSections.push('currentOutlineMd');
    doc = {
      ...doc,
      currentOutlineMd: trimTextAtSemanticBoundary(doc.currentOutlineMd, 16_000),
    };
    payload = JSON.stringify(doc);
  }
  return {
    payload,
    promptVersion: STORY_OUTLINE_PROMPT_VERSION,
    meta: {
      taskKind: 'story',
      promptVersion: STORY_OUTLINE_PROMPT_VERSION,
      sources: {
        workId: input.workId,
        bookRev: input.bookRev,
        hasFullBookOutline: Boolean(input.currentOutlineMd.trim()),
        historyCount: doc.recentHistory.length,
      },
      rawBytes,
      finalBytes: Buffer.byteLength(payload, 'utf8'),
      budgetBytes,
      trimmedSections,
      sectionBytes: measureSections(doc),
    },
  };
};

/**
 * 4. 作品大纲只读工具讨论上下文（供 AgentLedger 复用）。
 */
export const buildWorkDiscussionContext = (
  db: DatabaseSync,
  workId: string,
  authorRequest: string
):
  | (BuiltAgentContext & {
      bookRev: number;
      workRow: { book_rev: number; title: string; author: string; synopsis: string };
      history: ConversationHistoryEntry[];
    })
  | null => {
  const book = readBookContext(db, workId);
  if (!book) return null;
  const trimmedSections: string[] = [];
  const history = readStoryHistoryContext(db, workId, {
    limit: 6,
    maxBodyChars: 2000,
    excludeUnfinishedRuns: true,
  });
  const synopsis = trimTextAtSemanticBoundary(book.synopsis, 2000);
  if (synopsis.length < book.synopsis.length) trimmedSections.push('synopsis');
  const doc = {
    作品: book.title,
    简介: synopsis,
    近期讨论: history,
    作者: authorRequest,
  };
  const payload = JSON.stringify(doc);
  const bytes = Buffer.byteLength(payload, 'utf8');
  return {
    payload,
    promptVersion: WORK_DISCUSSION_PROMPT_VERSION,
    bookRev: book.bookRev,
    workRow: { book_rev: book.bookRev, title: book.title, author: book.author, synopsis: book.synopsis },
    history,
    meta: {
      taskKind: 'discussion',
      promptVersion: WORK_DISCUSSION_PROMPT_VERSION,
      sources: {
        workId,
        bookRev: book.bookRev,
        hasFullBookOutline: Boolean(book.outlineMd.trim()),
        historyCount: history.length,
      },
      rawBytes: bytes,
      finalBytes: bytes,
      budgetBytes: 96_000,
      trimmedSections,
      sectionBytes: measureSections(doc),
    },
  };
};

/**
 * 5. 音色描述 AI 整理上下文（区分已入库角色、草稿角色与独立音色设计，无编造资料）。
 */
export const buildVoiceDesignContext = (
  db: DatabaseSync,
  input: {
    name: string;
    gender: string;
    age: string;
    preview: string;
    draft: string;
    request: string;
    roleDraft?: {
      workId?: string;
      title: string;
      profile: string;
      evidence: string;
      outline: string;
    };
    character?: { workId: string; id: string };
  }
): BuiltAgentContext => {
  const workId = input.character?.workId ?? input.roleDraft?.workId;
  const work = workId
    ? db.prepare('SELECT title, book_rev, substr(outline_md,1,2500) AS outline FROM works WHERE id=?').get(workId)
    : null;
  if (workId && !work) throw new Error('STALE');
  const character =
    input.character &&
    db
      .prepare(
        'SELECT name,role_type,evidence,substr(story_profile,1,4000) AS profile FROM characters WHERE work_id=? AND id=?'
      )
      .get(input.character.workId, input.character.id);
  if (input.character && !character) throw new Error('STALE');

  const actingMemory =
    input.character && workId
      ? readPerformanceMemoryContext(db, workId, [input.character.id], 5).map(({ guidance, evidence }) => ({
          guidance,
          evidence,
        }))
      : [];

  const storyOutline =
    (work && typeof work.outline === 'string' && work.outline) || input.roleDraft?.outline || undefined;
  const doc = {
    名称: input.name,
    性别: input.gender,
    年龄: input.age,
    试镜: input.preview,
    作品: work ? { title: work.title, outline: work.outline } : input.roleDraft?.title,
    故事档案: storyOutline,
    角色:
      character ??
      (input.roleDraft ? { profile: input.roleDraft.profile, evidence: input.roleDraft.evidence } : undefined),
    ...(actingMemory.length ? { 演播记忆: actingMemory } : {}),
    当前描述: input.draft,
    本轮要求: input.request,
  };
  const payload = JSON.stringify(doc);
  const bytes = Buffer.byteLength(payload, 'utf8');
  return {
    payload,
    promptVersion: VOICE_DESIGN_PROMPT_VERSION,
    meta: {
      taskKind: 'voice_prompt',
      promptVersion: VOICE_DESIGN_PROMPT_VERSION,
      sources: {
        workId,
        bookRev: work ? Number(work.book_rev) : undefined,
        hasFullBookOutline: Boolean(storyOutline?.trim()),
        actingMemoryCount: actingMemory.length,
      },
      rawBytes: bytes,
      finalBytes: bytes,
      budgetBytes: 32_000,
      trimmedSections: [],
      sectionBytes: measureSections(doc),
    },
  };
};

/**
 * 6. 角色候选与旁白声线建议提取上下文（无整本小说时直接使用当前粘贴片段与已有资料）。
 */
export const buildCastExtractContext = (input: {
  workId?: string;
  bookRev?: number;
  workTitle: string;
  mode: 'adapt' | 'faithful' | 'script';
  existingCharacters: ReadonlyArray<{ id: string; name: string; roleType: string; storyProfile: string }>;
  storyOutline: string;
  excerpts: readonly string[];
}): BuiltAgentContext => {
  const trimmedSections: string[] = [];
  const outlineTrimmed = input.storyOutline ? trimTextAtSemanticBoundary(input.storyOutline, 2500) : '';
  if (outlineTrimmed.length < input.storyOutline.length) trimmedSections.push('storyOutline');

  const doc = {
    workTitle: input.workTitle,
    mode: input.mode,
    existingCharacters: input.existingCharacters,
    ...(outlineTrimmed ? { storyOutline: outlineTrimmed } : {}),
    ...(input.excerpts.length > 1 ? { excerpts: input.excerpts } : { excerpt: input.excerpts[0] }),
  };
  const payload = JSON.stringify(doc);
  const bytes = Buffer.byteLength(payload, 'utf8');
  return {
    payload,
    promptVersion: CHARACTER_EXTRACT_PROMPT_VERSION,
    meta: {
      taskKind: 'cast',
      promptVersion: CHARACTER_EXTRACT_PROMPT_VERSION,
      sources: {
        workId: input.workId,
        bookRev: input.bookRev,
        hasFullBookOutline: Boolean(outlineTrimmed),
      },
      rawBytes: bytes,
      finalBytes: bytes,
      budgetBytes: 96_000,
      trimmedSections,
      sectionBytes: measureSections(doc),
    },
  };
};

/**
 * 7. 单集剧本分块规划上下文（按优先级进行预算分配，严禁字符串前缀判断模式）。
 */
export const buildPrepareChunkContext = (params: {
  workId: string;
  episodeId: string;
  bookRev: number;
  sourceRev: number;
  workTitle: string;
  workSynopsis: string;
  storyOutline: string | null;
  needOpeningOutline: boolean;
  episodeNumber: number;
  episodeTitle: string;
  mode: 'adapt' | 'faithful' | 'script';
  planFormat: EpisodePlanFormat;
  numberedManuscript?: string;
  performance?: {
    lines: unknown[];
    stageNotes?: { after: number; text: string }[];
    maxVoices: number;
    previous?: unknown;
    correction?: { issue: string; expectedLineCount: number; required: string };
  };
  chunkIndex: number;
  totalChunks: number;
  cast: ReadonlyArray<CharacterContextItem>;
  actingMemory: ReadonlyArray<PerformanceMemoryEntry>;
  localSoundLibrary: ReadonlyArray<AssetCandidateItem>;
  previousTail: ReadonlyArray<PreviousTailItem>;
  manuscriptChunk: string;
  budgetBytes?: number;
}): BuiltAgentContext => {
  const budgetBytes = params.budgetBytes ?? 108_000;
  const trimmedSections: string[] = [];
  let planFormat = params.planFormat;
  const workSynopsis = trimTextAtSemanticBoundary(params.workSynopsis, 1000);
  if (workSynopsis.length < params.workSynopsis.length) trimmedSections.push('workSynopsis');
  const storyOutline = params.storyOutline ? trimTextAtSemanticBoundary(params.storyOutline, 2500) : null;
  if (params.storyOutline && storyOutline && storyOutline.length < params.storyOutline.length) {
    trimmedSections.push('storyOutline');
  }

  const activeText = params.manuscriptChunk + params.previousTail.map((l) => l.speaker).join('、');
  const charNameById = new Map(params.cast.map((c) => [c.id, c.name]));
  const activeCastIds = new Set(
    params.cast
      .filter((c) => c.roleType === 'narrator' || [c.name, ...c.aliases].some((n) => n && activeText.includes(n)))
      .map((c) => c.id)
  );
  const relevantMemory = params.actingMemory
    .filter((m) => activeCastIds.has(m.characterId))
    .slice(0, 12)
    .map((m) => ({
      characterId: m.characterId,
      characterName: charNameById.get(m.characterId) ?? m.characterId,
      guidance: m.guidance,
      evidence: m.evidence,
    }));

  const finish = (doc: Record<string, unknown>, payload: string, rawBytes: number): BuiltAgentContext => {
    const promptVersion = episodePlanPromptVersion(planFormat);
    const meta: ContextMeta = {
      taskKind: 'prepare',
      promptVersion,
      planFormat,
      sources: {
        workId: params.workId,
        episodeId: params.episodeId,
        bookRev: params.bookRev,
        sourceRev: params.sourceRev,
        chunkIndex: params.chunkIndex,
        totalChunks: params.totalChunks,
        hasFullBookOutline: Boolean(doc.storyOutline && doc.storyOutline === params.storyOutline),
        actingMemoryCount: Array.isArray(doc.actingMemory) ? doc.actingMemory.length : 0,
        assetCandidateCount: Array.isArray(doc.localSoundLibrary) ? doc.localSoundLibrary.length : 0,
      },
      rawBytes,
      finalBytes: Buffer.byteLength(payload, 'utf8'),
      budgetBytes,
      trimmedSections: [...new Set(trimmedSections)],
      sectionBytes: measureSections(doc),
    };

    return {
      payload,
      promptVersion,
      planFormat,
      meta,
    };
  };
  if (params.performance) {
    // 原文仅通过带编号的行输入，不重复发送原稿和素材。保留已确认的选角与档案，超预算先缩小当前块。
    const doc = {
      phase: params.chunkIndex === 0 ? 'opening' : 'continuation',
      workTitle: params.workTitle,
      episodeTitle: params.episodeTitle,
      episodeNumber: params.episodeNumber,
      mode: params.mode,
      workSynopsis,
      storyOutline: params.storyOutline,
      needOpeningOutline: params.needOpeningOutline,
      cast: params.cast.map(({ id, name, roleType, aliases, storyProfile, voiceId, gender, ageBand }) => ({
        id,
        name,
        roleType,
        aliases,
        storyProfile,
        gender,
        ageBand,
        locked: !!voiceId,
      })),
      actingMemory: relevantMemory,
      ...params.performance,
      // 收尾明确本次任务边界。前情、档案和舞台说明都不能抵扣本次原句。
      requiredLineIds: params.performance.lines.map((_, i) => i + 1),
    };
    trimmedSections.splice(0, trimmedSections.length, ...trimmedSections.filter((s) => s === 'workSynopsis'));
    const payload = JSON.stringify(doc);

    return finish(doc, payload, Buffer.byteLength(payload, 'utf8'));
  }

  const fullRawDoc = {
    indexedLines: params.planFormat === 'indexed_script',
    workTitle: params.workTitle,
    workSynopsis,
    storyOutline,
    needOpeningOutline: params.needOpeningOutline,
    episodeNumber: params.episodeNumber,
    episodeTitle: params.episodeTitle,
    mode: params.mode,
    chunkIndex: params.chunkIndex,
    totalChunks: params.totalChunks,
    cast: params.cast,
    ...(relevantMemory.length ? { actingMemory: relevantMemory } : {}),
    localSoundLibrary: params.localSoundLibrary,
    previousTail: params.previousTail,
    manuscriptChunk: params.manuscriptChunk,
  };
  const rawBytes = jsonBytes(fullRawDoc);

  // 第一档按出场相关性与关键词相关性精简，优先保留目标原稿、出场角色与跨块衔接
  let doc: Record<string, unknown> = {
    indexedLines: params.planFormat === 'indexed_script',
    workTitle: params.workTitle,
    workSynopsis,
    storyOutline,
    needOpeningOutline: params.needOpeningOutline,
    episodeNumber: params.episodeNumber,
    episodeTitle: params.episodeTitle,
    mode: params.mode,
    chunkIndex: params.chunkIndex,
    totalChunks: params.totalChunks,
    cast: compactCastForText(params.cast, activeText, false),
    ...(relevantMemory.length ? { actingMemory: relevantMemory } : {}),
    localSoundLibrary: compactAssetCandidates(params.localSoundLibrary, params.manuscriptChunk, { hintChars: 48 }),
    previousTail: params.previousTail,
    manuscriptChunk: params.manuscriptChunk,
  };
  let payload = JSON.stringify(doc);

  // 第二档超预算：裁剪非出场角色详情与无关素材，仍严格保护目标原文与前块衔接
  if (stringPayloadBytes(payload) > budgetBytes) {
    trimmedSections.push('inactiveCast', 'unmatchedAssets');
    doc = {
      ...doc,
      cast: compactCastForText(params.cast, activeText, true),
      localSoundLibrary: compactAssetCandidates(params.localSoundLibrary, params.manuscriptChunk, {
        maxFallbackItems: 25,
        hintChars: 32,
      }),
    };
    payload = JSON.stringify(doc);
  }

  // 第三档极端预算保护：进一步缩短故事档案摘要，绝不破坏目标原文
  if (
    stringPayloadBytes(payload) > budgetBytes &&
    typeof doc.storyOutline === 'string' &&
    doc.storyOutline.length > 800
  ) {
    trimmedSections.push('storyOutlineBudget');
    doc = {
      ...doc,
      storyOutline: trimTextAtSemanticBoundary(doc.storyOutline, 800),
      localSoundLibrary: compactAssetCandidates(params.localSoundLibrary, params.manuscriptChunk, {
        maxFallbackItems: 0,
        hintChars: 24,
      }),
    };
    payload = JSON.stringify(doc);
  }

  // 保护原稿和接续信息。必要字段仍超限时，交由准备流程细分原稿。
  if (stringPayloadBytes(payload) > budgetBytes) {
    trimmedSections.push('assetFallback', 'castProfiles', 'storyOutlineBudget', 'memoryBudget');
    doc = {
      ...doc,
      cast: params.cast
        .filter((c) => activeCastIds.has(c.id))
        .map(({ id, name, aliases, roleType, storyProfile }) => ({
          id,
          name,
          roleType,
          aliases: aliases.filter((a) => activeText.includes(a)),
          storyProfile: trimTextAtSemanticBoundary(storyProfile, 180),
        })),
      localSoundLibrary: compactAssetCandidates(params.localSoundLibrary, params.manuscriptChunk, {
        maxFallbackItems: 0,
        hintChars: 24,
      }).slice(0, 8),
      storyOutline: storyOutline ? trimTextAtSemanticBoundary(storyOutline, 300) : null,
      actingMemory: relevantMemory.slice(0, 3),
      workSynopsis: trimTextAtSemanticBoundary(workSynopsis, 180),
    };
    payload = JSON.stringify(doc);
  }
  if (stringPayloadBytes(payload) > budgetBytes) {
    trimmedSections.push('optionalContext');
    doc = {
      ...doc,
      localSoundLibrary: [],
      actingMemory: [],
      storyOutline: null,
      workSynopsis: '',
      cast: params.cast
        .filter((c) => activeCastIds.has(c.id))
        .map(({ id, name, roleType }) => ({ id, name, roleType })),
    };
    payload = JSON.stringify(doc);
  }

  // 选角、素材与裁剪均以原文为准。编号装不下时单块退回 full，不挤占前情或改变切块。
  if (planFormat === 'compact') {
    const numbered = JSON.stringify({ ...doc, manuscriptChunk: params.numberedManuscript });
    if (params.numberedManuscript && stringPayloadBytes(numbered) <= budgetBytes) {
      doc.manuscriptChunk = params.numberedManuscript;
      payload = numbered;
    } else {
      planFormat = 'full';
    }
  }
  return finish(doc, payload, rawBytes);
};

/**
 * 8. AI 导演台讨论与局部提案上下文（预算受限时优先保留作者要求与选区台词）。
 */
export const buildDirectorChatContext = (params: {
  detail: EpisodeStudioDetail;
  bookRev: number;
  selectedLineIds: readonly string[];
  authorRequest: string;
  actingMemory: ReadonlyArray<PerformanceMemoryEntry>;
  budgetBytes?: number;
}): BuiltAgentContext => {
  const budgetBytes = params.budgetBytes ?? 110_000;
  const trimmedSections: string[] = [];
  const { detail, selectedLineIds, authorRequest } = params;
  const charById = new Map(detail.work.characters.map((c) => [c.id, c]));
  const recentHistory = detail.directorMessages.slice(-8).map((msg) => ({
    speaker: msg.speaker,
    body: msg.body,
  }));
  const storyOutline = detail.work.outlineMd ? trimTextAtSemanticBoundary(detail.work.outlineMd, 1500) : null;
  if (detail.work.outlineMd && storyOutline && storyOutline.length < detail.work.outlineMd.length) {
    trimmedSections.push('storyOutline');
  }
  const memoryItems = params.actingMemory.slice(0, 12).map((m) => ({
    characterId: m.characterId,
    characterName: charById.get(m.characterId)?.name ?? m.characterId,
    guidance: m.guidance,
    evidence: m.evidence,
  }));

  const fullDoc = {
    workTitle: detail.work.title,
    storyOutline,
    episodeNumber: detail.episode.index,
    episodeTitle: detail.episode.title,
    mode: detail.episode.mode,
    scriptRev: detail.episode.scriptRev!,
    directorIntro: detail.context?.intro ?? '',
    scenes: detail.scenes,
    characters: detail.work.characters.map((c) => ({
      id: c.id,
      name: c.name,
      roleType: c.roleType,
      storyProfile: c.storyProfile,
    })),
    ...(memoryItems.length ? { actingMemory: memoryItems } : {}),
    lines: detail.lines.map((line) => ({
      id: line.id,
      position: line.position,
      sceneId: line.sceneId,
      speaker:
        (line.characterId ? charById.get(line.characterId)?.name : null) ||
        line.unresolvedName ||
        line.publicName ||
        '待确认',
      body: line.body,
      expression: line.expression,
      intent: line.intent,
      direction: line.direction,
      gapAfterMs: line.gapAfterMs,
      manualFields: line.manualFields,
    })),
    segments: detail.segments.map((seg) => ({
      id: seg.id,
      lineIds: seg.lineIds,
      reason: seg.reason,
      sceneSound: seg.sceneSound,
    })),
    soundCues: detail.soundCues.map(
      ({ id, kind, label, startLineId, endLineId, gainDb, offsetMs, fadeInMs, fadeOutMs }) => ({
        cueId: id,
        kind,
        label,
        startLineId,
        endLineId,
        gainDb,
        offsetMs,
        fadeInMs,
        fadeOutMs,
      })
    ),
    selectedLineIds,
    recentHistory,
    authorRequest,
  };
  const rawBytes = jsonBytes(fullDoc);

  let doc: Record<string, unknown> = fullDoc;
  let payload = JSON.stringify(doc);

  if (stringPayloadBytes(payload) > budgetBytes) {
    trimmedSections.push('nonSelectedLines', 'recentHistory');
    const focus = focusLinesAroundSelection(fullDoc.lines, selectedLineIds, 2);
    const ids = new Set(focus.map((line) => line.id));
    const scenes = new Set(focus.map((line) => line.sceneId));
    const cast = new Set(focus.map((line) => line.speaker));
    const compact = {
      ...fullDoc,
      recentHistory: compactConversationHistory(recentHistory, 3, 500),
      characters: fullDoc.characters.filter((c) => cast.has(c.name)),
      scenes: fullDoc.scenes.filter((scene) => scenes.has(scene.id)),
      lines: focus,
      soundCues: fullDoc.soundCues.filter(
        (cue) => ids.has(cue.startLineId) || (cue.endLineId && ids.has(cue.endLineId))
      ),
      segments: fullDoc.segments.filter((seg) => seg.lineIds.some((id) => ids.has(id))),
    };
    doc = compact;
    payload = JSON.stringify(doc);

    if (stringPayloadBytes(payload) > budgetBytes) {
      trimmedSections.push('lineMetadata', 'sceneDetails');
      doc = {
        ...compact,
        lines: focus.map(({ id, position, speaker, body, direction, manualFields }) => ({
          id,
          position,
          speaker,
          body,
          direction,
          manualFields,
        })),
        segments: compact.segments.filter((seg) => seg.sceneSound),
        scenes: compact.scenes.map(({ id, direction }) => ({ id, direction })),
      };
      payload = JSON.stringify(doc);
    }
  }

  if (stringPayloadBytes(payload) > budgetBytes) {
    trimmedSections.push('contextWindow', 'secondaryContext');
    const selected = new Set(selectedLineIds);
    const lines = fullDoc.lines.filter((line) => !selected.size || selected.has(line.id));
    const cast = new Set(lines.map((line) => line.speaker));
    doc = {
      ...doc,
      storyOutline: null,
      recentHistory: [],
      actingMemory: [],
      directorIntro: '',
      scenes: [],
      segments: [],
      characters: fullDoc.characters
        .filter((c) => cast.has(c.name))
        .map(({ id, name, roleType }) => ({ id, name, roleType })),
      lines: lines.map(({ id, position, speaker, body, direction, manualFields }) => ({
        id,
        position,
        speaker,
        body,
        direction,
        manualFields,
      })),
      soundCues: fullDoc.soundCues.filter((c) => !selected.size || selected.has(c.startLineId)),
    };
    payload = JSON.stringify(doc);
  }
  return {
    payload,
    promptVersion: DIRECTOR_CHAT_PROMPT_VERSION,
    meta: {
      taskKind: 'director',
      promptVersion: DIRECTOR_CHAT_PROMPT_VERSION,
      sources: {
        workId: detail.work.id,
        episodeId: detail.episode.id,
        bookRev: params.bookRev,
        sourceRev: detail.episode.sourceRev ?? undefined,
        scriptRev: detail.episode.scriptRev ?? undefined,
        hasFullBookOutline: Boolean(doc.storyOutline && doc.storyOutline === detail.work.outlineMd),
        actingMemoryCount: Array.isArray(doc.actingMemory) ? doc.actingMemory.length : 0,
        historyCount: Array.isArray(doc.recentHistory) ? doc.recentHistory.length : 0,
      },
      rawBytes,
      finalBytes: Buffer.byteLength(payload, 'utf8'),
      budgetBytes,
      trimmedSections: [...new Set(trimmedSections)],
      sectionBytes: measureSections(doc),
    },
  };
};
