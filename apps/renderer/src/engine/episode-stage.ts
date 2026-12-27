import type { EpisodeStageStatus, StudioTaskSnapshot, WorkEpisodeSummary } from '@foleystage/shared';

export const stageLabels: Record<EpisodeStageStatus, string> = {
  planned: '未开始',
  preparing: '剧本制作中',
  review: '待校对',
  draft: '待配音',
  recording: '配音中',
  ready: '已完成',
  exporting: '导出中',
  changed: '待更新',
  queued: '排队中',
  paused: '已暂停',
  failed: '需处理',
};

/** 任务结束后回到主进程按剧本版本、归属和回执计算的阶段。 */
export function episodeStage(ep: WorkEpisodeSummary, job?: StudioTaskSnapshot): EpisodeStageStatus {
  if (job?.episodeId === ep.id) {
    if (job.status === 'failed') return 'failed';
    if (job.status === 'queued' || job.status === 'paused') return job.status;
    if (job.status === 'running' || job.status === 'stopping') {
      return job.mode === 'export' ? 'exporting' : job.mode === 'prepare' ? 'preparing' : 'recording';
    }
  }
  if (ep.pendingReceipt) return 'failed';
  return ep.stage ?? ep.status ?? (ep.planned ? 'planned' : 'draft');
}

export function stageAction(stage: EpisodeStageStatus): string {
  if (stage === 'planned') return '制作剧本';
  if (stage === 'review') return '校对台词';
  if (stage === 'draft') return '进入制作';
  if (stage === 'ready' || stage === 'changed') return '继续制作';
  if (stage === 'failed') return '检查本集';
  return '查看进度';
}
