import type { EpisodeStudioDetail, SpeechEngine } from '@foleystage/shared';
import type { VocalRole } from '@/types';
import { sceneAdapters } from './scene-adapters';

/**
 * 组织单句演播指导，只引用触发者和动作，不把已经录过的原句或独立音效塞进朗读文本。
 */
export const actingDirection = (
  detail: EpisodeStudioDetail,
  line: EpisodeStudioDetail['lines'][number],
  last: boolean
): string => {
  const roleName = (id: string): string | undefined => detail.work.characters.find((c) => c.id === id)?.name;
  const recipients = line.listeners.map((name) => roleName(name) ?? name).join('、');
  const triggers = line.triggers.map((t) => {
    const prior = detail.lines.find((item) => item.id === t.targetLineId);
    if (prior?.characterId && prior.characterId === line.characterId) return '';
    const speaker = prior?.characterId ? roleName(prior.characterId) : undefined;
    return t.context || (speaker ? '接住' + speaker + '的话' : t.kind === 'cue' ? '听到动静后接话' : '');
  });
  const instructions = [
    recipients && '说给' + recipients + '听',
    ...triggers,
    line.intent,
    line.direction,
    !last && line.gapAfterMs ? '说完停顿约' + line.gapAfterMs / 1000 + '秒' : '',
  ];
  return [...new Set(instructions.filter(Boolean))].join('，');
};

