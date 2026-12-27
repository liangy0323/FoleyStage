import type { Router, RouterHistory, RouteRecordRaw } from 'vue-router';

import { dramaRoutes } from './modules/drama';
import { voiceDesignRoutes } from './modules/voice-design';
import { workbenchRoute } from './modules/workbench';

const historyPosition = ref(0);
const historyLength = ref(1);

/**
 * 包装 Vue Router 内存历史记录，精确追踪可后退与可前进状态。
 * 避免 Electron 使用 createMemoryHistory 时因 history.state 为空导致标题栏导航按钮永久禁用。
 */
const createTrackedMemoryHistory = (): RouterHistory => {
  const inner = createMemoryHistory();
  let stack: string[] = [''];
  let index = 0;
  let historyTraversal = false;

  const syncReactiveState = (): void => {
    historyPosition.value = index;
    historyLength.value = stack.length;
  };

  return {
    get base(): string {
      return inner.base;
    },
    get location(): string {
      return inner.location;
    },
    get state() {
      return { ...inner.state, historyTraversal };
    },
    push(to, data): void {
      historyTraversal = false;
      index += 1;
      if (index !== stack.length) {
        stack.splice(index);
      }
      stack.push(to);
      inner.push(to, data);
      syncReactiveState();
    },
    replace(to, data): void {
      historyTraversal = false;
      stack[index] = to;
      inner.replace(to, data);
      syncReactiveState();
    },
    go(delta, triggerListeners): void {
      // 前进、后退只还原页面，不能重放当初进入页面时的制作操作。
      historyTraversal = true;
      index = Math.max(0, Math.min(index + delta, stack.length - 1));
      inner.go(delta, triggerListeners);
      syncReactiveState();
    },
    listen: inner.listen,
    createHref: inner.createHref,
    destroy(): void {
      historyTraversal = false;
      stack = [''];
      index = 0;
      inner.destroy();
      syncReactiveState();
    },
  };
};

/**
 * 当前路由历史是否允许后退
 */
export const canNavigateBack = computed<boolean>(() => historyPosition.value > 0);

/**
 * 当前路由历史是否允许前进
 */
export const canNavigateForward = computed<boolean>(() => historyPosition.value < historyLength.value - 1);

/**
 * 桌面端应用路由表，所有工作区页面均挂载在根桌面外壳之下
 */
export const appRoutes: RouteRecordRaw[] = [
  {
    path: '/',
    component: () => import('@/layouts/index.vue'),
    children: [
      workbenchRoute,
      ...voiceDesignRoutes,
      ...dramaRoutes,
      { path: ':pathMatch(.*)*', redirect: { name: 'home' } },
    ],
  },
];

/**
 * 创建使用内存历史的桌面端路由实例，兼容开发服务与 Electron 打包后的 file:// 协议
 */
export const createAppRouter = (): Router => {
  const instance = createRouter({
    history: createTrackedMemoryHistory(),
    routes: appRoutes,
  });

  if (typeof document !== 'undefined') {
    const baseTitle = document.title || 'FoleyStage';
    instance.afterEach((to, _from, failure) => {
      if (failure) return;
      const title = to.meta.title;
      document.title = typeof title === 'string' ? `${title} · ${baseTitle}` : baseTitle;
    });
  }

  return instance;
};

/**
 * 渲染端全局单例路由实例
 */
export const router: Router = createAppRouter();
