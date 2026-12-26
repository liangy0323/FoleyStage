# FoleyStage（幕声）正式客户端架构说明

> 本文档严格记录 FoleyStage 正式客户端在完成 **R1–R4 架构重构与 S7-032 音色生成修复** 后的真实代码实现。不包含尚未开发的功能（例如 R5 原创有声剧分支仅记录预留边界，不表述为已落地）。

---

## 1. 最终目录结构

仓库维持四包 pnpm Monorepo：`packages/shared` → `packages/preload` → `apps/renderer` 与 `apps/main`。

```text
FoleyStage/
├── packages/
│   ├── shared/                           跨进程共享类型、常量、IPC 通道契约（107 条唯一通道）、纯校验工具
│   │   └── src/
│   │       ├── constants/modules/ipc.ts  唯一 IPC 通道定义
│   │       ├── types/modules/            跨进程命令、结果、事件与错误类型
│   │       ├── manuscript-cleanup.ts     本地等长原文广告清洗规则
│   │       └── voice-design.ts           音色设计性别/年龄拼装（compileVoiceDesignPrompt）与冲突检测
│   └── preload/                          受限 contextBridge 暴露层（仅转发共享契约白名单）
├── apps/
│   ├── renderer/                         Vue 3 + TypeScript + Pinia 桌面端界面
│   │   └── src/
│   │       ├── components/business/      voice-design-dialog（多候选/五态恢复/安全清理）、ai-prompt-bar、role-review 等
│   │       ├── services/modules/         IPC 客户端封装（desktop-voice、episodes-service 等）
│   │       ├── stores/modules/           前端视图状态与缓存（voice-library、workbench 等）
│   │       └── views/episode-studio/composables/
│   │           ├── use-episode-studio.ts       顶层薄装配（293 行）
│   │           ├── use-studio-prepare.ts       单集 5 步准备状态展示与停止/重试（180 行）
│   │           ├── use-studio-script-edit.ts   台词/说话人/演法/拆段/原稿对照交互（567 行）
│   │           ├── use-studio-sound-cues.ts    声音安排与待匹配定位交互（292 行）
│   │           ├── use-studio-director.ts      AI 导演对话、提案预览、采纳与撤销（309 行）
│   │           └── use-studio-production.ts    后台制作任务薄订阅、切页重连、试听与导出交互（1,069 行）
│   └── main/                             Electron 主进程与独立 Agent UtilityProcess
│       ├── database/
│       │   ├── schema.sql                SQLite 业务表与不可变/计费安全触发器（PRAGMA user_version = 4）
│       │   └── settings.sql              模型配置、思考档位与语音配置表
│       ├── src/
│       │   ├── main.ts                   应用入口（单实例锁与 bootstrap 启动）
│       │   ├── bootstrap/                应用生命周期（app-lifecycle.ts）与主进程单例容器（container.ts）
│       │   ├── ipc/                      IPC 参数校验、错误脱敏与按域薄转发（11 个文件）
│       │   ├── modules/                  9 个按业务边界划分的核心领域模块（各自配备 README.md）
│       │   │   ├── works/                作品 CRUD、最近创作、封面管理、整剧级联清理
│       │   │   ├── books/                整本导入、阅读目录、公开书目检索、book.md 副本与故事档案讨论
│       │   │   ├── characters/           作品角色、唯一旁白、别名校验、音色绑定与 acting_memory 读取
│       │   │   ├── voices/               千问音色设计/克隆/试镜/音效生成、五态恢复与云端安全删除
│       │   │   ├── assets/               个人音色、作品与工作台统计
│       │   │   ├── episodes/             单集建集、剧本版本读写、不可变发布、台词/分段/声音编辑与复检
│       │   │   ├── director/             角色提取、5 步断点剧本准备、AI 导演对话/提案/采纳/撤销
│       │   │   ├── production/           统一后台制作流水线、Next 提示词编译、试制、整集配音、48kHz 混音与导出
│       │   │   └── settings/             模型/语音配置、系统密钥加解密、代理策略、存储维护与探针
│       │   ├── agent/
│       │   │   ├── runtime/              AgentService、AgentLedger、UtilityProcess 协议与 executeTask
│       │   │   ├── providers/            Vercel AI SDK Core 多厂商适配与思考强度映射
│       │   │   ├── prompts/              8 类真实任务的独立版本化提示词、Zod 输出校验与回归样例
│       │   │   ├── context/              按需上下文读取器、优先级预算分配器与脱敏 ContextMeta
│       │   │   ├── tools/                受控只读工具 schema（readWork）
│       │   │   └── guards/               任务输出上限与默认预算守卫
│       │   ├── infrastructure/
│       │   │   ├── jobs/                 进程内 JobRegistry（单调序号/归属取消）与 taskStatus 推送
│       │   │   ├── database/             node:sqlite 单例连接、短事务封装、v1→v2→v3→v4→v5 带备份迁移与中断恢复
│       │   │   ├── audio/                FFmpeg 路径解析、WAV 流式头校正、波形采样与响度测量
│       │   │   ├── storage/              受管音频/图片 SHA-256 原子落盘与孤儿文件清理
│       │   │   ├── logging/              内存环形脱敏诊断日志（强制剥离密钥/正文/音频）
│       │   │   └── window/               窗口管理、权限约束、关闭保护与状态持久化
│       │   └── types/                    主进程集中命名类型入口（types/modules/*）
│       └── tests/
│           ├── support/llm-replay/       无密钥本地 SSE 回放服务与进程内 Agent Worker 启动器
│           ├── fixtures/llm-replay/      脱敏 JSONL 回放脚本与 override 故障注入夹具
│           ├── benchmark/                离线流水线耗时统计基准脚本（pipeline-benchmark.mjs）
│           ├── unit/                     108 项主进程单元测试（含 R1 基线、R2 迁移/任务、R3 上下文、R4 回放与 10 大回归、S7-032）
│           └── smoke/                    9 组 Electron 隔离真实页面冒烟脚本
```

