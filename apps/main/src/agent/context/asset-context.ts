import type { DatabaseSync } from 'node:sqlite';
import type { AssetCandidateItem } from '@/types';

/**
 * 读取本地可用音效与配乐候选（仅返回未移除且具备有效音频资产的条目）。
 */
export const readAssetCandidatesContext = (db: DatabaseSync, limit = 80): AssetCandidateItem[] =>
  db
    .prepare(
      `SELECT id, kind, name, group_name, scene_hint, object_name, action_name, asset_id
       FROM library_items
       WHERE removed_at IS NULL AND asset_id IS NOT NULL
       ORDER BY added_at DESC, sort_order ASC LIMIT ?`
    )
    .all(limit)
    .map((row) => ({
      id: String(row.id),
      kind: String(row.kind) as 'sfx' | 'bgm',
      name: String(row.name),
      group: String(row.group_name),
      hint: String(row.scene_hint ?? row.action_name ?? ''),
      assetId: String(row.asset_id),
    }));

/**
 * 按当前原稿相关性分层压缩素材清单：
 * 命中原稿关键词的保留详情对象；其余压缩为 [id, kind, name] 紧凑三元组；超预算时进一步裁剪非命中项。
 */
export const compactAssetCandidates = (
  items: ReadonlyArray<AssetCandidateItem>,
  manuscriptText: string,
  options?: { maxFallbackItems?: number; hintChars?: number }
): unknown[] => {
  const hintChars = options?.hintChars ?? 48;
  const maxFallback = options?.maxFallbackItems ?? items.length;
  const matched: unknown[] = [];
  const fallback: unknown[] = [];
  for (const item of items) {
    if (item.name && manuscriptText.includes(item.name)) {
      matched.push({
        id: item.id,
        kind: item.kind,
        name: item.name,
        group: item.group,
        hint: item.hint.slice(0, hintChars),
      });
    } else if (fallback.length < maxFallback) {
      fallback.push([item.id, item.kind, item.name]);
    }
  }
  return [...matched, ...fallback];
};
