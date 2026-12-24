import type { RouteRecordRaw } from 'vue-router';

/**
 * 音色设计工坊路由：三页签音色列表（我的音色 / 内置声音 / 音色克隆）与两步克隆向导
 */
export const voiceDesignRoutes: RouteRecordRaw[] = [
  {
    path: 'voice-design',
    name: 'voice-design',
    component: () => import('@/views/voice-design/index.vue'),
    meta: {
      title: '音色设计',
      sidebar: 'voice-design',
    },
  },
  {
    path: 'voice-design/clone',
    name: 'voice-design-clone',
    component: () => import('@/views/voice-clone-create/index.vue'),
    meta: {
      title: '新建音色克隆',
      sidebar: 'voice-design',
    },
  },
];
