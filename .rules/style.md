# 样式规范

> 当前 UI 组件库暂未选定，样式体系先以 **纯 SCSS + CSS Variables + BEM** 起手，保持轻快克制，未来接入组件库时无缝衔接。

---

## 一、CSS 变量主题

所有颜色、背景、边框、圆角、阴影等 Design Token 统一通过 CSS 变量维护，不在组件内硬编码散落色值：

- 深浅色变量统一维护在 `apps/renderer/src/assets/styles/modules/theme.scss`，由根节点 `data-theme` 和 `color-scheme` 应用，组件复用同一套样式。
- 组件使用 `--color-primary` 表示品牌图形与选中态。默认棱镜青在深色下为 `#2dd4bf`，浅色下为 `#0d8a7e`，键盘焦点通过 `--focus-ring-color` 引用该强调色。
- 语义变量沿用 `--body-bg-color`、`--page-bg-color`、`--header-bg-color`、`--text-color` 等约定。Electron 的窗口底色与 `--bg-canvas` 同步，由渲染端主题单测核对两处值。
- 主进程保存桌面外观偏好，默认浅色。创建窗口前应用偏好，切换时同步更新窗口和渲染端。主题变量供工作台使用，场景色板由渲染契约定义。
- **全站最小字号硬下限 `12px`**，严禁出现任何小于 `12px` 的字号（避免高分屏下的“蚊子字体”）。常规字号使用 `--font-size-sm/md/base/lg/xl`（`12、13、14、16、20px`，兼容变量 `--font-size-xs` 亦锁定为 `12px`），主视觉标题允许独立尺寸。正文和紧凑说明分别使用 `--line-height-body`、`--line-height-compact`。
- 轨道式分段选择器统一使用 `--segmented-track`、`--segmented-active`、`--segmented-edge`。在两种主题下检查悬浮、激活和键盘焦点。

---

## 二、Vue 组件样式策略

| 条件           | 方式                                                         |
| -------------- | ------------------------------------------------------------ |
| 样式 ≤ 50 行   | 内联 `<style lang="scss" scoped>`                            |
| 样式 > 50 行   | 独立样式文件 `<style lang="scss" src="./index.scss" scoped>` |
| 全局样式与变量 | 集中在 `src/styles/` 或 `src/assets/styles/` 统一入口聚合    |

---

## 三、禁止样式穿透（`:deep`）

禁止在组件 `<style scoped>` 中使用 Vue 的 deep 伪类、`::v-deep`、`/deep/`、`>>>`。如需覆盖子组件或未来第三方 UI 组件的内部 DOM，统一收敛到全局覆盖样式模块，并使用当前组件 BEM Block 作为最外层作用域限定。

---

## 四、SCSS BEM 规范

所有 SCSS 遵循 BEM（Block / Element / Modifier）：

- **Block**：`prefix-block`（如 `.studio-shell`、`.transport-bar`）
- **Element**：`block__element`（如 `.studio-shell__topbar`，禁止 `__a__b` 二级嵌套）
- **Modifier**：`block--modifier` 或 `block__element--modifier`（如 `.studio-shell__btn--active`）
- 交互伪类（`:hover`、`:focus-visible`）直接嵌套在对应 Element 内部。

---

## 五、GPU 合成层克制原则

- 严禁在 60fps WebGL / Canvas 舞台画布上方大面积叠加多层 `backdrop-filter: blur()` 或高频率昂贵阴影动画。
- 暗黑工作台面板优先使用高对比实色背景 + 细腻 `1px` 边框塑造高级专业影音工具质感。
