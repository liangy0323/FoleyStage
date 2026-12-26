/**
 * 运行 node apps/main/tests/smoke/settings.mjs。父进程负责新建并清理临时目录，
 * 两次独立的无窗口 Electron 进程验证系统密钥库加密和重启解密，均不访问网络。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);

if (!process.versions.electron) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'foleystage-s2-smoke-'));
  try {
    const env = { ...process.env, FOLEY_TEST_VALUE: randomUUID(), FOLEY_TEST_DIRECTORY: root };
    delete env.ELECTRON_RUN_AS_NODE;
    for (const mode of ['store', 'read']) {
      const result = spawnSync(require('electron'), [__filename, mode, '--user-data-dir=' + root], {
        env,
        stdio: 'inherit',
        timeout: 30000,
        windowsHide: true,
      });
      assert.equal(result.status, 0, 'Electron 设置测试失败 ' + mode);
    }
    console.log('系统密钥库跨进程加解密验证通过');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
} else {
  const { app } = require('electron');
  const root = process.env.FOLEY_TEST_DIRECTORY;
  assert(root && process.env.FOLEY_TEST_VALUE);
  app.setPath('userData', root);
  app.disableHardwareAcceleration();
  app
    .whenReady()
    .then(async () => {
      const { initializeDatabase, getDatabase, closeDatabase } = require('../../dist/infrastructure/database/index.js');
      const { SettingsService } = require('../../dist/modules/settings/service.js');
      const { systemSecretCodec } = require('../../dist/modules/settings/secrets.js');
      initializeDatabase(root);
      const service = new SettingsService(getDatabase(), systemSecretCodec);
      const key = process.env.FOLEY_TEST_VALUE;
      if (process.argv.includes('store')) {
        await service.apply({
          type: 'saveArk',
          draft: { apiKey: 'ark-' + key, accessKeys: { accessKeyId: 'AK-test', secretAccessKey: 'secret-' + key }, proxyMode: 'direct', customProxyUrl: '' },
        });
        await service.apply({
          type: 'saveSpeech',
          draft: { workspaceId: 'llm-test', apiKey: key, proxyMode: 'direct', customProxyUrl: '' },
        });
      }
      assert(service.read().ark.hasKey && service.read().ark.hasAccessKeys);
      assert.match((await service.preflightSpeech('ark')).message, /请先同步/);
      assert((await service.recordingConnection('ark')).apiKey === 'ark-' + key);
      assert(service.read().speech.hasKey);
      assert(!JSON.stringify(service.read()).includes(key));
      assert((await service.speechConnection()).apiKey === key);
      closeDatabase();
      assert(!fs.readFileSync(path.join(root, 'foleystage.sqlite')).includes(key));
      app.quit();
    })
    .catch((error) => {
      console.error(error.name, error.message, '设置验证未通过');
      app.exit(1);
    });
}
