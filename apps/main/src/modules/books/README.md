# books 模块

## 模块职责

负责整本原稿导入与阅读目录管理、作品级故事档案（`book.md`）持久化同步、公开书目检索（只传书名与作者）以及故事档案 AI 编剧多轮讨论与采纳。

## 核心入口

- `plan.ts`：`getWorkManuscriptsList`、`importWorkBook`、`confirmWorkBookPlan`、`updateWorkReadingPlan`、`createWorkEpisodeFromPlan`、`applyWorkCast`。
- `story-service.ts`：`createStoryAndResearchService(db, deps)` — 联网查书 `researchBook` 与故事档案讨论 `storyHistory` / `storyDiscuss` / `storyStop` / `storyAccept`。
- `archive.ts`：`workBookMdPath`、`syncWorkBookMdCopy`、`ensureWorkBookMdCopy`、`removeWorkBookMdCopy`。
- `search.ts`：`lookupPublishedBook`、`matchPublishedBook`。

## 上下游依赖

- **上游调用方**：`modules/works/service.ts`、`modules/works/repository.ts`、`modules/episodes/mutations.ts`、`modules/director/prepare.ts`。
- **下游依赖**：`infrastructure/database`、`infrastructure/jobs`、`infrastructure/storage`、`infrastructure/audio`、`agent/runtime/protocol`、`modules/settings`、`modules/characters`、`modules/works/shared`、`modules/works/repository`、`modules/director/prepare-helpers`。

## 数据归属

- 核心表：`manuscripts`（`import_scope='book'`）、`reading_plan`、`story_notes`、`conversation`（`scope='story'`）、`works.outline_md` / `works.book_rev`、`operation_results`。
- 磁盘副本：`<workRoot>/projects/<workId>/book.md`（从数据库权威稿原子生成的可重建副本）。

## 关键业务规则

- `reading_plan` 必须按 `start_offset` 升序、互不重叠且严格落在原稿 UTF-16 长度范围内；已建集区间边界锁定不可移动或删除。
- 整本导入批量预建的剧集保持 `last_edited_at = NULL`，不提前点亮创作足迹或挤占「继续制作」。
- 公开书目检索仅发送书名与作者到固定书目服务，绝不发送用户原稿或允许模型指定任意 URL。
- AI 编剧讨论仅写入 `conversation(scope='story')`，未经用户点击采纳绝不改动 `works.outline_md` 或 `works.book_rev`。

## 异常与恢复机制

- 支持 `operationId` 幂等防连点，同一操作重复提交返回原结果，载荷冲突直接拒绝。
- `storyDiscuss` 与 `storyAccept` 采用 `baseBookRev` 乐观锁，防止讨论途中档案变更导致旧稿覆盖新稿。
- `ensureWorkBookMdCopy` 在读取作品详情时自动核对 `book.md` 副本，缺失或落后时按数据库权威稿无损重建。

## 测试入口

- 单元测试：`apps/main/tests/unit/books-and-story.test.mjs`
- Electron 冒烟测试：`apps/main/tests/smoke/export-and-books.mjs`
