import type { ConfirmDialogOptions, ConfirmDialogRequest, ConfirmDialogTone, ConfirmHost } from '@/types';

const activeRequest = ref<ConfirmDialogRequest | null>(null);
const isConfirmPending = ref(false);
const confirmError = ref('');
const pendingQueue: ConfirmDialogRequest[] = [];

const pumpNextRequest = (): void => {
  if (activeRequest.value || pendingQueue.length === 0) {
    return;
  }
  activeRequest.value = pendingQueue.shift() ?? null;
  confirmError.value = '';
  isConfirmPending.value = false;
};

const settleCurrentRequest = (confirmed: boolean): void => {
  const current = activeRequest.value;
  if (!current) {
    return;
  }
  activeRequest.value = null;
  isConfirmPending.value = false;
  confirmError.value = '';
  current.resolve(confirmed);
  pumpNextRequest();
};

/**
 * 以命令式 Promise 方式唤起全局二次确认弹框
 */
export const confirmDialog = (options: ConfirmDialogOptions): Promise<boolean> => {
  const type: ConfirmDialogTone = options.type ?? 'warning';
  return new Promise<boolean>((resolve) => {
    pendingQueue.push({
      title: options.title,
      message: options.message,
      type,
      confirmText: options.confirmText ?? '确认',
      cancelText: options.cancelText ?? '取消',
      closeOnClickModal: options.closeOnClickModal ?? type !== 'danger',
      beforeConfirm: options.beforeConfirm,
      resolve,
    });
    pumpNextRequest();
  });
};

/**
 * 供全局单一宿主组件 `<base-confirm />` 消费的状态与交互回调
 */
export const useConfirmHost = (): ConfirmHost => {
  const handleCancel = (): void => {
    if (isConfirmPending.value) {
      return;
    }
    settleCurrentRequest(false);
  };

  const handleConfirm = async (): Promise<void> => {
    const current = activeRequest.value;
    if (!current || isConfirmPending.value) {
      return;
    }
    if (!current.beforeConfirm) {
      settleCurrentRequest(true);
      return;
    }

    isConfirmPending.value = true;
    confirmError.value = '';
    try {
      await current.beforeConfirm();
      settleCurrentRequest(true);
    } catch (error) {
      isConfirmPending.value = false;
      confirmError.value = error instanceof Error && error.message ? error.message : '操作执行失败，请稍后重试。';
    }
  };

  return {
    activeRequest: readonly(activeRequest),
    isConfirmPending: readonly(isConfirmPending),
    confirmError: readonly(confirmError),
    handleCancel,
    handleConfirm,
  };
};
