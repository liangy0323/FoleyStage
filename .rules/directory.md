# 目录组织范式

本项目是 `FoleyStage` 开源桌面端 Monorepo，采用 `pnpm workspace` + 自定义 `scripts/*.mjs` 编排，承袭 `electrolyte`（Electron 多进程拆分）与 `ly-rsbuild-spa`（Rsbuild + Vue 3）工程结构。

## 顶层结构

```text
foleystage/
├── apps/
│   ├── main/                 # Electron 主进程（含 src/agent/ UtilityProcess 导演模块 + electron-builder）
│   └── renderer/             # 渲染进程工作台（Rsbuild 2 + Vue 3 + TS + 纯 TS 渲染内核 src/engine/）
├── packages/
│   ├── preload/              # Electron Preload 安全桥接包（contextBridge + MessagePort）
│   └── shared/               # 跨进程共享常量与类型（constants + types，barrel 导出）
├── scripts/                  # dev.mjs 启动桌面端，package.mjs 编译与打包
├── docs/                     # 项目背景、技术选型与实施计划文档
├── .rules/                   # 按技术栈拆分的编码与架构规范
└── AGENTS.md                 # 全局研发指南与红线
```

---

## 通用模式：barrel 导出

模块化目录优先采用 `<domain>/index.ts` + `<domain>/modules/<feature>.ts`：

```text
<domain>/
├── index.ts
└── modules/
    ├── feature-a.ts
    └── feature-b.ts
```

适用于 `constants/`、`types/`、`utils/`、`stores/`、`ipc/` 等模块目录。渲染端的 `src/agent/` 和 `src/composables/` 同样采用此模式，外部业务代码统一从 `@/agent` 和 `@/composables` 导入，模块内部依赖使用相对路径。

渲染端路由按页面或工坊拆分到 `src/router/modules/`，由 `src/router/index.ts` 聚合路由记录并创建路由实例。

例外：

- Vue 单文件组件目录不强制 barrel，按引用便利性决定。
- 页面或组件私有的 `composables/` 可在所属目录内直接引用。
- 只有一个文件且短期没有扩展需求的目录，不为了形式强行拆 `modules/`。

---

## `packages/shared` 共享包边界

`packages/shared` 是全仓唯一共享契约包，严格收口为两大 barrel 模块：

```text
packages/shared/src/
├── index.ts                  # 聚合导出 ./types 与 ./constants
├── constants/
│   ├── index.ts              # 聚合导出 ./modules/*
│   └── modules/
│       ├── ipc.ts            # IPC 通道与 Port 桥接常量
│       └── theme.ts          # 暗黑底色与默认画布色板常量
└── types/
    ├── index.ts              # 聚合导出 ./modules/*
    └── modules/
        ├── electron.ts       # WindowAPI / ThemeAPI / IpcBridge 等
        ├── scene.ts          # AspectRatio / ThemePalette / SceneSpec / ScenePatch
        └── protocol.ts       # Export 与 Agent MessagePort 通信协议类型
```

约束：

- `packages/shared` 保持轻量无框架依赖，不引入 Vue、Electron 或 Node 专有类型。
- 各应用私有环境变量类型（`ImportMetaEnv` / `ProcessEnv`）留在各应用 `env.d.ts` 中维护。

---

## `apps/main` 标准结构

```text
apps/main/src/
├── main.ts                   # 入口（仅负责单实例锁、生命周期、创建窗口与 registerIpcHandlers）
├── constants/                # 主进程常量（index.ts + modules/*.ts）
├── core/                     # 有状态核心服务（window-manager / store-service / secret-store / ffmpeg-exporter）
├── agent/                    # AI 导演模块（bridge.ts 主进程懒启桥接 + worker.ts UtilityProcess 独立进程入口）
├── ipc/                      # IPC 模块化注册（index.ts + modules/*.ts）
├── types/                    # 主进程私有类型（index.ts + modules/*.ts）
└── utils/                    # 环境判断与路径工具（index.ts + modules/*.ts）
```

主进程和渲染端共用的类型通过 `@foleystage/shared` 访问，维护位置为 `packages/shared/src/types/`。

---

## `apps/renderer` 标准结构

基础原语的公共入口统一为 `src/components/base/base-*/index.vue`。目录内的辅助组件由所属组件显式导入。

```text
apps/renderer/
├── build/                    # Rsbuild 开发/生产配置
├── tests/unit/               # Rstest 单元测试
├── env.d.ts                  # Window.electronAPI、环境变量与资源模块全局声明
└── src/
    ├── index.ts              # SPA 启动入口
    ├── App.vue               # 根组件
    ├── engine/               # 【红线】纯 TS 确定性动效渲染内核，严禁引入 vue/pinia/electron
    ├── stores/               # Pinia 低频状态（index.ts + modules/*.ts）
    ├── constants/            # 渲染端私有常量（barrel + modules）
    ├── types/                # 渲染端私有类型（barrel + modules）
    ├── utils/                # 纯工具函数（barrel + modules）
    ├── agent/                # 导演通信与回合编排（barrel + modules）
    ├── composables/          # 跨组件有状态逻辑（barrel + modules）
    ├── router/               # 路由入口与按工坊拆分的路由记录（index.ts + modules）
    ├── components/
    │   ├── base/             # 自动扫描的无业务基础组件
    │   └── business/         # 多处复用的业务组件
    ├── views/                # 视图级页面
    └── assets/styles/        # 全局 SCSS 与主题变量入口
```