---

## 2. 核心模块职责

| 模块                 | 核心职责                                                                                                                        | 数据归属                                                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `modules/works`      | 作品生命周期、最近创作排序（只读浏览不改排序）、封面管理、按作品 ID 隔离的永久删除                                              | `works`、`activity`                                                                                                                                   |
| `modules/books`      | 整本原稿切分与阅读计划、公开书目检索（仅传书名与作者）、`book.md` 同步、故事档案多轮 AI 编剧讨论与采纳                          | `manuscripts`、`reading_plan`、`story_notes`、`conversation(scope='story')`                                                                           |
| `modules/characters` | 每部作品唯一独立旁白、角色增删改与别名管理、音色绑定授权校验、已确认演播记忆读取                                                | `characters`、`character_aliases`、`character_voice_advice`、`acting_memory`                                                                          |
| `modules/voices`     | 百炼千问音色设计（含性别/年龄规范融合与冲突拦截）、克隆、试镜、独立音效生成、五态恢复、「换一个」多候选与云端删除               | `voices`、`voice_refs`、`generation_jobs`、`billing_records`、`voice_cloud_deletions`、`job_cloud_deletions`                                          |
| `modules/assets`     | 音色与作品查询、创作足迹和工作台统计                                                                                            | `works`、`voices`、`activity`                                                                                                                         |
| `modules/episodes`   | 单集入库、剧本不可变版本快照读写与原子发布、台词/说话人/拆段/声音安排编辑、配音前复检                                           | `episodes`、`sources`、`scripts`、`scenes`、`lines`、`line_sources`、`segments`、`sound_cues`                                                         |
| `modules/director`   | 角色候选与旁白建议提取、5 步断点可恢复单集剧本准备、AI 导演讨论、局部提案校验与乐观锁采纳/撤销                                  | `ai_runs`、`ai_steps`、`episode_drafts`、`conversation(scope='director')`                                                                             |
| `modules/production` | 单段试制、整集制作、局部返录、纯混音的统一后台执行，Next 提示词编译、参考干声核验、48kHz 多轨混音、历史恢复与成片/分轨/LRC 导出 | `production_runs`、`production_run_effects`、`quotes`、`requests`、`request_refs`、`request_lines`、`recordings`、`segment_picks`、`mixes`、`exports` |
| `modules/settings`   | 聊天模型与思考强度管理、千问和方舟配置与系统级密钥加密、全局/独立代理策略、工作目录切换与本地存储维护                           | `preferences`、`chat_models`、`model_efforts`、`ark_speech_settings`、`settings_secrets`                                                              |

---

## 3. 模块单向依赖方向

主进程运行时依赖图未发现循环。各模块的主要依赖方向如下。

