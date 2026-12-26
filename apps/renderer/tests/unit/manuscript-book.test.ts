import { sampleStorySource, splitStorySource } from '@/utils/modules/story-source';
import { describe, expect, it } from '@rstest/core';

import {
  collectBookRoleExcerpts,
  mapTextareaCursorToRawOffset,
  mergeBookPlanParts,
  readManuscript,
  splitBookPlanPart,
  toBookPlanParts,
} from '@/utils';

describe('S7.8 / S7.9 本地原稿分集、CRLF/代理对拆合无损还原与前 3 集 4000 字采样', () => {
  it('整本 TXT 保留正文前缀、卷名与番外，并按相同分隔线无损分集', () => {
    const titles = ['正文', '第一章：开场', '第二章：启程', '云海 第三章 重逢', '云海 第四章 归家', '云海 番外'];
    const body = titles.map((title) => '------------\r\n\r\n' + title + '\r\n一段原文🏔️\r\n').join('');
    const { parts } = readManuscript(body);
    expect(parts.map((part) => part.title)).toEqual(titles.slice(1));
    expect(parts.map((part) => body.slice(part.start, part.end)).join('')).toBe(body);
    expect(readManuscript('第一章\n原稿\n------\n换景\n------\n对白\n第二章\n结尾').parts).toHaveLength(2);
  });

  it('千万字长篇选段仅需一个请求，全文模式不截断原稿或代理对', () => {
    const novel = '序章' + '春雨🌧\r\n'.repeat(2150000) + '尾声';
    const sample = sampleStorySource(novel);
    expect(sample.length).toBeLessThan(16000);
    expect(sample).toContain('序章');
    expect(sample).toContain('尾声');
    expect(splitStorySource(sample)).toHaveLength(1);
    const raw = '甲'.repeat(29999) + '🌧' + '乙'.repeat(29997) + '\r\n末尾';
    const chunks = splitStorySource(raw);
    expect(chunks.join('')).toBe(raw);
    expect(chunks.every((s) => s.length <= 30000 && !/[\uD800-\uDBFF\r]$/.test(s))).toBe(true);
    expect(sampleStorySource('短篇')).toBe('短篇');
  });

  it('B05：无标题正文给 1 项；卷章混排时卷不单占集；CRLF 与 Emoji 代理对处拆合拼回与原文完全一致', () => {
    // 1. 无标题正文给 1 项
    const plain = '这是一个没有任何章节标题的纯文本故事。';
    const parsedPlain = readManuscript(plain);
    expect(parsedPlain.parts).toHaveLength(1);
    expect(parsedPlain.parts[0]).toEqual({ start: 0, end: plain.length, title: '未命名' });

    // 2. 卷章混排（有章时卷不单占集）+ Windows CRLF + Emoji 代理对
    const bookText = [
      '第一卷 风起云涌',
      '第一章 午夜钟声',
      '门外响了两下😀屋里的人忽然都不说话了。',
      '第二章 旧宅来客',
      '林夏推开木门，风灌了进来。',
    ].join('\r\n');

    const parsed = readManuscript(bookText);
    expect(parsed.parts).toHaveLength(2);
    expect(parsed.parts[0].title).toBe('第一章 午夜钟声');
    expect(parsed.parts[1].title).toBe('第二章 旧宅来客');
    expect(parsed.parts.map((p) => bookText.slice(p.start, p.end)).join('')).toBe(bookText);

    // 3. 在 Emoji 代理对高半位处请求拆分 -> 自动顺移到完整字符边界，不截断代理对，且合并后字节 100% 还原
    const parts = toBookPlanParts(parsed);
    const seg0 = bookText.slice(parts[0].startOffset, parts[0].endOffset);
    const emojiIdx = seg0.indexOf('😀');
    expect(emojiIdx).toBeGreaterThan(0);

    // 模拟浏览器把 CRLF 转 LF 后的光标刚好落在高代理位之后（即代理对中间）
    const lfBefore = seg0.slice(0, emojiIdx + 1).replace(/\r\n/g, '\n');
    const rawOffset = mapTextareaCursorToRawOffset(seg0, lfBefore.length);
    const afterSplit = splitBookPlanPart(bookText, parts, 0, parts[0].startOffset + rawOffset);
    expect(afterSplit).not.toBeNull();
    expect(afterSplit!).toHaveLength(3);
    // 左半段结尾包含完整 😀，没有孤立代理码元
    const leftText = bookText.slice(afterSplit![0].startOffset, afterSplit![0].endOffset);
    const rightText = bookText.slice(afterSplit![1].startOffset, afterSplit![1].endOffset);
    expect(leftText.endsWith('😀')).toBe(true);
    expect(rightText.startsWith('屋里的人')).toBe(true);
    expect(afterSplit!.map((p) => bookText.slice(p.startOffset, p.endOffset)).join('')).toBe(bookText);

    // 合并回 2 项 -> 再次 100% 还原原文
    const afterMerge = mergeBookPlanParts(afterSplit!, 0);
    expect(afterMerge).not.toBeNull();
    expect(afterMerge!).toHaveLength(2);
    expect(afterMerge!.map((p) => bookText.slice(p.startOffset, p.endOffset)).join('')).toBe(bookText);
  });

  it('B06：取消开头 2 项、选中后续 4 项时，角色采样严格只取所选前 3 集且每集最多 4,000 字', () => {
    const chunks = [1, 2, 3, 4, 5, 6].map((n) => `第${n}章 章节${n}\n` + `角${n}`.repeat(2500));
    const body = chunks.join('\n');
    const parts = toBookPlanParts(readManuscript(body));
    expect(parts).toHaveLength(6);

    // 取消开头 2 项，保留第 3、4、5、6 项
    parts[0].excluded = true;
    parts[1].excluded = true;

    const excerpts = collectBookRoleExcerpts(body, parts);
    expect(excerpts).toHaveLength(3);
    expect(excerpts[0].startsWith('第3章')).toBe(true);
    expect(excerpts[1].startsWith('第4章')).toBe(true);
    expect(excerpts[2].startsWith('第5章')).toBe(true);
    for (const item of excerpts) {
      expect(item.length).toBeLessThanOrEqual(4000);
    }
  });
});
