import { expect, it } from '@rstest/core';
import { createTaskSounds } from '@/engine/studio-task-audio';
import { taskClock, isPending } from '@/stores/modules/studio-tasks';
import type { StudioTaskSnapshot } from '@foleystage/shared';

const job = (patch: Partial<StudioTaskSnapshot> = {}): StudioTaskSnapshot => ({
  id: 'A',
  workId: 'W',
  episodeId: 'E',
  title: '测试',
  mode: 'prepare',
  status: 'done',
  attempt: 1,
  seq: 1,
  elapsedMs: 4500,
  runningSince: null,
  createdAtMs: 0,
  updatedAtMs: 4500,
  scriptRev: 1,
  step: '已就绪',
  percent: 100,
  ...patch,
});

it('只有整集完成并保存对应版本才播放，重复事件、失败、需核账和导出均静音', async () => {
  const played: string[] = [];
  const play = createTaskSounds(async (src) => {
    played.push(src);
  });
  for (const status of ['running', 'paused', 'stopping', 'queued', 'cancelled', 'failed'] as const)
    play(job({ status }));
  play(job({ mode: 'export', mixRev: 1 }));
  play(job({ scriptRev: undefined }));
  play(job({ mode: 'record' }));
  await Promise.resolve();
  expect(played).toEqual([]);
  play(job());
  play(job({ attempt: 2 }));
  await Promise.resolve();
  expect(played).toEqual(['./voice/剧本完成提示音.mp3']);
});

it('相邻完成音按顺序播放，资源损坏后仍能播下一个提示', async () => {
  const played: string[] = [];
  let finish = () => {};
  const block = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const play = createTaskSounds(async (src) => {
    played.push(src);
    if (played.length === 1) await block;
    if (played.length === 2) throw new Error('资源不可用');
  });
  play(job());
  play(job({ id: 'B', mode: 'record', mixRev: 1 }));
  play(job({ id: 'C', mode: 'remix', mixRev: 2 }));
  await Promise.resolve();
  expect(played).toHaveLength(1);
  finish();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(played).toEqual([
    './voice/剧本完成提示音.mp3',
    './voice/有声剧制作完成提示音.mp3',
    './voice/有声剧制作完成提示音.mp3',
  ]);
});

it('前后台共用累计执行时长，暂停和排队不累计，需处理不会显示成功', () => {
  expect(taskClock(job({ runningSince: 1000 }), 57500)).toBe('01:01');
  expect(taskClock(job({ status: 'paused' }), 60000)).toBe('00:04');
  expect(isPending(job({ status: 'queued' }))).toBe(true);
  expect(isPending(job({ status: 'stopping' }))).toBe(true);
  expect(isPending(job({ status: 'failed' }))).toBe(false);
});
