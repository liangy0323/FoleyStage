# FoleyStage（幕声）开发交接文档 · S7.3 收尾与后续推进

> **交接时间**：2026-12-24  
> **当前阶段**：S7.1、S7.2 已完成并获作者放行；**S7.3 核心业务代码与单元测试已落盘（约 85%），尚未运行校验、构建、测试与 Electron 冒烟验收**。  
> **交接目标**：在家中电脑（本地目录结构与办公电脑完全一致）无缝接续 S7.3 剩余验证、冒烟、视觉对齐与交付，严禁返工已完成的 S7.1/S7.2，严禁在 S7.3 验收前越级开发 S7.4。

---

## 一、工作目录与只读边界（两台电脑路径一致）

| 目录                               | 角色                 | 权限         | 说明                                       |
| ---------------------------------- | -------------------- | ------------ | ------------------------------------------ |
| `D:\github-project\FoleyStage`     | **正式客户端仓库**   | **唯一可写** | 所有正式代码、测试、文档与回执只写在此仓库 |
| `D:\github-project\foleystage-prd` | 产品需求与高保真原型 | **严格只读** | 严禁修改、格式化或提交此仓库内任何文件     |
| `D:\docs\FoleyStage`               | 历史完整客户端备份   | **严格只读** | 仅查阅历史踩坑文档，禁止搬回历史业务架构   |

> **回家同步提醒（给作者）**：当前办公电脑 `D:\github-project\FoleyStage` 工作区包含 S7.1、S7.2 和 S7.3 的全部**未提交修改**（基于 `HEAD = 0c7610c`），未做 `git commit / push`。回家前请先确认已通过补丁、临时私有分支或完整工作区同步到家里电脑，开工前先运行 `git status --short` 对照本文第六节文件清单。  
> 另外，本机之前截取的原型对比图保存在本机临时 Artifact 目录（不在 Git 仓库中），家里电脑可在步骤三直接临时启动只读原型复抓或对照。

---

## 二、接手前必须先完整阅读的核心文档（按优先级）

**家里电脑的 AI 助手在改动任何代码之前，必须先阅读以下本地文件（路径完全一致）：**

### 1. 产品与 AI 导演最高依据（核心必读）

1. **`D:\github-project\foleystage-prd\docs\prd.md`**  
   产品需求、业务规则与交互逻辑的最高依据。S7.3 重点复核单集导入、首集选角（可跳过）、续集沿用阵容、5 步准备流程、导演台原稿对照、问题去重与自动前进、空白故事档案补齐与不可覆写规则。
2. **`D:\github-project\foleystage-prd\docs\ai-director.md`**  
   AI 导演定位、剧本与表演关系、角色独立与旁白独立、说话人归属、具体演播指导、连录段（segments）与声音安排的核心规范。**严禁违背此文档去做提示词补丁或退回机械逐句模式。**

### 2. 开发计划、技术架构与数据库约束（必须核对）

3. **`D:\github-project\FoleyStage\docs\development-plan.md`**  
   正式阶段顺序、交付规则、S7.1 / S7.2 开发回执格式以及 S7.3–S7.9 验收口径。
4. **`D:\github-project\foleystage-prd\docs\technical-design.md`**  
   技术架构、数据流转、Agent 独立进程通信、可断点恢复的准备流水线（`ai_runs` / `ai_steps` / `episode_drafts`）及不可变快照发布机制。
5. **`D:\github-project\foleystage-prd\docs\acceptance.md`**  
   全量验收编号。S7.3 重点核对 **`C`、`D`、`D1`、`D2`、`D3`、`D5`、`L02`、`H01–H04`** 对应路径。
6. **`D:\github-project\FoleyStage\apps\main\database\schema.sql`** 与 **`D:\github-project\FoleyStage\apps\main\database\settings.sql`**  
   正式仓库当前真实表结构与 SQLite 触发器约束（对照参考 `D:\github-project\foleystage-prd\docs\schema.sql` 与 `database.md`）。
7. **`D:\github-project\foleystage-prd\docs\design.md`**  
   桌面端视觉主题、布局与组件规范。
