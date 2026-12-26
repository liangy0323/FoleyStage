# settings 模块

## 模块职责

负责全局应用设置、聊天模型配置、百炼千问与火山方舟配音配置、代理参数、本地密钥加密存储、在线连通性探测、本机环境/存储巡检、缓存清理与版本更新检查。

## 核心入口

- `service.ts`：`SettingsService` — `read`、`apply`、`chatConnection`、`speechConnection`、`recordingConnection`、`preflightSpeech`。
- `secrets.ts`：`systemSecretCodec` — 基于系统 `safeStorage` 的凭据加解密适配。
- `validation.ts`：`SettingsError`、各类配置输入 Zod 校验与规范化规则。
- `probe.ts`：`createConnectionCheck(service)` — 聊天模型与百炼语音连接探测。
- `maintenance.ts`：`inspectLocal`、`clearCache`、`cachePreview`、`checkUpdates`。

## 上下游依赖

- **上游调用方**：`bootstrap/container.ts`、`ipc/modules/settings.ts`、`ipc/modules/agent.ts`、`modules/voices`、`modules/books/story-service.ts`、`modules/director`、`modules/production`。
- **下游依赖**：`infrastructure/database`、`infrastructure/audio`、`infrastructure/storage`。
- 禁止依赖任何其他业务模块。

## 数据归属

- 核心表：`preferences`、`chat_models`、`settings_secrets`、`ark_speech_settings`（及 `apps/main/database/settings.sql` 定义的设置约束）。
- 缓存目录：`<workRoot>/cache/`（清理缓存仅清理受管临时缓存，绝不删除用户作品、音色、素材或录音）。

## 关键业务规则

- 方舟音频生成、千问和导演模型互不借用凭据。方舟密钥与代理独立提交，`removeArk` 只删除本地配置。方舟按本地随机密钥引用区分凭据版本，代理变更保留该引用，换密钥重新分配。火山音色查询使用单独加密的 AK/SK。`syncArkSpeakers` 负责主动同步，完整分页后写入 `ark_speaker_samples`。预检检查本地凭据、代理及已有同步结果。

- 所有 API Key 均在主进程经 `SecretCodec` 加密后落盘，渲染进程永不读取明文密钥。
- `chatConnection` 与 `speechConnection` 统一解析代理策略（直连 / 系统代理 / 自定义代理）并组装下游可直接使用的连接配置。
- `clearCache` 校验快照 `revision` 防止并发误删，且严格限定在受管缓存路径内。

## 异常与恢复机制

- 参数或业务校验失败统一抛出 `SettingsError`，IPC 层仅透传受控中文文案，不泄漏路径、SQL 或代理凭据。
- `checkUpdates` 网络异常时安全降级返回检查失败提示，不影响主流程使用。

## 测试入口

- 单元测试：`apps/main/tests/unit/settings.test.mjs`
- Electron 冒烟测试：`apps/main/tests/smoke/settings.mjs`、`apps/main/tests/smoke/studio-settings.mjs`