const note = (value?: string | null): string =>
  (value ?? '')
    .replace(/@(?:voice|音频)\s*\d+/giu, '')
    .replace(/["“”「」『』‘’《》\r\n]/gu, '')
    .trim()
    .replace(/[。！？]$/u, '');

const spokenBody = (body: string): string =>
  body
    .trim()
    .replace(/@(voice|音频)(?=\s*\d)/giu, '＠$1')
    .replace(/[\r\n]+/gu, ' ');

/**
 * 按 ai-director.md 与 technical-design.md 第 5.2 节将单个连录段编译为千问 Next 自然语言表演提示词。
 * 优先按稳定 characterId 映射参考音槽位，彻底杜绝同名角色或指导中提及他人称呼引起的串声；
 * 仅在未提供 characterId 的旧测试调用下回退到 characterName。
 * 严禁塞入内部 ID、本地路径、独立音效或配乐说明。
 */
export const compileNextSegmentPrompt = (params: {
  sceneContext: string | null;
  sceneDirection: string | null;
  carryIn: string | null;
  sceneSound: string | null;
  roleSlots: ReadonlyArray<{ characterId?: string; characterName: string; slot: number }>;
  lines: ReadonlyArray<{
    characterId?: string;
    characterName: string;
    direction: string;
    sourceDirection?: string | null;
    body: string;
    manualDirection?: boolean;
  }>;
}): string => {
  const slotsById = new Map<string, number>();
  const slotsByName = new Map<string, number>();
  for (const item of params.roleSlots) {
    if (item.characterId) slotsById.set(item.characterId, item.slot);
    if (!slotsByName.has(item.characterName)) slotsByName.set(item.characterName, item.slot);
  }
  const headerParts = [
    '按顺序连贯表演。每次换人严格切换到该行指定的参考音色，不沿用上一人的声线。',
    '仅朗读每处参考编号后引号内的正文一次。方括号内都是无声演播指导，不朗读角色、编号、动作或提示。',
    ...[params.sceneContext, params.carryIn, params.sceneDirection]
      .map(note)
      .filter(Boolean)
      .map((v) => v + '。'),
    params.sceneSound?.trim() ? '随段环境与动作声音：' + note(params.sceneSound) + '。' : '',
  ];
  const hasNarration = params.lines.some((line) => line.characterId === 'narrator');
  if (hasNarration) {
    headerParts.push(
      '旁白保持参考音色，像把事情讲给眼前的人听，跟着信息的变化自然推进。相邻旁白连成一次讲述，换行不重新起调。遇到对白让出话头，接回旁白时承接刚发生的事。'
    );
  }
  const lineParagraphs = params.lines.map((line, index) => {
    const slot = line.characterId ? slotsById.get(line.characterId) : slotsByName.get(line.characterName);
    if (!slot || slot > sceneAdapters.qwen.policy.maxRefs) throw new Error('缺少角色的参考音色映射');
    if (
      isSilentSeparator({
        characterId: line.characterId ?? null,
        body: line.body,
        direction: line.sourceDirection === undefined ? line.direction : line.sourceDirection,
      })
    )
      return SILENT_SEPARATOR_CUE + note(line.direction);
    const body = spokenBody(line.body);
    const previous = params.lines[index - 1];
    const carryNarration =
      line.characterId === 'narrator' &&
      previous?.characterId === 'narrator' &&
      !line.manualDirection &&
      !line.direction.includes('说完停顿约') &&
      note(previous.direction) === note(line.direction);
    const direction = carryNarration ? '顺着上句接着讲' : note(line.direction);
    return `【${note(line.characterName)} · 演法：${direction}】\n@voice${slot} 说：“${body}”`;
  });

  return [headerParts.join(''), ...lineParagraphs].join('\n\n');
};

export const SILENT_SEPARATOR_CUE = '【无声停连】';

/** 纯排版行同时有明确静默指示时才可作为无声停连，保留原稿、句序及对应关系。 */
export const isSilentSeparator = (
  line: Pick<EpisodeStudioDetail['lines'][number], 'characterId' | 'body' | 'direction'>
): boolean =>
  line.characterId === 'narrator' &&
  /^(?:={3,}|-{3,}|_{3,}|—{3,}|\*{3,})$/u.test(line.body.trim()) &&
  /(?:分隔|分割|排版)/u.test(line.direction ?? '') &&
  /(?:完全不读|不朗读|无需朗读|不发声|不要读出|(?:^|[，。；、：\s]|分隔线|分割线|排版)不读(?:出|$|[，。；、：\s]))/u.test(
    line.direction ?? ''
  );

const canJoinNarration = (line: EpisodeStudioDetail['lines'][number]): boolean =>
  line.characterId === 'narrator' &&
  !line.manualFields?.length &&
  !line.triggers.length &&
  !line.listeners.length &&
  !line.gapAfterMs &&
  !line.intent &&
  !/^第[零一二三四五六七八九十百千万两\d]+[集章回节]/u.test(line.body.trim()) &&
  /[\p{L}\p{N}]/u.test(line.body);

/** 固定选角顺序决定引用编号。场内描述仍按第一次发声排序。 */
function renderScenePrompt(
  detail: EpisodeStudioDetail,
  segment: EpisodeStudioDetail['segments'][number],
  roles: VocalRole[],
  engine: SpeechEngine,
  variant?: 'recording' | 'separator' | 'continuity' | 'delivery' | 'combined'
): string {
  const lines = detail.lines.slice(segment.firstPosition - 1, segment.lastPosition);
  const byId = new Map(roles.map((r) => [r.characterId, r]));
  const used = new Set(lines.map((l) => l.characterId));
  if (
    !lines.length ||
    lines.some((line, i) => line.id !== segment.lineIds[i] || !line.characterId || !line.body.trim()) ||
    lines.length !== segment.lineIds.length
  )
    throw new Error('原句顺序或正文缺失，请核对剧本。');
  if (roles.length && (roles.length !== used.size || [...used].some((id) => !id || !byId.has(id))))
    throw new Error('本段角色与选角不一致。');
  const adapter = sceneAdapters[engine];
  const recording = engine === 'qwen' && variant === 'recording';
  const separate = recording || variant === 'separator' || variant === 'combined';
  const join = variant === 'continuity' || variant === 'combined';
  const delivery = variant === 'delivery' || variant === 'combined';
  const safe = (value: string) =>
    value
      .replace(/@(voice|音频)(?=\s*\d)/giu, '＠$1')
      .replace(/[\r\n]+/gu, ' ')
      .trim();
  const out: string[] = [];
  if (roles.length) out.push(adapter.cast(roles.map((r) => ({ name: safe(r.characterName), slot: r.slot }))));
  if (segment.carryIn) out.push(safe(segment.carryIn));
  let i = 0;
  while (i < lines.length) {
    const sceneId = lines[i].sceneId;
    const scene = detail.scenes.find((s) => s.id === sceneId);
    if (!scene) throw new Error('场次缺失。');
    const score = detail.context?.performance?.[sceneId];
    let end = i + 1;
    while (end < lines.length && lines[end].sceneId === sceneId) end++;
    const sceneLines = lines.slice(i, end);
    const roster = new Map(
      sceneLines.map((line) => {
        const role = detail.work.characters.find((c) => c.id === line.characterId);
        if (!role) throw new Error('未确认的声源。');
        return [role.id, safe(role.name)];
      })
    );
    // 连录续段保留各自的选角和演法，避免再次触发本场开头的动作。
    const continuing = !i && segment.carryIn && detail.lines[segment.firstPosition - 2]?.sceneId === sceneId;
    const opening = continuing ? '' : (scene.direction?.trim() ?? '');
    if (opening) out.push(safe(opening));
    if (!i && segment.sceneSound?.trim()) out.push(safe(segment.sceneSound));
    // 旧开场将声源描述和说话人写进演法，新稿则单独列出声源。
    const inline = !!score?.voices.length && score.voices.every((v) => opening.includes(v.description));
    if (score && !inline) {
      const cast = [...roster].flatMap(([id, name]) => {
        const desc = score.voices.find((v) => v.characterId === id)?.description;
        if (!desc) return [];
        if (id === 'narrator' && delivery) {
          // 声线设定保持不变。让各句的演法决定问答、回忆和自述的节奏。
          const identity = safe(desc)
            .replace(/(?:句间留白清楚|问句不拔高)[，；、]?/gu, '')
            .replace(/[，；。]+$/u, '');
          return [
            name +
              '为' +
              identity +
              '。同一人向面前的听众讲述亲历，随内容改变语气和气口，转折处才换节奏。只读引号中的正文一次',
          ];
        }
        return [name + '为' + safe(desc)];
      });
      if (cast.length) out.push(cast.join('；') + '。');
    }
    // 仅补充纯旁白场的听感要求。保留声线原文、每组演法和作者指定的停连，不重组台词。
    if (recording && score) {
      const narration = detail.lines.filter((line) => line.sceneId === sceneId);
      if (narration.every((line) => line.characterId === 'narrator') && narration.length > 1) {
        out.push('【演播提示】按顺序只讲一遍引号内的正文，标题也只读一次。');
        if (!narration.some((line) => line.manualFields?.includes('direction')))
          out.push(
            '同一人向面前的听众讲述，随情绪转折改变轻重和快慢。按语意区分求证、反问和自问的语调。除指定的停顿外，顺着话意往下讲，换行不必停顿。'
          );
      }
    }
    const group = new Map(score?.beats.flatMap((b, n) => b.lineIds.map((id) => [id, n] as const)));
    while (i < end) {
      const line = lines[i];
      const id = line.characterId!;
      const name = roster.get(id)!;
      const ref = byId.get(id);
      if (separate && isSilentSeparator(line)) {
        out.push(SILENT_SEPARATOR_CUE + note(actingDirection(detail, line, i === lines.length - 1)));
        i++;
        continue;
      }
      let direction = safe(actingDirection(detail, line, i === lines.length - 1)).replace(/[，。；：:]+$/u, '');
      if (inline && direction.startsWith(name)) direction = direction.slice(name.length);
      else direction = '，' + direction;
      const bodies = [line.body];
      i++;
      if (join && canJoinNarration(line)) {
        // 同一话头共用一次发声引用，保留各步演法。问转答、明确停连和手动指导仍独立。
        const question = /[？?]$/u.test(line.body.trim());
        while (
          i < end &&
          bodies.length < 3 &&
          canJoinNarration(lines[i]) &&
          /[？?]$/u.test(lines[i].body.trim()) === question
        ) {
          const next = lines[i];
          if (next.direction !== lines[i - 1].direction)
            direction +=
              '；接着' + safe(actingDirection(detail, next, i === lines.length - 1)).replace(/[，。；：:]+$/u, '');
          bodies.push(next.body);
          i++;
        }
      }
      while (
        !(join && id === 'narrator') &&
        !(separate && i < end && isSilentSeparator(lines[i])) &&
        group.has(line.id) &&
        i < end &&
        group.get(lines[i].id) === group.get(line.id) &&
        lines[i].characterId === id &&
        lines[i].direction === line.direction &&
        !lines[i].triggers.length &&
        !lines[i].listeners.length &&
        !lines[i].intent &&
        !lines[i - 1].gapAfterMs &&
        !lines[i].gapAfterMs
      ) {
        bodies.push(lines[i++].body);
      }
      out.push(adapter.speech(name, ref?.slot, direction, safe(bodies.join('')).replace(/[“”]/gu, '')));
    }
    if (score?.ending && detail.lines[segment.firstPosition - 1 + i]?.sceneId !== sceneId) out.push(safe(score.ending));
  }
  return out.join('\n');
}

/** 仅千问新请求启用无声分隔和旁白指导，火山保持原有编译结果。 */
export function compileScenePrompt(
  detail: EpisodeStudioDetail,
  segment: EpisodeStudioDetail['segments'][number],
  roles: VocalRole[],
  engine: SpeechEngine
): string {
  return renderScenePrompt(detail, segment, roles, engine, engine === 'qwen' ? 'recording' : undefined);
}

/** 只在核对已完成的录音时兼容旧编译结果。正文、分组、声线或演法变更后仍须返录。 */
export function matchesQwenSceneRecording(
  detail: EpisodeStudioDetail,
  segment: EpisodeStudioDetail['segments'][number],
  roles: VocalRole[],
  recordedPrompt: string
): boolean {
  return (
    compileScenePrompt(detail, segment, roles, 'qwen') === recordedPrompt ||
    renderScenePrompt(detail, segment, roles, 'qwen') === recordedPrompt
  );
}

/** 千问场景稿听审对照。仅编译文本，不发起请求或写入制作版本。 */
export function compileQwenNarrationVariant(
  detail: EpisodeStudioDetail,
  segment: EpisodeStudioDetail['segments'][number],
  roles: VocalRole[],
  variant: 'separator' | 'continuity' | 'delivery' | 'combined' = 'combined'
): string {
  if (detail.work.speechEngine !== 'qwen' || !detail.context?.performance || !roles.length)
    throw new Error('此对照只适用于已选声的千问场景稿。');
  const expected = sceneAdapters.qwen.roles(
    detail.lines.slice(segment.firstPosition - 1, segment.lastPosition).map((line) => line.characterId!),
    new Map(detail.work.characters.map((character) => [character.id, character]))
  );
  if (
    roles.length !== expected.length ||
    expected.some(
      (item, index) =>
        roles[index].characterId !== item.characterId ||
        roles[index].voiceId !== item.voiceId ||
        roles[index].slot !== item.slot ||
        roles[index].characterName !== item.characterName
    )
  )
    throw new Error('对照稿必须沿用本段角色与音色。');
  const prompt = renderScenePrompt(detail, segment, roles, 'qwen', variant);
  sceneAdapters.qwen.validate(prompt, new Set(roles.map((role) => role.slot)).size);
  return prompt;
}

/**
 * 仅为单段报告制作文本对照。逐句核对当时发出的提示与实际槽位，遇到不认识的格式直接跳过。
 * 作者指定转折句，只在其前紧邻的一组连续旁白中试验，不改写录音输入、句子映射或混音数据。
 */
export function compareNarrationPrompts(
  prompt: string,
  lines: EpisodeStudioDetail['lines'],
  slots: ReadonlyMap<string, number>,
  turnPosition: number,
  turningPoint: string | null,
  protectedIds: ReadonlySet<string>
): { first: number; last: number; slot: number; b1: string; b2: string; b3?: string } | null {
  const [header, ...blocks] = prompt.split('\n\n');
  const turn = lines.findIndex((line) => line.position === turnPosition);
  if (!header || turn < 2 || blocks.length !== lines.length) return null;
  const slot = slots.get(lines[turn - 1].id);
  if (!slot) return null;
  const bodies = lines.map((line) => spokenBody(line.body));
  for (const [i, line] of lines.entries()) {
    const ref = slots.get(line.id);
    if (!ref || !blocks[i].startsWith('【') || !blocks[i].endsWith('】\n@voice' + ref + ' 说：“' + bodies[i] + '”'))
      return null;
  }

  let start = turn;
  while (start > 0) {
    const line = lines[start - 1];
    if (
      line.characterId !== 'narrator' ||
      slots.get(line.id) !== slot ||
      line.sceneId !== lines[turn].sceneId ||
      line.manualFields.length ||
      protectedIds.has(line.id) ||
      line.gapAfterMs !== null ||
      line.triggers.length ||
      line.listeners.length ||
      line.intent ||
      !line.direction
    )
      break;
    start--;
  }
  if (turn - start < 2) return null;

  const short = blocks.slice();
  for (let i = start + 1; i < turn; i++) {
    const split = short[i].indexOf(' · 演法：');
    if (split < 0) return null;
    short[i] = short[i].slice(0, split) + ' · 演法：顺着上句接着讲】\n@voice' + slot + ' 说：“' + bodies[i] + '”';
  }
  const merged = short.slice();
  const combined = short[start].slice(0, -1) + bodies.slice(start + 1, turn).join('') + '”';
  merged.splice(start, turn - start, combined);
  const result = {
    first: lines[start].position,
    last: lines[turn - 1].position,
    slot,
    b1: [header, ...short].join('\n\n'),
    b2: [header, ...merged].join('\n\n'),
  };

  // 只有场景转折在段首唯一可识别时才移动，不能猜测或删除其他调度文字。
  const marker = turningPoint ? note('表演转折：' + turningPoint) + '。' : '';
  const at = start + 1;
  if (
    lines[turn].manualFields.includes('direction') ||
    !marker ||
    header.split(marker).length !== 2 ||
    !merged[at].includes('】\n@voice')
  )
    return result;
  merged[at] = merged[at].replace('】\n@voice', () => '。' + marker + '】\n@voice');
  return { ...result, b3: [header.replace(marker, ''), ...merged].join('\n\n') };
}
