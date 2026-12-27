import { z } from 'zod';
import { logDiagnostic } from '@/infrastructure/logging';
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
const reference = z.union([id, z.array(id).min(1)]);
const beat = z.tuple([reference, voice, note]).rest(options.nullable());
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
class PerformancePlanError extends Error {
  constructor(
    message: string,
    readonly diagnostic: Record<string, string | number> = {}
  ) {
    super(message);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const shapeOf = (value: unknown) => ({
  valueType: Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value,
  ...(Array.isArray(value) ? { itemCount: value.length } : {}),
});

/** 仅短标题与本场序号可作为排版信息。同义字段必须一致，未知字段一律不丢弃。 */
const normalizeSceneLabels = (scene: Record<string, unknown>, sceneIndex: number): void => {
  let title: string | undefined;
  for (const [key, value] of Object.entries(scene)) {
    if (['opening', 'beats', 'ending', 'sound'].includes(key)) continue;
    let fieldKind = 'unknown';
    if (['id', 'sceneId', 'sceneNo'].includes(key)) {
      if (
        value === sceneIndex ||
        (typeof value === 'string' &&
          /^[sS]?0*[1-9]\d*$/u.test(value) &&
          Number(value.replace(/^[sS]/u, '')) === sceneIndex)
      ) {
        delete scene[key];
        continue;
      }
      fieldKind = 'sceneId';
    } else if (key === 'title' || key === 'sceneTitle') {
      if (
        typeof value === 'string' &&
        /^[\p{L}\p{N}][\p{L}\p{N} ·—-]{0,31}$/u.test(value.trim()) &&
        (title === undefined || title === value.trim())
      ) {
        title = value.trim();
        delete scene[key];
        continue;
      }
      fieldKind = 'title';
    } else if (['extraDialogue', 'dialogue', 'lines', 'body', 'script'].includes(key)) {
      fieldKind = 'dialogue';
    }
    const issue =
      fieldKind === 'sceneId'
        ? '的编号与场次顺序不一致'
        : fieldKind === 'title'
          ? '的标题冲突或含有非标题内容'
          : fieldKind === 'dialogue'
            ? '含有表演组以外的台词字段'
            : '含有不支持的表演字段';
    throw new PerformancePlanError('第' + sceneIndex + '场' + issue, {
      sceneIndex,
      fieldKind,
      ...shapeOf(value),
    });
  }
};

/** 只转换明确写全的另一种排版。别名冲突、未知字段、缺少声源或演法时不猜测。 */
const objectBeat = (entry: Record<string, unknown>): unknown => {
  const rest = { ...entry };
  const tuple: unknown[] = [];
  for (const names of [
    ['id', 'ids', 'lineId', 'lineIds', 'ref'],
    ['speaker', 'speakerName', 'voice'],
    ['direction', 'acting'],
  ]) {
    const keys = names.filter((name) => Object.hasOwn(rest, name));
    if (keys.length !== 1) return entry;
    tuple.push(rest[keys[0]]);
    delete rest[keys[0]];
  }
  const remaining = Object.keys(rest);
  if (remaining.length) tuple.push(remaining.length === 1 && Object.hasOwn(rest, 'options') ? rest.options : rest);
  return tuple;
};

/** 允许单组省略外层数组、整组多包一层、扁平连续三元组。最终仍逐组校验并核对原句。 */
const normalizeBeats = (raw: unknown, scene: number): unknown => {
  const value = isRecord(raw) ? [raw] : raw;
  if (!Array.isArray(value)) return value;
  const groups: unknown[] = [];
  for (let i = 0; i < value.length; i++) {
    const entry: unknown = value[i];
    if (isRecord(entry)) {
      groups.push(objectBeat(entry));
    } else if (
      Array.isArray(entry) &&
      entry.length &&
      entry.every((item) => Array.isArray(item) && beat.safeParse(item).success)
    ) {
      for (const group of entry) groups.push(group);
    } else if (
      typeof value[i + 1] === 'string' &&
      typeof value[i + 2] === 'string' &&
      reference.safeParse(entry).success
    ) {
      const group: unknown[] = value.slice(i, i + 3);
      i += 2;
      const next: unknown = value[i + 1];
      if (next === null || (isRecord(next) && options.safeParse(next).success)) {
        group.push(next);
        i++;
      }
      groups.push(group);
    } else {
      groups.push(entry);
    }
  }
  // 失败回执不落原始回复，只保留出错组的类型和项数，便于区分缺字段与容器错误。
  const invalid = groups.findIndex((group) => !Array.isArray(group) || group.length < 3);
  if (invalid >= 0) {
    const group = groups[invalid];
    const shape = Array.isArray(group)
      ? group.length + ' 项数组'
      : isRecord(group)
        ? '对象'
        : group === null
          ? '空值'
          : '单个值';
    throw new PerformancePlanError(
      '第' + scene + '场第' + (invalid + 1) + '组收到' + shape + '，需提供原句编号、声源名和具体演法',
      { sceneIndex: scene, groupIndex: invalid + 1, fieldKind: 'beats', ...shapeOf(group) }
    );
  }
  return groups;
};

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
    doc.scenes = doc.scenes.map((entry, i) => {
      if (!isRecord(entry)) return entry;
      const scene = { ...entry };
      if (Object.hasOwn(scene, 'beats')) scene.beats = normalizeBeats(scene.beats, i + 1);
      normalizeSceneLabels(scene, i + 1);
      return scene;
    });
  }
  return doc;
};

