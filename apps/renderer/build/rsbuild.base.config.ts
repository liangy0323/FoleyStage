import { ARK_AVATAR_BASE } from '@foleystage/shared';
import { pluginSass } from '@rsbuild/plugin-sass';
import { pluginVue } from '@rsbuild/plugin-vue';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import AutoImport from 'unplugin-auto-import/rspack';
import Components from 'unplugin-vue-components/rspack';

import type { RsbuildConfig } from '@rsbuild/core';

/**
 * 生成渲染端共用的构建配置。自动导入限定在界面层，生产资源路径适配 Electron 的文件协议。
 *
 * @param mode 开发或生产构建模式。
 * @returns 供开发服务、生产构建与测试继承的 Rsbuild 配置。
 */
export const getBaseConfig = (mode: RendererEnvMode): RsbuildConfig => {
  const isDev = mode === 'development';
  // Electron 打包后通过 file:// 加载本地资源，生产态必须使用相对路径 './'
  const assetPrefix = isDev ? '/' : './';
  const contentSecurityPolicy = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: " + ARK_AVATAR_BASE,
    "media-src 'self' data: blob:",
    "font-src 'self' data:",
    "worker-src 'self' blob:",
    isDev
      ? "connect-src 'self' ws://127.0.0.1:* http://127.0.0.1:* ws://localhost:* http://localhost:*"
      : "connect-src 'self' data: blob:",
    "object-src 'none'",
    "base-uri 'self'",
  ].join('; ');

  return {
    source: {
      define: {
        __HAS_ENGINE_SAMPLES__: JSON.stringify(
          ['qwen', 'ark'].every((engine) => existsSync(resolve(process.cwd(), 'public/samples', engine + '.mp3')))
        ),
      },
      entry: {
        index: resolve(process.cwd(), './src/index.ts'),
      },
    },
    output: {
      assetPrefix,
      copy: [{ from: resolve(process.cwd(), '../../resources/voice'), to: 'voice' }],
      sourceMap: {
        // 开发态禁用 eval 类 sourcemap，保证严格 CSP 下不触发 Electron unsafe-eval 警告。
        js: isDev ? 'cheap-module-source-map' : false,
      },
      distPath: {
        root: resolve(process.cwd(), './dist'),
        css: 'css',
        cssAsync: 'css',
        js: 'js',
        jsAsync: 'js',
        font: 'font',
        image: 'images',
      },
      filenameHash: !isDev,
      filename: {
        css: isDev ? '[name].css' : '[name]-[contenthash:8].css',
        js: isDev ? '[name].js' : '[name]-[contenthash:8].js',
        image: '[hash][ext][query]',
        font: '[name][ext]',
      },
    },
    resolve: {
      extensions: ['.vue', '.ts', '.js', '.mjs'],
      alias: {
        '@': resolve(process.cwd(), './src'),
      },
    },
    plugins: [pluginVue(), pluginSass()],
    tools: {
      rspack: {
        module: {
          rules: [{ test: /\.frag$/, resourceQuery: /^\?raw$/, type: 'asset/source' }],
        },
        plugins: [
          AutoImport({
            imports: ['vue', 'pinia', 'vue-router', { 'vue-router': ['createRouter', 'createMemoryHistory'] }],
            exclude: [/[/\\]node_modules[/\\]/, /[/\\]\.git[/\\]/, /[/\\]src[/\\]engine[/\\]/],
            dts: resolve(process.cwd(), './auto-imports.d.ts'),
            dtsMode: 'overwrite',
          }),
          // 没有基础组件目录时跳过空扫描，目录就位后自动启用组件声明生成。
          existsSync(resolve(process.cwd(), 'src/components/base')) &&
            Components({
              globs: ['src/components/base/base-*/index.vue'],
              types: [],
              syncMode: 'overwrite',
              dts: resolve(process.cwd(), './components.d.ts'),
            }),
        ],
      },
    },
    html: {
      template: resolve(process.cwd(), './index.html'),
      title: 'FoleyStage',
      favicon: resolve(process.cwd(), './public/favicon.ico'),
      meta: {
        'Content-Security-Policy': {
          'http-equiv': 'Content-Security-Policy',
          content: contentSecurityPolicy,
        },
      },
    },
  };
};