```mermaid
flowchart TD
  Main["main.ts / bootstrap/container.ts"] --> IPC["ipc/modules/*"]
  IPC --> Modules["modules/*"]
  IPC --> AgentRT["agent/runtime"]
  Modules --> AgentCtx["agent/context & agent/prompts"]
  Modules --> Infra["infrastructure/*"]
  AgentRT --> AgentCtx
  AgentRT --> AgentProv["agent/providers & guards & tools"]
  AgentRT --> Infra
  AgentRT --> Settings["modules/settings · SettingsError"]
  AgentCtx --> AgentPrompts["agent/prompts"]
```

- 应用私有类型由 `src/types/modules/` 声明，业务代码从 `@/types` 导入。跨进程类型直接从 `@foleystage/shared` 导入。业务模块只导出本域能力，避免转发这些类型。
- `infrastructure/*` 位于最底层，不依赖任何 `modules/*` 或 `agent/*`。
- `agent/prompts` 与 `agent/context` 仅依赖 `@foleystage/shared`、`@/types` 与 `node:sqlite`，不反向依赖 `modules/director`、`modules/episodes` 或 `modules/production`。
- `modules/director` 与 `modules/production` 通过依赖注入（`readDetail`、`readSnapshot`、`publishScript`、`attachSoundCue`）由 `modules/episodes/service.ts` 组合，彼此之间零直接耦合。
- `bootstrap/container.ts` 持有全局单例服务，服务释放在 `app.once('before-quit')` 统一执行，避免窗口关闭误杀后台制作任务。

---

## 4. Electron 各进程职责边界

| 进程                                     | 职责                                                                                                                                      | 严格禁止事项                                                                                                 |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| **Renderer（沙箱化渲染进程）**           | 页面交互、表单校验提示、流式进度展示、音频回放与用户显式授权确认                                                                          | 禁止持有 API Key、禁止直接联网调用厂商、禁止前端编排多步计费制作流程、禁止页面卸载时强停已确认的后台制作任务 |
| **Preload（桥接层）**                    | 通过 `contextBridge` 仅暴露 `packages/shared` 声明的 107 条受控通道与事件订阅包装                                                         | 禁止暴露 Node.js 原生模块或任意 IPC 通道                                                                     |
| **Main（主进程）**                       | 唯一 SQLite 写入口、密钥系统级加解密、资产目录管理、所有计费范围与授权核验、后台制作流水线与任务状态广播                                  | 禁止把明文密钥、签名下载链接或完整原稿写入诊断日志                                                           |
| **Agent UtilityProcess（独立工作进程）** | 懒启动执行单轮 Vercel AI SDK Core `streamText` 流式模型请求，按白名单向上回传 `thinking / delta / read / receipt / complete / error` 事件 | 无本地数据库写入权与磁盘写权限；工具读取必须发 `read` 请求经主进程校验作用域与页码                           |

---

## 5. AI Agent 执行链路

1. **业务入口发起**：`AgentService`（用于 `discussion` / `voice_prompt`）或 `modules/director` / `modules/books`（用于 `cleanup` / `cast` / `prepare` / `director` / `research` / `story`）调用 `agent/context` 组装当轮上下文。
2. **显式任务载荷**：主进程构造 `AgentTask`，显式传递 `kind`、可选 `planFormat`（`'performance' | 'full' | 'indexed_script' | 'compact'`）与 `promptVersion`，以及当轮单次 `connection` 和 `budget`。
3. **独立进程执行**：`agent/runtime/worker.ts` 接收 `start` 后调用 `executeTask`。系统提示词完全经 `resolvePromptForTask(task.kind, { planFormat })` 解析，**绝不通过检查 JSON 字符串前缀推断业务模式**。
4. **流式反馈与受控工具**：通过 `openProvider` 适配多厂商与思考强度；推理分片触发 `thinking`，正文分片触发 `delta`；仅 `discussion` 挂载受控只读工具 `readWork` 并受步数/去重/页数守卫。
5. **观测与脱敏落盘**：主进程在 `ai_steps` 持久化 `prompt_version`、`first_response_ms`（首个思考或正文分片耗时）、脱敏 `context_meta_json` 以及真实 `input_tokens / output_tokens / total_tokens`（供应商未返回时严格存 `NULL`，绝不写 `0`），并向 `infrastructure/logging` 写入脱敏耗时事件。

---

## 6. 上下文按需组装与预算裁剪

### 单集表演规划

