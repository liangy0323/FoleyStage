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
    'https://www.googleapis.com/books/v1/volumes?' +
      new URLSearchParams({ q: 'intitle:"' + title + '" inauthor:"' + author + '"', maxResults: '5' }),
    'https://openlibrary.org/search.json?' +
      new URLSearchParams({ title, author, limit: '5', fields: 'key,title,author_name,first_sentence' }),
  ];
  try {
    const results = await Promise.allSettled(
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
        return matchPublishedBook(await body.json(), title, author);
      })
    );
    for (const result of results) if (result.status === 'fulfilled' && result.value) return result.value;
    if (results.every((result) => result.status === 'rejected')) throw new Error('BOOK_SEARCH_UNAVAILABLE');
    return null;
  } finally {
    await dispatcher.destroy();
  }
}
