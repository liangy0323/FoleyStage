import { it, expect } from '@rstest/core';
import type { WorkEpisodeSummary, StudioTaskSnapshot } from '@foleystage/shared';
import { episodeStage, stageAction, stageLabels } from '@/engine/episode-stage';

const ep: WorkEpisodeSummary = {
  id: 'a',
  title: '第 1 集',
  index: 1,
  planned: false,
  status: 'changed',
  stage: 'review',
  mixRev: 1,
  durationMs: 1400,
  durationText: '00:01',
  flaggedCount: 1,
};
const task: StudioTaskSnapshot = {
  episodeId: ep.id,
  id: 'r',
  workId: 'w',
  attempt: 1,
  seq: 0,
  mode: 'record',
  status: 'running',
  title: 'test',
  step: '等待',
  elapsedMs: 0,
  createdAtMs: 1,
  updatedAtMs: 1,
  runningSince: null,
  percent: 0,
};
it('已有历史录音时先看当前校对结果，完成或取消只回到已保存状态', () => {
  expect(stageAction(episodeStage(ep))).toBe('校对台词');
  expect(episodeStage(ep, task)).toBe('recording');
  expect(episodeStage(ep, { ...task, status: 'cancelled' })).toBe('review');
  expect(episodeStage(ep, { ...task, episodeId: 'b' })).toBe('review');
  expect(episodeStage({ ...ep, stage: 'changed' }, { ...task, status: 'done' })).toBe('changed');
  expect(episodeStage({ ...ep, pendingReceipt: true, stage: 'ready' })).toBe('failed');
});
it('任务、进度和动作按阶段对应，混音与录音共用制作状态', () => {
  expect(episodeStage(ep, { ...task, mode: 'export' })).toBe('exporting');
  expect(episodeStage(ep, { ...task, mode: 'remix' })).toBe('recording');
  expect(episodeStage(ep, { ...task, mode: 'prepare' })).toBe('preparing');
  for (const status of ['queued', 'paused', 'failed'] as const) {
    const stage = episodeStage(ep, { ...task, status });
    expect(stage).toBe(status);
    expect(stageLabels[stage]).toBeTruthy();
    expect(stageAction(stage)).toBe(status === 'failed' ? '检查本集' : '查看进度');
  }
});