8. **`D:\docs\FoleyStage\docs\core-principles.md`**  
   历史客户端踩坑原则（存在且只读），避免重复踩坑。

### 3. 高保真原型页面源码（视觉与交互 1:1 对齐依据，只读）

- 路由入口：`D:\github-project\foleystage-prd\src\router\modules\drama.ts`
- 新建与单集导入：`D:\github-project\foleystage-prd\src\views\work-create\`
- 作品空间：`D:\github-project\foleystage-prd\src\views\work-space\`
- 选角复核：`D:\github-project\foleystage-prd\src\components\business\role-review\`
- 导演台主体：`D:\github-project\foleystage-prd\src\views\episode-studio\`

---

## 三、开发红线与工程纪律（务必遵守）

1. **技术选型已锁定**：`Vercel AI SDK Core + 自维护业务编排 + node:sqlite`。禁止引入 Mastra、LangGraph、额外数据库或独立记忆系统；语音服务固定阿里云百炼千问体系。
2. **不做提示词补丁**：尊重大模型语义理解与推理能力，禁止用关键词判断、固定话术、硬编码业务分支替代语义理解。程序负责上下文、校验、事务、断点与可靠执行；模型负责理解、归属与演播创作。
3. **禁止假数据与开发者痕迹**：正式页面禁止 Mock 数据、演示按钮、`setTimeout` 假进度、失败回退示例，也禁止出现 `S7.4`、`版本 0`、「后续阶段开放」等内部开发术语。
4. **严禁未经授权的真实付费调用**：未经作者本轮明确授权，禁止使用真实密钥发起付费聊天模型、千问 TTS、音色设计、克隆或音效生成请求。一切单测、冒烟测试必须使用**隔离临时数据库/用户目录 + 本地 `127.0.0.1` HTTP SSE 替身**。
5. **保护现有改动与用户数据**：
   - 禁止 `git commit`、`git push`、`git reset`、`git restore`、`git clean`。
   - 禁止删除或重置作者正式数据库和已有资产。
   - 禁止替作者勾选 `docs/development-plan.md` 中的 `- [ ]` 复选框。
6. **PowerShell 5.1 语法**：Windows PowerShell 5.1 不支持 `&&` / `||`，命令串联请用 `;` 并检查 `$LASTEXITCODE`。
7. **已有无关历史告警（勿擅自修改无关文件）**：
   - `apps/main/src/core/builtin-library.ts` 第 34、37 行有 2 处历史提交 `e9ccc48` 遗留的 ESLint 错误。
   - `docs/speech-service.md` 有 1 处历史 Prettier 格式告警。  
     验收检查时请针对本次相关文件运行 ESLint / Prettier，不要去动这两个无关文件。

---

## 四、整体里程碑进度

| 阶段      | 内容                                                   | 当前状态                                     | 说明                                                                                                           |
| --------- | ------------------------------------------------------ | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| S1–S6.2   | 基础底座、设置、Agent、音色设计/克隆、素材库、千问音效 | 已完成                                       | 部分真实云端项待作者验收                                                                                       |
| S7.1      | 作品列表、空作品与首页                                 | **已完成 · 作者已放行**                      | 已按原型返工并过 `works.mjs`（3 启动）与双分辨率对照，回执已入 `development-plan.md`                           |
| S7.2      | 角色与音色绑定                                         | **已完成 · 作者已放行**                      | 113 项单测 + `characters.mjs`（2 启动）+ `works.mjs` 零回归 + 双分辨率对照通过，回执已入 `development-plan.md` |
| **S7.3**  | **单集原稿到可核对的剧本**                             | **代码与单测已写完（约 85%），待验证与冒烟** | **回家后立即从此项继续收尾，完成后停下来等作者验收**                                                           |
| S7.4–S7.9 | AI 导演讨论、试制/音效、整集配音、导出、整本导入与回归 | 未开始                                       | 严禁提前越级开发                                                                                               |

---

## 五、S7.3 已实现内容与架构要点（已落盘，尚未校验）

### 1. 数据库结论：零表结构修改

`apps/main/database/schema.sql` 无需修改即可完整支撑 S7.1–S7.3。但以下现有触发器约束极其关键，后续调试必须严格遵守：

- **剧本不可变（Append-Only）**：`scripts` 一旦写入 `published_at IS NOT NULL`，该版及其子表（`scenes`、`lines`、`line_sources`、`line_listeners`、`line_triggers`、`segments`、`sound_cues`）全部锁定不可 `UPDATE/DELETE`。导演台任何就地修改说话人、演播指导、批量指派都必须在事务内克隆并发布 `script_rev + 1`。
- **`script_publish` 触发器校验**：发布新 `script_rev` 前必须满足：
  1. `lines.position` 严格连续 `1..N`；
  2. 每句至少有 1 条 `line_sources` 记录（非 `added`/`inferred` 来源时，偏移量须落在对应 `sources` 范围内）；
  3. `segments` 连续无间隙覆盖 `1..N`；
  4. `sound_cues` 中 `decision = 'matched'` 当且仅当 `asset_id IS NOT NULL`；`bgm` / `ambience` / `loop` 必须有 `end_line IS NOT NULL`；任何 `wait_before_line` 必须指向后续某段 `segment` 的 `first_line`。
- **`ai_prepare_owner` 唯一活跃锁**：同一 `(work_id, episode_id)` 仅允许存在一条 `kind = 'prepare' AND state IN ('running', 'paused')` 的 `ai_runs`；将 `ai_runs` 切出 `'running'` 前必须先把所有 `'running'` 状态的 `ai_steps` 正常关闭。
- **`book_advance` 档案单调递增**：更新 `works.outline_md` 时必须同步推进 `book_rev = OLD.book_rev + 1`。S7.3 仅在 `book_rev === 0`（空白故事档案）时按首集开篇补齐为 `book_rev = 1`，**已有内容（`book_rev > 0`）绝不覆盖**。
- **`manuscript_count` 修复**：`apps/main/src/core/works.ts` 中 `getWorkDetail` 已修正为只统计 `import_scope = 'book'` 的原稿，避免单集原稿错误触发作品空间的「原稿目录」Tab。

### 2. S7.3 已落盘代码模块明细

#### (1) Shared & Preload 契约

- 新建 `packages/shared/src/types/modules/episodes.ts`：完整定义 `EpisodesAPI` 与全部请求/响应 DTO（`createSingle`、`get`、`extractCast`、`prepare`、`stopPrepare`、`onPrepareProgress`、`updateLine`、`batchAssignSpeaker`、`precheckGenerate`）。
- 修改 `packages/shared/src/constants/modules/ipc.ts`：新增 9 个 `EPISODES_*` 通道（总计 62 个通道）。
- 修改 `packages/shared/src/types/modules/electron.ts`：接入 `EpisodesChannel` 与 `IpcBridge.episodes`。
- 修改 `packages/shared/src/types/modules/works.ts`：`WorkEpisodeSummary` 补齐 `scriptRev`、`mixRev`、`status`、`charCount`、`excerpt`。
- 修改 `packages/shared/src/types/index.ts`、`packages/shared/tests/shared.test.ts`（通道总数更新为 `62`，前缀正则加入 `episodes`）。
- 修改 `packages/preload/src/index.ts`：暴露 `window.electronAPI.episodes`。

#### (2) 主进程 Agent 扩展、单集准备流水线与 IPC

- 修改 `apps/main/src/agent/protocol.ts`：`commandSchema` 的 `kind` 扩展支持 `'cast' | 'prepare'`，上下文上限扩展至 `128000`，单次流式/完结负载扩展至 `131072`。
- 修改 `apps/main/src/agent/execute.ts`：新增 `cast`（选角抽取）与 `prepare`（单集制作）系统指令，严格遵循 `ai-director.md` / `prd.md` / `technical-design.md`，零提示词补丁；保留原有 `voice_prompt`、`discussion` 不动；`prepare` 输出上限设为 `16384` tokens / `131072` 字符。
- 修改 `apps/main/src/core/works.ts`：导出 `RESERVED_NARRATOR_NAME`、`detectManagedImage`、`rootOf`、`ensureBuiltinVoiceRegisteredInTx`；丰富 `readWorkEpisodes` 返回字段；修正 `manuscript_count` 仅计 `import_scope = 'book'`。
- 新建 `apps/main/src/core/episode-prepare-helpers.ts`：纯 TS + Zod 辅助模块（本地日期键、稿件类型识别、标题建议、原稿分块 `splitManuscriptChunks`、JSON 提取、选角/分块输出 Schema、原稿偏移锚定 `anchorChunkLinesToManuscript`、整场缺失与质量门槛校验 `verifyChunkQualityAndCoverage`、连录段切分 `buildContiguousSegments`）。
- 新建 `apps/main/src/core/episodes.ts`：`createEpisodesService(db, settings, options)`：
  - `createSingle`：单事务创建「新作品 + 第 1 集」或「已有作品新增单集」，保存不可变 `manuscripts` / `sources`，支持带入首集确认后的角色编辑/音色绑定，并做 `operation_results` 幂等保护。
  - `get`：返回作品、单集、逐字原稿 `manuscriptBody`、当前已发布剧本全量结构（含 `sound_cues` 关联 `library_items`）及未完成 `pendingPrepareRun`。
  - `extractCast`：通过独立 `UtilityProcess` 跑 `kind: 'cast'`（仅采样开头最多 4,000 字），未配置模型时规范返回 `CONFIG`。
  - `prepare`：5 步可断点恢复流水线（`plan` → `attribute` → `voices` → `direction` → `sound`），依赖 `ai_runs` / `ai_steps` / `episode_drafts` 落盘检查点；若本集已有发布版 `script_rev` 直接回读且零 LLM 调用；若触发整场缺失、大面积空演播指导或大面积未归属说话人，停在 `paused` + `INCOMPLETE_COVERAGE` 绝不发布残缺剧本；成功后单事务发布 `script_rev`、仅在 `book_rev === 0` 时补齐空白故事档案、注册新确认说话人（`voice_id = NULL`，绝不自动配音或创建付费音色）、记录 `activity(kind='script')`、更新 `episodes.last_edited_at` 与 `works.updated_at`。
  - `updateLine` / `batchAssignSpeaker`：追加不可变 `script_rev + 1`，支持就地新建角色、维护 `manual_fields`，批量指派仅作用于本集当前未归属句，不污染全局别名。
  - `precheckGenerate`：服务端核对本集出场说话人、当前工作区有效音色绑定与具体演播指导；**未出场角色不阻塞**；**`voiceRequests` 恒为 `0`**。
- 新建 `apps/main/src/ipc/modules/episodes.ts`，并在 `apps/main/src/ipc/index.ts` 完成注册（同时在删作品钩子中接入 `episodes.stopByWork(workId)`）。

#### (3) 渲染端 UI、路由与状态管理

- 修改 `apps/renderer/src/assets/styles/modules/theme.scss`：补齐原型中导演台依赖的 4 个样式变量 `--color-drama`、`--bg-drama`、`--bg-ambient`、`--shadow-cover`。
- 修改 `apps/renderer/src/components/base/base-icon/icons.ts`：补齐 `CircleHelp`、`History`、`WandSparkles` 图标。
- 新建 `apps/renderer/src/types/modules/episodes.ts`，同步更新 `types/index.ts`、`types/modules/workbench.ts`、`types/modules/works.ts`。
- 新建 `apps/renderer/src/services/modules/episodes-service.ts`，同步更新 `services/index.ts`。
- 修改 `apps/renderer/src/stores/modules/workbench.ts`：新增 `createSingleEpisode` 与 `syncAfterEpisodeChange`，保持工作台「我的有声剧」计数、最近两部作品排序及最新编辑集快捷跳转同步。
- 修改 `apps/renderer/src/router/modules/drama.ts`：新增 `episode-create`（`/drama/:dramaId/episodes/create` -> `work-create/index.vue`），将 `episode` 路由正式指向 `episode-studio/index.vue`。
- 修改 `apps/renderer/src/components/business/role-card/{index.vue, index.scss}`：补齐选角复核勾选框与原文依据引用样式。
- 新建 `apps/renderer/src/components/business/role-review/{index.vue, index.scss}`：1:1 还原原型首集选角页，接通真实 `extractCast`、缺模型「去配置模型」引导、重试、增改角色/绑声（复用 S7.2 `VoiceDialogs`）及「跳过本步 / 开始制作」。
- 修改 `apps/renderer/src/views/work-create/{composables/use-work-create.ts, index.vue, index.scss}`：打通「先选角色与音色」「创建并制作第 1 集」及作品空间「新增单集」入口（首集可选先选角，续集沿用阵容直接制作）；保持整本「下一步 · 确认分集」与「联网搜索」禁用态留待 S7.8。
- 修改 `apps/renderer/src/views/work-space/{index.vue, index.scss}`：启用「新增单集 / 添加第一集」、新增剧集状态筛选下拉框、补齐剧集行（字数、摘要、状态、「开始制作 / 继续制作」）。
- 新建 `apps/renderer/src/views/episode-studio/`：
  - `index.vue` / `index.scss`
  - `episode-stage.vue`
  - `line-editors.vue` / `line-editors.scss`
  - `studio-progress.vue` / `studio-progress.scss`
  - `composables/use-episode-studio.ts`  
    1:1 还原原型导演台：无演示文案、真实 5 步准备进度与断点重试、逐字「原稿对照」、去重问题条（缺声按本集出场人物去重）、就地说话人/演播指导浮层、批量指派确认条、集成 S7.2 `VoiceDialogs` 与 `work-cast`、同行仍有缺项停留/全清自动前进、零 TTS 的 `precheckGenerate` 复检拦截。

#### (4) S7.3 单元测试（已写完，尚未执行）

- 新建 `apps/main/tests/unit/episodes.test.mjs`：3 个完整后端闭环测试（临时 SQLite + 同进程真实 `executeTask` + 本地 `127.0.0.1` SSE Mock）：
  1. 五句短稿创建 + 缺模型拦截 + 5 步准备 + 空白档案补齐（`book_rev 0 -> 1`）+ 续集不覆盖已有档案；
  2. 两块原稿注入整场缺失（`INCOMPLETE_COVERAGE`）与 `429` 中断暂停 + 检查点断点续跑成功；
  3. 就地改说话人、就地新建角色、批量指派、演播指导 `manual_fields`、未出场角色不阻塞、服务端 `precheckGenerate`（`voiceRequests === 0`）、关闭重开数据库持久化验证。
- 新建 `apps/renderer/tests/unit/episodes.test.ts`：覆盖 `workbench` store 单集/续集入库与最近创作路由切换，以及 `useEpisodeStudio` 的 `D2` / `D3` / `D5` 去重计数、部分解决停留、全清自动前进与复检拦截。

---

## 六、当前工作区 `git status --short` 快照（共 58 项变更/新增，含 S7.1 + S7.2 + S7.3）

用于回家核对文件同步是否完整（`HEAD` 为 `0c7610c`）：

- **已修改（25 个文件）**：
  - `apps/main/src/agent/execute.ts`
  - `apps/main/src/agent/protocol.ts`
  - `apps/main/src/agent/service.ts`
  - `apps/main/src/core/library.ts`
  - `apps/main/src/ipc/index.ts`
  - `apps/main/src/ipc/modules/agent.ts`
  - `apps/main/src/speech/files.ts`
  - `apps/main/src/types/index.ts`
  - `apps/renderer/src/assets/styles/modules/theme.scss`
  - `apps/renderer/src/components/base/base-icon/icons.ts`
  - `apps/renderer/src/router/index.ts`
  - `apps/renderer/src/services/index.ts`
  - `apps/renderer/src/stores/modules/workbench.ts`
  - `apps/renderer/src/types/index.ts`
  - `apps/renderer/src/types/modules/workbench.ts`
  - `apps/renderer/src/utils/index.ts`
  - `apps/renderer/src/utils/modules/builtin-avatars.ts`
  - `apps/renderer/src/views/voice-design/composables/use-voice-design-list.ts`
  - `docs/development-plan.md`
  - `packages/preload/src/index.ts`
  - `packages/shared/src/constants/modules/ipc.ts`
  - `packages/shared/src/types/index.ts`
  - `packages/shared/src/types/modules/electron.ts`
  - `packages/shared/src/types/modules/library.ts`
  - `packages/shared/tests/shared.test.ts`
- **新增未跟踪（32 项 + 本文档）**：
  - `apps/main/src/core/episode-prepare-helpers.ts`
  - `apps/main/src/core/episodes.ts`
  - `apps/main/src/core/works.ts`
  - `apps/main/src/ipc/modules/episodes.ts`
  - `apps/main/src/ipc/modules/works.ts`
  - `apps/main/src/types/modules/works.ts`
  - `apps/main/tests/smoke/characters.mjs`
  - `apps/main/tests/smoke/works.mjs`
  - `apps/main/tests/unit/episodes.test.mjs`
  - `apps/main/tests/unit/works.test.mjs`
  - `apps/renderer/src/assets/styles/modules/_drama.scss`
  - `apps/renderer/src/components/business/cover-picker/`
  - `apps/renderer/src/components/business/drama-actions/`
  - `apps/renderer/src/components/business/role-card/`
  - `apps/renderer/src/components/business/role-review/`
  - `apps/renderer/src/components/business/voice-picker-dialog/`
  - `apps/renderer/src/components/business/work-cast/`
  - `apps/renderer/src/router/modules/drama.ts`
  - `apps/renderer/src/services/modules/episodes-service.ts`
  - `apps/renderer/src/services/modules/works-service.ts`
  - `apps/renderer/src/types/modules/episodes.ts`
  - `apps/renderer/src/types/modules/works.ts`
  - `apps/renderer/src/utils/modules/manuscript.ts`
  - `apps/renderer/src/utils/modules/works.ts`
  - `apps/renderer/src/views/drama-hub/`
  - `apps/renderer/src/views/episode-studio/`
  - `apps/renderer/src/views/work-create/`
  - `apps/renderer/src/views/work-space/`
  - `apps/renderer/tests/unit/drama-works.test.ts`
  - `apps/renderer/tests/unit/episodes.test.ts`
  - `packages/shared/src/types/modules/episodes.ts`
  - `packages/shared/src/types/modules/works.ts`
  - `docs/handover-s7.3.md`（本文档）

---

## 七、回家后的 S7.3 执行清单（按顺序逐步完成）

### Step 1：修复已知笔误并跑通类型检查、Lint、构建与全部单元测试

1. **先修已知笔误**：`apps/renderer/tests/unit/episodes.test.ts` 第 3 行缺少 `ref` 导入（第 384 行使用了 `ref<EpisodeStudioDetail>(...)`），先将其改为 `import { defineComponent, h, nextTick, ref } from 'vue';`。
2. **核对旧测试兼容性**：确认 `apps/main/tests/unit/works.test.mjs` 是否受 `WorkEpisodeSummary` 新增字段影响；如有偏差先核对真实语义再修正。
3. **运行全套静态检查、四包构建与全量单测**（在 `D:\github-project\FoleyStage` 用 PowerShell 执行）：

```powershell
# 1. 类型检查
pnpm typecheck

