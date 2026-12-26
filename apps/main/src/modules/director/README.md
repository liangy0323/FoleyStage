# director 模块

## 模块职责

负责有声剧创作链路的全部 AI 编剧与导演编排：首集/整本开篇角色候选提取、单集 5 步可断点恢复剧本准备流水线、AI 导演对话与演法/声音提案核验、采纳与撤销。

## 核心入口

- `service.ts`：`createDirectorService(db, settings, deps)` — 统一管理角色提取、单集准备与导演讨论任务句柄。
- `cast-extract.ts`：`extractCastCandidates` — 最多采样前 3 集开头 4,000 字提取候选角色与旁白声线建议。
- `prepare.ts`：`runPrepareEpisode`、`stopPrepareRun` — 5 步（规划 → 归属 → 音色检查 → 演播指导 → 音效配乐）分块可断点恢复准备流程。
- `discuss.ts`：`createDirectorDiscussActions` — `directorDiscuss`、`directorStop`、`directorAccept`、`directorUndo`。
- `worker-call.ts`：`runWorkerJsonCall`、`reviewNoise`、`readRunUsage`、`reasonMessage`。
- `prepare-helpers.ts` / `prepare-preview.ts`：原稿分块、署名短协议、原稿锚定、覆盖率质检、连续分段规整与流式句预览。

## 上下游依赖

- **上游调用方**：`modules/episodes/service.ts`、`modules/books`（使用 `prepare-helpers` 文本工具）。
- **下游依赖**：`infrastructure/database`、`infrastructure/jobs`、`infrastructure/logging`、`agent/prompts`、`agent/context`、`agent/runtime/protocol`、`modules/settings`、`modules/works/shared`、`modules/books/archive`。
- 通过依赖注入接收 `readDetail` / `readSnapshot` / `publishScript`，与 `modules/episodes`、`modules/production` 零反向依赖。

## 数据归属

- 核心表：`ai_runs`、`ai_steps`、`episode_drafts`、`conversation`（`scope='director'`）。
- 仅在用户采纳或准备全部验收通过后，经注入的 `publishScript` 事务发布新剧本版本。

## 关键业务规则

- 准备阶段逐块执行覆盖率与演播指导质量检验（`verifyChunkQualityAndCoverage`），整场遗漏、大面积空指导或归属失效时暂停而不发布残缺剧本。
- 新任务由 `performance-plan.ts` 编号、校验角色与接话，保留场景表演组和收尾。短稿一轮，长稿先开场后余稿，超预算再拆。新稿的声音随场安排。
- 回放历史原句引用任务时，`compact-plan.ts` 按本块原稿绝对位置编号。完整照读可取回正文，改编、推断和合并必须带正文。先选角、选素材和保留前情，再尝试插入编号。超预算或原稿已有同形标记时本块沿用 full。无效引用暂停，恢复沿用首轮选择。
- 遇到模型输出预算不足（`BUDGET`）自动对当前分块二分细化并落盘新边界，不影响已验收前缀。
- 导演讨论提案由主进程二次权威核验：强制裁剪超出用户引用范围的台词/音效修改，拦截空泛无效指导，明确提示会覆盖手工修改的台词。
- 对话阶段仅写 `conversation(scope='director')`，未经用户明确采纳绝不改动 `scripts` 或 `works.updated_at`。

## 异常与恢复机制

- 每验收通过一个分块即在同一短事务内更新 `episode_drafts.pending_json` 与 `ai_steps(kind='checkpoint')`；停止、断网、超时或进程崩溃后，下次继续仅补跑未完成分块。
- 进程重启时由 `infrastructure/database` 将在途 `running` 标记为 `paused(PROCESS_EXIT)`，绝不静默自动重发。
- `directorAccept` 与 `directorDiscuss` 均校验 `baseScriptRev` 乐观锁，杜绝晚到回复覆盖最新剧本。

## 测试入口

- 单元测试：`apps/main/tests/unit/episodes.test.mjs`、`apps/main/tests/unit/agent.test.mjs`、`apps/main/tests/unit/r3-context-and-prompts.test.mjs`、`apps/main/tests/unit/r4-llm-replay.test.mjs`
- Electron 冒烟测试：`apps/main/tests/smoke/director.mjs`、`apps/main/tests/smoke/episodes.mjs`
