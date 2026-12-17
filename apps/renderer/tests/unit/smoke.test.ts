import { expect, it } from '@rstest/core';
import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';

import App from '@/App.vue';

it('根组件渲染应用名称', async () => {
  expect(await renderToString(createSSRApp(App))).toContain('>FoleyStage</main>');
});
