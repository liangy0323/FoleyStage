# production 模块

## 模块职责

负责从已核对剧本到最终成品音频的完整制作与交付链路：连录段上限切分、参考干声权限校验、千问 Next 提示词编译、单段试制、整集批量配音与本地多轨离线混音、历史版本与下载回执恢复以及成片/分轨/LRC 导出。

## 核心入口

- `service.ts`：`createEpisodeProductionService(db, settings, deps)` — 统一后台制作流水线与试制、整集配音、混音、恢复门面。
- `run-manager.ts`：`createProductionRunManager`、`readProductionRunSnapshotFromDb`、`readLatestResumableProductionRun` — 统一承载单段试制、整集制作、局部返录与纯混音的预检、单次确认、音效生成与挂接、范围复核（`verifying_scope`）、人声合成、本地混音、主动停止、切页重连（单调 `seq`）与重启恢复。
- `effect-planner.ts`：`buildEffectSpeechInput`、`planScopedEffects` — 主进程统一待生成音效去重与回执预检。
- `vocal-planner.ts` 的 `planVocalScope` 统一试制、整集与返录的只读预检，检查作品引擎、角色引用和本地录音复用条件。正式任务统一使用 `planRunScope`。`planAuthorizedScope` 仅用于旧版千问接口。
- `prompt-compiler.ts` 读取场次与表演组，`scene-adapters.ts` 分别组织千问的首次发声顺序和火山的固定选角顺序、标记与表演文本。`audio-request.ts` 核对完整提示词和引用后构造请求。`ark.ts` 负责方舟提交与独立下载，`ark-recording.ts` 在下载前保存回执，`usage.ts` 记录用量折算。新场景试制录音在明确采用前不替换现有选段。
- `scope-hash.ts`：`computeVocalScopeHash`、`computeApprovedScopeHash` — 将授权音效引起的预期 `script_rev` 递增与外部角色换绑/台词修改/拆段变化严格解耦。
- `trial.ts`：`createTrialActions` — `planSegmentTrial`、`cancelTrialQuote`、`confirmSegmentTrial`、`readSegmentAudio`（兼容既有单段直调契约）。
- `episode-produce.ts`：`createProduceActions` — `planEpisodeProduce`、`cancelProduceQuote`、`confirmEpisodeProduce`、`readMixAudio`（兼容既有整集直调契约）。
- `recordings.ts`：`readSegmentRecordingsMap`、`readEpisodeMixesList`、`persistRecording`、`executeSendingRequest`。
- `prompt-compiler.ts` 的 `actingDirection`、`compileNextSegmentPrompt` 负责录制。只读的 `compareNarrationPrompts` 仅供报告使用，核对已存的正文与音色槽，不能替换已确认输入。
- `effect-queue.ts` 按确认顺序串行挂接。正式入口一次只生成一个独立音效。两路调度限隔离测试注入，停止后先等在途项落账，再复核剧本和人声范围。
- `references.ts`：`resolveAuthorizedVoiceRef`（严格区分试听权与上传参考权）。
- `mix-commit.ts` / `mixer.ts`：`buildMixPlan`、`renderMixPlanToAudio`、`renderAudio`、`renderAndCommitMix`、`decodeAudioToStereo48k`、`encodeStereo48kToWav`。
- `export.ts`：`exportEpisodeMix`、`readEpisodeExportsList`、`buildLrcFromMixPlan`、`formatLrcTimestamp`。
- `recovery.ts`：`recoverProductionItem` — 恢复历史混音版本、续传已返回回执或人工核账关闭未知请求。
- `segment-limits.ts` 提供 `planBoundaries`、`fitSegments`。导演准备和制作预检从 `utils/modules/recording-policies.ts` 读取对应引擎的容量、切点权重和请求版本。单家调整只更新该引擎的策略与测试，另一家冻结用例必须保持通过。

## 上下游依赖

