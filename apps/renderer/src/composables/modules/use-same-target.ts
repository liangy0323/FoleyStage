import type { SameTargetHandlers } from '@/types';

/**
 * 遮罩同目标点击判定：仅当 mousedown 与 mouseup 均发生在遮罩元素自身时，才在 click 阶段触发关闭。
 */
export const useSameTarget = (handleClick?: (event: MouseEvent) => void): SameTargetHandlers => {
  if (!handleClick) {
    return {
      onClick: (): void => undefined,
      onMousedown: (): void => undefined,
      onMouseup: (): void => undefined,
    };
  }

  let isMousedownTarget = false;
  let isMouseupTarget = false;

  const onClick = (event: MouseEvent): void => {
    if (isMousedownTarget && isMouseupTarget) {
      handleClick(event);
    }
    isMousedownTarget = false;
    isMouseupTarget = false;
  };

  const onMousedown = (event: MouseEvent): void => {
    isMousedownTarget = event.target === event.currentTarget;
  };

  const onMouseup = (event: MouseEvent): void => {
    isMouseupTarget = event.target === event.currentTarget;
  };

  return {
    onClick,
    onMousedown,
    onMouseup,
  };
};
