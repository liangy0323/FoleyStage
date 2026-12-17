# FoleyStage（幕声）产品需求文档（PRD）

> 本文档随高保真原型（`foleystage-prd`）同步演进，仅记录**已讨论定稿**的需求规范、字段模型、数据库表草案与目录约定；未讨论模块保持占位，严禁臆造功能。

---

## 0. 全局视觉与布局规范（已定稿）

1. **主题与色彩**
   - 单一纯中性暗黑主题（无浅色模式，严格无色偏中性灰 `R=G=B`）：
     - 舞台底色（`app-shell__stage` / `--bg-canvas`）：`#181818`
     - 侧栏与舞台卡片（`app-sidebar` / `--bg-surface`）：`#242424`
     - 侧栏激活态（`--bg-nav-active`）：`#303030`
     - 导演台 / 写作台面板：`#121212` / `#141414` 缝隙 + `#262626` 哑光面板 + `#1C1C1C` 内凹输入槽
   - 唯一品牌主色：`#2DD4BF`（幕声青翠），所有按钮文字统一纯白 `#FFFFFF`。
2. **页面宽度铁律**
   - **首页（创作平台 `/`）与向导表单类 2 级页（如 `/dramas/create`）** 采用 `max-width: 1080px` 居中，保证视觉聚焦与舒适阅读行宽。
   - **列表型与工作台类页面**（有声剧列表 `/dramas`、音色克隆、小说创作、剧目详情、单集导演台等）一律铺满主工作区全宽（`width: 100%`）。
3. **字体排印硬约束**
   - **全站不允许出现任何小于 `12px` 的字体**（字阶下限锁定 `12px`，`--font-size-xs` 与 `--font-size-sm` 均为 `12px`，表单标签推荐 `13px`，正文 `14px`）。
   - 正文与说明提示中**避免混排等宽 `<code>` 标签**，路径与文件名沿用正文无衬线字体保持排印统一。
4. **基础组件与全局设施基准**
   - 空态（`base-empty`）：统一采用纯白透明 2.5D 磨砂玻璃插画（`mix-blend-mode: screen`，轻微悬浮动效），全站画风一致。
   - 分段切换器（`base-segmented`）：去掉液态玻璃特效，采用轻量纯 CSS 滑块，统一 `4px` 圆角（`var(--radius-xs)`）。
   - 标题栏右侧窗口控制（`app-titlebar__right`）：对齐 PrismReel 规范，4 键（置顶 / 最小化 / 最大化还原 / 关闭），`38px × 32px` 悬停热区。
   - **全局音频播放器（`global-audio-player`）**：固定悬浮于页面右下角，由全局 `useAudioPlayer` 驱动，支持播放/暂停、进度条拖拽、静音与关闭；贯穿全站音色试听、台词预览与单集回放，在弹框打开期间也可直接操作且不中断试听。
   - **通用配音演员选择弹框（`voice-picker-dialog`）**：独立可复用业务弹框，展示全部可用配音演员（支持按「预置声库 / 本地克隆」、性别与关键词筛选），列表项点击播放按钮直接通过右下角全局音频播放器试听，选中后回填绑定。

---

## 1. 本地存储与工程目录规范（已定稿）

1. **工作根目录（`workspaceRoot`）**
   - Windows 下默认优先 `D:\FoleyStage`（若本机无 `D:` 盘则自动回落至系统文档或 Electron `userData` 目录）。
   - 允许用户在「设置」中修改默认工作根目录。
2. **目录层级**

```text
<workspaceRoot>/                      # 例如 D:\FoleyStage（设置可改）
├── projects/                         # 作品工程目录（资产真源，可随目录备份迁移）
│   └── <安全书名>_<shortId>/         # 过滤 Windows 非法文件名字符 + 短 ID 防止同名覆盖
│       ├── <安全书名>.md             # 作品立意、时代背景、文风基调与核心人物关系档案
│       ├── cover.webp                # 剧目封面（可选）
│       ├── episodes/                 # 单集语音切片、拟音素材与单集工程数据
│       └── exports/                  # 单集 / 整剧成品音频导出目录
├── voices/                           # 音色克隆参考干声与本地声库资产
└── cache/                            # 可随时一键清理的临时缓存目录（与工程资产彻底隔离）
```

