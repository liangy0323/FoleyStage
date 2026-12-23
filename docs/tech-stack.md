# 技术栈、架构选型与进程边界

> **文档状态**：v1.0 基线稿（2026-12-17）· 关联文档：[项目全景说明](./project-overview.md)
> **参考底座**：平移并裁剪自同作者项目 `D:\github-project\prismreel`（`liangy0323/prismreel`），保持同等工程纪律，但在应用标识、数据目录、数据库、密钥、开发端口与更新渠道上**完全独立运行、互不干扰**。
> **状态标签**：`【已定】` 用户已拍板，不再反复推翻 · `【建议】` 沿用底座或默认推荐，待开工确认 · `【排除】` V1 明确不做。

---

## 1. 开发基线与依赖目录（对齐 PrismReel Catalog）

仓库在根目录声明包管理器，在 `pnpm-workspace.yaml` 的 `catalog:` 中统一锁定工具链版本。开发构建与打包顺序严格为 `shared → preload → renderer → main`，完成后由 `electron-builder` 生成三平台安装包。

| 层次             | 选型与锁定版本（对齐 PrismReel）                                                                                 | 状态     | 说明                                                                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 运行时与包管理   | Node.js `>=24.0.0`、pnpm `12.26.0`（workspace）                                                                  | 【已定】 | 原生 `node:sqlite` 与 `node:test`，零第三方原生编译                                                                                            |
| 语言与类型       | TypeScript `6.0.3`（strict）、`vue-tsc 3.3.14`、`tsc-alias 1.8.17`                                               | 【已定】 | 全仓 strict，跨进程契约唯一真相源                                                                                                              |
| 桌面容器与打包   | Electron `^45.6.1`、`electron-builder ^26.18.0`                                                                  | 【已定】 | 明确否决 Tauri（详见第 2 节 ADR-1）                                                                                                            |
| 前端框架与状态   | Vue `3.5.46`（Composition API）、Pinia `4.1.0`、Vue Router `^5.6.1`                                              | 【已定】 | 沿用 `defineModel` / `useTemplateRef`、`unplugin-auto-import`                                                                                  |
| 构建工具         | Rsbuild `2.3.3`（`@rsbuild/plugin-vue 2.0.1`、`@rsbuild/plugin-sass 2.0.1`）                                     | 【建议】 | 渲染端极速冷编译与分包；主进程走 `tsc + tsc-alias`                                                                                             |
| 样式与图标       | SCSS（`sass 1.108.2`）+ CSS 变量 + BEM 纯深色单主题、`@lucide/vue ^1.88.0`                                       | 【已定】 | **不集成第三方 UI 组件库**；无色偏中性暗黑（底色 `#181818` / 侧栏与卡片 `#242424` / 面板 `#262626`）+ 主色 `#2DD4BF`（白字按钮），不做浅色主题 |
| 导演流式渲染     | `markdown-it-ts 1.1.8` + `morphdom 2.7.8`                                                                        | 【建议】 | AI 编剧/导演流式回复增量 Diff，无闪烁                                                                                                          |
| 本地存储与密钥   | `node:sqlite`（`DatabaseSync`）+ `electron-store ^11.0.2` + `safeStorage`                                        | 【已定】 | WAL + 外键 + 迁移前 `VACUUM INTO` 备份；拒绝明文兜底                                                                                           |
| 网络与代理层     | Node 24 原生 `fetch` + `undici`（`ProxyAgent`）                                                                  | 【已定】 | 支持按 LLM/TTS 服务商独立开关代理（见 ADR-5）                                                                                                  |
| 音频与视频编解码 | Web Audio API + `OfflineAudioContext`、WebCodecs H.264、`ffmpeg-static ^5.3.0`、`music-metadata 13.2.2`          | 【已定】 | V1 全 JS 混音/闪避/质检；随包 FFmpeg 负责响度、混流、回退与分轨                                                                                |
| 质量门禁与测试   | ESLint `10.4.1`、Prettier `3.8.3`、Rstest `0.12.6`、`node:test`、Husky `9.1.7`、lint-staged、Commitlint `21.0.2` | 【建议】 | 单向架构依赖边界由 ESLint 强拦截，零警告门禁                                                                                                   |

