# episodes 模块

## 模块职责

负责单集聚合根管理与剧本版本（append-only）维护：单集原稿创建、导演台详情只读快照、台词归属与演播指导编辑、声音安排（音效/配乐）增删改、连录段拆合并、随段场景声调整、生成前权威复检，并对外组合 `director` 与 `production` 形成 `EpisodesMainService`。

## 核心入口

- `service.ts`：`createEpisodesService(db, settings, options)` — 单集主服务统一装配入口。
- `snapshot.ts`：`readScriptSnapshotByRev`、`readEpisodeDetailInternal`、`insertPublishedScriptInTx`。
- `mutations.ts`：`createSingleEpisode`、`updateEpisodeLine`、`batchAssignEpisodeSpeaker`、`saveEpisodeSoundCue`、`removeEpisodeSoundCue`、`toggleEpisodeSegmentBreak`、`updateEpisodeSegmentSound`、`skipEpisodePendingCues`。
- `precheck.ts`：`precheckEpisodeGenerate` — 零云端请求的生成前置校验。

## 上下游依赖

- **上游调用方**：`bootstrap/container.ts`、`ipc/modules/episodes.ts`。
- **下游依赖**：`infrastructure/database`、`infrastructure/audio`、`infrastructure/storage`、`modules/works`、`modules/characters`、`modules/books/archive`、`modules/director`、`modules/production`。

## 数据归属

- 核心表：`episodes`、`manuscripts`（`import_scope='episode'`）、`sources`、`scripts`、`scenes`、`lines`、`line_sources`、`line_listeners`、`line_triggers`、`segments`、`sound_cues`、`activity`。

## 关键业务规则

- 原稿（`manuscripts` + `sources`）永久不可变；所有导演台改动均通过 `insertPublishedScriptInTx` 追加新 `scripts.rev` 并触发 SQLite `script_publish` 完整一致性校验。
- `saveEpisodeSoundCue` 严格校验 BGM 区间不重叠，且当音效勾选「等音效结束再接」落于连录段中段时自动精准切开连录段，满足数据库触发器约束。
- 手动合并连录段前调用 `planBoundaries` 按作品引擎校验音色数（千问 3 种、火山 6 种）与 120 秒上限，超限自动拦截并说明原因。
- `precheckGenerate` 仅核查本集实际发声角色与有效音色，不因未出场角色报错，且恒为 0 次云端语音请求。

## 异常与恢复机制

- 所有写操作均携带 `baseScriptRev` 乐观锁，版本号落后时直接拒绝并保留原剧本，杜绝并发覆盖。
- 每次改动均返回 `previousScriptRev` 支持导演台单步撤销回退（追加新版本还原历史快照）。
- 单集服务由 `MainContainer` 统一持有并在 `before-quit` 释放，窗口关闭不再误杀后台在途任务。

## 测试入口

- 单元测试：`apps/main/tests/unit/episodes.test.mjs`、`apps/main/tests/unit/production-baseline.test.mjs`
- Electron 冒烟测试：`apps/main/tests/smoke/episodes.mjs`
