# voices 模块

## 模块职责

负责阿里云百炼千问语音服务集成与音色/音效生成生命周期管理：音色设计（含声线性别/听感年龄规范组装与冲突检测、多候选「换一个」对比）、音色克隆、音效生成的报价规划、双步授权确认、分阶段真实进度推送、云端提交、回执持久化、试听下载、本地校验入库、五态恢复以及云端音色/未采用候选安全删除。

## 核心入口

- `service.ts`：`SpeechService` — `plan`、`confirm`、`cancel`、`history`、`recover`、`sample`、`sfxDownload`、`save`、`cleanupCandidates`、`dispose`。
- `qwen.ts`：`qwenTransport`、`parseReply`、`isPreConnectNetworkError`、`checkedUrl`、`PLUS`、`NEXT`、`DESIGN`、`CLONE`、`VOICE_PREFIX`。
- `jobs.ts`：任务查询、`design`/`sfx` 通用 `retryJobId` 与 `regenerate` 派生哈希去重、待确认任务创建与取消辅助函数。
- `save.ts`：`saveVoiceOrEffect` — 将就绪任务正式入库至 `voices` / `voice_refs` / `library_items`（禁止保存已清理的云端候选）。
- `cloud-delete.ts`：`listPersonalVoices`、`updatePersonalVoice`、`deletePersonalVoices`、`cleanupUnadoptedDesignCandidates`、`voiceAvatarUrl`。
- 共享纯函数：`@foleystage/shared` 中的 `compileVoiceDesignPrompt`、`detectVoicePromptConflict`。

## 上下游依赖

- **上游调用方**：`bootstrap/container.ts`、`ipc/modules/speech.ts`、`modules/assets`、`modules/production`（复用 `qwenTransport`、`parseReply`、`NEXT`）。
- **下游依赖**：`infrastructure/database`、`infrastructure/audio`、`infrastructure/storage`、`infrastructure/jobs`、`modules/settings`、`@foleystage/shared`。

## 数据归属

- 核心表：`voices`、`voice_refs`、`voice_cloud_deletions`、`job_cloud_deletions`、`generation_jobs`、`assets`、`asset_roots`、`library_items`（音效入库时）。
- 资产目录：`<workRoot>/voices/`、`<workRoot>/clones/`、`<workRoot>/samples/`、`<workRoot>/sfx/`。

## 关键业务规则

- 所有计费生成必须严格执行「规划 `plan` → 用户确认 `confirm` → 入库 `save`」三段式，未授权前绝不发起任何云端请求。
- 音色设计中，用户所选 `gender`（男声/女声/中性）与 `age`（少年/青年/中年/老年）经 `compileVoiceDesignPrompt` 规范融入 `voice_prompt`，不向百炼发送不存在的参数字段；`detectVoicePromptConflict` 前置拦截性别/年龄与文本描述明显冲突的请求；音色名称不参与模型生成或去重哈希。
- 「换一个」支持相同输入通过 `regenerate: true` 与 `previousJobId` 派生新的 `design` 候选任务；未采用的云端候选通过 `cleanupUnadoptedDesignCandidates` 五重硬校验（仅 `design`/`ready`、空间一致未清理、未入 `voices`、无角色引用、云端确认后写入 `job_cloud_deletions` 且保留 `generation_jobs`/`billing_records`）。
- `checkedUrl` 强制校验下载链接主机白名单，防止 SSRF 与任意链接下载。
- 音色云端删除先调用百炼 `voice-enrollment` 的 `delete_voice` 并落盘 `voice_cloud_deletions` 证据，再事务内归档本地音色并解绑角色引用；未确认云端结果前不假装成功。

## 异常与恢复机制

- 显式配置 undici `connectTimeout (15s)` / `headersTimeout (95s)` / `bodyTimeout (95s)`：`isPreConnectNetworkError` 将 DNS/TCP/TLS/代理握手前失败明确判为 `failed / CONNECT_FAILED`（0 扣费、可直接重试）；HTTP 4xx（含无 `code` 的网关拒绝）判为 `failed / AUTH|LIMIT|REJECTED`；发包后超时或不完整回执落为 `unknown / TIMEOUT|INVALID_RESPONSE` 并记录 `httpStatus` 与分阶段 `timings`，严禁自动重发。
- `unknown` 态支持用户查看请求详情（任务编号、百炼 `requestId`、时间、HTTP 状态与等待耗时）并在明确接受风险后通过 `retryJobId` 发起一次新生成，解除死锁同时保留原账务回执。
- 云端已创建音色但试镜音频缺失时沿用原 `remote_id` 发起 `audition` 试听子任务，不重建音色；云端已返回下载地址但本地下载失败时保留 `received` 与加密签名地址，`recover(id)` 仅续传下载。
- 试听/克隆/音效下载后均通过 `normalizeQwenWav` 与 `waveInfo` 校验真实音频内容后再落盘（Base64 解码前先剥离换行空白）。

## 测试入口

- 单元测试：`apps/main/tests/unit/speech.test.mjs`、`apps/main/tests/unit/voice-design-s7032.test.mjs`
- 渲染与共享测试：`packages/shared/tests/shared.test.ts`、`apps/renderer/tests/unit/voice-design-dialog.test.ts`
- Electron 冒烟测试：`apps/main/tests/smoke/voice-design.mjs`（含 `--sfx` 联动 `sound-effects.mjs`）、`apps/main/tests/smoke/characters.mjs`
