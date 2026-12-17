import { cpus, totalmem } from 'node:os';
import { app } from 'electron';
import { IPC_CHANNELS } from '@foleystage/shared';
import type { AppRuntimeInfo } from '@foleystage/shared';

import { handleRendererRequest } from '../renderer';

/**
 * 清洗系统返回的处理器型号文本，去除多余空格与商标符号
 */
const formatCpuModel = (raw?: string): string => {
  if (!raw) {
    return '';
  }
  return raw
    .replace(/\(R\)|\(TM\)|CPU/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
};

/**
 * 注册运行时信息查询，向渲染端返回应用名称、版本、Electron 版本、平台与本机 CPU/内存摘要。
 */
export const registerAppHandlers = (): void => {
  handleRendererRequest(IPC_CHANNELS.APP_GET_INFO, (): AppRuntimeInfo => {
    const cpuList = cpus();
    const totalMemoryGb = Math.round((totalmem() / 1024 ** 3) * 10) / 10;

    return {
      name: app.getName(),
      version: app.getVersion(),
      electronVersion: process.versions.electron,
      chromeVersion: process.versions.chrome,
      nodeVersion: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      cpuModel: formatCpuModel(cpuList[0]?.model),
      cpuCores: cpuList.length,
      totalMemoryGb,
    };
  });
};
