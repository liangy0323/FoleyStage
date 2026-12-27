import { AsyncLocalStorage } from 'node:async_hooks';

// 编剧、录音和混音异步完成时，最近编辑应以用户发起操作的时刻排序。
const requestedAt = new AsyncLocalStorage<number>();

export const withStudioEditTime = <T>(createdAtMs: number, run: () => T): T => requestedAt.run(createdAtMs, run);
export const studioEditTime = (now: number): number => requestedAt.getStore() ?? now;
