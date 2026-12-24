import type { RouteRecordRaw } from 'vue-router';

/**
 * 素材库路由：统一管理音效与背景音乐双页签列表、外部导入与千问生成音效
 */
export const assetsRoute: RouteRecordRaw = {
  path: 'assets',
  name: 'assets',
  component: () => import('@/views/asset-library/index.vue'),
  meta: {
    title: '素材',
    sidebar: 'assets',
  },
};