### 相对 PrismReel 的依赖裁剪与独立隔离

- **V1 裁剪掉的重依赖【排除】**：
  - `three` / `@types/three`：V1 有声剧视频收口复用 **2D WebGL2 着色器 + HiDPI Canvas 2D 氛围舞台**，不做 3D 舞台；
  - `quickjs-emscripten-core` / `@jitl/quickjs-ng-wasmfile-release-sync`：V1 AI 导演通过结构化工具读写画本与舞台配置，不执行沙箱化 3D JS 程序。
- **相对 PrismReel 新增的核心依赖**：
  - `undici`：在 `apps/main`（及 `UtilityProcess`）中显式构造可按 Provider 切换的 `ProxyAgent` dispatcher。
- **与应用共存隔离纪律【已定】**：
  - 独立 `appId`：`app.foleystage.desktop`（独立 `productName: FoleyStage`）；
  - 独立 `userData` 目录与数据库文件名：`foleystage.db`；
  - 独立本地开发服务端口：`3177`（避开 PrismReel 的 `3166`，可用 `RENDERER_DEV_PORT` 覆盖）；
  - 独立安装包命名、GitHub Releases 更新渠道与密钥加密归属，两款应用可同时安装、并行开发、独立卸载。

---

## 2. 关键架构决策记录（ADR）

### ADR-1：Electron 45 vs Tauri → 【已定】Electron 45

1. **复用经济学（决定性）**：PrismReel 已在生产级验证的 `UtilityProcess` 隔离、`MessagePort` 6 帧信用窗口、`safeStorage` BYOK、`node:sqlite`、受控资产仓库、WebCodecs 双通道导出、断点续传更新与真机冒烟脚本全部与 Electron API 深度绑定。换 Tauri 等于重写整套基础设施，直接拖垮 2~4 周交付窗口。
2. **视频收口一致性**：广播剧转长视频依赖 WebCodecs `VideoEncoder` + 纯 Node 增量 MP4 Writer + WebGL2 氛围舞台。Chromium 在 Windows/macOS 行为一致（且已规避 Electron `45.6.1` transfer list 缺陷）；Tauri 在 macOS 走 WKWebView，WebCodecs 与硬编行为碎片化风险高。
3. **求职基本盘**：国内大厂桌面端岗位仍以 Electron 为主流，现有进程隔离 / IPC 背压 / 密钥安全 / SHA-256 更新即一线实战资产。
4. **体积劣势对冲**：安装包体积劣势通过预烘焙示范集与在线预览演示中和，不为包体付出重写代价。

### ADR-2：不引入第三方 UI 框架 → 【已定】自研组件体系

平移 PrismReel 已沉淀的 17 个基础组件与 SCSS Design Token（CSS 变量 + BEM 纯深色单主题，禁止硬编码色值）。导演台核心交互（画本卡片流、三轨图钉时间轴、可见闪避包络线、审听分拣条）均属高度定制的创作工具 UI，引入重型后台 UI 框架反而增加覆写摩擦。

### ADR-3：V1 混音与质检全 JS，Rust 后置 → 【已定】

依据 PrismReel 本机实测基线（2026-12-13，i5-13500H / Iris Xe）：201 秒音频 WAV 编码耗时 265.91ms、频谱分析耗时 95.95ms。V1 多轨混音、人声包络闪避与音频质检全部用纯 JS / `OfflineAudioContext` / Web Worker 实现，R128 响度交由随包 FFmpeg 处理。**仅当未来多轨复杂场景实测出现显著性能瓶颈时，再评估以独立 Rust Sidecar CLI 或 NAPI-RS 挂载，绝不进 V1 关键路径。**

### ADR-4：TTS 接入策略（百炼单云适配器 + 本地 OpenAI-compatible 端点）→ 【已定】

统一抽象 `TtsProvider` 接口（输入：文本 / 音色 / 情绪指令 / 语速 / 停顿 / 多音字字典 → 输出：音频缓冲 + 实际时长 + 可选时间戳字幕），支持同一部剧按角色自由混搭引擎。