# 2. 四包正式构建
pnpm --filter @foleystage/shared build; pnpm --filter @foleystage/preload build; pnpm --filter @foleystage/renderer build; pnpm --filter @foleystage/main build

# 3. 全量单元测试（shared + renderer + main）
pnpm test

# 4. 仅检查本次 S7.3 相关文件的 ESLint 与 Prettier（避开 builtin-library.ts 和 speech-service.md 两个历史文件）
pnpm exec eslint packages/shared/src/types/modules/episodes.ts packages/shared/src/types/modules/works.ts packages/shared/src/types/modules/electron.ts packages/shared/src/constants/modules/ipc.ts packages/preload/src/index.ts apps/main/src/agent/protocol.ts apps/main/src/agent/execute.ts apps/main/src/core/works.ts apps/main/src/core/episode-prepare-helpers.ts apps/main/src/core/episodes.ts apps/main/src/ipc/index.ts apps/main/src/ipc/modules/episodes.ts apps/renderer/src/types/modules/episodes.ts apps/renderer/src/services/modules/episodes-service.ts apps/renderer/src/stores/modules/workbench.ts apps/renderer/src/router/modules/drama.ts apps/renderer/src/components/business/role-card apps/renderer/src/components/business/role-review apps/renderer/src/views/work-create apps/renderer/src/views/work-space apps/renderer/src/views/episode-studio apps/renderer/tests/unit/episodes.test.ts
```

若出现任何 TS、ESLint、构建或测试报错，先全部修干净并重新跑通。

---

### Step 2：编写并执行 S7.3 Electron 真实页面隔离冒烟测试 `apps/main/tests/smoke/episodes.mjs`

参照已有 `apps/main/tests/smoke/works.mjs` 和 `apps/main/tests/smoke/characters.mjs` 的组织方式：

- 使用独立临时 `--user-data-dir`；
- 在脚本内起本地 `127.0.0.1` HTTP SSE OpenAI 兼容服务替身（彻底零外网、零付费调用）；
- 完整验证以下验收路径（对应 `acceptance.md` 的 **`C`、`D`、`D1`、`D2`、`D3`、`D5`、`L02`、`H01–H04`**）：

1. **未配置模型安全拦截**：从工作台点击「单集制作」粘贴标准 5 句短稿（《development-plan.md》第 157 行）→ 点「先选角色与音色」→ 验证提示未配置聊天模型且不丢原稿；通过「去配置模型」在设置页保存本地 mock 模型后返回继续。
2. **首集选角与 5 步准备（Launch 1）**：
   - 验证 `role-review` 真实展示 AI 提取角色、原文依据和独立旁白，支持勾选/编辑/绑声或跳过；
   - 点击「开始制作」进入导演台，捕获并校验真实 5 步准备进度（`plan` → `attribute` → `voices` → `direction` → `sound`）；
   - 完成后自动展现可核对剧本：核对旁白独立、四句对白归属、具体演播指导与声音安排均可见；
   - 打开「原稿对照」核对原稿逐字未改；
   - 返回作品空间核对空白故事档案已自动补齐（`book_rev = 1`），且没有错误展示「原稿目录」Tab。
3. **问题去重、就地修复、自动前进与零 TTS 复检拦截（`D` / `D2` / `D3` / `D5`）**：
   - 验证缺声人数仅按本集出场人物去重计数，未出场角色不计入且不阻塞；
   - 制造同句同时缺音色 + 缺演播指导的场景：先补齐音色，断言**仍停留在当前句**不跳走；补齐演播指导后，断言**自动前进**到下一处问题句；
   - 验证就地改说话人、就地新建角色、批量确认未知说话人（确认不污染全局别名）与演播指导编辑；
   - 存在未解决问题时点击「生成配音」，验证服务端 `precheckGenerate` 拦截、定位到首处问题句，且**语音请求数恒为 `0`**。
4. **整场缺失 / 中断注入与断点续跑**：
   - 注入整场缺失（`INCOMPLETE_COVERAGE`）或中途断连/429，验证状态停在 `paused`，**不发布残缺剧本、不制造整屏待确认、不重复建集**；
   - 修复替身响应后点击重试，验证从断点续跑并成功发布。
5. **续集沿用阵容、不覆盖档案与最近创作联动（`L02` / `H01–H04`）**：
   - 从作品空间点击「新增单集」创建第 2 集，验证沿用已有阵容、不覆写第 1 集已确认的故事档案（`book_rev` 保持不变）；
   - 验证首页「我的有声剧」作品总数仍为 `1`，最近创作卡片按钮为「继续制作」且指向第 2 集；
   - 单纯浏览第 1 集后返回首页，验证最近创作指向不变。
6. **退出重启持久化与零重复改编（Launch 2）**：
   - 完全退出 Electron 再重新启动，从首页「继续制作」或作品空间重开第 1 集 / 第 2 集，验证直接回读已发布 `script_rev`，**新增 LLM 改编调用次数为 `0`**，所有原稿、说话人、演播指导与声音安排完整存在。

---

### Step 3：1:1 高保真原型双分辨率截图对照（`1366×768` & `1920×1080`）

1. 临时启动只读原型 `D:\github-project\foleystage-prd`（如空闲端口 `5179`，用完务必关闭进程），并在 `episodes.mjs` 中同步截取正式端同状态页面：
   - `role-review`（1366×768）
   - `studio-progress`（1366×768）
   - `episode-studio`（1366×768 & 1920×1080）
   - `原稿对照`（1366×768）
   - 带剧集的 `work-space`（1366×768）
   - `episode-create` 新增单集页（1366×768）
2. 逐张用 `read_file` 肉眼对比原型图与正式端图，重点检查留白、字号字重、卡片边框/圆角、底栏按钮状态、问题条排版、原稿对照分栏与滚动条。发现任何视觉偏差继续修改并重截直到完全一致。

---

### Step 4：前置回归、更新回执并停下来等待作者验收

1. 复跑 S7.1 与 S7.2 正式页面冒烟回归，确保零回归：
   ```powershell
   node apps/main/tests/smoke/works.mjs
   node apps/main/tests/smoke/characters.mjs
   node apps/main/tests/smoke/episodes.mjs
   ```
2. 全部通过后，在 `D:\github-project\FoleyStage\docs\development-plan.md` 的 `### S7.3` 下补充完整「**开发回执（开发完成 · 等待用户验收）**」（参照 S7.1 / S7.2 格式，**绝对不要勾选 `- [ ] [S7.3 ...]`**）。
3. 向作者输出中文交付报告（含完成内容、改动文件、测试与冒烟结果、截图对照结论、未接入的 S7.4+ 项、以及从 `pnpm dev` 开始的作者手测步骤），**然后停下来等待作者验收，不要自动进入 S7.4**。

