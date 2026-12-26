# characters 模块

## 模块职责

负责作品级角色表的完整 CRUD、角色别名维护、角色与音色的安全绑定/解绑、草稿阵容增量合并以及角色演播记忆读取。

## 核心入口

- `service.ts`：`listWorkCharacters`、`saveWorkCharacter`、`bindWorkCharacterVoice`、`deleteWorkCharacter`、`applyDraftCastInTx`、`assertBindableVoice`。
- `memory.ts`：`readActiveActingMemory(db, workId, characterId)` — 查询当前有效的角色演播记忆快照。

## 上下游依赖

- **上游调用方**：`modules/works`、`modules/books/plan.ts`、`modules/episodes/mutations.ts`。
- **下游依赖**：`infrastructure/database`、`infrastructure/audio`、`infrastructure/storage`、`modules/works/shared`。
- 禁止依赖 `modules/episodes`、`modules/director`、`modules/production`。

## 数据归属

- 核心表：`characters`、`character_aliases`、`character_voice_advice`、`acting_memory`。
- 资产目录：`<workRoot>/avatars/characters/` 下的自定义角色头像受管文件。

## 关键业务规则

- 每部作品的旁白角色（`id='narrator'`）独立维护性格、演播风格与音色绑定，共用默认头像（禁止上传自定义头像、禁止删除，其他角色与别名不得占用「旁白」保留名）。
- 角色允许暂不绑定音色（`voice_id = NULL`）；禁止未经用户确认自动创建付费音色或自动绑定音色。
- 选声按作品引擎校验，火山预置音色须命中 2.0 目录。`assertBindableVoice` 拒绝已停用的旧版内置音色、已云端删除/归档音色以及已撤销参考授权的音色。
- `applyDraftCastInTx` 按角色 ID / 姓名增量合并，保留作品既有角色与绑定关系，绝不新增第二位旁白。

## 异常与恢复机制

- 被已发布剧本或录音外键引用的角色删除时，捕获 `FOREIGN KEY` 约束并返回可读提示，保留原数据不变。
- 新头像落盘后若数据库事务失败，回滚并异步清理未被引用的孤立头像文件；更新/删除角色后回收不再被引用的旧头像。

## 测试入口

- 单元测试：`apps/main/tests/unit/works.test.mjs`、`apps/main/tests/unit/books-and-story.test.mjs`
- Electron 冒烟测试：`apps/main/tests/smoke/characters.mjs`
