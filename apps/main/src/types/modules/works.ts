import type { SettingsService } from '@/modules/settings';
import type { WorkerLike } from './episodes';

/** 书名及作者同时核验通过的公开书目和简介。 */
export interface PublishedBookMatch {
  url: string;
  excerpt: string;
}

/**
 * 作品服务可选依赖（用于删除作品时终止后台任务，以及支持联网查书与故事档案 AI 编剧）
 */
export interface WorksServiceOptions {
  lookupBook?: typeof import('@/modules/books/search').lookupPublishedBook;
  /**
   * 停止指定作品的所有在途 AI 任务，防止迟到写入或重建已删除作品
   */
  cancelWorkRuns?: (workId: string) => void;
  /**
   * 全局模型配置服务（供联网查书与故事档案 AI 编剧使用）
   */
  settings?: Pick<SettingsService, 'chatConnection'>;
  /**
   * 启动独立执行子进程或测试替身
   */
  launchWorker?: () => WorkerLike;
  /**
   * 可选封面图片解码校验
   */
  verifyImage?: (bytes: Buffer) => void;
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
