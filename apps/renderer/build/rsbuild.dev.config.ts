import { defineConfig, mergeRsbuildConfig, type RsbuildConfig, type RsbuildPlugin } from '@rsbuild/core';

import { getBaseConfig } from './rsbuild.base.config';

/**
 * 通过 Rsbuild 的编译结果报告就绪状态，启动脚本据此决定是否启动 Electron。
 */
export default defineConfig(() => {
  const port = Number(process.env.RENDERER_DEV_PORT ?? '3177');
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('RENDERER_DEV_PORT must be an integer between 1 and 65535');
  }

  let rendererReady = false;
  const devConfig: RsbuildConfig = {
    plugins: [
      {
        name: 'foleystage:renderer-ready',
        setup(api) {
          api.onBeforeDevCompile(() => {
            rendererReady = false;
          });
          api.onAfterDevCompile(({ stats }) => {
            rendererReady = !stats.hasErrors();
          });
        },
      } satisfies RsbuildPlugin,
    ],
    server: {
      port,
      strictPort: true,
      compress: false,
      open: false,
      setup({ action, server }) {
        if (action !== 'dev') return;

        // 在 SPA 回退和资源中间件前响应，避免将普通 HTML 或编译错误页误判为就绪。
        server.middlewares.use('/_foleystage/ready', (request, response, next) => {
          if (request.method !== 'GET') {
            next();
            return;
          }

          response.setHeader('Cache-Control', 'no-store');
          if (rendererReady) response.setHeader('X-FoleyStage-Renderer', 'ready');
          response.statusCode = rendererReady ? 204 : 503;
          response.end();
        });
      },
    },
    dev: {
      hmr: true,
      progressBar: true,
      lazyCompilation: false,
    },
  };

  return mergeRsbuildConfig(getBaseConfig('development'), devConfig);
});
