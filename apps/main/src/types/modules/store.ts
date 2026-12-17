import type { WindowCloseGuardReason } from '@foleystage/shared';

/**
 * 主进程持久化服务使用的 electron-store 方法。显式声明调用面，避免依赖 pnpm 对基类 conf 的类型解析。
 */
export interface PersistentStore {
  /**
   * 读取指定键的值，键不存在时返回 undefined。
   */
  get(key: string): unknown;

  /**
   * 写入指定键的值，由底层存储执行序列化与落盘。
   */
  set(key: string, value: unknown): void;
}

/**
 * 窗口或显示器工作区在虚拟桌面中的矩形，允许多屏产生负坐标。
 */
export interface WindowArea {
  /**
   * 左边界的桌面横坐标，左侧副屏可为负数
   */
  x: number;
  /**
   * 上边界的桌面纵坐标，上方副屏可为负数
   */
  y: number;
  /**
   * 可用区域或窗口的宽度
   */
  width: number;
  /**
   * 可用区域或窗口的高度
   */
  height: number;
}

/**
 * 按可用屏幕范围校正后的窗口布局
 */
export interface WindowPlacement extends WindowArea {
  /**
   * 限制在当前屏幕内的最小宽度
   */
  minWidth: number;
  /**
   * 限制在当前屏幕内的最小高度
   */
  minHeight: number;
  /**
   * 恢复后是否需要最大化
   */
  maximized: boolean;
}

/**
 * 单窗口的关闭保护状态，用于空闲直退与忙碌二次确认。
 */
export interface WindowCloseGuardState {
  /**
   * 渲染进程上报的当前忙碌原因
   */
  reason: WindowCloseGuardReason;
  /**
   * 渲染进程是否已注册关闭确认监听
   */
  rendererReady: boolean;
  /**
   * 用户确认中断退出后放行本次关闭
   */
  allowBusyClose: boolean;
  /**
   * 兜底原生弹窗是否正在展示，防止重复弹出
   */
  promptingNative: boolean;
}
