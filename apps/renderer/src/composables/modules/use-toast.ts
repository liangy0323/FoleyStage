import type { ToastHost, ToastItem, ToastTone } from '@/types';

const items = shallowRef<ToastItem[]>([]);
const timers = new Map<number, ReturnType<typeof setTimeout>>();
let nextId = 0;

/**
 * 移除提示并清理自动关闭计时器，重复调用时保持队列不变。
 */
export const dismissToast = (id: number): void => {
  clearTimeout(timers.get(id));
  timers.delete(id);
  items.value = items.value.filter((item) => item.id !== id);
};

const showToast = (tone: ToastTone, message: string, duration = 3200): number => {
  const id = ++nextId;
  if (items.value.length >= 4 && items.value[0]) {
    dismissToast(items.value[0].id);
  }
  items.value = [...items.value, { id, tone, message }];
  timers.set(
    id,
    setTimeout(() => dismissToast(id), duration)
  );
  return id;
};

/**
 * 按语义级别展示非阻断反馈。
 */
export const toast: Readonly<{
  success: (message: string) => number;
  info: (message: string) => number;
  warning: (message: string) => number;
  error: (message: string) => number;
}> = {
  success: (message: string): number => showToast('success', message),
  info: (message: string): number => showToast('info', message),
  warning: (message: string): number => showToast('warning', message, 4500),
  error: (message: string): number => showToast('error', message, 5000),
};

/**
 * 向应用根节点的提示宿主提供只读状态。
 */
export const useToast = (): ToastHost => ({ items: readonly(items), dismissToast });
