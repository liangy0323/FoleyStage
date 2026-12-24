import { safeStorage } from 'electron';
import type { SecretCodec } from '@/types';
import { SettingsError } from './settings-validation';

/**
 * 禁止在没有系统密钥库时退回明文或 Linux basic_text。
 */
const ensureStorage = async (): Promise<void> => {
  if (
    !(await safeStorage.isAsyncEncryptionAvailable()) ||
    (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')
  ) {
    throw new SettingsError('系统安全存储不可用。');
  }
};

/**
 * 只在主进程内加解密，页面始终只能获知是否存在密钥。
 */
export const systemSecretCodec: SecretCodec = {
  async encrypt(plain) {
    await ensureStorage();
    return safeStorage.encryptStringAsync(plain);
  },
  async decrypt(encrypted) {
    await ensureStorage();
    return (await safeStorage.decryptStringAsync(encrypted)).result;
  },
};
