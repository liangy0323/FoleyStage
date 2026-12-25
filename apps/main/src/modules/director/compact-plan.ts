import { z } from 'zod';
import type { WorkDefaultMode } from '@foleystage/shared';
import { isWeakDirection, prepareChunkOutputSchema } from '@/agent/prompts';
import type { AnchoredLineRange, ManuscriptChunk, PrepareChunkOutput } from '@/types';

const citation = z.looseObject({
  ref: z.string().optional(),
  through: z.string().optional(),
  sourceRelation: z.enum(['quote', 'adapt', 'inferred', 'added']).default('quote'),
  body: z.string().trim().min(1).optional(),
  sourceQuote: z.never().optional(),
});

/**
 * 编号取原稿的 UTF-16 位置。仅在本块查表，保留引号与分段供模型判断归属。
 */
export function createCompactPlan(
  chunk: ManuscriptChunk,
  mode: WorkDefaultMode
): {
  manuscript: string;
  previewBody: (raw: unknown) => string | undefined;
  parse: (raw: unknown) => { parsed: PrepareChunkOutput; anchors: AnchoredLineRange[]; complete: boolean };
} | null {
  const { text, startOffset } = chunk;
  if (mode === 'script' || /【S\d+】/u.test(text)) return null;
  const spans = new Map<string, { start: number; end: number }>();
  let manuscript = '';
  let cursor = 0;
  for (const match of text.matchAll(/[^“”「」『』\r\n。！？!?]+[。！？!?]*/gu)) {
    const value = match[0].trim();
    if (!value) continue;
    const start = match.index + match[0].indexOf(value);
    const id = 'S' + (startOffset + start);
    spans.set(id, { start, end: start + value.length });
    manuscript += text.slice(cursor, start) + '【' + id + '】';
    cursor = start;
  }
  if (!spans.size) return null;
  manuscript += text.slice(cursor);

  // 流式草稿和最终发布走同一套引用解析。禁止跨块猜号、模糊搜索或拿原文顶替改写正文。
  function resolve(raw: unknown) {
    const line = citation.parse(raw);
    const { ref, through, sourceRelation: relation, body } = line;
    if (mode === 'faithful' && relation !== 'quote') throw new Error('忠实演播不允许改写');
    if (body && /【S\d+】/u.test(body)) throw new Error('朗读正文混入编号');
    if (!ref && !through && body && (relation === 'added' || relation === 'inferred')) {
      return { line, anchor: { relation, startOffset: null, endOffset: null } };
    }
    const first = spans.get(ref ?? '');
    const last = through === undefined ? first : spans.get(through);
    if (!first || !last || last.start < first.start || relation === 'added') throw new Error('原句范围无效');
    if (!body && (through !== undefined || relation !== 'quote')) throw new Error('缺少实际朗读正文');
    let start = first.start;
    let end = last.end;
    const source = text.slice(start, end);
    if (relation === 'quote' && body) {
      const at = source.indexOf(body);
      if (
        at < 0 ||
        at !== source.lastIndexOf(body) ||
        start + at >= first.end ||
        start + at + body.length <= last.start
      )
        throw new Error('原样引用无法唯一定位');
      start += at;
      end = start + body.length;
    }
    return {
      line: { ...line, body: body ?? source, sourceQuote: text.slice(start, end) },
      anchor: { relation, startOffset: startOffset + start, endOffset: startOffset + end },
    };
  }

  function parse(raw: unknown) {
    const input = z.looseObject({ lines: z.array(z.unknown()).min(1).max(400) }).parse(raw);
    const resolved = input.lines.map(resolve);
    const parsed = prepareChunkOutputSchema.parse({ ...input, lines: resolved.map((r) => r.line) });
    const anchors: AnchoredLineRange[] = resolved.map((r) => r.anchor);
    const covered = new Uint8Array(text.length);
    let previousEnd = 0;
    const ids = new Set<string>();
    for (const [i, line] of parsed.lines.entries()) {
      if (line.speakerType === 'character' && !line.ambiguous && !line.speakerName) throw new Error('缺少角色归属');
      if (ids.has(line.id) || isWeakDirection(line.direction) || !parsed.scenes.some((s) => s.id === line.sceneId))
        throw new Error('台词编号、场次或演法无效');
      ids.add(line.id);
      const anchor = anchors[i];
      if (anchor.startOffset === null || anchor.endOffset === null || anchor.relation === 'inferred') continue;
      const start = anchor.startOffset - startOffset;
      const end = anchor.endOffset - startOffset;
      if (mode === 'faithful' && start < previousEnd) throw new Error('原句重复或乱序');
      if (anchor.relation === 'quote' && covered.subarray(start, end).some(Boolean)) throw new Error('原句重复引用');
      covered.fill(1, start, end);
      previousEnd = end;
    }
    const cues = new Set(parsed.soundCues.map((cue) => cue.id));
    for (const { trigger } of parsed.lines) {
      if (trigger?.kind === 'line' && !ids.has(trigger.targetLineId ?? '')) throw new Error('接话对象无效');
      if (trigger?.kind === 'cue' && !cues.has(trigger.targetCueId ?? '')) throw new Error('接话音效无效');
    }
    for (const cue of parsed.soundCues) {
      if ([cue.startLineId, cue.endLineId, cue.waitBeforeLineId].some((id) => id && !ids.has(id)))
        throw new Error('音效落点无效');
    }
    if (parsed.segments.some((segment) => segment.lineIds.some((id) => !ids.has(id)))) throw new Error('连录台词无效');
    for (const match of text.matchAll(/[\p{L}\p{N}\p{S}]/gu)) {
      if (!covered[match.index]) return { parsed, anchors, complete: false };
    }
    return { parsed, anchors, complete: true };
  }

  return {
    manuscript: manuscript.replace(/^[ \t]+$/gm, '').trim(),
    previewBody: (raw: unknown) => resolve(raw).line.body,
    parse,
  };
}
