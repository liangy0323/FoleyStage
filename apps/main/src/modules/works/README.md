# works 模块

## 模块职责

负责作品聚合根的生命周期管理与基础读取：作品列表汇总、只读详情查询、空作品创建、基本信息与封面编辑、永久级联删除，以及对外组合角色与整本原稿能力形成完整的 `WorksAPI`。

## 核心入口

- `engine.ts` 负责 `works:configure-engine`。改选时核对原引擎和角色绑定，在同一事务中取消未发任务并解绑。锁定后复制只保留原稿、角色、档案与导演稿，不带入音色绑定、录音、账单和授权。

- `service.ts`：`createWorksService(db, options)` — 主进程统一装配的作品业务入口。
- `repository.ts`：`listWorks(db)`、`getWorkDetail(db, id)` — 作品摘要与完整详情只读查询。
- `shared.ts`：`WorkError`、`detectManagedImage`、`rootOf`、`collectUnreferencedAssetsInTx`、`unlinkReclaimableFiles` — 作品域通用校验与资产回收原语。

## 上下游依赖

- **上游调用方**：`bootstrap/container.ts`、`ipc/modules/works.ts`、`modules/assets`（工作台列表聚合）、`modules/episodes`（单集详情拼装）。
- **下游依赖**：`infrastructure/database`、`infrastructure/audio`、`infrastructure/storage`、`modules/characters`、`modules/books`。
- 禁止依赖 `modules/episodes`、`modules/director`、`modules/production`。

## 数据归属

- 核心表：`works`、`operation_results`（`kind='create_work'`）、`story_notes`（初始故事档案）。
- 资产目录：`<workRoot>/covers/` 下的作品封面受管文件（通过 `assets` 表去重管理）。

## 关键业务规则

- 新建作品必须通过数据库事务原子落盘，并由触发器 `works_add_narrator` 保证同事务自动创建唯一专属旁白角色（`id='narrator'`）。
- `getWorkDetail` 严格只读，禁止更新 `works.updated_at`，避免单纯浏览改变首页「最近创作」排序。
- 同名作品相互独立，增删改严格按 `works.id` 操作。
- 永久删除作品采用真实级联删除；事务内仅回收不再被全局音色、素材库或其他作品引用的孤立受管文件，绝不误删共享资产。

## 异常与恢复机制

- 参数与业务违规抛出 `WorkError`，由 IPC 层透传清晰中文文案；数据库或文件系统异常不暴露内部路径与 SQL。
- 若封面先落盘但数据库事务回滚，自动清理新增的孤立封面资产记录与文件。
- 删除作品前通过 `cancelWorkRuns(workId)` 中止在途 AI/制作任务，避免迟到回调污染数据；并同步清理可重建的 `projects/<workId>/book.md`。

## 测试入口

- 单元测试：`apps/main/tests/unit/works.test.mjs`
- Electron 冒烟测试：`apps/main/tests/smoke/works.mjs`
