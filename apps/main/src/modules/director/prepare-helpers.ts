import type { WorkDefaultMode } from '@foleystage/shared';
import {
  castOutputSchema,
  directorOutputSchema,
  directorSoundChangeSchema as directorSoundSchema,
  extractJsonObject as extractJsonPayload,
  isWeakDirection,
  prepareChunkOutputSchema,
} from '@/agent/prompts';
import type {
  AnchoredLineRange,
  ManuscriptChunk,
  NormalizedSegment,
  PrepareChunkOutput,
} from '@/types';

export {
  castOutputSchema,
  directorOutputSchema,
  directorSoundSchema,
  extractJsonPayload,
  isWeakDirection,
  prepareChunkOutputSchema,
};

const DEFAULT_MAX_CHUNK_CHARS = 1200;

// 只对无歧义的署名台词使用短协议。舞台说明、无署名对白交给常规导演流程。
const signedLine = /^([\p{L}\d·]{1,16})(?:[（(][^）)]{1,40}[）)])?\s*[：:]\s*(.+)$/u;
export function scriptIndex(
  text: string
): Map<string, { speakerName: string; body: string; sourceQuote: string }> | null {
  const records = new Map<string, { speakerName: string; body: string; sourceQuote: string }>();
  for (const raw of text.split(/\r?\n/)) {
    const sourceQuote = raw.trim();
    if (!sourceQuote) continue;
    const match = signedLine.exec(sourceQuote);
    if (
      !match ||
      /^(音效|配乐|背景音乐|环境音|场景|时间|地点|作者|角色|角色表|人物|标题|BGM|SFX|动作|说明)$/i.test(match[1]) ||
      /[（(【[]/.test(match[2]) ||
      match[2].length > 280
    )
      return null;
    records.set('L' + (records.size + 1), { speakerName: match[1], body: match[2], sourceQuote });
  }
  return records.size ? records : null;
}

export function expandIndexedLines(raw: unknown, index: ReturnType<typeof scriptIndex>): unknown {
  if (!index || !raw || typeof raw !== 'object' || !('lines' in raw) || !Array.isArray(raw.lines)) return raw;
  // 兼容旧的完整响应，仍须通过结构、锚点及覆盖率校验。
  if (raw.lines.every((l) => typeof l?.body === 'string' && l.speakerType)) return raw;
  const ids = [...index.keys()];
  if (raw.lines.length !== ids.length) throw new Error('缺少原句');
  const lines = raw.lines.map((line, i) => {
    const src = index.get(ids[i])!;
    if (line?.id !== ids[i] || typeof line.direction !== 'string' || !line.direction.trim())
      throw new Error('台词序号或演法不完整');
    return {
      ...line,
      ...src,
      sourceRelation: 'quote',
      speakerType: src.speakerName === '旁白' ? 'narrator' : 'character',
      characterId: null,
      publicName: src.speakerName,
      ambiguous: false,
      unresolvedName: null,
    };
  });
  return { ...raw, lines };
}

/**
 * 格式化本地日期键（YYYY-MM-DD），写入 activity.local_day 避免 UTC 跨日偏移。
 */
export const formatLocalDateKey = (date = new Date()): string => {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

/**
 * 识别原稿形态：script（明确剧本署名行较多）、prose（纯小说叙述）、mixed（混合）。
 */
export const detectManuscriptKind = (body: string): 'script' | 'prose' | 'mixed' => {
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return 'prose';
  const scriptLines = lines.filter((line) =>
    /^[\u4e00-\u9fa5A-Za-z0-9·]{1,12}(?:[（(][^）)]{1,40}[）)])?\s*[：:]\s*\S/.test(line)
  ).length;
  if (scriptLines >= 2 && scriptLines / lines.length >= 0.6) return 'script';
  if (scriptLines >= 2) return 'mixed';
  return 'prose';
};

/**
 * 从单集原稿首行提取默认集名（去章号或 Markdown 井号），无标题时返回兜底名称。
 */
export const suggestEpisodeTitleFromBody = (body: string, fallback: string): string => {
  const firstLine = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (firstLine) {
    const headingMatch = firstLine.match(
      /^(?:#+\s*)?第\s*[\d零〇一二三四五六七八九十百千万两]+\s*[章节回集卷]\s*[：:·\-—\s]*(.*)$/u
    );
    if (headingMatch) {
      const rest = headingMatch[1].trim();
      if (rest) return rest.slice(0, 80);
      return firstLine.replace(/^#+\s*/, '').slice(0, 80);
    }
    const mdMatch = firstLine.match(/^#+\s+(.+)$/);
    if (mdMatch?.[1]?.trim()) {
      return mdMatch[1].trim().slice(0, 80);
    }
  }
  return fallback.trim().slice(0, 80) || '未命名';
};

/**
 * 按段落/行边界将单集原稿切分为连续且不重叠的 UTF-16 区间，绝不截断代理对。
 */
export const splitManuscriptChunks = (
  body: string,
  maxChunkChars = DEFAULT_MAX_CHUNK_CHARS,
  script = false
): ManuscriptChunk[] => {
  const limit = Math.max(200, Math.floor(maxChunkChars));
  const indexed = script && !!scriptIndex(body);
  const budget = indexed ? Math.floor((16384 - 4096) / 440) : 42;
  const dense = indexed ? /\n(?=\s*\S)/gu : /[“「『]|[。！？!?]+[”」』]?|\n(?=\S)/gu;
  if (body.length <= limit && (body.match(dense)?.length ?? 0) < budget) {
    return [{ key: 'chunk-0', index: 0, startOffset: 0, endOffset: body.length, text: body }];
  }

  const chunks: ManuscriptChunk[] = [];
  let cursor = 0;

  while (cursor < body.length) {
    let end = Math.min(body.length, cursor + limit);
    let density = 0;
    for (const match of body.slice(cursor, end).matchAll(dense)) {
      if (++density >= budget) {
        end = cursor + match.index + (indexed ? 1 : 0);
        break;
      }
    }
    if (end < body.length) {
      const doubleBreak = body.lastIndexOf('\n\n', end - 2);
      const singleBreak = body.lastIndexOf('\n', end - 1);
      if (doubleBreak > cursor + Math.floor((end - cursor) * 0.6)) {
        end = doubleBreak + 2;
      } else if (singleBreak > cursor + Math.floor((end - cursor) * 0.6)) {
        end = singleBreak + 1;
      } else {
        const stop = [...body.slice(cursor, end).matchAll(/[。！？!?；][”」』]?/gu)].at(-1);
        if (stop && stop.index > (end - cursor) * 0.6) end = cursor + stop.index + stop[0].length;
        const prev = body.charCodeAt(end - 1);
        if (prev >= 0xd800 && prev <= 0xdbff && end < body.length) {
          end += 1;
        }
      }
    }
    const text = body.slice(cursor, end);
    if (text.trim().length > 0) {
      chunks.push({
        key: `chunk-${chunks.length}`,
        index: chunks.length,
        startOffset: cursor,
        endOffset: end,
        text,
      });
    } else if (chunks.length > 0) {
      const last = chunks[chunks.length - 1];
      last.endOffset = end;
      last.text = body.slice(last.startOffset, end);
    }
    cursor = end;
  }

  return chunks;
};

/**
 * 将模型产出的每句台词锚定到本分块原稿的精确 UTF-16 区间，同时保障所有偏移严格落在原稿范围内。
 */
export const anchorChunkLinesToManuscript = (
  chunk: ManuscriptChunk,
  lines: PrepareChunkOutput['lines']
): AnchoredLineRange[] => {
  const source = chunk.text;
  let cursor = 0;

  const findRange = (needle: string | null | undefined): { start: number; end: number } | null => {
    const clean = needle?.trim();
    if (!clean || clean.length < 2) return null;
    let idx = source.indexOf(clean, cursor);
    if (idx < 0) idx = source.indexOf(clean);
    if (idx >= 0) {
      cursor = Math.max(cursor, idx + Math.min(clean.length, 4));
      return { start: chunk.startOffset + idx, end: chunk.startOffset + idx + clean.length };
    }
    const head = clean.slice(0, Math.min(12, clean.length));
    if (head.length >= 4) {
      let headIdx = source.indexOf(head, cursor);
      if (headIdx < 0) headIdx = source.indexOf(head);
      if (headIdx >= 0) {
        const end = Math.min(source.length, headIdx + clean.length);
        if (end > headIdx) {
          cursor = Math.max(cursor, headIdx + 4);
          return { start: chunk.startOffset + headIdx, end: chunk.startOffset + end };
        }
      }
    }
    return null;
  };

  return lines.map((line) => {
    const matched = findRange(line.sourceQuote) ?? findRange(line.body);
    if (matched) {
      const relation = line.sourceRelation === 'added' ? 'adapt' : line.sourceRelation;
      return { relation, startOffset: matched.start, endOffset: matched.end };
    }
    return {
      relation: line.sourceRelation === 'inferred' ? 'inferred' : 'added',
      startOffset: null,
      endOffset: null,
    };
  });
};

const substantiveParagraphs = (text: string): string[] =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      if (/^#{1,6}\s+/.test(line)) return false;
      if (/^[-=*_—]{3,}$/.test(line)) return false;
      if (/^第[\d零〇一二三四五六七八九十百千万两\s]+[章节回集卷][^\r\n]{0,30}$/u.test(line)) return false;
      return line.length >= 2;
    });

/**
 * 严格校验分块覆盖完整性与演播质量：
 * 整场遗漏、大段跳漏、整屏空指导或大面积未归属均拦截为不完整（暂停可重试），绝不伪装成整屏待确认发布。
 */
export const verifyChunkQualityAndCoverage = (
  chunk: ManuscriptChunk,
  mode: WorkDefaultMode,
  parsed: PrepareChunkOutput,
  anchors: readonly AnchoredLineRange[]
): { ok: true } | { ok: false; reasonCode: 'INCOMPLETE_COVERAGE' | 'INVALID_OUTPUT'; message: string } => {
  const paragraphs = substantiveParagraphs(chunk.text);
  if (parsed.lines.length === 0 || parsed.scenes.length === 0) {
    return {
      ok: false,
      reasonCode: 'INCOMPLETE_COVERAGE',
      message: '模型未返回有效台词或场次，请重试本集准备。',
    };
  }

  const weakDirectionCount = parsed.lines.filter((line) => isWeakDirection(line.direction)).length;
  if (parsed.lines.length >= 3 && weakDirectionCount / parsed.lines.length > 0.5) {
    return {
      ok: false,
      reasonCode: 'INCOMPLETE_COVERAGE',
      message: '本段演播指导缺失过多，已暂停发布，请重试。',
    };
  }

  const characterLines = parsed.lines.filter((line) => line.speakerType !== 'narrator');
  const unresolvedCount = characterLines.filter((line) => line.ambiguous || !line.speakerName?.trim()).length;
  if (characterLines.length >= 4 && unresolvedCount / characterLines.length > 0.6) {
    return {
      ok: false,
      reasonCode: 'INCOMPLETE_COVERAGE',
      message: '本段说话人归属缺失过多，已暂停发布，请重试。',
    };
  }

  if (paragraphs.length >= 3) {
    const chunkTextLen = paragraphs.reduce((sum, p) => sum + p.length, 0);
    const outTextLen = parsed.lines.reduce((sum, l) => sum + l.body.trim().length, 0);
    const minLineRatio = mode === 'adapt' ? 0.35 : 0.65;
    const minCharRatio = mode === 'adapt' ? 0.35 : 0.6;

    if (parsed.lines.length < Math.max(2, Math.floor(paragraphs.length * minLineRatio))) {
      return {
        ok: false,
        reasonCode: 'INCOMPLETE_COVERAGE',
        message: '检测到本集存在明显遗漏的段落或场次，已保留原稿并暂停发布，请重试。',
      };
    }

    const exact =
      mode === 'script' &&
      paragraphs.length === parsed.lines.length &&
      paragraphs.every((p, i) => p === parsed.lines[i].sourceQuote && signedLine.exec(p)?.[2] === parsed.lines[i].body);
    if (!exact && chunkTextLen > 40 && outTextLen < Math.floor(chunkTextLen * minCharRatio)) {
      return {
        ok: false,
        reasonCode: 'INCOMPLETE_COVERAGE',
        message: '检测到本集准备内容过短，疑似遗漏整场正文，已暂停发布，请重试。',
      };
    }

    const anchoredEnds = anchors
      .map((anchor) => anchor.endOffset)
      .filter((offset): offset is number => typeof offset === 'number');
    if (anchoredEnds.length > 0 && chunk.text.trim().length > 40) {
      const maxCovered = Math.max(...anchoredEnds) - chunk.startOffset;
      const trimmedLen = chunk.text.trimEnd().length;
      if (trimmedLen - maxCovered > Math.max(30, Math.floor(trimmedLen * 0.45))) {
        return {
          ok: false,
          reasonCode: 'INCOMPLETE_COVERAGE',
          message: '检测到本集后半段存在未覆盖场景，未发布不完整剧本，请重试。',
        };
      }
    }
  }

  return { ok: true };
};

const estimateLineMs = (body: string, gapAfterMs: number | null): number =>
  Math.max(1200, Math.round(body.trim().length * 240) + (gapAfterMs ?? 0));

/**
 * 规整连录段，保证按句序 1..N 连续无遗漏覆盖，并严格满足 waitBeforeLine 必须位于段首的数据库触发器约束。
 */
export const buildContiguousSegments = (
  lines: ReadonlyArray<{ id: string; position: number; sceneId: string; body: string; gapAfterMs: number | null }>,
  proposed: ReadonlyArray<{
    id: string;
    lineIds: string[];
    reason: string;
    carryIn?: string | null;
    sceneSound?: string | null;
  }>,
  forcedBreakLineIds: ReadonlySet<string>
): NormalizedSegment[] => {
  if (lines.length === 0) return [];
  const posById = new Map(lines.map((line) => [line.id, line.position]));
  const breakBeforePos = new Set<number>([1]);

  for (const id of forcedBreakLineIds) {
    const pos = posById.get(id);
    if (pos && pos > 1) breakBeforePos.add(pos);
  }

  for (let i = 1; i < lines.length; i++) {
    if (lines[i].sceneId !== lines[i - 1].sceneId) {
      breakBeforePos.add(lines[i].position);
    }
  }

  const proposedMeta = new Map<number, { reason: string; carryIn: string | null; sceneSound: string | null }>();
  for (const seg of proposed) {
    const positions = seg.lineIds
      .map((id) => posById.get(id))
      .filter((p): p is number => typeof p === 'number')
      .sort((a, b) => a - b);
    if (!positions.length) continue;
    const startPos = positions[0];
    const endPos = positions[positions.length - 1];
    breakBeforePos.add(startPos);
    if (endPos < lines.length) breakBeforePos.add(endPos + 1);
    if (!proposedMeta.has(startPos)) {
      proposedMeta.set(startPos, {
        reason: seg.reason.trim() || '连续表演段落',
        carryIn: seg.carryIn?.trim() || null,
        sceneSound: seg.sceneSound?.trim() || null,
      });
    }
  }

  const starts = [...breakBeforePos].filter((p) => p >= 1 && p <= lines.length).sort((a, b) => a - b);
  const result: NormalizedSegment[] = [];

  for (let idx = 0; idx < starts.length; idx++) {
    const startPos = starts[idx];
    const endPos = idx + 1 < starts.length ? starts[idx + 1] - 1 : lines.length;
    if (endPos < startPos) continue;
    const slice = lines.slice(startPos - 1, endPos);
    const meta = proposedMeta.get(startPos);
    const estimatedMs = slice.reduce((sum, line) => sum + estimateLineMs(line.body, line.gapAfterMs), 0);
    result.push({
      id: `seg-${idx + 1}`,
      firstLineId: slice[0].id,
      lastLineId: slice[slice.length - 1].id,
      reason: meta?.reason ?? (slice.length === 1 ? '独立表演句' : '连续表演对戏'),
      carryIn: meta?.carryIn ?? null,
      sceneSound: meta?.sceneSound ?? null,
      lockedBefore: forcedBreakLineIds.has(slice[0].id),
      estimatedMs,
    });
  }

  return result;
};