3. **封面纯本地落盘规范（零云端 OSS）**
   - 严禁上传任何封面至云端 OSS，100% 本地闭环：
     - 用户选图后，由主进程拷贝并等比压缩为统一规格（`16:9`、`960×540`、`cover.webp`）存入该剧目专属目录 `<workspaceDir>/cover.webp`，不依赖原图路径（删除原图不裂图，随工程目录整包迁移/删除）。
     - 数据库 `dramas.cover_path` 仅保存相对文件名 `'cover.webp'`（未上传则为 `NULL`，走内置默认封面），切换工作根目录或迁移盘符不失效。
     - Electron 渲染层通过主进程注册的受控只读协议（如 `foley-media://projects/<dir>/cover.webp?v=<mtime>`）安全加载，校验严格限定在 `workspaceRoot` 白名单内并附带 `?v=<mtime>` 防止缓存旧图；浏览器原型态使用本地 `ObjectURL` 演示。

---

## 2. 启动环境检测与大模型引导配置（已定方向，细项待讨论）

参考剪映启动时的环境检测体验，应用启动时执行就绪检查：

- 检测本地运行环境（如工作根目录可写性、FFmpeg / 音频处理引擎状态）。
- 检测核心大模型（LLM / Agent 联网能力 / TTS 引擎）是否已完成配置。
- **首次进入或缺失必需大模型配置时，默认弹出「环境检测 / 配置大模型」引导弹框**，引导用户完成 BYOK 密钥配置（支持暂缓跳过，具体检测项与表单交互待下一步细化）。

---

## 3. 首页 · 创作平台（`/`，已定稿）

1. **侧栏一级导航（`app-sidebar`）**
   - 顶部主入口：`创作平台`（`/`）
   - 分隔线下方三大工坊：`有声剧`（`/dramas`）、`音色克隆`（`/voice-clone`）、`小说创作`（`/novels`）
   - 下方保留：`最近编辑`、底部 `设置`
2. **主区域布局（`max-width: 1080px` 居中）**
   - **顶部 3 张入口卡片**：
     - 「有声剧制作」→ 点击直跳 `/dramas`
     - 「AI 原创小说」→ 点击直跳 `/novels`
     - 「AI 小说同人改编」→ 点击直跳 `/novels`
   - **下方本地作品区**：
     - 有作品态：`base-segmented`（全部 / 小说 / 有声剧）+ `base-input` 搜索框 + 3 列 `#242424` 卡片网格（`base-poster` 16:9 封面、来源角标、剧名、摘要、更新时间、悬停删除二次确认）。
     - 空作品态：无边框无阴影极光「开始创作」大按钮（点击直跳 `/dramas`）+ `base-empty` 磨砂空态。

---

## 4. 有声剧模块（`/dramas`）

### 4.1 起始页状态（已定稿）

全宽布局（无 `max-width` 限制），严格区分两种状态：

1. **空状态**：居中展示 `base-empty`（磨砂空态基准），附带主按钮「新建有声剧」。
2. **有数据态**：顶部搜索框（`base-input`）+ 主按钮「新建有声剧」；下方全宽自适应卡片网格（`repeat(auto-fill, minmax(300px, 1fr))`），卡片样式复用首页作品卡（去掉无意义的「待审」角标）。

### 4.2 新建有声剧 2 级独立页面（`/dramas/create`，已定稿）

入口形态：**2 级独立页面**（从 `/dramas` 点击「新建有声剧」进入，顶栏标题栏自带返回按钮回到 `/dramas`），避免「新建弹窗内再嵌套选音色弹窗」的拥挤体验。页面顶部 `create-head` **仅保留居中的两步步骤条（`1 作品信息` — `2 角色与配音`）**、无底部分隔线；主体采用**单一居中卡片（`max-width: 1080px`）**承载表单与底栏操作；完成后默认创建 **0 集** 剧目并直接进入剧目详情页 `/drama/:dramaId`。

#### 第一步：剧目基础信息与 Agent 立意调研

- 单卡片内按阅读流纵向依次排布三段（细分隔线区分）：**基础信息 → 剧目封面（紧凑左图右操作）→ 本地工程位置**。
  | 字段 | 必填 | 默认值 | 说明 |
  | --- | --- | --- | --- |
  | `title`（作品名称） | 是 | 空 | 剧目名称，也是工程目录下 `<安全书名>.md` 的文件名基准 |
  | `author`（作者） | 否 | 空 | 提升 Agent 联网查询精准度，避免同名小说冲突 |
  | `linkedNovelId`（关联本地小说） | 否 | 空（不关联） | 从本地「小说创作」库选择；选中后自动回填名称/封面，直接继承其世界观与人物卡，不再公网检索 |
  | `cover`（封面） | 否 | 默认封面 | 支持本地选图并压缩保存于工程目录 `cover.webp`（不上传云端 OSS） |
  | `enableWebResearch`（Agent 联网查立意与人物） | 否 | **`true`** | 未关联本地小说时生效。点击「下一步」时调用作品调研 Agent 联网检索立意、时代背景、文风与主要人物，生成 `<安全书名>.md` 内容与候选角色；若为原创私稿查不到或离线，允许直接进入第二步手填，不阻塞流程 |

