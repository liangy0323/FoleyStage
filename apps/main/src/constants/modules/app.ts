/**
 * 开发版的 Windows 应用标识，用于区分任务栏上的开发版与已安装版本。
 */
export const DEV_APP_USER_MODEL_ID = 'com.foleystage.dev';

/**
 * 打包版的 Windows 应用标识，与安装器配置保持一致。
 */
export const PROD_APP_USER_MODEL_ID = 'com.foleystage.app';

/**
 * 未配置 RENDERER_DEV_PORT 时主进程使用的 Rsbuild 端口，与启动脚本的默认值保持一致。
 */
export const DEFAULT_RENDERER_DEV_PORT = '3177';

/** 只在根目录 pnpm dev 启动的桌面进程启用。 */
export const ENABLE_PRODUCTION_LOGS = true;
