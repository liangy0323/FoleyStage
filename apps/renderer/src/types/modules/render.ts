/**
 * 侧栏点阵的绘制与释放契约，调用方负责调度帧及停止绘制
 */
export interface SidebarRenderer {
  /**
   * 按设备像素重设绘制缓冲尺寸
   */
  resize(width: number, height: number): void;

  /**
   * 按绝对秒数绘制指定相位，支持任意跳转
   */
  renderAt(timeSec: number): void;

  /**
   * 停止使用后释放着色程序和顶点缓冲
   */
  dispose(): void;
}
