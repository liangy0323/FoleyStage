# assets 模块

## 模块职责

负责工作台全局素材库（音效与配乐）与工作室统计聚合：内置素材目录接入、本地音频导入与格式校验、素材移除、音频读取、个人音色列表代理以及工作台统计/作品列表/创作足迹聚合。

## 核心入口

- `library.ts`：`createLibrary(db, settings, client)` — 构造完整 `LibraryAPI` 实例。
- `management.ts`：`libraryManagement(db)` — `updateVoice`、`importAsset`、`removeAssets`。
- `studio-counts.ts`：`readStudioCounts(db)` — 工作台作品/音色/素材计数查询。
- 内置素材目录扫描和注册由 [infrastructure/storage](../../infrastructure/storage/index.ts) 提供。

## 上下游依赖

- **上游调用方**：`bootstrap/container.ts`、`ipc/modules/library.ts`。
- **下游依赖**：`infrastructure/database`、`infrastructure/audio`、`infrastructure/storage`、`modules/settings`、`modules/voices`、`modules/works/repository`。

## 数据归属

- 核心表：`library_items`、`assets`、`activity`（只读查询）。
- 资产目录：内置 `resources/assets/` 只读素材包与 `<workRoot>/library/` 用户导入音频。

## 关键业务规则

- 导入音频严格校验格式、体积与真实音频解码信息，写入受管目录并按 SHA-256 去重。
- 移除素材采用软删标记 `removed_at`，保留历史剧本/混音对底层 `assets` 的外键引用，不破坏已完成剧集回听与导出。
- 工作室全局音色与素材统计独立于作品数量，删除全部作品后全局音色与素材计数不得清零。

## 异常与恢复机制

- 导入期间工作目录发生切换时立即拦截并拒绝写入，防止跨目录错写。
- 内置素材目录缺失时 `packStatus()` 如实返回 `false`，不崩溃且不伪造可播音频。

## 测试入口

- 单元测试：`apps/main/tests/unit/database.test.mjs`、`apps/main/tests/unit/speech.test.mjs`、`apps/main/tests/unit/works.test.mjs`
- Electron 冒烟测试：`apps/main/tests/smoke/library-management.mjs`
