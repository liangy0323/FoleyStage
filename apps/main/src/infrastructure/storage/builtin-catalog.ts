import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { BuiltinCatalogEntry } from '@/types';

// 开发包与作者工作目录分开。发行时只读取随应用提供的素材包。
export const builtinRoot: string =
  process.resourcesPath && !process.defaultApp
    ? path.join(process.resourcesPath, 'assets')
    : path.resolve(__dirname, '../../../../../resources/assets');

const file = z.object({
  id: z.string().regex(/^(sfx|bgm)-[a-z0-9-]+$/),
  name: z.string().min(1),
  keywords: z.array(z.string()),
  loop: z.boolean(),
  durationSec: z.number().positive(),
  relPath: z.string(),
  fileName: z.string(),
  format: z.string(),
  bytes: z
    .int()
    .positive()
    .max(32 * 1024 * 1024),
  sizeLabel: z.string(),
  wave: z.array(z.number().min(0).max(100)),
});
const manifest = z.object({
  version: z.literal(2),
  sfx: z.array(file.extend({ category: z.string(), object: z.string(), action: z.string() })),
  bgm: z.array(file.extend({ mood: z.string(), sceneHint: z.string() })),
});

/** 只从清单中的固定 ID 定位音频。展示文件名不参与路径拼接。 */
export const readBuiltinCatalog = (): Map<string, BuiltinCatalogEntry> => {
  const source = path.join(builtinRoot, 'manifest.json');
  const catalog = new Map<string, BuiltinCatalogEntry>();
  if (!existsSync(source)) return catalog;
  const data = manifest.parse(JSON.parse(readFileSync(source, 'utf8')));
  for (const item of [...data.sfx, ...data.bgm]) {
    const kind = 'category' in item ? 'sfx' : 'bgm';
    if (!item.id.startsWith(kind + '-') || item.relPath !== kind + '/' + item.id + '.ogg' || catalog.has(item.id))
      throw new Error('内置素材编号或相对路径无效。');
    const info = statSync(path.join(builtinRoot, item.relPath), { throwIfNoEntry: false });
    if (info?.isFile() && info.size === item.bytes) catalog.set(item.id, item);
  }
  return catalog;
};

/** 在启动事务内补齐真实资产。只更新内置记录，保留用户移除标记和已有的内容摘要。 */
export const registerBuiltins = (db: DatabaseSync, catalog: Map<string, BuiltinCatalogEntry>): void => {
  const lookup = db.prepare('SELECT id FROM assets WHERE relative_path=?');
  const add = db.prepare("INSERT INTO assets(id,kind,relative_path,sha256) VALUES(?,'audio',?,?)");
  const put = db.prepare(`
    INSERT INTO library_items(id,kind,source,name,group_name,keywords,scene_hint,object_name,action_name,
                              loop,duration_ms,file_name,format,size_label,sort_order,asset_id)
    VALUES(?,?,'builtin',?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name,group_name=excluded.group_name,
      keywords=excluded.keywords,scene_hint=excluded.scene_hint,object_name=excluded.object_name,
      action_name=excluded.action_name,loop=excluded.loop,duration_ms=excluded.duration_ms,
      file_name=excluded.file_name,format=excluded.format,size_label=excluded.size_label,
      sort_order=excluded.sort_order,asset_id=excluded.asset_id
    WHERE library_items.source='builtin' AND library_items.kind=excluded.kind
      AND library_items.asset_id IS NULL`);
  let order = 0;
  for (const item of catalog.values()) {
    const relative = 'builtin/' + item.relPath;
    const assetId = 'builtin:' + item.id;
    if (!lookup.get(relative)) {
      const bytes = readFileSync(path.join(builtinRoot, item.relPath));
      add.run(assetId, relative, createHash('sha256').update(bytes).digest('hex'));
    }
    const sfx = 'category' in item;
    put.run(
      item.id,
      sfx ? 'sfx' : 'bgm',
      item.name,
      sfx ? item.category : item.mood,
      JSON.stringify(item.keywords),
      sfx ? null : item.sceneHint,
      sfx ? item.object : null,
      sfx ? item.action : null,
      Number(item.loop),
      Math.round(item.durationSec * 1000),
      item.fileName,
      item.format,
      item.sizeLabel,
      order++,
      assetId
    );
  }
};
