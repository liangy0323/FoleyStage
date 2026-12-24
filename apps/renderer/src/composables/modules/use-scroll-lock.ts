import type { MaybeRefOrGetter } from 'vue';

import type { ScrollLock } from '@/types';

const LOCK_CLASS_NAME = 'foley-scroll-locked';

let lockCount = 0;
let savedPaddingRight = '';

const getScrollbarWidth = (): number => {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return 0;
  }

  return Math.max(0, window.innerWidth - document.documentElement.clientWidth);
};

const acquireLock = (): void => {
  if (typeof document === 'undefined') {
    return;
  }

  if (lockCount === 0) {
    const scrollbarWidth = getScrollbarWidth();
    savedPaddingRight = document.body.style.paddingRight;
    if (scrollbarWidth > 0) {
      document.body.style.paddingRight = `${scrollbarWidth}px`;
    }
    document.body.classList.add(LOCK_CLASS_NAME);
  }

  lockCount += 1;
};

const releaseLock = (): void => {
  if (typeof document === 'undefined' || lockCount <= 0) {
    return;
  }

  lockCount -= 1;
  if (lockCount === 0) {
    document.body.classList.remove(LOCK_CLASS_NAME);
    document.body.style.paddingRight = savedPaddingRight;
    savedPaddingRight = '';
  }
};

/**
 * 引用计数式页面滚动锁，支持多层弹窗叠加而不互相覆盖解锁状态。
 */
export const useScrollLock = (locked: MaybeRefOrGetter<boolean>): ScrollLock => {
  let isHoldingLock = false;

  const unlock = (): void => {
    if (!isHoldingLock) {
      return;
    }

    isHoldingLock = false;
    releaseLock();
  };

  const lock = (): void => {
    if (isHoldingLock) {
      return;
    }

    isHoldingLock = true;
    acquireLock();
  };

  watch(
    () => toValue(locked),
    (shouldLock) => {
      if (shouldLock) {
        lock();
      } else {
        unlock();
      }
    },
    { immediate: true }
  );

  onScopeDispose(() => {
    unlock();
  });

  return {
    lock,
    unlock,
  };
};