- **V1 仅实现两个适配器**：
  1. **阿里云百炼单云适配器**：一个 `DASHSCOPE_API_KEY` 同时覆盖 Qwen 与 MiniMax，统一按万字符计费、统一错误码与限流管理，BYOK 门槛最低；
  2. **本地 OpenAI-compatible TTS 端点**：直连用户本机部署的开源模型（Qwen3-TTS / CosyVoice / IndexTTS 等），软件自身不背 PyTorch 打包。
- **角色混搭默认方案**：
  - **情感主角 / 重场戏** → `qwen-audio-3.1-tts-plus`（自然语言指令驱动 + 细粒度情感与副语言表现）；
  - **旁白** → `MiniMax speech-2.8-hd`（百炼通道，长篇稳定 + `pronunciation_dict` 多音字治理 + `subtitle_enable` 时间戳字幕 + 20+ 原生语气词标签 + `<#x#>` 0.01~99.99s 精确停顿 + AIGC 隐性标识）；
  - **配角 / 龙套** → **Qwen 音色设计**（基于防 OOC 角色卡生成 `voice_prompt`，创建免费，叠加“音色顺序去重”防同性别撞声）。
- **免 Key 体验**：使用预烘焙示范集工程与本地音频，零条款合规风险，**不接入 Edge TTS 非官方通道**。
- **火山 Seed 3.0 备选触发机制**：V1 不写火山适配器；示范集《雨夜刀声》盲听阶段通过即梦/剪映手动出 Seed 样本参测三方盲听，仅在 Seed 表现明显碾压百炼组合时作为 V1.1 补写适配器（约 1–2 天工作量）。

**2026-12 官方实查核价参考（用于费用预估 UI 与选型留档）**：

| 引擎                                         | 参考单价                                           | 核心能力与限制                                                                                                 | 来源口径                     |
| -------------------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `qwen-audio-3.1-tts-plus`（百炼）            | 1.4 元 / 万字符                                    | 48kHz、指令驱动、情感控制、免费音色设计（配额 1000 音色/账号、音色绑定 `target_model`）、单次 ≤3 分钟/2 万字符 | 阿里云官方文档 2026-12       |
| `qwen3-tts-flash`（百炼）                    | 0.8 元 / 万字符                                    | 17 系统拟人音色，低成本配角备选                                                                                | 阿里云官方文档 2026-12       |
| `MiniMax speech-2.8-hd / turbo`（百炼）      | 3.5 / 2.0 元 / 万字符                              | 演播级长篇稳定、20+ 语气词、`pronunciation_dict`、`<#x#>` 精确停顿、句级字幕、AIGC 标识、单次 <1 万字符        | 阿里云官方文档 2026-12       |
| Seed TTS 3.0（火山，V1.1 备选）              | 1.5 元 / 万计费字符（1 汉字=2 字符，≈3 元/万汉字） | 80+ 副语言标签、IVC/PVC 复刻（需音源授权）                                                                     | 火山活动页及多源媒体 2026-12 |
| Qwen3-TTS / CosyVoice / IndexTTS（本地开源） | 免费（本机算力）                                   | Apache-2.0 等开源协议，经本地 OpenAI 兼容服务接入                                                              | 开源社区公开资料             |

> 成本测算（按中文演播语速 250~300 字/分钟）：10 分钟单集约 2500~3000 汉字，百炼混搭一集干声约 **0.5~1 元量级**；单句重抽成本极低，“先审后烧 + 单句返音”的核心价值在质量把关而非单纯省钱。

### ADR-5：LLM 与 TTS 解耦 + 按 Provider 独立代理开关 → 【已定】

- 沿用 PrismReel 4 协议原生流式 Tool Calling（OpenAI Chat `/chat/completions`、OpenAI Responses `/responses`、Anthropic `/v1/messages`、Ollama `/api/chat`）。
- 针对国内开发者使用习惯（例如用 **Gemini** 写原创/同人魔改剧本、用 **阿里云百炼** 跑国内直连 TTS），且 Node.js `fetch` 默认不读取 Windows 系统代理：
  - 应用全局提供可选网络代理地址（如 `http://127.0.0.1:7897`，同时支持读取 `HTTPS_PROXY` 环境变量）；
  - 每个 LLM / TTS Provider 配置项均带独立 `proxyMode: 'direct' | 'global' | 'custom'` 字段，底层通过 `undici` `ProxyAgent` 精确路由，避免“开了代理连百炼变慢、关了代理连 Gemini 超时”的冲突。