- **上游调用方**：`modules/episodes/service.ts`、`modules/episodes/snapshot.ts`、`modules/episodes/mutations.ts`。
- **下游依赖**：`infrastructure/database`、`infrastructure/audio`、`infrastructure/storage`、`infrastructure/jobs`、`modules/settings`、`modules/voices/qwen`、`modules/works/shared`。
- 通过 `readDetail` 注入解耦，对 `modules/episodes`、`modules/director` 零反向依赖。

## 数据归属

- 核心表：`production_runs`、`production_run_effects`、`quotes`、`requests`、`request_refs`、`request_lines`、`recordings`、`marks`、`segment_picks`、`mixes`、`mix_items`、`exports`。
- 数据库级防重索引：`production_runs_active`（同集同时仅允许一条活跃制作任务）。
- 资产目录：`<workRoot>/projects/recordings/<episodeId>/`、`<workRoot>/projects/mixes/<episodeId>/` 以及用户指定的外部导出目录。

## 关键业务规则

- 单段试制、整集制作、局部返录与纯混音共享统一 `productionJobId` 流水线：单次用户确认覆盖授权音效与人声范围；授权音效挂接引起的 `script_rev` 预期递增自动通过 `verifying_scope`，而制作期间外部换绑角色、改词或拆段立即暂停在 `scope_changed` 且绝不发起人声计费。
- 单段最多 3 种参考音色、预估不超过 120 秒；编译提示词严格按稳定 `characterId` 映射至 `@voice1..3`，禁止将内部 ID、文件路径或独立音效塞入朗读文本。
- 严格遵循「规划报价 → 用户双项确认（计费 + 参考上传）→ 发送 `sending`」机制，所有在途/兼容判断均受 SQLite 触发器与视图（`compatible_takes`、`guard_send`、`requests_billing`）保护。
- 报价期限约束本次确认。已确认的任务按原清单逐笔校验并执行，跨期不重签。人声请求的响应总期限为 600 秒，响应体空闲上限 95 秒，另给下载 120 秒。超时待核账，禁止自动重发。
- 已有兼容且音色一致的段落录音自动复用；全部复用时走 `remix_only` 纯本地多轨重混，新增云端语音请求恒为 0。
- 导出仅允许当前最新剧本对应的完整成片；支持 WAV / MP3 320 / FLAC / 三轨分轨包 + 可选 LRC 字幕 + 统一响度增益，遵守同名自动顺延不覆盖原则。

## 异常与恢复机制

- 渲染页面离开仅退订事件监听，绝不中止主进程中已确认执行的后台制作任务；重新进入页面通过 `getActiveProductionJob` 与单调 `seq` 无缝重连。
- 用户主动点击「停止后续制作」仅阻止后续尚未提交的计费请求，已提交请求继续等待回执落盘并保留全部已完成音效与录音供下次复用。
- 应用异常退出重启时，`initializeDatabase` 自动将活跃 `production_runs` 置为 `paused (PROCESS_EXIT)`、在途 `sending` 请求记为 `unknown`，绝不自动重发计费请求。
- 云端已成功返回音频 URL 但本地下载中断时保留加密下载地址与 `received` 状态，`resumeProductionJob` 与 `recover({ action: 'download' })` 仅重试下载而不重新合成。
- 历史混音版本通过 `recover({ action: 'restore' })` 原子恢复对应剧本、混音与 `segment_picks`，绝不触发新合成。

## 测试入口

- 单元测试：`apps/main/tests/unit/production-r2.test.mjs`、`apps/main/tests/unit/production-baseline.test.mjs`、`apps/main/tests/unit/r4-regression-suite.test.mjs`、`apps/main/tests/unit/episodes.test.mjs`、`apps/renderer/tests/unit/studio-production.test.ts`
- 离线性能基准：`apps/main/tests/benchmark/pipeline-benchmark.mjs`
- Electron 冒烟测试：`apps/main/tests/smoke/trial-and-sound.mjs`、`apps/main/tests/smoke/produce.mjs`、`apps/main/tests/smoke/export-and-books.mjs`
