import type { WindowCloseGuardReason } from '@foleystage/shared';

/**
 * 拒绝未约定的状态，防止无效请求意外解除保护。
 */
export const isWindowCloseGuardReason = (value: unknown): value is WindowCloseGuardReason =>
  value === 'none' || value === 'busy';

/**
 * 确认过的请求直接放行，忙碌时按页面响应能力选择确认界面。
 */
export const resolveWindowCloseGuard = (
  reason: WindowCloseGuardReason,
  allowBusyClose: boolean,
  rendererReady: boolean
): 'allow' | 'renderer' | 'native' => {
  if (allowBusyClose || reason === 'none') return 'allow';
  return rendererReady ? 'renderer' : 'native';
};

/**
 * 页面失去响应时由系统接管确认，取消为默认操作。
 */
export const buildNativeCloseGuardCopy = (): {
  title: string;
  message: string;
  detail: string;
  cancelLabel: string;
  confirmLabel: string;
} => ({
  title: '确认关闭 FoleyStage',
  message: '当前任务尚未完成，确定要关闭窗口吗？',
  detail: '关闭会中断当前任务，未保存的内容可能丢失。',
  cancelLabel: '继续等待',
  confirmLabel: '中断并退出',
});