---

## 3. 四包 Monorepo 结构与进程拓扑

完全继承 PrismReel 的四包边界与单向依赖规则（ESLint 强制禁止跨层逆向导入）：

| 包名                   | 目录               | 职责与边界                                                                                                                                                                                                                                     |
| ---------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@foleystage/shared`   | `packages/shared`  | 跨进程 DTO、剧集数据契约（书/集/世界观/角色卡/`lineId`/take/音效图钉/BGM 段落）、IPC 通道常量、错误码与协议判别字段                                                                                                                            |
| `@foleystage/preload`  | `packages/preload` | 仅依赖 `shared`，经 `contextBridge` 暴露受控桌面 API，负责移交 `MessagePort`（导演会话与视频导出通道）                                                                                                                                         |
| `@foleystage/main`     | `apps/main`        | Electron 主进程：`core/`（窗口、SQLite、密钥、网络代理、受控资产仓库、自动更新、FFmpeg 会话）、`agent/`（`UtilityProcess` 编剧与导演引擎）、`tts/`（`TtsProvider` 适配器与调度队列）、`studios/audio-drama/`（有声剧 schema、服务与 IPC 注册） |
| `@foleystage/renderer` | `apps/renderer`    | Vue 3 + Pinia 交互工作台（左画本 / 右导演 / 底三轨时间轴）+ `src/engine/` 纯 TS 引擎（Web Audio / `OfflineAudioContext` 混音闪避、音频质检 Worker、2D 氛围舞台与离屏导出合成）                                                                 |

```mermaid
flowchart LR
  subgraph Renderer["apps/renderer (Vue 3 + Pinia + 纯 TS 引擎)"]
    UI["三区导演台 (画本 / 导演侧栏 / 三轨时间轴)"]
    AudioEngine["Web Audio + OfflineAudioContext 混音/闪避"]
    QCWorker["Web Worker (音频质检与人声包络)"]
    StageEngine["2D 氛围舞台 (WebGL2 + Canvas 2D)"]
    UI --> AudioEngine
    AudioEngine --> QCWorker
    UI --> StageEngine
  end

  Bridge["packages/preload (contextBridge + MessagePort)"]
  UI <--> Bridge

  subgraph Main["apps/main (Electron 主进程)"]
    Host["主进程宿主 (IPC / 事务 / 受控资产队列)"]
    DB["node:sqlite (foleystage.db) + safeStorage"]
    TTS["TTS 调度层 (百炼 Qwen+MiniMax / 本地端点 + ProxyAgent)"]
    FF["FFmpeg 子进程 (loudnorm / 混流 / 分轨 / 硬编回退)"]
    Host --> DB
    Host --> TTS
    Host --> FF
  end

  Agent["UtilityProcess (AI 编剧与导演 · 4 协议原生 Tool Calling)"]

  Bridge <--> Host
  Host <-->|"MessagePort"| Agent
  StageEngine -->|"MessagePort · 6 帧信用窗口 (I420/RGBA)"| Host
```

---

## 4. 本地存储、BYOK 密钥与受控资产仓库

严格平移 PrismReel 的本地数据与安全纪律（路径均相对于 `app.getPath('userData')`）：

| 路径                  | 存储内容                                                                                                 | 约束机制                                                                                                                          |
| --------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `config.json`         | 窗口状态、全局代理配置、默认导出目录、更新偏好                                                           | `electron-store` 读写，窗口底色固定为 `#181818`                                                                                   |
| `foleystage.db`       | 服务商配置、剧集、世界观、角色卡、画本、take 记录、音效图钉、BGM、导演消息                               | `node:sqlite` `DatabaseSync` 单例；开启 `WAL`、外键、5s 锁等待；通用库升级前 `VACUUM INTO` 自动备份至 `backups/`（保留最近 3 份） |
| `assets/<episodeId>/` | 逐句 take 音频（`takes/`）、本地导入音效（`sfx/`）、BGM（`bgm/`）、封面图（`covers/`）与 `manifest.json` | 严格路径归属校验 + 归属级串行队列 + `manifest.json` 临时文件原子替换 + 删除失败走待清理表恢复                                     |

