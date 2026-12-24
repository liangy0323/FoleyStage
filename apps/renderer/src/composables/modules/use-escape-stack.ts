import type { MaybeRefOrGetter } from 'vue';

import type { EscapeStackEntry } from '@/types';

const escapeStack: EscapeStackEntry[] = [];
let isKeydownBound = false;

const handleGlobalKeydown = (event: KeyboardEvent): void => {
  if (event.key !== 'Escape' || escapeStack.length === 0) {
    return;
  }

  const topEntry = escapeStack[escapeStack.length - 1];
  if (!topEntry) {
    return;
  }

  event.stopPropagation();
  topEntry.handler();
};

const ensureListenerBound = (): void => {
  if (isKeydownBound || typeof window === 'undefined') {
    return;
  }

  window.addEventListener('keydown', handleGlobalKeydown);
  isKeydownBound = true;
};

const cleanupListenerIfEmpty = (): void => {
  if (!isKeydownBound || escapeStack.length > 0 || typeof window === 'undefined') {
    return;
  }

  window.removeEventListener('keydown', handleGlobalKeydown);
  isKeydownBound = false;
};

/**
 * 弹层 Escape 关闭栈：多层浮层叠加时按 Escape 仅关闭最顶层激活浮层。
 */
export const useEscapeStack = (active: MaybeRefOrGetter<boolean>, onEscape: () => void): void => {
  const entryId = Symbol('escape-entry');

  const removeEntry = (): void => {
    const index = escapeStack.findIndex((item) => item.id === entryId);
    if (index !== -1) {
      escapeStack.splice(index, 1);
    }
    cleanupListenerIfEmpty();
  };

  const pushEntry = (): void => {
    removeEntry();
    escapeStack.push({ id: entryId, handler: onEscape });
    ensureListenerBound();
  };

  watch(
    () => toValue(active),
    (isActive) => {
      if (isActive) {
        pushEntry();
      } else {
        removeEntry();
      }
    },
    { immediate: true }
  );

  onScopeDispose(() => {
    removeEntry();
  });
};
