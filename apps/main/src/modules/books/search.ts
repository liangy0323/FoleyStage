import { Agent, ProxyAgent, request } from 'undici';
import { z } from 'zod';
import type { PublishedBookMatch as Match } from '@/types';
import { logDiagnostic } from '@/infrastructure/logging';

const volume = z.object({
  id: z.string().regex(/^[\w-]+$/),
  volumeInfo: z.object({ title: z.string(), authors: z.array(z.string()), description: z.string() }),
});
const work = z.object({
  key: z.string().regex(/^\/works\/OL\d+W$/),
  title: z.string(),
  author_name: z.array(z.string()),
  first_sentence: z.array(z.string()),
});
const serial = z.object({
  bookId: z.int().positive(),
  name: z.string(),
  authorName: z.string(),
  description: z.string(),
});
const plain = (value: string): string => value.replace(/<[^>]*>/g, '').trim();
const normalize = (s: string): string =>
  s
    .normalize('NFKC')
    .replace(/[\s《》]/gu, '')
    .toLowerCase();

export function matchPublishedBook(data: unknown, title: string, author: string): Match | null {
  const catalog = z
    .object({ code: z.literal(0), data: z.object({ datas: z.object({ list: z.array(z.unknown()) }) }) })
    .safeParse(data);
  if (catalog.success) {
    for (const item of catalog.data.data.datas.list) {
      const book = serial.safeParse(item).data;
      if (
        !book ||
        normalize(plain(book.name)) !== normalize(title) ||
        normalize(plain(book.authorName)) !== normalize(author)
      )
        continue;
      const excerpt = plain(book.description).slice(0, 2400);
      if (excerpt) return { url: 'https://www.zongheng.com/detail/' + book.bookId, excerpt };
    }
    return null;
  }
  const parsed = z
    .object({ items: z.array(z.unknown()).optional(), docs: z.array(z.unknown()).optional() })
    .parse(data);
  for (const item of [...(parsed.items ?? []), ...(parsed.docs ?? [])]) {
    const g = volume.safeParse(item).data;
    const o = work.safeParse(item).data;
    if (!g && !o) continue;
    const name = g?.volumeInfo.title ?? o!.title;
    const authors = g?.volumeInfo.authors ?? o!.author_name;
    if (normalize(name) !== normalize(title) || !authors.some((a) => normalize(a) === normalize(author))) continue;
    const excerpt = (g?.volumeInfo.description ?? o!.first_sentence.join('\n'))
      .replace(/<[^>]*>/g, '')
      .trim()
      .slice(0, 2400);
    if (excerpt.length < 24) continue;
    return {
      url: g ? 'https://books.google.com/books?id=' + g.id : 'https://openlibrary.org' + o!.key,
      excerpt,
    };
  }
  return null;
}

const decode = (value: string) =>
  plain(value).replace(
    /&(?:amp|quot|lt|gt|nbsp|#39);/g,
    (entity) =>
      ({ '&amp;': '&', '&quot;': '"', '&lt;': '<', '&gt;': '>', '&nbsp;': ' ', '&#39;': "'" })[entity] ?? entity
  );

/** 只在同一条搜索结果内匹配书名、作者和简介。外链只用固定站点和数字书号。 */
export function matchShuqi(html: string, title: string, author: string): Match | null {
  if (!html.includes('搜索结果-书旗网')) throw new Error('BOOK_SEARCH_UNAVAILABLE');
  const primary = html.split('class="matchbook"')[1]?.split('class="searchlist-main"')[0];
  const list = html.split('class="searchlist-main"')[1]?.split('</ul>')[0].split('<li>') ?? [];
  if (!primary && !list.length && !/暂无搜索结果|没有搜到|未找到相关/.test(html))
    throw new Error('BOOK_SEARCH_UNAVAILABLE');
  for (const item of [primary, ...list]) {
    if (!item) continue;
    const name = /<a class="(?:bname|ellipsis)"[^>]*href="\/book\/(\d+)\.html"[^>]*>([\s\S]*?)<\/a>/.exec(item);
    const writer = /<(?:div|p) class="(?:bauthor|book-autor)">([\s\S]*?)<\/(?:div|p)>/.exec(item);
    if (
      !name ||
      !writer ||
      normalize(decode(name[2])) !== normalize(title) ||
      normalize(decode(writer[1]).replace(/^作者[：:]\s*/u, '')) !== normalize(author)
    )
      continue;
    const desc = /<p class="(?:bookDesc|book-newc)">([\s\S]*?)<\/p>/.exec(item)?.[1];
    const excerpt = decode(desc?.match(/class="show js-showDesc" data-text="([^"]+)"/)?.[1] ?? desc ?? '').slice(
      0,
      2400
    );
    if (excerpt.length >= 12 && !/^(?:暂无|没有)(?:简介|介绍)/.test(excerpt))
      return { url: 'https://t.shuqi.com/cover/' + name[1], excerpt };
  }
  return null;
}

