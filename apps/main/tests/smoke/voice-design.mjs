/** 构建四个包后用 Node 执行本文件。默认四次启动验证音色，--sfx 单独验证音效。--official-sample 只允许读取官方公开样音，生成始终隔离。 */
import { checkStudio } from './studio-settings.mjs';
import { checkLibrary, seedLibrary } from './library-management.mjs';
import { checkSoundEffects } from './sound-effects.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const file = fileURLToPath(import.meta.url);
if (!process.versions.electron) {
  const root = mkdtempSync(path.join(tmpdir(), 'foleystage-design-'));
  try {
    const phases = process.argv.includes('--settings')
      ? ['studio', 'studio-narrow', 'studio-restart']
      : process.argv.includes('--library')
        ? ['library', 'library-restart']
        : process.argv.includes('--sfx')
          ? ['sfx-setup', 'sfx-create', 'sfx-restart']
          : ['setup', 'create', 'clone', 'restart'];
    for (const phase of phases) {
      const env = {
        ...process.env,
        FOLEY_DESIGN_ROOT: root,
        FOLEY_DESIGN_PHASE: phase,
      };
      delete env.ELECTRON_RUN_AS_NODE;
      const child = spawnSync(require('electron'), [file, '--user-data-dir=' + root], {
        env,
        stdio: 'inherit',
        windowsHide: true,
        timeout: 45000,
      });
      assert.equal(child.status, 0);
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
} else {
  const { app, BrowserWindow, dialog } = require('electron');
  const root = process.env.FOLEY_DESIGN_ROOT;
  const phase = process.env.FOLEY_DESIGN_PHASE;
  const studio = phase.startsWith('studio');
  const managing = phase.startsWith('library');
  const sfx = phase.startsWith('sfx-');
  const restart = phase === 'restart';
  assert(root);
  app.setPath('userData', root);
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  app.commandLine.appendSwitch('mute-audio');
  app
    .whenReady()
    .then(async () => {
      const dist = path.resolve(path.dirname(file), '../../../renderer/dist');
      let chatCalls = 0;
      const server = createServer((req, res) => {
        if (studio && req.method === 'POST' && req.url === '/v1/chat/completions') {
          chatCalls++;
          req.resume();
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            'data: ' +
              JSON.stringify({
                choices: [{ index: 0, delta: { role: 'assistant', content: '测试音色' }, finish_reason: null }],
              }) +
              '\n\n'
          );
          return;
        }
        const pathname = new URL(req.url, 'http://localhost').pathname;
        const target = path.resolve(dist, pathname === '/' ? 'index.html' : pathname.slice(1));
        if (!target.startsWith(dist + path.sep)) {
          res.writeHead(404);
          res.end();
          return;
        }
        try {
          const bytes = readFileSync(target);
          const mime = {
            '.js': 'text/javascript',
            '.html': 'text/html; charset=utf-8',
            '.css': 'text/css',
            '.svg': 'image/svg+xml',
          };
          res.setHeader('Content-Type', mime[path.extname(target)] ?? 'application/octet-stream');
          res.end(bytes);
        } catch {
          res.writeHead(404);
          res.end();
        }
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      process.env.RENDERER_DEV_PORT = String(server.address().port);
      const { initializeDatabase, getDatabase, closeDatabase } = require('../../dist/infrastructure/database/index.js');
      initializeDatabase(root);
      const { getPreloadPath, DEV_RENDERER_URL } = require('../../dist/utils/index.js');
      const win = new BrowserWindow({
        show: false,
        width: 1440,
        height: 860,
        webPreferences: {
          preload: getPreloadPath(),
          backgroundThrottling: false,
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
        },
      });
      require('../../dist/infrastructure/window/window-manager.js').configureWindowPermissions(win);
      require('../../dist/infrastructure/window/window-manager.js').getMainWindow = () => win;
      const { qwenTransport, PLUS } = require('../../dist/modules/voices/qwen.js');
      const exports = [];
      if (sfx) {
        dialog.showSaveDialog = async (parent, options) => {
          assert.equal(parent, win);
          assert.deepEqual(options.filters[0].extensions, ['wav']);
          const filePath = path.join(root, phase + '-' + exports.length + '.wav');
          exports.push({ name: path.basename(options.defaultPath), filePath });
          if (phase === 'sfx-create' && exports.length === 1) return { canceled: true, filePath };
          return { canceled: false, filePath };
        };
      }
      const bytes = Buffer.alloc(44 + 48000);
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
      let posts = 0,
        downloads = 0;
      const requests = [];
      const cleanedVoiceIds = [];
      qwenTransport.post = async (config, action, body) => {
        posts++;
        assert(!restart);
        if (body?.input?.action === 'delete_voice') {
          cleanedVoiceIds.push(body.input.voice_id);
          return { status: 200, body: { request_id: 'del-' + posts, output: {} } };
        }
        if (sfx) {
          requests.push({ action, body });
          if (posts === 1)
            return {
              status: 200,
              body: { request_id: 'missing-sfx', output: { finish_reason: 'stop' }, usage: { duration: 8 } },
            };
          return {
            status: 200,
            body: {
              request_id: 'sfx-' + posts,
              output: {
                finish_reason: 'stop',
                audio: {
                  url: 'http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/effect-' + posts + '.wav',
                  expires_at: Math.floor(Date.now() / 1000) + 60,
                },
              },
            },
          };
        }
        if (phase === 'clone') {
          if (posts === 5 && action === 'customization') throw new Error('模拟复刻超时');
          if (posts === 1) {
            assert.equal(action, 'customization');
            assert.equal(body.input.enable_volume_normalization, 'true');
            assert.match(body.input.audio, /^data:audio\/wav;base64,/);
            return { status: 200, body: { request_id: 'clone', output: { voice_id: 'clone-id', target_model: PLUS } } };
          }
          assert.equal(action, 'SpeechSynthesizer');
          assert.equal(body.input.voice, 'clone-id');
          assert.equal(body.input.text, posts === 4 ? '第二句试镜' : '第一句试镜');
          if (posts === 2) return { status: 429, body: { code: 'RateLimit', request_id: 'test-limit' } };
          return {
            status: 200,
            body: {
              request_id: 'trial-' + posts,
              output: {
                finish_reason: 'stop',
                audio: {
                  url: 'https://sample.oss-cn-beijing.aliyuncs.com/preview.wav',
                  expires_at: Math.floor(Date.now() / 1000) + 60,
                },
              },
            },
          };
        }
        assert.equal(action, 'customization');
        assert.equal('gender' in body.input, false, '不得向百炼发送不存在的 gender 参数');
        assert.equal('age' in body.input, false, '不得向百炼发送不存在的 age 参数');
        // posts=1: 轻声讲述候选1; posts=2: 换一个候选2; posts=3: 清理候选2(已在上方拦截); posts=4: 坚定讲述超时unknown; posts=5: 核对后重新生成成功
        if (posts === 4) {
          assert.equal(body.input.voice_prompt, '青年女声，坚定讲述');
          const timeoutErr = new Error('The operation was aborted due to timeout');
          timeoutErr.name = 'TimeoutError';
          throw timeoutErr;
        }
        assert.equal(body.input.voice_prompt, posts <= 2 ? '青年女声，轻声讲述' : '青年女声，坚定讲述');
        return {
          status: 200,
          body: {
            request_id: 'local-' + posts,
            output: {
              voice_id: 'test-' + posts,
              target_model: PLUS,
              preview_audio: { data: bytes.toString('base64') },
            },
          },
        };
      };
      qwenTransport.download = async (url, _proxy, _signal) => {
        downloads++;
        assert(!restart);
        if (sfx) {
          assert.match(url, /^https:\/\/dashscope-result-bj\./);
          if (downloads === 1) throw new Error('模拟网络中断');
          const effect = Buffer.concat([bytes, Buffer.alloc(posts === 3 ? 24000 : 0)]);
          // Next 可能返回流式占位头。要求真实播放器和另存文件都使用还原后的帧长度。
          effect.writeUInt32LE(0x7fffffbf, 4);
          effect.writeUInt32LE(0x7fffff9b, 40);
          effect.writeInt16LE(-16000, 44);
          return effect;
        }
        const sample = Buffer.from(bytes);
        if (phase === 'clone') {
          if (downloads === 1) return sample.subarray(0, -1);
          sample.writeUInt32LE(0x7fffffbf, 4);
          sample.writeUInt32LE(0x7fffff9b, 40);
        }
        sample[44] = 1;
        return sample;
      };
      require('../../dist/ipc/index.js').registerIpcHandlers();
      getDatabase().prepare('UPDATE preferences SET work_root=?').run(root);
      if (phase === 'setup' || phase === 'sfx-setup') {
        getDatabase().exec('UPDATE preferences SET skip_startup_check=1');
      }
      if (phase === 'create' || restart || phase === 'sfx-create' || phase === 'library') {
        const { SettingsService } = require('../../dist/modules/settings/service.js');
        const { systemSecretCodec } = require('../../dist/modules/settings/secrets.js');
        const settings = new SettingsService(getDatabase(), systemSecretCodec);
        await settings.apply({ type: 'preferences', patch: { workRoot: root, skipStartupCheck: true } });
        await settings.apply({
          type: 'saveSpeech',
          draft: {
            workspaceId: restart ? 'ws-other' : 'ws-test',
            apiKey: crypto.randomUUID(),
            proxyMode: 'direct',
            customProxyUrl: '',
          },
        });
      }
      if (phase === 'create') {
        getDatabase().exec(
          "CREATE TEMP TRIGGER simulate_save_failure BEFORE INSERT ON voices WHEN NEW.name='第一次保存失败' BEGIN SELECT RAISE(ABORT,'test'); END"
        );
      }
      if (phase === 'sfx-create')
        getDatabase().exec(
          "CREATE TEMP TRIGGER simulate_sfx_failure BEFORE INSERT ON library_items WHEN NEW.name='保存失败' BEGIN SELECT RAISE(ABORT,'test'); END"
        );
      if (phase === 'library') await seedLibrary(getDatabase(), bytes);
      if (studio) {
        delete process.env.FOLEYSTAGE_UPDATE_URL;
        win.setContentSize(...(phase !== 'studio-restart' ? [1366, 768] : [1920, 1080]));
        if (phase === 'studio') {
          const id = 'db38b2d5-7b90-4ed5-b457-a99bb403c6a3';
          getDatabase()
            .prepare(
              "INSERT INTO voices(id,kind,name,model,remote_id,version,created_at) VALUES(?,'builtin','系统','test','builtin','1',1)"
            )
            .run(id);
          await require('../../dist/modules/settings/maintenance.js').cachePreview(root, id, bytes);
          getDatabase().exec(`WITH RECURSIVE counts(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM counts WHERE n<2000)
            INSERT INTO library_items(id,kind,source,name,group_name,keywords,loop,duration_ms,file_name,format,size_label)
            SELECT 'studio-'||n,CASE n%2 WHEN 0 THEN 'bgm' ELSE 'sfx' END,'builtin','测试'||n,'环境','[]',0,1000,'test.ogg','ogg','1 KB' FROM counts`);
        } else if (phase === 'studio-narrow') {
          const add = getDatabase().prepare('INSERT INTO works(id,title,created_at,updated_at) VALUES(?,?,?,?)');
          for (let n = 1; n <= 3; n++) add.run('demo' + n, '长标题'.repeat(35) + n, n, n);
          getDatabase().exec(
            "INSERT INTO episodes(work_id,id,number,title,updated_at) VALUES('demo3','ep',1,'试音',3); INSERT INTO activity VALUES('demo3','ep',date('now','localtime'),'script')"
          );
        }
      }
      await win.loadURL(DEV_RENDERER_URL);
      const check = async (mode, checkEffects, checkLibraries, checkSettings) => {
        const reopen = mode === 'restart';
        const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const find = (selector, text = '') =>
          [...document.querySelectorAll(selector)].find(
            (el) => el.innerText?.includes(text) && el.getClientRects().length
          );
        const wait = async (fn, label) => {
          for (let i = 0; i < 100; i++) {
            const value = fn();
            if (value) return value;
            await delay(60);
          }
          throw Error(label + ' ' + document.body.innerText.slice(-450));
        };
        const click = async (selector, text = '') => {
          (await wait(() => find(selector, text), selector + text)).click();
          await delay(90);
        };
        const input = (selector, value) => {
          const el = document.querySelector(selector);
          el.value = value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        };
        let played = 0,
          lastDuration = 0;
        const orig = HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play = async function () {
          const result = await orig.call(this);
          lastDuration = this.duration;
          played++;
          return result;
        };
        await wait(() => find('.entry-card', '音色设计'), '首页');
        await wait(() => document.body.innerText.includes('我的音色'), '工作台统计');
        if (window.__FOLEYSTAGE_DEV__) throw Error('正式端出现演示入口');
        if (mode.startsWith('studio')) return checkSettings(mode, { click, wait, find, input, delay });
        if (mode.startsWith('library'))
          return checkLibraries(mode, {
            wait,
            click,
            find,
            input,
            playback: () => ({ played, duration: lastDuration }),
          });
        if (mode.startsWith('sfx-'))
          return checkEffects(mode, { wait, click, find, input, playback: () => ({ played, duration: lastDuration }) });
        const count = () => find('.studio-overview__stat', '我的音色')?.querySelector('strong')?.textContent;
        if (count() !== (reopen ? '3' : mode === 'clone' ? '2' : '0')) throw Error('工作台个人音色数量错误');
        if (reopen || mode === 'clone') {
          await click('.studio-overview__stat', '我的音色');
        } else await click('.entry-card', '音色设计');
        if (mode === 'setup') {
          input('#voice-design-prompt', '保留这段草稿');
          await click('.voice-design-form__assist');
          await wait(() => find('.prompt-assistant .ai-prompt-bar__editor'), '等待用户输入需求');
          if (
            find('.prompt-assistant__draft') ||
            find('.prompt-assistant__status') ||
            find('.base-dialog button', '采纳提示词')
          )
            throw Error('打开时不应显示整理结果或触发模型');
          await click('.base-dialog button', '返回');
          await wait(
            () => document.querySelector('#voice-design-prompt')?.value === '保留这段草稿',
            '退出整理保留描述'
          );
          await click('.voice-design-form button', '去配置');
          await click('.app-settings button', '返回工作区');
          await wait(() => document.querySelector('#voice-design-prompt')?.value === '保留这段草稿', '配置返回后草稿');
          return [];
        }
        if (mode === 'clone') {
          const start = async () => {
            await click('.voice-hub__actions button', '克隆音色');
            await wait(() => find('.voice-step-one'), '采集干声');
          };
          await click('.library-tabs__item', '音色克隆');
          await start();
          await click('.voice-capture__actions button', '开始录制');
          await wait(() => find('.voice-capture__actions button', '停止录制'), '虚拟麦克风');
          await delay(5350);
          await click('.voice-capture__actions button', '停止录制');
          await wait(() => find('.voice-ready', 'mic_recording_'), '录音转 WAV');
          await click('.voice-ready__ops button', '重新录制');
          const select = async (seconds, name = 'sample.wav') => {
            const data = new Uint8Array(44 + seconds * 48000);
            const header = new DataView(data.buffer);
            data.set(new TextEncoder().encode('RIFF'));
            header.setUint32(4, data.length - 8, true);
            data.set(new TextEncoder().encode('WAVEfmt '), 8);
            for (const [offset, value] of [
              [16, 16],
              [20, 65537],
              [24, 24000],
              [28, 48000],
              [32, 1048578],
              [40, data.length - 44],
            ])
              header.setUint32(offset, value, true);
            data.set(new TextEncoder().encode('data'), 36);
            const dt = new DataTransfer();
            dt.items.add(new File([data], name, { type: 'audio/wav' }));
            const file = document.querySelector('.voice-step-one input[type=file]');
            file.files = dt.files;
            file.dispatchEvent(new Event('change', { bubbles: true }));
            await delay(100);
          };
          await select(220);
          await wait(() => find('.voice-error', '10 MB'), '超限文件拦截');
          await select(0);
          await wait(() => find('.voice-error', '无法读取音频时长'), '损坏的 WAV');
          await select(4);
          await wait(() => find('.voice-error', '不足 5 秒'), '短音频拦截');
          await select(61);
          await wait(() => find('.voice-error', '超过 60 秒'), '长音频拦截');
          await select(6);
          await wait(() => find('.voice-ready'), '载入干声');
          await click('.voice-ready__play');
          await wait(() => played === 1 && lastDuration === 6, '回放原声');
          const next = () => click('.create-footer__primary');
          await next();
          await wait(() => find('.voice-error', '合法使用授权'), '授权拦截');
          await click('.voice-consent__check');
          await select(6, 'new.wav');
          await wait(() => find('.voice-ready', 'new.wav'), '替换干声');
          if (document.querySelector('.voice-consent__check').checked) throw Error('换干声未重置授权');
          await click('.voice-consent__check');
          input('.voice-preview__textarea', '第一句试镜');
          await next();
          await click('.base-confirm button', '取消');
          await wait(() => find('.voice-ready', 'new.wav'), '取消复刻');
          const history = async () => (await window.electronAPI.speech.history()).filter((j) => j.kind !== 'design');
          if ((await history()).length) throw Error('未确认前不应上传干声');
          await next();
          await click('.base-confirm button', '确认复刻');
          await wait(() => find('.voice-error', '试镜失败'), '仅试镜被拒');
          await next();
          await click('.base-confirm button', '确认合成');
          await wait(() => find('.create-footer__primary', '重试下载'), '下载失败后只重试下载');
          await next();
          await click('.voice-preview__play');
          await wait(() => played === 2 && lastDuration === 1, '播放独立试镜');
          await click('.create-footer button', '上一步');
          input('.voice-preview__textarea', '第二句试镜');
          await next();
          await click('.base-confirm button', '确认合成');
          await wait(() => find('.voice-step-two'), '新台词试听');
          await click('.base-page-header button');
          await wait(() => find('.voice-hub__actions button', '克隆音色'), '取消入库');
          if ((await window.electronAPI.library.stats()).voiceCount !== 2) throw Error('未保存却计入个人');
          if (find('.voice-hub__actions button', '生成记录')) throw Error('克隆页仍有生成记录入口');
          if ((await history()).length !== 4) throw Error('复刻和三次试镜回执未保留');
          await start();
          await select(6, 'new.wav');
          await wait(() => find('.voice-ready'), '再次选择干声');
          await click('.voice-consent__check');
          input('.voice-preview__textarea', '第二句试镜');
          await next();
          await wait(() => find('.voice-step-two'), '复用已有试镜');
          input('#voice-clone-name', '克隆旁白');
          await click('.create-footer button', '保存音色');
          await wait(() => find('.voice-card', '克隆旁白'), '克隆入库');
          await start();
          await select(6);
          await wait(() => find('.voice-ready'), '已保存干声');
          await click('.voice-consent__check');
          await next();
          await wait(() => find('.voice-error', '已保存为'), '已保存干声不重复计费');
          await select(7);
          await wait(() => find('.voice-ready'), '另一段干声');
          await click('.voice-consent__check');
          await next();
          await click('.base-confirm button', '确认复刻');
          await wait(() => find('.voice-error', '结果未知'), '复刻超时');
          await next();
          await wait(() => find('.voice-error', '结果未知'), '超时不能重发');
          await click('.app-sidebar__brand');
          await wait(() => count() === '3', '工作台增加一个音色');
          return (await history()).map((j) => j.kind);
        }
        if (!reopen) {
          // 1. 冲突拦截验证（默认女声 + 写男声描述 -> 显示冲突警告且生成按钮禁用）
          input('#voice-design-prompt', '低沉粗犷男声');
          await wait(() => find('.voice-design-form__conflict', '男性声线'), '声线冲突提示');
          const saveBeforeTrial = find('.voice-design-form__footer button', '保存到我的音色');
          if (!saveBeforeTrial?.disabled) throw Error('无可用样音时保存按钮必须禁用');

          // 2. 改为正常描述，先取消零请求，再生成候选 1
          input('#voice-design-prompt', '轻声讲述');
          await wait(() => !find('.voice-design-form__conflict'), '冲突解除');
          await click('.voice-design-form__footer button', '生成并试听');
          await click('.base-confirm button', '取消');
          await wait(() => !find('.base-confirm'), '等待取消');
          if ((await window.electronAPI.speech.history()).length) throw Error('取消后仍产生任务');
          await click('.voice-design-form__footer button', '生成并试听');
          await click('.base-confirm button', '确认创建');
          await wait(() => played === 1, '候选 1 试镜播放');

          // 3. 点击「换一个」生成候选 2 -> 选回候选 1 -> 清理未采用候选 2 -> 保存候选 1
          await click('.voice-design-form__footer button', '换一个');
          await click('.base-confirm button', '确认生成新候选');
          await wait(() => played === 2 && find('.voice-design-form__candidate-pill', '候选 2'), '候选 2 生成并切换');
          await click('.voice-design-form__candidate-pill', '候选 1');
          await wait(() => played === 3, '切回候选 1 免费回听');
          await click('.voice-design-form__candidates button', '清理未采用候选 (1)');
          await click('.base-confirm button', '确认清理');
          await wait(() => !find('.voice-design-form__candidate-pill', '候选 2'), '候选 2 安全清理完成');
          input('.voice-design-form input', '门外旁白');
          await click('.voice-design-form__footer button', '保存到我的音色');
          await wait(() => find('.voice-card', '门外旁白'), '改名保存候选 1');
          await wait(() => !find('.voice-design-form'), '完成首次保存');

          // 4. 第二次新建：先触发超时 unknown -> 核对详情 -> 点击「核对后重新生成」成功 -> 保存失败仅「重试保存」不重建
          await click('.voice-hub__actions button', '新建音色');
          input('#voice-design-prompt', '坚定讲述');
          input('.voice-design-form input', '第一次保存失败');
          if (!find('.voice-design-form__footer button', '保存到我的音色')?.disabled)
            throw Error('无试听样音时保存必须禁用');
          await click('.voice-design-form__footer button', '生成并试听');
          await click('.base-confirm button', '确认创建');
          await wait(() => find('.voice-design-form__error', '超时'), '超时进入 unknown 状态');
          await click('.voice-design-form__detail-toggle', '查看请求详情');
          await wait(() => find('.voice-design-form__details', '任务编号'), '展开请求详情');
          await click('.voice-design-form__footer button', '核对后重新生成');
          await click('.base-confirm button', '确认重新生成');
          await wait(() => played === 4, '核对后重新生成试听成功');
          await click('.voice-design-form__footer button', '保存到我的音色');
          await wait(() => find('.voice-design-form__error') && find('.voice-design-form__footer button', '重试保存'), '保存失败保留样音切换重试保存');
          input('.voice-design-form input', '重试成功');
          await click('.voice-design-form__footer button', '重试保存');
          await wait(() => find('.voice-card', '重试成功'), '只重试保存不重新生成');
          await wait(() => !find('.voice-design-form'), '完成重试');
          await click('.app-sidebar__brand');
          await wait(() => count() === '2', '保存后工作台同步');
          await click('.studio-overview__stat', '我的音色');
        }
        await wait(() => find('.voice-card', '门外旁白'), '个人音色回读');
        await wait(() => !find('.voice-design-form'), '统计入口不应打开新建');
        if (find('.voice-hub__actions button', '生成记录')) throw Error('音色页仍有生成记录入口');
        if ((await window.electronAPI.speech.history()).filter((job) => job.kind === 'design').length !== 4)
          throw Error('设计回执未保留');
        await click('.voice-card__play');
        await wait(() => played === (reopen ? 1 : 5), '已保存音色播放');
        if (find('.library-tabs__item', '内置声音') || document.querySelectorAll('.library-tabs__item').length !== 2)
          throw Error('只应展示我的音色和音色克隆');
        if (reopen) {
          await click('.library-tabs__item', '音色克隆');
          await wait(() => find('.voice-card', '克隆旁白'), '重启克隆音色');
          await click('.voice-card__play');
          await wait(() => played === 2 && lastDuration === 1, '重启回放试镜');
          await click('.voice-card__body', '克隆旁白');
          await wait(() => find('.base-dialog', '合成前请切回此业务空间'), '跨空间合成提示');
          await click('.base-dialog__close');
          if (!(await window.electronAPI.speech.history()).some((job) => job.state === 'unknown'))
            throw Error('重启后未保留待核对回执');
          await click('.library-tabs__item', '我的音色');
          const requestDelete = async () => {
            await click('.voice-actions > button');
            await click('.voice-actions__delete');
            await wait(() => find('.base-confirm', '云端删除不可撤销'), '提示本地删除范围');
          };
          await requestDelete();
          await click('.base-confirm button', '取消');
          await wait(() => !find('.base-confirm'), '取消删除');
          if (document.querySelectorAll('.voice-card').length !== 2) throw Error('取消删除改变列表');
          await requestDelete();
          await click('.base-confirm button', '确认删除');
          await wait(()=>document.body.innerText.includes('请核对原业务空间'),'拒绝跨空间删除');
          if(document.querySelectorAll('.voice-card').length!==2)throw Error('误删了其他空间的音色');
        }
        const { library } = window.electronAPI;
        const items = await library.voices();
        if (reopen) {
          const clone = items.items[0];
          if (
            clone.previewText !== '第二句试镜' ||
            clone.clone?.durationMs !== 6000 ||
            clone.durationMs !== 1000 ||
            !clone.clone.relativePath ||
            !clone.clone.normalized
          )
            throw Error('复刻档案异常');
        }
        return [
          items.items.length,
          items.items[0].name,
          (await library.stats()).voiceCount,
          document.querySelectorAll('.voice-card').length,
        ];
      };
      const value = await win.webContents.executeJavaScript(
        '(' +
          check.toString() +
          ')(' +
          JSON.stringify(phase) +
          ',' +
          checkSoundEffects.toString() +
          ',' +
          checkLibrary.toString() +
          ',' +
          checkStudio.toString() +
          ')',
        true
      );
      if (studio) {
        assert.deepEqual([posts, downloads], [0, 0]);
        assert.equal(chatCalls, phase === 'studio' ? 1 : 0);
        console.log('S6', phase, value);
      } else if (managing) {
        assert.deepEqual([posts, downloads], [0, 0]);
        console.log('S5', phase, value);
      } else if (sfx) {
        assert.equal(value, phase === 'sfx-setup' ? undefined : '门边两响');
        assert.deepEqual([posts, downloads], phase === 'sfx-create' ? [3, 3] : [0, 0]);
        if (phase !== 'sfx-setup') {
          if (phase === 'sfx-create') {
            const cancelled = exports.shift();
            assert.throws(() => readFileSync(cancelled.filePath), { code: 'ENOENT' });
          }
          const effects = getDatabase()
            .prepare(
              "SELECT j.id, a.relative_path FROM generation_jobs j JOIN assets a ON a.id=j.result_asset_id WHERE j.kind='sfx' ORDER BY j.created_at,j.rowid"
            )
            .all();
          const [preview, saved] = effects;
          const expected = phase === 'sfx-create' ? [preview, saved] : [saved];
          assert.deepEqual(
            exports.map((item) => item.name),
            [...(phase === 'sfx-create' ? ['本地名称.wav'] : []), '门边两响.wav']
          );
          exports.forEach((item, index) =>
            assert.deepEqual(readFileSync(item.filePath), readFileSync(path.join(root, expected[index].relative_path)))
          );
        }
        for (const request of requests)
          assert.deepEqual(request, {
            action: 'SpeechSynthesizer',
            body: {
              model: 'qwen-audio-3.1-tts-next',
              input: {
                text_prompt: '约4秒的独立音效，不含人声与音乐。近处两下木门敲击，中间短暂停顿，安静室内，无人声和音乐',
              },
            },
          });
        console.log('S4.3', phase, value, { posts, downloads, localWav: exports.length });
      } else {
        assert.deepEqual(
          value,
          phase === 'setup'
            ? []
            : phase === 'clone'
              ? ['clone', 'audition', 'audition', 'audition', 'clone']
              : restart
                ? [3, '克隆旁白', 3, 2]
                : [2, '重试成功', 2, 2]
        );
        assert.deepEqual([posts, downloads], phase === 'create' ? [5, 0] : phase === 'clone' ? [5, 3] : [0, 0]);
        if (phase === 'create') assert.deepEqual(cleanedVoiceIds, ['test-2']);
        console.log('S4.1/S4.2', phase, value, { posts, downloads, cleanedVoiceIds });
      }
      win.destroy();
      server.close();
      closeDatabase();
      app.quit();
    })
    .catch((error) => {
      console.error(error);
      app.exit(1);
    });
}
