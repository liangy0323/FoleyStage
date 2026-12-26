import { Agent, ProxyAgent, request } from 'undici';
import { z } from 'zod';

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

export function matchPublishedBook(
  data: unknown,
  title: string,
  author: string
): { url: string; excerpt: string } | null {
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

// 只向固定书目服务发送书名和作者。模型不提供 URL，也不接收用户原稿。
export async function lookupPublishedBook(
  title: string,
  author: string,
  proxyUrl: string | null
): Promise<{ url: string; excerpt: string } | null> {
  const dispatcher = proxyUrl ? new ProxyAgent(proxyUrl) : new Agent();
  const urls = [
    'https://search.zongheng.com/search/book?' +
      new URLSearchParams({ keyword: title.replace(/[《》]/g, ''), pageNo: '1' }),
    'https://www.googleapis.com/books/v1/volumes?' +
      new URLSearchParams({ q: 'intitle:"' + title + '" inauthor:"' + author + '"', maxResults: '5' }),
    'https://openlibrary.org/search.json?' +
      new URLSearchParams({ title, author, limit: '5', fields: 'key,title,author_name,first_sentence' }),
  ];
  try {
    const miss = new Error('BOOK_NOT_FOUND');
    return await Promise.any(
      urls.map(async (url) => {
        const { statusCode, body } = await request(url, {
          dispatcher,
          signal: AbortSignal.timeout(9000),
          headers: { 'user-agent': 'FoleyStage/1.0' },
        });
        if (statusCode !== 200) {
          await body.dump();
          throw new Error('BOOK_SEARCH_UNAVAILABLE');
        }
        const data = await body.json();
        if (url.startsWith('https://search.zongheng.com/') && (data as { code?: number })?.code !== 0)
          throw new Error('BOOK_SEARCH_UNAVAILABLE');
        const hit = matchPublishedBook(data, title, author);
        if (!hit) throw miss;
        return hit;
      })
    ).catch((error: unknown) => {
      if (error instanceof AggregateError && error.errors.includes(miss)) return null;
      throw new Error('BOOK_SEARCH_UNAVAILABLE');
    });
  } finally {
    await dispatcher.destroy();
  }
}