### 4.1 BYOK 密钥安全底线【已定】

- 写入任意 LLM / TTS 服务商配置前校验 HTTP(S) 端点合法性，拒绝含 URL 内联凭据的地址；
- 非空 API Key 统一经 `safeStorage.encryptStringAsync` 加密后转 Base64 落库；若系统安全存储不可用或 Linux 退化为 `basic_text`，直接拒绝落盘；
- 渲染端与模型上下文永远只接收 `hasApiKey` 与脱敏 `apiKeyHint`，绝不暴露明文 Key 或本地绝对磁盘路径；仅在 `UtilityProcess` / 主进程发起远端请求时按 ID 临时解密。

### 4.2 有声剧核心数据表草案（`apps/main/src/studios/audio-drama/schema.ts`）

| 表名                          | 核心字段与职责                                                                                                                                                                                                                    |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_providers`                | `id`, `kind ('llm' \| 'tts')`, `vendor`, `protocol`, `base_url`, `model_id`, `api_key_encrypted`, `api_key_hint`, `proxy_mode`, `custom_proxy_url`, `is_default`                                                                  |
| `drama_projects`              | 剧集系列（书/合集）元信息、默认世界观、创建时间                                                                                                                                                                                   |
| `drama_episodes`              | 单集记录：`project_id`, `title`, `source_mode ('original' \| 'faithful' \| 'remix')`, `world_bible`, `stage_json`（2D 氛围舞台与字幕配置）, `active_version`, `updated_at`                                                        |
| `drama_characters`            | 防 OOC 角色花名册：`project_id`, `name`, `aliases_json`, `color_hex`, `persona`（性格与口癖）, `relations`, `tts_provider_id`, `tts_model`, `voice_id`, `voice_prompt`, `sort_order`                                              |
| `drama_lines`                 | 逐句画本：`episode_id`, `line_order`, `speaker_id`, `text`（忠实模式下原文不可篡改）, `emotion`, `pace`, `pause_ms`, `pronunciation_json`, `confidence`, `review_status ('pending' \| 'approved' \| 'flagged')`, `active_take_id` |
| `drama_takes`                 | 单句多版本干声资产：`line_id`, `asset_id`, `provider_id`, `model`, `voice_id`, `duration_ms`, `sample_rate`, `qc_status`, `qc_issues_json`, `char_count`, `estimated_cost_cny`, `created_at`                                      |
| `drama_sfx_pins`              | 相对锚定音效：`episode_id`, `line_id`, `offset_ms`, `source_type ('builtin_cc0' \| 'user_asset')`, `asset_ref`, `gain_db`, `fade_in_ms`, `fade_out_ms`                                                                            |
| `drama_bgm_spans`             | BGM 段落：`episode_id`, `start_line_id`, `end_line_id`, `asset_id`, `mood`, `base_gain_db`, `duck_depth_db`, `duck_attack_ms`, `duck_release_ms`, `envelope_overrides_json`                                                       |
| `drama_director_messages`     | 编剧/导演对话记录、工具动作轨迹、版本快照（级联删除）                                                                                                                                                                             |
| `drama_pending_asset_cleanup` | 工程或 take 删除后的延迟磁盘回收登记表                                                                                                                                                                                            |

---

## 5. 领域核心子系统设计

### 5.1 AI 编剧与导演（延续 PrismReel Agent v2 单轨原生 Tool Calling）

彻底采用原生 Tool Calling 闭环，不做脆弱的正则文本解析，不维护第二套兼容大脑：

- **上游三路线共用同一导演引擎**：
  - **原创剧本共创**：两步可控工具流（先调用大纲与角色卡工具产出 3–4 幕节拍 + 防 OOC 角色卡等待用户确认 → 确认后再写入结构化听觉画本与音效落点）；
  - **忠实原文改编**：程序侧先执行无损切句生成不可篡改的 `lineId` 序列 → LLM 仅通过工具提交全书花名册 + 滑动上下文归属（白名单硬校验 `characterId` + `unknown` 兜底 + `confidence` 置信度）；
  - **剧本化魔改 / 同人二创**：读取用户文本 + `world_bible` + 防 OOC 角色卡，两步确认改编节拍后输出广播剧画本。
- **导演台局部改戏正交工具集（初稿）**：`inspect_episode`（按需读区间台词与角色卡）、`upsert_character`（增改防 OOC 角色卡与音色建议）、`patch_lines`（修改情绪/语速/停顿/多音字/台词）、`set_sfx_pins`（在指定 `lineId + offset` 增删改音效图钉）、`set_bgm_spans`（建议 BGM 情绪换乐段落）、`patch_stage_visual`（调整 2D 氛围舞台配色/字幕）。
- **硬底线与诚实提交**：延续 PrismReel 预算上限（如每轮最多 8 步、20 次调用），触顶、断连或取消一律丢弃半成品草稿；提交前经 `draft-merge` 三方合并保留用户并发手调字段，并在单次 SQLite 事务内写入画本变更与版本快照。

### 5.2 TTS 调度与纯 JS 自动质检层

- **音色顺序去重**：批量为配角生成 Qwen `voice_prompt` 时，按顺序将已有同性别角色的声线描述注入提示词，强制区分音色特征。
- **多音字与表演控制治理**：针对 MiniMax 实测多音字短板，在画本层支持词级注音标注，合成时自动映射为 `pronunciation_dict`；停顿映射为 `<#x#>`；Qwen 3.1-plus 走自然语言情绪指令。
- **纯 JS 自动质检层**（在 Web Worker 对返回 PCM/WAV 检测，完全自研实现，**严禁抄袭任何 GPL 仓库源码**）：
  - 检测项：全静音/异常低电平、削波爆音（peak clipping）、长异常停顿、时长与字数严重偏离（防复读/吞字）；
  - 触发策略：质检失败自动重抽，单句最多自动重试 3 次；仍异常则标记 `qc_status = 'warn'` 并在画本标黄提示人工处理。
