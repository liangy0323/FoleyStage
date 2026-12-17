# 命名规范

## 一、格式总览

| 类型               | 格式                          | 示例                                      |
| ------------------ | ----------------------------- | ----------------------------------------- |
| 文件名             | kebab-case                    | `window-manager.ts`、`store-service.ts`   |
| Vue 组件（多文件） | kebab-case 目录 + `index.vue` | `stage-viewport/index.vue`                |
| Vue 组件（单文件） | `kebab-case.vue`              | `transport-bar.vue`                       |
| 类型 / 接口        | PascalCase（无 `I` 前缀）     | `SceneSpec`、`IpcBridge`                  |
| 常量               | UPPER_SNAKE_CASE              | `APP_DARK_BG`、`IPC_CHANNELS`             |
| 函数 / 变量        | camelCase                     | `createMainWindow`、`registerIpcHandlers` |
| 事件处理函数       | `handle` 前缀                 | `handlePlayToggle`、`handleScrub`         |
| Store              | `use<Domain>Store`            | `useStudioStore`                          |
| Composable         | `use<Feature>`                | `useAudioTrack`、`useDirector`            |
| CSS 变量           | `--<语义分类>-<属性>`         | `--color-bg-page`、`--color-accent`       |
| CSS 类名           | BEM（kebab-case）             | `studio-shell__topbar`                    |

---

## 二、语义命名原则

`components/base/` 的公共原语统一使用 `base-*` 目录和模板标签，组件名为 `Base*`。私有辅助组件留在所属目录内。

1. **变量用名词或名词短语**：避免 `data`、`temp`、`flag`、`info` 等空泛命名。
2. **布尔值前缀**：统一使用 `is` / `has` / `can` / `should`，禁止 `not` 双重否定。
3. **集合变量**：优先使用 `xxxList` 后缀，避免与单数实体混淆。
4. **函数用动词开头**：
   - `get`：同步读取已有状态或路径；
   - `load` / `fetch`：异步加载本地资源或远端模型响应；
   - `set` / `update` / `reset`：状态更新；
   - `register` / `init` / `setup`：初始化与注册；
   - `dispose` / `cleanup` / `remove` / `clear`：释放与销毁；
   - `handle<目标><动作>`：界面事件回调。
5. **类型命名**：不加 `I` 前缀、不加 `Type` / `Impl` 后缀；组件私有 Props / Emits 固定命名为 `Props` 与 `Emits`。
6. **缩写一致**：仅使用业界公认缩写（`id`、`url`、`ipc`、`fps`、`bpm`、`fft`、`glsl`、`env`、`dev`、`prod`），全仓统一不混用。