/** 结构诊断仅保留协议字段类别和数字位置。角色名等动态键以及所有文本值都不进入日志。 */
export const planErrorDiagnostic = (error: unknown, raw?: unknown): Record<string, string | number> => {
  if (error instanceof SyntaxError) {
    const position = /in JSON at position (\d{1,7})/u.exec(error.message);
    return {
      rule: error.message.startsWith('Duplicate field') ? 'duplicate' : 'syntax',
      ...(position ? { errorPosition: Number(position[1]) + 1 } : {}),
    };
  }
  if (error instanceof PerformancePlanError) {
    const index = /原句(\d+)/u.exec(error.message);
    return {
      rule: error.diagnostic.fieldKind ? 'structure' : 'content',
      ...(index ? { lineIndex: Number(index[1]) } : {}),
      ...error.diagnostic,
    };
  }
  if (!(error instanceof z.ZodError)) return { rule: 'invalid' };
  const issue = error.issues[0];
  const [key, scene, field, group, item] = issue.path;
  const known = ['scenes', 'opening', 'beats', 'ending', 'sound', 'voices', 'directorIntro', 'openingOutline'];
  const fieldKind = key === 'scenes' ? (field ?? key) : key;
  let value = raw;
  for (const part of issue.path) {
    if (Array.isArray(value) && typeof part === 'number') value = value[part];
    else if (isRecord(value) && typeof part === 'string' && Object.hasOwn(value, part)) value = value[part];
    else {
      value = undefined;
      break;
    }
  }
  return {
    rule: issue.code,
    fieldKind: typeof fieldKind === 'string' && known.includes(fieldKind) ? fieldKind : 'unknown',
    ...(key === 'scenes' && typeof scene === 'number' ? { sceneIndex: scene + 1 } : {}),
    ...(field === 'beats' && typeof group === 'number' ? { groupIndex: group + 1 } : {}),
    ...(field === 'beats' && typeof item === 'number' ? { itemIndex: item + 1 } : {}),
    ...shapeOf(value),
  };
};

/** 只暴露白名单字段，不回传 Zod 原始消息、动态键或 JSON 片段。 */
export const describePlanError = (error: unknown): string => {
  if (error instanceof PerformancePlanError) return error.message;
  if (error instanceof SyntaxError) {
    const location = /in JSON at position (\d{1,7})(?: \(line \d+ column \d+\))?$/u.exec(error.message);
    if (location && error.message.startsWith('Duplicate field'))
      return '模型回复在第' + (Number(location[1]) + 1) + '个字符附近存在重复字段';
    return location
      ? '模型回复在第' + (Number(location[1]) + 1) + '个字符附近有结构错误'
      : '模型回复不是完整的结构化文本';
  }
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
    const position = location + '第' + (group + 1) + '组';
    const label = item === 0 ? '原句编号' : item === 1 ? '声源名' : item === 2 ? '演法' : '接话或改编标注';
    return position + '的' + label + '格式不正确';
  }
  if (issue.code === 'unrecognized_keys') return location + '含有不支持的表演字段';
  const label =
    field === 'opening' ? '开场指导' : field === 'ending' ? '收尾指导' : field === 'sound' ? '声音指导' : '表演安排';
  return location + '的' + label + '缺失或格式不正确';
};

/** 检查所有场次的编号后才能区分漏句和错序。二者都不得顺延、补写或借用前情里的表演组。 */
function lineOrderError(
  plan: z.infer<typeof planSchema>,
  expectedLines: number,
  lineIndex: number,
  receivedLineIndex: number,
  sceneIndex: number,
  groupIndex: number,
  itemIndex: number
): PerformancePlanError {
  const seen = new Set(plan.scenes.flatMap((scene) => scene.beats.flatMap(([ref]) => ref)));
  const missing = Array.from({ length: expectedLines }, (_, i) => i + 1).filter((n) => !seen.has(n));
  let rule: string;
  let reason: string;
  if (receivedLineIndex > expectedLines) {
    rule = 'overflow';
    reason = '编号超出本段范围';
  } else if (receivedLineIndex < lineIndex) {
    rule = 'duplicate';
    reason = '重复引用原句' + receivedLineIndex;
  } else if (seen.has(lineIndex)) {
    rule = 'reordered';
    reason = '原句顺序有误';
  } else {
    rule = 'missing';
    let end = lineIndex;
    while (end < expectedLines && !seen.has(end + 1)) end++;
    reason = '漏排原句' + lineIndex + (end > lineIndex ? '至' + end : '');
  }
  return new PerformancePlanError(
    `第${sceneIndex}场第${groupIndex}组原句${lineIndex}处编号不连续，收到编号${receivedLineIndex}，${reason}（本段共${expectedLines}句）`,
    {
      rule,
      fieldKind: 'beats',
      sceneIndex,
      groupIndex,
      itemIndex,
      lineIndex,
      receivedLineIndex,
      missingLineCount: missing.length,
    }
  );
}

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
    const { cuts, reason, totalMs } = planBoundaries(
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
    const voiceCount = new Set(
      lines.flatMap(({ speakerName }) => (speakerName ? [voices.get(speakerName) || speakerName] : []))
    ).size;
    logDiagnostic('director', 'recording-boundary', {
      meta: {
        sceneIndex: index + 1,
        lineCount: lines.length,
        voiceCount,
        segments: cuts.length + 1,
        estimatedMs: totalMs,
        rule: !cuts.length ? 'line_limit' : voiceCount > policy.maxRefs ? 'voice_limit' : 'duration_limit',
      },
    });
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
        for (const [item, n] of ids.entries()) {
          const row = rows[cursor++];
          if (!row || n !== cursor) throw lineOrderError(plan, rows.length, cursor, n, i + 1, index + 1, item + 1);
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