- **断点续跑与指纹缓存**：批量合成按句持久化，以 `hash(text + emotion + pace + model + voiceId + promptVersion)` 做幂等复用，中断重启不重复扣费。

### 5.3 多轨混音、自动闪避与响度管线

- **实时预览与离线导出同构**：均基于 `Web Audio API` / `OfflineAudioContext` 构建统一多轨音频图（人声轨 + 音效轨 + BGM 轨 + 环境音轨）。
- **可视化自动闪避（Sidechain Ducking）**：Web Worker 提取人声轨 RMS 活动包络，按 `attack / release / duckDepth` 生成平滑增益曲线驱动 BGM `GainNode` 自动化；该曲线直接同步给底区时间轴渲染为**可见、可手拖锚点覆盖的闪避包络线**。
- **响度归一【建议】**：导出阶段通过随包 FFmpeg 执行两遍 `loudnorm`（第一遍探测 `measured_I / TP / LRA / thresh`，第二遍精确施加目标 `-16 LUFS` / `-1.5 dBTP`）；实时预览使用轻量级限幅器防爆音。
- **音效素材【建议】**：内置 20–30 个精选 CC0 拟音与环境音（总包体 `< 20 MB`，随仓维护 `LICENSES-SFX.md` 记录来源与许可）；BGM 不内置版权音乐，由用户本地导入。

### 5.4 多格式导出与声画联动收口

1. **音频成片导出**：MP3 / WAV / 带章节标记与封面的 M4B（FFmpeg）+ 逐句精准时间戳字幕 LRC / SRT。
2. **剪映 / AI 漫剧分轨导出【建议】**：一键导出压缩包或目录，包含按角色拆分的干声 WAV、合并音效轨 WAV、闪避后 BGM 轨 WAV 与逐句 SRT 字幕，直接拖入剪映/PR 做动态漫或二次剪辑。
3. **沉浸式氛围长视频导出**：在应用内直接复用 PrismReel 的 2D 氛围舞台（WebGL2 着色器 + HiDPI Canvas 2D 角色色条/说话人字幕）与 `WebCodecs H.264 + 纯 Node 增量 MP4 Writer / FFmpeg 硬编回退 + export-verify 零重解码校验` 管线；舞台输入收敛为一份极简 JSON 导出清单（`mixAudioPath` + `timelineLines` + `sceneMarkers`），便于未来跨应用复用。

