import type { DatabaseSync } from 'node:sqlite';
import type { EpisodeLine, SpeakerReview, SpeakerReviewLine, WorkCharacterSummary } from '@foleystage/shared';

const clear = { level: 'clear', reason: '' } as const;
const spoken = /^[“「『"]/u;
const ending = /[：:]\s*[“「『"]?$/u;
const verb =
  /^(?:[（(【][^）)】]{1,24}[）)】])?(?:低声|小声|轻声|大声|冷冷地?|笑着|气愤地?|缓缓|突然|急忙|转身|又|忙|便|接着|回头|忍不住|开口|接过话)?(?:对[^，。！？：“”]{1,10})?(?:说|问|喊|叫|答|回|嚷|喝|吼|笑|嘟囔|解释|回复|提醒|反问|追问|回答|播报|提示)(?:道|了|着)?$/u;

/** 原稿中的署名和引语单独判断，不把模型的署名或置信度当成证据。 */
export function reviewLines(
  lines: EpisodeLine[],
  roles: Pick<WorkCharacterSummary, 'id' | 'name' | 'aliases'>[],
  manuscript: string,
  prior = new Map<string, SpeakerReviewLine>()
): SpeakerReviewLine[] {
  const names = new Map<string, Set<string>>();
  for (const role of roles) {
    for (const name of [role.name, ...role.aliases, ...(role.id === 'narrator' ? ['旁白'] : [])]) {
      if (!name.trim()) continue;
      const ids = names.get(name) ?? new Set<string>();
      ids.add(role.id);
      names.set(name, ids);
    }
  }
  const sorted = [...names.keys()].sort((a, b) => b.length - a.length);
  const resolve = (name?: string): string | undefined => {
    const hits = name && names.get(name);
    return hits && hits.size === 1 ? [...hits][0] : undefined;
  };
  function judge(line: EpisodeLine, index: number): Pick<SpeakerReviewLine, 'level' | 'reason' | 'suggestedId'> {
    const id = line.characterId;
    const assigned = roles.find((r) => r.id === id);
    const src = line.sources.find((s) => s.startOffset !== null && s.endOffset !== null);
    const start = src?.startOffset;
    const end = src?.endOffset;
    const text = start != null && end != null ? manuscript.slice(start, end).trim() : '';
    const prefix = start != null ? manuscript.slice(Math.max(0, start - 96), start) : '';
    // 引语后的动作须在同一段内，下一段的署名不能倒推给上一句。
    const suffix =
      end != null
        ? manuscript
            .slice(end, end + 64)
            .split(/[\r\n]/u)[0]
            .trimStart()
        : '';
    const ownLabel = /^([^：“”「」:\n]{1,64})[：:]\s*(?=\S)/u.exec(text);
    const before = ownLabel
      ? ownLabel[0]
      : (prefix
          .trimEnd()
          .split(/[\n。！？；”」』]/u)
          .at(-1)
          ?.trim() ?? '');
    const quote =
      spoken.test(text.slice(ownLabel?.[0].length ?? 0)) || spoken.test(line.body) || /[“「『"]$/u.test(before);
    const lead = before.replace(ending, '').trim().split(/[，,]/u).at(-1)?.trim() ?? '';
    const label = ending.test(before)
      ? sorted.find((name) => lead === name || (lead.startsWith(name) && verb.test(lead.slice(name.length))))
      : undefined;
    const after = suffix.replace(/^[”」』"]?\s*/u, '').split(/[，。！？；]/u)[0];
    const trailing =
      quote && !label
        ? sorted.find((name) => {
            if (!after.startsWith(name)) return false;
            const action = after.slice(name.length);
            return verb.test(action) || /^(?:皱眉道|接着说道)$/u.test(action);
          })
        : undefined;
    // 第一人称的「我」可跨年龄，不能仅凭它作为旁白的别名称其为署名冲突。
    const name = [label, trailing].find((n) => n && !/^(我|他|她|你|它)$/u.test(n));
    const suggestedId = resolve(name);
    if (!assigned || line.unresolvedName)
      return { level: 'unassigned', reason: '尚未明确说话人，请指定角色。', suggestedId };
    if (suggestedId && suggestedId !== id)
      return { level: 'conflict', reason: '原稿署名或说话动作指向「' + name + '」，与当前说话人不同。', suggestedId };
    if (name && !suggestedId)
      return { level: 'check', reason: '原稿中的「' + name + '」对应多个角色，请核对身份与年龄。' };
    if (/[^\s“「『"]+[：:，]\s*[“「『"].+[”」』"]/u.test(line.body))
      return { level: 'check', reason: '同句可能包含叙述和引语，可拆开后分别指定角色。' };
    if (suggestedId === id) return clear;
    // 拟声词仍保留原句和演法。不能因为导演把音效写成角色就替用户决定换声或删句。
    if (
      !quote &&
      !label &&
      id !== 'narrator' &&
      !line.manualFields.includes('speaker') &&
      roles.some((r) => r.id === 'narrator')
    ) {
      if (
        /^(?:拟音|音效|环境音|[\p{Script=Han}]{1,8}声)$/u.test(assigned.name) &&
        /^[啪砰嘭咚噗轰嗒哒咔嚓叮咣当哗啦吱嘎隆嘶嗖铛滴嘀铃嘟哐叭嘣锵呜嗡咻呼！!。，、…—\s]{1,16}$/u.test(line.body)
      ) {
        return {
          level: 'conflict',
          reason: '这句像动作音效，被分配给了独立角色。可交给旁白随场演绎，或确认保留原声源。',
          suggestedId: 'narrator',
        };
      }
      if (
        /^[\p{Script=Han}]{1,9}(?:点了点头|摇了摇头|转身离去|抬起头|站起身|皱了皱眉|闭上双眼)[，。；]/u.test(line.body)
      ) {
        return { level: 'check', reason: '这句像第三人称动作叙述，请核对是否应由旁白讲述。', suggestedId: 'narrator' };
      }
    }
    const followingSound = quote && /响起|传[来出]|播报|提示|说道/u.test(after) ? after : '';
    const special = /(导航|广播|电话(?:那头|里|中)?|听筒|系统提示)/u.exec(
      (quote ? before : '') + (ownLabel?.[1] ?? '') + followingSound
    );
    if (special && (quote || ending.test(before))) {
      const match = roles.filter((r) => [r.name, ...r.aliases].some((n) => n.includes(special[1].slice(0, 2))));
      if (!match.some((r) => r.id === id))
        return {
          level: 'check',
          reason: '附近有导航、电话或广播提示，请核对实际声源。',
          suggestedId: match.length === 1 ? match[0].id : undefined,
        };
    }
    const dialogue = line.body.replace(/^[“「『"]\s*/u, '');
    const vocative = sorted.find(
      (n) =>
        names.get(n)?.has(assigned.id) && dialogue.startsWith(n) && /^[，,！!、？?]/u.test(dialogue.slice(n.length))
    );
    if (vocative || line.listeners.includes(assigned.id))
      return { level: 'check', reason: '当前角色可能是被称呼或听话的人，请核对对话双方。' };
    if (
      special &&
      followingSound &&
      [assigned.name, ...assigned.aliases].some((n) => n.length > 1 && followingSound.includes(n))
    )
      return clear;
    if (quote && !label) {
      const reaction = sorted.find((n) => after.startsWith(n) && /^(?:嗤笑|冷笑)一声$/u.test(after.slice(n.length)));
      const actor = resolve(reaction);
      if (actor && actor !== id)
        return { level: 'check', reason: '引语后有其他角色回应，请核对说话人。', suggestedId: actor };
    }
    if (quote && (id === 'narrator' || /成年|中年/u.test(assigned.name))) {
      const adult = [assigned.name, ...assigned.aliases].join(' ');
      const young = roles.filter((r) => {
        const identity = r.name.replace(/少年|童年|幼年|儿时|小时候|时期|[（）()·\s]/gu, '');
        return identity && identity !== r.name && adult.includes(identity);
      });
      const flashback = /(?:我(?:当时|小时候|那时|问|说)|少年|童年|当年|小时候)/u.test(prefix);
      return {
        level: 'check',
        reason: flashback ? '回忆中的对白可能属于少年角色，请与成年旁白区分。' : '引号内的对白分给了旁白，请核对。',
        suggestedId: flashback && young.length === 1 ? young[0].id : undefined,
      };
    }
    if (
      !quote &&
      id !== 'narrator' &&
      /^(?:我(?:还记得|记得|都见过|见过|从小|小时候|那时)|多年以后|那一年)/u.test(line.body)
    )
      return { level: 'check', reason: '第一人称回忆可能由成年旁白讲述。', suggestedId: 'narrator' };
    const previous = lines[index - 1];
    if (
      quote &&
      previous?.characterId === id &&
      previous.sceneId === line.sceneId &&
      /[？?][”」』"]?$/u.test(previous.body)
    )
      return { level: 'check', reason: '问句和下一句由同一人说，请核对接话顺序。' };
    if (ending.test(before) && lead && !quote && lead.length < 16 && !line.manualFields.includes('speaker'))
      return { level: 'check', reason: '原稿称呼没能对应到唯一角色，请核对别名。' };
    if (!text || (id !== 'narrator' && !line.manualFields.includes('speaker')))
      return {
        level: 'check',
        reason: !text ? '原稿中无逐字出处，请核对改编台词。' : '没有明确署名，请结合前后句确认。',
      };
    return clear;
  }
  return lines.map((line, i) => prior.get(line.id) ?? { lineId: line.id, confirmed: false, ...judge(line, i) });
}

function summarize(lines: SpeakerReviewLine[]): SpeakerReview {
  return {
    lines,
    confirmed: lines.length > 0 && lines.every((r) => r.confirmed),
    flaggedCount: lines.filter((r) => !r.confirmed && !r.kept && (r.level !== 'clear' || r.changed)).length,
  };
}

export function saveSpeakerReview(
  db: DatabaseSync,
  workId: string,
  episodeId: string,
  rev: number,
  lines: SpeakerReviewLine[]
): void {
  const state = summarize(lines);
  db.prepare(
    'INSERT OR REPLACE INTO episode_speaker_reviews(work_id,episode_id,script_rev,confirmed,flagged_count,lines_json) VALUES (?,?,?,?,?,?)'
  ).run(workId, episodeId, rev, Number(state.confirmed), state.flaggedCount, JSON.stringify(lines));
}

function readReview(db: DatabaseSync, workId: string, episodeId: string, rev: number): SpeakerReviewLine[] | undefined {
  const row = db
    .prepare('SELECT lines_json FROM episode_speaker_reviews WHERE work_id=? AND episode_id=? AND script_rev=?')
    .get(workId, episodeId, rev);
  return row ? (JSON.parse(String(row.lines_json)) as SpeakerReviewLine[]) : undefined;
}

/** 以稳定行号、正文、声源和出处为准，演法、音效与换音色不撤销原校对。 */
export function speakerReviewFor(
  db: DatabaseSync,
  workId: string,
  episodeId: string,
  rev: number,
  lines: EpisodeLine[],
  previousRev?: number
): SpeakerReview {
  const stored = readReview(db, workId, episodeId, rev);
  if (stored) return summarize(stored);
  const previous = previousRev ? readReview(db, workId, episodeId, previousRev) : undefined;
  const prior = new Map<string, SpeakerReviewLine>();
  if (previous) {
    const old = new Map(previous.map((r) => [r.lineId, r]));
    const rows = db
      .prepare(
        'SELECT id,body,character_id,unresolved_name FROM lines WHERE work_id=? AND episode_id=? AND script_rev=?'
      )
      .all(workId, episodeId, previousRev!);
    const byId = new Map(rows.map((row) => [String(row.id), row]));
    const oldSources = new Map<string, EpisodeLine['sources']>();
    for (const row of db
      .prepare('SELECT * FROM line_sources WHERE work_id=? AND episode_id=? AND script_rev=? ORDER BY ordinal')
      .all(workId, episodeId, previousRev!)) {
      const id = String(row.line_id);
      const list = oldSources.get(id) ?? [];
      list.push({
        ordinal: Number(row.ordinal),
        relation: row.relation as EpisodeLine['sources'][number]['relation'],
        manuscriptId: row.manuscript_id as string | null,
        startOffset: row.start_offset as number | null,
        endOffset: row.end_offset as number | null,
      });
      oldSources.set(id, list);
    }
    for (const line of lines) {
      const row = byId.get(line.id);
      const review = old.get(line.id);
      if (
        row &&
        review &&
        row.body === line.body &&
        row.character_id === line.characterId &&
        row.unresolved_name === line.unresolvedName &&
        JSON.stringify(oldSources.get(line.id)) === JSON.stringify(line.sources)
      )
        prior.set(line.id, review);
    }
    if (prior.size === lines.length) return summarize(lines.map((line) => prior.get(line.id)!));
  }
  const source = db
    .prepare(
      'SELECT m.body FROM scripts p JOIN sources s ON (s.work_id,s.episode_id,s.rev)=(p.work_id,p.episode_id,p.source_rev) JOIN manuscripts m ON m.work_id=s.work_id AND m.id=s.manuscript_id WHERE p.work_id=? AND p.episode_id=? AND p.rev=?'
    )
    .get(workId, episodeId, rev);
  const roles = db
    .prepare('SELECT id,name FROM characters WHERE work_id=?')
    .all(workId)
    .map((r) => ({ id: String(r.id), name: String(r.name), aliases: [] as string[] }));
  for (const alias of db.prepare('SELECT character_id,alias FROM character_aliases WHERE work_id=?').all(workId))
    roles.find((r) => r.id === alias.character_id)?.aliases.push(String(alias.alias));
  const reviewed = reviewLines(lines, roles, String(source?.body ?? ''), prior);
  if (previous) {
    const old = new Map(previous.map((r) => [r.lineId, r]));
    for (const review of reviewed) {
      const priorReview = old.get(review.lineId);
      if (!prior.has(review.lineId) && (!priorReview || priorReview.confirmed)) review.changed = true;
    }
  }
  return summarize(reviewed);
}