/** 首个有效命中即可停止其他请求。无命中时必须区分空结果、部分不可用和全不可用。 */
export async function firstBookMatch(sources: Promise<Match | null>[]): Promise<Match | null> {
  const miss = new Error('BOOK_NOT_FOUND');
  try {
    return await Promise.any(
      sources.map(async (source) => {
        const hit = await source;
        if (!hit) throw miss;
        return hit;
      })
    );
  } catch (error) {
    if (error instanceof AggregateError) {
      const misses = error.errors.filter((e) => e === miss).length;
      if (misses === sources.length && misses > 0) return null;
      if (misses > 0) throw new Error('BOOK_SEARCH_PARTIAL', { cause: error });
    }
    throw new Error('BOOK_SEARCH_UNAVAILABLE', { cause: error });
  }
}

export async function lookupPublishedBook(
  title: string,
  author: string,
  proxyUrl: string | null
): Promise<Match | null> {
  const dispatcher = proxyUrl ? new ProxyAgent(proxyUrl) : new Agent();
  const keyword = title.replace(/[《》]/g, '').trim();
  const sources = {
    shuqi: 'https://www.shuqi.com/search?' + new URLSearchParams({ keyword }),
    zongheng: 'https://search.zongheng.com/search/book?' + new URLSearchParams({ keyword, pageNo: '1' }),
    google:
      'https://www.googleapis.com/books/v1/volumes?' +
      new URLSearchParams({ q: 'intitle:"' + keyword + '" inauthor:"' + author + '"', maxResults: '5' }),
    openlibrary:
      'https://openlibrary.org/search.json?' +
      new URLSearchParams({ title: keyword, author, limit: '5', fields: 'key,title,author_name,first_sentence' }),
  };
  const stop = new AbortController();
  try {
    return await firstBookMatch(
      Object.entries(sources).map(async ([source, url]) => {
        const start = Date.now();
        let state = 'failed';
        try {
          const { statusCode, body } = await request(url, {
            dispatcher,
            signal: AbortSignal.any([stop.signal, AbortSignal.timeout(9000)]),
            headers: { 'user-agent': 'FoleyStage/1.0' },
          });
          if (statusCode !== 200) {
            body.destroy();
            throw new Error('BOOK_SEARCH_UNAVAILABLE');
          }
          const chunks: Buffer[] = [];
          let bytes = 0;
          for await (const chunk of body) {
            bytes += chunk.length;
            if (bytes > 2 * 1024 * 1024) throw new Error('BOOK_SEARCH_UNAVAILABLE');
            chunks.push(chunk);
          }
          const text = Buffer.concat(chunks).toString('utf8');
          let hit: Match | null;
          if (source === 'shuqi') hit = matchShuqi(text, title, author);
          else {
            const data = JSON.parse(text);
            if (
              (source === 'zongheng' && (data?.code !== 0 || !Array.isArray(data?.data?.datas?.list))) ||
              (source === 'google' && !Array.isArray(data?.items) && data?.totalItems !== 0) ||
              (source === 'openlibrary' && !Array.isArray(data?.docs))
            )
              throw new Error('BOOK_SEARCH_UNAVAILABLE');
            hit = matchPublishedBook(data, title, author);
          }
          state = hit ? 'matched' : 'miss';
          return hit;
        } finally {
          logDiagnostic('books', 'lookup', {
            durationMs: Date.now() - start,
            meta: { source, state: stop.signal.aborted ? 'cancelled' : state },
          });
        }
      })
    );
  } finally {
    stop.abort();
    await dispatcher.destroy();
  }
}
