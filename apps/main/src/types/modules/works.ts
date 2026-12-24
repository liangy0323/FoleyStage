/**
 * 作品服务可选依赖（用于删除作品时终止该作品在途的后台 AI 任务）
 */
export interface WorksServiceOptions {
  /**
   * 停止指定作品的所有在途 AI 任务，防止迟到写入或重建已删除作品
   */
  cancelWorkRuns?: (workId: string) => void;
}

/**
 * 事务提交后待异步清理的孤立受管文件定位
 */
export interface ReclaimableManagedFile {
  /**
   * 资产所属工作目录根路径
   */
  workRoot: string;

  /**
   * 受管资产相对路径
   */
  relativePath: string;
}