新任务由 `modules/director/performance-plan.ts` 编号并保留原稿偏移。开场验收后把表演组、声源、演法和收尾交给余稿规划，短稿可一次完成。上下文结合已确认的故事档案、角色与表演记忆，按作品引擎提供声源上限，不携带本地音效库。模型显式指定声源，按编号回填正文。舞台说明只作导演提示。旧任务按 `ai_runs.base_json` 的原协议恢复。

发布时沿用场景、台词、触发关系与连录段表。脚本的 `context_json.performance` 以场景 ID 记录规划块、声源描述、表演组与收尾，原句编号在块内有效，发布后的台词 ID 用于关联剧本。随段声音保存在连录段，默认没有独立音轨任务。

### 通用上下文

位于 `apps/main/src/agent/context/`：

- **分域读取器**：
  - `book-context.ts`：读取 `works` 与 `book.md` 权威稿；未上传整本小说时诚实返回空串，支持仅靠首集粘贴原稿直接开展工作。
  - `episode-context.ts`：提供前块衔接（`buildPreviousTail`，最多 4 句）、选区窗口聚焦（`focusLinesAroundSelection`）与 UTF-16 代理对安全的语义边界截断（`trimTextAtSemanticBoundary`）。
  - `character-context.ts`：读取角色与别名，出场角色保留完整设定，未出场角色压缩为 `{ id, name, aliases }` 防止撞名同时节省输入预算。
  - `performance-memory.ts`：按需读取 `acting_memory WHERE revoked_at IS NULL` 的已确认长期演法，尚无记录时返回空数组不伪造。
  - `voice-context.ts`：读取已绑定音色公开特征与千问 Next 段内约束（最多 3 种参考音色、单段最长 120 秒）。
  - `asset-context.ts`：本地素材按原稿相关性分层压缩（命中原稿关键词保留详情，其余压缩为 `[id, kind, name]` 三元组）。
  - `history-context.ts`：读取近期有效对话并排除失败/未完成提问轮次。
- **确定性预算裁剪（`context-builder.ts`）**：
  - 优先级严格固定：用户要求与硬约束 → 目标原文/选区台词 → 出场角色与跨块衔接 → 故事档案摘要与演播记忆 → 本地素材与历史对话。
  - 单集导演规划在发送前按 UTF-8 字节数核对预算。逐级精简可选资料后仍超限，则细分当前分块或暂停。导演讨论先校验全部选区 ID，保留作者要求和目标台词，无法容纳时提示缩小选区。其他任务的预算字段仅代表组装目标，不能一概视为发送上限。
  - 每次组装同步产出脱敏 `ContextMeta`（记录来源版本号 `bookRev/sourceRev/scriptRev`、`rawBytes`、`finalBytes`、`budgetBytes`、`trimmedSections` 与 `sectionBytes`），绝不写入小说全文、API Key 或参考干声数据。

---

## 7. 独立提示词版本化管理

位于 `apps/main/src/agent/prompts/`，每个真实存在的业务任务对应独立文件，统一实现 `PromptSpec<TInput, TOutput, TOptions>`：

| 文件                   | 任务种类                            | 版本标识                                         | 说明                                                                                  |
| ---------------------- | ----------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `manuscript-clean.ts`  | `cleanup`                           | `manuscript-clean@1.0.0`                         | 复核可疑站点水印/广告候选行号，严格保护正文与对话                                     |
| `book-outline.ts`      | `research` / `story` / `discussion` | `book-outline.{research,story,discussion}@1.0.0` | 公开书目核验整理、故事档案编剧修订、大纲只读工具讨论                                  |
| `character-extract.ts` | `cast`                              | `character-extract@1.0.0`                        | 提取出场角色与独立旁白声线建议（未知性别/年龄填 `null`）                              |
| `voice-design.ts`      | `voice_prompt`                      | `voice-design@1.0.0`                             | 生成 500 字内可听辨声线描述，不写人物小传                                             |
| `episode-plan.ts`      | `prepare`                           | `episode-plan@3.0.0:performance`                 | 默认按场规划，按原句 ID 回填与核验。旧版 full、indexed_script 和 compact 仅供历史回放 |
| `performance-guide.ts` | 共享规范                            | `performance-guide@1.1.0`                        | 演播指导核心规则与空泛指导校验器（`isWeakDirection`）                                 |
| `sound-design.ts`      | 共享规范                            | `sound-design@2.0.0`                             | 新稿只做随段声音指导，保留历史独立音轨的校验                                          |
| `director-chat.ts`     | `director`                          | `director-chat@1.0.0`                            | 严格区分 `discuss` 讨论与 `propose` 局部演法/独立声音提案                             |

