import { readFileSync } from 'node:fs';
import { WINDOW_BACKGROUND_COLOR } from '@foleystage/shared';
import { expect, it } from '@rstest/core';
import { createPinia } from 'pinia';
import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';

import App from '@/App.vue';
import { createAppRouter } from '@/router';

it('根应用挂载桌面壳与工作台首页', async () => {
  const app = createSSRApp(App);
  const pinia = createPinia();
  const router = createAppRouter();
  app.use(pinia);
  app.use(router);
  await router.push('/');
  await router.isReady();

  const html = await renderToString(app);
  expect(html).toContain('FoleyStage');
  expect(html).toContain('快捷入口');
  expect(html).toContain('工作室概况');
});

it('加载前和挂载后始终使用深色，工作区与原生窗口底色一致', () => {
  const html = readFileSync('index.html', 'utf8');
  const theme = readFileSync('src/assets/styles/modules/theme.scss', 'utf8');
  expect(html).toContain('data-theme="dark"');
  expect(html).toContain('name="color-scheme" content="dark"');
  expect(theme).toContain('color-scheme: dark;');
  expect(theme).toContain(`--bg-workspace: ${WINDOW_BACKGROUND_COLOR};`);
});
