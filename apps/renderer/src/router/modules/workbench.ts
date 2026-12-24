import type { RouteRecordRaw } from 'vue-router';

/**
 * 工作台首页路由，展示快捷入口、最近创作与工作室概况
 */
export const workbenchRoute: RouteRecordRaw = {
  path: '',
  name: 'home',
  component: () => import('@/views/workbench/index.vue'),
  meta: {
    title: '工作台',
    sidebar: 'home',
  },
};