---

## 6. 五条核心性能与工程约束（平移并适配自 PrismReel）

1. **点句即听延迟 `< 1s` 为第一优先级**：逐句当前激活 take 默认以无损 WAV（48kHz / 16-bit）缓存于本地受控资产目录，点击画本卡片零转码即时解码播放，其他后台优化为审听返音循环让路。
2. **长任务全面隔离**：AI 编剧/导演运行于 `UtilityProcess`；音频质检、波形峰值与闪避包络计算运行于 `Web Worker`；`loudnorm`、M4B/MP3 封装与视频混流运行于 `FFmpeg` 子进程，渲染主线程永不卡顿。
3. **播放时钟留在引擎内（与 Vue 响应式隔离）**：时间轴播放头、舞台绘制与闪避包络跟随在 `requestAnimationFrame` 中只读普通 TypeScript 快照对象，约每 80ms 节流同步一次当前 `timeMs` 与高亮 `lineId` 给 Pinia/Vue UI。
4. **视频导出限定 6 帧在途信用窗口**：离屏渲染优先 GPU 单遍打包 I420（回退 RGBA），经 `MessagePort` 与主进程逐帧确认信用窗口（最多 6 帧在途），沿用 PrismReel 已实测的 Electron `45.6.1` transfer list 规避方案。
5. **诚实事务与并发手调保护**：单轮导演修改与版本快照在单次 SQLite 事务内原子提交；用户在 AI 生成期间手动调整的台词/情绪/音效偏移经 `draft-merge` 保留，绝不静默丢弃。

---

## 7. 质量门禁、CI 与发行

- **单元测试**：`Rstest` 覆盖 `packages/shared` 与 `apps/renderer`（切句确定性、花名册白名单校验、音频质检算法、闪避包络计算、三方合并）；`node:test` 覆盖 `apps/main`（SQLite 迁移与回滚、`safeStorage` 隐私清洗、`TtsProvider` 契约 Mock、受控资产原子写入）。
- **真机与打包冒烟**：沿用 PrismReel 模式，构建后运行随包 FFmpeg 校验（含两遍 `loudnorm`）、免安装包桌面冒烟与音视频导出完整性校验（`export-verify`）。
- **CI / CD 与自动更新**：GitHub Actions 跑 `format:check` / `eslint --max-warnings 0` / `typecheck` / `test` / 冒烟；Release 工作流构建 Windows x64、macOS arm64 & x64 并产出 `SHA256SUMS.txt`；客户端走 GitHub Releases + SemVer + Range 断点续传 + SHA-256 核验自动更新。

---

## 8. V1 明确排除项与待确认细节清单

### V1 明确排除【排除】

- Tauri 迁移、第三方 UI 框架、Rust 进 V1 关键路径；
- 采样级 DAW 波形精修、复杂多集管理后台、云端存储/账号/协作/遥测；
- 有声剧 3D 舞台、内置小说库/IP 角色包/爬虫/未授权声音克隆、Edge TTS 非官方通道。

### 仅剩 6 项【建议】细节待最终一键确认（确认后全部转【已定】）

1. **R128 响度**：随包 FFmpeg 两遍 `loudnorm`（目标 `-16 LUFS`）；
2. **逐句 take 缓存格式**：无损 WAV（48kHz / 16-bit，单集 10 分钟约 55MB，3 倍重抽约 160MB）；
3. **内置 CC0 音效库**：首批精选 20–30 个常用拟音/环境音（总包体 `< 20 MB`，附 `LICENSES-SFX.md`）；
4. **声画联动导出契约**：V1 应用内复用 2D 氛围舞台 + 极简 JSON 导出清单，不做跨应用双向工程格式；
5. **剪映 / 漫剧分轨导出**：V1 顺手支持按角色干声 WAV + 音效轨 + BGM 轨 + 逐句 SRT 导出；
6. **i18n 英文壳**：V1 代码层强制走轻量字典 key（禁止硬编码中文），前两周先填中文，公开发布前补全 `en-US`。