---

## 8. 后台任务生命周期

主进程由两层协同管理后台任务：

1. **进程内任务注册表（`infrastructure/jobs/job-registry.ts`）**：管理活跃任务句柄、按单调递增 `seq` 广播状态变更、按 `ownerKey` 查询与取消任务。
2. **SQLite 持久化状态机（`production_runs`、`production_run_effects`、`generation_jobs`、`quotes`、`requests`、`ai_runs`）**：
   - `production_runs` 通过部分唯一索引 `production_runs_active` 强制同一单集同时只允许一条处于 `running_sfx | verifying_scope | running_speech | mixing` 的活跃制作任务。
   - 整集制作成功时，`production_runs.manifest_json.result` 记录实际混音版本和本地混音起点，与成功状态一起保存，不参与授权范围计算。版本报告按作品、单集、剧本版本和混音版本读取本轮 `approved_at` 至 `finished_at` 的耗时，按请求所属报价区分新录与复用。历史任务缺少版本关联时不推算耗时。
   - 页面卸载（`onBeforeUnmount`）仅退订前端事件监听器，**绝不中止后台已确认的制作任务**；用户切回页面时通过 `getActiveProductionJob(workId, episodeId)` 获取快照并依据单调 `seq` 续接事件流。
   - 人声报价 600 秒、独立音效报价 300 秒，均须在确认时有效。已确认的同一制作单按冻结范围派发，保留原截止时间。派发前检查任务状态、业务空间、剧本版本、角色绑定及原声授权。停止、范围变化或重启后不沿用旧授权自动发新请求。
   - 用户点击「停止后续制作」仅置 `stopping` 并拦截尚未提交的新计费请求，已发出的请求继续等待回执落盘。
   - 应用异常退出重启时，`initializeDatabase` 自动调用 `recoverInterruptedTasks`：将活跃 `production_runs` 置为 `paused (PROCESS_EXIT)`，将 `sending` 中的 `generation_jobs / requests / production_run_effects` 置为 `unknown`，**绝不自动重发计费请求**。

---

## 9. 单段试制、局部返录与整集合成共享流程

音色库将个人音色与火山 2.0 目录分开返回。角色选声按作品引擎过滤，主进程在绑定事务内复核来源并保存所选预置项。制作时按作品选角顺序编译引用。试听索引与预置目录独立，清理试听缓存不影响角色绑定。

`planVocalScope` 只读预检作品选定的配音引擎。`compileScenePrompt` 按角色 ID 和表演组回填原句，保留场内声音安排。`audio-request.ts` 分别构造千问和方舟请求。方舟按整部作品的选角顺序筛出本段角色，引用编号不随说话先后改变。`planRunScope` 汇总作品引擎、账号范围和版本，正式制作经 `run-manager.ts` 复核授权后分别派发。`planAuthorizedScope` 仅服务旧版千问接口。新场景中的声音随段生成，试制须确认采用。无独立轨时按实际采样帧拼接，成片由独立播放器按剧本版本回听。下图保留旧任务恢复路径。

位于 `apps/main/src/modules/production/`（核心入口 `run-manager.ts`、`effect-planner.ts`、`vocal-planner.ts`、`scope-hash.ts`、`prompt-compiler.ts`）：

```mermaid
flowchart LR
  Plan["1. 统一预检与范围计算<br/>(planProductionJob)"] --> Confirm["2. 用户一次授权确认<br/>(confirmProductionJob)"]
  Confirm --> SFX["3. 生成与挂接授权音效<br/>(running_sfx)"]
  SFX --> Verify["4. 重新核对人声范围<br/>(verifying_scope)"]
  Verify -- "仅预期音效挂接" --> Speech["5. 执行人声配音/复用<br/>(running_speech)"]
  Verify -- "外部换绑/改词/拆段" --> ScopeChanged["暂停: scope_changed<br/>保留已完成音效 · 0 人声计费"]
  Speech --> Mix["6. 48kHz 离线混音与落盘<br/>(mixing -> succeeded)"]
```

