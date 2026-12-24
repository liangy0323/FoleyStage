import type { IpcBridge } from '@foleystage/shared';
export const desktopBridge = (): IpcBridge => {
  const bridge = typeof window !== 'undefined' && window.electronAPI;
  if (!bridge) throw new Error('未连接桌面服务，请从幕声客户端打开。');
  return bridge;
};
