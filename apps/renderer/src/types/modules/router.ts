import type { SidebarNavKey } from './workbench';

declare module 'vue-router' {
  /**
   * 桌面端各路由页面共享的标题与侧栏高亮归属
   */
  interface RouteMeta {
    /**
     * 页面标题栏及文档标题使用的默认名称
     */
    title?: string;

    /**
     * 子页面指定的侧栏高亮项，缺省时按当前路由名匹配
     */
    sidebar?: SidebarNavKey;
  }
}

export {};