- **参考音槽位精确映射**：千问旧稿的 `compileNextSegmentPrompt` 优先按稳定 `characterId` 绑定 `@voice1..3`（避免同名角色导致的错误映射，实际串声仍须听验），单段严格受 3 种参考音色与 120 秒上限校验约束。
- **范围指纹解耦**：`computeVocalScopeHash` 与 `computeApprovedScopeHash` 将「授权音效挂接引起的预期 `script_rev` 推进」与「外部修改角色音色/台词/拆段」彻底分离；前者自动无缝进入配音无需二次弹窗，后者立即暂停在 `scope_changed`。
- **费用与复用铁律**：已有可用录音（`compatible_takes` 且角色绑定未变）自动复用；已生成音效自动入库并跨段/整集复用；回执已到但下载中断（`received`）恢复时仅发起 `GET` 下载续传；`unknown` 态阻断自动重发。

### 制作进度和导演报告

- `studio-progress.vue` 共用粒子球、任务列表和停止键。仅时长使用本地时钟。准备按已验收分段计数，人声按本轮已保存录音计数。导出沿用 `TASK_STATUS`，按操作 ID 隔离。取消仅作用于当前导出，在主进程下一阶段检查。写入第一份交付文件前注销取消入口。
- 模型步骤在结束时把 `reasoningTokens`、`visibleChars`、`outputLimit` 写入 `ai_steps.context_meta_json.usage`。准备流程在实际发起拆段重做时记录 `retryOfStep`。推理用量只读取回执中的数值，缺失不补零，不保存私有推理内容。
- 当前稿的整集报告另列待核账与待下载请求。选段范围为所选剧本或混音版本的连续段号，主进程校验并裁剪。导出使用用户已预览的同一份文本。

- `production/run-manager.ts` 按确认时间计算总耗时。人声阶段附带原段号、句号范围、角色、台词摘要、本段起点与真实下载量。只有完成校验和保存才增加本次新录计数。重连先取活跃任务，以事件序号排除迟到的响应。
- `episodes/director-report.ts` 通过只读通道 `episodes:director-report` 按需整理 Markdown。当前稿使用所选录音，历史混音按 `mix_items` 取实际请求。导演稿的 `context_json` 关联准备任务与已采纳调整，编译快照记录新请求的 seed。旧记录缺失时显示未记录。
- 报告将随段声音、独立混音安排和人声请求分开。原稿来自本地稿件的 UTF-16 偏移。报告包含原文，导出前提示核对。无需调用模型或新增数据表。

---

## 10. 音色候选切换、保存、云端清理与五态恢复机制

位于 `packages/shared/src/voice-design.ts`、`apps/main/src/modules/voices/` 与 `apps/renderer/src/components/business/voice-design-dialog/`：

- **性别与年龄规范融合**：`compileVoiceDesignPrompt` 将下拉选择的性别与听感年龄自然融入百炼 `voice_prompt`（绝不提交百炼不支持的 `gender`/`age` 参数），`detectVoicePromptConflict` 前置拦截明显矛盾；音色名称不参与生成与去重；修改性别或年龄立即令旧候选失效。
- **超时与异常分级**　建连 15 秒，响应体停顿 95 秒。音色设计、试听、独立音效与下载保留 95 秒响应头限制。单段试制与整集人声显式传入 `purpose: 'recording'`，POST 等待响应头和读取响应体合计最多 600 秒，下载另有 120 秒总期限。明确建连失败可重新确认，发包后结果未知须核账，已有回执时只重试下载。详见[人声请求](../apps/main/src/modules/production/recordings.ts)。
- **真实分阶段反馈**：依次推送「正在提交音色设计 → 正在等待千问生成 → 正在获取试听音频 → 正在保存试听结果」及真实等待时长（零虚假百分比）。
- **五态精准恢复与解除 `unknown` 死锁**：
  1. 明确失败（`failed`）→「重新生成」；
  2. 结果未知（`unknown`）→「查看请求详情」（含可复制百炼 `requestId`、任务编号、HTTP 状态与等待耗时）+ 明确接受重复计费/占名额风险后的「核对后重新生成」（`retryJobId` 派生新任务并保留原账务记录）；
  3. 云端音色已创建但缺样音 →「重新合成试听」（复用 `remote_id` 仅发 `audition`）；
  4. 已获下载回执但下载失败（`received`）→「重试下载」（仅续传）；
  5. 样音就绪但本地保存/绑定失败 →「重试保存」（绝不重造云端音色）。无就绪样音时严格禁用保存/绑定按钮。