#### 第二步：核心角色与配音演员配置

- **目标**：尽量引导用户在建剧阶段把 **旁白、主角（男主/第一主角）、女一** 等核心角色及对应配音演员配齐，保障后续每一集音色一致。
- **角色初始带入规则**：
  1. 关联了本地小说 → 自动带入「旁白」+ 小说已有全部人物卡，仅需为角色绑定配音演员；
  2. Agent 联网查到了资料 → 展示生成的 `<安全书名>.md` 立意摘要（可展开预览/微调）并自动带入「旁白」+ 识别出的主要角色；
  3. 无外部来源（纯原创/未查到）→ 默认预置 **「旁白」「主角」「女一」** 3 个核心席位模板（均可改名、编辑性格或删除），并支持点「+ 添加角色」继续扩充。
- **单条角色字段**：
  - `name`（角色名称）
  - `roleType`（角色定位：`narrator` 旁白 / `lead` 主角 / `supporting` 配角）
  - `gender`（性别：`male` / `female` / `neutral`）
  - `ageGroup`（年龄段：`youth` 少年 / `young` 青年 / `middle` 中年 / `elder` 老年）
  - `persona`（性格与说话风格/口癖，供后续 AI 导演控情绪使用）
  - `voiceId` + `ttsProvider`（点击角色行的「选择配音演员」按钮唤起通用 **`voice-picker-dialog`** 弹框挑选并试听，同时支持行内一键通过右下角全局音频播放器试听）
- **提交与落盘**：
  - 至少保留 1 个命名角色；若核心角色暂未选配音演员，给予温和提示但仍允许创建（可在剧目详情页随时补配）。
  - 创建成功后：写入 SQLite `dramas` 与 `drama_characters` 表，同步在 `<workspaceRoot>/projects/<安全书名>_<shortId>/` 下写入 `<安全书名>.md`，随后跳转 `/drama/:dramaId`。

### 4.3 剧目详情页与「新建章节」冷启动（`/drama/:dramaId`，已定稿）

全宽布局，新建有声剧完成后直接进入此页：

1. **顶部剧目概览卡**：展示封面（`base-poster`）、作品名称、作者、作品详情/简介、章节与角色统计、工程目录位置，以及主行动按钮「新建章节」。
2. **下方三区切换（`base-segmented`，默认进入「章节列表」）**：
   - **章节列表**：0 章节时展示 `base-empty` + 「新建章节」按钮；有章节时展示全宽章节行（序号、标题、制作状态、来源章节、正文摘录、字数/句数/时长、进入制作、关联小说的「重拉章节」、删除二次确认）。
   - **角色与配音**：维护整部剧的角色花名册，支持新增/删除角色、调整性格，点击唤起通用 `voice-picker-dialog` 更换配音演员，点击试听键直接通过右下角 `global-audio-player` 试听。
   - **作品档案（`.md`）**：随时编辑并保存 `<安全书名>.md`。
3. **「新建章节」冷启动录入（`create-episode-dialog`）**：入口形态由建剧时是否关联本地小说自动决定：
   - **未关联本地小说（自带文案）**：展示章节标题 + 大输入框粘贴正文（支持导入本地 `.txt` / `.md` 文件）。
   - **已关联本地小说**：左侧列出小说全部章节（标注已建集状态），点击选中后自动将正文拷贝到右侧可编辑文本框，支持建集前微调（**单向快照**，原小说修改不覆盖本集；需同步时由用户主动触发「重拉章节」）。
   - 创建完成后立即进入 **单集导演台（`/drama/:dramaId/episode/:episodeId`）**。

### 4.4 核心 SQLite 数据表草案（有声剧基础部分）

#### `dramas`（有声剧项目表）

| 列名                  | 类型      | 约束               | 说明                                                                |
| --------------------- | --------- | ------------------ | ------------------------------------------------------------------- |
| `id`                  | `TEXT`    | PRIMARY KEY        | 稳定唯一 ID（如 nanoid）                                            |
| `title`               | `TEXT`    | NOT NULL           | 作品名称                                                            |
| `author`              | `TEXT`    | DEFAULT ''         | 原作者（选填）                                                      |
| `source_type`         | `TEXT`    | NOT NULL           | `'manual'`（自带文案） \| `'novel'`（关联本地小说）                 |
| `linked_novel_id`     | `TEXT`    | NULL               | 关联的本地小说 ID（单向快照来源，非强绑定同步）                     |
| `cover_path`          | `TEXT`    | NULL               | 封面图片路径                                                        |
| `enable_web_research` | `INTEGER` | NOT NULL DEFAULT 1 | 是否启用过 Agent 联网立意检索（`1/0`）                              |
| `synopsis`            | `TEXT`    | DEFAULT ''         | 作品简介 / 一句话立意摘要                                           |
| `workspace_dir`       | `TEXT`    | NOT NULL           | 本剧独立工程目录路径（如 `D:\FoleyStage\projects\雨夜刀声_a1b2c3`） |
| `bible_md_path`       | `TEXT`    | NOT NULL           | 作品档案 Markdown 文件路径（如 `...\雨夜刀声.md`）                  |
| `created_at`          | `INTEGER` | NOT NULL           | 创建时间戳（ms）                                                    |
| `updated_at`          | `INTEGER` | NOT NULL           | 最近更新时间戳（ms）                                                |

