import type { ComputedRef } from 'vue';

import type { LibraryPagesController, LibraryPagesOptions } from '@/types';

/**
 * 通用库列表分页与批量选择状态管理。
 * 全选只覆盖当前已加载的可选条目，后续追加下一页（如 18 -> 36、50 -> 100）不会自动勾选新增项；
 * 若下一页追加失败，保留已加载列表与当前选择，并允许手动重试恢复。
 */
export const useLibraryPages = <T extends { id: string }>(
  filtered: ComputedRef<T[]>,
  pageSize: number,
  options?: LibraryPagesOptions<T>
): LibraryPagesController<T> => {
  const canSelect = options?.canSelect ?? (() => true);
  const limit = ref(pageSize);
  const isLoadingMore = ref(false);
  const appendError = ref('');
  const selectedIds = ref<Set<string>>(new Set());
  let requestSeq = 0;

  const rows = computed<T[]>(() => filtered.value.slice(0, limit.value));
  const hasMore = computed<boolean>(() => rows.value.length < filtered.value.length);
  const selectableRows = computed<T[]>(() => rows.value.filter((item) => canSelect(item)));
  const selected = computed<T[]>(() => selectableRows.value.filter((item) => selectedIds.value.has(item.id)));
  const allSelected = computed<boolean>(
    () => selectableRows.value.length > 0 && selected.value.length === selectableRows.value.length
  );

  const loadMore = async (): Promise<void> => {
    if (!hasMore.value || isLoadingMore.value || appendError.value) return;
    const seq = ++requestSeq;
    const nextOffset = limit.value;
    isLoadingMore.value = true;
    try {
      if (options?.onBeforeAppend) {
        await options.onBeforeAppend(nextOffset);
      }
      if (seq !== requestSeq) return;
      limit.value = nextOffset + pageSize;
    } catch (error) {
      if (seq !== requestSeq) return;
      appendError.value = error instanceof Error && error.message ? error.message : '加载更多失败，请重试';
    } finally {
      if (seq === requestSeq) {
        isLoadingMore.value = false;
      }
    }
  };

  const retryLoadMore = async (): Promise<void> => {
    appendError.value = '';
    await loadMore();
  };

  const toggleAll = (): void => {
    selectedIds.value = allSelected.value ? new Set() : new Set(selectableRows.value.map((item) => item.id));
  };

  const toggleItem = (item: T): void => {
    if (!canSelect(item)) return;
    const next = new Set(selectedIds.value);
    if (next.has(item.id)) {
      next.delete(item.id);
    } else {
      next.add(item.id);
    }
    selectedIds.value = next;
  };

  const resetPage = (): void => {
    requestSeq += 1;
    limit.value = pageSize;
    isLoadingMore.value = false;
    appendError.value = '';
    selectedIds.value = new Set();
  };

  return {
    rows,
    hasMore,
    isLoadingMore,
    appendError,
    loadMore,
    retryLoadMore,
    resetPage,
    selectedIds,
    selected,
    allSelected,
    toggleAll,
    toggleItem,
  };
};
