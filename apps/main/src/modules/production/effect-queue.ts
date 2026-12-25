import type { ProductionJobEffectItem } from '@foleystage/shared';

/**
 * 仅独立音效可并发。收到失败或停止信号即关闭派发，已发出的任务全部收尾。
 * 完成顺序可以不同，修改剧本始终按确认点位顺序串行执行。
 */
export async function runEffectQueue(
  effects: ProductionJobEffectItem[],
  width: 1 | 2,
  canDispatch: () => boolean,
  prepare: (effect: ProductionJobEffectItem) => Promise<void>,
  attach: (effect: ProductionJobEffectItem) => Promise<void>
): Promise<void> {
  let next = 0;
  let head = 0;
  let stopped = false;
  let commits = Promise.resolve();
  const finished = new Set<number>();

  const worker = async (): Promise<void> => {
    try {
      while (!stopped && next < effects.length && canDispatch()) {
        const index = next++;
        const effect = effects[index];
        if (effect.state !== 'attached') {
          await prepare(effect);
          if (!effect.libraryItemId) stopped = true;
        }
        finished.add(index);
        commits = commits.then(async () => {
          while (finished.delete(head)) {
            const item = effects[head++];
            if (item.libraryItemId && item.state !== 'attached') await attach(item);
          }
        });
        await commits;
      }
    } catch (error) {
      stopped = true;
      throw error;
    }
  };

  const results = await Promise.allSettled(Array.from({ length: width }, worker));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}
