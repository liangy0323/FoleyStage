import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { EpisodeLine, EpisodeStudioDetail, ReviewSpeakersInput } from '@foleystage/shared';
import { transaction } from '@/infrastructure/database';
import { logDiagnostic } from '@/infrastructure/logging';
import { WorkError } from '@/modules/works/shared';
import { estimateRecordingLineMs } from '@/utils/modules/recording-boundaries';
import { insertPublishedScriptInTx, readEpisodeDetailInternal } from './snapshot';
import { saveSpeakerReview } from './speaker-review';

const id = z.string().trim().min(1).max(160);
const base = { workId: id, episodeId: id, baseScriptRev: z.number().int().positive() };
const schema = z.discriminatedUnion('action', [
  z.strictObject({ ...base, action: z.literal('confirm'), segmentId: id.optional() }),
  z.strictObject({ ...base, action: z.literal('keep'), lineId: id }),
  z.strictObject({
    ...base,
    action: z.literal('split'),
    lineId: id,
    offset: z.number().int().positive(),
    firstCharacterId: id,
    secondCharacterId: id,
  }),
]);

/** 只接收分界位置，正文始终从当前版本切分。旧版的音效、停顿与回应落点跟随对应半句。 */
function splitLine(
  db: DatabaseSync,
  detail: EpisodeStudioDetail,
  input: Extract<ReviewSpeakersInput, { action: 'split' }>
) {
  const { workId, episodeId, lineId, offset } = input;
  const line = detail.lines.find((l) => l.id === lineId);
  const first = detail.work.characters.find((c) => c.id === input.firstCharacterId);
  const second = detail.work.characters.find((c) => c.id === input.secondCharacterId);
  if (!line || !first || !second) throw new WorkError('请为拆开的两句选择有效的角色。');
  const left = line.body.slice(0, offset);
  const right = line.body.slice(offset);
  if (!left.trim() || !right.trim() || new Intl.Segmenter().segment(line.body).containing(offset)?.index !== offset)
    throw new WorkError('请在两个完整字符之间选择拆分位置，两侧均需保留正文。');
  const secondId = randomUUID();
  const splitSources = (tail: boolean) =>
    line.sources.map((source) => {
      if (source.startOffset === null || source.endOffset === null || line.sources.length !== 1) return source;
      const start = source.startOffset - (detail.manuscriptStart ?? 0);
      const original = detail.episode.manuscriptBody.slice(start, source.endOffset - (detail.manuscriptStart ?? 0));
      // 改编句无法逐字对应时，两句保留同一处原稿引用，不猜测偏移。
      const match = original.indexOf(line.body);
      if (match < 0 || match !== original.lastIndexOf(line.body)) return { ...source, relation: 'adapt' as const };
      const cut = source.startOffset + match + offset;
      return tail ? { ...source, startOffset: cut } : { ...source, endOffset: cut };
    });
  const part = (tail: boolean): EpisodeLine => {
    const role = tail ? second : first;
    return {
      ...line,
      id: tail ? secondId : line.id,
      body: tail ? right : left,
      characterId: role.id,
      publicName: role.name,
      unresolvedName: null,
      manualFields: [...new Set([...line.manualFields, 'speaker'])],
      listeners: line.listeners.filter((i) => i !== role.id),
      sources: splitSources(tail),
      triggers: tail ? [] : line.triggers,
      gapAfterMs: tail ? line.gapAfterMs : null,
    };
  };
  const lines = detail.lines
    .flatMap((l) =>
      l.id === lineId
        ? [part(false), part(true)]
        : [
            {
              ...l,
              triggers: l.triggers.map((t) => (t.targetLineId === lineId ? { ...t, targetLineId: secondId } : t)),
            },
          ]
    )
    .map((l, i) => ({ ...l, position: i + 1 }));
  const context = detail.context ?? { schemaVersion: 1, intro: '', sceneNotes: {} };
  const score = context.performance?.[line.sceneId];
  if (score)
    for (const beat of score.beats)
      beat.lineIds = beat.lineIds.flatMap((i) => (i === lineId ? [lineId, secondId] : [i]));
  const segments = detail.segments.map((seg) =>
    seg.lineIds.includes(lineId)
      ? {
          ...seg,
          lastLineId: seg.lastLineId === lineId ? secondId : seg.lastLineId,
          estimatedMs: lines
            .slice(seg.firstPosition - 1, seg.lastPosition + 1)
            .reduce((n, item) => n + estimateRecordingLineMs(item), 0),
        }
      : seg
  );
  const soundCues = detail.soundCues.map((cue) => {
    const updated = { ...cue, endLineId: cue.endLineId === lineId ? secondId : cue.endLineId };
    if (cue.startLineId === lineId) {
      const ratio = cue.anchorRatio ?? 0.5;
      const boundary = offset / line.body.length;
      const tail = cue.anchorKind === 'end' || (cue.anchorKind === 'middle' && ratio >= boundary);
      if (tail) updated.startLineId = secondId;
      if (cue.anchorKind === 'middle')
        updated.anchorRatio = tail ? (ratio - boundary) / (1 - boundary) : ratio / boundary;
    }
    return updated;
  });
  insertPublishedScriptInTx(db, {
    workId,
    episodeId,
    mode: detail.episode.mode,
    sourceRev: detail.episode.sourceRev!,
    bookRev: Number(db.prepare('SELECT book_rev FROM works WHERE id=?').get(workId)?.book_rev),
    context,
    lines,
    segments,
    scenes: detail.scenes,
    soundCues,
  });
}

