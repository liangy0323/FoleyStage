import { z } from 'zod';
import { isStageNote, matchScriptLine, type WorkDefaultMode } from '@foleystage/shared';
import type { AnchoredLineRange, ManuscriptChunk, PerformancePlan, PrepareChunkOutput, RecordingPolicy } from '@/types';
import { planBoundaries } from '@/utils/modules/recording-boundaries';
import { isWeakDirection, prepareChunkOutputSchema } from '@/agent/prompts';

const voice = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[^@"“”\r\n]+$/u);
// 演法里常用引号标出重读词。只规范短词的标点，绝不清洗原句、改编正文或厂商标记。
const note = z
  .string()
  .trim()
  .min(1)
  .max(1000)
  .transform((text) => text.replace(/“([^"“”@，。！？；：\r\n]{1,20})”|"([^"“”@，。！？；：\r\n]{1,20})"/gu, '‘$1$2’'))
  .pipe(z.string().regex(/^[^@"“”]+$/u));
const id = z
  .union([
    z.number(),
    z
      .string()
      .regex(/^[1-9]\d*$/u)
      .transform(Number),
  ])
  .pipe(z.int().positive());
const options = z.strictObject({
  // 0 不属于合法原句编号，仅用来标记格式错误的可选接话引用。
  replyTo: id.nullish().catch(0),
  body: z.string().trim().min(1).max(4000).nullish(),
});
const beat = z.tuple([z.union([id, z.array(id).min(1)]), voice, note]).rest(options.nullable());
const planSchema = z.strictObject({
  voices: z.record(voice, note),
  scenes: z
    .array(
      z.strictObject({
        opening: note,
        beats: z.array(beat).min(1),
        ending: note,
        sound: note.nullish(),
      })
    )
    .min(1)
    .max(40),
  directorIntro: z.string().nullish(),
  openingOutline: z.string().nullish(),
});

/** 仅传递固定校验提示和数字位置，避免把模型输出或角色名写入诊断。 */
class PerformancePlanError extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** 只去掉已知的排版元数据。冲突的场次、额外的正文和未知结构仍交给严格校验。 */
const normalizeScenes = (raw: unknown): unknown => {
  if (!isRecord(raw)) return raw;
  const [key] = Object.keys(raw);
  const source =
    Object.keys(raw).length === 1 && ['plan', 'result'].includes(key) && isRecord(raw[key]) ? raw[key] : raw;
  const doc = { ...source };
  if (doc.phase === 'opening' || doc.phase === 'continuation') delete doc.phase;
  for (const field of ['maxVoices', 'chunkIndex', 'totalChunks']) {
    if (Number.isSafeInteger(doc[field])) delete doc[field];
  }
  if (!Object.hasOwn(doc, 'scenes')) {
    if (Object.hasOwn(doc, 'scene')) {
      doc.scenes = doc.scene;
      delete doc.scene;
    } else if (['opening', 'beats', 'ending'].every((field) => Object.hasOwn(doc, field))) {
      const { opening, beats, ending, sound } = doc;
      doc.scenes = [{ opening, beats, ending, sound }];
      for (const field of ['opening', 'beats', 'ending', 'sound']) delete doc[field];
    }
  }
  const scenes = doc.scenes;
  if (isRecord(scenes)) {
    if (Object.hasOwn(scenes, 'beats')) doc.scenes = [scenes];
    else {
      const keys = Object.keys(scenes);
      if (keys.length && keys.every((name, index) => name === 'S' + (index + 1))) doc.scenes = Object.values(scenes);
    }
  }
  if (Array.isArray(doc.scenes)) {
    doc.scenes = doc.scenes.map((entry) => {
      if (!isRecord(entry)) return entry;
      const scene = { ...entry };
      for (const field of ['id', 'sceneId', 'sceneNo']) {
        if (typeof scene[field] === 'string' || Number.isSafeInteger(scene[field])) delete scene[field];
      }
      return scene;
    });
  }
  return doc;
};

/** 只暴露白名单字段，不回传 Zod 原始消息、动态键或 JSON 片段。 */
export const describePlanError = (error: unknown): string => {
  if (error instanceof PerformancePlanError) return error.message;
  if (error instanceof SyntaxError) return '模型回复不是完整的结构化文本';
  if (!(error instanceof z.ZodError)) return '模型回复格式不完整';
  const issue = error.issues[0];
  const [key, scene, field, group, item] = issue.path;
  if (key === 'voices') return '声源表缺失或声音描述格式不正确';
  if (key === 'directorIntro') return '导演构思格式不正确或过长';
  if (key === 'openingOutline') return '开场大纲格式不正确或过长';
  if (key === 'lines') return '台词内容格式不正确或过长';
  if (key === 'segments') return '连录段声音描述格式不正确或过长';
  if (!issue.path.length && issue.code === 'unrecognized_keys') return '导演稿顶层有无法归入场次的额外字段';
  if (key !== 'scenes') return '导演稿顶层结构不符合要求';
  if (typeof scene !== 'number') {
    if (issue.code === 'too_small') return '场次列表为空';
    if (issue.code === 'too_big') return '场次数量超过 40 场';
    return '场次列表必须是数组';
  }
  const location = '第' + (scene + 1) + '场';
  if (field === 'beats' && typeof group === 'number') {
    const label =
      item === 0 ? '原句编号' : item === 1 ? '声源名' : item === 2 ? '演法' : item === 3 ? '接话或改编标注' : '表演组';
    return location + '第' + (group + 1) + '组的' + label + '格式不正确';
  }
  if (issue.code === 'unrecognized_keys') return location + '含有不支持的表演字段';
  const label =
    field === 'opening' ? '开场指导' : field === 'ending' ? '收尾指导' : field === 'sound' ? '声音指导' : '表演安排';
  return location + '的' + label + '缺失或格式不正确';
};

const spansFor = (initial: boolean) =>
  initial
    ? /“[^”]*”|「[^」]*」|『[^』]*』|[^“「『。！？!?]+[。！？!?]*|[。！？!?]+|[“「『]/gu
    : /“[^”]*”|「[^」]*」|『[^』]*』|[^“「『]+|[“「『]/gu;
// 仅用等长的弯引号辅助切句，原文和偏移仍取自输入，单个英寸符号不切句。
const spanText = (text: string) => text.replace(/"([^"\r\n]+)"/gu, '“$1”');
const paragraphs = (text: string) => [...text.matchAll(/[^\r\n]+/gu)].filter((m) => m[0].trim());
/** 开场取完整段落，余稿同时限制字数与预估表演句数，优先在自然段交界处分块。 */
export function performanceChunks(
  text: string,
  offset: number,
  limit = 5200,
  opening = true,
  maxRows = 125
): ManuscriptChunk[] {
  let start = 0;
  const paragraphsInText = paragraphs(text);
  const header = paragraphsInText[0];
  if (
    opening &&
    paragraphsInText.length > 1 &&
    header &&
    /^第[零一二三四五六七八九十百千万两\d]+[集章回节](?:\s+[^，。！？：]{1,60})?$/u.test(header[0].trim())
  ) {
    start = paragraphsInText[1].index;
  }
  const parts: ManuscriptChunk[] = [];
  const push = (end: number): void => {
    if (end <= start) return;
    const index = parts.length;
    parts.push({
      index,
      key: 'chunk-' + index,
      text: text.slice(start, end),
      startOffset: offset + start,
      endOffset: offset + end,
    });
    start = end;
  };
  const max = Math.max(200, limit);
  let rows = 0;
  for (const m of paragraphsInText) {
    if (m.index < start) continue;
    const count = spanText(m[0]).match(spansFor(opening && !parts.length))?.length ?? 1;
    const first = opening && !parts.length && text.length - start > 300;
    const cap = first ? Math.min(max, 270) : max;
    if (
      text.slice(start, m.index).trim() &&
      (m.index + m[0].length - start > cap ||
        rows + count > maxRows ||
        (first && text.slice(start, m.index).trim().length >= 225))
    ) {
      push(m.index);
      rows = 0;
    }
    // 保持署名与台词相连，单段稍长也不把后半截改成无署名台词。
    const canCutOpening = opening && !parts.length && text.length - start > 300 && !matchScriptLine(m[0]);
    while (m.index + m[0].length - start > (canCutOpening && !parts.length ? Math.min(270, max) : max)) {
      const size = canCutOpening && !parts.length ? Math.min(270, max) : max;
      const chunk = text.slice(start, start + size);
      const stop = [...chunk.matchAll(/[。！？!?][”」』]?/gu)].at(-1);
      const cut =
        stop && stop.index >= size / 2
          ? stop.index + stop[0].length
          : chunk.length - (/[\uD800-\uDBFF]$/u.test(chunk) ? 1 : 0);
      push(start + cut);
      rows = 0;
    }
    rows += count;
  }
  push(text.length);
  return parts;
}

/** 先对原文编号。偏移直接来自匹配位置，重复台词也有各自的出处。 */
function performanceRows(
  chunk: ManuscriptChunk,
  mode: WorkDefaultMode,
  stageNotes: PerformancePlan['stageNotes'],
  knownNames?: ReadonlySet<string>
): PerformancePlan['rows'] {
  const rows: PerformancePlan['rows'] = [];
  for (const p of paragraphs(chunk.text)) {
    const text = p[0].trim();
    const offset = chunk.startOffset + p.index + p[0].indexOf(text);
    if (mode === 'script') {
      if (isStageNote(text)) {
        stageNotes.push({ after: rows.length, text });
        continue;
      }
      const signed = matchScriptLine(text, knownNames);
      if (signed) {
        const body = signed[2].replace(/（[^）]+）|\([^)]+\)|【[^】]+】/gu, '').trim();
        if (body) rows.push({ text, body, speaker: signed[1], start: offset, end: offset + text.length });
        else stageNotes.push({ after: rows.length, text });
        continue;
      }
    }
    for (const span of spanText(text).matchAll(spansFor(chunk.index === 0))) {
      const raw = text.slice(span.index, span.index + span[0].length);
      const source = raw.trim();
      if (!source) continue;
      const start = offset + span.index + raw.indexOf(source);
      const body = source.replace(/^(?:“(.*)”|「(.*)」|『(.*)』|"(.*)")$/u, '$1$2$3$4').trim() || source;
      rows.push({ text: source, body, start, end: start + source.length });
    }
  }
  return rows;
}

/** 一场戏可以分几次录。在声源或预估时长超限时按原句和接话关系切分，不改场次或说话人。 */
function splitRecordingSegments(
  parsed: PrepareChunkOutput,
  policy: RecordingPolicy,
  voices: ReadonlyMap<string, string | null>
) {
  const byId = new Map(parsed.lines.map((line) => [line.id, line]));
  return parsed.segments.flatMap((segment, index) => {
    const lines = segment.lineIds.map((id) => byId.get(id)!);
    const { cuts, reason } = planBoundaries(
      lines.map((line, i) => ({
        id: line.id,
        position: i + 1,
        body: line.body,
        gapAfterMs: line.gapAfterMs,
        characterId: line.speakerName,
        triggers: line.trigger ? [{ ...line.trigger, ordinal: 1 }] : [],
      })),
      voices,
      policy
    );
    if (!reason) return [segment];
    if (!cuts.length) throw new PerformancePlanError('第' + (index + 1) + '场' + reason);
    const starts = [0, ...cuts.map((position) => position - 1)];
    return starts.map((start, i) => ({
      ...segment,
      id: i ? segment.id + '-' + (i + 1) : segment.id,
      lineIds: segment.lineIds.slice(start, starts[i + 1]),
      reason: reason + '，按停顿与接话拆分',
      carryIn: i ? '承接上段的情绪、节奏和环境底声，保持同一场景。' : segment.carryIn,
      sceneSound: i ? null : segment.sceneSound,
    }));
  });
}

export function createPerformancePlan(
  chunk: ManuscriptChunk,
  mode: WorkDefaultMode,
  policy: RecordingPolicy,
  knownNames?: ReadonlySet<string>,
  voices: ReadonlyMap<string, string | null> = new Map()
): PerformancePlan {
  const stageNotes: PerformancePlan['stageNotes'] = [];
  const rows = performanceRows(chunk, mode, stageNotes, knownNames);
  const lines: PerformancePlan['lines'] = rows.map(({ text, speaker }, i) =>
    speaker ? [i + 1, text.length, text, speaker] : [i + 1, text.length, text]
  );
  function parse(raw: unknown) {
    const direct = planSchema.safeParse(raw);
    const normalized = direct.success ? raw : normalizeScenes(raw);
    if (isRecord(normalized) && !Object.hasOwn(normalized, 'scenes'))
      throw new PerformancePlanError('导演稿没有提供场次列表');
    const plan = direct.success ? direct.data : planSchema.parse(normalized);
    let cursor = 0;
    let ignoredReplies = 0;
    const anchors: AnchoredLineRange[] = [];
    const output: unknown[] = [];
    const segments: unknown[] = [];
    const performance: NonNullable<PrepareChunkOutput['performance']> = { voices: plan.voices, scenes: [] };
    const scenes = plan.scenes.map((scene, i) => {
      const sceneId = 'S' + (i + 1);
      const speakers = new Map<number, string>();
      const groups: number[][] = [];
      const lineIds: string[] = [];
      for (const [index, entry] of scene.beats.entries()) {
        // 只消除本场相邻且表演信息完全相同的重复项，不能靠重排或顺延编号补齐缺句。
        const [ref, speaker, direction, options, ...extra] = entry;
        const refs = Array.isArray(ref) ? ref : [ref];
        if (index && refs[0] <= cursor && JSON.stringify(entry) === JSON.stringify(scene.beats[index - 1])) continue;
        const ids = refs.filter((n, j) => !j || n !== refs[j - 1]);
        const position = '第' + (i + 1) + '场原句' + ids[0];
        if (extra.length) throw new PerformancePlanError(position + '有多余的表演标注');
        if (!Object.hasOwn(plan.voices, speaker)) throw new PerformancePlanError(position + '的说话人未列入声源表');
        if (isWeakDirection(direction.replace(/[‘’]/gu, ''))) throw new PerformancePlanError(position + '缺少具体演法');
        groups.push(ids);
        // 接话是可选关系。连续发言、穿插旁白或跨场时，不能用最近一句替换错误引用。
        const refId = options?.replyTo;
        const target = refId != null && speakers.has(refId) && speakers.get(refId) !== speaker ? refId : null;
        if (refId != null && target === null) ignoredReplies++;
        if (options?.body && (mode !== 'adapt' || refs.length !== 1))
          throw new PerformancePlanError(position + '不可改写，只有改编模式下的单句可以替换正文');
        for (const n of ids) {
          const row = rows[cursor++];
          if (!row || n !== cursor) throw new PerformancePlanError('原句' + cursor + '处编号不连续，收到编号' + n);
          if (row.speaker && row.speaker !== speaker)
            throw new PerformancePlanError('原句' + n + '的说话人与剧本署名不符');
          if (
            speaker === '旁白' &&
            /^[“「『"]/u.test(row.text) &&
            /(?:导航|电子女声|电子男声|合成音|机械音)[^，。！？]{0,12}(?:报错|播报|提示|响起|重复)[：:]$/u.test(
              rows[n - 2]?.text ?? ''
            )
          )
            throw new PerformancePlanError('原句' + n + '的设备播报必须独立选声');
          const lineId = 'L' + n;
          const ambiguous = speaker === '待确认';
          lineIds.push(lineId);
          speakers.set(n, speaker);
          anchors.push({ relation: options?.body ? 'adapt' : 'quote', startOffset: row.start, endOffset: row.end });
          output.push({
            id: lineId,
            sceneId,
            speakerType: speaker === '旁白' ? 'narrator' : 'character',
            speakerName: speaker,
            ambiguous,
            unresolvedName: ambiguous ? speaker : null,
            body: options?.body ?? row.body,
            sourceQuote: row.text,
            sourceRelation: options?.body ? 'adapt' : 'quote',
            direction,
            trigger: target && ids[0] === n ? { kind: 'line', targetLineId: 'L' + target } : null,
          });
        }
      }
      performance.scenes.push({ ending: scene.ending, groups });
      segments.push({ id: sceneId, lineIds, reason: '按本场表演关系连录', sceneSound: scene.sound ?? null });
      return { id: sceneId, direction: scene.opening };
    });
    const parsed = prepareChunkOutputSchema.parse({
      scenes,
      segments,
      lines: output,
      directorIntro: plan.directorIntro ?? '',
      openingOutline: plan.openingOutline ?? null,
    });
    parsed.segments = splitRecordingSegments(parsed, policy, voices);
    parsed.performance = performance;
    return { parsed, anchors, complete: cursor === rows.length, ignoredReplies, normalizedLayout: !direct.success };
  }
  return { lines, parse, rows, stageNotes };
}

/** 仅传递已核验的内容，无需先录音，也不携带独立音效或素材。 */
export function performanceTail(parsed: PrepareChunkOutput, includeOpening = false): Record<string, unknown> {
  const scenes = parsed.scenes.map((scene, index) => {
    const score = parsed.performance?.scenes[index];
    return {
      opening: scene.direction,
      sound: parsed.segments.find((segment) => segment.id === scene.id)?.sceneSound ?? null,
      // 前情记录与本段输出使用不同字段，避免模型照抄无编号的旧表演组。
      performed: score?.groups.map((ids) => {
        const line = parsed.lines[ids[0] - 1];
        return { speaker: line.speakerName, direction: line.direction, text: ids.map((n) => parsed.lines[n - 1].body) };
      }),
      ending: score?.ending,
    };
  });
  return {
    voices: parsed.performance?.voices,
    ...scenes.at(-1),
    ...(includeOpening && scenes.length > 1 ? { earlier: scenes.slice(0, -1) } : {}),
  };
}

/** 流式只显示连续、可定位且已闭合的表演组。发布仍按完整结构校验。 */
export function performancePreview(
  rows: PerformancePlan['rows']
): (delta: string) => { speaker: string; excerpt: string; count: number } | undefined {
  let text = '',
    quoted = false,
    escaped = false,
    cursor = 0;
  const starts: number[] = [];
  let last: { speaker: string; excerpt: string; count: number } | undefined;
  return (delta: string) => {
    for (const c of delta) {
      text += c;
      if (quoted) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === '[') starts.push(text.length - 1);
      else if (c === ']') {
        const start = starts.pop();
        if (start === undefined || text.length - start > 6000) continue;
        try {
          const result = beat.safeParse(JSON.parse(text.slice(start)));
          if (!result.success) continue;
          const [ref, speaker, , options] = result.data;
          const ids = Array.isArray(ref) ? ref : [ref];
          if (
            ids.some(
              (n, i) => n !== cursor + i + 1 || !rows[n - 1] || (rows[n - 1].speaker && rows[n - 1].speaker !== speaker)
            )
          )
            continue;
          cursor += ids.length;
          last = {
            speaker,
            excerpt: [...(options?.body ?? rows[cursor - 1].body)].slice(0, 56).join(''),
            count: cursor,
          };
        } catch {
          /* 完整结果校验前不展示任何未解析的内容。 */
        }
      }
    }
    return last;
  };
}
