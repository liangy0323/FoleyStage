import type { DatabaseSync } from 'node:sqlite';
import type { BookContextRecord } from '@/types';

/**
 * 读取作品当前书目与故事档案（对应 book.md 当前稿）。
 * 尚无整本小说或大纲为空时诚实返回空串，不编造后续剧情。
 */
export const readBookContext = (db: DatabaseSync, workId: string): BookContextRecord | null => {
  const row = db
    .prepare(
      'SELECT id, title, author, synopsis, default_mode, outline_md, book_rev, book_evidence_json FROM works WHERE id = ?'
    )
    .get(workId);
  if (!row) return null;
  let provisional = false;
  try {
    if (Number(row.book_rev) === 1 && JSON.parse(String(row.book_evidence_json ?? '{}'))?.provisional === true) {
      provisional = true;
    }
  } catch {
    /* 保留默认值 false */
  }
  return {
    workId: String(row.id),
    title: String(row.title ?? ''),
    author: String(row.author ?? ''),
    synopsis: String(row.synopsis ?? ''),
    outlineMd: String(row.outline_md ?? ''),
    bookRev: Number(row.book_rev ?? 0),
    defaultMode: String(row.default_mode ?? 'adapt') as 'adapt' | 'faithful' | 'script',
    provisional,
  };
};