export async function reviewSpeakers(db: DatabaseSync, raw: ReviewSpeakersInput): Promise<EpisodeStudioDetail> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new WorkError('台词校对参数无效，请刷新后重试。');
  const input = parsed.data;
  const { workId, episodeId, baseScriptRev } = input;
  const detail = await readEpisodeDetailInternal(db, workId, episodeId);
  if (!detail?.speakerReview || detail.episode.scriptRev !== baseScriptRev)
    throw new WorkError('剧本版本已更新，请刷新后再校对。');
  const reviews = detail.speakerReview.lines;
  transaction(db, () => {
    const current = db
      .prepare('SELECT script_rev FROM episodes WHERE work_id=? AND id=? AND archived_at IS NULL')
      .get(workId, episodeId);
    if (current?.script_rev !== baseScriptRev) throw new WorkError('剧本版本已更新，请刷新后再校对。');
    if (input.action === 'split') return splitLine(db, detail, input);
    if (input.action === 'keep') {
      const entry = reviews.find((r) => r.lineId === input.lineId);
      if (!entry || entry.level === 'unassigned') throw new WorkError('请先指定有效的说话人。');
      entry.kept = true;
    } else {
      const ids = input.segmentId
        ? detail.segments.find((seg) => seg.id === input.segmentId)?.lineIds
        : detail.lines.map((l) => l.id);
      if (!ids?.length) throw new WorkError('未找到指定校对范围，请刷新后重试。');
      const selected = new Set(ids);
      for (const [i, review] of reviews.entries()) {
        if (!selected.has(review.lineId)) continue;
        if (review.level === 'unassigned' || (review.level === 'conflict' && !review.kept))
          throw new WorkError('请先处理第 ' + (i + 1) + ' 句的说话人。');
        review.confirmed = true;
      }
    }
    saveSpeakerReview(db, workId, episodeId, baseScriptRev, reviews);
  });
  const refreshed = await readEpisodeDetailInternal(db, workId, episodeId);
  if (!refreshed) throw new WorkError('本集已不存在。');
  logDiagnostic('review', input.action === 'confirm' ? 'confirmed' : input.action, {
    meta: {
      workId,
      episodeId,
      scriptRev: refreshed.episode.scriptRev,
      segmentId: input.action === 'confirm' ? input.segmentId : undefined,
      lineId: input.action === 'confirm' ? undefined : input.lineId,
      flaggedCount: refreshed.speakerReview?.flaggedCount,
      lineCount: refreshed.lines.length,
    },
  });
  return refreshed;
}
