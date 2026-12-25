import type { EpisodeStudioDetail } from '@foleystage/shared';
import { MAX_NEXT_REFS } from './segment-limits';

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
    .replace(/@voice\s*\d+/giu, '')
    .replace(/["“”「」『』‘’《》\r\n]/gu, '')
    .trim()
    .replace(/[。！？]$/u, '');

const spokenBody = (body: string): string =>
  body
    .trim()
    .replace(/@voice(?=\s*\d)/giu, '＠voice')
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
    params.sceneSound?.trim()
      ? '随段环境与动作声音：' + note(params.sceneSound) + '。'
      : '录制干声，不加环境音、拟音或配乐。',
  ];
  const hasNarration = params.lines.some((line) => line.characterId === 'narrator');
  if (hasNarration) {
    headerParts.push(
      '旁白保持参考音色，像把事情讲给眼前的人听，跟着信息的变化自然推进。相邻旁白连成一次讲述，换行不重新起调。遇到对白让出话头，接回旁白时承接刚发生的事。'
    );
  }
  const lineParagraphs = params.lines.map((line, index) => {
    const slot = line.characterId ? slotsById.get(line.characterId) : slotsByName.get(line.characterName);
    if (!slot || slot > MAX_NEXT_REFS) throw new Error('缺少角色的参考音色映射');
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
