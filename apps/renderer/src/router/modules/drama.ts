import type { RouteRecordRaw } from 'vue-router';

/**
 * 有声剧列表、创建空作品、作品空间与预留单集导演台路由
 */
export const dramaRoutes: RouteRecordRaw[] = [
  {
    path: 'dramas',
    name: 'dramas',
    component: () => import('@/views/drama-hub/index.vue'),
    meta: {
      title: '有声剧',
      sidebar: 'dramas',
    },
  },
  {
    path: 'dramas/create',
    name: 'drama-create',
    component: () => import('@/views/work-create/index.vue'),
    meta: {
      title: '新建有声剧',
      sidebar: 'dramas',
    },
  },
  {
    path: 'drama/:dramaId',
    name: 'drama-detail',
    component: () => import('@/views/work-space/index.vue'),
    meta: {
      title: '作品空间',
      sidebar: 'dramas',
    },
  },
  {
    path: 'drama/:dramaId/episodes/create',
    name: 'episode-create',
    component: () => import('@/views/work-create/index.vue'),
    meta: {
      title: '新增单集',
      sidebar: 'dramas',
    },
  },
  {
    path: 'drama/:dramaId/episode/:episodeId',
    name: 'episode',
    component: () => import('@/views/episode-studio/index.vue'),
    meta: {
      title: '单集导演台',
      sidebar: 'dramas',
    },
  },
];
