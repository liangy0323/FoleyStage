/**
 * ESLint Flat Config — FoleyStage
 */
import { existsSync, readFileSync } from 'node:fs';
import js from '@eslint/js';
import ts from 'typescript-eslint';
import pluginVue from 'eslint-plugin-vue';
import eslintConfigPrettier from 'eslint-config-prettier';
import globals from 'globals';

/**
 * 以构建插件产出的声明为准，避免新增自动导入 API 时漏掉对应的 ESLint 约束。
 */
const declarationUrl = new URL('./apps/renderer/auto-imports.d.ts', import.meta.url);
const rendererDeclarations = existsSync(declarationUrl) ? readFileSync(declarationUrl, 'utf8') : '';
const importedSymbols = [...rendererDeclarations.matchAll(/const (\w+): typeof import\('([^']+)'\)\./g)];
const rendererAutoImportGlobals = Object.fromEntries(importedSymbols.map(([, symbol]) => [symbol, 'readonly']));
const rendererAutoImportPaths = ['vue', 'pinia', 'vue-router']
  .filter((name) => importedSymbols.some(([, , from]) => from === name))
  .map((name) => ({
    name,
    importNames: importedSymbols.filter(([, , from]) => from === name).map(([, symbol]) => symbol),
    allowTypeImports: true,
    message: '由渲染端构建自动导入，类型请使用 import type。',
  }));

/**
 * 同一文件命中多段配置时，ESLint 会覆盖同名规则，导演进程的限制需显式保留这些检查。
 */
const sourceRestrictions = [
  {
    selector: ':matches(ExportNamedDeclaration, ExportAllDeclaration)[source.value="@/types"]',
    message: '业务模块请直接从 @/types 导入私有类型，避免二次转发。',
  },
  {
    selector: 'TSTypeAliasDeclaration, TSEnumDeclaration, TSInterfaceDeclaration',
    message: '请将命名类型集中到所属包的 src/types/modules 并经类型入口导出。',
  },
  {
    selector: [
      'ExportNamedDeclaration > FunctionDeclaration:not([returnType])',
      'ExportNamedDeclaration > VariableDeclaration > VariableDeclarator:not([id.typeAnnotation]) > :matches(ArrowFunctionExpression, FunctionExpression):not([returnType])',
    ].join(', '),
    message: '请为公开导出的函数显式标注返回类型。',
  },
];

export default ts.config(
  {
    ignores: [
      '**/dist/**',
      '**/release/**',
      '**/.cache/**',
      '**/.rstest/**',
      '**/node_modules/**',
      '**/pnpm-lock.yaml',
      '**/auto-imports.d.ts',
      '**/components.d.ts',
      'scripts/**',
    ],
  },

  js.configs.recommended,
  ...ts.configs.recommended,
  ...pluginVue.configs['flat/recommended'],
  eslintConfigPrettier,

  {
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
    rules: {
      'no-undef': 'off',
      'no-console': 'off',
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
        },
      ],
      '@typescript-eslint/no-empty-function': 'off',
      '@typescript-eslint/ban-ts-comment': [
        'warn',
        {
          'ts-expect-error': 'allow-with-description',
          'ts-ignore': true,
          'ts-nocheck': true,
          'ts-check': false,
        },
      ],
    },
  },

  {
    files: ['**/*.vue'],
    languageOptions: {
      parserOptions: {
        parser: ts.parser,
        extraFileExtensions: ['.vue'],
      },
      globals: rendererAutoImportGlobals,
    },
    rules: {
      'vue/multi-word-component-names': 'off',
      'vue/block-order': ['error', { order: ['template', 'script', 'style'] }],
      'vue/component-api-style': ['error', ['script-setup']],
      'vue/define-emits-declaration': ['error', 'type-literal'],
      'vue/component-name-in-template-casing': ['error', 'kebab-case'],
      'vue/require-default-prop': 'off',
      'vue/no-v-html': 'off',
      'vue/max-attributes-per-line': 'off',
      'vue/attributes-order': 'off',
    },
  },

  {
    files: ['apps/renderer/src/**/*.vue'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'TSTypeAliasDeclaration, TSEnumDeclaration, TSInterfaceDeclaration:not([id.name=/^(Props|Emits)$/])',
          message: '渲染端命名类型集中在 src/types/modules，组件内仅保留 interface Props 与 interface Emits。',
        },
        {
          selector:
            'CallExpression[callee.name="defineProps"]:not([typeArguments.params.0.typeName.name="Props"]), CallExpression[callee.name="defineEmits"]:not([typeArguments.params.0.typeName.name="Emits"])',
          message: '请使用组件内声明的 defineProps<Props>() 或 defineEmits<Emits>()。',
        },
        {
          selector:
            'ImportSpecifier[local.name=/^(Props|Emits)$/], ImportDefaultSpecifier[local.name=/^(Props|Emits)$/]',
          message: 'Props 与 Emits 必须在组件内部声明。',
        },
      ],
    },
  },
  {
    files: ['apps/{main,renderer}/src/types/modules/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ExportNamedDeclaration > ExportSpecifier, ExportAllDeclaration',
          message: '类型模块只声明应用私有类型。共享契约直接从 @foleystage/shared 导入，聚合导出放在 types/index.ts。',
        },
      ],
    },
  },
  {
    files: ['apps/{main,renderer}/src/**/*.ts', 'packages/{shared,preload}/src/**/*.ts'],
    ignores: ['**/src/types/**/*.ts', '**/*.d.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...sourceRestrictions],
    },
  },
  {
    files: ['apps/renderer/src/**/*.ts'],
    ignores: ['apps/renderer/src/engine/**'],
    languageOptions: {
      globals: rendererAutoImportGlobals,
    },
  },

  {
    files: ['apps/renderer/src/**/*.{ts,vue}'],
    ignores: ['apps/renderer/src/engine/**', 'apps/renderer/src/router/index.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          paths: rendererAutoImportPaths,
          patterns: [
            {
              group: ['@/agent/*', '@/composables/*'],
              message: '请通过 @/agent 或 @/composables 的统一入口导入。',
            },
            {
              regex: '^@/components/base/base-[^/]+(?:/index(?:\\.vue)?)?$',
              allowTypeImports: true,
              message: '基础组件由模板自动导入，类型请使用 import type。',
            },
          ],
        },
      ],
    },
  },

  /**
   * 架构边界守卫 #1：渲染引擎层禁止依赖 Vue / Pinia / Router 及 Electron 主进程
   */
  {
    files: ['apps/renderer/src/engine/**/*.ts'],
    rules: {
      'no-restricted-globals': ['error', ...Object.keys(rendererAutoImportGlobals)],
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'vue', message: '渲染内核 engine/ 必须与 Vue 解耦，禁止引入 vue。' },
            { name: 'pinia', message: '渲染内核 engine/ 必须与 Pinia 解耦，禁止引入 pinia。' },
            { name: 'vue-router', message: '渲染内核 engine/ 必须与 vue-router 解耦。' },
            { name: 'electron', message: '渲染内核禁止直接依赖 electron。' },
          ],
          patterns: [
            {
              group: ['@foleystage/main*'],
              message: '严禁跨应用直接 import 源码，请通过 @foleystage/shared 契约通信。',
            },
          ],
        },
      ],
    },
  },

  /**
   * 架构边界守卫 #2：apps/renderer 禁止直接依赖 main 或 electron
   */
  {
    files: ['apps/renderer/**/*.{ts,vue}'],
    ignores: ['apps/renderer/src/engine/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [{ name: 'electron', message: 'Renderer 禁止直接引入 electron，请走 window.electronAPI。' }],
          patterns: [
            {
              group: ['@foleystage/main*'],
              message: '严禁跨应用直接 import 源码，请通过 @foleystage/shared 契约通信。',
            },
          ],
        },
      ],
    },
  },

  /**
   * 架构边界守卫 #3：apps/main 禁止直接依赖 renderer 源码
   */
  {
    files: ['apps/main/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@foleystage/renderer*'],
              message: 'Main 进程严禁直接 import renderer 源码，运行时按产物路径加载。',
            },
          ],
        },
      ],
    },
  },

  /**
   * 架构边界守卫 #4：Agent UtilityProcess 工作入口保持纯 Node 运行时，禁止引入 electron
   */
  {
    files: ['apps/main/src/agent/**/*.ts'],
    ignores: ['apps/main/src/agent/index.ts', 'apps/main/src/agent/modules/bridge.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...sourceRestrictions,
        {
          selector: "ImportExpression[source.value='electron'], ImportExpression[source.value=/^electron\\u002f/]",
          message: 'Agent UtilityProcess 保持纯 Node 运行时，禁止动态引入 electron。',
        },
      ],
      'no-restricted-imports': [
        'error',
        {
          paths: [{ name: 'electron', message: 'Agent UtilityProcess 保持纯 Node 运行时，禁止引入 electron。' }],
          patterns: [
            {
              group: ['electron/*'],
              message: 'Agent UtilityProcess 保持纯 Node 运行时，禁止引入 electron 子路径。',
            },
            {
              group: ['@foleystage/renderer*'],
              message: '严禁跨应用直接 import 源码，请通过 @foleystage/shared 契约通信。',
            },
          ],
        },
      ],
    },
  }
);