---

## 八、回家后直接复制给 AI 助手的开场提示词

回家打开 `D:\github-project\FoleyStage` 后，可以直接把下面整段发给 AI 助手：

```text
请先完整阅读以下交接与核心设计文档（本地路径与文档中完全一致，foleystage-prd 和 D:\docs\FoleyStage 严格只读，只允许修改 D:\github-project\FoleyStage）：

1. D:\github-project\FoleyStage\docs\handover-s7.3.md
2. D:\github-project\foleystage-prd\docs\prd.md
3. D:\github-project\foleystage-prd\docs\ai-director.md
4. D:\github-project\FoleyStage\docs\development-plan.md
5. D:\github-project\foleystage-prd\docs\technical-design.md
6. D:\github-project\foleystage-prd\docs\acceptance.md
7. D:\github-project\FoleyStage\apps\main\database\schema.sql
8. D:\docs\FoleyStage\docs\core-principles.md

先检查 git status 核对工作区改动是否与交接文档一致，严禁 git commit/push/reset/clean，严禁未经授权发起真实付费模型或语音调用。

核对完毕后，直接按 handover-s7.3.md 第七节（Step 1 → Step 4）继续完成 S7.3 的剩余收尾：
- 修复单测笔误并跑通 typecheck、ESLint、四包构建与全量 pnpm test；
- 编写并跑通隔离真实页面 Electron 冒烟测试 apps/main/tests/smoke/episodes.mjs（含本地 SSE 替身与重启复验）；
- 在 1366×768 与 1920×1080 下与只读原型完成逐场景视觉截图对照并修正偏差；
- 复跑 works.mjs 与 characters.mjs 确保零回归；
- 全部通过后更新 docs/development-plan.md 的 S7.3 开发回执（保持未勾选），汇报结果并停下来等我验收，不要进入 S7.4。
```
