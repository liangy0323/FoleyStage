import type { RouteRecordRaw } from 'vue-router';

/**
 * 未开工业务模块的目标路由入口，保留返回路径与明确参数意图，不模拟业务创建流程
 */
export const placeholderRoutes: RouteRecordRaw[] = [
  {
    path: 'dramas',
    name: 'dramas',
    component: () => import('@/views/placeholder/index.vue'),
    meta: {
      title: '有声剧',
      sidebar: 'dramas',
    },
  },
  {
    path: 'dramas/create',
    name: 'drama-create',
    component: () => import('@/views/placeholder/index.vue'),
    meta: {
      title: '新建有声剧',
      sidebar: 'dramas',
    },
  },
  {
    path: 'drama/:dramaId',
    name: 'drama-detail',
    component: () => import('@/views/placeholder/index.vue'),
    meta: {
      title: '作品空间',
      sidebar: 'dramas',
    },
  },
  {
    path: 'drama/:dramaId/episode/:episodeId',
    name: 'episode',
    component: () => import('@/views/placeholder/index.vue'),
    meta: {
      title: '单集导演台',
      sidebar: 'dramas',
    },
  },
];
