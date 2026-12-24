/// <reference types="@rsbuild/core/types" />

/**
 * 渲染端本地开发与发行打包的构建模式。
 */
type RendererEnvMode = 'development' | 'production';

interface Window {
  /**
   * Electron Preload 通过 contextBridge 注入的跨进程桥接对象
   *
   * 通过浏览器访问 Rsbuild 开发页面时为 undefined，调用方须做可选判断。
   */
  electronAPI?: import('@foleystage/shared').IpcBridge;

  /**
   * 仅在开发模式下挂载的演示场景切换入口，便于独立验收而不污染正式界面
   */
  __FOLEYSTAGE_DEV__?: import('@/types').DevFixtureBridge;
}

/**
 * Vue 单文件组件模块声明
 *
 * 允许 TypeScript 在业务源码中导入 `.vue` 文件，并按 Vue 组件类型完成校验。
 */
declare module '*.vue' {
  import type { DefineComponent } from 'vue';

  const component: DefineComponent<object, object, unknown>;
  export default component;
}

/**
 * 片段着色器源码模块声明
 *
 * 供侧栏 WebGL 声音粒子按原始文本导入 GLSL 源码。
 */
declare module '*.frag?raw' {
  const source: string;
  export default source;
}
