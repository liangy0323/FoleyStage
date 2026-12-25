/**
 * 运行 node apps/main/tests/smoke/agent.mjs。隔离窗口与临时数据库通过真实桥和执行进程
 * 访问仅监听本机的流式替身，不读取作者配置或请求任何云服务。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
if (!process.versions.electron) {
  const root = mkdtempSync(path.join(tmpdir(), 'foleystage-agent-'));
  try {
    const env = { ...process.env, FOLEY_AGENT_TEST_ROOT: root };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawnSync(require('electron'), [fileURLToPath(import.meta.url), '--user-data-dir=' + root], {
      env,
      stdio: 'inherit',
      timeout: 45000,
      windowsHide: true,
    });
    assert.equal(child.status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
} else {
  const { app, BrowserWindow } = require('electron');
  const root = process.env.FOLEY_AGENT_TEST_ROOT;
  assert(root);
  app.setPath('userData', root);
  app.disableHardwareAcceleration();
  app
    .whenReady()
    .then(async () => {
      let calls = 0;
      const http = createServer(async (req, res) => {
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          return res.end('<!doctype html><title>FoleyStage</title>');
        }
        assert.equal(req.url, '/v1/chat/completions');
        let data = '';
        for await (const chunk of req) data += chunk;
        const body = JSON.parse(data);
        assert.equal(body.reasoning_effort, 'low');
        assert.equal(body.stream, true);
        const n = ++calls;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const write = (event) => res.write('data: ' + JSON.stringify(event) + '\n\n');
        write({ choices: [{ index: 0, delta: { role: 'assistant', content: '开头' }, finish_reason: null }] });
        if (n === 2) return;
        write({ choices: [{ index: 0, delta: { content: '收尾' }, finish_reason: 'stop' }] });
        write({ choices: [], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } });
        res.end('data: [DONE]\n\n');
      });
      http.listen(0, '127.0.0.1');
      await once(http, 'listening');
      process.env.RENDERER_DEV_PORT = String(http.address().port);
      const { initializeDatabase, getDatabase, closeDatabase } = require('../../dist/infrastructure/database/index.js');
      initializeDatabase(root);
      const { getPreloadPath, DEV_RENDERER_URL } = require('../../dist/utils/index.js');
      const win = new BrowserWindow({
        show: false,
        webPreferences: { preload: getPreloadPath(), contextIsolation: true, sandbox: true, nodeIntegration: false },
      });
      // 使用隐藏窗口充当唯一主窗口，仍由正式 IPC 校验来源、顶层框架和地址。
      require('../../dist/infrastructure/window/window-manager.js').getMainWindow = () => win;
      const { qwenTransport } = require('../../dist/modules/voices/qwen.js');
      // 在注册 IPC 前替换唯一的千问出口，所有语音请求仅在内存执行。
      const speechCalls = [];
      const bytes = Buffer.alloc(44 + 6 * 48000);
      bytes.write('RIFF');
      bytes.writeUInt32LE(bytes.length - 8, 4);
      bytes.write('WAVEfmt ', 8);
      bytes.writeUInt32LE(16, 16);
      bytes.writeUInt16LE(1, 20);
      bytes.writeUInt16LE(1, 22);
      bytes.writeUInt32LE(24000, 24);
      bytes.writeUInt32LE(48000, 28);
      bytes.writeUInt16LE(2, 32);
      bytes.writeUInt16LE(16, 34);
      bytes.write('data', 36);
      bytes.writeUInt32LE(bytes.length - 44, 40);
      qwenTransport.post = async (_config, action, body) => {
        speechCalls.push(action);
        if (action === 'customization') assert.match(body.input.audio, /^data:audio\/wav;base64,/);
        const output =
          action === 'customization'
            ? { voice_id: 'smoke-test' }
            : {
                finish_reason: 'stop',
                audio: { url: 'https://test.oss-cn-beijing.aliyuncs.com/trial.wav?token=local' },
              };
        return { status: 200, body: { request_id: 'smoke-' + speechCalls.length, output } };
      };
      qwenTransport.download = async () => bytes;
      require('../../dist/ipc/index.js').registerIpcHandlers();
      await win.loadURL(DEV_RENDERER_URL);
      const output = await win.webContents.executeJavaScript(
        '(' +
          (async () => {
            const { settings, agent } = window.electronAPI;
            const model = 'deepseek-flash';
            const state = await settings.apply({
              type: 'addModel',
              provider: 'deepseek',
              label: '仅本地',
              fields: {
                model,
                baseUrl: 'http://127.0.0.1:' + location.port + '/v1',
                apiKey: crypto.randomUUID(),
                proxyMode: 'direct',
                customProxyUrl: '',
              },
            });
            const providerId = state.activeModelId;
            await settings.apply({ type: 'setEffort', id: providerId, effort: 'low', model });
            const events = [];
            const req = {
              kind: 'voice_prompt',
              operationId: crypto.randomUUID(),
              providerId,
              model,
              effort: 'low',
              name: '',
              age: '青年',
              gender: '女声',
              request: '想要稍低一些的声线',
              draft: '',
              preview: '',
            };
            const other = { ...req, operationId: crypto.randomUUID() };
            const off = agent.onProgress((event) => {
              events.push(event);
              if (event.operationId === other.operationId && event.delta)
                void agent.stop({ operationId: event.operationId, attempt: event.attempt });
            });
            const result = await agent.start(req);
            const stopped = result.state === 'succeeded' ? await agent.start(other) : null;
            off();
            return { events, result, stopped };
          }).toString() +
          ')()'
      );
      assert.equal(output.result.text, '开头收尾', JSON.stringify(output.result));
      assert.equal(output.result.usage.knownTokens, 6);
      assert.equal(output.stopped.state, 'cancelled');
      assert.equal(calls, 2);
      assert.equal(getDatabase().prepare('SELECT count(*) n FROM ai_runs').get().n, 0);
      assert.equal(output.events.filter((e) => e.delta).length, 3);
      console.log('Electron 隔离窗口、设置、预加载、执行进程、流式请求与中途停止验证通过');
      const speechResult = await win.webContents.executeJavaScript(
        '(' +
          (async (directory, sampleBase64) => {
            const { speech, settings } = window.electronAPI;
            await settings.apply({ type: 'preferences', patch: { workRoot: directory } });
            await settings.apply({
              type: 'saveSpeech',
              draft: { workspaceId: 'ws-test', apiKey: crypto.randomUUID(), proxyMode: 'direct', customProxyUrl: '' },
            });
            const audio = Uint8Array.from(atob(sampleBase64), ch => ch.charCodeAt(0));
            const input = { kind: 'clone', fileName: 'sample.wav', normalize: true, audio, previewText: '你好。' };
            const quote = await speech.plan(input);
            const result = await speech.confirm({
              jobId: quote.job.id,
              input,
              approveCost: true,
              consentToUpload: true,
            });
            const sample = await speech.sample({ jobId: result.id });
            const id = await speech.save({
              jobId: result.id,
              input,
              name: '隔离测试',
              profile: { gender: 'neutral', age: 'young', style: '' },
            });
            return [
              'builtins' in speech,
              quote.needsConsent,
              result.state,
              sample.byteLength,
              id === quote.job.id,
              (await speech.history()).length,
            ];
          }).toString() +
          ')(' +
          JSON.stringify(root) + ',' + JSON.stringify(bytes.toString('base64')) +
          ')'
      );
      assert.deepEqual(speechResult, [false, true, 'ready', bytes.length, true, 2]);
      assert.deepEqual(speechCalls, ['customization', 'SpeechSynthesizer']);
      console.log('Electron 千问语音桥、克隆授权、样音回放与显式保存验证通过');
      win.destroy();
      http.closeAllConnections();
      http.close();
      closeDatabase();
      app.quit();
    })
    .catch((error) => {
      console.error(error);
      app.exit(1);
    });
}
