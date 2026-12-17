# 工程配置规范

## 运行时与工具链基线

- **Node.js**：`>= 24.0.0`（`.nvmrc` 锁定 `24`）
- **pnpm**：`>= 12.0.0`（Workspace 管理 `apps/*` 与 `packages/*`）
- **TypeScript**：固定 **`6.0.3`**（`strict: true`，全仓一致）
- **依赖版本**：第三方依赖在 `pnpm-workspace.yaml` 的默认 `catalog` 统一声明。根包与子包的 `package.json` 使用 `catalog:`，工作区内部包使用 `workspace:*`。
- **桌面开发**：`pnpm dev` 运行 `scripts/dev.mjs`，编译 `shared → preload → main`，等 Rsbuild 页面就绪后启动 Electron。
- **编译与打包**：`pnpm package` 运行 `scripts/package.mjs`，按 `shared → preload → renderer → main` 编译，再由 `electron-builder` 为当前平台打包。`pnpm package --dir` 生成本地冒烟目录。

---

## Prettier

配置见根目录 `.prettierrc`：

```json
{
  "semi": true,
  "singleQuote": true,
  "tabWidth": 2,
  "trailingComma": "es5",
  "printWidth": 120,
  "bracketSpacing": true,
  "arrowParens": "always",
  "endOfLine": "lf"
}
```

---

## ESLint 10 Flat Config

`@typescript-eslint/no-restricted-imports` 约束渲染端重复导入。自动导入的运行时符号和模板基础组件使用构建配置提供的入口，类型可显式 `import type`。`auto-imports.d.ts` 和 `components.d.ts` 随源码维护，供干净检出直接运行类型检查。

根目录 `eslint.config.mjs` 统一负责语法检查与架构边界强拦截：

- TypeScript recommended + Vue 3 flat/recommended + Prettier 兼容；
- 强制拦截 `apps/renderer/src/engine/**` 引入 `vue`、`pinia`、`vue-router`、`electron`；
- 强制拦截 `apps/main` 与 `apps/renderer` 互相直接 import 源码。

---

## Git 提交规范

遵循 Conventional Commits：`type(scope?): subject`

允许的 `type`：`feat`、`fix`、`docs`、`style`、`refactor`、`perf`、`test`、`build`、`ci`、`chore`、`revert`。

工具链：Husky + commitlint + lint-staged。

---

## 路径别名

| 子包            | 配置位置                                   | 映射目标                                    |
| --------------- | ------------------------------------------ | ------------------------------------------- |
| `apps/main`     | `tsconfig.json` + `tsc-alias`              | `@/* → ./src/*`                             |
| `apps/renderer` | `tsconfig.json` + `rsbuild.base.config.ts` | `@/* → ./src/*`                             |
| 全仓 workspace  | `package.json` (`workspace:*`)             | `@foleystage/shared`、`@foleystage/preload` |