#### `drama_characters`（剧目角色与配音绑定表）

| 列名           | 类型      | 约束                                         | 说明                                              |
| -------------- | --------- | -------------------------------------------- | ------------------------------------------------- |
| `id`           | `TEXT`    | PRIMARY KEY                                  | 角色唯一 ID                                       |
| `drama_id`     | `TEXT`    | NOT NULL, FK → `dramas.id` ON DELETE CASCADE | 所属剧目                                          |
| `name`         | `TEXT`    | NOT NULL                                     | 角色名称                                          |
| `role_type`    | `TEXT`    | NOT NULL DEFAULT 'supporting'                | `'narrator'` \| `'lead'` \| `'supporting'`        |
| `gender`       | `TEXT`    | NOT NULL DEFAULT 'neutral'                   | `'male'` \| `'female'` \| `'neutral'`             |
| `age_group`    | `TEXT`    | NOT NULL DEFAULT 'young'                     | `'youth'` \| `'young'` \| `'middle'` \| `'elder'` |
| `persona`      | `TEXT`    | DEFAULT ''                                   | 性格、身份与说话风格                              |
| `voice_id`     | `TEXT`    | DEFAULT ''                                   | 绑定的配音演员 / 音色 ID                          |
| `voice_label`  | `TEXT`    | DEFAULT ''                                   | 音色显示名称快照                                  |
| `tts_provider` | `TEXT`    | DEFAULT ''                                   | 所属 TTS 引擎或本地克隆端点标识                   |
| `color`        | `TEXT`    | NOT NULL                                     | 剧本台词角色区分色                                |
| `sort_order`   | `INTEGER` | NOT NULL DEFAULT 0                           | 角色展示排序（旁白置顶，主角次之）                |
| `created_at`   | `INTEGER` | NOT NULL                                     | 创建时间戳（ms）                                  |

#### `drama_episodes`（有声剧章节 / 单集表）

| 列名                   | 类型      | 约束                                         | 说明                                          |
| ---------------------- | --------- | -------------------------------------------- | --------------------------------------------- |
| `id`                   | `TEXT`    | PRIMARY KEY                                  | 章节 / 单集唯一 ID                            |
| `drama_id`             | `TEXT`    | NOT NULL, FK → `dramas.id` ON DELETE CASCADE | 所属剧目                                      |
| `index_no`             | `INTEGER` | NOT NULL                                     | 章节排序号（1, 2, 3…）                        |
| `title`                | `TEXT`    | NOT NULL                                     | 章节标题                                      |
| `source_chapter_id`    | `TEXT`    | NULL                                         | 来源本地小说章节 ID（单向快照来源，非强绑定） |
| `source_chapter_title` | `TEXT`    | NULL                                         | 来源章节名称快照                              |
| `source_text`          | `TEXT`    | NOT NULL DEFAULT ''                          | 本章原始正文单向快照                          |
| `status`               | `TEXT`    | NOT NULL DEFAULT 'draft'                     | `'draft'` \| `'reviewing'` \| `'ready'`       |
| `line_count`           | `INTEGER` | NOT NULL DEFAULT 0                           | 拆解后的台词句数                              |
| `duration_sec`         | `REAL`    | NOT NULL DEFAULT 0                           | 预估或已合成音频总时长（秒）                  |
| `created_at`           | `INTEGER` | NOT NULL                                     | 创建时间戳（ms）                              |
| `updated_at`           | `INTEGER` | NOT NULL                                     | 最近更新时间戳（ms）                          |

---

## 5. 待讨论定稿模块清单

以下模块当前在原型中保持干净占位，待逐一讨论后再补充本 PRD：

- [ ] 启动「环境检测 + 配置大模型」首次引导弹框细则
- [ ] 有声剧 · 单集导演台（`/drama/:dramaId/episode/:episodeId`）
- [ ] 音色克隆（`/voice-clone`）
- [ ] 小说创作（`/novels` 与 `/novels/:novelId`）
- [ ] 设置中心（模型、Agent 联网搜索、存储路径、音频导出参数）
