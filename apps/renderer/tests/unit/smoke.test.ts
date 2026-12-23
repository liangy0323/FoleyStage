import { readFileSync } from 'node:fs';
import { WINDOW_BACKGROUND_COLOR } from '@foleystage/shared';
import { expect, it } from '@rstest/core';
import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';

import App from '@/App.vue';

it('根组件渲染应用名称', async () => {
  expect(await renderToString(createSSRApp(App))).toContain('>FoleyStage</main>');
});

it('加载前和挂载后始终使用深色，工作区与原生窗口底色一致', () => {
  const html = readFileSync('index.html', 'utf8');
  const theme = readFileSync('src/assets/styles/modules/theme.scss', 'utf8');
  expect(html).toContain('data-theme="dark"');
  expect(html).toContain('name="color-scheme" content="dark"');
  expect(theme).toContain('color-scheme: dark;');
  expect(theme).toContain(`--bg-workspace: ${WINDOW_BACKGROUND_COLOR};`);
});
