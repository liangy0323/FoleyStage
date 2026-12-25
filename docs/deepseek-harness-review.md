# FoleyStage 架构改造建议 · DeepSeek Harness 源码评审

**状态**　**R1–R4 已全部落地并完成全量离线/隔离验证**（2026-12-25），**R5 原创有声剧分支暂不开发**（已预留模块与数据边界）。本文原以正式桌面仓库 FoleyStage `76e3763` 和 [DeepSeek Harness 源码快照](https://github.com/deepseek-ai/deepseek-harness/tree/e018ed8b99eca2bef24dcd5299146e4e9ab002c4) 为依据形成评审建议，实际落地后的最新架构说明请参见 [architecture.md](./architecture.md)，现有产品范围和验收进度见 [development-plan.md](./development-plan.md)。

## 1. 建议先解决什么

**优先把单段试制和整集合成共用的制作流程交给主进程。** 用户确认一次制作范围后，应该能离开导演台再回来，看到哪些音效已生成、哪些录音能复用、当前卡在哪一步。遇到回执不明或制作范围变化，还要知道能否安全继续。

保留 Electron、Vue、Vercel AI SDK Core、轻量任务编排和 `node:sqlite`。沿用现有工作区及 [进程边界](./tech-stack.md)，先在主进程内按业务拆分 TypeScript 目录。暂不引入 Cordis、动态插件、第二套存储或完整事件溯源，也不要求每个目录发布独立 npm 包。

### 当前代码中的三个具体问题

| 位置 | 评审时的实现 | 改造目标 |
|---|---|---|
| [episodes.ts](../apps/main/src/core/episodes.ts) · 3,934 行 | 同时处理建集、提取角色、规划剧本、修改台词、导演对话、采纳撤销、音效和配乐 | 按用例拆分，保留现有服务入口和数据库事务边界 |
| [episode-production.ts](../apps/main/src/core/episode-production.ts) · 2,423 行及 [use-episode-studio.ts](../apps/renderer/src/views/episode-studio/composables/use-episode-studio.ts) · 1,913 行 | 主进程已有报价、试制、整集制作和恢复能力。页面的两个确认入口各自取消旧报价、执行音效、重新规划并比较范围。页面卸载调用 `stopEffects()` | 主进程统一管理一次制作，页面订阅进度。试制和整集分别保留自己的范围校验规则 |
| [execute.ts](../apps/main/src/agent/execute.ts) 与 [剧本上下文组装](../apps/main/src/core/episodes.ts#L1962) | 业务提示词和模型执行混在一起，执行器通过 JSON 字符串前缀判断是否已有台词索引 | 用显式类型传递模式，按任务独立维护输入、提示词、输出和校验 |

## 2. 从 Harness 借鉴什么

| 源码依据 | 值得借鉴的做法 | FoleyStage 的落点 |
|---|---|---|
| [包分组与依赖约定](https://github.com/deepseek-ai/deepseek-harness/blob/e018ed8b99eca2bef24dcd5299146e4e9ab002c4/packages/README.zh.md) | 按能力分组，调用方依赖公开接口 | 先明确谁拥有剧本、录音和任务状态，跨模块通过服务接口协作 |
| [任务契约](https://github.com/deepseek-ai/deepseek-harness/blob/e018ed8b99eca2bef24dcd5299146e4e9ab002c4/packages/jobs/jobs/src/types.ts) 与 [本地任务实现](https://github.com/deepseek-ai/deepseek-harness/blob/e018ed8b99eca2bef24dcd5299146e4e9ab002c4/packages/jobs/jobs-local/src/index.ts) | 任务可查询、订阅和取消，执行资源由任务方管理 | 主进程持有任务。跨重启恢复依靠 FoleyStage 自己的 SQLite 记录，Harness 的本地任务注册表只在进程内生效 |
| [会话日志与实时事件](https://github.com/deepseek-ai/deepseek-harness/blob/e018ed8b99eca2bef24dcd5299146e4e9ab002c4/docs/architecture.zh.md#会话日志) | 区分实时输出和已提交结果 | 分开显示“正在解析”和“已验收”，重连从已保存状态恢复 |
| [提示词分区](https://github.com/deepseek-ai/deepseek-harness/blob/e018ed8b99eca2bef24dcd5299146e4e9ab002c4/packages/core/system-prompt/src/index.ts#L66) | 每个输入部分有名称、顺序和内容来源 | 按任务选择作品档案、原稿、角色、演播记忆和素材，控制输入预算 |
| [模型回放](https://github.com/deepseek-ai/deepseek-harness/blob/e018ed8b99eca2bef24dcd5299146e4e9ab002c4/packages/test-support/llm-replay/src/index.ts) | 用录制样本重放模型响应，超时与挂起另行模拟 | 固化用户验收遇到的失败路径，不消耗真实额度 |
| [模块说明规范](https://github.com/deepseek-ai/deepseek-harness/blob/e018ed8b99eca2bef24dcd5299146e4e9ab002c4/packages/README.zh.md#包-readme-约定) | 模块说明与实现放在一起 | 每个迁移模块用 README 说明职责、入口、依赖、状态归属、失败恢复、验收样例和已知限制 |

## 3. 建议目录与依赖方向

以下是目标结构。每次只迁移一个可独立验收的业务流程，未涉及的代码保留原位。

```text
apps/main/src/
├── bootstrap/                    应用启动、组装依赖
├── ipc/                          校验跨进程请求、转发命令和事件
├── modules/
│   ├── works/                    作品管理
│   ├── books/                    原稿导入、清洗、作品档案
│   ├── characters/               作品角色、音色绑定、长期演播记忆
│   ├── voices/                   音色设计、克隆与生命周期
│   ├── assets/                   素材库、音效生成与复用
│   ├── episodes/                 单集、剧本版本、台词与声音安排
│   ├── director/                 剧本规划、导演对话与修改提案
│   ├── production/               试制、整集、返录、混音与恢复
│   └── settings/                 用户配置
├── agent/
│   ├── runtime/                  模型执行、流式响应、取消
│   ├── providers/                厂商适配
│   ├── context/                  组装输入与分配预算
│   ├── prompts/                  按任务维护提示词和输出约束
│   ├── tools/                    工具定义与调用
│   └── guards/                   超时、步数与重复调用保护
└── infrastructure/
    ├── jobs/                     任务标识、订阅、取消与状态查询
    ├── database/                 SQLite 连接与迁移
    ├── audio/                    FFmpeg 等底层音频处理
    ├── storage/                  文件读写
    └── logging/                  脱敏诊断与耗时

apps/renderer/src/                页面、交互与进度展示
packages/shared/                  跨进程命令、结果、事件与错误类型
packages/preload/                 受限的桌面端 API
apps/main/tests/                  主进程用例、脱敏样本、回放与性能基准
apps/renderer/tests/              页面交互与状态展示
```

- 页面通过 preload 使用共享契约。页面可以提交用户选择，最终授权范围、计费请求和结果归属由主进程核验。
- 导演模块提出剧本修改，单集模块校验版本并提交。角色模块维护作品内的绑定，音色模块维护可复用的音色。制作模块按确认时的版本读取这些数据。
- 通用任务模块只管生命周期。哪些录音应复用、何时允许重发、哪些变更须重新确认，由制作模块决定。现有 [语音服务](../apps/main/src/speech/) 和 [混音逻辑](../apps/main/src/core/episode-mixer.ts) 先通过既有接口复用。

## 4. 首个落地场景 · 一次确认完成音效和配音

建议先从 [音效批次](../apps/renderer/src/views/episode-studio/composables/effect-batch.ts) 提取公共规则。制作模块内由 `plan.ts` 计算范围，`run.ts` 串联执行，`recover.ts` 判断可恢复项，`progress.ts` 输出页面所需状态。

| 阶段 | 主进程负责 | 用户看到的结果 |
|---|---|---|
| 规划 | 按单段或整集收集已选择 AI 生成的音效，去重，列出新录、复用、上传参考音和待处理问题 | 一次确认本次范围，未确认前不发起计费生成 |
| 确认 | 固定作品、单集、剧本版本、模型、业务空间、音色、请求范围及授权，检查报价有效期 | 范围过期可刷新，范围变化需重新确认 |
| 生成音效 | 按项记录回执、下载、入库和挂接结果，已成功项不重复提交 | 显示当前音效名称和已完成数量，可停止后续请求 |
| 复核 | 允许本次已授权音效挂接引起的预期版本变化。重新计算录制范围，发现额外变更或费用扩大即暂停 | 说明变化项，保留已完成音效 |
| 录制与混音 | 使用已确认的角色与参考音，复用有效录音，记录每段结果 | 分别展示新录、复用、失败和混音进度 |
| 离开与恢复 | 页面卸载只取消订阅。按任务 ID 重连，读取状态快照，再接收后续事件并按序号去重 | 返回页面能继续查看进度，重启后能看到可恢复项和待核对项 |

**恢复的边界**　优先复用 [现有数据库](../apps/main/database/schema.sql) 的 `generation_jobs`、`quotes`、`requests`、`ai_runs` 和 `ai_steps`。实施前核对能否把各子任务关联到同一次制作，再决定是否补字段或迁移。已收到可用回执但下载失败时只重试下载。回执未知时暂停并提示核对，不自动重发。用户停止后不再启动新的计费请求，已发出的请求单独核对结果。

## 5. AI 输入与提示词

作品档案沿用已有 `book.md` 对应的作品内容和修订信息。上下文组装器只读取本次需要的数据，不另建一份作品档案。没有整本小说时也允许使用第一集原稿和已有作品资料，缺失信息明确标记为未知。

| 任务 | 优先输入 | 输出与限制 |
|---|---|---|
| 原稿清洗 | 本地规则筛出的可疑片段及邻近文本 | 仅给出清洗建议，保留原稿，避免整本送模 |
| 角色提取 | 作品档案、原稿样本、已有角色与别名 | 返回候选、证据和不确定项，由用户确认 |
| 音色设计 | 作品基调、角色原话、已有设定、用户偏好与可用演播记忆 | 输出可听见的声音特征，校验性别、听感年龄、描述和试镜台词的一致性 |
| 剧本规划 | 当前片段、相邻衔接、出场角色、相关素材和制作限制 | 返回台词归属、演播指导、分段与声音安排，提前检查可合成性 |
| 导演调整 | 用户引用范围、当前剧本版本、相关人物与场景、用户要求 | 先展示修改提案，采纳时核对版本，支持撤销 |

每项任务独立维护提示词版本、输入类型、输出结构、校验规则和回归样例。显式区分原稿改编与已有台词索引两种模式，调整 JSON 字段顺序不得改变执行路径。

预算不足时优先保留用户要求、目标原文、必要角色和输出空间。先裁剪无关素材与历史，再按语义边界拆分原文。记录各部分来源、版本、裁剪原因和耗时，默认不写入原稿全文、密钥或参考干声。模型未返回实际用量时保留未知值。

## 6. 实施顺序和验收

| 阶段 | 建议改动 | 验收方法 |
|---|---|---|
| R1 · 固定现状 | 给试制和整集确认补回归用例，提取范围比较和复用规则，保留原有入口 | 相同输入下，新录、复用、参考音、待生成音效与原实现一致。仅调整目录不改变行为 |
| R2 · 制作任务 | 主进程统一执行，页面订阅、恢复与取消 | 切换页面不中断已确认任务。模拟断网、重启、过期报价和中途换音色，逐项核对请求次数和授权 |
| R3 · AI 输入 | 拆分提示词和上下文，取消字符串前缀判断 | 同一任务可说明用了哪版档案、哪些角色与原稿范围。长文本可拆分，字段顺序变化不影响结果 |
| R4 · 回放与性能 | 扩充脱敏样本，建立可重复的故障与耗时基准 | 无密钥即可复现历史故障。相同样本、模型与配置下分别统计首个有效进度、模型等待、下载、混音和总耗时 |
| R5 · 原创分支 | 产品流程确定后，复用作品档案、角色、导演与制作模块 | 原创和自带原稿最终进入同一制作流程。原创无需另写一套授权、恢复和混音逻辑 |

### 首批回归样例

1. **十处待生成音效**。使用十条不同音效，试制先生成两条，移除另一条，整集只新增七条。无改动再次播放时新增生成请求为零。
2. **下载中断**。模拟云端已成功、本地下载失败。恢复后生成请求总数不增加，所有引用指向正确素材。
3. **角色串音**。让导航女声和男主连续出场，核对角色 ID、音色 ID、参考音顺序和台词映射。实际听感需另做真实试听。
4. **超出参考音限制**。构造超过当前引擎限制的段落，检查规划阶段能否提前处理。残留问题须可定位到具体段落，不发起越界合成。
5. **授权变化**。在音效完成后替换角色音色，验证系统停止后续录制、告知变更并保留已完成音效。

## 7. R1–R4 实际落地映射（2026-12-25）

| 阶段 | 状态 | 关键落地位置与结果 |
| --- | --- | --- |
| **R1 · 业务模块与目录重构** | 已完成 | `apps/main/src/` 重构为 `bootstrap/`、`ipc/`、`modules/{works,books,characters,voices,assets,episodes,director,production,settings}/`、`agent/{runtime,providers,context,prompts,tools,guards}/`、`infrastructure/{jobs,database,audio,storage,logging,window}/`，137 个 `.ts` 文件运行期循环依赖为 **0**；消除三大巨型文件并补齐 9 个业务模块 `README.md`。 |
| **R2 · 统一后台制作任务** | 已完成 | 完成 SQLite `v1 → v2` 带 `VACUUM INTO` 自动备份迁移（新增 `production_runs`、`production_run_effects`、`job_cloud_deletions`、`production_runs_active` 与 `ai_steps` 观测字段）；`modules/production/run-manager.ts` 统一接管单段试制、整集制作、局部返录与纯混音；删除前端 `effect-batch.ts`，切页仅退订不中断后台制作，支持单调 `seq` 重连、主动停止与重启恢复。 |
| **R3 · AI 上下文与提示词工程** | 已完成 | 拆分 8 类独立版本化提示词至 `agent/prompts/*`，建立按需读取与优先级预算裁剪体系 `agent/context/*`；彻底废除 `execute.ts` 中的 JSON 字符串前缀判断，改由显式 `planFormat` 路由；升级 `compileNextSegmentPrompt` 按稳定 `characterId` 映射参考槽位；`ai_steps` 真实落盘 `prompt_version`、`first_response_ms` 与脱敏 `context_meta_json`（缺失 Token 保持 `NULL`）。 |
| **R4 · 离线回放、10 大回归与性能基准** | 已完成 | 建立 `apps/main/tests/support/llm-replay/` 无密钥 SSE 回放器与 `fixtures/llm-replay/` 脱敏夹具；新增 `r3-context-and-prompts.test.mjs`、`r4-llm-replay.test.mjs`、`r4-regression-suite.test.mjs`（完整覆盖 10 大重点回归案例）及 `tests/benchmark/pipeline-benchmark.mjs` 离线基准脚本；全仓 `pnpm test` 168/168 通过，9 组 Electron 隔离冒烟全绿。 |
| **R5 · 原创有声剧分支** | 预留未开发 | 产品流程确定后可直接复用 `works / books / characters / episodes / director / production` 与 `agent/{prompts,context,runtime}`，无需重写授权、恢复和混音链路。 |

<a id="review-r1-r4"></a>

## 8. 正式仓库复查（基线 `9e9e350`）

**建议保留 R1–R4 的方向，先把制作授权、恢复和实听验收做稳。** 目录职责比原来清楚，导演台已改用统一制作入口。最容易出错的地方是用户在等待确认或恢复期间修改了作品，程序仍沿用旧计划。另一个风险是同一套规则在新旧入口分别实现。

本次以本仓库的 Harness 评审与架构文档为基准。对主进程全部 TypeScript 文件做运行时引用图检查，追踪共享契约、Preload、IPC、制作页、数据库写入及恢复链路，并用本地回放和隔离窗口验证主要路径。未连接真实付费服务。

### 已修复的问题

| 优先级 | 核查发现 | 处理及验证 |
| --- | --- | --- |
| P1 | [制作确认](../apps/main/src/modules/production/run-manager.ts)只看剧本版本容易漏掉换绑。原先会先生成收费音效，之后才发现人声范围不同。 | 有新音效时先以当前绑定重算制作范围并与保存的授权指纹核对。确认前换绑使旧计划失效，模拟请求为零。音效执行中换绑仍保留已完成音效并阻止继续录人声。 |
| P1 | 指定任务恢复缺少归属及状态检查。免费续传范围可能扩大至其他报价，旧音效可能重新挂到已改动的声音安排。 | 核对作品、单集、可恢复状态及原报价。仅自动关联仍待生成且描述、时长一致的音效，排除 BGM。人声提交前再次核对业务空间。 |
| P1 | [导演讨论](../apps/main/src/modules/director/discuss.ts)过滤失效句号后，空选区可退化为整集。编导和讨论在裁剪后仍可能超出预算。 | 任一选中 ID 失效即要求刷新。保留目标原文和作者要求，按字节复查，编导可继续分块，讨论超限则要求缩小范围。 |
| P1 | [保存音色](../apps/main/src/modules/voices/save.ts)与清理云端候选有并发窗口。 | 在保存事务内检查正在删除和已删除的候选。延迟删除回执时禁止保存，失败后可重新操作。 |
| P2 | [录音](../apps/main/src/modules/production/recordings.ts)把明确的建连失败也记为结果未知。进度在首段落盘前几乎不变，重连或迟到的响应还可能回退状态。 | 对建连失败和发送后断线分别验证。以实际任务事件显示阶段与原段号，终态序号重查保持一致，限制进程内保留的已完成任务数量。 |
| P2 | 实听时难以分清旁白演法、连录安排及不同录音版本。 | 见 [S7-033 至 S7-035](bug.md#s7-033)。新增只读报告。验证修改第二段后只新增该段请求，旧混音报告保持不变。 |

### 仍需关注的边界

- **R1 · 依赖方向**　清理冗余转发后复扫 136 个主进程源文件，解析到 380 条运行时引用，未发现环。运行时仍通过 `agent/runtime/service.ts` 引用 `modules/settings` 的 `SettingsError`。将来独立复用 Agent 时，可在连接配置的边界统一转译配置错误。
- **R2 · 双入口**　[旧的单段和整集 IPC](../apps/main/src/ipc/modules/episodes.ts) 仍在，`trial.ts`、`episode-produce.ts` 和 `vocal-planner.ts` 分别组装部分请求。新页面走 `planProductionJob / confirmProductionJob`。后续先核对调用者和回归用例，再逐步收敛旧入口。本轮保留现有契约。约 1800 行的 `run-manager.ts` 也应避免再接入无关业务。
- **R3 · 预算范围**　硬限制本轮落实在单集规划与导演讨论。查书、故事档案、音色设计等任务仍需分别核对各自的预算策略。不能从 `context_meta_json` 中存在预算字段推断所有调用均被拦截。
- **R4 · 验收范围**　离线回放能验证实际请求数量、顺序、请求体和复用，不能代表百炼线上等待时间、计费结果和旁白听感。真实音色删除需在明确授权的测试账号复验。S7-020、S7-034 保留实听验收。

### 复验记录

- `pnpm typecheck`、`pnpm lint`、`pnpm test` 通过。共 171 项测试，主进程 111 项、渲染进程 57 项、共享包 3 项。
- 运行 `apps/main/tests/smoke/` 下的 `episodes.mjs`、`director.mjs`、`trial-and-sound.mjs`、`produce.mjs`、`voice-design.mjs`。覆盖准备、采纳撤销、单段、音效、混音、报告、保存失败后重试与重启恢复。音色脚本主动注入首次保存失败，验证仅重试保存。
- `node apps/main/tests/benchmark/pipeline-benchmark.mjs` 在离线夹具下跑通编导与本地混音。