- **「换一个」多候选与五重安全清理**：`plan(..., { regenerate: true, previousJobId })` 支持保留原描述生成新候选，弹窗提供多候选切换对比（新候选失败保留上一版可试听和采用）；未采用云端候选经 `speech:cleanup-candidates`（`cleanupUnadoptedDesignCandidates`）执行五重校验（仅 `design`/`ready`、空间一致未清理、未入 `voices`、无角色引用、百炼确认后记入 `job_cloud_deletions` 并保留 `generation_jobs` 与 `billing_records`）。

---

## 11. SQLite 数据库与文件存储职责

- **数据库迁移机制（`infrastructure/database/`）**：
  - 当前 schema 版本为 `PRAGMA user_version = 4`（`application_id = 0x464f4c59`）。
  - 打开旧版 `v1` 数据库时，先验证基础安全触发器并在事务外用 `VACUUM INTO` 自动备份至 `<userData>/backups/foleystage-v1-<timestamp>.sqlite`（滚动保留最近 3 份），随后单事务增量创建 `production_runs`、`production_run_effects`、`job_cloud_deletions`、`production_runs_active` 与 `ai_steps` 三列观测字段（`prompt_version`、`first_response_ms`、`context_meta_json`），老作品、老音色、老录音与账单记录 100% 兼容保留。
  - [v3 迁移](../apps/main/src/infrastructure/database/migrations/v3-recording-timings.ts)在 `requests` 追加首次请求起止、失败阶段、错误码与等待、响应头、下载和保存耗时。v2 升级前备份，v1 连续升级沿用本次 v1 备份。存量记录的新增字段为 NULL。等待回执包含等待响应头的时间，两者不相加。续传不改写首次请求耗时。
  - [v4 迁移](../apps/main/src/infrastructure/database/index.ts)在备份后用新库同源定义更新 `guard_send` 和 `job_send`，保留原报价、授权时间和回执。既有 v1、v2 连续升级只做一次起始版本备份。
  - 新建作品必须显式传入配音引擎。作品空间通过 `works:configure-engine` 提交改选或复制，主进程核对绑定、锁定和在途任务。旧报价不可跨平台复用。复制只传递创作资料，不复制付费权限和录音。
  - v5 在同一事务内补齐作品、音色平台和首段成功锁定状态。旧库统一按千问解释，保留所有历史录音和回执。配音凭据通过 `settings:preflight-speech` 按引擎做本地检查，页面不接收密钥或凭据标识。方舟正式制作开放前，旧版制作单与参考音通道仅接受千问作品。
- **受管资产存储（`infrastructure/storage/`）**：
  - 所有音频与图片按 SHA-256 去重原子落盘于 `<workRoot>` 并登记在 `assets` 表；作品级 `book.md` 存放在 `<workRoot>/projects/<workId>/book.md` 作为数据库权威稿的可重建磁盘副本；孤儿文件仅在确认数据库零引用后回收。

---

## 12. 后续新增业务模块的开发规范（含 R5 原创分支预留）

1. **目录与接口纪律**：新领域放入 `apps/main/src/modules/<domain>/`，对外仅通过 `index.ts` 导出工厂函数与公开契约，并同步编写 `README.md`（职责、入口、上下游依赖、数据归属、关键规则、异常恢复与测试入口）；所有跨进程契约统一维护于 `packages/shared`，所有主进程命名类型集中于 `apps/main/src/types/modules/`。
2. **复用优先**：新创作起点（如未来 R5 灵感原创分支）必须复用 `modules/works`、`modules/books`（`book.md` 档案）、`modules/characters`、`modules/episodes`、`modules/director`、`modules/production` 与 `agent/{prompts,context,runtime}`，不得另起炉灶重写授权、任务恢复、参考音校验或 48kHz 混音链路。
3. **新增 AI 任务规范**：在 `agent/prompts/` 新增带版本号、输入类型、Zod 校验与回归样例的提示词模块；在 `agent/context/` 增加按需组装函数与 `ContextMeta` 审计；严禁通过 JSON 字符串前缀判断业务模式，严禁将未知 Token 用量记为 `0`。
4. **数据库与测试门禁**：所有表结构变更必须提供带自动备份的前向兼容迁移脚本；任何涉及 AI 与计费的新功能必须同步补充无密钥 `llm-replay` 回归测试与隔离 SQLite 单元测试，禁止使用真实用户密钥或真实数据库执行测试。
